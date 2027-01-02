import { z } from "zod";

export interface EditorPreferences {
  fontSize: number;
  wordWrap: boolean;
  minimap: boolean;
  stickyScroll: boolean;
  autoSave: boolean;
  autoSaveDelayMs: number;
  formatOnSave: boolean;
}

export const DEFAULT_EDITOR_PREFERENCES: EditorPreferences = {
  fontSize: 13,
  wordWrap: false,
  minimap: false,
  stickyScroll: false,
  autoSave: false,
  autoSaveDelayMs: 1200,
  formatOnSave: false,
};

export function cloneDefaultEditorPreferences(): EditorPreferences {
  return { ...DEFAULT_EDITOR_PREFERENCES };
}

export const EditorPreferencesPatchSchema = z.object({
  fontSize: z.number().int().min(10).max(24).optional(),
  wordWrap: z.boolean().optional(),
  minimap: z.boolean().optional(),
  stickyScroll: z.boolean().optional(),
  autoSave: z.boolean().optional(),
  autoSaveDelayMs: z.number().int().min(300).max(10_000).optional(),
  formatOnSave: z.boolean().optional(),
});

export type EditorPreferencesPatch = z.infer<typeof EditorPreferencesPatchSchema>;

export function normalizeEditorPreferences(raw: unknown): EditorPreferences {
  if (!raw || typeof raw !== "object") return cloneDefaultEditorPreferences();
  const obj = raw as Record<string, unknown>;
  const fontSize = typeof obj.fontSize === "number" && Number.isFinite(obj.fontSize)
    ? Math.max(10, Math.min(24, Math.round(obj.fontSize)))
    : DEFAULT_EDITOR_PREFERENCES.fontSize;
  const autoSaveDelayMs = typeof obj.autoSaveDelayMs === "number" && Number.isFinite(obj.autoSaveDelayMs)
    ? Math.max(300, Math.min(10_000, Math.round(obj.autoSaveDelayMs)))
    : DEFAULT_EDITOR_PREFERENCES.autoSaveDelayMs;
  return {
    fontSize,
    wordWrap: typeof obj.wordWrap === "boolean" ? obj.wordWrap : DEFAULT_EDITOR_PREFERENCES.wordWrap,
    minimap: typeof obj.minimap === "boolean" ? obj.minimap : DEFAULT_EDITOR_PREFERENCES.minimap,
    stickyScroll: typeof obj.stickyScroll === "boolean" ? obj.stickyScroll : DEFAULT_EDITOR_PREFERENCES.stickyScroll,
    autoSave: typeof obj.autoSave === "boolean" ? obj.autoSave : DEFAULT_EDITOR_PREFERENCES.autoSave,
    autoSaveDelayMs,
    formatOnSave: typeof obj.formatOnSave === "boolean" ? obj.formatOnSave : DEFAULT_EDITOR_PREFERENCES.formatOnSave,
  };
}

export function mergeEditorPreferences(
  base: EditorPreferences,
  patch?: EditorPreferencesPatch,
): EditorPreferences {
  if (!patch) return { ...base };
  return normalizeEditorPreferences({
    ...base,
    ...patch,
  });
}
