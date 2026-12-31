import {
  CodedError,
  formatMessage,
  type GitHubPullAction,
  type GitHubPullView,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CodeHostRegistry } from "./code-hosts/registry.js";
import { CodeHostError, type CodeHostProviderId, type CodeHostResourceRef } from "./code-hosts/types.js";
import {
  findPullRequestForBranch,
  GitHubError,
  parseGitHub,
  type GitHubReader,
} from "./github-read.js";
import type { NotificationService } from "./notification-service.js";

interface Link {
  channel_id: string;
  provider: string;
  url: string;
  account: string;
  watching: number;
  fingerprint: string;
  revision: string;
}

interface TrackedRow {
  channel_id: string;
  provider: string;
}

export interface GitHubPullsOptions {
  /** Registry used to route non-GitHub URLs to their provider; GitHub keeps the legacy path. */
  registry?: CodeHostRegistry;
  /**
   * Whether background polling may run for a provider. Providers without stored
   * credentials (e.g. Gitee with anonymous-only quota) must return false here so
   * background polling never burns their anonymous rate limit.
   */
  canPoll?: (providerId: CodeHostProviderId) => boolean;
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Removes per-render volatile fields (e.g. Gitee avatar URLs that can carry signed
 * query params) so unchanged PRs do not produce spurious change notifications.
 */
function fingerprintDetails(details: unknown, provider: string): string {
  if (provider === "github") {
    return digest(JSON.stringify(details));
  }
  const clone = JSON.parse(JSON.stringify(details)) as Record<string, unknown>;
  if (Array.isArray(clone.commentsList)) {
    for (const comment of clone.commentsList as Record<string, unknown>[]) {
      delete comment.authorAvatarUrl;
    }
  }
  return digest(JSON.stringify(clone));
}

export class GitHubPulls {
  private polling = false;
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;
  private readonly registry?: CodeHostRegistry;
  private readonly canPoll?: (providerId: CodeHostProviderId) => boolean;

  constructor(
    private db: DatabaseSync,
    private read: GitHubReader,
    private notifications: Pick<NotificationService, "pullChanged">,
    private getLocale: () => ResolvedUiLocale = () => "zh-CN",
    options: GitHubPullsOptions = {},
  ) {
    this.registry = options.registry;
    this.canPoll = options.canPoll;
  }

