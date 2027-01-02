import { describe, expect, it } from "vitest";
import { findConflictBlocks, resolveConflictBlockText } from "./monaco-conflict.js";

describe("MonacoCodeEditor conflict helpers", () => {
  it("ignores unmatched markers and decorative separator lines", () => {
    const lines = [
      "// example marker in docs",
      "const divider = \"=======\";",
      "<<<<<<< unmatched",
      "some code",
      "=======",
      "still no closing marker",
    ];
    expect(findConflictBlocks(lines)).toEqual([]);
  });

  it("finds multiple complete 2-way and diff3 conflict blocks", () => {
    const lines = [
      "before",
      "<<<<<<< HEAD",
      "const a = 1;",
      "=======",
      "const a = 2;",
      ">>>>>>> feat",
      "middle",
      "<<<<<<< HEAD",
      "const b = 10;",
      "||||||| base",
      "const b = 0;",
      "=======",
      "const b = 20;",
      ">>>>>>> feat",
      "after",
    ];
    const blocks = findConflictBlocks(lines);
    expect(blocks).toEqual([
      { startLine: 2, baseLine: 0, separatorLine: 4, endLine: 6 },
      { startLine: 8, baseLine: 10, separatorLine: 12, endLine: 14 },
    ]);

    expect(resolveConflictBlockText(lines, blocks[0]!, "current")).toEqual({
      startLine: 2,
      endLine: 6,
      text: "const a = 1;",
      deleteFullLines: false,
    });
    expect(resolveConflictBlockText(lines, blocks[1]!, "current")).toEqual({
      startLine: 8,
      endLine: 14,
      text: "const b = 10;",
      deleteFullLines: false,
    });
    expect(resolveConflictBlockText(lines, blocks[1]!, "incoming")).toEqual({
      startLine: 8,
      endLine: 14,
      text: "const b = 20;",
      deleteFullLines: false,
    });
  });

  it("marks empty chosen side for full-line deletion", () => {
    const lines = ["keep", "<<<<<<< HEAD", "=======", "added", ">>>>>>> feat", "end"];
    const [block] = findConflictBlocks(lines);
    expect(resolveConflictBlockText(lines, block!, "current")).toEqual({
      startLine: 2,
      endLine: 5,
      text: "",
      deleteFullLines: true,
    });
  });
});
