import { describe, expect, it } from "vitest";
import { baseNameSelection, validateRename } from "./file-tree-rename.js";

describe("file-tree rename", () => {
  it("selects only the base name so the extension survives typing", () => {
    expect(baseNameSelection("AGENTS.md")).toEqual([0, 6]);
    expect(baseNameSelection("notes.test.ts")).toEqual([0, 10]);
  });

  it("selects the whole name when there is no extension to keep", () => {
    expect(baseNameSelection(".gitignore")).toEqual([0, 10]);
    expect(baseNameSelection("out")).toEqual([0, 3]);
    expect(baseNameSelection("archive.")).toEqual([0, 8]);
  });

  it("trims, rejects separators, and treats an unchanged name as a cancel", () => {
    expect(validateRename("  next.md  ", "AGENTS.md")).toEqual({ ok: true, name: "next.md" });
    expect(validateRename("a/b.md", "AGENTS.md")).toEqual({ ok: false, error: "名称不能包含斜杠" });
    expect(validateRename("a\\b.md", "AGENTS.md")).toEqual({ ok: false, error: "名称不能包含斜杠" });
    expect(validateRename("   ", "AGENTS.md")).toEqual({ ok: false, error: "名称不能为空" });
    expect(validateRename(" AGENTS.md ", "AGENTS.md")).toEqual({ ok: false, error: "" });
  });
});
