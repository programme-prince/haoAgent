import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import type { BrowserWindow } from "electron";
import { parseClipboardImage, registerTerminalBridge, relaunchAsAdminWithLockRelease, saveClipboardImage, validTerminalAction, validTerminalStart } from "./terminal-bridge.js";
import { TerminalDaemonClient } from "./terminal-daemon-client.js";
import type { TerminalStart } from "@haoagent/shared";

const options: TerminalStart = { id: randomUUID(), cwd: process.cwd(), shell: process.platform === "win32" ? "cmd" : "shell", cols: 80, rows: 24 };

describe("desktop terminal", () => {
  it("accepts only bounded sizes, a local absolute cwd and a supported shell", () => {
    expect(validTerminalStart(options)).toBe(true);
    for (const invalid of [{ cols: 0 }, { rows: 1.5 }, { rows: 501 }, { id: "a" }, { cwd: ".." }, { shell: "custom" }]) {
      expect(validTerminalStart({ ...options, ...invalid } as TerminalStart)).toBe(false);
    }
    expect(validTerminalAction({ type: "input", data: "\u0003" })).toBe(true);
    expect(validTerminalAction({ type: "input", data: "x".repeat(65537) })).toBe(false);
    expect(validTerminalAction({ type: "resize", cols: Infinity, rows: 21 })).toBe(false);
  });

  it("accepts only well-formed base64 image payloads for a pasted clipboard image", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    expect(parseClipboardImage(`data:image/png;base64,${png}`)).toEqual({ ext: "png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
    expect(parseClipboardImage(`data:image/jpeg;base64,${png}`)?.ext).toBe("jpg");
    for (const invalid of [
      undefined, null, 42, "",
      `data:image/svg+xml;base64,${png}`,
      `data:text/html;base64,${png}`,
      `data:image/png;base64,${png}*`,
      `data:image/png;base64,not base64!`,
      `data:image/png,${png}`,
      // A payload whose MIME type and real content disagree must still not smuggle in a path.
      `data:image/png;base64,${png};.txt`,
      `data:image/png;base64,${"A".repeat(40 * 1024 * 1024 + 4)}`,
    ]) {
      expect(parseClipboardImage(invalid)).toBeNull();
    }
  });

  it("writes a pasted clipboard image to a private temp file the CLI can read", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const file = await saveClipboardImage(`data:image/png;base64,${bytes.toString("base64")}`);
    try {
      expect(file).toMatch(/pasted-[0-9a-f-]{36}\.png$/);
      expect(readFileSync(file)).toEqual(bytes);
    } finally {
      rmSync(file, { force: true });
    }
    await expect(saveClipboardImage("data:image/png;base64,****")).rejects.toThrow("剪贴板图片格式无效或过大");
  });

  it("validates optional agentLaunch payloads strictly", () => {
    expect(validTerminalStart({ ...options, agentLaunch: { agent: "codex", mode: "new" } })).toBe(true);
    expect(validTerminalStart({
      ...options,
      agentLaunch: { agent: "claude", mode: "resume", resumeSessionId: "sess_abc-1234" },
    })).toBe(true);
    for (const badLaunch of [
      { agent: "bash", mode: "new" },
      { agent: "codex", mode: "resume" },
      { agent: "codex", mode: "resume", resumeSessionId: "--evil-flag" },
      { agent: "claude", mode: "resume", resumeSessionId: "id with space" },
      { agent: "codex", mode: "new", resumeSessionId: "unexpected_id" },
      { agent: "codex", mode: "new", binaryOverride: "codex\nwhoami" },
    ]) {
      expect(validTerminalStart({ ...options, agentLaunch: badLaunch as unknown as TerminalStart["agentLaunch"] })).toBe(false);
    }
  });

  it("cancels pending starts both during CLI resolution and before daemon confirmation", async () => {
    const entry = "file:///app/index.html";
    const frame = { url: entry };
    const handlers = new Map<string, (event: object, params: TerminalStart) => Promise<void>>();
    const ipc = Object.assign(new EventEmitter(), { handle: handlers.set.bind(handlers) });
    const contents = Object.assign(new EventEmitter(), { mainFrame: frame, ipc });
    const win = Object.assign(new EventEmitter(), { webContents: contents });
    const manager = registerTerminalBridge(win as unknown as BrowserWindow, entry, undefined, {
      persistence: { stateDir: process.cwd() },
    });
    const event = { sender: contents, senderFrame: frame };
    const start = handlers.get("haoagent:terminal-start")!;
    const stop = () => ipc.emit("haoagent:terminal-action", event, options.id, { type: "stop" });
    let confirm!: () => void;
    const launch = vi.spyOn(TerminalDaemonClient.prototype, "start").mockImplementation(
      () => new Promise<void>(resolve => { confirm = resolve; })
    );
    const send = vi.spyOn(TerminalDaemonClient.prototype, "sendAction").mockImplementation(() => {});
    try {
      const resolving = start(event, {
        ...options, agentLaunch: { agent: "pi", mode: "new", binaryOverride: process.execPath },
      });
      stop();
      await resolving;
      expect(launch).not.toHaveBeenCalled();
      const pending = start(event, options);
      expect(launch).toHaveBeenCalledOnce();
      stop();
      send.mockClear();
      confirm();
      await pending;
      expect(send).toHaveBeenCalledWith(options.id, { type: "stop" });
      expect(manager.count).toBe(0);
    } finally {
      send.mockRestore();
      launch.mockRestore();
    }
  });

  it("rejects other windows, subframes, navigations, missing directories, missing CLIs and starts after shutdown", async () => {
    const entry = "file:///app/index.html";
    const frame = { url: entry };
    const handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>();
    const ipc = Object.assign(new EventEmitter(), {
      handle: (channel: string, fn: (event: object, ...args: unknown[]) => unknown) => { handlers.set(channel, fn); },
    });
    const contents = Object.assign(new EventEmitter(), { mainFrame: frame, ipc });
    const win = Object.assign(new EventEmitter(), { webContents: contents });
    const manager = registerTerminalBridge(win as unknown as BrowserWindow, entry);
    const start = async (sender: object, senderFrame: object, params = options) =>
      await handlers.get("haoagent:terminal-start")!({ sender, senderFrame }, params);
    const agents = async (sender: object, senderFrame: object, overrides?: Record<string, string>) =>
      await handlers.get("haoagent:terminal-agents")!({ sender, senderFrame }, overrides);

    await expect(start({}, frame)).rejects.toThrow("无法在此页面");
    await expect(start(contents, { url: entry })).rejects.toThrow("无法在此页面");
    expect(await agents({}, frame)).toEqual([]);
    frame.url = "https://example.com";
    await expect(start(contents, frame)).rejects.toThrow("无法在此页面");
    frame.url = entry;
    await expect(start(contents, frame, { ...options, cwd: `${options.cwd}/${randomUUID()}` })).rejects.toThrow("工作目录不存在");
    await expect(start(contents, frame, {
      ...options,
      agentLaunch: { agent: "codex", mode: "new", binaryOverride: `${options.cwd}/${randomUUID()}/codex.exe` },
    })).rejects.toThrow("自定义的 Codex CLI 路径无效或不存在");
    await manager.shutdown();
    await expect(start(contents, frame)).rejects.toThrow("无法在此页面");
    expect(manager.count).toBe(0);
  });

  it("releases single-instance lock before launching elevated process and schedules quit on success", async () => {
    const order: string[] = [];
    let scheduledFn: (() => void) | undefined;
    let scheduledDelay = -1;
    const res = await relaunchAsAdminWithLockRelease({
      releaseSingleInstanceLock: () => { order.push("release"); },
      reacquireSingleInstanceLock: () => { order.push("reacquire"); return true; },
      launchElevated: async () => {
        order.push("launch");
        return { ok: true };
      },
      quit: () => { order.push("quit"); },
      schedule: (fn, ms) => {
        order.push("schedule");
        scheduledFn = fn;
        scheduledDelay = ms;
      },
    });
    expect(res).toEqual({ ok: true });
    expect(order).toEqual(["release", "launch", "schedule"]);
    expect(scheduledDelay).toBe(400);
    scheduledFn?.();
    expect(order).toEqual(["release", "launch", "schedule", "quit"]);
  });

  it("reacquires single-instance lock and skips quit when elevated launch fails or throws", async () => {
    const order: string[] = [];
    const cancelled = await relaunchAsAdminWithLockRelease({
      releaseSingleInstanceLock: () => { order.push("release"); },
      reacquireSingleInstanceLock: () => { order.push("reacquire"); return true; },
      launchElevated: async () => {
        order.push("launch");
        return { ok: false, error: "UAC cancelled" };
      },
      quit: () => { order.push("quit"); },
      schedule: () => { order.push("schedule"); },
    });
    expect(cancelled).toEqual({ ok: false, error: "UAC cancelled" });
    expect(order).toEqual(["release", "launch", "reacquire"]);

    const threwOrder: string[] = [];
    const threw = await relaunchAsAdminWithLockRelease({
      releaseSingleInstanceLock: () => { threwOrder.push("release"); },
      reacquireSingleInstanceLock: () => { threwOrder.push("reacquire"); return true; },
      launchElevated: async () => {
        threwOrder.push("launch");
        throw new Error("spawn EACCES");
      },
      quit: () => { threwOrder.push("quit"); },
      schedule: () => { threwOrder.push("schedule"); },
    });
    expect(threw).toEqual({ ok: false, error: "spawn EACCES" });
    expect(threwOrder).toEqual(["release", "launch", "reacquire"]);
  });

  it("reports bindings, enriches orphan status, and routes killSessions with refusal protection", async () => {
    const entry = "file:///app/index.html";
    const frame = { url: entry };
    const handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>();
    const ipc = Object.assign(new EventEmitter(), {
      handle: (channel: string, fn: (event: object, ...args: unknown[]) => unknown) => {
        handlers.set(channel, fn);
      },
    });
    const contents = Object.assign(new EventEmitter(), { mainFrame: frame, ipc });
    const win = Object.assign(new EventEmitter(), { webContents: contents });
    const openId = randomUUID();
    const orphanId = randomUUID();
    const claimedId = randomUUID();
    registerTerminalBridge(win as unknown as BrowserWindow, entry, undefined, {
      persistence: { stateDir: process.cwd() },
    });
    const event = { sender: contents, senderFrame: frame };

    ipc.emit("haoagent:terminal-report-open-tabs", event, [openId, "invalid-id"]);
    const listSpy = vi.spyOn(TerminalDaemonClient.prototype, "listSessions").mockResolvedValue([
      {
        id: openId,
        cwd: process.cwd(),
        shell: "shell",
        cols: 80,
        rows: 24,
        pid: 1001,
        status: "running",
        bufferTruncated: false,
        updatedAt: Date.now(),
        attachedClientCount: 1,
      },
      {
        id: orphanId,
        cwd: process.cwd(),
        shell: "shell",
        cols: 80,
        rows: 24,
        pid: 1002,
        status: "running",
        bufferTruncated: false,
        updatedAt: Date.now(),
        attachedClientCount: 0,
      },
      {
        id: claimedId,
        cwd: process.cwd(),
        shell: "shell",
        cols: 80,
        rows: 24,
        pid: 1003,
        status: "running",
        bufferTruncated: false,
        updatedAt: Date.now(),
        attachedClientCount: 0,
        agentLaunch: { agent: "codex", mode: "new" },
      },
    ]);
    const killSpy = vi.spyOn(TerminalDaemonClient.prototype, "killSessions").mockResolvedValue({
      ok: false,
      results: [
        { id: openId, outcome: "refused", reason: "attached" },
        { id: orphanId, outcome: "killed", pid: 1002 },
        { id: claimedId, outcome: "refused", reason: "claimed" },
      ],
      killedCount: 1,
      alreadyExitedCount: 0,
      refusedCount: 2,
      unverifiableCount: 0,
    });

    try {
      const listRes = (await handlers.get("haoagent:terminal-list")!(event)) as {
        persistent: boolean;
        sessions: Array<{ id: string; isOrphan?: boolean; boundTabCount?: number; agentOwnership?: string }>;
      };
      expect(listRes.persistent).toBe(true);
      expect(listRes.sessions.find((s) => s.id === openId)).toMatchObject({
        boundTabCount: 1,
        isOrphan: false,
        agentOwnership: "absent",
      });
      expect(listRes.sessions.find((s) => s.id === orphanId)).toMatchObject({
        boundTabCount: 0,
        isOrphan: true,
        agentOwnership: "absent",
      });
      expect(listRes.sessions.find((s) => s.id === claimedId)).toMatchObject({
        boundTabCount: 0,
        isOrphan: false,
        agentOwnership: "present",
      });

      const bindings = (await handlers.get("haoagent:terminal-bindings")!(event)) as Record<
        string,
        { tabOpen: boolean; attached: boolean }
      >;
      expect(bindings[openId]).toEqual({ tabOpen: true, attached: true });
      expect(bindings[orphanId]).toEqual({ tabOpen: false, attached: false });

      // Untrusted sender must be denied with ok: false.
      expect(await handlers.get("haoagent:terminal-bindings")!({ sender: {}, senderFrame: frame })).toEqual({});
      expect(await handlers.get("haoagent:terminal-kill")!({ sender: {}, senderFrame: frame }, { ids: [orphanId] })).toMatchObject({
        ok: false,
        results: [],
      });

      const killRes = (await handlers.get("haoagent:terminal-kill")!(event, {
        ids: [openId, orphanId, claimedId],
        requireIdle: true,
      })) as { killedCount: number; refusedCount: number };
      expect(killSpy).toHaveBeenCalledOnce();
      const sentArg = killSpy.mock.calls[0][0];
      expect(sentArg.attachedIds).toEqual([openId]);
      expect(sentArg.claimedIds).toEqual([claimedId]);
      expect(killRes.killedCount).toBe(1);
      expect(killRes.refusedCount).toBe(2);

      // Errors thrown by daemonClient.killSessions must be sanitized before crossing IPC.
      killSpy.mockRejectedValueOnce(new Error("Bearer super_secret_token_value_123\nboom"));
      const failedKill = (await handlers.get("haoagent:terminal-kill")!(event, {
        ids: [orphanId],
        requireIdle: true,
      })) as { ok: boolean; results: Array<{ outcome: string; error?: string }> };
      expect(failedKill.ok).toBe(false);
      expect(failedKill.results[0].outcome).toBe("unverifiable");
      expect(failedKill.results[0].error).toBe("Bearer [REDACTED] boom");
    } finally {
      listSpy.mockRestore();
      killSpy.mockRestore();
    }
  });
});
