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

export type GitHubFailure = "login" | "forbidden" | "offline" | "rate" | "invalid" | "unknown";
