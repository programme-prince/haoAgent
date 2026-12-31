import type {
  CodeHostCheckItem,
  CodeHostChecksSummary,
  CodeHostLinkedIssue,
  CodeHostPullDetails,
  CodeHostRepoRef,
  CodeHostResourceRef,
  CodeHostReviewComment,
  CodeHostState,
} from "../types.js";
import { normalizeCodeHostState } from "../types.js";

/**
 * PR / comment / review mapping for Gitee OpenAPI v5 payloads.
 * Field decisions follow the G0 spike results (docs/gitee-g0-spike-results.md §3 G3):
 * - inline comments: `comment_type === "diff_comment"` (fallback `Boolean(path)`);
 *   line number is `new_line ?? position ?? original_position` (`position` is often null);
 * - review state: `assignees`/`testers`/`api_reviewers` with per-user `accept` booleans,
 *   plus `mergeable` (no conflicts) and `can_merge_check` (gates/approvals all pass);
 * - `resolved` is a real boolean on diff comments (`pr_comment` is null); no `outdated` field.
 */

export interface GiteeUserBrief {
  login?: string;
  type?: string;
  avatar_url?: string;
}

export interface GiteePullHead {
  label?: string;
  ref?: string;
  sha?: string;
  repo?: { full_name?: string; path_with_namespace?: string } | null;
  user?: GiteeUserBrief | null;
}

export interface GiteePullReviewer {
  login?: string;
  type?: string;
  accept?: boolean;
}

export interface GiteePullRaw {
  number?: number;
  title?: string;
  state?: string;
  draft?: boolean;
  updated_at?: string;
  created_at?: string;
  mergeable?: boolean;
  can_merge_check?: boolean;
  head?: GiteePullHead;
  base?: GiteePullHead;
  assignees?: GiteePullReviewer[];
  testers?: GiteePullReviewer[];
  api_reviewers?: GiteePullReviewer[];
  assignees_number?: number;
  testers_number?: number;
  api_reviewers_number?: number;
  comments_count?: number;
  html_url?: string;
  web_url?: string;
}

export interface GiteePullCommentRaw {
  id?: number | string;
  comment_type?: string;
  path?: string | null;
  position?: number | null;
  original_position?: number | null;
  new_line?: number | null;
  created_at?: string;
  updated_at?: string;
  body?: string;
  html_url?: string;
  resolved?: boolean | null;
  user?: GiteeUserBrief | null;
}

export interface GiteeLinkedIssueRaw {
  number?: string;
  title?: string;
  state?: string;
  html_url?: string;
}

/**
 * Bot detection per G0 spike §3-G3: Gitee CI bots report `user.type === "User"`,
 * so rely on naming rules plus an extensible extra list.
 */
export const GITEE_BUILTIN_BOT_LOGIN_RE = /(?:^|[-_])(bot|robot|ci)$/i;

export function isGiteeBotAuthor(
  user: GiteeUserBrief | null | undefined,
  extraBotLogins?: readonly string[]
): boolean {
  const login = (user?.login ?? "").trim();
  if (!login) return false;
  if (user?.type === "Bot") return true;
  if (extraBotLogins?.some((name) => name.trim().toLowerCase() === login.toLowerCase())) return true;
  if (login.endsWith("[bot]")) return true;
  return GITEE_BUILTIN_BOT_LOGIN_RE.test(login);
}

const REVIEW_ACCEPT_RATIO_EPSILON = 0;

function mapAllReviewersState(raw: GiteePullRaw): string | undefined {
  const groups: Array<[GiteePullReviewer[] | undefined, number | undefined]> = [
    [raw.assignees, raw.assignees_number],
    [raw.testers, raw.testers_number],
    [raw.api_reviewers, raw.api_reviewers_number],
  ];
  let anyMet = false;
  let anyPending = false;
  let anyOptionalAccepted = false;

  for (const [reviewers, requiredCount] of groups) {
    if (!reviewers || reviewers.length === 0) continue;
    const accepted = reviewers.filter((r) => r.accept === true).length;
    const required = typeof requiredCount === "number" ? Math.max(0, requiredCount) : 1;
    // Gitee's approval model only has accept true/false — no changes_requested.
    if (required === 0) {
      if (accepted > REVIEW_ACCEPT_RATIO_EPSILON) anyOptionalAccepted = true;
      continue;
    }
    if (accepted >= required) anyMet = true;
    else anyPending = true;
  }

  if (anyPending) return "PENDING";
  if (anyMet || anyOptionalAccepted) return "APPROVED";
  return undefined;
}

export function mapGiteePullState(rawState?: string): CodeHostState {
  return normalizeCodeHostState(rawState);
}

export function buildGiteePullUrl(repo: string, number: number): string {
  return `https://gitee.com/${repo}/pulls/${number}`;
}

