import {
  formatMessage,
  type GitHubDetails,
  type GitHubIssueDetail,
  type GitHubIssueSummary,
  type GitHubIssuesListResponse,
  type GitHubResource,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { GITHUB_HOST, redactGitHubTokens, type GitHostService } from "../git-hosts.js";
import {
  getGitHubIssueDetail,
  listGitHubIssues,
} from "../github-issues-read.js";
import {
  assertValidGitHubRepo,
  findPullRequestForBranch,
  githubRepository,
  mergeGitHubPull,
  parseGitHub,
  postGitHubPullComment,
  readGitHub,
  readGitHubCheckLog,
  runGh,
  type GitHubReader,
} from "../github-read.js";
import {
  CodeHostError,
  normalizeCodeHostState,
  toCodeHostError,
  type CodeHostCapabilities,
  type CodeHostCheckItem,
  type CodeHostCreatePullInput,
  type CodeHostCreatePullResult,
  type CodeHostIssueDetail,
  type CodeHostIssueQuery,
  type CodeHostIssuesListResponse,
  type CodeHostIssueSummary,
  type CodeHostMergeMethod,
  type CodeHostProvider,
  type CodeHostPullDetails,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
} from "./types.js";

export const GITHUB_CAPABILITIES: CodeHostCapabilities = {
  checkLogs: true,
  reviewThreadsResolved: true,
  draftPr: true,
  linkedIssues: true,
  issuesBrowser: true,
};

export function toGitHubResource(
  ref: CodeHostResourceRef,
  locale: ResolvedUiLocale = "zh-CN"
): GitHubResource {
  const num = ref.number ?? Number(ref.key);
  if (!Number.isInteger(num) || num <= 0) {
    const key = ref.kind === "pull" ? "codeHost.invalidPullNumber" : "codeHost.invalidIssueNumber";
    throw new CodeHostError("invalid", formatMessage(key, locale), "github");
  }
  return {
    provider: "github",
    host: ref.host || GITHUB_HOST,
    repo: ref.repo,
    kind: ref.kind,
    key: String(num),
    number: num,
    url: ref.url,
  };
}

export function toCodeHostPullDetails(details: GitHubDetails): CodeHostPullDetails {
  const host = details.host || GITHUB_HOST;
  const key = details.key || String(details.number);
  const rawState = details.rawState ?? details.state;
  return {
    provider: "github",
    host,
    repo: details.repo,
    kind: details.kind,
    key,
    number: details.number,
    url: details.url,
    title: details.title,
    state: normalizeCodeHostState(rawState),
    rawState,
    updatedAt: details.updatedAt,
    comments: details.comments,
    ...(details.lastComment !== undefined ? { lastComment: details.lastComment } : {}),
    ...(details.review !== undefined ? { review: details.review } : {}),
    ...(details.lastReview !== undefined ? { lastReview: details.lastReview } : {}),
    ...(details.mergeable !== undefined ? { mergeable: details.mergeable } : {}),
    ...(details.mergeStateStatus !== undefined ? { mergeStateStatus: details.mergeStateStatus } : {}),
    ...(details.canMergeCheck !== undefined ? { canMergeCheck: details.canMergeCheck } : {}),
    ...(details.isDraft !== undefined ? { isDraft: details.isDraft } : {}),
    ...(details.headRefName !== undefined ? { headRefName: details.headRefName } : {}),
    ...(details.baseRefName !== undefined ? { baseRefName: details.baseRefName } : {}),
    ...(details.checks !== undefined ? { checks: details.checks } : {}),
    ...(details.checksList !== undefined ? { checksList: details.checksList } : {}),
    ...(details.checksSummary !== undefined ? { checksSummary: details.checksSummary } : {}),
    ...(details.commentsList !== undefined ? { commentsList: details.commentsList } : {}),
    ...(details.linkedIssues !== undefined
      ? {
          linkedIssues: details.linkedIssues.map((issue) => {
            const issueRawState = issue.rawState ?? issue.state;
            return {
              key: issue.key ?? String(issue.number),
              number: issue.number,
              title: issue.title,
              state: normalizeCodeHostState(issueRawState),
              rawState: issueRawState,
              url: issue.url,
            };
          }),
        }
      : {}),
    ...(details.head !== undefined ? { head: details.head } : {}),
  };
}

export function toCodeHostIssueSummary(issue: GitHubIssueSummary): CodeHostIssueSummary {
  const rawState = issue.rawState ?? issue.state;
  return {
    provider: "github",
    host: issue.host || GITHUB_HOST,
    key: issue.key ?? String(issue.number),
    number: issue.number,
    title: issue.title,
    state: normalizeCodeHostState(rawState),
    rawState,
    url: issue.url,
    author: issue.author,
    labels: issue.labels,
    assignees: issue.assignees,
    commentsCount: issue.commentsCount,
    updatedAt: issue.updatedAt,
  };
}

export function toCodeHostIssueDetail(issue: GitHubIssueDetail): CodeHostIssueDetail {
  return {
    ...toCodeHostIssueSummary(issue),
    body: issue.body,
    comments: issue.comments,
  };
}

export function toCodeHostIssuesListResponse(
  res: GitHubIssuesListResponse
): CodeHostIssuesListResponse {
  return {
    provider: "github",
    host: res.host || GITHUB_HOST,
    repo: res.repo,
    issues: res.issues.map(toCodeHostIssueSummary),
    totalCount: res.totalCount,
  };
}

export interface GitHubProviderDeps {
  gitHosts: Pick<GitHostService, "detectGitHubStatus">;
  reader?: GitHubReader;
  locale?: ResolvedUiLocale;
  findPullForBranchFn?: typeof findPullRequestForBranch;
  createPullFn?: typeof createGitHubPull;
  mergePullFn?: typeof mergeGitHubPull;
  commentPullFn?: typeof postGitHubPullComment;
  readCheckLogFn?: typeof readGitHubCheckLog;
  listIssuesFn?: typeof listGitHubIssues;
  getIssueDetailFn?: typeof getGitHubIssueDetail;
}

const GH_BRANCH_UNSAFE_RE = /[\s\u0000-\u001f\u007f]/;

function assertValidGitHubBranch(
  raw: string,
  errorKey: "codeHost.prHeadRequired" | "codeHost.prBaseRequired",
  locale: ResolvedUiLocale
): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    GH_BRANCH_UNSAFE_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new CodeHostError("invalid", formatMessage(errorKey, locale), "github");
  }
  return trimmed;
}

