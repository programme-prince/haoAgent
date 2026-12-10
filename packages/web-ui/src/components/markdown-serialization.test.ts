import { describe, expect, it } from "vitest";
import {
  applyMarkdownSourceMeta,
  extractMarkdownSourceMeta,
  normalizeMarkdownForCompare,
} from "./markdown-serialization.js";

describe("markdown-serialization", () => {
  it("detects and restores CRLF and trailing newline", () => {
    const meta = extractMarkdownSourceMeta("# Title\r\n\r\nBody\r\n");
    expect(meta).toEqual({ eol: "\r\n", trailingNewline: true });
    expect(applyMarkdownSourceMeta("# Title\n\nEdited", meta)).toBe("# Title\r\n\r\nEdited\r\n");
  });

  it("preserves LF without trailing newline when original lacked one", () => {
    const meta = extractMarkdownSourceMeta("# Title\n\nBody");
    expect(meta).toEqual({ eol: "\n", trailingNewline: false });
    expect(applyMarkdownSourceMeta("# Title\n\nEdited\n", meta)).toBe("# Title\n\nEdited");
  });

  it("normalizes empty/nbsp-only output to empty string", () => {
    const meta = extractMarkdownSourceMeta("");
    expect(applyMarkdownSourceMeta("\u00a0\n", meta)).toBe("");
    expect(normalizeMarkdownForCompare("a\r\nb\r\n")).toBe("a\nb");
  });
});
