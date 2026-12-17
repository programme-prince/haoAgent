import { describe, expect, it } from "vitest";
import { codeSelection, contentVersion, formatReferences, locationLabel, referenceChanged, restoreReferences } from "./code-references.js";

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
