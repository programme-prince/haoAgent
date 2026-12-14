import { fork, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type { TerminalAction, TerminalEvent, TerminalStart } from "@haoagent/shared";

export function validSize({ cols, rows }: { cols: number; rows: number }) {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && cols <= 1000 && rows >= 1 && rows <= 500;
}

export function validTerminalStart(value: TerminalStart) {
  return !!value && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id) && validSize(value) &&
    (process.platform === "win32" ? value.shell === "cmd" || value.shell === "powershell" : value.shell === "shell") &&
    typeof value.cwd === "string" && isAbsolute(value.cwd) && !value.cwd.includes("\0") &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value.cwd));
}

export function validTerminalAction(action: TerminalAction) {
  return !!action && (action.type === "stop" || action.type === "ack" ||
    (action.type === "input" && typeof action.data === "string" && action.data.length <= 65536) ||
    (action.type === "resize" && validSize(action)));
}

export function registerTerminalBridge(
  win: BrowserWindow,
  entry: string,
  hostPath = fileURLToPath(new URL("./terminal-host.js", import.meta.url)),
) {
  const contents = win.webContents;
  const hosts = new Map<string, ChildProcess>();
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame.url === entry;
  let closing = false;
  const stopping = new WeakSet<ChildProcess>();
  const stop = (host: ChildProcess) => {
    if (stopping.has(host)) return;
    stopping.add(host);
    if (host.connected) host.send({ type: "stop" }, () => {});
    const timer = setTimeout(() => { if (host.exitCode === null && !host.signalCode) host.kill(); }, 3500);
    host.once("exit", () => clearTimeout(timer));
  };
  const stopAll = async () => {
    await Promise.all([...hosts.values()].map(host => new Promise<void>(resolve => {
      host.once("close", () => resolve());
      stop(host);
    })));
  };
  contents.ipc.handle("haoagent:terminal-start", (event, options: TerminalStart) => {
    if (closing || !trusted(event) || !validTerminalStart(options)) throw new Error("无法在此页面或目录启动终端");
    if (hosts.has(options.id) || hosts.size >= 16) throw new Error("请先关闭不再使用的终端（最多 16 个）");
    if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("工作目录不存在，请重新选择工作区");
    const { id } = options;
    const host = fork(hostPath, [], {
      execPath: process.execPath, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    hosts.set(id, host);
    let exited = false;
    const deliver = (message: TerminalEvent) => {
      if (exited || hosts.get(id) !== host) return;
      if (message.type === "exit") exited = true;
      if (!contents.isDestroyed() && contents.getURL() === entry) contents.send("haoagent:terminal-event", id, message);
    };
    host.on("message", deliver);
    host.once("error", error => deliver({ type: "exit", code: -1, error: error.message }));
    host.once("close", code => {
      deliver({ type: "exit", code: code ?? -1, error: "终端宿主异常退出，请重新创建终端" });
      hosts.delete(id);
    });
    host.send({ type: "start", options }, error => { if (error) stop(host); });
  });
  contents.ipc.on("haoagent:terminal-action", (event, id: string, action: TerminalAction) => {
    if (!trusted(event) || !validTerminalAction(action)) return;
    const host = hosts.get(id);
    if (!host?.connected) return;
    if (action.type === "stop") stop(host);
    else host.send(action, () => {});
  });
  // There is no reattach protocol across renderer reloads in this version.
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) void stopAll();
  });
  contents.on("render-process-gone", () => void stopAll());
  win.once("closed", () => void stopAll());
  return {
    get count() { return hosts.size; },
    shutdown() { closing = true; return stopAll(); },
  };
}
