import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalWorkspaceFs } from "./workspace-fs.js";
import { listWorkspaceFiles } from "./workspace-file-list.js";

describe("listWorkspaceFiles", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-list-"));
    roots.push(root);
    return root;
  }

  it("honors gitignore, skips unsafe directories, filters queries, and reports truncation", async () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, ".gitignore"), "*.secret\nignored-dir/\n");
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, "ignored-dir"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "src", "keep.ts"), "");
    fs.writeFileSync(path.join(root, "src", "drop.secret"), "");
    fs.writeFileSync(path.join(root, "ignored-dir", "hidden.ts"), "");
    fs.writeFileSync(path.join(root, "node_modules", "package.js"), "");

    const fsImpl = createLocalWorkspaceFs();
    await expect(listWorkspaceFiles(fsImpl, path.join(root, "..", path.basename(root)), { query: "KEEP" }))
      .resolves.toEqual({ files: [{ path: "src/keep.ts", name: "keep.ts" }], truncated: false });
    await expect(listWorkspaceFiles(fsImpl, root, { maxResults: 1 }))
      .resolves.toMatchObject({ truncated: true, files: [{ path: ".gitignore", name: ".gitignore" }] });
  });

  it("skips .git, nested gitignore rules, and symlinked entries without escaping the root", async () => {
    const root = fixture();
    const outside = fixture();
    fs.writeFileSync(path.join(outside, "outside.ts"), "");
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), "");
    fs.mkdirSync(path.join(root, "nested"));
    fs.writeFileSync(path.join(root, ".gitignore"), "*.log\n!keep.log\n");
    fs.writeFileSync(path.join(root, "nested", ".gitignore"), "*.tmp\n");
    fs.writeFileSync(path.join(root, "nested", "drop.tmp"), "");
    fs.writeFileSync(path.join(root, "nested", "keep.ts"), "");
    fs.writeFileSync(path.join(root, "debug.log"), "");
    fs.writeFileSync(path.join(root, "keep.log"), "");
    let symlinksCreated = true;
    try {
      fs.symlinkSync(outside, path.join(root, "linked-outside"), "junction");
      fs.symlinkSync(path.join(outside, "outside.ts"), path.join(root, "linked-file.ts"), "file");
    } catch {
      symlinksCreated = false;
    }

    const result = await listWorkspaceFiles(createLocalWorkspaceFs(), root);
    const paths = result.files.map(file => file.path);
    expect(paths).toContain("nested/keep.ts");
    expect(paths).toContain("keep.log");
    expect(paths).not.toContain("debug.log");
    expect(paths).not.toContain("nested/drop.tmp");
    expect(paths.some(p => p.startsWith(".git/"))).toBe(false);
    expect(paths).not.toContain("outside.ts");
    if (symlinksCreated) {
      expect(paths.some(p => p.startsWith("linked-outside"))).toBe(false);
      expect(paths).not.toContain("linked-file.ts");
    }
    expect(result.truncated).toBe(false);
  });

  it("ignores entries with path separators and treats a missing root as an empty list", async () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, "a.ts"), "");
    const result = await listWorkspaceFiles(createLocalWorkspaceFs(), root, { query: "../" });
    expect(result.files).toEqual([]);
    await expect(listWorkspaceFiles(createLocalWorkspaceFs(), path.join(root, "does-not-exist")))
      .resolves.toEqual({ files: [], truncated: false });
  });
});
