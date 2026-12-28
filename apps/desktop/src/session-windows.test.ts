import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSessionWindows } from "./session-windows.js";

const entry = "file:///app/index.html";
const baseUrl = "http://127.0.0.1:18790";
const channelId = "ch_dm_remote";
const hostRoute = "/api/v1/remote-hosts";
const remote = hostRoute + "/rh_012345abcdef";

vi.mock("electron", () => ({ BrowserWindow: class { constructor() { return new TestWindow(); } } }));
vi.mock("./browser-bridge.js", () => ({ registerBrowserBridge: vi.fn() }));

let nextId = 0;
const windows: TestWindow[] = [];

class TestWindow extends EventEmitter {
  private destroyed = false;
  readonly handlers = new Map<string, (event: object, ...args: unknown[]) => unknown>();
  readonly request = { onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn() };
  readonly webContents = Object.assign(new EventEmitter(), {
    id: ++nextId,
    ipc: Object.assign(new EventEmitter(), { handle: this.handlers.set.bind(this.handlers) }),
    mainFrame: { url: entry },
    session: { webRequest: this.request },
    isCrashed: () => false,
    getURL: () => entry,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  });

  constructor() { super(); windows.push(this); }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  show() {}
  focus() {}
  async loadURL() {}
  destroy() { this.destroyed = true; this.emit("closed"); }
  event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
  invoke(name: string, ...args: unknown[]) { return this.handlers.get(name)!(this.event(), ...args); }
}

afterEach(() => {
  for (const win of windows.splice(0)) if (!win.isDestroyed()) win.destroy();
});

function openDetachedWindow() {
  const main = new TestWindow();
  const access = { control: "test-control", pty: "test-pty" };
  const credentials = vi.fn<() => typeof access | undefined>(() => access);
  registerSessionWindows(main as unknown as BrowserWindow, entry, {
    baseUrl, sshDesktop: credentials, persistence: { stateDir: process.cwd() },
  });
  main.webContents.ipc.emit("haoagent:window-report", main.event(), "", [{ channelId }]);
  main.invoke("haoagent:window-open", "", { channelId, terminals: [] });
  const child = windows.at(-1)!;
  expect(child).not.toBe(main);
  const intercept = main.request.onBeforeSendHeaders.mock.calls[0]![1];
  const headers = (path: string, method = "GET", details = {}) => {
    const respond = vi.fn();
    intercept({
      webContentsId: child.webContents.id, frame: child.webContents.mainFrame,
      url: baseUrl + path, method, resourceType: "xhr", requestHeaders: { "X-Haoagent-Locale": "en-US" },
      ...details,
    }, respond);
    return respond.mock.calls[0]?.[0];
  };
  return { main, child, headers, access, credentials };
}

describe("detached session SSH HTTP access", () => {
  it("signs only host reads, connect, runtime probe and own channel file reads", () => {
    const { headers, access } = openDetachedWindow();
    for (const [method, path] of [
      ["GET", hostRoute], ["GET", remote + "/runtimes"],
      ["POST", remote + "/connect"], ["POST", remote + "/connect?mode=demand"],
      ["POST", remote + "/connect?mode=background"],
      ["GET", `/api/v1/channels/${channelId}/files?dir=src`],
      ["GET", `/api/v1/channels/${channelId}/file?path=index.ts&scope=workspace`],
      ["GET", `/api/v1/channels/${channelId}/file/raw?path=index.ts&scope=workspace`],
    ]) expect(headers(path, method)).toMatchObject({ requestHeaders: { Authorization: `Bearer ${access.control}` } });

    for (const [method, path] of [
      ["POST", hostRoute], ["PATCH", remote], ["DELETE", remote], ["POST", remote + "/disconnect"],
      ["POST", remote + "/connect?mode=invalid"], ["HEAD", hostRoute],
      ["OPTIONS", remote + "/connect"], ["GET", remote + "/browse"], ["GET", hostRoute + "/ssh-config-hosts"],
      ["GET", "/api/v1/channels/other/files"], ["PUT", `/api/v1/channels/${channelId}/file`],
      ["HEAD", `/api/v1/channels/${channelId}/files`],
      ["GET", `/api/v1/channels/${channelId}/file/raw?scope=group`],
      ["GET", `/api/v1/channels/${channelId}/file/raw?scope=%67roup`],
      ["GET", `/api/v1/channels/${channelId}/../other/files`],
      ["GET", "/ssh/control"],
    ]) expect(headers(path, method)).toEqual({});

    expect(headers(remote + "/connect", "POST", {
      requestHeaders: { "x-haoagent-locale": "zh-CN", authorization: "Bearer spoofed" },
    })).toEqual({
      requestHeaders: { "x-haoagent-locale": "zh-CN", Authorization: `Bearer ${access.control}` },
    });
  });

  it("requires the owning top-level renderer and current daemon access", () => {
    const { main, child, headers, credentials } = openDetachedWindow();
    for (const details of [
      { webContentsId: main.webContents.id }, { frame: { url: entry } },
      { frame: null }, { resourceType: "subFrame" }, { requestHeaders: {} },
      { url: "http://localhost:18790" + hostRoute },
      { url: "http://user:pass@127.0.0.1:18790" + hostRoute },
      { url: "not-a-url" },
    ]) expect(headers(hostRoute, "GET", details)).toEqual({});
    expect(credentials).not.toHaveBeenCalled();
    credentials.mockReturnValueOnce(undefined);
    expect(headers(hostRoute)).toEqual({});
    child.destroy();
    expect(headers(hostRoute)).toEqual({});
  });

  it("keeps the control IPC and SSH terminal capability in the main window", async () => {
    const { main, child, access } = openDetachedWindow();
    expect(main.invoke("haoagent:ssh-control")).toBe(access.control);
    expect(child.invoke("haoagent:ssh-control")).toBeNull();
    await expect(child.invoke("haoagent:terminal-start", {
      id: randomUUID(), channelId, shell: "ssh", cwd: "/workspace", hostId: "rh_012345abcdef", rows: 24, cols: 80,
    })).rejects.toThrow(/桌面主窗口|main desktop window/);
  });
});
