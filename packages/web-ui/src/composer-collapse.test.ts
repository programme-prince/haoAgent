import { describe, expect, it } from "vitest";
import {
  COMPOSER_COLLAPSED_STORAGE_KEY,
  readComposerCollapsedPreference,
  summarizeComposerDraft,
  writeComposerCollapsedPreference,
} from "./composer-collapse.js";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe("composer collapse preference", () => {
  it("round-trips the stable localStorage key", () => {
    const store = storage();
    expect(readComposerCollapsedPreference(store)).toBe(false);
    writeComposerCollapsedPreference(true, store);
    expect(store.getItem(COMPOSER_COLLAPSED_STORAGE_KEY)).toBe("1");
    expect(readComposerCollapsedPreference(store)).toBe(true);
    writeComposerCollapsedPreference(false, store);
    expect(readComposerCollapsedPreference(store)).toBe(false);
  });

  it("summarizes a draft as one truncated line", () => {
    expect(summarizeComposerDraft("  first line\nsecond line  ", 40)).toBe("first line second line");
    expect(summarizeComposerDraft("abcdefghij", 6)).toBe("abcde…");
  });
});
