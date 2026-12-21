import { describe, expect, it } from "vitest";
import type { BotFileNode } from "@haoagent/shared";
import {
  EMPTY_FILE_TREE_SELECTION,
  collectFilterAncestorPaths,
  collectTreePaths,
  dedupeNestedNodes,
  dedupeNestedPaths,
  flattenVisiblePaths,
  orderSelectedNodes,
  pruneSelection,
  resolveContextSelection,
  resolveDeleteKeyTargets,
  selectAllVisible,
  selectPlain,
  selectRange,
  toggleSelect,
} from "./file-tree-selection.js";

const sampleTree: BotFileNode[] = [
  {
    name: "src",
    path: "src",
    type: "dir",
    children: [
      { name: "a.ts", path: "src/a.ts", type: "file" },
      {
        name: "sub",
        path: "src/sub",
        type: "dir",
        children: [{ name: "b.ts", path: "src/sub/b.ts", type: "file" }],
      },
    ],
  },
  {
    name: "src-extra",
    path: "src-extra",
    type: "dir",
    children: [{ name: "c.ts", path: "src-extra/c.ts", type: "file" }],
  },
  { name: "README.md", path: "README.md", type: "file" },
];

describe("file-tree selection model", () => {
  it("flattens visible rows respecting expandedDirs and expandAll", () => {
    expect(flattenVisiblePaths(sampleTree, {})).toEqual(["src", "src-extra", "README.md"]);
    expect(flattenVisiblePaths(sampleTree, { src: true })).toEqual([
      "src",
      "src/a.ts",
      "src/sub",
      "src-extra",
      "README.md",
    ]);
    expect(flattenVisiblePaths(sampleTree, {}, true)).toEqual([
      "src",
      "src/a.ts",
      "src/sub",
      "src/sub/b.ts",
      "src-extra",
      "src-extra/c.ts",
      "README.md",
    ]);
  });

  it("handles plain click and Ctrl toggle with anchor updates", () => {
    let state = selectPlain("src/a.ts");
    expect([...state.selected]).toEqual(["src/a.ts"]);
    expect(state.anchor).toBe("src/a.ts");

    state = toggleSelect(state, "README.md");
    expect([...state.selected]).toEqual(["src/a.ts", "README.md"]);
    expect(state.anchor).toBe("README.md");

    state = toggleSelect(state, "src/a.ts");
    expect([...state.selected]).toEqual(["README.md"]);
    expect(state.anchor).toBe("src/a.ts");
  });

  it("handles Shift range downward, upward, cross-directory, and Ctrl+Shift union while keeping anchor fixed", () => {
    const visible = flattenVisiblePaths(sampleTree, { src: true, "src/sub": true, "src-extra": true });

    // Downward range
    const start = selectPlain("src/a.ts");
    const down = selectRange(start, "src-extra/c.ts", visible, false);
    expect([...down.selected]).toEqual(["src/a.ts", "src/sub", "src/sub/b.ts", "src-extra", "src-extra/c.ts"]);
    expect(down.anchor).toBe("src/a.ts");

    // Subsequent Shift click upward from the same anchor replaces previous range
    const up = selectRange(down, "src", visible, false);
    expect([...up.selected]).toEqual(["src", "src/a.ts"]);
    expect(up.anchor).toBe("src/a.ts");

    // Ctrl+Shift union merges new range into existing selection
    const seeded = toggleSelect(selectPlain("README.md"), "src/sub");
    const merged = selectRange(seeded, "src/a.ts", visible, true);
    expect([...merged.selected]).toEqual(["README.md", "src/sub", "src/a.ts"]);
    expect(merged.anchor).toBe("src/sub");
  });

  it("falls back cleanly when Shift is clicked without a visible anchor", () => {
    const visible = ["src", "src-extra", "README.md"];
    const next = selectRange(EMPTY_FILE_TREE_SELECTION, "src-extra", visible, false);
    expect([...next.selected]).toEqual(["src-extra"]);
    expect(next.anchor).toBe("src-extra");
  });

  it("prunes vanished paths after filtering or tree refresh and preserves reference when unchanged", () => {
    const initial = toggleSelect(selectPlain("src/a.ts"), "README.md");
    const allPaths = collectTreePaths(sampleTree);
    expect(pruneSelection(initial, allPaths)).toBe(initial);

    const pruned = pruneSelection(initial, new Set(["src/a.ts"]));
    expect([...pruned.selected]).toEqual(["src/a.ts"]);
    expect(pruned.anchor).toBeNull();

    const empty = pruneSelection(pruned, new Set(["other.txt"]));
    expect(empty).toBe(EMPTY_FILE_TREE_SELECTION);
  });

  it("resolves right-click selection and Ctrl+A visible selection", () => {
    const multi = toggleSelect(selectPlain("src/a.ts"), "README.md");
    expect(resolveContextSelection(multi, "src/a.ts")).toBe(multi);

    const collapsed = resolveContextSelection(multi, "src-extra");
    expect([...collapsed.selected]).toEqual(["src-extra"]);
    expect(collapsed.anchor).toBe("src-extra");

    const all = selectAllVisible(["src", "README.md"]);
    expect([...all.selected]).toEqual(["src", "README.md"]);
  });

  it("deduplicates nested paths without confusing sibling prefixes like src vs src-extra", () => {
    expect(
      dedupeNestedPaths(["src/sub/b.ts", "src", "src/a.ts", "src-extra/c.ts", "src"])
    ).toEqual(["src", "src-extra/c.ts"]);

    const ordered = orderSelectedNodes(
      sampleTree,
      new Set(["src", "src/a.ts", "src/sub/b.ts", "src-extra/c.ts", "README.md"])
    );
    expect(dedupeNestedNodes(ordered).map((n) => n.path)).toEqual(["src", "src-extra/c.ts", "README.md"]);
  });

  it("deduplicates deeply nested chains and preserves order", () => {
    expect(
      dedupeNestedPaths(["a", "a/b", "a/b/c/d.txt", "z.txt", "a/b/c"])
    ).toEqual(["a", "z.txt"]);
    expect(dedupeNestedPaths([])).toEqual([]);
  });

  it("collects filter-ancestor dirs and excludes them from select-all and ranges", () => {
    // Mirrors what filterFileTree produces for query ".tmp": src keeps only the
    // matched child, and the dir itself is marked as a display-only ancestor.
    const filteredTree: BotFileNode[] = [
      {
        name: "src",
        path: "src",
        type: "dir",
        filterAncestor: true,
        children: [{ name: "a.tmp", path: "src/a.tmp", type: "file" }],
      },
      { name: "a.tmp", path: "a.tmp", type: "file" },
    ];
    const ancestors = collectFilterAncestorPaths(filteredTree);
    expect([...ancestors]).toEqual(["src"]);

    const visible = flattenVisiblePaths(filteredTree, { src: true });
    const all = selectAllVisible(visible, ancestors);
    expect([...all.selected].sort()).toEqual(["a.tmp", "src/a.tmp"]);
    expect(all.selected.has("src")).toBe(false);

    const ranged = selectRange(EMPTY_FILE_TREE_SELECTION, "src/a.tmp", visible, false, ancestors);
    expect([...ranged.selected]).toEqual(["src/a.tmp"]);
    expect(ranged.anchor).toBe("src/a.tmp");

    // Shift-clicking a filter-ancestor dir with no anchor must not select it.
    const shiftOnAncestor = selectRange(EMPTY_FILE_TREE_SELECTION, "src", visible, false, ancestors);
    expect(shiftOnAncestor).toBe(EMPTY_FILE_TREE_SELECTION);

    // Ctrl-clicking a filter-ancestor dir must not toggle it into selection.
    const ctrlOnAncestor = toggleSelect(ranged, "src", ancestors);
    expect(ctrlOnAncestor).toBe(ranged);

    // A dir selected before filtering must be pruned once it becomes a filterAncestor.
    const preFilterSelected = toggleSelect(selectPlain("src"), "a.tmp");
    const prunedAfterFilter = pruneSelection(preFilterSelected, collectTreePaths(filteredTree), ancestors);
    expect([...prunedAfterFilter.selected]).toEqual(["a.tmp"]);
    expect(prunedAfterFilter.anchor).toBe("a.tmp");

    // Without the exclusion set (unfiltered tree), select-all keeps dirs.
    const plainAll = selectAllVisible(visible);
    expect(plainAll.selected.has("src")).toBe(true);
  });

  it("resolves Delete key targets strictly from active selection, including single-item selection after Ctrl-deselect", () => {
    // Select src/a.ts and README.md, then Ctrl-deselect README.md (focus stays on README.md).
    const afterDeselect = toggleSelect(toggleSelect(selectPlain("src/a.ts"), "README.md"), "README.md");
    expect([...afterDeselect.selected]).toEqual(["src/a.ts"]);
    expect(afterDeselect.anchor).toBe("README.md");
    expect(resolveDeleteKeyTargets(sampleTree, afterDeselect).map((n) => n.path)).toEqual(["src/a.ts"]);

    // Deselecting the last item leaves selection empty -> Delete must target nothing.
    const cleared = toggleSelect(afterDeselect, "src/a.ts");
    expect(resolveDeleteKeyTargets(sampleTree, cleared)).toEqual([]);
  });
});
