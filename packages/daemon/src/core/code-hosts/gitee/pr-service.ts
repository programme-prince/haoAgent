import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CodeHostError,
  type CodeHostChecksResult,
  type CodeHostPullDetails,
  type CodeHostRepoRef,
  type CodeHostResourceRef,
} from "../types.js";
import { readGiteeCommitChecks } from "./checks.js";
import type { GiteeClient } from "./client.js";
import { redactGiteeSecrets } from "./client.js";
import {
  buildGiteePullUrl,
  mapGiteePullComments,
  mapGiteePullDetails,
  pickGiteePullForBranch,
  type GiteeLinkedIssueRaw,
  type GiteePullCommentRaw,
  type GiteePullRaw,
} from "./mapping.js";

export const GITEE_MAX_COMMENT_LENGTH = 10_000;
/** Bot logins beyond the builtin name rules can be supplied via GITEE_BOT_LOGINS (comma-separated). */
export const GITEE_ENV_BOT_LOGINS_NAME = "GITEE_BOT_LOGINS";

export interface GiteePrDeps {
  client: GiteeClient;
  getLocale: () => ResolvedUiLocale;
  env?: NodeJS.ProcessEnv;
  /** Resolved token of the active account, used to prefer own-fork PRs in findPullForBranch. */
  getCurrentLogin?: () => string | undefined;
  /** Optional provider-level cooldown hooks so rate/offline errors stay consistent across readPull and readChecks. */
  onRateOrOffline?: (err: unknown) => void;
  onSuccess?: () => void;
}

function asPullRaw(data: unknown): GiteePullRaw {
  if (!data || typeof data !== "object") return {};
  return data as GiteePullRaw;
}

function asArray(data: unknown): unknown[] {
  return Array.isArray(data) ? data : [];
}

export class GiteePrService {
  private readonly client: GiteeClient;
  private readonly getLocale: () => ResolvedUiLocale;
  private readonly env: NodeJS.ProcessEnv;
  private readonly getCurrentLogin?: () => string | undefined;
  private readonly onRateOrOffline?: (err: unknown) => void;
  private readonly onSuccess?: () => void;

  constructor(deps: GiteePrDeps) {
    this.client = deps.client;
    this.getLocale = deps.getLocale;
    this.env = deps.env ?? process.env;
    this.getCurrentLogin = deps.getCurrentLogin;
    this.onRateOrOffline = deps.onRateOrOffline;
    this.onSuccess = deps.onSuccess;
  }

  private locale(): ResolvedUiLocale {
    return this.getLocale();
  }

  private sanitize(message: string, knownTokens?: readonly (string | undefined)[]): string {
    return redactGiteeSecrets(message, knownTokens);
  }

  private normalizeError(err: unknown): CodeHostError {
    if (err instanceof CodeHostError) return err;
    const message = err instanceof Error && err.message
      ? this.sanitize(err.message)
      : formatMessage("codeHost.giteeReadFailed", this.locale());
    return new CodeHostError("unknown", message, "gitee");
  }

  getExtraBotLogins(): string[] {
    const raw = this.env[GITEE_ENV_BOT_LOGINS_NAME] ?? "";
    return raw
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
  }

  validateCommentBody(body: string): string {
    const locale = this.locale();
    const trimmed = body.trim();
    if (!trimmed) {
      throw new CodeHostError("invalid", formatMessage("codeHost.emptyComment", locale), "gitee");
    }
    if (trimmed.length > GITEE_MAX_COMMENT_LENGTH) {
      throw new CodeHostError(
        "invalid",
        formatMessage("codeHost.commentTooLong", locale, { max: GITEE_MAX_COMMENT_LENGTH }),
        "gitee"
      );
    }
    return trimmed;
  }

  /**
   * Reads PR details: base pull + comments (+ linked issues when the endpoint returns any).
   * Linked-issue failures are non-fatal — the PR itself is still usable without them.
   */
  async readPull(ref: CodeHostResourceRef): Promise<CodeHostPullDetails> {
    const locale = this.locale();
    if (ref.kind !== "pull") {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
    }
    const number = ref.number ?? Number(ref.key);
    if (!Number.isInteger(number) || number <= 0) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
    }

    let pullRaw: GiteePullRaw;
    try {
      const res = await this.client.getPull(ref.repo, number);
      pullRaw = asPullRaw(res.data);
    } catch (err) {
      const normalized = this.normalizeError(err);
      this.onRateOrOffline?.(normalized);
      throw normalized;
    }

