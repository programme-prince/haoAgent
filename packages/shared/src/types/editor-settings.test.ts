import { describe, expect, it } from "vitest";
import {
  DEFAULT_EDITOR_PREFERENCES,
  mergeEditorPreferences,
  normalizeEditorPreferences,
} from "./editor-settings.js";

describe("editor-settings", () => {
  it("clamps invalid ranges and preserves defaults on partial merges", () => {
    expect(normalizeEditorPreferences(null)).toEqual(DEFAULT_EDITOR_PREFERENCES);
    expect(normalizeEditorPreferences({ fontSize: 99, autoSaveDelayMs: 10, minimap: true })).toEqual({
      ...DEFAULT_EDITOR_PREFERENCES,
      fontSize: 24,
      autoSaveDelayMs: 300,
      minimap: true,
    });
    expect(mergeEditorPreferences(DEFAULT_EDITOR_PREFERENCES, { stickyScroll: true, formatOnSave: true })).toEqual({
      ...DEFAULT_EDITOR_PREFERENCES,
      stickyScroll: true,
      formatOnSave: true,
    });
  });
});
