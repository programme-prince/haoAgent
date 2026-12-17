import { describe, expect, it } from "vitest";
import { githubRepository, parseGitHub, readFailure } from "./github-read.js";

describe("GitHub resource identity", () => {
  it("normalizes origin and preserves compare URL casing", () => {
    for (const remote of ["https://github.com/A/Repo.git", "git@github.com:A/Repo.git", "ssh://git@github.com/A/Repo/"])
      expect(githubRepository(remote)).toBe("A/Repo");
    expect(githubRepository("https://github.com.example.org/a/b.git")).toBeUndefined();
  });
  it("keys by repository, type and number", () => {
    const url = parseGitHub("https://github.com/A/Repo/pull/7#discussion", "pull").url;
    expect(url).toBe("https://github.com/a/repo/pull/7");
    expect(parseGitHub("https://github.com/b/repo/pull/7", "pull").url).not.toBe(url);
    expect(parseGitHub("https://github.com/a/repo/issues/7", "issues").url).not.toBe(url);
    for (const bad of ["http://github.com/a/b/pull/7", "https://github.com/a/b/issues/7", "https://github.com/a/../pull/7", "https://github.com/a/b/pull/0"])
      expect(() => parseGitHub(bad, "pull")).toThrow();
  });
  it.each([["gh auth login","login"],["HTTP 403","forbidden"],["HTTP 404","forbidden"],
    ["HTTP 403 API rate limit exceeded","rate"],["dial tcp: no such host","offline"],["timeout","offline"]])
    ("classifies %s without leaking diagnostics", (reason,code) => {
      const e = readFailure(reason + " secret-diagnostic");
      expect(e.code).toBe(code);
      expect(e.message).not.toContain("secret-diagnostic");
    });
});