export async function createGitHubPull(
  repoRaw: string,
  input: CodeHostCreatePullInput,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<CodeHostCreatePullResult> {
  const repo = assertValidGitHubRepo(repoRaw, locale);
  const title = input.title.trim();
  if (!title) {
    throw new CodeHostError("invalid", formatMessage("codeHost.prTitleRequired", locale), "github");
  }
  const headBranch = assertValidGitHubBranch(input.head, "codeHost.prHeadRequired", locale);
  let headSpec = headBranch;
  if (input.headRepo) {
    const cleanHeadRepo = assertValidGitHubRepo(input.headRepo, locale);
    if (cleanHeadRepo !== repo) {
      const forkOwner = cleanHeadRepo.split("/")[0];
      headSpec = `${forkOwner}:${headBranch}`;
    }
  }
  const args = [
    "pr",
    "create",
    "-R",
    repo,
    `--title=${title}`,
    `--body=${input.body ?? ""}`,
    `--head=${headSpec}`,
  ];
  const base = input.base?.trim()
    ? assertValidGitHubBranch(input.base, "codeHost.prBaseRequired", locale)
    : undefined;
  if (base) args.push(`--base=${base}`);
  if (input.draft) args.push("--draft");
  let stdout: string;
  try {
    stdout = await runGh(args, 25_000);
  } catch (err) {
    const normalized = toCodeHostError(err, "github", locale);
    throw new CodeHostError(normalized.code, redactGitHubTokens(normalized.message), "github", normalized.status);
  }
  const urlMatch = /https:\/\/github\.com\/[^\s)\]]+/i.exec(stdout);
  const parsed = parseGitHub(urlMatch?.[0] ?? stdout.trim(), "pull", locale);
  return {
    provider: "github",
    host: GITHUB_HOST,
    repo: parsed.repo,
    key: String(parsed.number),
    number: parsed.number,
    url: parsed.url,
    title: redactGitHubTokens(title),
    state: "open",
    ...(input.draft !== undefined ? { isDraft: input.draft } : {}),
    head: headSpec,
    ...(base ? { base } : {}),
  };
}

