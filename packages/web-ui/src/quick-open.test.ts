import { describe, expect, it } from "vitest";
import { filterQuickOpenPaths, parseQuickOpenInput, scoreQuickOpenPath, sliceQuickOpenResults } from "./quick-open.js";
import {
  detectShortcutConflicts,
  findConflictsForCandidate,
  matchShortcutEvent,
  resolveShortcutChord,
} from "./shortcuts/registry.js";

const winCtrlP = {
  key: "p",
  code: "KeyP",
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  keyCode: 80,
  getModifierState: () => false,
};

describe("quick open matching", () => {
  it("parses line and column suffixes without losing the path query", () => {
    expect(parseQuickOpenInput("src/App.tsx:12:7")).toEqual({
      query: "src/App.tsx",
      location: { line: 12, column: 7 },
    });
    expect(parseQuickOpenInput("src/App.tsx:12")).toEqual({
      query: "src/App.tsx",
      location: { line: 12 },
    });
    expect(parseQuickOpenInput("src/App.tsx:0")).toEqual({
      query: "src/App.tsx",
      location: {},
    });
    expect(parseQuickOpenInput("  src/App.tsx  ")).toEqual({
      query: "src/App.tsx",
      location: {},
    });
  });

  it("matches path tokens case-insensitively and ranks recent files first", () => {
    expect(filterQuickOpenPaths(
      ["src/components/App.tsx", "docs/app-guide.md", "src/api.ts"],
      "app",
      ["docs/app-guide.md"],
    )).toEqual(["docs/app-guide.md", "src/components/App.tsx"]);
  });

  it("drops non-matching paths and boosts path-suffix matches", () => {
    expect(scoreQuickOpenPath("src/api.ts", "zzz")).toBe(-1);
    expect(scoreQuickOpenPath("src/components/App.tsx", "app.tsx")).toBeGreaterThan(
      scoreQuickOpenPath("src/components/App.tsx.bak", "app.tsx"),
    );
    expect(filterQuickOpenPaths(["src/api.ts", "src/app.ts"], "app")).toEqual(["src/app.ts"]);
  });

  it("matches multi-token and abbreviated fuzzy queries without accepting unrelated paths", () => {
    expect(filterQuickOpenPaths(
      ["src/components/App.tsx", "src/components/QuickOpen.tsx", "src/api.ts"],
      "comp app",
    )).toEqual(["src/components/App.tsx"]);
    expect(filterQuickOpenPaths(["src/components/QuickOpen.tsx", "src/api.ts"], "scomp")).toEqual([
      "src/components/QuickOpen.tsx",
    ]);
    expect(filterQuickOpenPaths(["src/api.ts"], "app")).toEqual([]);
    expect(scoreQuickOpenPath("src/components/App.tsx", "app tsx")).toBeGreaterThan(0);
  });

  it("bounds the rendered result rows and reports how many matches are hidden", () => {
    const paths = Array.from({ length: 250 }, (_, index) => `src/file-${index}.ts`);
    const sliced = sliceQuickOpenResults(paths, 200);
    expect(sliced.visible).toHaveLength(200);
    expect(sliced.hidden).toBe(50);
    expect(sliceQuickOpenResults(paths, 250)).toEqual({ visible: paths, hidden: 0 });
  });

  it("keeps Mod+P quick open free of conflicts with existing shortcuts", () => {
    expect(resolveShortcutChord("files.quickOpen", { bindings: {} })).toBe("Mod+P");
    expect(resolveShortcutChord("app.commandPalette", { bindings: {} })).toBe("Mod+Shift+P");
    expect(findConflictsForCandidate("files.quickOpen", "Mod+P", null, "Win32")).toEqual([]);
    expect(findConflictsForCandidate("files.quickOpen", "Mod+P", null, "MacIntel")).toEqual([]);
    expect(detectShortcutConflicts(null, "Win32").has("files.quickOpen")).toBe(false);
    expect(matchShortcutEvent(winCtrlP, "Mod+P", "Win32")).toBe(true);
    expect(matchShortcutEvent(winCtrlP, "Mod+Shift+P", "Win32")).toBe(false);
  });

  it("uses a rebound chord immediately and stops matching the default chord", () => {
    const prefs = { bindings: { "files.quickOpen": "Alt+P" as const } };
    expect(resolveShortcutChord("files.quickOpen", prefs)).toBe("Alt+P");
    expect(matchShortcutEvent(winCtrlP, resolveShortcutChord("files.quickOpen", prefs), "Win32")).toBe(false);
    expect(matchShortcutEvent({ ...winCtrlP, ctrlKey: false, altKey: true }, "Alt+P", "Win32")).toBe(true);
  });

  it("reports conflicts when rebinding files.quickOpen onto another global shortcut", () => {
    expect(findConflictsForCandidate("files.quickOpen", "Mod+Shift+P", null, "Win32")).toEqual(["app.commandPalette"]);
    expect(findConflictsForCandidate("files.quickOpen", "Ctrl+Shift+Y", null, "Win32")).toEqual([]);
  });

  it("does not match Mod+P after an explicit unbind", () => {
    const prefs = { bindings: { "files.quickOpen": null } };
    expect(resolveShortcutChord("files.quickOpen", prefs)).toBeNull();
    expect(matchShortcutEvent(winCtrlP, resolveShortcutChord("files.quickOpen", prefs), "Win32")).toBe(false);
  });
});
