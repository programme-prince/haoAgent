import { describe, expect, it } from "vitest";
import {
  CODE_HOST_META,
  formatIssueKey,
  normalizeCodeHostState,
  parseCodeHostIssueUrl,
} from "./types/code-host.js";

describe("formatIssueKey", () => {
  it("prefixes # for GitHub and leaves Gitee base-36 keys bare", () => {
    expect(formatIssueKey("github", "123")).toBe("#123");
    expect(formatIssueKey("github", undefined, 42)).toBe("#42");
    expect(formatIssueKey("gitee", "I7UFD9")).toBe("I7UFD9");
    expect(formatIssueKey("gitee", "I4")).toBe("I4");
    expect(formatIssueKey(undefined, "12")).toBe("#12");
    expect(formatIssueKey("github", "#99")).toBe("#99");
    expect(formatIssueKey("gitee", "")).toBe("");
    expect(formatIssueKey("gitee", undefined)).toBe("");
  });

  it("exposes brand metadata used by the UI", () => {
    expect(CODE_HOST_META.github.numericIssueKeys).toBe(true);
    expect(CODE_HOST_META.gitee.numericIssueKeys).toBe(false);
    expect(CODE_HOST_META.gitee.name).toBe("Gitee");
  });
});

describe("normalizeCodeHostState", () => {
  it("maps gitee native states and preserves unknown values as open", () => {
    expect(normalizeCodeHostState("open")).toBe("open");
    expect(normalizeCodeHostState("progressing")).toBe("in_progress");
    expect(normalizeCodeHostState("closed")).toBe("closed");
    expect(normalizeCodeHostState("rejected")).toBe("rejected");
    expect(normalizeCodeHostState("OPEN")).toBe("open");
    expect(normalizeCodeHostState("")).toBe("open");
    expect(normalizeCodeHostState(undefined)).toBe("open");
  });
});

describe("parseCodeHostIssueUrl", () => {
  it("detects provider from the URL host and extracts repo + key", () => {
    expect(parseCodeHostIssueUrl("https://github.com/owner/repo/issues/123")).toEqual({
      provider: "github",
      repo: "owner/repo",
      key: "123",
    });
    expect(parseCodeHostIssueUrl("https://gitee.com/oschina/git-osc/issues/I7UFD9/")).toEqual({
      provider: "gitee",
      repo: "oschina/git-osc",
      key: "I7UFD9",
    });
  });

  it("normalizes Gitee lowercase keys, accepts short keys and query/hash", () => {
    expect(parseCodeHostIssueUrl("https://gitee.com/oschina/git-osc/issues/i4?from=x#note")).toEqual({
      provider: "gitee",
      repo: "oschina/git-osc",
      key: "I4",
    });
    expect(parseCodeHostIssueUrl("https://github.com/owner/repo/issues/42?tab=1#top")).toEqual({
      provider: "github",
      repo: "owner/repo",
      key: "42",
    });
  });

  it("rejects unknown, phishing, userinfo, traversal, and malformed issue URLs", () => {
    expect(parseCodeHostIssueUrl("https://example.com/a/b/issues/9")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://gitee.com.evil.org/a/b/issues/I7UFD9")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://gitee.com@evil.com/a/b/issues/I7UFD9")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://user@github.com/a/b/issues/9")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://github.com/a/../issues/9")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://gitee.com/a/b/issues/bad")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://github.com/a/b/issues/abc")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://github.com/owner/repo/pull/5")).toBeUndefined();
    expect(parseCodeHostIssueUrl("https://github.com/owner/repo")).toBeUndefined();
    expect(parseCodeHostIssueUrl("not a url")).toBeUndefined();
    expect(parseCodeHostIssueUrl("")).toBeUndefined();
  });
});
