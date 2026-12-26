import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { captureDisk, compareDisk, SNAPSHOT_TIMEOUT_REASON, verifySnapshot } from "./checkpoint-disk.js";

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

it("degrades to missing snapshot within hard timeout when git hangs and terminates the process", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-hang-"));
  const root = path.join(temp, "repo");
  const pidFile = path.join(temp, "git-hang.pid");
  fs.mkdirSync(root);
  try {
    const started = Date.now();
    const snap = await captureDisk(root, undefined, {
      timeoutMs: 250,
      totalTimeoutMs: 400,
      gitCommand: process.execPath,
      gitPrefixArgs: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
      ],
    });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(snap.managed).toBe(false);
    expect(snap.entries).toEqual([]);
    expect(snap.reasons).toContain(SNAPSHOT_TIMEOUT_REASON);
    expect(verifySnapshot(snap)).toBe(true);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await vi.waitFor(
        () => {
          let alive = true;
          try { process.kill(pid, 0); } catch { alive = false; }
          expect(alive).toBe(false);
        },
        { timeout: 3000, interval: 50 }
      );
    }
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 15_000);

it("preserves non-timeout missing reason when git fails without timing out", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-nontimeout-"));
  const root = path.join(temp, "empty-repo");
  fs.mkdirSync(root);
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, windowsHide: true });
    const snap = await captureDisk(root);
    expect(snap.managed).toBe(false);
    expect(snap.reasons).not.toContain(SNAPSHOT_TIMEOUT_REASON);
    expect(snap.reasons).toContain("无法完整读取 Git 仓库、HEAD 或索引（目录失效、超限或无提交）");
    expect(verifySnapshot(snap)).toBe(true);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 15_000);
