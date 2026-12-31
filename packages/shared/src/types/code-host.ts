export type CodeHostProviderId = "github" | "gitee";

export type CodeHostResourceKind = "pull" | "issues";

export type CodeHostState = "open" | "closed" | "merged" | "in_progress" | "rejected";

export type CodeHostMergeMethod = "merge" | "squash" | "rebase";

export type CodeHostFailure =
  | "login"
  | "forbidden"
  | "offline"
  | "rate"
  | "invalid"
  | "unknown";

export interface CodeHostCapabilities {
  checkLogs: boolean;
  reviewThreadsResolved: boolean;
  draftPr: boolean;
  linkedIssues: boolean;
  /** Whether the provider-agnostic Issues browser tab works for this provider (Gitee: false until G4). */
  issuesBrowser?: boolean;
}

/** Capability matrix per provider, shared by daemon providers and web-ui panels. */
export const CODE_HOST_CAPABILITIES_BY_PROVIDER: Record<CodeHostProviderId, CodeHostCapabilities> = {
  github: {
    checkLogs: true,
    reviewThreadsResolved: true,
    draftPr: true,
    linkedIssues: true,
    issuesBrowser: true,
  },
  // Per G0 spike: Gitee has no CI log API (checkLogs false) and its Issue browser is G4 scope.
  gitee: {
    checkLogs: false,
    reviewThreadsResolved: true,
    draftPr: true,
    linkedIssues: true,
    issuesBrowser: false,
  },
};

export interface CodeHostRepoRef {
  provider: CodeHostProviderId;
  host: string;
  repo: string;
}

export interface CodeHostResourceRef extends CodeHostRepoRef {
  kind: CodeHostResourceKind;
  /** String resource key: PR number as string (e.g. "42") or Gitee Issue key (e.g. "I4", "IL36BW"). */
  key: string;
  /** Numeric identifier when supported (PRs and GitHub Issues). */
  number?: number;
  url: string;
}

export interface CodeHostCheckItem {
  id: string;
  name: string;
  kind: "check_run" | "status_context";
  status: string;
  conclusion: string;
  detailsUrl?: string;
  runId?: string;
  jobId?: string;
  title?: string;
  summary?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface CodeHostChecksSummary {
  passed: number;
  failed: number;
  pending: number;
}

export interface CodeHostReviewComment {
  id: string;
  threadId?: string;
  author: string;
  authorAvatarUrl?: string;
  isBot: boolean;
  createdAt: string;
  updatedAt: string;
  body: string;
  url: string;
  path?: string;
  startLine?: number;
  line?: number;
  isResolved?: boolean;
  isOutdated?: boolean;
  category: "review_thread" | "issue_comment";
}

export interface CodeHostLinkedIssue {
  key: string;
  number?: number;
  title: string;
  state: CodeHostState;
  rawState: string;
  url: string;
}

export interface CodeHostPullDetails extends CodeHostResourceRef {
  title: string;
  state: CodeHostState;
  rawState: string;
  updatedAt: string;
  comments: number;
  lastComment?: string;
  review?: string;
  lastReview?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  canMergeCheck?: boolean;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  checks?: string;
  checksList?: CodeHostCheckItem[];
  checksSummary?: CodeHostChecksSummary;
  commentsList?: CodeHostReviewComment[];
  linkedIssues?: CodeHostLinkedIssue[];
  head?: string;
}

export interface CodeHostIssueLabel {
  name: string;
  color: string;
}

export interface CodeHostIssueComment {
  id: string;
  author: string;
  isBot: boolean;
  body: string;
  createdAt: string;
  url: string;
}

export interface CodeHostIssueSummary {
  provider: CodeHostProviderId;
  host: string;
  key: string;
  number?: number;
  title: string;
  state: CodeHostState;
  rawState: string;
  url: string;
  author: string;
  labels: CodeHostIssueLabel[];
  assignees: string[];
  commentsCount: number;
  updatedAt: string;
}

export interface CodeHostIssueDetail extends CodeHostIssueSummary {
  body: string;
  comments: CodeHostIssueComment[];
}

export interface CodeHostIssuesListResponse {
  provider: CodeHostProviderId;
  host: string;
  repo: string;
  issues: CodeHostIssueSummary[];
  totalCount: number;
}

export type CodeHostIssueAction =
  | {
      action: "create";
      provider?: CodeHostProviderId;
      url: string;
      channelId: string;
      ownerBotId: string;
      doneMeans: string;
    }
  | {
      action: "link" | "unlink";
      provider?: CodeHostProviderId;
      url: string;
      channelId: string;
      itemId: string;
      expectedVersion: number;
    };

export type CodeHostPullAction =
  | { action: "refresh"; provider?: CodeHostProviderId; repo?: string; branch?: string }
  | { action: "bind" | "unlink"; provider?: CodeHostProviderId; url: string }
  | { action: "watch"; provider?: CodeHostProviderId; url: string; enabled: boolean };

export interface CodeHostPullView {
  provider?: CodeHostProviderId;
  host?: string;
  url?: string;
  watching?: boolean;
  autoDiscovered?: boolean;
  capabilities?: CodeHostCapabilities;
  details?: CodeHostPullDetails;
  failure?: { code: CodeHostFailure; message: string };
}

export type GitHostProvider = CodeHostProviderId;

export type GitHostState =
  | "checking"
  | "not_installed"
  | "not_configured"
  | "logged_out"
  | "invalid_token"
  | "connected"
  | "missing_scopes"
  | "offline"
  | "rate"
  | "unknown";

export interface GitHostAccount {
  host: string; // e.g. "github.com" or "gitee.com"
  login: string;
  active: boolean;
  scopes: string[]; // [] when unavailable (e.g. fine-grained PAT or GH_TOKEN)
  tokenSource?: string; // "keyring" | "GH_TOKEN" | "GITEE_TOKEN" | "oauth_token" etc.
}

export interface GitHostStatus {
  provider: GitHostProvider;
  state: GitHostState;
  cliVersion?: string;
  accounts: GitHostAccount[];
  missingScopes: string[]; // required scopes only
  checkedAt: string; // ISO timestamp
  message?: string; // sanitized error summary (no tokens)
  insecureStorage?: boolean; // true when stored credential uses dev_keyfile encryption
}

export interface GitHostsStatusResponse {
  hosts: GitHostStatus[];
}

export type GitHostLoginMode = "login" | "refresh-scopes";

export type GitHostLoginEvent =
  | { type: "code"; code: string; url: string }
  | { type: "done"; status: GitHostStatus }
  | { type: "error"; message: string };

export function normalizeCodeHostState(raw?: string): CodeHostState {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "merged") return "merged";
  if (value === "closed") return "closed";
  if (value === "progressing" || value === "in_progress") return "in_progress";
  if (value === "rejected") return "rejected";
  return "open";
}

