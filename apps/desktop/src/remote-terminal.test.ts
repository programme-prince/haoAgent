import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import type { SshDesktopAccess, TerminalAction, TerminalEvent, TerminalStart } from "@haoagent/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTerminalBridge, validTerminalStart } from "./terminal-bridge.js";
import { TerminalDaemonClient } from "./terminal-daemon-client.js";

const entry = "file:///app/index.html";
const baseUrl = "http://127.0.0.1:18790";
const remote: TerminalStart = {
  id: randomUUID(), shell: "ssh", cwd: "/home/guest/proj", hostId: "rh_012345abcdef",
  channelId: "ch_dm_test", cols: 81, rows: 25,
};

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  onclose?: () => void;
  constructor(readonly url: string) { Socket.instances.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(data: string) { this.sent.push(data); }
  reply(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  close() { this.readyState = 3; this.onclose?.(); }
  frames() { return this.sent.slice(1).map(text => JSON.parse(text)); }
  ready() {
    this.open();
    this.reply({ type: "ssh.authorized" });
    this.reply({ type: "ready", pid: 0 });
  }
}

function bridge({ url = baseUrl, localEntry = entry, connected = true, owner = true } = {}) {
  const access: SshDesktopAccess = { control: randomBytes(32).toString("hex"), pty: randomBytes(32).toString("hex") };
  const handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>();
  const ipc = Object.assign(new EventEmitter(), { handle: handlers.set.bind(handlers) });
  const events: TerminalEvent[] = [];
  const contents = Object.assign(new EventEmitter(), {
    ipc, mainFrame: { url: localEntry }, isDestroyed: () => false, getURL: () => localEntry,
    send: (_channel: string, _id: string, event: TerminalEvent) => events.push(event),
  });
  const win = Object.assign(new EventEmitter(), { webContents: contents });
  const manager = registerTerminalBridge(win as unknown as BrowserWindow, localEntry, undefined, {
    persistence: { stateDir: process.cwd() },
    canAccess: () => owner,
    ssh: { baseUrl: url, access: () => connected ? access : undefined },
  });
  const event = { sender: contents, senderFrame: contents.mainFrame };
  return {
    access, events, contents, event, win, manager,
    start: async (options = remote, sender: object = event) => handlers.get("haoagent:terminal-start")!(sender, options),
    send: (action: TerminalAction) => ipc.emit("haoagent:terminal-action", event, remote.id, action),
    control: (sender: object = event) => handlers.get("haoagent:ssh-control")!(sender),
    attach: () => handlers.get("haoagent:terminal-attach")!(event, remote.id, 80, 24, remote.channelId),
  };
}

beforeEach(() => {
  Socket.instances = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(TerminalDaemonClient.prototype, "start").mockResolvedValue();
  vi.spyOn(TerminalDaemonClient.prototype, "sendAction").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("remote desktop terminals", () => {
  it("accepts scoped POSIX paths only for SSH and keeps the local platform gates", () => {
    expect(validTerminalStart(remote)).toBe(true);
    expect(validTerminalStart({ ...remote, channelId: "floating" })).toBe(true);
    for (const patch of [
      { hostId: undefined }, { hostId: "other" }, { channelId: undefined }, { channelId: "" },
      { rows: 0 }, { cols: 1001 }, { cwd: "D:\\home\\proj" }, { cwd: "../../etc/passwd" }, { cwd: "/opt/../etc" },
      { cwd: "/home/\0name" }, { cwd: "/home\nmore" }, { cwd: "/home\rtmp" }, { cwd: "/tmp\tname" },
      { projectCommand: "pwd" }, { agentLaunch: { agent: "codex", mode: "new" } }, { spawnFile: "/bin/sh" },
    ]) expect(validTerminalStart({ ...remote, ...patch } as TerminalStart)).toBe(false);
    const local: TerminalStart = { ...remote, cwd: process.cwd(), shell: process.platform === "win32" ? "cmd" : "shell" };
    expect(validTerminalStart(local)).toBe(false);
    expect(validTerminalStart({ ...local, hostId: undefined })).toBe(true);
    if (process.platform === "win32") expect(validTerminalStart({ ...local, hostId: undefined, cwd: remote.cwd })).toBe(false);
  });

  it("authenticates privately, selects the remote cwd and relays the terminal without a local PTY", async () => {
    const b = bridge();
    const cwd = "/home/guest/a'b $(example)";
    expect(b.control()).toBe(b.access.control);
    await b.start({ ...remote, cwd });
    const ws = Socket.instances[0];
    expect(ws.url).toBe("ws://127.0.0.1:18790/ssh/pty");
    expect(b.manager.count).toBe(1);
    expect(b.manager.remoteCount).toBe(1);
    expect(b.manager.hasRemote(remote.channelId!)).toBe(true);
    expect(b.manager.hasRemote("other")).toBe(false);
    await expect(b.start()).rejects.toThrow();
    expect(await b.attach()).toEqual({ found: false });
    b.send({ type: "resize", rows: 20, cols: 83 });
    b.send({ type: "resize", rows: 29, cols: 93 });
    b.send({ type: "input", data: "skip" });
    ws.open();
    expect(ws.sent).toEqual([b.access.pty]);
    ws.reply({ type: "ssh.authorized" });
    expect(ws.frames()).toStrictEqual([{
      type: "start", id: remote.id, hostId: remote.hostId, channelId: remote.channelId, cwd, cols: 81, rows: 25,
    }]);
    ws.reply({ type: "ready", pid: 0 });
    ws.reply({ type: "output", data: "hello" });
    b.send({ type: "ack" });
    b.send({ type: "resize", cols: 127, rows: 40 });
    b.send({ type: "input", data: "pwd\r" });
    expect(ws.frames().slice(1)).toEqual([
      { type: "input", data: "cd -- '/home/guest/a'\\''b $(example)' || exit\r" },
      { type: "resize", rows: 29, cols: 93 },
      { type: "ack" }, { type: "resize", cols: 127, rows: 40 }, { type: "input", data: "pwd\r" },
    ]);
    ws.reply({ type: "exit", code: 42 });
    ws.close();
    expect(b.events).toEqual([{ type: "ready", pid: 0 }, { type: "output", data: "hello" }, { type: "exit", code: 42 }]);
    expect(b.manager.count).toBe(0);
    expect(TerminalDaemonClient.prototype.start).not.toHaveBeenCalled();
    expect(TerminalDaemonClient.prototype.sendAction).not.toHaveBeenCalled();
  });

  it("denies foreign frames, unavailable daemon IPC, non-local endpoints and incorrect owners", async () => {
    const b = bridge();
    for (const sender of [{ ...b.event, sender: {} }, { ...b.event, senderFrame: { url: entry } }]) {
      expect(b.control(sender)).toBeNull();
      await expect(b.start(remote, sender)).rejects.toThrow();
    }
    for (const opts of [
      { connected: false }, { localEntry: "https://example.invalid" },
      { url: "http://192.0.2.1:1234" }, { url: "http://127.0.0.1:18790@invalid.example:80" },
    ]) {
      const other = bridge(opts);
      expect(other.control()).toBeNull();
      await expect(other.start()).rejects.toThrow();
    }
    await expect(bridge({ owner: false }).start()).rejects.toThrow("另一个窗口");
    expect(Socket.instances).toHaveLength(0);
  });

  it("cancels outstanding starts, ignores late events and times out failed handshakes", async () => {
    vi.useFakeTimers();
    const b = bridge();
    await b.start();
    const first = Socket.instances[0];
    b.send({ type: "stop" });
    first.ready();
    expect(first.sent).toEqual([]);
    expect(b.manager.remoteCount).toBe(0);
    await b.start();
    const second = Socket.instances[1];
    second.open();
    vi.advanceTimersByTime(23_000);
    second.reply({ type: "ssh.authorized" });
    expect(second.frames()).toEqual([]);
    expect(b.events).toHaveLength(2);
    expect(b.events[1]).toMatchObject({ type: "exit", code: -1, error: expect.stringContaining("超时") });
  });

  it.each(["navigation", "crash", "close", "detach", "shutdown", "overflow", "disconnect"])(
    "releases the socket exactly once on %s", async (reason) => {
      const b = bridge();
      await b.start();
      const ws = Socket.instances[0];
      ws.ready();
      switch (reason) {
        case "navigation": b.contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }); break;
        case "crash": b.contents.emit("render-process-gone"); break;
        case "close": b.win.emit("closed"); break;
        case "detach": await b.manager.detachAndKeepAlive(); break;
        case "shutdown": await b.manager.shutdown(); break;
        case "overflow": ws.bufferedAmount = 1024 * 1024; b.send({ type: "input", data: "full" }); break;
        case "disconnect": ws.onerror?.(); break;
      }
      expect(b.manager.count).toBe(0);
      expect(ws.readyState).toBe(3);
      ws.reply({ type: "output", data: "late" });
      ws.onclose?.();
      expect(b.events.filter(e => e.type === "output")).toEqual([]);
      expect(b.events.filter(e => e.type === "exit")).toHaveLength(reason === "overflow" || reason === "disconnect" ? 1 : 0);
      if (reason === "overflow") expect(b.events.at(-1)).toMatchObject({ type: "exit", code: -1, error: expect.stringContaining("缓冲区") });
      if (reason === "disconnect") expect(b.events.at(-1)).toMatchObject({ type: "exit", code: -1 });
    }
  );
});