  start() {
    this.timer = setInterval(() => {
      void this.poll().catch(() => console.warn("[github] Follow refresh failed"));
    }, 180_000);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  /**
   * Polls watched PRs grouped by provider: a `rate`/`offline` failure only stops
   * the current provider's round, never the other providers.
   */
  async poll() {
    if (this.polling || this.closed) return;
    this.polling = true;
    try {
      const rows = this.db.prepare(`SELECT p.channel_id, p.provider FROM github_pulls p
        JOIN channels c ON p.channel_id=c.id
        WHERE p.watching=1 AND c.archived=0 AND coalesce(c.archived_at,'')=''`).all() as unknown as TrackedRow[];
      const groups = new Map<string, string[]>();
      for (const row of rows) {
        const list = groups.get(row.provider) ?? [];
        list.push(String(row.channel_id));
        groups.set(row.provider, list);
      }
      for (const [provider, channelIds] of groups) {
        if (this.closed) break;
        if (provider !== "github" && this.canPoll && !this.canPoll(provider as CodeHostProviderId)) {
          continue;
        }
        for (const channelId of channelIds) {
          if (this.closed) break;
          const result = await this.action(channelId, { action: "refresh" }, true);
          if (result.failure?.code === "rate" || result.failure?.code === "offline") break;
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private link(channel: string) {
    return this.db.prepare("SELECT * FROM github_pulls WHERE channel_id=?").get(channel) as unknown as Link | undefined;
  }

  /**
   * Resolves the provider and normalized ref for a PR URL. GitHub URLs keep the
   * legacy parseGitHub path; other providers go through the code-host registry.
   */
  private resolveRef(url: string, locale: ResolvedUiLocale): { provider: CodeHostProviderId; ref: CodeHostResourceRef } {
    const gh = parseGitHub(url, "pull", locale);
    return {
      provider: "github",
      ref: {
        provider: "github",
        host: "github.com",
        repo: gh.repo,
        kind: "pull",
        key: gh.key ?? String(gh.number),
        number: gh.number,
        url: gh.url,
      },
    };
  }

  private resolveRefViaRegistry(url: string, locale: ResolvedUiLocale): { provider: CodeHostProviderId; ref: CodeHostResourceRef } | { error: GitHubError } {
    const match = this.registry?.providerForUrl(url, "pull");
    if (match) {
      return { provider: match.provider.id, ref: match.ref };
    }
    try {
      return this.resolveRef(url, locale);
    } catch (err) {
      return {
        error: err instanceof GitHubError
          ? err
          : new GitHubError("invalid", formatMessage("codeHost.invalidPullUrl", locale), "codeHost.invalidPullUrl"),
      };
    }
  }

  private readForProvider(provider: CodeHostProviderId, ref: CodeHostResourceRef): Promise<{ account: string; details: import("@haoagent/shared").GitHubDetails }> {
    if (provider === "github") {
      return this.read({
        provider: "github",
        host: "github.com",
        repo: ref.repo,
        kind: "pull",
        key: ref.key,
        number: ref.number!,
        url: ref.url,
      });
    }
    const providerImpl = this.registry?.get(provider);
    if (!providerImpl) {
      return Promise.reject(new GitHubError("unknown", formatMessage("codeHost.genericReadFailed", this.getLocale()), "codeHost.genericReadFailed"));
    }
    return providerImpl.readPull(ref).then((res) => ({ account: res.account, details: res.details as unknown as import("@haoagent/shared").GitHubDetails }));
  }

  async action(channel: string, input: GitHubPullAction, background = false): Promise<GitHubPullView> {
    const locale = this.getLocale();
    const old = this.link(channel);
    if (background && !old?.watching) return {};
    if (input.action === "unlink") {
      if (old && old.url !== input.url) throw new CodedError("core.prLinkChanged", undefined, 409, locale);
      this.db.prepare("DELETE FROM github_pulls WHERE channel_id=? AND url=?").run(channel, input.url);
      return {};
    }
    if (input.action === "bind" && old) throw new CodedError("core.prUnlinkFirst", undefined, 409, locale);
    if (!old && input.action === "refresh") {
      if (background || !input.repo || !input.branch) return {};
      try {
        // Non-GitHub discovery requires an explicit provider from the caller
        // (the frontend resolves it from the workspace remote URL).
        if (input.provider && input.provider !== "github") {
          const providerImpl = this.registry?.get(input.provider);
          if (!providerImpl) return {};
          const discovered = await providerImpl.findPullForBranch(
            { provider: input.provider, host: providerImpl.defaultHost, repo: input.repo },
            input.branch
          );
          if (!discovered) return {};
          const result = await this.readForProvider(input.provider, discovered);
          if (this.closed) return {};
          return { url: discovered.url, watching: false, autoDiscovered: true, details: result.details as GitHubPullView["details"] };
        }
        const discovered = await findPullRequestForBranch(input.repo, input.branch);
        if (!discovered) return {};
        const result = await this.read(discovered);
        if (this.closed) return {};
        return { url: discovered.url, watching: false, autoDiscovered: true, details: result.details };
      } catch (err) {
        const failure = err instanceof GitHubError
          ? err
          : new GitHubError("unknown", formatMessage("codeHost.genericReadFailed", locale), "codeHost.genericReadFailed");
        return { failure: { code: failure.code, message: failure.message } };
      }
    }
    if (!old && input.action !== "bind") return {};
    if (input.action === "watch" && old?.url !== input.url) throw new CodedError("core.prLinkChanged", undefined, 409, locale);
    if (input.action === "watch" && !input.enabled) {
      this.db.prepare("UPDATE github_pulls SET watching=0,revision=? WHERE channel_id=?").run(randomUUID(), channel);
      return { url: old!.url, watching: false };
    }
    const rawUrl = input.action === "bind" ? input.url : old!.url;
    const resolved = this.resolveRefViaRegistry(rawUrl, locale);
    if ("error" in resolved) {
      // Without a registry, non-GitHub URLs are simply not managed (legacy behavior:
      // legacy rows of other providers stay untouched instead of surfacing errors).
      if (!this.registry) return {};
      return { failure: { code: resolved.error.code, message: resolved.error.message } };
    }
    const { provider, ref } = resolved;
    if (provider !== "github" && !this.registry?.get(provider)) return {};
    const watching = input.action === "watch" ? input.enabled : !!old?.watching;
    let result;
    try {
      result = await this.readForProvider(provider, ref);
    } catch (err) {
      if (this.closed || this.link(channel)?.revision !== old?.revision) return {};
      const failure = err instanceof GitHubError || err instanceof CodeHostError
        ? err
        : new GitHubError("unknown", formatMessage("codeHost.genericReadFailed", locale), "codeHost.genericReadFailed");
      return { url: old?.url, watching: !!old?.watching, failure: { code: failure.code, message: failure.message } };
    }
    if (this.closed) return {};
    // A later unlink, account switch or newer response invalidates this in-flight read.
    const current = this.link(channel);
    if (current?.revision !== old?.revision) {
      if (current && !background) return { url: current.url, watching: !!current.watching,
        failure: { code: "unknown", message: formatMessage("codeHost.linkStateChanged", locale) } };
      return {};
    }
    const account = digest(result.account);
    if (old && old.account !== account) {
      this.db.prepare("UPDATE github_pulls SET watching=0,revision=? WHERE channel_id=?").run(randomUUID(), channel);
      return { url: old.url, watching: false, failure: { code: "login", message: formatMessage("codeHost.accountSwitched", locale) } };
    }
    const details = result.details;
    const fingerprint = fingerprintDetails(details, provider);
    if (!old) {
      this.db.prepare(`INSERT INTO github_pulls(channel_id,provider,url,account,watching,fingerprint,revision)
        VALUES(?,?,?,?,0,?,?)`).run(channel, provider, ref.url, account, fingerprint, randomUUID());
    } else {
      this.db.prepare("UPDATE github_pulls SET watching=?,fingerprint=?,revision=? WHERE channel_id=?")
        .run(Number(watching), fingerprint, randomUUID(), channel);
      if (old.watching && old.fingerprint !== fingerprint) this.notifications.pullChanged(channel, ref.url, ref.repo, ref.number!);
    }
    return background ? {} : { url: ref.url, watching, details };
  }
}