/**
 * Brand metadata per provider for front-end display: localized name key suffix,
 * and whether issue keys are numeric (rendered with a `#` prefix).
 */
export const CODE_HOST_META: Record<CodeHostProviderId, { name: string; numericIssueKeys: boolean }> = {
  github: { name: "GitHub", numericIssueKeys: true },
  gitee: { name: "Gitee", numericIssueKeys: false },
};

/**
 * Formats an issue key per provider: GitHub shows `#123`; Gitee shows the raw
 * base-36 key (e.g. `I7UFD9`) without a `#` prefix.
 */
export function formatIssueKey(provider: CodeHostProviderId | undefined, key: string | undefined, number?: number): string {
  const resolvedProvider = provider ?? "github";
  const meta = CODE_HOST_META[resolvedProvider];
  const effectiveKey = key ?? (number !== undefined ? String(number) : "");
  if (!effectiveKey) return "";
  return meta.numericIssueKeys ? `#${effectiveKey.replace(/^#/, "")}` : effectiveKey;
}

export interface ParsedCodeHostIssueUrl {
  provider: CodeHostProviderId;
  repo: string;
  key: string;
}

/**
 * Detects the provider from a pasted/stored issue web URL and extracts the repo slug
 * and issue key. Existing work-item rows predate per-provider storage and default to
 * github when the URL does not match any known provider host.
 */
export function parseCodeHostIssueUrl(rawUrl: string): ParsedCodeHostIssueUrl | undefined {
  const match = /^https:\/\/(?:www\.)?([a-z0-9.-]+)\/([^/\s]+)\/([^/\s]+)\/issues\/([A-Za-z0-9][A-Za-z0-9._-]*)\/?$/i.exec(
    rawUrl.trim()
  );
  if (!match) return undefined;
  const host = match[1]!.toLowerCase();
  const provider: CodeHostProviderId = host === "gitee.com" ? "gitee" : host === "github.com" ? "github" : "github";
  return {
    provider,
    repo: `${match[2]}/${match[3]}`,
    key: match[4]!,
  };
}
