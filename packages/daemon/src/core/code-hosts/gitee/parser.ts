import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CodeHostError,
  GITEE_ISSUE_KEY_RE,
  type CodeHostCapabilities,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
} from "../types.js";

export const GITEE_HOST = "gitee.com";

export const GITEE_CAPABILITIES: CodeHostCapabilities = {
  checkLogs: false,
  reviewThreadsResolved: true,
  draftPr: true,
  linkedIssues: true,
};

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,191}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const REMOTE_RE =
  /^(?:https:\/\/(?:[^/?#@]+@)?gitee\.com\/|git@gitee\.com:|ssh:\/\/git@gitee\.com(?::\d+)?\/)([^?#]+?)\/?$/i;
const URL_RE =
  /^https:\/\/gitee\.com\/([^/]+)\/([^/]+)\/(pulls|issues)\/([^/?#]+)\/?(?:[?#][^\s]*)?$/i;

function isValidSlugSegment(segment: string, pattern: RegExp): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  return pattern.test(segment);
}

function normalizeRepoSlug(owner: string, repo: string): string | undefined {
  const cleanRepo = repo.replace(/\.git$/i, "");
  if (!isValidSlugSegment(owner, OWNER_RE) || !isValidSlugSegment(cleanRepo, REPO_RE)) {
    return undefined;
  }
  return `${owner.toLowerCase()}/${cleanRepo.toLowerCase()}`;
}

export function parseGiteeRemote(remote: string): CodeHostRepoRef | undefined {
  const match = REMOTE_RE.exec(remote.trim());
  if (!match) return undefined;
  const rawPath = match[1]!;
  const segments = rawPath.split("/");
  if (segments.length !== 2) return undefined;
  const repo = normalizeRepoSlug(segments[0]!, segments[1]!);
  if (!repo) return undefined;
  return {
    provider: "gitee",
    host: GITEE_HOST,
    repo,
  };
}

export function parseGiteeUrl(
  raw: string,
  kind: CodeHostResourceKind,
  locale: ResolvedUiLocale = "zh-CN"
): CodeHostResourceRef {
  const invalidKey = kind === "pull" ? "codeHost.giteeInvalidPullUrl" : "codeHost.giteeInvalidIssueUrl";
  const match = URL_RE.exec(raw.trim());
  if (!match) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  const repo = normalizeRepoSlug(match[1]!, match[2]!);
  if (!repo) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
  }

  const urlSegment = match[3]!.toLowerCase();
  const expectedSegment = kind === "pull" ? "pulls" : "issues";
  if (urlSegment !== expectedSegment) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  const rawKey = match[4]!;
  if (kind === "pull") {
    const num = Number(rawKey);
    if (!POSITIVE_INT_RE.test(rawKey) || !Number.isSafeInteger(num)) {
      throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
    }
    return {
      provider: "gitee",
      host: GITEE_HOST,
      repo,
      kind: "pull",
      key: rawKey,
      number: num,
      url: `https://${GITEE_HOST}/${repo}/pulls/${rawKey}`,
    };
  }

  if (!GITEE_ISSUE_KEY_RE.test(rawKey)) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }
  // Per G0 spike: Gitee API v5 is case-sensitive and returns 500 on lowercase issue keys.
  const key = rawKey.toUpperCase();
  return {
    provider: "gitee",
    host: GITEE_HOST,
    repo,
    kind: "issues",
    key,
    url: `https://${GITEE_HOST}/${repo}/issues/${key}`,
  };
}
