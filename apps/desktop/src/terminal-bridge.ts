import { dtCurrent } from "./desktop-locale.js";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from "electron";
import {
  isOrphanPtySession,
  summarizeKillResults,
  type DesktopMetricsTerminalSummary,
  type SshDesktopAccess,
  type TerminalAction,
  type TerminalAgentId,
  type TerminalAgentOwnership,
  type TerminalAttachResult,
  type TerminalBindingState,
  type TerminalDaemonSessionInfo,
  type TerminalEvent,
  type TerminalKillBatchResult,
  type TerminalKillItemResult,
  type TerminalSessionListResult,
  type TerminalShell,
  type TerminalStart,
  type TerminalSystemInfo,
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
import {
  evaluatePtyKill,
  sanitizePtyError,
  terminatePtyProcessTree,
  validateKillRequest,
  validPtySessionId,
} from "./terminal-pty-safety.js";

export function gitBashPath(env = process.env) {
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")];
  const bins = roots.filter((p): p is string => !!p).map(p => join(p, "Git", "bin"));
  for (const dir of (env.PATH || "").split(";")) {
    if (isAbsolute(dir) && /[\\/]Git[\\/](?:cmd|bin)$/i.test(dir)) bins.push(join(dir, "..", "bin"));
  }
  return bins.map(dir => join(dir, "bash.exe")).find(path => statSync(path, { throwIfNoEntry: false })?.isFile());
}

export function detectPwshPath(env = process.env): string | null {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  for (const dir of (env.PATH || "").split(";")) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (trimmed && isAbsolute(trimmed)) candidates.push(join(trimmed, "pwsh.exe"));
  }
  if (env.ProgramFiles) candidates.push(join(env.ProgramFiles, "PowerShell", "7", "pwsh.exe"));
  if (env["ProgramFiles(x86)"]) candidates.push(join(env["ProgramFiles(x86)"], "PowerShell", "7", "pwsh.exe"));
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe"));
  if (env.USERPROFILE) candidates.push(join(env.USERPROFILE, ".dotnet", "tools", "pwsh.exe"));
  if (env.SCOOP) candidates.push(join(env.SCOOP, "shims", "pwsh.exe"));
  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
  }
  return null;
}

function detectUnixShells(): string[] {
  if (process.platform === "win32") return [];
  try {
    const raw = readFileSync("/etc/shells", "utf8");
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("/") && statSync(l, { throwIfNoEntry: false })?.isFile());
  } catch {
    return [];
  }
}

function detectSystemPtyMax(): Promise<number | null> {
  if (process.platform === "linux") {
    try {
      const n = Number(readFileSync("/proc/sys/kernel/pty/max", "utf8").trim());
      return Promise.resolve(Number.isFinite(n) && n > 0 ? n : null);
    } catch {
      return Promise.resolve(null);
    }
  }
  if (process.platform === "darwin") {
    return new Promise((resolve) => {
      execFile("sysctl", ["-n", "kern.tty.ptmx_max"], { timeout: 2000 }, (err, stdout) => {
        if (err) return resolve(null);
        const n = Number(stdout.trim());
        resolve(Number.isFinite(n) && n > 0 ? n : null);
      });
    });
  }
  return Promise.resolve(null);
}

function detectWindowsAdmin(): Promise<boolean | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile(
      join(process.env.SystemRoot || "C:\\Windows", "System32", "net.exe"),
      ["session"],
      { timeout: 3000, windowsHide: true },
      (err) => resolve(!err)
    );
  });
}

export function findWslExe(env = process.env): string | null {
  if (process.platform !== "win32") return null;
  const candidates: string[] = [];
  for (const dir of (env.PATH || env.Path || "").split(";")) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (trimmed && isAbsolute(trimmed)) candidates.push(join(trimmed, "wsl.exe"));
  }
  if (env.SystemRoot) candidates.push(join(env.SystemRoot, "System32", "wsl.exe"));
  if (env.windir) candidates.push(join(env.windir, "System32", "wsl.exe"));
  if (env.LOCALAPPDATA) candidates.push(join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wsl.exe"));
  const seen = new Set<string>();
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
  }
  return null;
}

function validWslDistro(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim() === value &&
    value.length <= 256 &&
    !value.startsWith("-") &&
    !/[\\/\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
  );
}

