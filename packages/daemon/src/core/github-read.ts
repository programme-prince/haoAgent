import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitHubDetails, GitHubFailure, GitHubResource } from "@haoagent/shared";

const run = promisify(execFile);
const slug = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;

export function githubRepository(remote: string) {
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^?#]+?)\/?$/i
    .exec(remote.trim())?.[1].replace(/\.git$/i, "");
  return repo && slug.test(repo) && !/\/(?:\.|\.\.)$/.test(repo) ? repo : undefined;
}

export function parseGitHub(raw: string, kind: GitHubResource["kind"]): GitHubResource {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/i.exec(raw.trim());
  if (!m || !slug.test(m[1]) || /\/(?:\.|\.\.)$/.test(m[1]) || m[2].toLowerCase() !== kind || !Number.isSafeInteger(Number(m[3]))) {
    throw new GitHubError("invalid", kind === "pull" ? "请输入完整的 GitHub PR 链接" : "请输入完整的 GitHub Issue 链接");
  }
  const repo = m[1].toLowerCase();
  return { repo, kind, number: Number(m[3]), url: `https://github.com/${repo}/${kind}/${m[3]}` };
}

export class GitHubError extends Error {
  constructor(readonly code: GitHubFailure, message: string) { super(message); }
}

export function readFailure(reason: string): GitHubError {
  if (/rate.?limit|429|abuse detection/i.test(reason)) return new GitHubError("rate", "GitHub 已限流，请稍后刷新");
  if (/401|auth login|not logged|bad credentials|authentication required|ENOENT/i.test(reason))
    return new GitHubError("login", "请确认已安装 GitHub CLI 并登录 github.com");
  if (/403|404|forbidden|not.found|could not resolve to|not accessible|permission/i.test(reason))
    return new GitHubError("forbidden", "无法读取，资源不存在或当前账号无权限");
  if (/connect|network|timeout|timed out|no such host|dial tcp|ENOTFOUND|offline|TLS handshake|EOF/i.test(reason))
    return new GitHubError("offline", "无法连接 GitHub，请检查网络后重试");
  return new GitHubError("unknown", "GitHub 读取失败，请稍后重试");
}

export type GitHubReader = (ref: GitHubResource) => Promise<{ account: string; details: GitHubDetails }>;

interface NodeFields {
  title: string;
  number: number;
  state: string;
  updatedAt: string;
  comments: { totalCount: number; nodes: { updatedAt: string }[] };
  reviewDecision?: string;
  reviews?: { nodes: { updatedAt: string }[] };
  mergeable?: string;
  headRefOid?: string;
  commits?: { nodes: { commit: { statusCheckRollup?: { state: string } } }[] };
}

// Only fixed query operations. Each response identifies its own viewer; never cache private payloads.
export const readGitHub: GitHubReader = async ref => {
  const { repo, kind, number } = parseGitHub(ref.url, ref.kind);
  const [owner, name] = repo.split("/");
  const field = kind === "pull" ? "pullRequest" : "issue";
  const extra = kind === "pull" ? `
    headRefOid mergeable reviewDecision reviews(last:1){nodes{updatedAt}}
    commits(last:1){ nodes { commit { statusCheckRollup { state } } } }` : "";
  const query = `query($owner:String!,$name:String!,$number:Int!){
    viewer{id}
    repository(owner:$owner,name:$name){ nameWithOwner
      resource:${field}(number:$number){
        number title state updatedAt comments(last:1){totalCount nodes{updatedAt}} ${extra}
      }
    }
  }`;
  try {
    const { stdout } = await run("gh", ["api", "--hostname", "github.com", "graphql",
      "-f", "query=" + query, "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + number], {
      windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    });
    const { data, errors } = JSON.parse(stdout);
    if (errors?.length) throw readFailure(JSON.stringify(errors));
    const account = data?.viewer?.id;
    const node: NodeFields = data?.repository?.resource;
    if (!account || !node || data.repository.nameWithOwner.toLowerCase() !== repo || node.number !== number)
      throw readFailure("not found");
    return { account, details: {
      ...ref, title: node.title, state: node.state, updatedAt: node.updatedAt,
      comments: node.comments.totalCount, lastComment: node.comments.nodes[0]?.updatedAt,
      ...(kind === "pull" ? {
        head: node.headRefOid, mergeable: node.mergeable, review: node.reviewDecision ?? "NONE",
        lastReview: node.reviews?.nodes[0]?.updatedAt,
        checks: node.commits?.nodes[0]?.commit.statusCheckRollup?.state ?? "NONE",
      } : {}),
    } };
  } catch (e) {
    if (e instanceof GitHubError) throw e;
    const error = e as { stderr?: string; code?: string; killed?: boolean };
    throw readFailure(error.killed ? "timeout" : [error.code, error.stderr].join(" "));
  }
};
