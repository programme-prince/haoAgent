export interface GitHubResource {
  repo: string;
  kind: "pull" | "issues";
  number: number;
  url: string;
}

export interface GitHubCheckItem {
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

export interface GitHubChecksSummary {
  passed: number;
  failed: number;
  pending: number;
}

export interface GitHubReviewComment {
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

export interface GitHubLinkedIssue {
  number: number;
  title: string;
  state: string;
  url: string;
}

export interface GitHubDetails extends GitHubResource {
  title: string;
  state: string;
  updatedAt: string;
  comments: number;
  lastComment?: string;
  review?: string;
  lastReview?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  checks?: string;
  checksList?: GitHubCheckItem[];
  checksSummary?: GitHubChecksSummary;
  commentsList?: GitHubReviewComment[];
  linkedIssues?: GitHubLinkedIssue[];
  head?: string;
}

export interface GitHubIssueLabel {
  name: string;
  color: string;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  url: string;
  author: string;
  labels: GitHubIssueLabel[];
  assignees: string[];
  commentsCount: number;
  updatedAt: string;
}

export interface GitHubIssueDetail extends GitHubIssueSummary {
  body: string;
  comments: Array<{
    id: string;
    author: string;
    isBot: boolean;
    body: string;
    createdAt: string;
    url: string;
  }>;
}

export interface GitHubIssuesListResponse {
  repo: string;
  issues: GitHubIssueSummary[];
  totalCount: number;
}

export type GitHubMergeMethod = "merge" | "squash" | "rebase";

export type GitHubIssueAction =
  | { action: "create"; url: string; channelId: string; ownerBotId: string; doneMeans: string }
  | { action: "link" | "unlink"; url: string; channelId: string; itemId: string; expectedVersion: number };

export type GitHubPullAction =
  | { action: "refresh"; repo?: string; branch?: string }
  | { action: "bind" | "unlink"; url: string }
  | { action: "watch"; url: string; enabled: boolean };

export interface GitHubPullView {
  url?: string;
  watching?: boolean;
  autoDiscovered?: boolean;
  details?: GitHubDetails;
  failure?: { code: GitHubFailure; message: string };
}

export type GitHubFailure = "login" | "forbidden" | "offline" | "rate" | "invalid" | "unknown";

export type GitHostProvider = "github"; // reserved for future providers such as "gitee"
export type GitHostState =
  | "not_installed"
  | "logged_out"
  | "connected"
  | "missing_scopes"
  | "offline"
  | "rate"
  | "unknown";

export interface GitHostAccount {
  host: string;        // e.g. "github.com"
  login: string;
  active: boolean;
  scopes: string[];    // [] when unavailable (e.g. fine-grained PAT or GH_TOKEN)
  tokenSource?: string; // "keyring" | "GH_TOKEN" | "oauth_token" etc.
}

export interface GitHostStatus {
  provider: GitHostProvider;
  state: GitHostState;
  cliVersion?: string;
  accounts: GitHostAccount[];
  missingScopes: string[]; // required scopes only
  checkedAt: string;       // ISO timestamp
  message?: string;        // sanitized error summary (no tokens)
}

export interface GitHostsStatusResponse {
  hosts: GitHostStatus[];
}

export type GitHostLoginMode = "login" | "refresh-scopes";

export type GitHostLoginEvent =
  | { type: "code"; code: string; url: string }
  | { type: "done"; status: GitHostStatus }
  | { type: "error"; message: string };
