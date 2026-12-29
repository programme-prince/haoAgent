import { describe, expect, it, vi } from "vitest";
import {
  COMPOSER_COLLAPSED_STORAGE_KEY,
  readComposerCollapsedPreference,
  summarizeComposerDraft,
  writeComposerCollapsedPreference,
} from "./composer-collapse.js";

function storage() {
  const values = new Map<string, string>();
  return {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    },
  };
}

describe("composer collapse preference", () => {
  it("round-trips the stable localStorage key", () => {
    const store = storage();
    expect(readComposerCollapsedPreference(store)).toBe(false);
    writeComposerCollapsedPreference(true, store);
    expect(store.localStorage.getItem(COMPOSER_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(readComposerCollapsedPreference(store)).toBe(true);
    writeComposerCollapsedPreference(false, store);
    expect(readComposerCollapsedPreference(store)).toBe(false);
  });

  it("keeps the composer usable when accessing or writing localStorage throws", () => {
    const blocked = { get localStorage(): Storage { throw new Error("Blocked"); } };
    expect(readComposerCollapsedPreference(blocked)).toBe(false);
    expect(() => writeComposerCollapsedPreference(true, blocked)).not.toThrow();

    const store = storage();
    vi.spyOn(store.localStorage, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
    expect(() => writeComposerCollapsedPreference(true, store)).not.toThrow();
  });

  it("summarizes a draft as one truncated line", () => {
    expect(summarizeComposerDraft("  \n first  line\r\nsecond line  ", 40)).toBe("first line");
    expect(summarizeComposerDraft("  \n\t ")).toBe("");
    expect(summarizeComposerDraft("abcdefghij", 6)).toBe("abcde…");
    expect(summarizeComposerDraft("🧪🧪🧪🧪", 3)).toBe("🧪🧪…");
  });
});
