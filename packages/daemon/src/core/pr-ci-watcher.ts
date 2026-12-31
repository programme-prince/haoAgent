import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  formatMessage,
  type CodeHostCheckItem,
  type CodeHostProviderId,
  type CodeHostPullDetails,
  type GitPreferences,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import type { CodeHostRegistry } from "./code-hosts/registry.js";
import {
  CodeHostError,
  formatCheckAnnotation,
  type CodeHostProvider,
  type CodeHostResourceRef,
} from "./code-hosts/types.js";
import type { NeedsYouHub } from "./needs-you-hub.js";

const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "error",
]);

const MAX_FAILURE_AGE_MS = 24 * 60 * 60 * 1000;
const POLL_INTERVAL_MS = 60_000;
const SUMMARY_MAX_CHARS = 400;
const TEXT_MAX_CHARS = 4000;
const MAX_PROMPT_ANNOTATIONS = 10;
const PROVIDER_COOLDOWN_BASE_MS = 60_000;
const PROVIDER_COOLDOWN_MAX_MS = 300_000;

interface TrackedPullRow {
  channel_id: string;
  provider: string;
  url: string;
  bot_id: string;
}

interface ResolvedTrackedPull {
  row: TrackedPullRow;
  provider: CodeHostProvider;
  ref: CodeHostResourceRef;
}

interface ChannelCiState {
  prUrl: string;
  attempts: number;
  lastDispatchedFingerprint: string;
}

interface ProviderCooldownState {
  untilMs: number;
  consecutive: number;
}

export interface PrCiWatcherDeps {
  db: DatabaseSync;
  registry: CodeHostRegistry;
  getGitPreferences: () => Pick<GitPreferences, "autoFixCi" | "autoFixCiMaxRetries">;
  isChannelBusy: (channelId: string) => boolean;
  sendFixPrompt: (channelId: string, prompt: string) => Promise<void>;
  needsYouHub: Pick<NeedsYouHub, "upsertCiFailure" | "clearCiFailure">;
  getLocale?: () => ResolvedUiLocale;
  getAgentLocale?: () => ResolvedUiLocale;
  now?: () => number;
}

function isFailedCheck(item: CodeHostCheckItem): boolean {
  const status = (item.status || "").toLowerCase();
  const conclusion = (item.conclusion || "").toLowerCase();
  if (status && status !== "completed") return false;
  return FAILURE_CONCLUSIONS.has(conclusion);
}

function isFreshFailure(item: CodeHostCheckItem, nowMs: number): boolean {
  if (!item.completedAt) return true;
  const completedMs = Date.parse(item.completedAt);
  if (!Number.isFinite(completedMs)) return true;
  return nowMs - completedMs <= MAX_FAILURE_AGE_MS;
}

function fingerprintChecks(url: string, failed: CodeHostCheckItem[]): string {
  const key = failed
    .map((c) => `${c.id}:${c.runId ?? ""}:${c.conclusion}:${c.completedAt ?? ""}`)
    .sort()
    .join("|");
  return crypto.createHash("sha256").update(`${url}\n${key}`).digest("hex");
}

function sanitizeHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

function buildCiFixPrompt(
  details: CodeHostPullDetails,
  failed: CodeHostCheckItem[],
  attempt: number,
  maxRetries: number,
  locale: ResolvedUiLocale
): string {
  const annotationsLabel = formatMessage("codeHost.ciFixAnnotationsLabel", locale);
  const lines = failed.map((check) => {
    const parts = [`- **${check.name}** (${check.conclusion || check.status})`];
    if (check.title) parts.push(`: ${check.title}`);
    const safeUrl = sanitizeHttpUrl(check.detailsUrl);
    if (safeUrl) parts.push(` — ${safeUrl}`);
    if (check.summary) parts.push(`\n  ${check.summary.slice(0, SUMMARY_MAX_CHARS)}`);
    if (check.text) parts.push(`\n  ${check.text.slice(0, TEXT_MAX_CHARS)}`);
    if (check.annotations && check.annotations.length > 0) {
      const formatted = check.annotations
        .slice(0, MAX_PROMPT_ANNOTATIONS)
        .map((ann) => `    - ${formatCheckAnnotation(ann)}`)
        .join("\n");
      parts.push(`\n  ${annotationsLabel}:\n${formatted}`);
    }
    return parts.join("");
  });
  return [
    formatMessage("codeHost.ciFixPromptHeader", locale, { attempt, maxRetries }),
    `PR: ${details.title || details.url} (${details.url})`,
    formatMessage("codeHost.ciFixPromptBody", locale),
    "",
    ...lines,
  ].join("\n");
}

