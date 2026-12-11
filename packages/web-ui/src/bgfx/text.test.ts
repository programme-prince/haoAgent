import { describe, expect, it } from "vitest";
import { BG_TEXT_DEFAULT, normalizeBgText, parseBgTextGlyphs } from "./text.js";

describe("bgfx text utilities", () => {
  it("normalizes newlines and tabs to spaces and truncates to 64 characters", () => {
    expect(normalizeBgText("hello\n\tworld\r\n!")).toBe("hello world !");
    expect(normalizeBgText("a".repeat(80))).toHaveLength(64);
    expect(normalizeBgText(null)).toBe("");
    expect(normalizeBgText(undefined)).toBe("");
  });

  it("falls back to default text when input is empty or whitespace", () => {
    const empty = parseBgTextGlyphs("");
    expect(empty.ordered.join("")).toBe(BG_TEXT_DEFAULT);
    expect(empty.solid.join("")).toBe(BG_TEXT_DEFAULT);
    expect(empty.hasWide).toBe(false);

    const spaces = parseBgTextGlyphs("   \t\n  ");
    expect(spaces.ordered.join("")).toBe(BG_TEXT_DEFAULT);
    expect(spaces.solid.join("")).toBe(BG_TEXT_DEFAULT);
  });

  it("sets hasWide to true for Chinese text and strips whitespace from solid", () => {
    const parsed = parseBgTextGlyphs("浩然 正气");
    expect(parsed.hasWide).toBe(true);
    expect(parsed.ordered).toEqual(["浩", "然", " ", "正", "气"]);
    expect(parsed.solid).toEqual(["浩", "然", "正", "气"]);
  });
});