function mapIssueStateFilter(state?: CodeHostIssueQuery["state"]): "OPEN" | "CLOSED" | "ALL" {
  const normalized = (state ?? "OPEN").toUpperCase();
  if (normalized === "CLOSED") return "CLOSED";
  if (normalized === "ALL") return "ALL";
  return "OPEN";
}

export function createGitHubProvider(deps: GitHubProviderDeps): CodeHostProvider {
  const reader = deps.reader ?? readGitHub;
  const locale = deps.locale ?? "zh-CN";
  const findPullFn = deps.findPullForBranchFn ?? findPullRequestForBranch;
  const createPullFn = deps.createPullFn ?? createGitHubPull;
  const mergePullFn = deps.mergePullFn ?? mergeGitHubPull;
  const commentPullFn = deps.commentPullFn ?? postGitHubPullComment;
  const readCheckLogFn = deps.readCheckLogFn ?? readGitHubCheckLog;
  const listIssuesFn = deps.listIssuesFn ?? listGitHubIssues;
  const getIssueDetailFn = deps.getIssueDetailFn ?? getGitHubIssueDetail;

  return {
    id: "github",
    defaultHost: GITHUB_HOST,
    capabilities: GITHUB_CAPABILITIES,

    parseRemote(remote: string): CodeHostRepoRef | undefined {
      const repo = githubRepository(remote);
      if (!repo) return undefined;
      return {
        provider: "github",
        host: GITHUB_HOST,
        repo,
      };
    },

    parseUrl(raw: string, kind: CodeHostResourceKind): CodeHostResourceRef {
      try {
        const parsed = parseGitHub(raw, kind, locale);
        return {
          provider: "github",
          host: GITHUB_HOST,
          repo: parsed.repo,
          kind: parsed.kind,
          key: String(parsed.number),
          number: parsed.number,
          url: parsed.url,
        };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    status(force?: boolean) {
      return deps.gitHosts.detectGitHubStatus(force ? { refresh: true } : undefined);
    },

    async readPull(ref: CodeHostResourceRef) {
      try {
        const ghRef = toGitHubResource(ref, locale);
        const result = await reader(ghRef);
        return {
          account: result.account,
          details: toCodeHostPullDetails(result.details),
        };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async findPullForBranch(repo: CodeHostRepoRef, branch: string) {
      try {
        const found = await findPullFn(repo.repo, branch);
        if (!found) return undefined;
        return {
          provider: "github",
          host: GITHUB_HOST,
          repo: found.repo,
          kind: found.kind,
          key: String(found.number),
          number: found.number,
          url: found.url,
        };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async createPull(repo: CodeHostRepoRef, input: CodeHostCreatePullInput) {
      try {
        return await createPullFn(repo.repo, input, locale);
      } catch (err) {
        const normalized = toCodeHostError(err, "github", locale);
        throw new CodeHostError(normalized.code, redactGitHubTokens(normalized.message), "github", normalized.status);
      }
    },

    async mergePull(ref: CodeHostResourceRef, method: CodeHostMergeMethod) {
      try {
        const ghRef = toGitHubResource(ref, locale);
        const res = await mergePullFn(ghRef.repo, ghRef.number, method);
        return { ok: true as const, output: res.output };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async commentPull(ref: CodeHostResourceRef, body: string) {
      try {
        const ghRef = toGitHubResource(ref, locale);
        const res = await commentPullFn(ghRef.repo, ghRef.number, body);
        return { ok: true as const, output: res.output };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async readCheckLog(repo: CodeHostRepoRef, check: CodeHostCheckItem) {
      try {
        const res = await readCheckLogFn(repo.repo, {
          jobId: check.jobId,
          runId: check.runId,
        });
        return { text: res.log, truncated: res.truncated };
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async listIssues(repo: CodeHostRepoRef, q?: CodeHostIssueQuery) {
      try {
        const res = await listIssuesFn(repo.repo, {
          state: mapIssueStateFilter(q?.state),
          query: q?.query,
          label: q?.label,
          limit: q?.limit,
        });
        return toCodeHostIssuesListResponse(res);
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },

    async getIssue(ref: CodeHostResourceRef) {
      try {
        const ghRef = toGitHubResource(ref, locale);
        const detail = await getIssueDetailFn(ghRef.repo, ghRef.number);
        return toCodeHostIssueDetail(detail);
      } catch (err) {
        throw toCodeHostError(err, "github", locale);
      }
    },
  };
}
