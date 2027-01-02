import { describe, expect, it } from "vitest";
import { resolveInitialFileViewMode } from "./FileEditorPane.js";

describe("resolveInitialFileViewMode", () => {
  it("opens a read-only code file in Monaco edit mode with readOnly enabled by the caller", () => {
    expect(resolveInitialFileViewMode({
      htmlPreview: false, jump: false, readonly: true, detached: false, markdown: false, model3d: false,
    })).toBe("edit");
  });

  it("keeps Markdown read-only files in preview while preserving jump mode", () => {
    expect(resolveInitialFileViewMode({
      htmlPreview: false, jump: false, readonly: true, detached: false, markdown: true, model3d: false,
    })).toBe("preview");
    expect(resolveInitialFileViewMode({
      htmlPreview: false, jump: true, readonly: true, detached: false, markdown: true, model3d: false,
    })).toBe("edit");
  });
});
