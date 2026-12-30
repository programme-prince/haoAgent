import {
  formatMessage,
  type GitHubIssueDetail,
  type GitHubIssueSummary,
  type GitHubIssuesListResponse,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { assertValidGitHubRepo, GitHubError, readFailure, runGh } from "./github-read.js";

interface RawIssueListNode {
  number?: number;
  title?: string;
  state?: string;
  url?: string;
  updatedAt?: string;
  author?: { login?: string } | null;
  labels?: { nodes?: Array<{ name?: string; color?: string }> };
  assignees?: { nodes?: Array<{ login?: string }> };
  comments?: { totalCount?: number };
}

export function parseGitHubIssueSummary(node: RawIssueListNode): GitHubIssueSummary | null {
  if (!node || typeof node.number !== "number" || !node.url) return null;
  return {
    number: node.number,
    title: node.title || `#${node.number}`,
    state: node.state || "OPEN",
    url: node.url,
    author: node.author?.login || "ghost",
    labels: (node.labels?.nodes ?? [])
      .filter((l): l is { name: string; color: string } => Boolean(l?.name))
      .map((l) => ({ name: l.name, color: l.color || "6e7781" })),
    assignees: (node.assignees?.nodes ?? [])
      .map((a) => a?.login)
      .filter((login): login is string => Boolean(login)),
    commentsCount: node.comments?.totalCount ?? 0,
    updatedAt: node.updatedAt || "",
  };
}

export async function listGitHubIssues(
  repoRaw: string,
  options: {
    state?: "OPEN" | "CLOSED" | "ALL";
    query?: string;
    label?: string;
    limit?: number;
  } = {}
): Promise<GitHubIssuesListResponse> {
  const repo = assertValidGitHubRepo(repoRaw);
  const state = options.state === "CLOSED" || options.state === "ALL" ? options.state : "OPEN";
  const limit = Math.max(1, Math.min(50, options.limit ?? 30));
  const searchTerms: string[] = [`repo:${repo}`, "is:issue"];
  if (state === "OPEN") searchTerms.push("is:open");
  else if (state === "CLOSED") searchTerms.push("is:closed");
  if (options.label?.trim()) {
    const safeLabel = options.label.trim().replaceAll('"', "");
    searchTerms.push(`label:"${safeLabel}"`);
  }
  if (options.query?.trim()) {
    searchTerms.push(options.query.trim());
  }
  const searchQuery = searchTerms.join(" ");

  const graphql = `query($q:String!,$limit:Int!){
    search(query:$q, type:ISSUE, first:$limit){
      issueCount
      nodes{
        ... on Issue {
          number title state url updatedAt
          author { login }
          labels(first:8) { nodes { name color } }
          assignees(first:5) { nodes { login } }
          comments { totalCount }
        }
      }
    }
  }`;

  const stdout = await runGh([
    "api", "--hostname", "github.com", "graphql",
    "-f", "query=" + graphql,
    "-f", "q=" + searchQuery,
    "-F", "limit=" + limit,
  ]);
  const { data, errors } = JSON.parse(stdout);
  if (errors?.length) throw readFailure(JSON.stringify(errors));
  const search = data?.search;
  const nodes: RawIssueListNode[] = search?.nodes ?? [];
  const issues = nodes
    .map(parseGitHubIssueSummary)
    .filter((item): item is GitHubIssueSummary => Boolean(item));
  return {
    repo,
    issues,
    totalCount: typeof search?.issueCount === "number" ? search.issueCount : issues.length,
  };
}

export async function getGitHubIssueDetail(
  repoRaw: string,
  issueNumber: number,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<GitHubIssueDetail> {
  const repo = assertValidGitHubRepo(repoRaw, locale);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    throw new GitHubError("invalid", formatMessage("codeHost.invalidIssueNumber", locale), "codeHost.invalidIssueNumber");
  }
  const [owner, name] = repo.split("/");
  const graphql = `query($owner:String!,$name:String!,$number:Int!){
    repository(owner:$owner,name:$name){
      issue(number:$number){
        number title state url updatedAt body
        author { login }
        labels(first:10) { nodes { name color } }
        assignees(first:5) { nodes { login } }
        comments(first:30) {
          totalCount
          nodes { id body createdAt url author { __typename login } }
        }
      }
    }
  }`;
  const stdout = await runGh([
    "api", "--hostname", "github.com", "graphql",
    "-f", "query=" + graphql,
    "-f", "owner=" + owner,
    "-f", "name=" + name,
    "-F", "number=" + issueNumber,
  ]);
  const { data, errors } = JSON.parse(stdout);
  if (errors?.length) throw readFailure(JSON.stringify(errors));
  const node = data?.repository?.issue;
  const summary = parseGitHubIssueSummary(node);
  if (!summary) throw readFailure("not found");
  const rawComments: Array<{
    id?: string;
    body?: string;
    createdAt?: string;
    url?: string;
    author?: { __typename?: string; login?: string } | null;
  }> = node?.comments?.nodes ?? [];
  return {
    ...summary,
    body: typeof node?.body === "string" ? node.body : "",
    comments: rawComments.map((c, idx) => ({
      id: String(c.id || idx),
      author: c.author?.login || "ghost",
      isBot: c.author?.__typename === "Bot" || (c.author?.login || "").endsWith("[bot]"),
      body: c.body || "",
      createdAt: c.createdAt || "",
      url: c.url || summary.url,
    })),
  };
}