function validPosixCwd(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    value.length <= 4096 &&
    !/[\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) &&
    !value.split("/").includes("..")
  );
}

function detectShells(): Promise<TerminalShell[]> {
  if (process.platform !== "win32") return Promise.resolve(["shell"]);
  const available: TerminalShell[] = ["powershell", "cmd"];
  if (gitBashPath()) available.push("git-bash");
  const wslExe = findWslExe();
  if (!wslExe) return Promise.resolve(available);
  return new Promise(resolve => {
    execFile(wslExe, ["--list", "--quiet"],
      { encoding: "buffer", timeout: 4000, windowsHide: true, env: { ...process.env, WSL_UTF8: "1" } },
      (error, stdout) => {
        if (!error && stdout) {
          const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
          let nulCount = 0;
          for (let i = 0; i < buf.length; i++) if (buf[i] === 0) nulCount++;
          const text = (buf.length > 0 && nulCount / buf.length > 0.2) ? buf.toString("utf16le") : buf.toString("utf8");
          if (text.replace(/^\uFEFF/, "").trim()) available.push("wsl");
        }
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
  const isWslDistro = value?.shell === "wsl" && value.wslDistro !== undefined;
  if (isWslDistro) {
    return process.platform === "win32" &&
      typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id) &&
      validSize(value) &&
      validWslDistro(value.wslDistro) &&
      validPosixCwd(value.cwd) &&
      (value.hostId === undefined || /^rh_[0-9a-f]{12}$/.test(value.hostId)) &&
      value.projectCommand === undefined &&
      value.agentLaunch === undefined;
  }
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
  runtimeEnv?: { bundledNodeDir?: string; managedNpmPrefix?: string };
  resolveAgentOwnership?: (id: string, session: TerminalDaemonSessionInfo) => TerminalAgentOwnership | undefined;
}

export interface RelaunchAsAdminDeps {
  releaseSingleInstanceLock(): void;
  reacquireSingleInstanceLock?(): boolean;
  launchElevated(): Promise<{ ok: boolean; error?: string }>;
  quit(): void;
  quitDelayMs?: number;
  schedule?(fn: () => void, ms: number): unknown;
}

export async function relaunchAsAdminWithLockRelease(
  deps: RelaunchAsAdminDeps,
): Promise<{ ok: boolean; error?: string }> {
  // Release the single-instance lock before spawning the elevated process so the
  // new admin instance does not exit immediately while the old process shuts down.
  deps.releaseSingleInstanceLock();
  let result: { ok: boolean; error?: string };
  try {
    result = await deps.launchElevated();
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!result.ok) {
    deps.reacquireSingleInstanceLock?.();
    return result;
  }
  const delayMs = deps.quitDelayMs ?? 400;
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  schedule(() => deps.quit(), delayMs);
  return result;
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
  const openTabIds = new Set<string>();
  const lastKnownDaemonSessions = new Map<string, TerminalDaemonSessionInfo>();
  const pendingStarts = new Map<string, { cancelled: boolean }>();
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame.url === entry;
  let closing = false;
  const persistence = bridgeOptions?.persistence;
  const allowed = bridgeOptions?.canAccess ?? (() => true);
  const resolveRuntimeFallback = () => {
    const bundledNodeDir = bridgeOptions?.runtimeEnv?.bundledNodeDir || process.env.HAOAGENT_BUNDLED_NODE_DIR || undefined;
    const managedNpmPrefix = bridgeOptions?.runtimeEnv?.managedNpmPrefix || process.env.HAOAGENT_RUNTIME_NPM_DIR || undefined;
    return { bundledNodeDir, managedNpmPrefix };
  };
  const buildAgentDiscoveryEnv = (): NodeJS.ProcessEnv => {
    const fallback = resolveRuntimeFallback();
    return {
      ...process.env,
      ...(fallback.bundledNodeDir ? { HAOAGENT_BUNDLED_NODE_DIR: fallback.bundledNodeDir } : {}),
      ...(fallback.managedNpmPrefix ? { HAOAGENT_RUNTIME_NPM_DIR: fallback.managedNpmPrefix } : {}),
    };
  };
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
  const hostAgentLaunched = new WeakSet<ChildProcess>();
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
  let runtimeConfig: {
    maxTerminals: number;
    powershellVersion: "auto" | "windows-powershell" | "pwsh";
    workspaceShellHistory: boolean;
  } = {
    maxTerminals: 32,
    powershellVersion: "auto",
    workspaceShellHistory: false,
  };
  let detected: Promise<TerminalShell[]> | undefined;
  const shells = () => detected ??= detectShells();
  contents.ipc.handle("haoagent:terminal-shells", event => trusted(event) ? shells() : []);
  contents.ipc.handle("haoagent:terminal-system-info", async (event): Promise<TerminalSystemInfo> => {
    if (!trusted(event)) return { platform: process.platform };
    const [isAdmin, ptyMax] = await Promise.all([detectWindowsAdmin(), detectSystemPtyMax()]);
    return {
      platform: process.platform,
      isAdmin,
      pwshPath: detectPwshPath(),
      ptyMax,
      availableUnixShells: detectUnixShells(),
    };
  });
  contents.ipc.handle("haoagent:terminal-set-config", (event, patch: Partial<typeof runtimeConfig> | undefined) => {
    if (!trusted(event) || !patch || typeof patch !== "object") return;
    if (typeof patch.maxTerminals === "number" && Number.isFinite(patch.maxTerminals)) {
      runtimeConfig.maxTerminals = Math.max(4, Math.min(256, Math.round(patch.maxTerminals)));
    }
    if (patch.powershellVersion === "auto" || patch.powershellVersion === "windows-powershell" || patch.powershellVersion === "pwsh") {
      runtimeConfig.powershellVersion = patch.powershellVersion;
    }
    if (typeof patch.workspaceShellHistory === "boolean") {
      runtimeConfig.workspaceShellHistory = patch.workspaceShellHistory;
    }
  });
  contents.ipc.handle("haoagent:terminal-stop-session", async (event, id: string) => {
    if (!trusted(event) || typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return;
    // Cancel an in-flight start so it cannot resurrect the stopped terminal.
    const pending = pendingStarts.get(id);
    if (pending) pending.cancelled = true;
    if (remote.has(id)) {
      remote.get(id)?.action({ type: "stop" });
      remote.delete(id);
      return;
    }
    if (daemonClient) {
      liveDaemonIds.delete(id);
      daemonClient.sendAction(id, { type: "stop" });
      return;
    }
    const host = hosts.get(id);
    if (host) stop(host);
  });
  contents.ipc.handle("haoagent:terminal-stop-all", async (event) => {
    if (!trusted(event)) return;
    for (const pending of pendingStarts.values()) pending.cancelled = true;
    await stopAll();
  });
  const enrichDaemonSession = (s: TerminalDaemonSessionInfo): TerminalDaemonSessionInfo => {
    const tabOpen = openTabIds.has(s.id);
    const attached = (s.attachedClientCount ?? 0) > 0 || tabOpen;
    const overrideOwnership = bridgeOptions?.resolveAgentOwnership?.(s.id, s);
    const agentOwnership: TerminalAgentOwnership =
      s.status !== "running"
        ? "absent"
        : overrideOwnership ?? s.agentOwnership ?? (s.agentLaunch ? "present" : "absent");
    const enriched: TerminalDaemonSessionInfo = {
      ...s,
      boundTabCount: tabOpen ? 1 : 0,
      agentOwnership,
    };
    enriched.isOrphan = isOrphanPtySession(enriched, { tabOpen, attached });
    return enriched;
  };
  const buildBindingsSnapshot = (): Record<string, TerminalBindingState> => {
    const bindings: Record<string, TerminalBindingState> = {};
    const ids = new Set<string>([
      ...openTabIds,
      ...liveDaemonIds,
      ...lastKnownDaemonSessions.keys(),
      ...hosts.keys(),
      ...remote.keys(),
    ]);
    for (const id of ids) {
      if (!allowed(id)) continue;
      const tabOpen = openTabIds.has(id);
      const daemonSession = lastKnownDaemonSessions.get(id);
      const attached =
        tabOpen ||
        remote.has(id) ||
        hosts.has(id) ||
        (daemonSession ? (daemonSession.attachedClientCount ?? 0) > 0 : liveDaemonIds.has(id));
      bindings[id] = { tabOpen, attached };
    }
    return bindings;
  };
  contents.ipc.on("haoagent:terminal-report-open-tabs", (event, rawIds: unknown) => {
    if (!trusted(event) || !Array.isArray(rawIds)) return;
    const next = new Set<string>();
    for (const id of rawIds) {
      if (validPtySessionId(id) && allowed(id)) {
        next.add(id);
        if (next.size >= 512) break;
      }
    }
    openTabIds.clear();
    for (const id of next) openTabIds.add(id);
  });
  contents.ipc.handle("haoagent:terminal-bindings", (event): Record<string, TerminalBindingState> => {
    if (!trusted(event)) return {};
    return buildBindingsSnapshot();
  });
  contents.ipc.handle("haoagent:terminal-kill", async (event, rawReq: unknown): Promise<TerminalKillBatchResult> => {
    if (!trusted(event)) {
      return {
        ok: false,
        results: [],
        killedCount: 0,
        alreadyExitedCount: 0,
        refusedCount: 0,
        unverifiableCount: 0,
      };
    }
    const req = validateKillRequest(rawReq);
    if (!req) {
      return {
        ok: false,
        results: [],
        killedCount: 0,
        alreadyExitedCount: 0,
        refusedCount: 0,
        unverifiableCount: 0,
      };
    }
    const immediateResults: TerminalKillItemResult[] = [];
    const localIds: string[] = [];
    const attachedIds: string[] = [];
    const claimedIds: string[] = [];

    for (const id of req.ids) {
      if (!allowed(id)) {
        immediateResults.push({ id, outcome: "refused", reason: "unsupported" });
        continue;
      }
      if (remote.has(id)) {
        immediateResults.push({ id, outcome: "refused", reason: "unsupported" });
        continue;
      }
      localIds.push(id);
      if (openTabIds.has(id)) attachedIds.push(id);
      const cached = lastKnownDaemonSessions.get(id);
      if (cached && cached.status === "running") {
        const ownership = bridgeOptions?.resolveAgentOwnership?.(id, cached) ?? cached.agentOwnership;
        if (ownership === "present") claimedIds.push(id);
      }
    }

    if (localIds.length === 0) {
      return summarizeKillResults(immediateResults);
    }

    if (daemonClient) {
      try {
        const batch = await daemonClient.killSessions({
          ...req,
          ids: localIds,
          attachedIds,
          claimedIds,
        });
        for (const item of batch.results) {
          if (item.outcome === "killed" || item.outcome === "already_exited") {
            const pending = pendingStarts.get(item.id);
            if (pending) pending.cancelled = true;
            liveDaemonIds.delete(item.id);
            openTabIds.delete(item.id);
            lastKnownDaemonSessions.delete(item.id);
          }
        }
        return summarizeKillResults([...immediateResults, ...batch.results]);
      } catch (err) {
        const message = sanitizePtyError(err);
        const failed = localIds.map<TerminalKillItemResult>((id) => ({
          id,
          outcome: "unverifiable",
          error: message,
        }));
        return summarizeKillResults([...immediateResults, ...failed]);
      }
    }

    // Legacy non-daemon child-process host fallback (uses strict kill gate).
    const hostResults: TerminalKillItemResult[] = [];
    for (const id of localIds) {
      const host = hosts.get(id);
      const status = host && host.exitCode === null && !host.killed ? "running" : "exited";
      const agentOwnership: TerminalAgentOwnership =
        host && status === "running" && hostAgentLaunched.has(host) ? "present" : "absent";
      const decision = evaluatePtyKill(
        host
          ? {
              id,
              status,
              pid: host.pid,
              attachedClientCount: openTabIds.has(id) ? 1 : 0,
              agentOwnership,
            }
          : undefined,
        {
          requireIdle: req.requireIdle,
          force: req.force,
          expectedStartedAt: req.expectedStartedAt?.[id],
        }
      );
      if (!decision.allow) {
        hostResults.push({
          id,
          outcome: decision.outcome,
          ...(decision.reason ? { reason: decision.reason } : {}),
          ...(host?.pid ? { pid: host.pid } : {}),
        });
        continue;
      }
      const registeredPids = new Set<number>();
      for (const child of hosts.values()) {
        if (child.exitCode === null && !child.killed && typeof child.pid === "number" && child.pid > 0) {
          registeredPids.add(child.pid);
        }
      }
      const res = await terminatePtyProcessTree(host!.pid, registeredPids, {
        ptyKill: () => stop(host!),
      });
      if (res.ok && hosts.get(id) === host) {
        stop(host!);
        openTabIds.delete(id);
      }
      hostResults.push({
        id,
        outcome: res.outcome,
        ...(res.reason ? { reason: res.reason } : {}),
        ...(host?.pid ? { pid: host.pid } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
    }
    return summarizeKillResults([...immediateResults, ...hostResults]);
  });
  contents.ipc.handle("haoagent:terminal-restart-daemon", async (event) => {
    if (!trusted(event) || !daemonClient) return { ok: false };
    liveDaemonIds.clear();
    lastKnownDaemonSessions.clear();
    return daemonClient.restartDaemon();
  });
  contents.ipc.handle("haoagent:terminal-relaunch-admin", async (event) => {
    if (!trusted(event) || process.platform !== "win32") {
      return { ok: false, error: dtCurrent("browser.relaunchAdminWindowsOnly") };
    }
    const { app } = await import("electron");
    const exePath = process.execPath.replace(/'/g, "''");
    return relaunchAsAdminWithLockRelease({
      releaseSingleInstanceLock: () => app.releaseSingleInstanceLock(),
      reacquireSingleInstanceLock: () => app.requestSingleInstanceLock(),
      launchElevated: () =>
        new Promise<{ ok: boolean; error?: string }>((resolve) => {
          execFile(
            join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-Command", `Start-Process -FilePath '${exePath}' -Verb RunAs`],
            { windowsHide: true },
            (err) => {
              if (err) {
                resolve({ ok: false, error: err.message });
              } else {
                resolve({ ok: true });
              }
            }
          );
        }),
      quit: () => app.quit(),
    });
  });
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
    return detectAgentClis(safeOverrides, buildAgentDiscoveryEnv());
  });
  contents.ipc.handle("haoagent:terminal-list", async (event): Promise<TerminalSessionListResult> => {
    if (!trusted(event) || !daemonClient) return { persistent: false, sessions: [] };
    try {
      const list = await daemonClient.listSessions();
      liveDaemonIds.clear();
      lastKnownDaemonSessions.clear();
      const enriched = list.map((item) => {
        const next = enrichDaemonSession(item);
        lastKnownDaemonSessions.set(next.id, next);
        if (next.status === "running") liveDaemonIds.add(next.id);
        return next;
      });
      return { persistent: true, sessions: enriched };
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
  const wslMountRoots = new Map<string, string>();
  contents.ipc.handle("haoagent:wsl-automount-root", async (event, distro: unknown): Promise<string | null> => {
    if (!trusted(event) || !validWslDistro(distro) || process.platform !== "win32") return null;
    const key = distro.toLowerCase();
    const cached = wslMountRoots.get(key);
    if (cached) return cached;
    const wslExe = findWslExe();
    if (!wslExe) return null;
    return new Promise((resolve) => {
      execFile(
        wslExe,
        ["-d", distro, "--exec", "wslpath", "-u", "C:\\"],
        { encoding: "buffer", timeout: 4000, windowsHide: true, env: { ...process.env, WSL_UTF8: "1" } },
        (error, stdout) => {
          if (error || !stdout) return resolve("/mnt/");
          const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
          let nulCount = 0;
          for (let i = 0; i < buf.length; i++) if (buf[i] === 0) nulCount++;
          const text = ((buf.length > 0 && nulCount / buf.length > 0.2) ? buf.toString("utf16le") : buf.toString("utf8")).trim().replace(/\/+$/, "");
          const match = /^(.*)\/[a-zA-Z]$/.exec(text);
          const root = match ? (match[1] ? `${match[1]}/` : "/") : "/mnt/";
          wslMountRoots.set(key, root);
          resolve(root);
        }
      );
    });
  });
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
    const maxLimit = runtimeConfig.maxTerminals;
    if (alreadyExists || remote.has(options.id) || pendingStarts.has(options.id) || activeCount + pendingStarts.size >= maxLimit) {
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
    const isWslDistro = options.shell === "wsl" && options.wslDistro !== undefined;
    if (!isWslDistro && !statSync(options.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(dtCurrent("terminal.cwdMissing"));
    const bash = !options.agentLaunch && options.shell === "git-bash" ? gitBashPath() : undefined;
    if (!options.agentLaunch && options.shell === "git-bash" && !bash) throw new Error(dtCurrent("terminal.gitBashMissing"));
    const pending = { cancelled: false };
    pendingStarts.set(options.id, pending);
    let resolvedAgent;
    const runtimeFallback = resolveRuntimeFallback();
    try {
      resolvedAgent = options.projectCommand
        ? projectCommandSpawn(options.projectCommand)
        : options.agentLaunch
          ? await resolveAgentSpawn(options.agentLaunch, buildAgentDiscoveryEnv())
          : undefined;
      if (pending.cancelled) return;
      if (closing) throw new Error(dtCurrent("terminal.startForbidden"));
      if (daemonClient) {
        let powershellExe: string | undefined;
        if (!options.agentLaunch && !options.projectCommand && options.shell === "powershell" && process.platform === "win32") {
          const pwsh = detectPwshPath();
          if (runtimeConfig.powershellVersion === "pwsh" && pwsh) {
            powershellExe = pwsh;
          } else if (runtimeConfig.powershellVersion === "auto" && pwsh) {
            powershellExe = pwsh;
          }
        }
        await daemonClient.start({
          ...options,
          maxTerminals: runtimeConfig.maxTerminals,
          ...(powershellExe ? { powershellExe } : {}),
          ...(runtimeConfig.workspaceShellHistory && persistence?.stateDir
            ? { historyDir: join(persistence.stateDir, "shell-history") }
            : {}),
          ...(resolvedAgent ? { spawnFile: resolvedAgent.file, spawnArgs: resolvedAgent.args, runAsNode: resolvedAgent.runAsNode } : {}),
          ...(bash ? { gitBash: bash } : {}),
          ...(runtimeFallback.bundledNodeDir ? { bundledNodeDir: runtimeFallback.bundledNodeDir } : {}),
          ...(runtimeFallback.managedNpmPrefix ? { managedNpmPrefix: runtimeFallback.managedNpmPrefix } : {}),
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
    if (options.agentLaunch) hostAgentLaunched.add(host);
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
    const hostOptions = {
      ...options,
      ...(resolvedAgent ? { spawnFile: resolvedAgent.file, spawnArgs: resolvedAgent.args, runAsNode: resolvedAgent.runAsNode } : {}),
      ...(runtimeFallback.bundledNodeDir ? { bundledNodeDir: runtimeFallback.bundledNodeDir } : {}),
      ...(runtimeFallback.managedNpmPrefix ? { managedNpmPrefix: runtimeFallback.managedNpmPrefix } : {}),
    };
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
      openTabIds.clear();
      if (daemonClient) void daemonClient.detach();
      else void stopAll();
    }
  });
  contents.on("render-process-gone", () => {
    stopRemote();
    openTabIds.clear();
    if (daemonClient) void daemonClient.detach();
    else void stopAll();
  });
  win.once("closed", () => {
    stopRemote();
    openTabIds.clear();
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
    async listRunningSessions(): Promise<DesktopMetricsTerminalSummary[]> {
      if (daemonClient) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const list = await Promise.race([
            daemonClient.listSessions(),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 1000);
              timer.unref?.();
            }),
          ]);
          if (Array.isArray(list)) {
            return list
              .filter((s) => s.status === "running")
              .map((s) => ({
                sessionId: s.id,
                ...(s.pid !== undefined ? { pid: s.pid } : {}),
                cwd: s.cwd,
                shell: s.shell,
                label: s.agentLaunch ? `${s.agentLaunch.agent} (${s.shell})` : s.shell,
                status: s.status,
              }));
          }
        } catch {
          return [];
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        return [];
      }
      const fallback: DesktopMetricsTerminalSummary[] = [];
      for (const [id, child] of hosts.entries()) {
        if (child.killed || child.exitCode !== null) continue;
        fallback.push({
          sessionId: id,
          ...(child.pid ? { pid: child.pid } : {}),
          status: "running",
        });
      }
      return fallback;
    },
    detachAndKeepAlive() {
      closing = true;
      stopRemote();
      if (daemonClient) return daemonClient.disconnectOnly();
      return stopAll();
    },
    shutdown() { closing = true; return stopAll(); },
  };
}
