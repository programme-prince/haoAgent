import { z } from "zod";

export type ShortcutScope = "global" | "chat" | "terminal" | "browser" | "file-tree";

export const SHORTCUT_ACTION_IDS = [
  "app.commandPalette",
  "app.globalSearch",
  "app.openSettings",
  "app.toggleSidebar",
  "app.toggleInspector",
  "app.reopenClosedTab",
  "app.closeActiveTab",
  "app.toggleSkillsView",
  "chat.newBot",
  "chat.newGroup",
  "chat.focusComposer",
  "terminal.toggleDock",
  "terminal.toggleFloating",
  "terminal.newTab",
  "terminal.find",
  "browser.openNewTab",
  "browser.find",
  "browser.hardReload",
  "browser.toggleGrab",
  "browser.zoomIn",
  "browser.zoomOut",
  "browser.zoomReset",
  "files.rename",
  "files.delete",
  "files.quickOpen",
  "files.searchInWorkspace",
  "files.navigateBack",
  "files.navigateForward",
] as const;

export type ShortcutActionId = (typeof SHORTCUT_ACTION_IDS)[number];

export interface ShortcutDefinition {
  id: ShortcutActionId;
  scope: ShortcutScope;
  defaultChord: string;
  allowInInput?: boolean;
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  { id: "app.commandPalette", scope: "global", defaultChord: "Mod+Shift+P", allowInInput: true },
  { id: "app.globalSearch", scope: "global", defaultChord: "Mod+Shift+F", allowInInput: true },
  { id: "app.openSettings", scope: "global", defaultChord: "Mod+,", allowInInput: true },
  { id: "app.toggleSidebar", scope: "global", defaultChord: "Mod+B", allowInInput: true },
  { id: "app.toggleInspector", scope: "global", defaultChord: "Mod+Shift+B", allowInInput: true },
  { id: "app.reopenClosedTab", scope: "global", defaultChord: "Mod+Shift+T", allowInInput: true },
  { id: "app.closeActiveTab", scope: "global", defaultChord: "Mod+W", allowInInput: false },
  { id: "app.toggleSkillsView", scope: "global", defaultChord: "Mod+K", allowInInput: false },
  { id: "chat.newBot", scope: "chat", defaultChord: "Mod+N", allowInInput: false },
  { id: "chat.newGroup", scope: "chat", defaultChord: "Mod+Shift+N", allowInInput: false },
  { id: "chat.focusComposer", scope: "chat", defaultChord: "Mod+L", allowInInput: true },
  { id: "terminal.toggleDock", scope: "terminal", defaultChord: "Mod+Backquote", allowInInput: true },
  { id: "terminal.toggleFloating", scope: "global", defaultChord: "Ctrl+Alt+A", allowInInput: true },
  { id: "terminal.newTab", scope: "terminal", defaultChord: "Mod+Shift+Backquote", allowInInput: true },
  // Mod+Shift+F is taken by app.globalSearch; avoid shipping a default conflict.
  { id: "terminal.find", scope: "terminal", defaultChord: "Mod+G", allowInInput: true },
  { id: "browser.openNewTab", scope: "global", defaultChord: "Mod+Shift+O", allowInInput: true },
  { id: "browser.find", scope: "browser", defaultChord: "Mod+F", allowInInput: true },
  { id: "browser.hardReload", scope: "browser", defaultChord: "Mod+Shift+R", allowInInput: true },
  { id: "browser.toggleGrab", scope: "browser", defaultChord: "Alt+C", allowInInput: true },
  { id: "browser.zoomIn", scope: "browser", defaultChord: "Mod+=", allowInInput: true },
  { id: "browser.zoomOut", scope: "browser", defaultChord: "Mod+-", allowInInput: true },
  { id: "browser.zoomReset", scope: "browser", defaultChord: "Mod+0", allowInInput: true },
  { id: "files.rename", scope: "file-tree", defaultChord: "F2", allowInInput: false },
  { id: "files.delete", scope: "file-tree", defaultChord: "Delete", allowInInput: false },
  // Quick Open is global because it opens independently of file-tree focus.
  { id: "files.quickOpen", scope: "global", defaultChord: "Mod+P", allowInInput: true },
  // Mod+Shift+F is taken by app.globalSearch; Mod+Shift+E focuses the workspace File/Text search.
  { id: "files.searchInWorkspace", scope: "global", defaultChord: "Mod+Shift+E", allowInInput: true },
  { id: "files.navigateBack", scope: "global", defaultChord: "Alt+ArrowLeft", allowInInput: true },
  { id: "files.navigateForward", scope: "global", defaultChord: "Alt+ArrowRight", allowInInput: true },
];

export const SHORTCUT_DEFINITION_MAP: Readonly<Record<ShortcutActionId, ShortcutDefinition>> =
  Object.fromEntries(SHORTCUT_DEFINITIONS.map((def) => [def.id, def])) as Record<
    ShortcutActionId,
    ShortcutDefinition
  >;

export interface KeyboardShortcutPreferences {
  /** User overrides only; null explicitly unbinds the action, undefined falls back to default. */
  bindings: Partial<Record<ShortcutActionId, string | null>>;
}

export const DEFAULT_KEYBOARD_SHORTCUT_PREFERENCES: KeyboardShortcutPreferences = {
  bindings: {},
};

export function cloneDefaultKeyboardShortcuts(): KeyboardShortcutPreferences {
  return { bindings: {} };
}

const VALID_ACTION_SET = new Set<string>(SHORTCUT_ACTION_IDS);

export const KeyboardShortcutPreferencesPatchSchema = z.object({
  bindings: z
    .record(z.string(), z.union([z.string().max(64), z.null(), z.undefined()]))
    .optional(),
  resetAll: z.boolean().optional(),
});
export type KeyboardShortcutPreferencesPatch = z.infer<
  typeof KeyboardShortcutPreferencesPatchSchema
>;

export function normalizeKeyboardShortcuts(raw: unknown): KeyboardShortcutPreferences {
  if (!raw || typeof raw !== "object") return cloneDefaultKeyboardShortcuts();
  const obj = raw as Record<string, unknown>;
  const rawBindings = obj.bindings;
  if (!rawBindings || typeof rawBindings !== "object") return cloneDefaultKeyboardShortcuts();
  const bindings: Partial<Record<ShortcutActionId, string | null>> = {};
  for (const [k, v] of Object.entries(rawBindings as Record<string, unknown>)) {
    if (!VALID_ACTION_SET.has(k)) continue;
    if (v === null) {
      bindings[k as ShortcutActionId] = null;
    } else if (typeof v === "string" && v.trim().length > 0) {
      bindings[k as ShortcutActionId] = v.trim();
    }
  }
  return { bindings };
}

export function mergeKeyboardShortcuts(
  base: KeyboardShortcutPreferences,
  patch: KeyboardShortcutPreferencesPatch
): KeyboardShortcutPreferences {
  if (patch.resetAll) return cloneDefaultKeyboardShortcuts();
  const next: Partial<Record<ShortcutActionId, string | null>> = { ...base.bindings };
  if (patch.bindings) {
    for (const [k, v] of Object.entries(patch.bindings)) {
      if (!VALID_ACTION_SET.has(k)) continue;
      const actionId = k as ShortcutActionId;
      if (v === undefined || v === "") {
        delete next[actionId];
      } else if (v === null) {
        next[actionId] = null;
      } else {
        const trimmed = v.trim();
        if (trimmed === SHORTCUT_DEFINITION_MAP[actionId].defaultChord) {
          delete next[actionId];
        } else {
          next[actionId] = trimmed;
        }
      }
    }
  }
  return { bindings: next };
}
