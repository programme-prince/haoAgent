import { describe, expect, it } from "vitest";
import { computeVirtualWindow, FILE_TREE_ROW_HEIGHT, flattenTreeForVirtualList } from "./file-tree-view.js";

describe("file-tree-view", () => {
  const tree = [
    {
      name: "src",
      path: "src",
      type: "dir" as const,
      children: [
        {
          name: "core",
          path: "src/core",
          type: "dir" as const,
          children: [
            { name: "index.ts", path: "src/core/index.ts", type: "file" as const },
            { name: ".env", path: "src/core/.env", type: "file" as const },
            { name: "debug.log", path: "src/core/debug.log", type: "file" as const },
          ],
        },
      ],
    },
  ];

  it("compacts single-child directory chains and filters dotfiles / gitignored entries", () => {
    const compacted = flattenTreeForVirtualList(tree, {
      expandedDirs: { "src/core": true },
      showDotfiles: false,
      showGitIgnored: false,
      compactFolders: true,
      isFiltering: false,
      isIgnored: (p) => p.endsWith(".log"),
    });
    expect(compacted.map((r) => r.displayLabel)).toEqual(["src / core", "index.ts"]);

    const withIgnored = flattenTreeForVirtualList(tree, {
      expandedDirs: { src: true, "src/core": true },
      showDotfiles: true,
      showGitIgnored: true,
      compactFolders: false,
      isFiltering: false,
      isIgnored: (p) => p.endsWith(".log"),
    });
    expect(withIgnored.find((r) => r.node.name === "debug.log")?.isIgnored).toBe(true);
    expect(withIgnored.some((r) => r.node.name === ".env")).toBe(true);
  });

  it("computes bounded fixed-26px virtual windows accurately", () => {
    const win = computeVirtualWindow(260, 260, 500, FILE_TREE_ROW_HEIGHT, 2);
    expect(win.totalHeight).toBe(500 * 26);
    expect(win.startIndex).toBe(8);
    expect(win.endIndex).toBe(22);
    expect(win.offsetTop).toBe(8 * 26);
    expect(computeVirtualWindow(0, 260, 0)).toEqual({ startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 });
  });
});
