export interface GitHubResource {
  repo: string;
  kind: "pull" | "issues";
  number: number;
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
  checks?: string;
  head?: string;
}

export type GitHubIssueAction =
  | { action: "create"; url: string; channelId: string; ownerBotId: string; doneMeans: string }
  | { action: "link" | "unlink"; url: string; channelId: string; itemId: string; expectedVersion: number };

export type GitHubPullAction =
  | { action: "refresh" }
  | { action: "bind" | "unlink"; url: string }
  | { action: "watch"; url: string; enabled: boolean };

export interface GitHubPullView {
  url?: string;
  watching?: boolean;
  details?: GitHubDetails;
  failure?: { code: GitHubFailure; message: string };
}

export type GitHubFailure = "login" | "forbidden" | "offline" | "rate" | "invalid" | "unknown";
