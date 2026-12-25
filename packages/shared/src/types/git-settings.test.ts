import { describe, expect, it } from "vitest";
import {
  buildGitAiAuthorTrailer,
  cloneDefaultGitPreferences,
  formatBranchSuggestion,
  mergeGitPreferences,
  normalizeGitPreferences,
  resolveBranchPrefix,
  slugifyBranchPrefix,
} from "./git-settings.js";

describe("git-settings", () => {
  it("slugifies and resolves branch prefixes across modes", () => {
    expect(slugifyBranchPrefix("Jane Doe!")).toBe("jane-doe");
    expect(resolveBranchPrefix({ branchPrefixMode: "git-user", branchPrefixCustom: "" }, "Alice Smith")).toBe(
      "alice-smith"
    );
    expect(resolveBranchPrefix({ branchPrefixMode: "custom", branchPrefixCustom: "feat_team" }, "Alice")).toBe(
      "feat_team"
    );
    expect(resolveBranchPrefix({ branchPrefixMode: "none", branchPrefixCustom: "x" }, "Alice")).toBe("");
  });

  it("formats branch suggestions with issue key casing and avoids duplicate prefixes", () => {
    const lower = { branchPrefixMode: "git-user" as const, branchPrefixCustom: "", issueKeyCase: "lower" as const };
    const upper = { ...lower, issueKeyCase: "upper" as const };
    expect(formatBranchSuggestion("PROJ-123 fix login", lower, "alice")).toBe("alice/proj-123-fix-login");
    expect(formatBranchSuggestion("proj-123 fix login", upper, "alice")).toBe("alice/PROJ-123-fix-login");
    expect(formatBranchSuggestion("alice/proj-123", lower, "alice")).toBe("alice/proj-123");
  });

  it("builds AI author trailers and merges defaults safely", () => {
    expect(buildGitAiAuthorTrailer({ aiAuthorMode: "off", aiAuthorTemplate: "x" })).toBeNull();
    expect(buildGitAiAuthorTrailer({ aiAuthorMode: "co-author", aiAuthorTemplate: "" }, "CodeBot")).toBe(
      "Co-Authored-By: CodeBot <noreply@haoagent.local>"
    );
    expect(
      buildGitAiAuthorTrailer({ aiAuthorMode: "custom", aiAuthorTemplate: "Signed-off-by: {{botName}}" }, "Helper")
    ).toBe("Signed-off-by: Helper");

    const merged = mergeGitPreferences(cloneDefaultGitPreferences(), {
      scmGroupOrder: "changes-first",
      reviewDefaults: { diffLayout: "side-by-side" },
    });
    expect(merged.scmGroupOrder).toBe("changes-first");
    expect(merged.reviewDefaults.diffLayout).toBe("side-by-side");
    expect(normalizeGitPreferences(null).defaultCompareBase).toBe("repo-default");
  });

  it("trims repeated edge separators in linear time without backtracking stalls", () => {
    const longPrefix = "a" + "-".repeat(50_000) + "a";
    expect(slugifyBranchPrefix("...---Jane/Doe---...")).toBe("jane-doe");
    expect(slugifyBranchPrefix(longPrefix)).toBe("a" + "-".repeat(31));

    expect(
      formatBranchSuggestion("///---feat/login---///", {
        branchPrefixMode: "none",
        branchPrefixCustom: "",
        issueKeyCase: "lower",
      })
    ).toBe("feat/login");

    expect(
      formatBranchSuggestion("a" + "-".repeat(50_000) + "a", {
        branchPrefixMode: "none",
        branchPrefixCustom: "",
        issueKeyCase: "lower",
      })
    ).toBe("a-a");
  });
});