function isRateOrOfflineError(err: unknown): boolean {
  return err instanceof CodeHostError && (err.code === "rate" || err.code === "offline");
}

/**
 * Provider-agnostic watcher for PR-linked channels when `git.autoFixCi` is enabled.
 *
 * Safeguards:
 * - Opt-in (`autoFixCi` defaults to `false`).
 * - Groups watched PRs by provider so rate-limit/offline on one host (e.g. Gitee)
 *   never interrupts polling on another host (e.g. GitHub).
 * - Skips providers that disallow background polling (e.g. unconfigured Gitee).
 * - Gracefully and silently skips repositories with no CI gate configured
 *   (`ciSupported === false` or empty Gitee `check_runs`), deduplicating per channel/PR.
 * - Only acts once all checks settle (`pending === 0 && failed > 0`).
 * - Ignores failures older than 24h.
 * - Deduplicates identical check-run fingerprints.
 * - Caps automatic retries at `autoFixCiMaxRetries` (default 3) and surfaces
 *   exhausted failures in `NeedsYouHub`.
 * - Automatically clears alerts when CI recovers to passing.
 */
export class PrCiWatcher {
  private readonly states = new Map<string, ChannelCiState>();
  private readonly unsupportedCiUrls = new Map<string, string>();
  private readonly providerCooldowns = new Map<CodeHostProviderId, ProviderCooldownState>();
  private timer?: ReturnType<typeof setInterval>;
  private polling = false;
  private closed = false;

  constructor(private readonly deps: PrCiWatcherDeps) {}

