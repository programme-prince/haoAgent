import { dtCurrent } from "./desktop-locale.js";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type {
  SshDesktopAccess,
  TerminalAction,
  TerminalAgentId,
  TerminalAttachResult,
  TerminalEvent,
  TerminalSessionListResult,
  TerminalShell,
  TerminalStart,
} from "@haoagent/shared";
import {
  detectAgentClis,
  resolveAgentSpawn,
  TERMINAL_AGENT_IDS,
  validAgentBinaryOverride,
  validTerminalAgentLaunch,
} from "./terminal-agent.js";
import { TerminalDaemonClient } from "./terminal-daemon-client.js";
import { openRemoteTerminal, remoteSocketUrl, remoteTerminalStart } from "./remote-terminal-host.js";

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

// Run once in a fresh, non-interactive shell. Never type into a selected pane.
export function projectCommandSpawn(command: string) {
  if (process.platform !== "win32") return { file: "/bin/sh", args: ["-c", command], runAsNode: false };
  const script = `$ErrorActionPreference = 'Stop'\n${command}\nif (!$?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }`;
  return {
    file: join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    runAsNode: false,
  };
}

export function validTerminalStart(value: TerminalStart) {
  if (value?.shell === "ssh") return !!remoteTerminalStart(value);
  return !!value && value.hostId === undefined && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id) && validSize(value) &&
    (process.platform === "win32" ? ["cmd", "powershell", "wsl", "git-bash"].includes(value.shell) : value.shell === "shell") &&
    typeof value.cwd === "string" && isAbsolute(value.cwd) && !value.cwd.includes("\0") &&
    (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value.cwd)) &&
    (value.projectCommand === undefined || (!value.agentLaunch && value.shell === (process.platform === "win32" ? "powershell" : "shell") &&
      typeof value.projectCommand === "string" && !!value.projectCommand.trim() && value.projectCommand.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value.projectCommand))) &&
    (value.agentLaunch === undefined || validTerminalAgentLaunch(value.agentLaunch));
}

export function validTerminalAction(action: TerminalAction) {
  return !!action && (action.type === "stop" || action.type === "ack" ||
    (action.type === "input" && typeof action.data === "string" && action.data.length <= 65536) ||
    (action.type === "resize" && validSize(action)));
}

/** Upper bound for a pasted screenshot, well above any real capture yet small enough to reject abuse. */
const CLIPBOARD_IMAGE_MAX_CHARS = 40 * 1024 * 1024;

/**
 * Validates a `data:image/...;base64,...` payload from the renderer.
 * Returns null unless the whole payload is well-formed base64 of a supported image type.
 */
export function parseClipboardImage(dataUrl: unknown): { ext: string; bytes: Buffer } | null {
  if (typeof dataUrl !== "string" || !dataUrl || dataUrl.length > CLIPBOARD_IMAGE_MAX_CHARS) return null;
  const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length % 4 !== 0) return null;
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length) return null;
  return { ext: match[1] === "jpeg" ? "jpg" : match[1], bytes };
}

/**
 * A clipboard image has no path, so it is written to a private temp file the CLI can read.
 * The extension comes from the declared MIME type, never from renderer-supplied text.
 */
export async function saveClipboardImage(dataUrl: unknown): Promise<string> {
  const parsed = parseClipboardImage(dataUrl);
  if (!parsed) throw new Error(dtCurrent("terminal.clipboardInvalid"));
  const dir = join(tmpdir(), "haoagent-clipboard");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `pasted-${randomUUID()}.${parsed.ext}`);
  await writeFile(file, parsed.bytes, { mode: 0o600 });
  return file;
}

export interface TerminalBridgePersistenceOptions {
  stateDir: string;
  daemonPath?: string;
  snapshotTtlMs?: number;
  idleExitMs?: number;
}

export interface RegisterTerminalBridgeOptions {
  persistence?: TerminalBridgePersistenceOptions;
  ssh?: { baseUrl: string; access: () => SshDesktopAccess | undefined };
  canAccess?: (id: string, channelId?: string) => boolean;
}

