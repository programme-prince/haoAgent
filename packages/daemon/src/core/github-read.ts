import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  formatMessage,
  type GitHubCheckItem,
  type GitHubChecksSummary,
  type GitHubDetails,
  type GitHubFailure,
  type GitHubLinkedIssue,
  type GitHubMergeMethod,
  type GitHubResource,
  type GitHubReviewComment,
  type ResolvedUiLocale,
  type SharedMessageKey,
} from "@haoagent/shared";

const run = promisify(execFile);
const slug = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;

export function githubRepository(remote: string) {
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^?#]+?)\/?$/i
    .exec(remote.trim())?.[1].replace(/\.git$/i, "");
  return repo && slug.test(repo) && !/\/(?:\.|\.\.)$/.test(repo) ? repo : undefined;
}

export function assertValidGitHubRepo(raw: string, locale: ResolvedUiLocale = "zh-CN"): string {
  const trimmed = raw.trim().toLowerCase();
  if (!slug.test(trimmed) || /\/(?:\.|\.\.)$/.test(trimmed)) {
    throw new GitHubError("invalid", formatMessage("codeHost.invalidRepo", locale), "codeHost.invalidRepo");
  }
  return trimmed;
}

export function parseGitHub(
  raw: string,
  kind: GitHubResource["kind"],
  locale: ResolvedUiLocale = "zh-CN"
): GitHubResource {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/i.exec(raw.trim());
  if (!m || !slug.test(m[1]) || /\/(?:\.|\.\.)$/.test(m[1]) || m[2].toLowerCase() !== kind || !Number.isSafeInteger(Number(m[3]))) {
    const key: SharedMessageKey = kind === "pull" ? "codeHost.invalidPullUrl" : "codeHost.invalidIssueUrl";
    throw new GitHubError("invalid", formatMessage(key, locale), key);
  }
  const repo = m[1].toLowerCase();
  return {
    provider: "github",
    host: "github.com",
    repo,
    kind,
    key: m[3],
    number: Number(m[3]),
    url: `https://github.com/${repo}/${kind}/${m[3]}`,
  };
}

export class GitHubError extends Error {
  constructor(
    readonly code: GitHubFailure,
    message: string,
    readonly messageKey?: SharedMessageKey
  ) {
    super(message);
  }
}

export function readFailure(reason: string, locale: ResolvedUiLocale = "zh-CN"): GitHubError {
  if (/rate.?limit|429|abuse detection/i.test(reason))
    return new GitHubError("rate", formatMessage("codeHost.rateLimited", locale), "codeHost.rateLimited");
  if (/401|auth login|not logged|bad credentials|authentication required|ENOENT/i.test(reason))
    return new GitHubError("login", formatMessage("codeHost.loginRequired", locale), "codeHost.loginRequired");
  if (/403|404|forbidden|not.found|could not resolve to|not accessible|permission/i.test(reason))
    return new GitHubError("forbidden", formatMessage("codeHost.forbidden", locale), "codeHost.forbidden");
  if (/connect|network|timeout|timed out|no such host|dial tcp|ENOTFOUND|offline|TLS handshake|EOF/i.test(reason))
    return new GitHubError("offline", formatMessage("codeHost.offline", locale), "codeHost.offline");
  return new GitHubError("unknown", formatMessage("codeHost.readFailed", locale), "codeHost.readFailed");
}

