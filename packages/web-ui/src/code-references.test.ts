import { describe, expect, it } from "vitest";
import {
  codeSelection, contentVersion, diffLabel, formatReferences, gitBases,
  isWorkspacePath, locationLabel, referenceChanged, restoreReferences,
} from "./code-references.js";

const value = "header\r\n  new()\r\nend";
const selection = codeSelection(value, "  new()\r\n", { startLineNumber: 2, endLineNumber: 3, endColumn: 1 });
const ref = { ...selection, id: "a", path: "src/main.ts", workspace: "D:/a", scope: "workspace" as const,
  channelId: "alpha", tabId: "wsfile:alpha:src/main.ts", savedVersion: contentVersion("old") };

describe("editor code references", () => {
  it("keeps selected whitespace and respects Monaco's exclusive end column", () => {
    expect(locationLabel(ref)).toBe("src/main.ts:2");
    expect(selection.text).toBe("  new()\r\n");
    expect(codeSelection(value, "x\ny", { startLineNumber: 2, endLineNumber: 3, endColumn: 2 }).end).toBe(3);
  });
  it("distinguishes a dirty buffer from edits after capture, disk conflicts, save and discard", () => {
    expect(referenceChanged(ref, "old", value)).toBe(false);
    expect(referenceChanged(ref, "old", value + "!")).toBe(true);
    expect(referenceChanged(ref, "external", value)).toBe(true);
    expect(referenceChanged(ref, value)).toBe(false);
    expect(referenceChanged(ref, "old")).toBe(true);
  });
  it("frames the original snapshot without letting a code fence close early", () => {
    const content = formatReferences([{ ...ref, text: "```" }], new Set(["a"]));
    expect(content).toContain("````text\n```\n````");
    expect(content).toContain("引用时未保存");
    expect(content).toContain("原片段可能已过期");
  });
  it("restores once on retry and keeps references composed during the request", () => {
    const later = { ...ref, id: "b" };
    expect(restoreReferences([ref], restoreReferences([ref], [later]))).toEqual([ref, later]);
  });
});

describe("Diff drafts", () => {
  const anchor = { path: ref.path, side: "add" as const, base: "会话补丁 1", version: "patch",
    line: 1, text: "after", comment: "检查边界条件" };
  const note = { ...ref, text: anchor.text, annotation: anchor };

  it("distinguishes staged, unstaged and comparison pre-images for the same line", () => {
    const rows = ["已暂存", "index abc..def 100644", undefined, "未暂存", "index def..123 100644", undefined];
    const bases = gitBases(rows, { section: "all" });
    expect(bases[2]).toBe("HEAD · abc");
    expect(bases[5]).toBe("索引 · def");
    expect(gitBases(rows.slice(1, 3), { base: "main" })[1]).toBe("main · abc");
  });
  it("labels local patch offsets without inventing source line numbers", () => {
    expect(diffLabel({ ...anchor, line: undefined, fragment: 4 })).toBe("src/main.ts · 片段第 4 行 · 新增侧");
    expect(isWorkspacePath("src/app.ts")).toBe(true);
    for (const path of ["/other/app.ts", "D:\\other\\app.ts", "src/../app.ts", "..\\app.ts"]) {
      expect(isWorkspacePath(path)).toBe(false);
    }
  });
  it("checks historical additions against disk, not historical deletions or index-only additions", () => {
    expect(referenceChanged(note, "old")).toBe(true);
    expect(referenceChanged({ ...note, annotation: { ...anchor, side: "remove" } }, "old")).toBe(false);
    const staged = { ...note, annotation: { ...anchor, git: { section: "staged" as const } } };
    expect(referenceChanged(staged, "old")).toBe(false);
    expect(referenceChanged(staged, "updated")).toBe(true);
  });
  it("serializes each retained comment once without an editor dirty label", () => {
    const other = { ...anchor, path: "b.ts", comment: "精简", side: "remove" as const };
    const content = formatReferences([note, { ...note, id: "b", path: other.path, annotation: other }], new Set(["b"]));
    expect(content.match(/意见：/g)).toHaveLength(2);
    expect(content).toContain("src/main.ts:1 · 新增侧 · 基准 会话补丁 1");
    expect(content).toContain("b.ts:1 · 删除侧");
    expect(content).not.toContain("引用时未保存");
    expect(content.match(/原片段可能已过期/g)).toHaveLength(1);
  });
});
