import type {
  CodeHostCapabilities,
  CodeHostCheckItem,
  CodeHostChecksSummary,
  CodeHostFailure,
  CodeHostIssueAction,
  CodeHostIssueComment,
  CodeHostIssueLabel,
  CodeHostMergeMethod,
  CodeHostProviderId,
  CodeHostPullAction,
  CodeHostResourceKind,
  CodeHostReviewComment,
} from "./code-host.js";

export type {
  GitHostAccount,
  GitHostLoginEvent,
  GitHostLoginMode,
  GitHostProvider,
  GitHostState,
  GitHostStatus,
  GitHostsStatusResponse,
} from "./code-host.js";

export interface GitHubResource {
  provider?: CodeHostProviderId;
  host?: string;
  repo: string;
  kind: CodeHostResourceKind;
  key?: string;
  number: number;
  url: string;
}

export type GitHubCheckItem = CodeHostCheckItem;

export type GitHubChecksSummary = CodeHostChecksSummary;

export type GitHubReviewComment = CodeHostReviewComment;

export interface GitHubLinkedIssue {
  key?: string;
  number: number;
  title: string;
  state: string;
  rawState?: string;
  url: string;
}

export interface GitHubDetails extends GitHubResource {
  title: string;
  state: string;
  rawState?: string;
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
  checksList?: GitHubCheckItem[];
  checksSummary?: GitHubChecksSummary;
  ciSupported?: boolean;
  commentsList?: GitHubReviewComment[];
  linkedIssues?: GitHubLinkedIssue[];
  head?: string;
}

export type GitHubIssueLabel = CodeHostIssueLabel;

export interface GitHubIssueSummary {
  provider?: CodeHostProviderId;
  host?: string;
  key?: string;
  number: number;
  title: string;
  state: string;
  rawState?: string;
  url: string;
  author: string;
  labels: GitHubIssueLabel[];
  assignees: string[];
  commentsCount: number;
  updatedAt: string;
}

export interface GitHubIssueDetail extends GitHubIssueSummary {
  body: string;
  comments: CodeHostIssueComment[];
}

export interface GitHubIssuesListResponse {
  provider?: CodeHostProviderId;
  host?: string;
  repo: string;
  issues: GitHubIssueSummary[];
  totalCount: number;
}

export type GitHubMergeMethod = CodeHostMergeMethod;

export type GitHubIssueAction = CodeHostIssueAction;

export type GitHubPullAction = CodeHostPullAction;

export interface GitHubPullView {
  provider?: CodeHostProviderId;
  host?: string;
  url?: string;
  watching?: boolean;
  autoDiscovered?: boolean;
  capabilities?: CodeHostCapabilities;
  details?: GitHubDetails;
  failure?: { code: GitHubFailure; message: string };
}

export type GitHubFailure = CodeHostFailure;
