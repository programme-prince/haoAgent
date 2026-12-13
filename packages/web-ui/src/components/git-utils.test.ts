import { describe, expect, it } from "vitest";
import type { GitChange } from "@haoagent/shared";
import {
  buildGitFileTree,
  buildSideBySideRows,
  parseUnifiedDiff,
  renderVisibleWhitespace,
  splitFilePath,
} from "./git-utils.js";

describe("git-utils", () => {
  it("splits file paths cleanly", () => {
    expect(splitFilePath("README.md")).toEqual({ name: "README.md", dir: "" });
    expect(splitFilePath("packages/web-ui/src/App.tsx")).toEqual({
      name: "App.tsx",
      dir: "packages/web-ui/src",
    });
  });

  it("builds compacted folder tree sorted with folders first", () => {
    const changes: GitChange[] = [
      { path: "packages/daemon/src/core/a.ts", status: "M", staged: false, unstaged: true },
      { path: "packages/daemon/src/core/b.ts", status: "U", staged: false, unstaged: true },
      { path: "README.md", status: "M", staged: false, unstaged: true },
    ];
    const tree = buildGitFileTree(changes);
    expect(tree).toHaveLength(2);
    expect(tree[0]).toMatchObject({
      kind: "folder",
      name: "packages/daemon/src/core",
      fileCount: 2,
    });
    expect(tree[1]).toMatchObject({ kind: "file", name: "README.md" });
  });

  it("parses unified diffs and pairs side-by-side rows accurately", () => {
    const raw = [
      "diff --git a/foo.ts b/foo.ts",
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,3 +1,4 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 3;",
      " export { a, b };",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    const adds = parsed.filter((l) => l.kind === "add");
    const dels = parsed.filter((l) => l.kind === "del");
    expect(dels).toEqual([{ kind: "del", text: "const b = 2;", oldLine: 2 }]);
    expect(adds).toEqual([
      { kind: "add", text: "const b = 20;", newLine: 2 },
      { kind: "add", text: "const c = 3;", newLine: 3 },
    ]);

    const split = buildSideBySideRows(parsed);
    const pairs = split.filter((r) => r.kind === "pair");
    expect(pairs).toHaveLength(4);
    expect(pairs[1]).toMatchObject({
      left: { line: 2, text: "const b = 2;", kind: "del" },
      right: { line: 2, text: "const b = 20;", kind: "add" },
    });
    expect(pairs[2]).toMatchObject({
      left: { text: "", kind: "empty" },
      right: { line: 3, text: "const c = 3;", kind: "add" },
    });
  });

  it("renders untracked +line previews and visible whitespace", () => {
    const untracked = parseUnifiedDiff("+hello world\n+\tindented\n");
    expect(untracked).toEqual([
      { kind: "add", text: "hello world", newLine: 1 },
      { kind: "add", text: "\tindented", newLine: 2 },
    ]);
    expect(renderVisibleWhitespace("\ta b")).toBe("→   a·b");
  });
});
