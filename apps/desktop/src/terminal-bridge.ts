import { execFile, fork, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type { TerminalAction, TerminalEvent, TerminalShell, TerminalStart } from "@haoagent/shared";

export function gitBashPath(env = process.env) {
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")];
  const bins = roots.filter((p): p is string => !!p).map(p => join(p, "Git", "bin"));
  for (const dir of (env.PATH || "").split(";")) {
    if (isAbsolute(dir) && /[\\/]Git[\\/](?:cmd|bin)$/i.test(dir)) bins.push(join(dir, "..", "bin"));
  }
  return bins.map(dir => join(dir, "bash.exe")).find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

function detectShells(): Promise<TerminalShell[]> {
  if (process.platform !== "win32") return Promise.resolve(["shell"]);
  const available: TerminalShell[] = ["powershell", "cmd"];
  if (gitBashPath()) available.push("git-bash");
  return new Promise(resolve => {
    execFile(join(process.env.SystemRoot || "C:\\Windows", "System32", "wsl.exe"), ["--list", "--quiet"],
      { encoding: "utf16le", timeout: 4000, windowsHide: true }, (error, stdout) => {
        if (!error && stdout.trim()) available.push("wsl");
        resolve(available);
      });
  });
}

export function validSize({ cols, rows }: { cols: number; rows: number }) {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && cols <= 1000 && rows >= 1 && rows <= 500;
}

export function validTerminalStart(value: TerminalStart) {
  return !!value && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id) && validSize(value) &&
    (process.platform === "win32" ? ["cmd", "powershell", "wsl", "git-bash"].includes(value.shell) : value.shell === "shell") &&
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
  let detected: Promise<TerminalShell[]> | undefined;
  const shells = () => detected ??= detectShells();
  contents.ipc.handle("haoagent:terminal-shells", event => trusted(event) ? shells() : []);
  contents.ipc.handle("haoagent:terminal-home", event => trusted(event) ? homedir() : "");
  contents.ipc.handle("haoagent:terminal-shortcut", async (event, key: string) => {
    if (!trusted(event) || typeof key !== "string" || !/^[A-Z]$/.test(key)) return false;
    if (process.platform !== "win32") return true;
    // Probe only while the shortcut picker is open. Never keep a system-wide binding.
    const { globalShortcut } = await import("electron");
    const chord = `Control+Alt+${key}`;
    if (globalShortcut.isRegistered(chord) || !globalShortcut.register(chord, () => {})) return false;
    globalShortcut.unregister(chord);
    return true;
  });
  contents.ipc.handle("haoagent:terminal-start", (event, options: TerminalStart) => {
    if (closing || !trusted(event) || !validTerminalStart(options)) throw new Error("无法在此页面或目录启动终端");
    if (hosts.has(options.id) || hosts.size >= 16) throw new Error("请先关闭不再使用的终端（最多 16 个）");
    if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error("工作目录不存在，请重新选择工作区");
    const bash = options.shell === "git-bash" ? gitBashPath() : undefined;
    if (options.shell === "git-bash" && !bash) throw new Error("未检测到 Git Bash，请安装 Git for Windows 或选择其他 Shell");
    const { id } = options;
    const host = fork(hostPath, [], {
      execPath: process.execPath, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, HAOAGENT_GIT_BASH: bash, ELECTRON_RUN_AS_NODE: "1" },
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
