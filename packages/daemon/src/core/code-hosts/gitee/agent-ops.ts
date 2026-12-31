import { formatMessage, normalizeCodeHostState, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CodeHostError,
  GITEE_ISSUE_KEY_RE,
  type CodeHostCheckItem,
  type CodeHostChecksSummary,
  type CodeHostCreatePullInput,
  type CodeHostCreatePullResult,
  type CodeHostIssueComment,
  type CodeHostIssueDetail,
  type CodeHostPullDetails,
  type CodeHostRepoRef,
  type CodeHostResourceRef,
  type CodeHostReviewComment,
} from "../types.js";
import { redactGiteeSecrets, type GiteeClient } from "./client.js";
import { GITEE_HOST } from "./parser.js";

export const MAX_CODE_HOST_COMMENT_LENGTH = 65_536;

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,191}$/;
const GITEE_BOT_LOGIN_RE = /(?:^|[-_])(bot|robot|ci)$|\[bot\]$/i;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;

function assertSafeRepoParts(repoRaw: string, locale: ResolvedUiLocale): { owner: string; repo: string; slug: string } {
  const cleaned = repoRaw.trim().replace(/\.git$/i, "");
  const parts = cleaned.split("/");
  if (parts.length !== 2) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
  }
  const [owner, repo] = parts;
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !OWNER_RE.test(owner) ||
    !REPO_RE.test(repo)
  ) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
  }
  return {
    owner: owner.toLowerCase(),
    repo: repo.toLowerCase(),
    slug: `${owner.toLowerCase()}/${repo.toLowerCase()}`,
  };
}

