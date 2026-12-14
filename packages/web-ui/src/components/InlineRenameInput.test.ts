import { describe, expect, it } from "vitest";
import { resolveInlineRenameCommit } from "./InlineRenameInput.js";

describe("InlineRenameInput helpers", () => {
  it("commits trimmed non-empty changed names", () => {
    expect(resolveInlineRenameCommit("旧名称", "  新名称  ")).toEqual({
      action: "commit",
      value: "新名称",
    });
  });

  it("cancels silently when input is blank or unchanged", () => {
    expect(resolveInlineRenameCommit("旧名称", "   ")).toEqual({
      action: "cancel",
    });
    expect(resolveInlineRenameCommit("旧名称", " 旧名称 ")).toEqual({
      action: "cancel",
    });
  });
});