    let checksResult: CodeHostChecksResult | undefined;
    const headSha = typeof pullRaw.head?.sha === "string" ? pullRaw.head.sha.trim() : "";
    if (headSha) {
      const pullId =
        typeof pullRaw.id === "number" && Number.isInteger(pullRaw.id) && pullRaw.id > 0
          ? pullRaw.id
          : undefined;
      try {
        checksResult = await readGiteeCommitChecks(this.client, ref, headSha, {
          ...(pullId !== undefined ? { pullRequestId: pullId } : {}),
          includeAnnotations: true,
          locale,
        });
      } catch (err) {
        if (err instanceof CodeHostError && (err.code === "rate" || err.code === "offline")) {
          this.onRateOrOffline?.(err);
          throw err;
        }
        // Non-rate/offline check-run errors must not block reading the PR header.
      }
    }

    let commentsList: ReturnType<typeof mapGiteePullComments> | undefined;
    let totalComments: number | undefined;
    try {
      const page = await this.client.paginate<GiteePullCommentRaw>(
        `/repos/${ref.repo}/pulls/${number}/comments`,
        {},
        { maxPages: 5 }
      );
      totalComments = page.totalCount ?? page.items.length;
      commentsList = mapGiteePullComments(page.items, ref.url, {
        extraBotLogins: this.getExtraBotLogins(),
      });
    } catch {
      // Comments are supplementary; PR header remains readable if they fail.
    }

    let linkedIssues: GiteeLinkedIssueRaw[] | undefined;
    try {
      const res = await this.client.listPullIssues(ref.repo, number);
      const arr = asArray(res.data) as GiteeLinkedIssueRaw[];
      if (arr.length > 0) linkedIssues = arr;
    } catch {
      // Non-fatal.
    }

    this.onSuccess?.();

    return mapGiteePullDetails(ref, pullRaw, {
      ...(checksResult
        ? {
            checksList: checksResult.checksList,
            checksSummary: checksResult.checksSummary,
            ciSupported: checksResult.ciSupported,
          }
        : {}),
      ...(commentsList ? { commentsList } : {}),
      ...(totalComments !== undefined ? { totalComments } : {}),
      ...(linkedIssues ? { linkedIssues } : {}),
    });
  }

  /**
   * Per G0 §3-G3: query with the bare branch name (`state=open&head={branch}`), then pick
   * client-side, preferring current-user fork and same-repo PRs; tolerate `head.repo === null`.
   */
  async findPullForBranch(
    repo: CodeHostRepoRef,
    branch: string
  ): Promise<CodeHostResourceRef | undefined> {
    const trimmed = branch.trim();
    if (!trimmed || trimmed === "HEAD") return undefined;
    try {
      const res = await this.client.listPulls(repo.repo, {
        state: "open",
        head: trimmed,
        per_page: 20,
      });
      const candidates = asArray(res.data) as Parameters<typeof pickGiteePullForBranch>[2];
      const chosen = pickGiteePullForBranch(repo, trimmed, candidates, this.getCurrentLogin?.());
      if (!chosen) return undefined;
      return {
        provider: "gitee",
        host: repo.host || "gitee.com",
        repo: repo.repo,
        kind: "pull",
        key: String(chosen.number),
        number: chosen.number,
        url: chosen.url || buildGiteePullUrl(repo.repo, chosen.number),
      };
    } catch (err) {
      if (err instanceof CodeHostError) throw err;
      throw this.normalizeError(err);
    }
  }

  async mergePull(
    ref: CodeHostResourceRef,
    method: "merge" | "squash" | "rebase"
  ): Promise<{ ok: true; output: string }> {
    const locale = this.locale();
    const number = ref.number ?? Number(ref.key);
    if (ref.kind !== "pull" || !Number.isInteger(number) || number <= 0) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
    }
    try {
      await this.client.mergePull(ref.repo, number, method);
      return { ok: true, output: "" };
    } catch (err) {
      throw this.normalizeError(err);
    }
  }

  async commentPull(ref: CodeHostResourceRef, body: string): Promise<{ ok: true; url?: string }> {
    const locale = this.locale();
    const number = ref.number ?? Number(ref.key);
    if (ref.kind !== "pull" || !Number.isInteger(number) || number <= 0) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
    }
    const trimmed = this.validateCommentBody(body);
    try {
      const res = await this.client.postPullComment(ref.repo, number, trimmed);
      const htmlUrl = (res.data as { html_url?: unknown } | undefined)?.html_url;
      return {
        ok: true,
        ...(typeof htmlUrl === "string" && htmlUrl ? { url: htmlUrl } : {}),
      };
    } catch (err) {
      throw this.normalizeError(err);
    }
  }
}
