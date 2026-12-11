import type { BgTextGlyphs } from "./types.js";

export const BG_TEXT_DEFAULT = "huangzhouhao";
export const BG_CODE_CHARS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ$?";

export function normalizeBgText(raw: unknown): string {
  return String(raw === undefined || raw === null ? "" : raw)
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, 64);
}

export function parseBgTextGlyphs(raw: unknown): BgTextGlyphs {
  const cleaned = normalizeBgText(raw).trim();
  const source = cleaned || BG_TEXT_DEFAULT;
  const ordered = Array.from(source);
  const solid = ordered.filter((ch) => !/\s/.test(ch));
  const glyphs = solid.length ? solid : Array.from(BG_TEXT_DEFAULT.replace(/\s+/g, ""));
  const hasWide = glyphs.some((ch) => (ch.codePointAt(0) || 0) > 0x2e7f);
  return { ordered: ordered.length ? ordered : glyphs, solid: glyphs, hasWide };
}
