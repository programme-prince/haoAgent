import { describe, expect, it } from "vitest";
import { SHORTCUT_DEFINITION_MAP } from "@haoagent/shared";
import {
  LatestSearchGate,
  buildTextSearchRequest,
  isAbortError,
  mapTreePathToSearchScope,
  searchFileMatches,
  splitGlobInput,
  splitMatchHighlight,
} from "./file-search.js";
import { detectShortcutConflicts } from "./shortcuts/registry.js";

describe("file-search helpers", () => {
  it("splits include/exclude globs on commas and newlines without breaking brace groups", () => {
    expect(splitGlobInput("*.ts, *.tsx\nsrc/**,  ")).toEqual(["*.ts", "*.tsx", "src/**"]);
    expect(splitGlobInput("*.{ts,tsx}, *.md")).toEqual(["*.{ts,tsx}", "*.md"]);
    expect(splitGlobInput(" , \n ")).toEqual([]);
  });

  it("maps search options to the workspace search request and omits defaults", () => {
    expect(
      buildTextSearchRequest("  needle  ", {
        caseSensitive: false,
        wholeWord: false,
        regex: false,
        include: "",
        exclude: "",
        scopePath: "",
      }),
    ).toEqual({ query: "needle" });
    expect(
      buildTextSearchRequest("ne+dle", {
        caseSensitive: true,
        wholeWord: true,
        regex: true,
        include: "*.ts, src/**",
        exclude: "*.min.js",
        scopePath: "src/components",
      }),
    ).toEqual({
      query: "ne+dle",
      caseSensitive: true,
      wholeWord: true,
      regex: true,
      include: ["*.ts", "src/**"],
      exclude: ["*.min.js"],
      scopePath: "src/components",
    });
  });

  it("slices match highlights by 1-based UTF-16 column and clamps out-of-range values", () => {
    expect(splitMatchHighlight("const needle = 1;", 7, 6)).toEqual({
      before: "const ",
      match: "needle",
      after: " = 1;",
    });
    expect(splitMatchHighlight("中文Hello end", 3, 5)).toEqual({
      before: "中文",
      match: "Hello",
      after: " end",
    });
    expect(splitMatchHighlight("short", 99, 5)).toEqual({ before: "short", match: "", after: "" });
    expect(splitMatchHighlight("short", 3, 99)).toEqual({ before: "sh", match: "ort", after: "" });
    expect(splitMatchHighlight("short", 1, 0)).toEqual({ before: "short", match: "", after: "" });
  });

  it("ranks and caps fuzzy file-name matches", () => {
    const paths = ["src/App.tsx", "src/components/QuickOpen.tsx", "docs/app-guide.md"];
    const all = searchFileMatches(paths, "app");
    expect(all).toEqual({ visible: ["src/App.tsx", "docs/app-guide.md"], hidden: 0 });
    const capped = searchFileMatches(paths, "app", 1);
    expect(capped).toEqual({ visible: ["src/App.tsx"], hidden: 1 });
  });

  it("aborts stale requests and drops responses from superseded searches", () => {
    const gate = new LatestSearchGate();
    const first = gate.begin();
    expect(gate.isCurrent(first.seq)).toBe(true);
    const second = gate.begin();
    expect(first.signal.aborted).toBe(true);
    expect(gate.isCurrent(first.seq)).toBe(false);
    expect(gate.isCurrent(second.seq)).toBe(true);
    expect(second.signal.aborted).toBe(false);
    gate.cancel();
    expect(second.signal.aborted).toBe(true);
    expect(gate.isCurrent(second.seq)).toBe(false);
  });

  it("maps file-tree folders to workspace search scopes for DM, group and remote trees", () => {
    expect(mapTreePathToSearchScope("src/components", { projectView: true, group: false, treeIsWorkspaceRoot: false }))
      .toBe("src/components");
    expect(mapTreePathToSearchScope("workspace/src", { projectView: false, group: true, treeIsWorkspaceRoot: false }))
      .toBe("src");
    expect(mapTreePathToSearchScope("workspace", { projectView: false, group: true, treeIsWorkspaceRoot: false }))
      .toBe("");
    expect(mapTreePathToSearchScope("attachments", { projectView: false, group: true, treeIsWorkspaceRoot: false }))
      .toBeNull();
    expect(mapTreePathToSearchScope("src", { projectView: false, group: true, treeIsWorkspaceRoot: true }))
      .toBe("src");
  });

  it("recognizes abort errors and registers the search shortcut without conflicts", () => {
    expect(isAbortError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(true);
    expect(isAbortError(new Error("other"))).toBe(false);
    expect(SHORTCUT_DEFINITION_MAP["files.searchInWorkspace"].defaultChord).toBe("Mod+Shift+E");
    expect(detectShortcutConflicts(null, "Win32").has("files.searchInWorkspace")).toBe(false);
    expect(detectShortcutConflicts(null, "MacIntel").has("files.searchInWorkspace")).toBe(false);
  });
});
