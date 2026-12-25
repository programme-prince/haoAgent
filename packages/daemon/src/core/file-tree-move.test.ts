import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyFileTreeAction, applyFileTreeBatchAction } from "./file-tree-actions.js";

const tmpDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-ft-move-"));
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, "src", "nested"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dest"), { recursive: true });
  fs.writeFileSync(path.join(dir, "root.txt"), "root");
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;");
  fs.writeFileSync(path.join(dir, "src", "nested", "b.ts"), "export const b = 2;");
  fs.writeFileSync(path.join(dir, "bot.json"), "{}");
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("file-tree-actions move", () => {
  it("moves a single file into a subdirectory and back to root", () => {
    const dir = makeTempWorkspace();
    const res1 = applyFileTreeAction(dir, ["bot.json"], {
      action: "move",
      path: "root.txt",
      destinationDir: "dest",
    });
    expect(res1.path).toBe("dest/root.txt");
    expect(fs.existsSync(path.join(dir, "dest", "root.txt"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "root.txt"))).toBe(false);

    const res2 = applyFileTreeAction(dir, ["bot.json"], {
      action: "move",
      path: "dest/root.txt",
      destinationDir: "",
    });
    expect(res2.path).toBe("root.txt");
    expect(fs.existsSync(path.join(dir, "root.txt"))).toBe(true);
  });

  it("rejects moving a folder into itself or a descendant and blocks managed files", () => {
    const dir = makeTempWorkspace();
    expect(() =>
      applyFileTreeAction(dir, ["bot.json"], {
        action: "move",
        path: "src",
        destinationDir: "src/nested",
      })
    ).toThrow(/自身|子目录/);

    expect(() =>
      applyFileTreeAction(dir, ["bot.json"], {
        action: "move",
        path: "bot.json",
        destinationDir: "dest",
      })
    ).toThrow(/管理/);
  });

  it("handles conflicts with error vs rename strategy and batch dedupes nested paths", () => {
    const dir = makeTempWorkspace();
    fs.writeFileSync(path.join(dir, "dest", "a.ts"), "existing");

    expect(() =>
      applyFileTreeAction(dir, [], {
        action: "move",
        path: "src/a.ts",
        destinationDir: "dest",
      })
    ).toThrow(/已存在/);

    const renamed = applyFileTreeAction(dir, [], {
      action: "move",
      path: "src/a.ts",
      destinationDir: "dest",
      conflictStrategy: "rename",
    });
    expect(renamed.path).toBe("dest/a 副本.ts");
    expect(fs.existsSync(path.join(dir, "dest", "a 副本.ts"))).toBe(true);

    const batch = applyFileTreeBatchAction(dir, [], {
      action: "move",
      paths: ["src", "src/nested/b.ts"],
      destinationDir: "dest",
    });
    expect(batch.succeeded).toBe(1);
    expect(batch.failed).toBe(0);
    expect(fs.existsSync(path.join(dir, "dest", "src", "nested", "b.ts"))).toBe(true);
  });
});
