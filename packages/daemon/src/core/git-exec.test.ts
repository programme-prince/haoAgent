import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runGitCommand, runWithHardTimeout } from "./git-exec.js";

async function expectPidGone(pid: number) {
  await vi.waitFor(
    () => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    },
    { timeout: 3000, interval: 50 }
  );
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
    try {
      const started = Date.now();
      const res = await runGitCommand({
        cwd: temp,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
        ],
        timeoutMs: 250,
      });
      expect(res).toEqual({ ok: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(1500);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("does not wait forever on inherited open stdout pipes from detached grandchildren", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-pipe-"));
    const grandPidFile = path.join(temp, "grand.pid");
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
        timeoutMs: 250,
      });
      expect(res).toEqual({ ok: false, reason: "timeout" });
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      if (fs.existsSync(grandPidFile)) {
        const gpid = Number(fs.readFileSync(grandPidFile, "utf8").trim());
        try { process.kill(gpid, "SIGKILL"); } catch { /* already gone */ }
        await expectPidGone(gpid).catch(() => {});
      }
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("terminates processes that exceed maxStdoutBytes", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-limit-"));
    const pidFile = path.join(temp, "limit.pid");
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
      expect(Date.now() - started).toBeLessThan(1500);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 15_000);

  it("cancels and kills process when AbortSignal fires", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-abort-"));
    const pidFile = path.join(temp, "abort.pid");
    const controller = new AbortController();
    try {
      const started = Date.now();
      const timer = setTimeout(() => controller.abort(), 150);
      const res = await runGitCommand({
        cwd: temp,
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`,
        ],
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      clearTimeout(timer);
      expect(res).toEqual({ ok: false, reason: "aborted" });
      expect(Date.now() - started).toBeLessThan(1500);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      await expectPidGone(pid);
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
