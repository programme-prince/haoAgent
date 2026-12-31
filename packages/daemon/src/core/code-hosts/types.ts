import {
  formatMessage,
  normalizeCodeHostState,
  type CodeHostCapabilities,
  type CodeHostCheckAnnotation,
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
  CodeHostCheckAnnotation,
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

export interface CodeHostChecksResult {
  checksList: CodeHostCheckItem[];
  checksSummary: CodeHostChecksSummary;
  totalCount?: number;
  /** False when the repository does not expose check-runs (e.g. Gitee empty check_runs). */
  ciSupported: boolean;
}

/**
 * Formats a single file-level check annotation into a concise single-line summary
 * shared by provider-agnostic watchers and host-specific mappers.
 */
export function formatCheckAnnotation(annotation: CodeHostCheckAnnotation): string {
  const locParts: string[] = [];
  if (annotation.path) {
    const lineRange =
      annotation.startLine !== undefined
        ? annotation.endLine !== undefined && annotation.endLine !== annotation.startLine
          ? `${annotation.startLine}-${annotation.endLine}`
          : String(annotation.startLine)
        : "";
    locParts.push(lineRange ? `${annotation.path}:${lineRange}` : annotation.path);
  }
  const prefix = [
    ...locParts,
    annotation.level ? `[${annotation.level}]` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const detail =
    annotation.title && annotation.message && annotation.title !== annotation.message
      ? `${annotation.title}: ${annotation.message}`
      : annotation.message || annotation.title || "";
  return prefix ? `${prefix} ${detail}` : detail;
}

export interface CodeHostCreatePullInput {
  title: string;
  body: string;
  /** Target base branch in the destination repository. */
  base?: string;
  /** Source branch name (without repository prefix). */
  head: string;
  /** Source repository `owner/repo` when opening a cross-fork PR. */
  headRepo?: string;
  draft?: boolean;
  /** Optional related issue key/number (supported by Gitee OpenAPI v5). */
  issue?: string;
  pruneSourceBranch?: boolean;
  closeRelatedIssue?: boolean;
}

export interface CodeHostCreatePullResult {
  provider: CodeHostProviderId;
  host: string;
  repo: string;
  key: string;
  number?: number;
  url: string;
  title: string;
  state: CodeHostState;
  isDraft?: boolean;
  head?: string;
  base?: string;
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

  /** Optional: create a new pull request. */
  createPull?(repo: CodeHostRepoRef, input: CodeHostCreatePullInput): Promise<CodeHostCreatePullResult>;

  /** Merge a pull request using the specified merge method. */
  mergePull(ref: CodeHostResourceRef, method: CodeHostMergeMethod): Promise<{ ok: true; output?: string }>;

  /** Post a comment on a pull request. */
  commentPull(ref: CodeHostResourceRef, body: string): Promise<{ ok: true; url?: string; output?: string }>;

  /** Optional: read CI check logs (omitted for providers without log APIs, e.g. Gitee). */
  readCheckLog?(repo: CodeHostRepoRef, check: CodeHostCheckItem): Promise<{ text: string; truncated: boolean }>;

  /** Optional: read CI check-runs (and annotations for failures) for a commit ref. */
  readChecks?(
    repo: CodeHostRepoRef,
    commitRef: string,
    options?: { pullRequestId?: number | string; includeAnnotations?: boolean }
  ): Promise<CodeHostChecksResult>;

  /** Optional: whether background polling is currently permitted (e.g. false when unconfigured or cooling down). */
  canPoll?(): boolean;

  /** List issues in the repository. */
  listIssues(repo: CodeHostRepoRef, q?: CodeHostIssueQuery): Promise<CodeHostIssuesListResponse>;

  /** Fetch a single issue with body and comments. */
  getIssue(ref: CodeHostResourceRef): Promise<CodeHostIssueDetail>;
}
