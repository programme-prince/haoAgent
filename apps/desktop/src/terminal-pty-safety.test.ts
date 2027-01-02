import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isOrphanPtySession, summarizeKillResults } from "@haoagent/shared";
import {
  evaluatePtyKill,
  isPidAllowedByKillGate,
  sanitizePtyError,
  terminatePtyProcessTree,
  validateKillRequest,
} from "./terminal-pty-safety.js";
import { buildPipePath, TerminalDaemonClient } from "./terminal-daemon-client.js";

describe("terminal-pty-safety", () => {
  it("evaluates all refusal reasons: attached, claimed, already_exited, replaced, running_work, unsupported", () => {
    const base = {
      id: randomUUID(),
      status: "running" as const,
      pid: 4242,
      attachedClientCount: 0,
      agentOwnership: "absent" as const,
      startedAt: 1_700_000_000_000,
    };

    expect(evaluatePtyKill(undefined, { requireIdle: true })).toEqual({
      allow: false,
      outcome: "already_exited",
    });
    expect(evaluatePtyKill({ ...base, status: "exited" }, { requireIdle: true })).toEqual({
      allow: false,
      outcome: "already_exited",
    });
    expect(evaluatePtyKill({ ...base, attachedClientCount: 1 }, { requireIdle: true })).toEqual({
      allow: false,
      outcome: "refused",
      reason: "attached",
    });
    expect(evaluatePtyKill({ ...base, agentOwnership: "present" }, { requireIdle: true })).toEqual({
      allow: false,
      outcome: "refused",
      reason: "claimed",
    });
    expect(
      evaluatePtyKill(base, { requireIdle: true, expectedStartedAt: base.startedAt + 1 })
    ).toEqual({
      allow: false,
      outcome: "refused",
      reason: "replaced",
    });
    // Incarnation guard must fail closed when candidate.startedAt is missing.
    expect(
      evaluatePtyKill({ ...base, startedAt: undefined }, { requireIdle: true, expectedStartedAt: base.startedAt })
    ).toEqual({
      allow: false,
      outcome: "refused",
      reason: "replaced",
    });
    expect(
      evaluatePtyKill({ ...base, hasActiveWork: true }, { requireIdle: true })
    ).toEqual({
      allow: false,
      outcome: "refused",
      reason: "running_work",
    });
    expect(
      evaluatePtyKill({ ...base, agentOwnership: "unknown" }, { requireIdle: true })
    ).toEqual({
      allow: false,
      outcome: "unverifiable",
      reason: "unsupported",
    });

    // Clean orphan session passes safely.
    expect(evaluatePtyKill(base, { requireIdle: true })).toEqual({ allow: true });
    // Explicit force bypasses attached/claimed/running_work after user double-confirmation.
    expect(
      evaluatePtyKill(
        { ...base, attachedClientCount: 2, agentOwnership: "present", hasActiveWork: true },
        { requireIdle: false, force: true }
      )
    ).toEqual({ allow: true });
  });

  it("enforces strict kill gate against unregistered, invalid, self, and parent PIDs", async () => {
    const registered = new Set([5100, 5200]);
    expect(isPidAllowedByKillGate(5100, registered, 999, 888)).toBe(true);
    expect(isPidAllowedByKillGate(9999, registered, 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(0, registered, 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(1, new Set([1]), 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(-5100, registered, 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(5100.5, registered, 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(999, new Set([999]), 999, 888)).toBe(false);
    expect(isPidAllowedByKillGate(888, new Set([888]), 999, 888)).toBe(false);

    const execSpy = vi.fn(async () => ({ exitCode: 0 }));
    const killSpy = vi.fn();
    const ptyKillSpy = vi.fn();

    const deniedWin = await terminatePtyProcessTree(9999, registered, {
      platform: "win32",
      selfPid: 999,
      parentPid: 888,
      execFileFn: execSpy,
      ptyKill: ptyKillSpy,
    });
    expect(deniedWin.ok).toBe(false);
    expect(deniedWin.outcome).toBe("unverifiable");
    expect(deniedWin.reason).toBe("unsupported");
    expect(execSpy).not.toHaveBeenCalled();
    expect(ptyKillSpy).not.toHaveBeenCalled();

    const deniedPosix = await terminatePtyProcessTree(9999, registered, {
      platform: "linux",
      selfPid: 999,
      parentPid: 888,
      killFn: killSpy,
      ptyKill: ptyKillSpy,
    });
    expect(deniedPosix.ok).toBe(false);
    expect(deniedPosix.outcome).toBe("unverifiable");
    expect(deniedPosix.reason).toBe("unsupported");
    expect(killSpy).not.toHaveBeenCalled();
    expect(ptyKillSpy).not.toHaveBeenCalled();

    const deniedPidOne = await terminatePtyProcessTree(1, new Set([1]), {
      platform: "linux",
      selfPid: 999,
      parentPid: 888,
      killFn: killSpy,
      ptyKill: ptyKillSpy,
    });
    expect(deniedPidOne.ok).toBe(false);
    expect(deniedPidOne.outcome).toBe("unverifiable");
    expect(deniedPidOne.reason).toBe("unsupported");
    expect(killSpy).not.toHaveBeenCalled();
    expect(ptyKillSpy).not.toHaveBeenCalled();
  });

  it("terminates registered PID via taskkill on Windows and treats exit 128 as already_exited", async () => {
    const registered = new Set([6123]);
    const calls: Array<{ file: string; args: string[] }> = [];
    const okRes = await terminatePtyProcessTree(6123, registered, {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      selfPid: 100,
      parentPid: 10,
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        return { exitCode: 0 };
      },
    });
    expect(okRes).toEqual({ ok: true, outcome: "killed" });
    expect(calls[0]).toEqual({
      file: "C:\\Windows\\System32\\taskkill.exe",
      args: ["/pid", "6123", "/T", "/F"],
    });

    const exitedRes = await terminatePtyProcessTree(6123, registered, {
      platform: "win32",
      env: {},
      selfPid: 100,
      parentPid: 10,
      execFileFn: async () => ({ exitCode: 128, stderr: "ERROR: The process was not found." }),
    });
    expect(exitedRes).toEqual({ ok: true, outcome: "already_exited" });
  });

  it("terminates registered process group on POSIX with SIGTERM grace then SIGKILL and handles ESRCH/EPERM", async () => {
    const registered = new Set([7200]);
    const signals: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = [];
    let checks = 0;
    const res = await terminatePtyProcessTree(7200, registered, {
      platform: "darwin",
      selfPid: 100,
      parentPid: 10,
      graceMs: 300,
      pollIntervalMs: 100,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        signals.push({ pid, sig });
        if (sig === 0) {
          checks += 1;
          if (checks >= 2) {
            const err = new Error("No such process") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          }
        }
      },
    });
    expect(res).toEqual({ ok: true, outcome: "killed" });
    expect(signals[0]).toEqual({ pid: -7200, sig: "SIGTERM" });
    expect(signals.some((s) => s.sig === "SIGKILL")).toBe(false);

    // Still alive after grace period → escalates to SIGKILL
    const escalSignals: Array<{ pid: number; sig: NodeJS.Signals | 0 }> = [];
    const escalRes = await terminatePtyProcessTree(7200, registered, {
      platform: "linux",
      selfPid: 100,
      parentPid: 10,
      graceMs: 200,
      pollIntervalMs: 100,
      sleepFn: async () => {},
      killFn: (pid, sig) => {
        escalSignals.push({ pid, sig });
      },
    });
    expect(escalRes).toEqual({ ok: true, outcome: "killed" });
    expect(escalSignals[0]).toEqual({ pid: -7200, sig: "SIGTERM" });
    expect(escalSignals[escalSignals.length - 1]).toEqual({ pid: -7200, sig: "SIGKILL" });

    // EPERM reports unverifiable without crashing
    const epermRes = await terminatePtyProcessTree(7200, registered, {
      platform: "linux",
      selfPid: 100,
      parentPid: 10,
      killFn: () => {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      },
    });
    expect(epermRes.ok).toBe(false);
    expect(epermRes.outcome).toBe("unverifiable");
  });

  it("validates kill requests, redacts errors, and computes orphan status + batch summaries", () => {
    const validId = randomUUID();
    expect(validateKillRequest(null)).toBeNull();
    expect(validateKillRequest({ ids: "bad" })).toBeNull();
    expect(validateKillRequest({ ids: [validId, validId, "not-a-uuid"], requireIdle: true })).toEqual({
      ids: [validId],
      requireIdle: true,
      force: false,
    });
    // Malformed expectedStartedAt entries must reject the entire request instead of failing open.
    expect(validateKillRequest({ ids: [validId], expectedStartedAt: { [validId]: -1 } })).toBeNull();
    expect(validateKillRequest({ ids: [validId], expectedStartedAt: { [validId]: Number.NaN } })).toBeNull();
    expect(validateKillRequest({ ids: [validId], expectedStartedAt: { [validId]: "123" } })).toBeNull();
    expect(validateKillRequest({ ids: [validId], expectedStartedAt: { [validId]: 12345 } })).toEqual({
      ids: [validId],
      requireIdle: false,
      force: false,
      expectedStartedAt: { [validId]: 12345 },
    });
    expect(sanitizePtyError("Bearer secret_token_123456\nline2")).toBe("Bearer [REDACTED] line2");
    expect(sanitizePtyError("sk-proj-1234567890abcdef")).toBe("[REDACTED]");

    expect(
      isOrphanPtySession({
        status: "running",
        boundTabCount: 0,
        attachedClientCount: 0,
        agentOwnership: "absent",
      })
    ).toBe(true);
    expect(
      isOrphanPtySession(
        { status: "running", boundTabCount: 0, attachedClientCount: 0, agentOwnership: "absent" },
        { tabOpen: true, attached: true }
      )
    ).toBe(false);
    expect(
      isOrphanPtySession({
        status: "running",
        boundTabCount: 0,
        attachedClientCount: 0,
        agentOwnership: "present",
      })
    ).toBe(false);
    expect(
      isOrphanPtySession({
        status: "exited",
        boundTabCount: 0,
        attachedClientCount: 0,
        agentOwnership: "absent",
      })
    ).toBe(false);

    expect(
      summarizeKillResults([
        { id: "1", outcome: "killed" },
        { id: "2", outcome: "already_exited" },
        { id: "3", outcome: "refused", reason: "attached" },
        { id: "4", outcome: "unverifiable" },
      ])
    ).toMatchObject({
      ok: false,
      killedCount: 1,
      alreadyExitedCount: 1,
      refusedCount: 1,
      unverifiableCount: 1,
    });
  });

  it("restarts daemon via restartDaemon without firing a spurious disconnect notice", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "haoagent-pty-restart-"));
    const pipePath = buildPipePath(stateDir);
    const metaPath = path.join(stateDir, "terminal-daemon.json");
    const fakeDaemonPath = path.join(stateDir, "fake-daemon.mjs");
    const token = "test-token-123";
    const onDisconnect = vi.fn();

    writeFileSync(
      fakeDaemonPath,
      [
        'import net from "node:net";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const stateDir = process.env.HAOAGENT_PTY_STATE_DIR;',
        'const pipePath = process.env.HAOAGENT_PTY_PIPE;',
        'const token = process.env.HAOAGENT_PTY_TOKEN;',
        'const metaFile = path.join(stateDir, "terminal-daemon.json");',
        'const server = net.createServer((socket) => {',
        '  let buf = "";',
        '  socket.on("data", (chunk) => {',
        '    buf += chunk.toString("utf8");',
        '    let nl = buf.indexOf("\\n");',
        '    while (nl !== -1) {',
        '      const line = buf.slice(0, nl).trim();',
        '      buf = buf.slice(nl + 1);',
        '      nl = buf.indexOf("\\n");',
        '      if (!line) continue;',
        '      const req = JSON.parse(line);',
        '      if (req.type === "auth") {',
        '        socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true, data: { pid: process.pid } }) + "\\n");',
        '      } else if (req.type === "shutdown_all") {',
        '        socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true }) + "\\n");',
        '        setTimeout(() => { try { fs.unlinkSync(metaFile); } catch {} server.close(); process.exit(0); }, 120);',
        '      }',
        '    }',
        '  });',
        '});',
        'server.listen(pipePath, () => {',
        '  fs.writeFileSync(metaFile, JSON.stringify({ pid: process.pid, pipePath, token, startedAt: Date.now() }), "utf8");',
        '});',
      ].join("\n"),
      "utf8"
    );

    const server = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line) continue;
          const req = JSON.parse(line) as { reqId: string; type: string };
          if (req.type === "auth") {
            socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true, data: { pid: 11111 } }) + "\n");
          } else if (req.type === "shutdown_all") {
            socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true }) + "\n");
            // Simulate daemon's ~150ms graceful shutdown before removing meta file and closing pipe.
            setTimeout(() => {
              rmSync(metaPath, { force: true });
              server.close();
            }, 150);
          }
        }
      });
    });

    const client = new TerminalDaemonClient({
      stateDir,
      daemonPath: fakeDaemonPath,
      onEvent: () => {},
      onDisconnect,
    });

    try {
      await new Promise<void>((resolve) => server.listen(pipePath, () => resolve()));
      writeFileSync(
        metaPath,
        JSON.stringify({ pid: 11111, pipePath, token, startedAt: Date.now() }),
        "utf8"
      );

      await client.ensureConnected();
      expect(client.pid).toBe(11111);

      const restarted = await client.restartDaemon();
      expect(restarted.ok).toBe(true);
      expect(typeof restarted.pid).toBe("number");
      expect(restarted.pid).not.toBe(11111);
      expect(client.pid).toBe(restarted.pid);
      // Old daemon socket closing during restart must never trigger onDisconnect.
      await new Promise((r) => setTimeout(r, 120));
      expect(onDisconnect).not.toHaveBeenCalled();

      await client.shutdownAll();
      await new Promise((r) => setTimeout(r, 220));
      expect(onDisconnect).not.toHaveBeenCalled();
    } finally {
      await client.shutdownAll().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32" && existsSync(pipePath)) {
        rmSync(pipePath, { force: true });
      }
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("ignores unintentional close of a stale socket after replacement and rejects pending waiters on shutdownAll", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "haoagent-pty-stale-"));
    const pipePath = buildPipePath(stateDir);
    const metaPath = path.join(stateDir, "terminal-daemon.json");
    const token = "stale-token-456";
    const onDisconnect = vi.fn();
    const serverSockets = new Set<net.Socket>();
    let shutdownCount = 0;

    const server = net.createServer((socket) => {
      serverSockets.add(socket);
      socket.once("close", () => serverSockets.delete(socket));
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf("\n");
          if (!line) continue;
          const req = JSON.parse(line) as { reqId: string; type: string };
          if (req.type === "auth") {
            socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true, data: { pid: 22222 } }) + "\n");
          } else if (req.type === "list") {
            // Intentionally hang to verify shutdownAll rejects in-flight waiters.
          } else if (req.type === "shutdown_all") {
            shutdownCount += 1;
            socket.write(JSON.stringify({ type: "response", reqId: req.reqId, ok: true }) + "\n");
            rmSync(metaPath, { force: true });
          }
        }
      });
    });

    const client = new TerminalDaemonClient({
      stateDir,
      onEvent: () => {},
      onDisconnect,
    });

    try {
      await new Promise<void>((resolve) => server.listen(pipePath, () => resolve()));
      writeFileSync(
        metaPath,
        JSON.stringify({ pid: 22222, pipePath, token, startedAt: Date.now() }),
        "utf8"
      );

      await client.ensureConnected();
      const firstSocket = (client as unknown as { socket: net.Socket }).socket;

      // Replace socket without marking firstSocket as intentional, then close firstSocket.
      const replacementSocket = net.createConnection(pipePath);
      await new Promise<void>((resolve) => replacementSocket.once("connect", () => resolve()));
      (client as unknown as { socket: net.Socket }).socket = replacementSocket;
      firstSocket.destroy();
      await new Promise((r) => setTimeout(r, 80));
      expect(onDisconnect).not.toHaveBeenCalled();

      // Re-attach cleanly via real connect, hang a list request, then shutdownAll must reject it.
      replacementSocket.destroy();
      await new Promise((r) => setTimeout(r, 50));
      onDisconnect.mockClear();
      await client.ensureConnected();
      const hungList = client.listSessions();
      await new Promise((r) => setTimeout(r, 20));
      await client.shutdownAll();
      await expect(hungList).rejects.toThrow();
      expect(client.pid).toBe(0);
      expect(shutdownCount).toBe(1);
      expect(onDisconnect).not.toHaveBeenCalled();
    } finally {
      await client.shutdownAll().catch(() => {});
      for (const s of serverSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32" && existsSync(pipePath)) {
        rmSync(pipePath, { force: true });
      }
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 15_000);
});