export async function runGh(args: string[], timeout = 15_000, maxBuffer = 1024 * 1024): Promise<string> {
  try {
    const { stdout } = await run("gh", args, {
      windowsHide: true,
      timeout,
      maxBuffer,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    return stdout;
  } catch (e) {
    if (e instanceof GitHubError) throw e;
    const error = e as { stderr?: string; stdout?: string; code?: string; killed?: boolean; message?: string };
    throw readFailure(error.killed ? "timeout" : [error.code, error.stderr, error.message].filter(Boolean).join(" "));
  }
}

export type GitHubReader = (ref: GitHubResource) => Promise<{ account: string; details: GitHubDetails }>;

interface RawCheckNode {
  __typename?: string;
  databaseId?: number | string;
  id?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
  title?: string;
  summary?: string;
  description?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  checkSuite?: { workflowRun?: { databaseId?: number | string } };
}

interface RawCommentNode {
  id?: string;
  body?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  author?: { __typename?: string; login?: string; avatarUrl?: string } | null;
}

interface RawReviewThreadNode {
  id?: string;
  isResolved?: boolean;
  isOutdated?: boolean;
  path?: string;
  line?: number | null;
  startLine?: number | null;
  comments?: { nodes?: RawCommentNode[] };
}

interface NodeFields {
  title: string;
  number: number;
  state: string;
  updatedAt: string;
  isDraft?: boolean;
  headRefName?: string;
  baseRefName?: string;
  mergeStateStatus?: string;
  comments: { totalCount: number; nodes: RawCommentNode[] };
  reviewDecision?: string;
  reviews?: { nodes: { updatedAt: string }[] };
  mergeable?: string;
  headRefOid?: string;
  commits?: {
    nodes: {
      commit: {
        statusCheckRollup?: {
          state: string;
          contexts?: { nodes?: RawCheckNode[] };
        };
      };
    }[];
  };
  reviewThreads?: { nodes?: RawReviewThreadNode[] };
  closingIssuesReferences?: { nodes?: GitHubLinkedIssue[] };
}

function classifyCheckOutcome(item: GitHubCheckItem): "passed" | "failed" | "pending" {
  const c = (item.conclusion || "").toUpperCase();
  const s = (item.status || "").toUpperCase();
  if (["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(c)) {
    return "failed";
  }
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c)) {
    return "passed";
  }
  if (s === "COMPLETED" && !c) return "passed";
  return "pending";
}

function isBotAuthor(author?: { __typename?: string; login?: string } | null): boolean {
  if (!author) return false;
  if (author.__typename === "Bot") return true;
  const login = (author.login || "").toLowerCase();
  return (
    login.endsWith("[bot]") ||
    login === "github-actions" ||
    login === "github-advanced-security" ||
    login === "dependabot" ||
    login === "codecov" ||
    login === "vercel"
  );
}

export function parsePullDetailsFromGraphql(ref: GitHubResource, node: NodeFields): GitHubDetails {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const rawContexts = rollup?.contexts?.nodes ?? [];
  const checksList: GitHubCheckItem[] = [];
  const checksSummary: GitHubChecksSummary = { passed: 0, failed: 0, pending: 0 };

  for (const ctx of rawContexts) {
    if (!ctx) continue;
    if (ctx.__typename === "StatusContext") {
      const state = String(ctx.state || "PENDING").toUpperCase();
      const item: GitHubCheckItem = {
        id: String(ctx.id || ctx.context || checksList.length),
        name: String(ctx.context || "status"),
        kind: "status_context",
        status: state === "PENDING" || state === "EXPECTED" ? "IN_PROGRESS" : "COMPLETED",
        conclusion: state,
        ...(ctx.targetUrl ? { detailsUrl: ctx.targetUrl } : {}),
        ...(ctx.description ? { summary: ctx.description } : {}),
        ...(ctx.createdAt ? { startedAt: ctx.createdAt } : {}),
      };
      checksList.push(item);
      checksSummary[classifyCheckOutcome(item)] += 1;
    } else if (ctx.name) {
      const jobId = ctx.databaseId !== undefined ? String(ctx.databaseId) : undefined;
      const runId = ctx.checkSuite?.workflowRun?.databaseId !== undefined
        ? String(ctx.checkSuite.workflowRun.databaseId)
        : undefined;
      const item: GitHubCheckItem = {
        id: jobId || `${ctx.name}:${checksList.length}`,
        name: ctx.name,
        kind: "check_run",
        status: String(ctx.status || "QUEUED").toUpperCase(),
        conclusion: String(ctx.conclusion || "").toUpperCase(),
        ...(ctx.detailsUrl ? { detailsUrl: ctx.detailsUrl } : {}),
        ...(jobId ? { jobId } : {}),
        ...(runId ? { runId } : {}),
        ...(ctx.title ? { title: ctx.title } : {}),
        ...(ctx.summary ? { summary: ctx.summary } : {}),
        ...(ctx.startedAt ? { startedAt: ctx.startedAt } : {}),
        ...(ctx.completedAt ? { completedAt: ctx.completedAt } : {}),
      };
      checksList.push(item);
      checksSummary[classifyCheckOutcome(item)] += 1;
    }
  }

  const commentsList: GitHubReviewComment[] = [];
  for (const thread of node.reviewThreads?.nodes ?? []) {
    const first = thread?.comments?.nodes?.[0];
    if (!first) continue;
    commentsList.push({
      id: String(first.id || thread.id || commentsList.length),
      threadId: thread.id,
      author: first.author?.login || "ghost",
      authorAvatarUrl: first.author?.avatarUrl,
      isBot: isBotAuthor(first.author),
      createdAt: first.createdAt || node.updatedAt,
      updatedAt: first.updatedAt || first.createdAt || node.updatedAt,
      body: first.body || "",
      url: first.url || ref.url,
      ...(thread.path ? { path: thread.path } : {}),
      ...(typeof thread.startLine === "number" ? { startLine: thread.startLine } : {}),
      ...(typeof thread.line === "number" ? { line: thread.line } : {}),
      isResolved: Boolean(thread.isResolved),
      isOutdated: Boolean(thread.isOutdated),
      category: "review_thread",
    });
  }
  for (const comment of node.comments?.nodes ?? []) {
    if (!comment || !comment.id) continue;
    commentsList.push({
      id: String(comment.id),
      author: comment.author?.login || "ghost",
      authorAvatarUrl: comment.author?.avatarUrl,
      isBot: isBotAuthor(comment.author),
      createdAt: comment.createdAt || node.updatedAt,
      updatedAt: comment.updatedAt || comment.createdAt || node.updatedAt,
      body: comment.body || "",
      url: comment.url || ref.url,
      isResolved: false,
      category: "issue_comment",
    });
  }
  commentsList.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const lastCommentNode = node.comments?.nodes?.[node.comments.nodes.length - 1];
  const linkedIssues = (node.closingIssuesReferences?.nodes ?? []).filter(
    (item): item is GitHubLinkedIssue => Boolean(item && typeof item.number === "number" && item.url)
  );

  return {
    ...ref,
    title: node.title,
    state: node.state,
    updatedAt: node.updatedAt,
    comments: node.comments.totalCount + (node.reviewThreads?.nodes?.length ?? 0),
    lastComment: lastCommentNode?.updatedAt,
    head: node.headRefOid,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    isDraft: node.isDraft,
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    review: node.reviewDecision ?? "NONE",
    lastReview: node.reviews?.nodes?.[0]?.updatedAt,
    checks: rollup?.state ?? "NONE",
    checksList,
    checksSummary,
    commentsList,
    linkedIssues,
  };
}

// Only fixed query operations. Each response identifies its own viewer; never cache private payloads.
export const readGitHub: GitHubReader = async ref => {
  const { repo, kind, number } = parseGitHub(ref.url, ref.kind);
  const [owner, name] = repo.split("/");
  const field = kind === "pull" ? "pullRequest" : "issue";
  const extra = kind === "pull" ? `
    isDraft headRefName baseRefName headRefOid mergeable mergeStateStatus reviewDecision
    reviews(last:1){nodes{updatedAt}}
    closingIssuesReferences(first:10){nodes{number title state url}}
    reviewThreads(first:50){
      nodes{
        id isResolved isOutdated path line startLine
        comments(first:10){
          nodes{ id body url createdAt updatedAt author{ __typename login avatarUrl } }
        }
      }
    }
    commits(last:1){
      nodes{
        commit{
          statusCheckRollup{
            state
            contexts(first:50){
              nodes{
                __typename
                ... on CheckRun {
                  databaseId name status conclusion detailsUrl title summary startedAt completedAt
                  checkSuite { workflowRun { databaseId } }
                }
                ... on StatusContext {
                  id context state targetUrl description createdAt
                }
              }
            }
          }
        }
      }
    }` : "";
  const commentsField =
    kind === "pull"
      // last:30 keeps the newest comments (GitHub returns comment connections in
      // chronological order); first:30 would surface the oldest ones instead.
      ? "comments(last:30){totalCount nodes{id body url createdAt updatedAt author{__typename login avatarUrl}}}"
      : "comments(last:1){totalCount nodes{updatedAt}}";
  const query = `query($owner:String!,$name:String!,$number:Int!){
    viewer{id}
    repository(owner:$owner,name:$name){ nameWithOwner
      resource:${field}(number:$number){
        number title state updatedAt ${commentsField} ${extra}
      }
    }
  }`;
  const stdout = await runGh([
    "api", "--hostname", "github.com", "graphql",
    "-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + number,
  ]);
  const { data, errors } = JSON.parse(stdout);
  if (errors?.length) throw readFailure(JSON.stringify(errors));
  const account = data?.viewer?.id;
  const node: NodeFields = data?.repository?.resource;
  if (!account || !node || data.repository.nameWithOwner.toLowerCase() !== repo || node.number !== number)
    throw readFailure("not found");

  if (kind === "pull") {
    return { account, details: parsePullDetailsFromGraphql(ref, node) };
  }
  return {
    account,
    details: {
      ...ref,
      title: node.title,
      state: node.state,
      updatedAt: node.updatedAt,
      comments: node.comments.totalCount,
      lastComment: node.comments.nodes[0]?.updatedAt,
    },
  };
};

export async function findPullRequestForBranch(
  repoRaw: string,
  branch: string
): Promise<GitHubResource | null> {
  const repo = assertValidGitHubRepo(repoRaw);
  const head = branch.trim();
  if (!head || head === "HEAD") return null;
  const [owner, name] = repo.split("/");
  const query = `query($owner:String!,$name:String!,$head:String!){
    repository(owner:$owner,name:$name){
      pullRequests(headRefName:$head, first:5, orderBy:{field:UPDATED_AT, direction:DESC}){
        nodes{ number state url }
      }
    }
  }`;
  const stdout = await runGh([
    "api", "--hostname", "github.com", "graphql",
    "-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name, "-f", "head=" + head,
  ]);
  const { data, errors } = JSON.parse(stdout);
  if (errors?.length) throw readFailure(JSON.stringify(errors));
  const nodes: Array<{ number: number; state: string; url: string }> =
    data?.repository?.pullRequests?.nodes ?? [];
  if (nodes.length === 0) return null;
  const chosen = nodes.find((n) => n.state === "OPEN") ?? nodes[0];
  return parseGitHub(chosen.url, "pull");
}

const MAX_CHECK_LOG_BYTES = 64 * 1024;
const MAX_CHECK_LOG_LINES = 200;

export function trimCheckLogOutput(raw: string): { log: string; truncated: boolean } {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let truncated = false;
  let slice = lines;
  if (lines.length > MAX_CHECK_LOG_LINES) {
    slice = lines.slice(lines.length - MAX_CHECK_LOG_LINES);
    truncated = true;
  }
  let text = slice.join("\n").trim();
  if (Buffer.byteLength(text, "utf8") > MAX_CHECK_LOG_BYTES) {
    // Cut by UTF-8 bytes (not UTF-16 code units) and avoid splitting a surrogate pair.
    let start = text.length;
    let bytes = 0;
    while (start > 0 && bytes < MAX_CHECK_LOG_BYTES) {
      const code = text.charCodeAt(start - 1);
      bytes += code >= 0x0800 ? 3 : code >= 0x80 ? 2 : 1;
      start--;
    }
    // If the cut lands mid-pair (low surrogate at start), drop one more unit.
    if (start < text.length && start > 0) {
      const first = text.charCodeAt(start);
      const prev = text.charCodeAt(start - 1);
      if (first >= 0xdc00 && first <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
        start--;
      }
    }
    text = text.slice(start);
    truncated = true;
  }
  return { log: text, truncated };
}

export async function readGitHubCheckLog(
  repoRaw: string,
  params: { jobId?: string; runId?: string },
  locale: ResolvedUiLocale = "zh-CN"
): Promise<{ log: string; truncated: boolean }> {
  const repo = assertValidGitHubRepo(repoRaw, locale);
  const jobId = params.jobId?.trim();
  const runId = params.runId?.trim();
  if (jobId && !/^\d+$/.test(jobId))
    throw new GitHubError("invalid", formatMessage("codeHost.invalidJobId", locale), "codeHost.invalidJobId");
  if (runId && !/^\d+$/.test(runId))
    throw new GitHubError("invalid", formatMessage("codeHost.invalidRunId", locale), "codeHost.invalidRunId");
  if (!jobId && !runId)
    throw new GitHubError("invalid", formatMessage("codeHost.missingCheckId", locale), "codeHost.missingCheckId");

  if (jobId) {
    try {
      const stdout = await runGh(
        ["api", "--hostname", "github.com", `repos/${repo}/actions/jobs/${jobId}/logs`],
        20_000,
        4 * 1024 * 1024
      );
      return trimCheckLogOutput(stdout);
    } catch (err) {
      if (!runId) throw err;
    }
  }
  const stdout = await runGh(
    ["run", "view", runId!, "-R", repo, "--log-failed"],
    20_000,
    4 * 1024 * 1024
  );
  return trimCheckLogOutput(stdout);
}

export async function mergeGitHubPull(
  repoRaw: string,
  prNumber: number,
  method: GitHubMergeMethod,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<{ ok: boolean; output: string }> {
  const repo = assertValidGitHubRepo(repoRaw, locale);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new GitHubError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "codeHost.invalidPullNumber");
  }
  const flag = method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge";
  const stdout = await runGh(["pr", "merge", String(prNumber), flag, "-R", repo], 25_000);
  return { ok: true, output: stdout.trim() };
}

export async function postGitHubPullComment(
  repoRaw: string,
  prNumber: number,
  body: string,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<{ ok: boolean; output: string }> {
  const repo = assertValidGitHubRepo(repoRaw, locale);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new GitHubError("invalid", formatMessage("codeHost.invalidPullNumber", locale), "codeHost.invalidPullNumber");
  }
  const trimmed = body.trim();
  if (!trimmed)
    throw new GitHubError("invalid", formatMessage("codeHost.emptyComment", locale), "codeHost.emptyComment");
  const stdout = await runGh(["pr", "comment", String(prNumber), "-R", repo, "--body", trimmed], 20_000);
  return { ok: true, output: stdout.trim() };
}
