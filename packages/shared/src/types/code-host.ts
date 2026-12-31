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
  // Per G0 spike: Gitee has no CI log API (checkLogs false); Issue browsing landed in G4.
  gitee: {
    checkLogs: false,
    reviewThreadsResolved: true,
    draftPr: true,
    linkedIssues: true,
    issuesBrowser: true,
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

export interface CodeHostCheckAnnotation {
  path?: string;
  startLine?: number;
  endLine?: number;
  level?: string;
  title?: string;
  message: string;
  rawDetails?: string;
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
  text?: string;
  annotations?: CodeHostCheckAnnotation[];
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
  /** False when the repository has no CI check gate configured (e.g. Gitee empty check_runs). */
  ciSupported?: boolean;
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

const ISSUE_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const ISSUE_REPO_RE = /^[A-Za-z0-9_.-]{1,191}$/;
const ISSUE_POSITIVE_INT_RE = /^[1-9]\d*$/;
const ISSUE_GITEE_KEY_RE = /^I[A-Za-z0-9]{1,10}$/i;
const ISSUE_CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;

/**
 * Detects the provider from a pasted/stored issue web URL and extracts the repo slug
 * and normalized issue key. Strictly validates scheme, host, absence of userinfo/backslashes,
 * and raw path segments so phishing domains and traversal URLs are rejected.
 */
export function parseCodeHostIssueUrl(rawUrl: string): ParsedCodeHostIssueUrl | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("\\") || ISSUE_CONTROL_OR_SPACE_RE.test(trimmed) || !/^https:\/\//i.test(trimmed)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const provider: CodeHostProviderId | undefined =
    host === "gitee.com" || host === "www.gitee.com"
      ? "gitee"
      : host === "github.com" || host === "www.github.com"
        ? "github"
        : undefined;
  if (!provider) return undefined;

  const afterScheme = trimmed.slice("https://".length);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx < 0) return undefined;
  const afterAuthority = afterScheme.slice(slashIdx + 1);
  const queryIdx = afterAuthority.search(/[?#]/);
  const rawPath = queryIdx >= 0 ? afterAuthority.slice(0, queryIdx) : afterAuthority;
  const cleanedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = cleanedPath.split("/");
  if (segments.length !== 4) return undefined;

  const [owner, repo, section, rawKey] = segments;
  if (!owner || !repo || !section || !rawKey) return undefined;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return undefined;
  if (!ISSUE_OWNER_RE.test(owner) || !ISSUE_REPO_RE.test(repo)) return undefined;
  if (section.toLowerCase() !== "issues") return undefined;

  if (provider === "github") {
    if (!ISSUE_POSITIVE_INT_RE.test(rawKey)) return undefined;
    return { provider, repo: `${owner}/${repo}`, key: rawKey };
  }
  if (!ISSUE_GITEE_KEY_RE.test(rawKey)) return undefined;
  return { provider, repo: `${owner}/${repo}`, key: rawKey.toUpperCase() };
}
