import { describe, expect, it } from "vitest";
import {
  canDropTreeItemsOnDir,
  formatTreeDropReferences,
  isImageFileName,
  parentDirOf,
  rewriteMovedPath,
  type FileTreeDragPayload,
} from "./file-tree-drag.js";

const scope = { kind: "channels" as const, id: "ch1", workspace: true };

function makePayload(items: FileTreeDragPayload["items"]): FileTreeDragPayload {
  return { scope, rootDir: "/repo", items };
}

describe("file-tree-drag", () => {
  it("computes parent directories cleanly", () => {
    expect(parentDirOf("a.ts")).toBe("");
    expect(parentDirOf("src/a.ts")).toBe("src");
    expect(parentDirOf("src/components/Button.tsx")).toBe("src/components");
  });

  it("blocks dropping into self, descendant, same parent, cross-scope, or read-only", () => {
    const dirPayload = makePayload([{ relPath: "src/ui", absPath: "/repo/src/ui", name: "ui", type: "dir" }]);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "src/ui", false)).toBe(false);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "src/ui/sub", false)).toBe(false);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "src", false)).toBe(false);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "", false)).toBe(true);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "packages", false)).toBe(true);
    expect(canDropTreeItemsOnDir(dirPayload, scope, "packages", true)).toBe(false);
    expect(canDropTreeItemsOnDir(dirPayload, { kind: "bots", id: "b1" }, "packages", false)).toBe(false);
  });

  it("formats workspace references for files, directories, and paths with spaces", () => {
    const text = formatTreeDropReferences([
      { relPath: "src/App.tsx", absPath: "/repo/src/App.tsx", name: "App.tsx", type: "file" },
      { relPath: "src/components", absPath: "/repo/src/components", name: "components", type: "dir" },
      { relPath: "docs/my spec.md", absPath: "/repo/docs/my spec.md", name: "my spec.md", type: "file" },
    ]);
    expect(text).toBe('@src/App.tsx @src/components/ @"docs/my spec.md"');
  });

  it("identifies image filenames and rewrites moved paths", () => {
    expect(isImageFileName("shot.png")).toBe(true);
    expect(isImageFileName("photo.JPEG")).toBe(true);
    expect(isImageFileName("index.ts")).toBe(false);

    expect(rewriteMovedPath("src/a.ts", "src/a.ts", "lib/a.ts")).toBe("lib/a.ts");
    expect(rewriteMovedPath("src/ui/btn.tsx", "src/ui", "packages/ui")).toBe("packages/ui/btn.tsx");
    expect(rewriteMovedPath("src/ui-extra/btn.tsx", "src/ui", "packages/ui")).toBeNull();
  });
});

describe("parentDirOf", () => {
  it("trims leading/trailing slashes before computing the parent", () => {
    expect(parentDirOf("/a/b/c")).toBe("a/b");
    expect(parentDirOf("a/b/c/")).toBe("a/b");
    expect(parentDirOf("/")).toBe("");
    expect(parentDirOf("//a")).toBe("");
  });

  it("trims long interior slash runs in linear time (polynomial-redos regression)", () => {
    const p = `x${"/".repeat(100_000)}x`;
    const t0 = Date.now();
    parentDirOf(p);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
