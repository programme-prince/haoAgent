import {
  formatMessage,
  normalizeCodeHostState,
  type CodeHostCapabilities,
  type CodeHostCheckItem,
  type CodeHostChecksSummary,
  type CodeHostFailure,
  type CodeHostIssueComment,
  type CodeHostIssueDetail,
  type CodeHostIssueLabel,
  type CodeHostIssuesListResponse,
  type CodeHostIssueSummary,
  type CodeHostLinkedIssue,
  type CodeHostMergeMethod,
  type CodeHostProviderId,
  type CodeHostPullDetails,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
  type CodeHostReviewComment,
  type CodeHostState,
  type GitHostStatus,
  type ResolvedUiLocale,
} from "@haoagent/shared";

export type {
  CodeHostCapabilities,
  CodeHostCheckItem,
  CodeHostChecksSummary,
  CodeHostFailure,
  CodeHostIssueComment,
  CodeHostIssueDetail,
  CodeHostIssueLabel,
  CodeHostIssuesListResponse,
  CodeHostIssueSummary,
  CodeHostLinkedIssue,
  CodeHostMergeMethod,
  CodeHostProviderId,
  CodeHostPullDetails,
  CodeHostRepoRef,
  CodeHostResourceKind,
  CodeHostResourceRef,
  CodeHostReviewComment,
  CodeHostState,
  GitHostStatus,
};

export { normalizeCodeHostState };

/**
 * Gitee Issue keys are `I` followed by base-36 uppercase alphanumeric characters.
 * Per G0 spike verification, legacy issues can be as short as 2 chars (e.g. `I4`, `IA`),
 * and Gitee API v5 is case-sensitive (lowercase returns 500), so normalize with `.toUpperCase()`.
 */
export const GITEE_ISSUE_KEY_RE = /^I[A-Za-z0-9]{1,10}$/i;

export interface CodeHostIssueQuery {
  /** `progressing` is provider-native for Gitee; `in_progress` is the unified alias. */
  state?:
    | "open"
    | "closed"
    | "in_progress"
    | "progressing"
    | "rejected"
    | "all"
    | "OPEN"
    | "CLOSED"
    | "ALL";
  query?: string;
  label?: string;
  limit?: number;
  page?: number;
}

export class CodeHostError extends Error {
  constructor(
    readonly code: CodeHostFailure,
    message: string,
    readonly provider?: CodeHostProviderId,
    readonly status?: number
  ) {
    super(message);
    this.name = "CodeHostError";
  }
}

export function toCodeHostError(
  err: unknown,
  provider?: CodeHostProviderId,
  locale: ResolvedUiLocale = "zh-CN"
): CodeHostError {
  if (err instanceof CodeHostError) return err;
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    const code = (err as { code?: unknown }).code;
    const message = (err as { message?: unknown }).message;
    if (
      typeof code === "string" &&
      ["login", "forbidden", "offline", "rate", "invalid", "unknown"].includes(code) &&
      typeof message === "string"
    ) {
      return new CodeHostError(code as CodeHostFailure, message, provider);
    }
  }
  const message = err instanceof Error && err.message ? err.message : formatMessage("codeHost.genericReadFailed", locale);
  return new CodeHostError("unknown", message, provider);
}

export interface CodeHostProvider {
  readonly id: CodeHostProviderId;
  readonly defaultHost: string;
  readonly capabilities: CodeHostCapabilities;

  /** Identify a repository from a git remote URL; returns undefined when unrecognized. */
  parseRemote(remote: string): CodeHostRepoRef | undefined;

  /** Parse a user-pasted PR/Issue URL; throws CodeHostError("invalid") on failure. */
  parseUrl(raw: string, kind: CodeHostResourceKind): CodeHostResourceRef;

  /** Detect auth/connection status for this provider. */
  status(force?: boolean): Promise<GitHostStatus>;

  /** Read PR or Issue details normalized into CodeHostPullDetails. */
  readPull(ref: CodeHostResourceRef): Promise<{ account: string; details: CodeHostPullDetails }>;

  /** Find an open (or most recent) pull request matching the branch name. */
  findPullForBranch(repo: CodeHostRepoRef, branch: string): Promise<CodeHostResourceRef | undefined>;

  /** Merge a pull request using the specified merge method. */
  mergePull(ref: CodeHostResourceRef, method: CodeHostMergeMethod): Promise<{ ok: true; output?: string }>;

  /** Post a comment on a pull request. */
  commentPull(ref: CodeHostResourceRef, body: string): Promise<{ ok: true; url?: string; output?: string }>;

  /** Optional: read CI check logs (omitted for providers without log APIs, e.g. Gitee). */
  readCheckLog?(repo: CodeHostRepoRef, check: CodeHostCheckItem): Promise<{ text: string; truncated: boolean }>;

  /** List issues in the repository. */
  listIssues(repo: CodeHostRepoRef, q?: CodeHostIssueQuery): Promise<CodeHostIssuesListResponse>;

  /** Fetch a single issue with body and comments. */
  getIssue(ref: CodeHostResourceRef): Promise<CodeHostIssueDetail>;
}
