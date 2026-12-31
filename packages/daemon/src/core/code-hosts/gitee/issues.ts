import {
  normalizeCodeHostState,
  type CodeHostIssueComment,
  type CodeHostIssueDetail,
  type CodeHostIssueLabel,
  type CodeHostIssueSummary,
  type CodeHostIssuesListResponse,
} from "@haoagent/shared";
import { isGiteeBotAuthor } from "./mapping.js";

/** Raw Gitee v5 issue object (subset of fields we consume; G0 spike verified field names). */
export interface GiteeIssuePayload {
  /** Gitee Issue key string, e.g. "IL36BW" (field is named `number`, NOT `ident`). */
  number?: string;
  title?: string;
  /** Standard state: "open" | "progressing" | "closed" | "rejected". */
  state?: string;
  /** Custom repo-level state id (e.g. "3156492"), present on repos with custom states. */
  issue_state?: string;
  issue_state_detail?: { title?: string };
  body?: string;
  html_url?: string;
  url?: string;
  updated_at?: string;
  created_at?: string;
  user?: { login?: string; type?: string };
  labels?: Array<string | { name?: string; color?: string }>;
  assignees?: Array<{ login?: string }>;
  comments?: number;
}

export interface GiteeIssueCommentPayload {
  id?: string | number;
  body?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  user?: { login?: string; type?: string };
}

function safeString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function safeIso(value: unknown): string {
  const raw = safeString(value);
  // Gitee v5 returns ISO 8601 strings; guard against empty/invalid shapes.
  return raw && !Number.isNaN(Date.parse(raw)) ? raw : "";
}

/**
 * Maps a raw Gitee v5 issue payload into a normalized CodeHostIssueSummary.
 * Per G0 spike: Gitee returns both the standard `state` (open/progressing/closed/rejected)
 * and a custom Chinese state in `issue_state` / `issue_state_detail.title` (e.g. "待办的",
 * "已完成"); the custom state is preserved in `rawState` for display.
 */
export function mapGiteeIssueSummary(issue: GiteeIssuePayload): CodeHostIssueSummary | null {
  const key = safeString(issue.number).trim();
  const url = safeString(issue.html_url);
  if (!key || !url) return null;
  const rawState =
    safeString(issue.issue_state_detail?.title) || safeString(issue.issue_state) || safeString(issue.state);
  const state = normalizeCodeHostState(safeString(issue.state));
  const labels: CodeHostIssueLabel[] = [];
  if (Array.isArray(issue.labels)) {
    for (const label of issue.labels) {
      if (typeof label === "string") {
        if (label.trim()) labels.push({ name: label.trim(), color: "6e7781" });
        continue;
      }
      if (label && typeof label === "object") {
        const name = safeString(label.name).trim();
        if (name) labels.push({ name, color: safeString(label.color, "6e7781") || "6e7781" });
      }
    }
  }
  const assignees = (Array.isArray(issue.assignees) ? issue.assignees : [])
    .map((a) => safeString(a?.login).trim())
    .filter((login): login is string => Boolean(login));
  const commentsCount =
    typeof issue.comments === "number" && Number.isSafeInteger(issue.comments) && issue.comments >= 0
      ? issue.comments
      : 0;
  const updatedAt = safeIso(issue.updated_at) || safeIso(issue.created_at);
  return {
    provider: "gitee",
    host: "gitee.com",
    key,
    title: safeString(issue.title) || key,
    state,
    rawState,
    url,
    author: safeString(issue.user?.login) || "ghost",
    labels,
    assignees,
    commentsCount,
    updatedAt,
  };
}

/** Narrow an unknown list item into a comment payload (Gitee returns untyped JSON arrays). */
export function mapGiteeIssueCommentPayload(comment: unknown): GiteeIssueCommentPayload | null {
  return comment && typeof comment === "object" ? (comment as GiteeIssueCommentPayload) : null;
}

export function mapGiteeIssueComment(
  comment: GiteeIssueCommentPayload,
  issueUrl: string,
  options: { extraBotLogins?: readonly string[] } = {}
): CodeHostIssueComment | null {
  const body = safeString(comment.body);
  const id = comment.id === undefined || comment.id === null ? "" : String(comment.id);
  if (!body && !id) return null;
  const author = safeString(comment.user?.login) || "ghost";
  return {
    id: id || "0",
    author,
    isBot: isGiteeBotAuthor(comment.user, options.extraBotLogins),
    body,
    createdAt: safeIso(comment.created_at),
    url: safeString(comment.html_url) || issueUrl,
  };
}

export function mapGiteeIssueDetail(
  issue: GiteeIssuePayload,
  comments: GiteeIssueCommentPayload[],
  options: { extraBotLogins?: readonly string[] } = {}
): CodeHostIssueDetail | null {
  const summary = mapGiteeIssueSummary(issue);
  if (!summary) return null;
  return {
    ...summary,
    body: safeString(issue.body),
    comments: comments
      .map((c) => mapGiteeIssueComment(c, summary.url, options))
      .filter((c): c is CodeHostIssueComment => Boolean(c)),
  };
}

function sortByRecency<T extends { updatedAt: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const at = Date.parse(a.updatedAt) || 0;
    const bt = Date.parse(b.updatedAt) || 0;
    return bt - at;
  });
}

/**
 * Merges the `state=open` and `state=progressing` issue lists into one "open tab" view.
 * Per G0 spike, Gitee's `state=open` excludes `progressing` issues entirely, so the open
 * filter must fetch both states, de-duplicate by key, and merge sorted by recency.
 * `totalCount` is the sum of both states' `total_count` so pagination totals stay accurate.
 */
export function mergeOpenAndProgressing(
  openResult: { issues: CodeHostIssueSummary[]; totalCount: number },
  progressingResult: { issues: CodeHostIssueSummary[]; totalCount: number }
): { issues: CodeHostIssueSummary[]; totalCount: number } {
  const seen = new Set<string>();
  const issues: CodeHostIssueSummary[] = [];
  let duplicateCount = 0;
  for (const issue of [...openResult.issues, ...progressingResult.issues]) {
    if (seen.has(issue.key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(issue.key);
    issues.push(issue);
  }
  return {
    issues: sortByRecency(issues),
    totalCount: Math.max(issues.length, openResult.totalCount + progressingResult.totalCount - duplicateCount),
  };
}

export function buildGiteeIssuesListResponse(
  repo: string,
  issues: CodeHostIssueSummary[],
  totalCount: number
): CodeHostIssuesListResponse {
  return {
    provider: "gitee",
    host: "gitee.com",
    repo,
    issues,
    totalCount,
  };
}
