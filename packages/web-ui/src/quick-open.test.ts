import { describe, expect, it } from "vitest";
import { filterQuickOpenPaths, parseQuickOpenInput, scoreQuickOpenPath } from "./quick-open.js";
import { detectShortcutConflicts, findConflictsForCandidate } from "./shortcuts/registry.js";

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

  it("keeps Mod+P quick open free of conflicts with existing shortcuts", () => {
    expect(findConflictsForCandidate("files.quickOpen", "Mod+P", null, "Win32")).toEqual([]);
    expect(findConflictsForCandidate("files.quickOpen", "Mod+P", null, "MacIntel")).toEqual([]);
    expect(detectShortcutConflicts(null, "Win32").has("files.quickOpen")).toBe(false);
  });
});
