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
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); }
}, 30000);

function isInsideDir(target: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(parent), norm(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function expectPidGone(pid: number) {
  await vi.waitFor(
    () => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (err) {
        alive = (err as NodeJS.ErrnoException)?.code === "EPERM";
      }
      expect(alive).toBe(false);
    },
    { timeout: 5000, interval: 50 }
  );
}

async function cleanupHangTemp(temp: string, pidFile: string, failedInTry: boolean) {
  let pidConfirmedGone = true;
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      try {
        await expectPidGone(pid);
      } catch {
        pidConfirmedGone = false;
      }
    }
  }
  const retryable = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);
  const deadline = Date.now() + 4000;
  let lastError: unknown;
  while (true) {
    try {
      fs.rmSync(temp, { recursive: true, force: true });
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryable.has(code) || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  // Never mask an earlier assertion error, and on Windows allow transient AV/kernel handle locks
  // inside run-tests.mjs's managed temp root once the child PID is confirmed dead.
  const ownedTmp = process.env.HAOAGENT_TEST_TMP_DIR?.trim();
  const inManagedTmp = Boolean(ownedTmp && isInsideDir(temp, ownedTmp));
  if (failedInTry || (process.platform === "win32" && pidConfirmedGone && inManagedTmp)) {
    console.warn(`[checkpoint-disk.test] deferred temp cleanup for ${temp}:`, lastError);
    return;
  }
  throw lastError;
}

it("degrades to missing snapshot within hard timeout when git hangs and terminates the process", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-hang-"));
  const root = path.join(temp, "repo");
  const pidFile = path.join(temp, "git-hang.pid");
  fs.mkdirSync(root);
  let failedInTry = false;
  try {
    const started = Date.now();
    const snap = await captureDisk(root, undefined, {
      timeoutMs: 400,
      totalTimeoutMs: 600,
      gitCommand: process.execPath,
      gitPrefixArgs: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
      ],
    });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(snap.managed).toBe(false);
    expect(snap.entries).toEqual([]);
    expect(snap.reasons).toContain(SNAPSHOT_TIMEOUT_REASON);
    expect(verifySnapshot(snap)).toBe(true);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    }
  } catch (err) {
    failedInTry = true;
    throw err;
  } finally {
    await cleanupHangTemp(temp, pidFile, failedInTry);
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
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}, 15_000);
