import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runGitCommand, runWithHardTimeout } from "./git-exec.js";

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

async function cleanupProcessAndTemp(temp: string, pidFile: string, failedInTry: boolean) {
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
    console.warn(`[git-exec.test] deferred temp cleanup for ${temp}:`, lastError);
    return;
  }
  throw lastError;
}

describe("git-exec", () => {
  it("runs a real command and returns stdout", async () => {
    const res = await runGitCommand({
      cwd: os.tmpdir(),
      command: process.execPath,
      args: ["-e", "process.stdout.write('hello-git-exec')"],
      timeoutMs: 3000,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.stdout.toString("utf8")).toBe("hello-git-exec");
  });

  it("hard-times out hanging processes and terminates the process tree", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-exec-"));
    const pidFile = path.join(temp, "hang.pid");
    let failedInTry = false;
    try {
      const started = Date.now();
      const res = await runGitCommand({
        cwd: temp,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
        ],
        timeoutMs: 400,
      });
      expect(res).toEqual({ ok: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(3000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } catch (err) {
      failedInTry = true;
      throw err;
    } finally {
      await cleanupProcessAndTemp(temp, pidFile, failedInTry);
    }
  }, 15_000);

  it("does not wait forever on inherited open stdout pipes from detached grandchildren", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-pipe-"));
    const grandPidFile = path.join(temp, "grand.pid");
    let failedInTry = false;
    try {
      const started = Date.now();
      const res = await runGitCommand({
        cwd: os.tmpdir(),
        command: process.execPath,
        args: [
          "-e",
          `const { spawn } = require("node:child_process"); const fs = require("node:fs"); ` +
            `const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd: ${JSON.stringify(os.tmpdir())}, stdio: ["ignore", 1, "ignore"], detached: true, windowsHide: true }); ` +
            `fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid)); g.unref(); process.stdout.write("ok\\n");`,
        ],
        timeoutMs: 400,
      });
      expect(res).toEqual({ ok: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(3000);
    } catch (err) {
      failedInTry = true;
      throw err;
    } finally {
      await cleanupProcessAndTemp(temp, grandPidFile, failedInTry);
    }
  }, 15_000);

  it("terminates processes that exceed maxStdoutBytes", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-limit-"));
    const pidFile = path.join(temp, "limit.pid");
    let failedInTry = false;
    try {
      const started = Date.now();
      const res = await runGitCommand({
        cwd: temp,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ` +
            `process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 30000);`,
        ],
        timeoutMs: 5000,
        maxStdoutBytes: 128,
      });
      expect(res).toEqual({ ok: false, reason: "output_limit" });
      expect(Date.now() - started).toBeLessThan(3000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } catch (err) {
      failedInTry = true;
      throw err;
    } finally {
      await cleanupProcessAndTemp(temp, pidFile, failedInTry);
    }
  }, 15_000);

  it("cancels and kills process when AbortSignal fires", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-abort-"));
    const pidFile = path.join(temp, "abort.pid");
    const controller = new AbortController();
    let failedInTry = false;
    try {
      const pending = runGitCommand({
        cwd: temp,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
        ],
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      // Wait for the child to actually start and write its PID before aborting so
      // slow CI process startups never race ahead of the abort signal.
      await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 5000, interval: 25 });
      const abortAt = Date.now();
      controller.abort();
      const res = await pending;
      expect(res).toEqual({ ok: false, reason: "aborted" });
      expect(Date.now() - abortAt).toBeLessThan(2000);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } catch (err) {
      failedInTry = true;
      throw err;
    } finally {
      await cleanupProcessAndTemp(temp, pidFile, failedInTry);
    }
  }, 15_000);

  it("runWithHardTimeout bounds hanging promises and catches rejections", async () => {
    let aborted = false;
    const started = Date.now();
    const timedOut = await runWithHardTimeout(
      (signal) => new Promise<string>(() => {
        signal.addEventListener("abort", () => { aborted = true; });
      }),
      120
    );
    expect(timedOut).toEqual({ ok: false, timedOut: true });
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);

    const failed = await runWithHardTimeout(async () => {
      throw new Error("boom");
    }, 500);
    expect(failed.ok).toBe(false);
    if (!failed.ok && !failed.timedOut) {
      expect(failed.error).toBeInstanceOf(Error);
    }
  });
});