  start(intervalMs = POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.poll().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  isMarkedUnsupported(channelId: string, prUrl: string): boolean {
    return this.unsupportedCiUrls.get(channelId) === prUrl;
  }

  private recordProviderCooldown(providerId: CodeHostProviderId, nowMs: number): void {
    const prev = this.providerCooldowns.get(providerId);
    const consecutive = (prev?.consecutive ?? 0) + 1;
    const delay = Math.min(
      PROVIDER_COOLDOWN_MAX_MS,
      PROVIDER_COOLDOWN_BASE_MS * 2 ** (consecutive - 1)
    );
    this.providerCooldowns.set(providerId, { untilMs: nowMs + delay, consecutive });
  }

  private resetProviderCooldown(providerId: CodeHostProviderId): void {
    this.providerCooldowns.delete(providerId);
  }

  private isProviderCoolingDown(providerId: CodeHostProviderId, nowMs: number): boolean {
    const state = this.providerCooldowns.get(providerId);
    return Boolean(state && nowMs < state.untilMs);
  }

  private listTrackedChannels(): TrackedPullRow[] {
    try {
      return this.deps.db
        .prepare(
          `SELECT p.channel_id, COALESCE(NULLIF(p.provider, ''), 'github') AS provider, p.url, COALESCE(c.master_bot_id, '') AS bot_id
           FROM github_pulls p
           JOIN channels c ON p.channel_id = c.id
           WHERE p.watching = 1 AND c.archived = 0 AND coalesce(c.archived_at, '') = ''`
        )
        .all() as unknown as TrackedPullRow[];
    } catch (err) {
      console.warn("[PrCiWatcher] Failed to list tracked PR channels:", err);
      return [];
    }
  }

  private resolveAndGroup(rows: TrackedPullRow[]): Map<CodeHostProviderId, ResolvedTrackedPull[]> {
    const grouped = new Map<CodeHostProviderId, ResolvedTrackedPull[]>();
    for (const row of rows) {
      const match = this.deps.registry.providerForUrl(row.url, "pull");
      let provider = match?.provider;
      let ref = match?.ref;
      if (!provider || !ref) {
        const fallbackProvider = this.deps.registry.get(row.provider as CodeHostProviderId);
        if (!fallbackProvider) continue;
        try {
          provider = fallbackProvider;
          ref = fallbackProvider.parseUrl(row.url, "pull");
        } catch {
          continue;
        }
      }
      const list = grouped.get(provider.id) ?? [];
      list.push({ row, provider, ref });
      grouped.set(provider.id, list);
    }
    return grouped;
  }

  async poll(): Promise<void> {
    if (this.polling || this.closed) return;
    const prefs = this.deps.getGitPreferences();
    if (!prefs.autoFixCi) return;

    this.polling = true;
    const maxRetries = Math.min(5, Math.max(1, prefs.autoFixCiMaxRetries ?? 3));
    const nowMs = this.deps.now?.() ?? Date.now();

    try {
      const grouped = this.resolveAndGroup(this.listTrackedChannels());

      for (const [providerId, entries] of grouped.entries()) {
        if (this.closed) break;
        const firstProvider = entries[0]?.provider;
        if (!firstProvider) continue;
        if (this.isProviderCoolingDown(providerId, nowMs)) continue;
        if (firstProvider.canPoll && !firstProvider.canPoll()) continue;

        for (const { row, provider, ref } of entries) {
          if (this.closed) break;
          if (this.deps.isChannelBusy(row.channel_id)) continue;

          let details: CodeHostPullDetails;
          try {
            const result = await provider.readPull(ref);
            details = result.details;
          } catch (err) {
            if (isRateOrOfflineError(err)) {
              this.recordProviderCooldown(providerId, nowMs);
              break;
            }
            continue;
          }

          if (this.closed) break;
          if ((details.state || "").toUpperCase() !== "OPEN") {
            this.resetProviderCooldown(providerId);
            this.states.delete(row.channel_id);
            this.unsupportedCiUrls.delete(row.channel_id);
            this.deps.needsYouHub.clearCiFailure(row.channel_id);
            continue;
          }

          // When a provider exposes readChecks separately and readPull did not already populate checks, fetch them.
          if (details.checksList === undefined && provider.readChecks && details.head) {
            try {
              const checksRes = await provider.readChecks(ref, details.head, {
                includeAnnotations: true,
              });
              details = {
                ...details,
                checksList: checksRes.checksList,
                checksSummary: checksRes.checksSummary,
                ciSupported: checksRes.ciSupported,
              };
            } catch (err) {
              if (isRateOrOfflineError(err)) {
                this.recordProviderCooldown(providerId, nowMs);
                break;
              }
              continue;
            }
          }

          this.resetProviderCooldown(providerId);

          const checks = details.checksList ?? [];
          if (details.ciSupported === false) {
            // Silently skip repos without check-runs gate configured; deduplicate per channel/PR.
            this.unsupportedCiUrls.set(row.channel_id, row.url);
            this.states.delete(row.channel_id);
            continue;
          }

          this.unsupportedCiUrls.delete(row.channel_id);

          const pending =
            details.checksSummary?.pending ??
            checks.filter((c) => c.status && c.status.toLowerCase() !== "completed").length;
          const failed = checks.filter(isFailedCheck);

          if (pending > 0) continue;

          if (failed.length === 0) {
            // Only clear failure alerts when checks are actually present (avoid clearing on transient empty payloads).
            if (checks.length > 0) {
              this.states.delete(row.channel_id);
              this.deps.needsYouHub.clearCiFailure(row.channel_id);
            }
            continue;
          }

          if (!failed.some((c) => isFreshFailure(c, nowMs))) continue;

          const fp = fingerprintChecks(row.url, failed);
          let state = this.states.get(row.channel_id);
          if (!state || state.prUrl !== row.url) {
            state = { prUrl: row.url, attempts: 0, lastDispatchedFingerprint: "" };
            this.states.set(row.channel_id, state);
          }

          if (state.lastDispatchedFingerprint === fp) continue;

          const uiLocale = this.deps.getLocale?.() ?? "zh-CN";
          const agentLocale = this.deps.getAgentLocale?.() ?? uiLocale;

          if (state.attempts >= maxRetries) {
            this.deps.needsYouHub.upsertCiFailure({
              channelId: row.channel_id,
              botId: row.bot_id,
              title: formatMessage("codeHost.ciFailureTitle", uiLocale, {
                number: details.number ?? details.key,
                attempts: state.attempts,
                maxRetries,
              }),
              summary: failed.map((c) => c.name).join(", "),
              prUrl: row.url,
              attempts: state.attempts,
              maxRetries,
              detail: {
                failedChecks: failed.map((c) => ({
                  name: c.name,
                  conclusion: c.conclusion,
                  url: c.detailsUrl,
                })),
              },
            });
            state.lastDispatchedFingerprint = fp;
            continue;
          }

          const nextAttempt = state.attempts + 1;
          state.attempts = nextAttempt;
          state.lastDispatchedFingerprint = fp;
          const prompt = buildCiFixPrompt(details, failed, nextAttempt, maxRetries, agentLocale);
          try {
            await this.deps.sendFixPrompt(row.channel_id, prompt);
          } catch {
            // Allow retry on next poll if dispatch itself failed.
            state.attempts = Math.max(0, nextAttempt - 1);
            state.lastDispatchedFingerprint = "";
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
