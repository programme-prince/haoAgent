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
  issuesBrowser: true,
};

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,191}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const SCP_REMOTE_RE = /^git@gitee\.com:([^?#\\]+?)\/?$/i;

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

/** Validates and normalizes a bare Gitee "owner/repo" slug; rejects traversal and extra segments. */
export function normalizeGiteeRepoSlug(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\\") || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return undefined;
  }
  const segments = trimmed.split("/");
  if (segments.length !== 2) return undefined;
  return normalizeRepoSlug(segments[0]!, segments[1]!);
}

/**
 * Extracts raw path string right after the authority (before query/hash)
 * without letting WHATWG URL normalize away `.` or `..` segments.
 */
function extractRawPathAfterAuthority(input: string): string | undefined {
  const schemeIdx = input.indexOf("://");
  if (schemeIdx < 0) return undefined;
  const afterScheme = input.slice(schemeIdx + 3);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx < 0) return undefined;
  const afterAuthority = afterScheme.slice(slashIdx + 1);
  const queryIdx = afterAuthority.search(/[?#]/);
  return queryIdx >= 0 ? afterAuthority.slice(0, queryIdx) : afterAuthority;
}

export function parseGiteeRemote(remote: string): CodeHostRepoRef | undefined {
  const trimmed = remote.trim();
  if (!trimmed || trimmed.includes("\\") || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return undefined;
  }

  let rawPath: string | undefined;
  if (/^https:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== GITEE_HOST ||
      parsed.port !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return undefined;
    }
    rawPath = extractRawPathAfterAuthority(trimmed);
  } else if (/^ssh:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (
      parsed.protocol !== "ssh:" ||
      parsed.hostname.toLowerCase() !== GITEE_HOST ||
      parsed.username !== "git" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return undefined;
    }
    rawPath = extractRawPathAfterAuthority(trimmed);
  } else {
    const scpMatch = SCP_REMOTE_RE.exec(trimmed);
    if (!scpMatch) return undefined;
    rawPath = scpMatch[1];
  }

  if (!rawPath) return undefined;
  const cleanedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = cleanedPath.split("/");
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
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\\") || CONTROL_OR_SPACE_RE.test(trimmed) || !/^https:\/\//i.test(trimmed)) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== GITEE_HOST ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  const rawPath = extractRawPathAfterAuthority(trimmed);
  if (!rawPath) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }
  const cleanedPath = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = cleanedPath.split("/");
  if (segments.length !== 4) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  const repo = normalizeRepoSlug(segments[0]!, segments[1]!);
  if (!repo) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
  }

  const urlSegment = segments[2]!.toLowerCase();
  const expectedSegment = kind === "pull" ? "pulls" : "issues";
  if (urlSegment !== expectedSegment) {
    throw new CodeHostError("invalid", formatMessage(invalidKey, locale), "gitee");
  }

  const rawKey = segments[3]!;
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