function repoApiBase(repoRaw: string, locale: ResolvedUiLocale): { base: string; owner: string; repo: string; slug: string } {
  const parsed = assertSafeRepoParts(repoRaw, locale);
  return {
    ...parsed,
    base: `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
  };
}

function sanitizeOptionalText(value: unknown): string {
  return typeof value === "string" ? redactGiteeSecrets(value) : "";
}

function isGiteeBotUser(user?: { type?: unknown; login?: unknown } | null): boolean {
  if (!user) return false;
  if (typeof user.type === "string" && user.type.toLowerCase() === "bot") return true;
  const login = typeof user.login === "string" ? user.login.trim() : "";
  return Boolean(login && GITEE_BOT_LOGIN_RE.test(login));
}

function assertValidBranchName(raw: string, locale: ResolvedUiLocale): string {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.includes("\\") || trimmed.includes("..")) {
    throw new CodeHostError("invalid", formatMessage("codeHost.prHeadRequired", locale), "gitee");
  }
  return trimmed;
}

/**
 * Formats the `head` field for Gitee `POST /repos/{owner}/{repo}/pulls`.
 * Per G0 spike verification (Section 3, G6):
 * - Same-repository PRs pass bare `branch`.
 * - Cross-fork PRs pass `path_with_namespace:branch` (e.g. `fork_owner/fork_repo:feat`),
 *   NOT `username:branch` used by `GET /pulls`.
 */
export function formatGiteeCreatePullHead(
  targetRepoSlug: string,
  headBranch: string,
  headRepo: string | undefined,
  locale: ResolvedUiLocale = "zh-CN"
): string {
  const target = assertSafeRepoParts(targetRepoSlug, locale);
  const branch = assertValidBranchName(headBranch, locale);
  if (!headRepo?.trim()) return branch;
  const source = assertSafeRepoParts(headRepo, locale);
  if (source.slug === target.slug) return branch;
  return `${source.slug}:${branch}`;
}

interface RawGiteeRepo {
  default_branch?: unknown;
}

interface RawGiteeReviewer {
  login?: unknown;
  accept?: unknown;
}

interface RawGiteePull {
  id?: unknown;
  number?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  html_url?: unknown;
  updated_at?: unknown;
  draft?: unknown;
  mergeable?: unknown;
  can_merge_check?: unknown;
  comments?: unknown;
  head?: {
    ref?: unknown;
    label?: unknown;
    sha?: unknown;
    repo?: { full_name?: unknown } | null;
    user?: { login?: unknown } | null;
  } | null;
  base?: {
    ref?: unknown;
    label?: unknown;
  } | null;
  assignees?: RawGiteeReviewer[];
  assignees_number?: unknown;
  testers?: RawGiteeReviewer[];
  testers_number?: unknown;
  api_reviewers?: RawGiteeReviewer[];
  api_reviewers_number?: unknown;
}

interface RawGiteePullComment {
  id?: unknown;
  comment_type?: unknown;
  body?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  path?: unknown;
  position?: unknown;
  original_position?: unknown;
  new_line?: unknown;
  resolved?: unknown;
  user?: { type?: unknown; login?: unknown; avatar_url?: unknown } | null;
}

interface RawGiteeCheckRun {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  details_url?: unknown;
  output?: { title?: unknown; summary?: unknown } | null;
  started_at?: unknown;
  completed_at?: unknown;
}

interface RawGiteeCheckRunsEnvelope {
  total_count?: unknown;
  check_runs?: unknown;
}

interface RawGiteeIssue {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  issue_state?: unknown;
  issue_state_detail?: { title?: unknown } | null;
  html_url?: unknown;
  updated_at?: unknown;
  comments?: unknown;
  user?: { login?: unknown } | null;
  assignee?: { login?: unknown } | null;
  labels?: Array<{ name?: unknown; color?: unknown }>;
}

interface RawGiteeIssueComment {
  id?: unknown;
  body?: unknown;
  created_at?: unknown;
  user?: { type?: unknown; login?: unknown } | null;
}

function deriveGiteeReviewDecision(pull: RawGiteePull): string {
  const groups: Array<{ items: RawGiteeReviewer[]; required: number }> = [
    {
      items: Array.isArray(pull.assignees) ? pull.assignees : [],
      required: typeof pull.assignees_number === "number" ? pull.assignees_number : 0,
    },
    {
      items: Array.isArray(pull.testers) ? pull.testers : [],
      required: typeof pull.testers_number === "number" ? pull.testers_number : 0,
    },
    {
      items: Array.isArray(pull.api_reviewers) ? pull.api_reviewers : [],
      required: typeof pull.api_reviewers_number === "number" ? pull.api_reviewers_number : 0,
    },
  ];
  const hasAny = groups.some((g) => g.items.length > 0 || g.required > 0);
  if (!hasAny) return "none";
  for (const g of groups) {
    if (g.required > 0) {
      const acceptedCount = g.items.filter((r) => r?.accept === true).length;
      if (acceptedCount < g.required) return "pending";
    } else if (g.items.length > 0 && g.items.some((r) => r?.accept === false)) {
      return "pending";
    }
  }
  return "approved";
}

function classifyCheckOutcome(item: CodeHostCheckItem): "passed" | "failed" | "pending" {
  const c = (item.conclusion || "").toUpperCase();
  const s = (item.status || "").toUpperCase();
  if (["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED"].includes(c)) {
    return "failed";
  }
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c)) return "passed";
  if (s === "COMPLETED" && !c) return "passed";
  return "pending";
}

function toLineNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : undefined;
}

export async function createGiteePull(
  client: GiteeClient,
  repo: CodeHostRepoRef,
  input: CodeHostCreatePullInput,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<CodeHostCreatePullResult> {
  const { base: apiBase, slug } = repoApiBase(repo.repo, locale);
  const title = input.title.trim();
  if (!title) {
    throw new CodeHostError("invalid", formatMessage("codeHost.prTitleRequired", locale), "gitee");
  }
  const head = formatGiteeCreatePullHead(slug, input.head, input.headRepo, locale);

  let baseBranch = input.base?.trim() || "";
  if (!baseBranch) {
    const repoRes = await client.get<RawGiteeRepo>(apiBase);
    baseBranch = typeof repoRes.data?.default_branch === "string" ? repoRes.data.default_branch.trim() : "";
  }
  if (!baseBranch) {
    throw new CodeHostError("invalid", formatMessage("codeHost.prBaseRequired", locale), "gitee");
  }

  const payload: Record<string, unknown> = {
    title,
    head,
    base: baseBranch,
    body: input.body ?? "",
  };
  if (input.draft !== undefined) payload.draft = Boolean(input.draft);
  if (input.pruneSourceBranch !== undefined) payload.prune_source_branch = Boolean(input.pruneSourceBranch);
  if (input.closeRelatedIssue !== undefined) payload.close_related_issue = Boolean(input.closeRelatedIssue);
  if (input.issue?.trim()) {
    const rawIssue = input.issue.trim();
    payload.issue = GITEE_ISSUE_KEY_RE.test(rawIssue) ? rawIssue.toUpperCase() : rawIssue;
  }

  // POST requests are never retried by GiteeClient.
  const res = await client.request<RawGiteePull>("POST", `${apiBase}/pulls`, { body: payload });
  const pr = res.data;
  const num = typeof pr?.number === "number" && Number.isInteger(pr.number) && pr.number > 0 ? pr.number : undefined;
  const key = num !== undefined ? String(num) : "";
  const url =
    typeof pr?.html_url === "string" && pr.html_url.trim()
      ? redactGiteeSecrets(pr.html_url.trim())
      : `https://${GITEE_HOST}/${slug}/pulls/${key}`;

  return {
    provider: "gitee",
    host: GITEE_HOST,
    repo: slug,
    key,
    ...(num !== undefined ? { number: num } : {}),
    url,
    title: sanitizeOptionalText(pr?.title) || title,
    state: normalizeCodeHostState(typeof pr?.state === "string" ? pr.state : "open"),
    ...(typeof pr?.draft === "boolean" ? { isDraft: pr.draft } : input.draft !== undefined ? { isDraft: input.draft } : {}),
    head,
    base: baseBranch,
  };
}

export async function commentGiteePull(
  client: GiteeClient,
  ref: CodeHostResourceRef,
  body: string,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<{ ok: true; url?: string; output?: string }> {
  const { base: apiBase, slug } = repoApiBase(ref.repo, locale);
  const prKey = ref.key.trim();
  if (!/^[1-9]\d*$/.test(prKey)) {
    throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
  }
  const trimmed = body.trim();
  if (!trimmed) {
    throw new CodeHostError("invalid", formatMessage("codeHost.emptyComment", locale), "gitee");
  }
  if (trimmed.length > MAX_CODE_HOST_COMMENT_LENGTH) {
    throw new CodeHostError(
      "invalid",
      formatMessage("codeHost.commentTooLong", locale, { max: MAX_CODE_HOST_COMMENT_LENGTH }),
      "gitee"
    );
  }

  // POST requests are never retried by GiteeClient.
  const res = await client.request<RawGiteePullComment>(
    "POST",
    `${apiBase}/pulls/${encodeURIComponent(prKey)}/comments`,
    { body: { body: trimmed } }
  );
  const url =
    typeof res.data?.html_url === "string" && res.data.html_url.trim()
      ? redactGiteeSecrets(res.data.html_url.trim())
      : `https://${GITEE_HOST}/${slug}/pulls/${prKey}`;
  return { ok: true, url };
}

export async function findGiteePullForBranch(
  client: GiteeClient,
  repo: CodeHostRepoRef,
  branch: string,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<CodeHostResourceRef | undefined> {
  const { base: apiBase, slug } = repoApiBase(repo.repo, locale);
  const cleanBranch = branch.trim();
  if (!cleanBranch || cleanBranch === "HEAD") return undefined;

  // Per G0 spike: pass bare branch name so same-repo, same-name fork, and renamed fork PRs all match.
  const res = await client.get<RawGiteePull[]>(`${apiBase}/pulls`, {
    query: { state: "open", head: cleanBranch, per_page: 20 },
  });
  const list = Array.isArray(res.data) ? res.data : [];
  if (list.length === 0) return undefined;

  const exactSameRepo = list.find((pr) => {
    const fullName = typeof pr?.head?.repo?.full_name === "string" ? pr.head.repo.full_name.toLowerCase() : "";
    return fullName === slug;
  });
  const chosen = exactSameRepo ?? list[0];
  const num = typeof chosen?.number === "number" && Number.isInteger(chosen.number) && chosen.number > 0 ? chosen.number : undefined;
  if (num === undefined) return undefined;
  return {
    provider: "gitee",
    host: GITEE_HOST,
    repo: slug,
    kind: "pull",
    key: String(num),
    number: num,
    url: `https://${GITEE_HOST}/${slug}/pulls/${num}`,
  };
}

export async function readGiteePullDetails(
  client: GiteeClient,
  ref: CodeHostResourceRef,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<{ account: string; details: CodeHostPullDetails }> {
  const { base: apiBase, slug } = repoApiBase(ref.repo, locale);
  const prKey = ref.key.trim();
  if (!/^[1-9]\d*$/.test(prKey)) {
    throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "gitee");
  }
  const prNum = Number(prKey);

  const [prRes, commentsRes] = await Promise.all([
    client.get<RawGiteePull>(`${apiBase}/pulls/${encodeURIComponent(prKey)}`),
    client.get<RawGiteePullComment[]>(`${apiBase}/pulls/${encodeURIComponent(prKey)}/comments`, {
      query: { per_page: 50 },
    }),
  ]);
  const pr = prRes.data;
  const rawComments = Array.isArray(commentsRes.data) ? commentsRes.data : [];

  const commentsList: CodeHostReviewComment[] = rawComments.map((c, idx) => {
    const path = typeof c?.path === "string" && c.path.trim() ? c.path.trim() : undefined;
    const isDiff = c?.comment_type === "diff_comment" || Boolean(path);
    const line = toLineNumber(c?.new_line) ?? toLineNumber(c?.position) ?? toLineNumber(c?.original_position);
    return {
      id: String(c?.id ?? idx),
      author: typeof c?.user?.login === "string" && c.user.login ? c.user.login : "ghost",
      isBot: isGiteeBotUser(c?.user),
      createdAt: typeof c?.created_at === "string" ? c.created_at : "",
      updatedAt: typeof c?.updated_at === "string" ? c.updated_at : typeof c?.created_at === "string" ? c.created_at : "",
      body: sanitizeOptionalText(c?.body),
      url:
        typeof c?.html_url === "string" && c.html_url.trim()
          ? redactGiteeSecrets(c.html_url.trim())
          : `https://${GITEE_HOST}/${slug}/pulls/${prKey}`,
      ...(path ? { path } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(typeof c?.resolved === "boolean" ? { isResolved: c.resolved } : {}),
      category: isDiff ? "review_thread" : "issue_comment",
    };
  });

  const checksList: CodeHostCheckItem[] = [];
  const checksSummary: CodeHostChecksSummary = { passed: 0, failed: 0, pending: 0 };
  const headSha = typeof pr?.head?.sha === "string" ? pr.head.sha.trim() : "";
  if (headSha) {
    try {
      const checkQuery: Record<string, string | number> = { per_page: 50 };
      if (typeof pr?.id === "number" && Number.isFinite(pr.id)) {
        checkQuery.pull_request_id = pr.id;
      }
      const checkRes = await client.get<RawGiteeCheckRunsEnvelope>(
        `${apiBase}/commits/${encodeURIComponent(headSha)}/check-runs`,
        { query: checkQuery }
      );
      // Per G0 spike: Gitee returns `{ total_count, check_runs: [] }`.
      const runs = Array.isArray(checkRes.data?.check_runs)
        ? (checkRes.data.check_runs as RawGiteeCheckRun[])
        : [];
      for (const run of runs) {
        const item: CodeHostCheckItem = {
          id: String(run?.id ?? run?.name ?? checksList.length),
          name: typeof run?.name === "string" && run.name ? run.name : "check",
          kind: "check_run",
          status: typeof run?.status === "string" ? run.status.toUpperCase() : "QUEUED",
          conclusion: typeof run?.conclusion === "string" ? run.conclusion.toUpperCase() : "",
          ...(typeof (run?.details_url ?? run?.html_url) === "string"
            ? { detailsUrl: redactGiteeSecrets(String(run.details_url ?? run.html_url)) }
            : {}),
          ...(typeof run?.output?.title === "string" ? { title: sanitizeOptionalText(run.output.title) } : {}),
          ...(typeof run?.output?.summary === "string" ? { summary: sanitizeOptionalText(run.output.summary) } : {}),
          ...(typeof run?.started_at === "string" ? { startedAt: run.started_at } : {}),
          ...(typeof run?.completed_at === "string" ? { completedAt: run.completed_at } : {}),
        };
        checksList.push(item);
        checksSummary[classifyCheckOutcome(item)] += 1;
      }
    } catch {
      // Check-runs are optional on Gitee; do not fail PR view when unavailable.
    }
  }

  const rawState = typeof pr?.state === "string" ? pr.state : "open";
  const mergeable = typeof pr?.mergeable === "boolean" ? (pr.mergeable ? "MERGEABLE" : "CONFLICTING") : undefined;
  const lastComment = commentsList.length > 0 ? commentsList[commentsList.length - 1]?.updatedAt : undefined;
  const details: CodeHostPullDetails = {
    provider: "gitee",
    host: GITEE_HOST,
    repo: slug,
    kind: "pull",
    key: prKey,
    number: prNum,
    url: `https://${GITEE_HOST}/${slug}/pulls/${prKey}`,
    title: sanitizeOptionalText(pr?.title) || `#${prKey}`,
    state: normalizeCodeHostState(rawState),
    rawState,
    updatedAt: typeof pr?.updated_at === "string" ? pr.updated_at : "",
    comments: typeof pr?.comments === "number" ? pr.comments : commentsList.length,
    ...(lastComment ? { lastComment } : {}),
    review: deriveGiteeReviewDecision(pr),
    ...(mergeable ? { mergeable } : {}),
    ...(typeof pr?.can_merge_check === "boolean" ? { canMergeCheck: pr.can_merge_check } : {}),
    ...(typeof pr?.draft === "boolean" ? { isDraft: pr.draft } : {}),
    ...(typeof pr?.head?.ref === "string" ? { headRefName: pr.head.ref } : {}),
    ...(typeof pr?.base?.ref === "string" ? { baseRefName: pr.base.ref } : {}),
    ...(headSha ? { head: headSha } : {}),
    ...(checksList.length > 0 ? { checksList, checksSummary } : {}),
    commentsList,
  };

  return { account: "", details };
}

export async function getGiteeIssueDetail(
  client: GiteeClient,
  ref: CodeHostResourceRef,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<CodeHostIssueDetail> {
  const { base: apiBase, slug } = repoApiBase(ref.repo, locale);
  const rawKey = ref.key.trim();
  if (!GITEE_ISSUE_KEY_RE.test(rawKey)) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidIssueUrl", locale), "gitee");
  }
  // Per G0 spike: Gitee API v5 returns 500 on lowercase issue keys.
  const key = rawKey.toUpperCase();

  const [issueRes, commentsRes] = await Promise.all([
    client.get<RawGiteeIssue>(`${apiBase}/issues/${encodeURIComponent(key)}`),
    client.get<RawGiteeIssueComment[]>(`${apiBase}/issues/${encodeURIComponent(key)}/comments`, {
      query: { per_page: 50 },
    }),
  ]);
  const issue = issueRes.data;
  const rawComments = Array.isArray(commentsRes.data) ? commentsRes.data : [];
  const stateStr = typeof issue?.state === "string" ? issue.state : "open";
  const rawState =
    (typeof issue?.issue_state_detail?.title === "string" && issue.issue_state_detail.title.trim()) ||
    (typeof issue?.issue_state === "string" && issue.issue_state.trim()) ||
    stateStr;
  const url = `https://${GITEE_HOST}/${slug}/issues/${key}`;

  const comments: CodeHostIssueComment[] = rawComments.map((c, idx) => ({
    id: String(c?.id ?? idx),
    author: typeof c?.user?.login === "string" && c.user.login ? c.user.login : "ghost",
    isBot: isGiteeBotUser(c?.user),
    body: sanitizeOptionalText(c?.body),
    createdAt: typeof c?.created_at === "string" ? c.created_at : "",
    url,
  }));

  const labels = (Array.isArray(issue?.labels) ? issue.labels : [])
    .filter((l): l is { name: string; color?: unknown } => typeof l?.name === "string" && Boolean(l.name.trim()))
    .map((l) => ({
      name: l.name.trim(),
      color: typeof l.color === "string" && l.color.trim() ? l.color.trim() : "6e7781",
    }));

  const assignees =
    typeof issue?.assignee?.login === "string" && issue.assignee.login.trim()
      ? [issue.assignee.login.trim()]
      : [];

  return {
    provider: "gitee",
    host: GITEE_HOST,
    key,
    title: sanitizeOptionalText(issue?.title) || key,
    state: normalizeCodeHostState(stateStr),
    rawState,
    url,
    author: typeof issue?.user?.login === "string" && issue.user.login ? issue.user.login : "ghost",
    labels,
    assignees,
    commentsCount: typeof issue?.comments === "number" ? issue.comments : comments.length,
    updatedAt: typeof issue?.updated_at === "string" ? issue.updated_at : "",
    body: sanitizeOptionalText(issue?.body),
    comments,
  };
}
