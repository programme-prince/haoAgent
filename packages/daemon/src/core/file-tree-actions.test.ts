import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyFileTreeBatchAction } from "./file-tree-actions.js";

describe("applyFileTreeBatchAction", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-batch-tree-"));
    fs.mkdirSync(path.join(root, "dir", "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "dir", "sub", "child.txt"), "child");
    fs.writeFileSync(path.join(root, "a.md"), "alpha");
    fs.writeFileSync(path.join(root, "b.md"), "beta");
    fs.writeFileSync(path.join(root, "bot.json"), "{}");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("batch deletes with nested deduplication and partial failure reporting for managed/invalid paths", () => {
    const res = applyFileTreeBatchAction(root, ["bot.json"], {
      action: "delete",
      paths: ["dir/sub/child.txt", "dir", "a.md", "bot.json", "../escape.txt"],
    });

    // dir/sub/child.txt is deduped because dir is also selected
    expect(res.results.map((r) => r.path)).toEqual(["dir", "a.md", "bot.json", "../escape.txt"]);
    expect(res.succeeded).toBe(2);
    expect(res.failed).toBe(2);
    expect(res.results[0]).toEqual({ path: "dir", ok: true });
    expect(res.results[1]).toEqual({ path: "a.md", ok: true });
    expect(res.results[2]).toMatchObject({ path: "bot.json", ok: false });
    expect(res.results[3]).toMatchObject({ path: "../escape.txt", ok: false });
    expect(fs.existsSync(path.join(root, "dir"))).toBe(false);
    expect(fs.existsSync(path.join(root, "a.md"))).toBe(false);
    expect(fs.existsSync(path.join(root, "bot.json"))).toBe(true);
  });

  it("batch duplicates files with automatic collision numbering and rejects directories or managed files", () => {
    fs.writeFileSync(path.join(root, "a 副本.md"), "existing copy");
    const res = applyFileTreeBatchAction(root, ["bot.json"], {
      action: "duplicate",
      paths: ["a.md", "b.md", "dir", "bot.json"],
    });

    expect(res.succeeded).toBe(2);
    expect(res.failed).toBe(2);
    expect(res.results[0]).toEqual({ path: "a.md", destination: "a 副本 2.md", ok: true });
    expect(res.results[1]).toEqual({ path: "b.md", destination: "b 副本.md", ok: true });
    expect(res.results[2]).toMatchObject({ path: "dir", ok: false, error: "只能复制文件" });
    expect(res.results[3]).toMatchObject({ path: "bot.json", ok: false });
    expect(fs.readFileSync(path.join(root, "a 副本 2.md"), "utf-8")).toBe("alpha");
    expect(fs.readFileSync(path.join(root, "b.md"), "utf-8")).toBe("beta");
  });

  it("bumps past a directory occupying the candidate copy name", () => {
    fs.mkdirSync(path.join(root, "b 副本.md"));
    const res = applyFileTreeBatchAction(root, ["bot.json"], {
      action: "duplicate",
      paths: ["b.md"],
    });

    expect(res.succeeded).toBe(1);
    expect(res.results[0]).toEqual({ path: "b.md", destination: "b 副本 2.md", ok: true });
    expect(fs.statSync(path.join(root, "b 副本.md")).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(root, "b 副本 2.md"), "utf-8")).toBe("beta");
  });

  it("never resurrects a vanished source as the copy target and reports it failed", () => {
    const res = applyFileTreeBatchAction(root, ["bot.json"], {
      action: "duplicate",
      paths: ["a.md", "a 副本.md"],
    });

    // "a 副本.md" did not exist when the batch started, so it must fail instead
    // of being "copied" from the just-created duplicate of a.md.
    expect(res.results[0]).toEqual({ path: "a.md", destination: "a 副本.md", ok: true });
    expect(res.results[1]).toMatchObject({ path: "a 副本.md", ok: false });
    expect(res.succeeded).toBe(1);
    expect(res.failed).toBe(1);
    expect(fs.readFileSync(path.join(root, "a 副本.md"), "utf-8")).toBe("alpha");
  });
});
