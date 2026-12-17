import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { captureDisk, compareDisk, verifySnapshot } from "./checkpoint-disk.js";

it("captures ordinary Git deltas and excludes ignored, linked and sensitive content without refreshing the index", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-"));
  const root = path.join(temp, "项目 space");
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
  const write = (file: string, data: string) => fs.writeFileSync(path.join(root, file), data);
  try {
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    write(".gitignore", "node_modules/\n");
    write("a.txt", "original\n");
    write("old.txt", "rename");
    write("gone.txt", "remove");
    write("data.bin", "binary\0dummy");
    write(".env.local", "do-not-persist");
    write("config.txt", "password=do-not-persist");
    write("big.txt", "x".repeat(131073));
    git("add", ".");
    git("-c", "user.name=B3", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "-qm", "initial");
    const before = await captureDisk(root);
    expect(before.head).toBe(git("rev-parse", "HEAD").toString().trim());
    expect(JSON.stringify(before)).not.toContain("do-not-persist");
    expect(before.entries.find(f => f.path === "data.bin")?.reason).toContain("二进制");
    expect(before.entries.find(f => f.path === "big.txt")?.reason).toContain("128");
    expect(verifySnapshot(before)).toBe(true);
    expect(verifySnapshot({ ...before, cwd: temp })).toBe(false);
    write("data.bin", "changed binary\0dummy");
    write("a.txt", "staged");
    git("add", "a.txt");
    write("a.txt", "after stage");
    git("mv", "old.txt", "new.txt");
    fs.unlinkSync(path.join(root, "gone.txt"));
    write("unknown.txt", "not stored");
    fs.mkdirSync(path.join(root, "node_modules"));
    write("node_modules/omit", "ignored");
    fs.writeFileSync(path.join(temp, "outside"), "outside-only");
    fs.linkSync(path.join(temp, "outside"), path.join(root, "linked"));
    const index = () => fs.readFileSync(path.join(root, ".git", "index"));
    const initial = index();
    const after = await captureDisk(root);
    expect(after.staged).toContain("a.txt");
    expect(after.entries.find(f => f.path === "linked")?.reason).toContain("链接");
    expect(after.entries.find(f => f.path === "unknown.txt")?.text).toBeUndefined();
    expect(JSON.stringify(after)).not.toMatch(/outside-only|node_modules\/omit|not stored/);
    expect(compareDisk(before, after)).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "data.bin", kind: "unknown" }),
      expect.objectContaining({ path: "a.txt", kind: "modified", indexChanged: true }),
      expect.objectContaining({ path: "old.txt", kind: "deleted" }),
      expect.objectContaining({ path: "new.txt", kind: "added" }),
      expect.objectContaining({ path: "gone.txt", kind: "deleted" }),
    ]));
    expect((await captureDisk(root)).version).toBe(after.version);
    expect(index()).toEqual(initial);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}, 30000);
