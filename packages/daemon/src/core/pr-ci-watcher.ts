import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  formatMessage,
  type GitHubCheckItem,
  type GitHubDetails,
  type GitPreferences,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { parseGitHub, type GitHubReader } from "./github-read.js";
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

interface TrackedPullRow {
  channel_id: string;
  url: string;
  bot_id: string;
}

interface ChannelCiState {
  prUrl: string;
  attempts: number;
  lastDispatchedFingerprint: string;
}

export interface PrCiWatcherDeps {
  db: DatabaseSync;
  read: GitHubReader;
  getGitPreferences: () => Pick<GitPreferences, "autoFixCi" | "autoFixCiMaxRetries">;
  isChannelBusy: (channelId: string) => boolean;
  sendFixPrompt: (channelId: string, prompt: string) => Promise<void>;
  needsYouHub: Pick<NeedsYouHub, "upsertCiFailure" | "clearCiFailure">;
  getLocale?: () => ResolvedUiLocale;
  getAgentLocale?: () => ResolvedUiLocale;
  now?: () => number;
}

function isFailedCheck(item: GitHubCheckItem): boolean {
  const status = (item.status || "").toLowerCase();
  const conclusion = (item.conclusion || "").toLowerCase();
  if (status && status !== "completed") return false;
  return FAILURE_CONCLUSIONS.has(conclusion);
}

function isFreshFailure(item: GitHubCheckItem, nowMs: number): boolean {
  if (!item.completedAt) return true;
  const completedMs = Date.parse(item.completedAt);
  if (!Number.isFinite(completedMs)) return true;
  return nowMs - completedMs <= MAX_FAILURE_AGE_MS;
}

function fingerprintChecks(url: string, failed: GitHubCheckItem[]): string {
  const key = failed
    .map((c) => `${c.id}:${c.runId ?? ""}:${c.conclusion}:${c.completedAt ?? ""}`)
    .sort()
    .join("|");
  return crypto.createHash("sha256").update(`${url}\n${key}`).digest("hex");
}

function buildCiFixPrompt(
  details: GitHubDetails,
  failed: GitHubCheckItem[],
  attempt: number,
  maxRetries: number,
  locale: ResolvedUiLocale
): string {
  const lines = failed.map((check) => {
    const parts = [`- **${check.name}** (${check.conclusion || check.status})`];
    if (check.title) parts.push(`: ${check.title}`);
    if (check.detailsUrl) parts.push(` — ${check.detailsUrl}`);
    if (check.summary) parts.push(`\n  ${check.summary.slice(0, 400)}`);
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

/**
 * Watches PR-linked channels when `git.autoFixCi` is enabled.
 *
 * Safeguards:
 * - Opt-in (`autoFixCi` defaults to `false`).
 * - Only acts once all checks settle (`pending === 0 && failed > 0`).
 * - Ignores failures older than 24h.
 * - Deduplicates identical check-run fingerprints.
 * - Caps automatic retries at `autoFixCiMaxRetries` (default 3) and surfaces
 *   exhausted failures in `NeedsYouHub`.
 * - Automatically clears alerts when CI recovers to passing.
 */
export class PrCiWatcher {
  private readonly states = new Map<string, ChannelCiState>();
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

  private listTrackedChannels(): TrackedPullRow[] {
    try {
      return this.deps.db
        .prepare(
          `SELECT p.channel_id, p.url, COALESCE(c.master_bot_id, '') AS bot_id
           FROM github_pulls p
           JOIN channels c ON p.channel_id = c.id
           WHERE p.provider = 'github' AND p.watching = 1 AND c.archived = 0 AND coalesce(c.archived_at, '') = ''`
        )
        .all() as unknown as TrackedPullRow[];
    } catch (err) {
      console.warn("[PrCiWatcher] Failed to list tracked PR channels:", err);
      return [];
    }
  }

  async poll(): Promise<void> {
    if (this.polling || this.closed) return;
    const prefs = this.deps.getGitPreferences();
    if (!prefs.autoFixCi) return;

    this.polling = true;
    const maxRetries = Math.min(5, Math.max(1, prefs.autoFixCiMaxRetries ?? 3));
    const nowMs = this.deps.now?.() ?? Date.now();

    try {
      for (const row of this.listTrackedChannels()) {
        if (this.closed) break;
        if (this.deps.isChannelBusy(row.channel_id)) continue;

        let details: GitHubDetails;
        try {
          const ref = parseGitHub(row.url, "pull");
          const result = await this.deps.read(ref);
          details = result.details;
        } catch {
          continue;
        }

        if (this.closed) break;
        if ((details.state || "").toUpperCase() !== "OPEN") {
          this.states.delete(row.channel_id);
          this.deps.needsYouHub.clearCiFailure(row.channel_id);
          continue;
        }

        const checks = details.checksList ?? [];
        const pending = details.checksSummary?.pending ?? checks.filter((c) => c.status && c.status !== "completed").length;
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
              number: details.number,
              attempts: state.attempts,
              maxRetries,
            }),
            summary: failed.map((c) => c.name).join(", "),
            prUrl: row.url,
            attempts: state.attempts,
            maxRetries,
            detail: { failedChecks: failed.map((c) => ({ name: c.name, conclusion: c.conclusion, url: c.detailsUrl })) },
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
    } finally {
      this.polling = false;
    }
  }
}