export function mapGiteePullDetails(
  ref: CodeHostResourceRef,
  raw: GiteePullRaw,
  options: {
    linkedIssues?: GiteeLinkedIssueRaw[];
    commentsList?: CodeHostReviewComment[];
    totalComments?: number;
  } = {}
): CodeHostPullDetails {
  const repo = ref.repo;
  const number = ref.number ?? Number(ref.key);
  const rawState = raw.state ?? "open";
  const review = mapAllReviewersState(raw);

  // mergeable=false means conflicts; can_merge_check=false means gates/approvals pending.
  const mergeable =
    raw.mergeable === false ? "CONFLICTING" : raw.mergeable === true ? "MERGEABLE" : undefined;
  const canMergeCheck = typeof raw.can_merge_check === "boolean" ? raw.can_merge_check : undefined;

  const linkedIssues: CodeHostLinkedIssue[] = (options.linkedIssues ?? [])
    .filter((issue) => Boolean(issue.number && issue.html_url))
    .map((issue) => {
      const issueRawState = issue.state ?? "open";
      return {
        key: String(issue.number),
        title: issue.title ?? "",
        state: normalizeCodeHostState(issueRawState),
        rawState: issueRawState,
        url: String(issue.html_url),
      };
    });

  return {
    ...ref,
    provider: "gitee",
    host: "gitee.com",
    repo,
    kind: "pull",
    key: String(number),
    number,
    url: ref.url,
    title: raw.title ?? "",
    state: mapGiteePullState(rawState),
    rawState,
    updatedAt: raw.updated_at ?? raw.created_at ?? "",
    comments: options.totalComments ?? raw.comments_count ?? options.commentsList?.length ?? 0,
    ...(review ? { review } : {}),
    ...(canMergeCheck !== undefined ? { canMergeCheck } : {}),
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(typeof raw.draft === "boolean" ? { isDraft: raw.draft } : {}),
    ...(raw.head?.ref ? { headRefName: String(raw.head.ref) } : {}),
    ...(raw.base?.ref ? { baseRefName: String(raw.base.ref) } : {}),
    ...(raw.head?.sha ? { head: String(raw.head.sha) } : {}),
    ...(options.commentsList !== undefined ? { commentsList: options.commentsList } : {}),
    ...(linkedIssues.length > 0 ? { linkedIssues } : {}),
    // No check-runs data is surfaced in G3 (per-repo adoption is near-zero per G0 §1-8);
    // checksList stays undefined so the panel renders the degraded "view in Gitee" state.
  };
}

export function mapGiteePullComments(
  rawComments: GiteePullCommentRaw[],
  fallbackUrl: string,
  options: { extraBotLogins?: readonly string[] } = {}
): CodeHostReviewComment[] {
  const comments: CodeHostReviewComment[] = [];
  for (const raw of rawComments) {
    if (raw.id === undefined) continue;
    const isInline =
      raw.comment_type === "diff_comment" || Boolean(raw.path);
    const rawLine =
      raw.new_line ?? raw.position ?? raw.original_position ?? undefined;
    const line = typeof rawLine === "number" && Number.isFinite(rawLine) ? rawLine : undefined;
    const createdAt = raw.created_at ?? raw.updated_at ?? "";
    comments.push({
      id: String(raw.id),
      ...(isInline ? { threadId: `gitee-diff-${raw.id}` } : {}),
      author: raw.user?.login ?? "ghost",
      ...(raw.user?.avatar_url ? { authorAvatarUrl: raw.user.avatar_url } : {}),
      isBot: isGiteeBotAuthor(raw.user, options.extraBotLogins),
      createdAt,
      updatedAt: raw.updated_at ?? createdAt,
      body: raw.body ?? "",
      url: raw.html_url ?? fallbackUrl,
      ...(isInline && raw.path ? { path: raw.path } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(isInline && typeof raw.resolved === "boolean" ? { isResolved: raw.resolved } : isInline ? { isResolved: false } : {}),
      category: isInline ? "review_thread" : "issue_comment",
    });
  }
  comments.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return comments;
}

/**
 * Checks are not mapped in G3: Gitee check-runs are read via a separate reader
 * (`readGiteeCheckRuns` in gitee-checks.ts) and surfaced only when present.
 */
export function summarizeGiteeChecks(items: CodeHostCheckItem[]): CodeHostChecksSummary {
  const summary: CodeHostChecksSummary = { passed: 0, failed: 0, pending: 0 };
  for (const item of items) {
    const conclusion = (item.conclusion || "").toLowerCase();
    if (["success", "neutral", "skipped"].includes(conclusion)) summary.passed += 1;
    else if (["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"].includes(conclusion)) summary.failed += 1;
    else summary.pending += 1;
  }
  return summary;
}

/**
 * Choose the PR that best matches the current repo/fork when several open PRs
 * share the same branch name (G0 §3-G3: prefer current-user fork, then same-repo PR).
 */
export function pickGiteePullForBranch(
  repo: CodeHostRepoRef,
  branch: string,
  candidates: Array<{ number?: number; head?: GiteePullHead; state?: string; html_url?: string; web_url?: string }>,
  currentLogin?: string
): { number: number; url: string } | undefined {
  const [owner] = repo.repo.split("/");
  const scored = candidates
    .filter((c) => typeof c.number === "number" && c.number > 0)
    .map((c) => {
      const headRepoName = c.head?.repo?.full_name ?? c.head?.repo?.path_with_namespace ?? "";
      const headUser = c.head?.user?.login ?? "";
      let score = 0;
      if ((c.state ?? "").toLowerCase() === "open") score += 4;
      if (currentLogin && headUser.toLowerCase() === currentLogin.toLowerCase()) score += 3;
      if (headRepoName.toLowerCase() === repo.repo.toLowerCase()) score += 2;
      else if (owner && headUser.toLowerCase() === owner.toLowerCase()) score += 1;
      return { candidate: c, score };
    })
    .sort((a, b) => b.score - a.score);
  const best = scored[0]?.candidate;
  if (!best?.number) return undefined;
  return {
    number: best.number,
    url: best.html_url ?? best.web_url ?? buildGiteePullUrl(repo.repo, best.number),
  };
}
