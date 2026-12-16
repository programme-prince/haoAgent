import { afterEach, describe, expect, it, vi } from "vitest";
import { addFavorite, favoritesStorageKey, isCommandText, loadFavorites, saveFavorites } from "./terminal-favorites.js";

function stub(initial: Record<string, string> = {}, failWrites = false) {
  const data = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failWrites) throw new Error("quota");
      data.set(key, value);
    },
  });
  return data;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("terminal favorites", () => {
  it("validates single-line command text", () => {
    expect(isCommandText("pnpm build")).toBe(true);
    expect(isCommandText("   ")).toBe(false);
    expect(isCommandText("a\nb")).toBe(false);
    expect(isCommandText(42)).toBe(false);
    expect(isCommandText("x".repeat(4097))).toBe(false);
  });

  it("loads valid commands and drops corrupt entries", () => {
    stub({
      [favoritesStorageKey]: JSON.stringify(["pnpm test", "", "a\u0000b", 7, "git status"]),
    });
    expect(loadFavorites()).toEqual(["pnpm test", "git status"]);
    stub({ [favoritesStorageKey]: "{oops" });
    expect(loadFavorites()).toEqual([]);
  });

  it("adds once and reports duplicates or storage failure", () => {
    const data = stub();
    expect(addFavorite("pnpm build")).toEqual({ ok: true, added: true });
    expect(addFavorite("pnpm build")).toEqual({ ok: true, added: false });
    expect(JSON.parse(data.get(favoritesStorageKey)!)).toEqual(["pnpm build"]);
    expect(addFavorite("bad\ncommand")).toEqual({ ok: false, added: false });

    stub({}, true);
    expect(saveFavorites(["x"])).toBe(false);
    expect(addFavorite("pnpm build")).toEqual({ ok: false, added: false });
  });
});