export function registerTerminalBridge(
  win: BrowserWindow,
  entry: string,
  hostPath = fileURLToPath(new URL("./terminal-host.js", import.meta.url)),
  bridgeOptions?: RegisterTerminalBridgeOptions,
) {
  const contents = win.webContents;
  const hosts = new Map<string, ChildProcess>();
  const remote = new Map<string, ReturnType<typeof openRemoteTerminal>>();
  const ssh = bridgeOptions?.ssh;
  const sshUrl = ssh && entry.startsWith("file:") ? remoteSocketUrl(ssh.baseUrl) : undefined;
  const stopRemote = () => {
    // Never post an exit notification to a crashed renderer or its replacement.
    const prior = [...remote.values()];
    remote.clear();
    for (const host of prior) host.action({ type: "stop" });
  };
  const liveDaemonIds = new Set<string>();
  const pendingStarts = new Map<string, { cancelled: boolean }>();
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame.url === entry;
  let closing = false;
  const persistence = bridgeOptions?.persistence;
  const allowed = bridgeOptions?.canAccess ?? (() => true);
  const deliverToRenderer = (id: string, message: TerminalEvent) => {
    if (allowed(id) && !contents.isDestroyed() && contents.getURL() === entry) {
      contents.send("haoagent:terminal-event", id, message);
    }
  };
  const daemonClient = persistence
    ? new TerminalDaemonClient({
        stateDir: persistence.stateDir,
        daemonPath: persistence.daemonPath,
        snapshotTtlMs: persistence.snapshotTtlMs,
        idleExitMs: persistence.idleExitMs,
        onEvent(id, event) {
          if (pendingStarts.get(id)?.cancelled) return;
          if (event.type === "ready") liveDaemonIds.add(id);
          else if (event.type === "exit") liveDaemonIds.delete(id);
          deliverToRenderer(id, event);
        },
        onDisconnect(reason) {
          const affected = [...liveDaemonIds];
          liveDaemonIds.clear();
          for (const id of affected) {
            deliverToRenderer(id, { type: "exit", code: -1, error: reason });
          }
        },
      })
    : undefined;
  const stopping = new WeakSet<ChildProcess>();
  const stop = (host: ChildProcess) => {
    if (stopping.has(host)) return;
    stopping.add(host);
    if (host.connected) host.send({ type: "stop" }, () => {});
    const timer = setTimeout(() => { if (host.exitCode === null && !host.signalCode) host.kill(); }, 3500);
    host.once("exit", () => clearTimeout(timer));
  };
  const stopAll = async () => {
    stopRemote();
    if (daemonClient) {
      liveDaemonIds.clear();
      await daemonClient.shutdownAll();
      return;
    }
    await Promise.all([...hosts.values()].map(host => new Promise<void>(resolve => {
      host.once("close", () => resolve());
      stop(host);
    })));
  };
  let detected: Promise<TerminalShell[]> | undefined;
  const shells = () => detected ??= detectShells();
  contents.ipc.handle("haoagent:terminal-shells", event => trusted(event) ? shells() : []);
  contents.ipc.handle("haoagent:ssh-control", event =>
    !closing && trusted(event) && sshUrl ? ssh?.access()?.control ?? null : null);
  contents.ipc.handle("haoagent:ssh-identity-file", async event => {
    if (closing || !trusted(event) || !sshUrl || !ssh?.access()) return null;
    const { dialog } = await import("electron");
    const result = await dialog.showOpenDialog(win, {
      title: dtCurrent("dialog.pickSshKeyTitle"), properties: ["openFile", "showHiddenFiles"],
    });
    if (closing || contents.isDestroyed() || !trusted(event) || result.canceled) return null;
    return result.filePaths[0] ?? null;
  });
  contents.ipc.handle("haoagent:terminal-agents", async (event, overrides?: Partial<Record<TerminalAgentId, string>>) => {
    if (!trusted(event)) return [];
    const safeOverrides: Partial<Record<TerminalAgentId, string>> = {};
    if (overrides && typeof overrides === "object") {
      for (const id of TERMINAL_AGENT_IDS) {
        const raw = overrides[id];
        if (validAgentBinaryOverride(raw) && raw.trim()) {
          safeOverrides[id] = raw.trim();
        }
      }
    }
    return detectAgentClis(safeOverrides);
  });
  contents.ipc.handle("haoagent:terminal-list", async (event): Promise<TerminalSessionListResult> => {
    if (!trusted(event) || !daemonClient) return { persistent: false, sessions: [] };
    try {
      const list = await daemonClient.listSessions();
      liveDaemonIds.clear();
      for (const item of list) {
        if (item.status === "running") liveDaemonIds.add(item.id);
      }
      return { persistent: true, sessions: list };
    } catch {
      return { persistent: true, sessions: [] };
    }
  });
  contents.ipc.handle("haoagent:terminal-attach", async (event, id: string, cols: number, rows: number, channelId?: string): Promise<TerminalAttachResult> => {
    if (closing || !trusted(event) || !daemonClient || remote.has(id)) return { found: false };
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || !validSize({ cols, rows })) {
      return { found: false };
    }
    try {
      if (!allowed(id, channelId)) return { found: false };
      const res = await daemonClient.attach(id, cols, rows);
      if (res.found && res.status === "running") liveDaemonIds.add(id);
      return res;
    } catch (error) {
      return {
        found: true,
        status: "exited",
        exitCode: -1,
        error: error instanceof Error ? error.message : dtCurrent("terminal.daemonReconnectFailed"),
      };
    }
  });
  contents.ipc.handle("haoagent:terminal-clear-history", async (event, id?: string) => {
    if (!trusted(event) || !daemonClient) return;
    if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))) return;
    if (!allowed(id ?? "")) return;
    await daemonClient.clearHistory(id).catch(() => {});
  });
  contents.ipc.handle("haoagent:terminal-home", event => trusted(event) ? homedir() : "");
  contents.ipc.handle("haoagent:terminal-save-clipboard-image", async (event, dataUrl: unknown) => {
    if (!trusted(event)) throw new Error(dtCurrent("terminal.clipboardForbidden"));
    return saveClipboardImage(dataUrl);
  });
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
  contents.ipc.handle("haoagent:terminal-start", async (event, options: TerminalStart) => {
    if (closing || !trusted(event) || !validTerminalStart(options)) throw new Error(dtCurrent("terminal.startForbidden"));
    if (!allowed(options.id, options.channelId)) throw new Error(dtCurrent("terminal.foreignWindow"));
    const activeCount = (daemonClient ? liveDaemonIds.size : hosts.size) + remote.size;
    const alreadyExists = daemonClient ? liveDaemonIds.has(options.id) : hosts.has(options.id);
    if (alreadyExists || remote.has(options.id) || pendingStarts.has(options.id) || activeCount + pendingStarts.size >= 16) {
      throw new Error(dtCurrent("terminal.tooMany"));
    }
    if (options.shell === "ssh") {
      const start = remoteTerminalStart(options);
      const access = ssh?.access();
      if (!start || !sshUrl || !access) throw new Error(dtCurrent("terminal.remoteMainWindowOnly"));
      const host = openRemoteTerminal(sshUrl, access.pty, start, message => {
        if (remote.get(start.id) !== host) return;
        if (message.type === "exit") remote.delete(start.id);
        if (!closing) deliverToRenderer(start.id, message);
      });
      remote.set(start.id, host);
      return;
    }
    if (!statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(dtCurrent("terminal.cwdMissing"));
    const bash = !options.agentLaunch && options.shell === "git-bash" ? gitBashPath() : undefined;
    if (!options.agentLaunch && options.shell === "git-bash" && !bash) throw new Error(dtCurrent("terminal.gitBashMissing"));
    const pending = { cancelled: false };
    pendingStarts.set(options.id, pending);
    let resolvedAgent;
    try {
      resolvedAgent = options.projectCommand ? projectCommandSpawn(options.projectCommand) : options.agentLaunch ? await resolveAgentSpawn(options.agentLaunch) : undefined;
      if (pending.cancelled) return;
      if (closing) throw new Error(dtCurrent("terminal.startForbidden"));
      if (daemonClient) {
        await daemonClient.start({
          ...options,
          ...(resolvedAgent ? { spawnFile: resolvedAgent.file, spawnArgs: resolvedAgent.args, runAsNode: resolvedAgent.runAsNode } : {}),
          ...(bash ? { gitBash: bash } : {}),
        });
        if (pending.cancelled || closing) {
          liveDaemonIds.delete(options.id);
          daemonClient.sendAction(options.id, { type: "stop" });
          return;
        }
        liveDaemonIds.add(options.id);
        return;
      }
    } finally {
      pendingStarts.delete(options.id);
    }
    if (closing || hosts.has(options.id) || hosts.size >= 16) throw new Error(dtCurrent("terminal.startForbidden"));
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
      deliverToRenderer(id, message);
    };
    host.on("message", deliver);
    host.once("error", error => deliver({ type: "exit", code: -1, error: error.message }));
    host.once("close", code => {
      deliver({ type: "exit", code: code ?? -1, error: dtCurrent("terminal.hostCrashed") });
      hosts.delete(id);
    });
    const hostOptions = resolvedAgent
      ? { ...options, spawnFile: resolvedAgent.file, spawnArgs: resolvedAgent.args, runAsNode: resolvedAgent.runAsNode }
      : options;
    host.send({ type: "start", options: hostOptions }, error => { if (error) stop(host); });
  });
  contents.ipc.on("haoagent:terminal-action", (event, id: string, action: TerminalAction) => {
    if (!trusted(event) || !validTerminalAction(action) || !allowed(id)) return;
    const remoteHost = remote.get(id);
    if (remoteHost) return remoteHost.action(action);
    if (action.type === "stop") {
      const pending = pendingStarts.get(id);
      if (pending) pending.cancelled = true;
      liveDaemonIds.delete(id);
    }
    if (daemonClient) {
      daemonClient.sendAction(id, action);
      return;
    }
    const host = hosts.get(id);
    if (!host?.connected) return;
    if (action.type === "stop") stop(host);
    else host.send(action, () => {});
  });
  // Only local PTYs support background persistence. Always release remote channels.
  contents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      stopRemote();
      if (daemonClient) void daemonClient.detach();
      else void stopAll();
    }
  });
  contents.on("render-process-gone", () => {
    stopRemote();
    if (daemonClient) void daemonClient.detach();
    else void stopAll();
  });
  win.once("closed", () => {
    stopRemote();
    if (daemonClient) void daemonClient.disconnectOnly();
    else void stopAll();
  });
  return {
    get count() { return (daemonClient ? liveDaemonIds.size : hosts.size) + remote.size; },
    get remoteCount() { return remote.size; },
    hasRemote(channelId: string) {
      for (const host of remote.values()) if (host.channelId === channelId) return true;
      return false;
    },
    get daemonPid() { return daemonClient?.pid ?? 0; },
    detachAndKeepAlive() {
      closing = true;
      stopRemote();
      if (daemonClient) return daemonClient.disconnectOnly();
      return stopAll();
    },
    shutdown() { closing = true; return stopAll(); },
  };
}
