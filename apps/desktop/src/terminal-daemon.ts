import { dtCurrent } from "./desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, type IPty } from "node-pty";
import { applyTerminalRuntimeEnv } from "@haoagent/shared/local-executable";
import {
  isOrphanPtySession,
  summarizeKillResults,
  type TerminalAction,
  type TerminalAgentOwnership,
  type TerminalAttachResult,
  type TerminalDaemonSessionInfo,
  type TerminalEvent,
  type TerminalKillBatchResult,
  type TerminalKillItemResult,
  type TerminalStart,
} from "@haoagent/shared";
import {
  BoundedTerminalBuffer,
  DEFAULT_SNAPSHOT_TTL_MS,
  isSnapshotExpired,
  redactSensitiveTerminalOutput,
} from "./terminal-redaction.js";
import {
  evaluatePtyKill,
  sanitizePtyError,
  terminatePtyProcessTree,
  validateKillRequest,
} from "./terminal-pty-safety.js";

export type DaemonStartPayload = TerminalStart & {
  spawnFile?: string;
  spawnArgs?: string[];
  runAsNode?: boolean;
  gitBash?: string;
  powershellExe?: string;
  maxTerminals?: number;
  historyDir?: string;
  bundledNodeDir?: string;
  managedNpmPrefix?: string;
};

export type DaemonClientRequest =
  | { reqId: string; type: "auth"; token: string }
  | { reqId: string; type: "ping" }
  | { reqId: string; type: "list" }
  | { reqId: string; type: "start"; options: DaemonStartPayload }
  | { reqId: string; type: "attach"; id: string; cols: number; rows: number }
  | { reqId: string; type: "detach"; id?: string }
  | { reqId: string; type: "action"; id: string; action: TerminalAction }
  | { reqId: string; type: "clear_buffer"; id?: string }
  | {
      reqId: string;
      type: "kill_sessions";
      ids: string[];
      requireIdle?: boolean;
      force?: boolean;
      expectedStartedAt?: Record<string, number>;
      claimedIds?: string[];
      attachedIds?: string[];
    }
  | { reqId: string; type: "shutdown_all" };

export type DaemonServerMessage =
  | { type: "response"; reqId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "event"; id: string; event: TerminalEvent };

interface PersistedSnapshotRecord {
  id: string;
  cwd: string;
  shell: TerminalStart["shell"];
  cols: number;
  rows: number;
  exitCode: number;
  error?: string;
  snapshot: string;
  truncated: boolean;
  updatedAt: number;
  exitedAt: number;
  agentLaunch?: TerminalStart["agentLaunch"];
}

interface ManagedSession {
  id: string;
  cwd: string;
  shell: TerminalStart["shell"];
  cols: number;
  rows: number;
  agentLaunch?: TerminalStart["agentLaunch"];
  pty?: IPty;
  pid?: number;
  status: "running" | "exited";
  exitCode?: number;
  error?: string;
  buffer: BoundedTerminalBuffer;
  attachedSockets: Set<net.Socket>;
  stopping: boolean;
  closedByUser: boolean;
  createdAt: number;
  updatedAt: number;
  exitedAt?: number;
}

const stateDir = process.env.HAOAGENT_PTY_STATE_DIR || "";
const pipePath = process.env.HAOAGENT_PTY_PIPE || "";
const authToken = process.env.HAOAGENT_PTY_TOKEN || "";
const snapshotTtlMs = Number(process.env.HAOAGENT_PTY_TTL_MS || DEFAULT_SNAPSHOT_TTL_MS) || DEFAULT_SNAPSHOT_TTL_MS;
const idleExitMs = Number(process.env.HAOAGENT_PTY_IDLE_EXIT_MS || 30_000) || 30_000;

if (!stateDir || !pipePath || !authToken) {
  process.exit(2);
}

const metaFile = path.join(stateDir, "terminal-daemon.json");
const snapshotFile = path.join(stateDir, "terminal-snapshots.json");

const sessions = new Map<string, ManagedSession>();
const authedSockets = new Set<net.Socket>();
let shuttingDown = false;
let idleTimer: NodeJS.Timeout | null = null;

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpFile, filePath);
}

function persistExitedSnapshots(): void {
  const now = Date.now();
  const records: PersistedSnapshotRecord[] = [];
  for (const s of sessions.values()) {
    if (s.closedByUser) continue;
    if (s.status !== "exited") continue;
    const stamp = s.exitedAt ?? s.updatedAt;
    if (isSnapshotExpired(stamp, now, snapshotTtlMs)) continue;
    records.push({
      id: s.id,
      cwd: s.cwd,
      shell: s.shell,
      cols: s.cols,
      rows: s.rows,
      exitCode: s.exitCode ?? 0,
      error: s.error,
      snapshot: redactSensitiveTerminalOutput(s.buffer.read()),
      truncated: s.buffer.isTruncated(),
      updatedAt: s.updatedAt,
      exitedAt: stamp,
      agentLaunch: s.agentLaunch,
    });
  }
  try {
    writeJsonAtomic(snapshotFile, { version: 1, savedAt: now, snapshots: records });
  } catch {
    // ignore disk errors
  }
}

function loadPersistedSnapshots(): void {
  try {
    if (!fs.existsSync(snapshotFile)) return;
    const parsed = JSON.parse(fs.readFileSync(snapshotFile, "utf8")) as {
      snapshots?: PersistedSnapshotRecord[];
    };
    const now = Date.now();
    for (const rec of parsed.snapshots ?? []) {
      if (!rec?.id || rec.shell === "ssh" || isSnapshotExpired(rec.exitedAt ?? rec.updatedAt, now, snapshotTtlMs)) continue;
      const buf = new BoundedTerminalBuffer();
      if (rec.snapshot) buf.append(rec.snapshot);
      sessions.set(rec.id, {
        id: rec.id,
        cwd: rec.cwd,
        shell: rec.shell,
        cols: rec.cols,
        rows: rec.rows,
        agentLaunch: rec.agentLaunch,
        status: "exited",
        exitCode: rec.exitCode,
        error: rec.error,
        buffer: buf,
        attachedSockets: new Set(),
        stopping: false,
        closedByUser: false,
        createdAt: rec.updatedAt,
        updatedAt: rec.updatedAt,
        exitedAt: rec.exitedAt,
      });
    }
  } catch {
    // fresh store
  }
}

function sendMsg(socket: net.Socket, msg: DaemonServerMessage): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(msg)}\n`);
  } catch {
    // ignore broken pipe
  }
}

function deriveAgentOwnership(s: ManagedSession): TerminalAgentOwnership {
  if (s.status !== "running") return "absent";
  return s.agentLaunch ? "present" : "absent";
}

function toSessionInfo(s: ManagedSession): TerminalDaemonSessionInfo {
  const attachedClientCount = s.attachedSockets.size;
  const agentOwnership = deriveAgentOwnership(s);
  const info: TerminalDaemonSessionInfo = {
    id: s.id,
    cwd: s.cwd,
    shell: s.shell,
    cols: s.cols,
    rows: s.rows,
    pid: s.status === "running" ? s.pid : undefined,
    status: s.status,
    exitCode: s.exitCode,
    error: s.error,
    bufferTruncated: s.buffer.isTruncated(),
    updatedAt: s.updatedAt,
    exitedAt: s.exitedAt,
    agentLaunch: s.agentLaunch,
    startedAt: s.createdAt,
    attachedClientCount,
    agentOwnership,
  };
  info.isOrphan = isOrphanPtySession(info);
  return info;
}

function getRegisteredPtyPids(): Set<number> {
  const pids = new Set<number>();
  for (const s of sessions.values()) {
    if (s.status === "running" && typeof s.pid === "number" && Number.isInteger(s.pid) && s.pid > 0) {
      pids.add(s.pid);
    }
  }
  return pids;
}

async function killSessionsBatch(req: {
  ids: string[];
  requireIdle?: boolean;
  force?: boolean;
  expectedStartedAt?: Record<string, number>;
  claimedIds?: string[];
  attachedIds?: string[];
}): Promise<TerminalKillBatchResult> {
  const validated = validateKillRequest(req);
  if (!validated) {
    throw new Error(dtCurrent("terminal.daemonOpFailed"));
  }
  const claimedSet = new Set(Array.isArray(req.claimedIds) ? req.claimedIds : []);
  const attachedSet = new Set(Array.isArray(req.attachedIds) ? req.attachedIds : []);
  const results: TerminalKillItemResult[] = [];
  let stateChanged = false;

  for (const id of validated.ids) {
    const s = sessions.get(id);
    if (!s || s.closedByUser) {
      results.push({ id, outcome: "already_exited" });
      continue;
    }
    const agentOwnership: TerminalAgentOwnership =
      s.status === "running" && (claimedSet.has(id) || s.agentLaunch) ? "present" : "absent";
    const attachedClientCount = Math.max(s.attachedSockets.size, attachedSet.has(id) ? 1 : 0);
    const decision = evaluatePtyKill(
      {
        id: s.id,
        status: s.status,
        pid: s.pid,
        attachedClientCount,
        agentOwnership,
        startedAt: s.createdAt,
      },
      {
        requireIdle: validated.requireIdle,
        force: validated.force,
        expectedStartedAt: validated.expectedStartedAt?.[id],
      }
    );
    if (!decision.allow) {
      results.push({
        id,
        outcome: decision.outcome,
        ...(decision.reason ? { reason: decision.reason } : {}),
        ...(s.pid !== undefined ? { pid: s.pid } : {}),
      });
      continue;
    }

    const targetPid = s.pid;
    if (s.status !== "running" || !s.pty) {
      s.closedByUser = true;
      if (sessions.get(id) === s) sessions.delete(id);
      stateChanged = true;
      results.push({ id, outcome: "already_exited", ...(targetPid !== undefined ? { pid: targetPid } : {}) });
      continue;
    }

    // Recompute live registered PIDs immediately before terminating this session.
    const registeredPids = getRegisteredPtyPids();
    s.closedByUser = true;
    s.stopping = true;
    const ptyRef = s.pty;
    const termRes = await terminatePtyProcessTree(targetPid, registeredPids, {
      ptyKill: () => {
        ptyRef.resume();
        ptyRef.kill();
      },
    });
    const sameInstance = sessions.get(id) === s;
    if (termRes.ok) {
      try {
        ptyRef.resume();
        ptyRef.kill();
      } catch {
        // PTY may already have exited via process tree termination.
      }
      s.status = "exited";
      s.exitCode = s.exitCode ?? -1;
      s.exitedAt = s.exitedAt ?? Date.now();
      s.updatedAt = s.exitedAt;
      s.pty = undefined;
      for (const viewer of s.attachedSockets) {
        sendMsg(viewer, { type: "event", id: s.id, event: { type: "exit", code: s.exitCode } });
      }
      s.attachedSockets.clear();
      if (sameInstance) sessions.delete(id);
      stateChanged = true;
      results.push({
        id,
        outcome: termRes.outcome,
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
      });
    } else {
      if (sameInstance && s.status === "running") {
        s.closedByUser = false;
        s.stopping = false;
      }
      results.push({
        id,
        outcome: termRes.outcome,
        ...(termRes.reason ? { reason: termRes.reason } : {}),
        ...(targetPid !== undefined ? { pid: targetPid } : {}),
        ...(termRes.error ? { error: termRes.error } : {}),
      });
    }
  }

  if (stateChanged) {
    persistExitedSnapshots();
    scheduleIdleCheck();
  }
  return summarizeKillResults(results);
}

function countRunning(): number {
  let n = 0;
  for (const s of sessions.values()) {
    if (s.status === "running") n += 1;
  }
  return n;
}

function scheduleIdleCheck(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (shuttingDown) return;
  if (authedSockets.size === 0 && countRunning() === 0) {
    idleTimer = setTimeout(() => {
      if (authedSockets.size === 0 && countRunning() === 0) {
        void shutdownDaemon();
      }
    }, idleExitMs);
    idleTimer.unref();
  }
}

function resolveDaemonWslExe(env: NodeJS.ProcessEnv): string {
  const candidates: string[] = [];
  for (const dir of (env.PATH || env.Path || "").split(";")) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (trimmed && path.isAbsolute(trimmed)) candidates.push(path.join(trimmed, "wsl.exe"));
  }
  if (env.SystemRoot) candidates.push(path.join(env.SystemRoot, "System32", "wsl.exe"));
  if (env.windir) candidates.push(path.join(env.windir, "System32", "wsl.exe"));
  if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wsl.exe"));
  for (const cand of candidates) {
    if (fs.statSync(cand, { throwIfNoEntry: false })?.isFile()) return cand;
  }
  return "wsl.exe";
}

function startSession(options: DaemonStartPayload, socket: net.Socket): void {
  const isWslDistro = options.shell === "wsl" && Boolean(options.wslDistro);
  if (options.shell === "ssh" || (options.hostId !== undefined && !isWslDistro)) throw new Error(dtCurrent("terminal.localDaemonNoRemote"));
  if (sessions.has(options.id) && sessions.get(options.id)!.status === "running") {
    throw new Error(dtCurrent("terminal.idExists"));
  }
  const maxAllowed = Math.max(4, Math.min(256, options.maxTerminals ?? 32));
  if (countRunning() >= maxAllowed) {
    throw new Error(dtCurrent("terminal.tooMany"));
  }

  let env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" } as NodeJS.ProcessEnv;
  for (const name of Object.keys(env)) {
    if (/^(ELECTRON_|HAOAGENT_|NODE_CHANNEL_|NODE_OPTIONS$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i.test(name)) {
      delete env[name];
    }
  }
  if (options.runAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  if (options.bundledNodeDir || options.managedNpmPrefix) {
    env = applyTerminalRuntimeEnv(env, {
      bundledNodeDir: options.bundledNodeDir,
      managedNpmPrefix: options.managedNpmPrefix,
    });
  }
  if (options.historyDir && process.platform !== "win32" && !options.spawnFile) {
    try {
      fs.mkdirSync(options.historyDir, { recursive: true });
      const wsHash = crypto.createHash("sha256").update(options.cwd).digest("hex").slice(0, 16);
      env.HISTFILE = path.join(options.historyDir, `hist-${wsHash}`);
    } catch {
      // Ignore shell history directory setup failures.
    }
  }

  const system = path.join(env.SystemRoot || "C:\\Windows", "System32");
  const file = options.spawnFile
    ? options.spawnFile
    : options.shell === "wsl"
      ? resolveDaemonWslExe(env)
      : options.shell === "git-bash"
        ? options.gitBash!
        : options.shell === "cmd"
          ? path.join(system, "cmd.exe")
          : options.shell === "powershell"
            ? (options.powershellExe || path.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"))
            : env.SHELL || "/bin/sh";

  if (!options.spawnFile && options.shell === "git-bash") env.CHERE_INVOKING = "1";
  const args = options.spawnFile
    ? (options.spawnArgs ?? [])
    : options.shell === "wsl"
      ? (options.wslDistro ? ["-d", options.wslDistro, "--cd", options.cwd] : ["--cd", options.cwd])
      : options.shell === "git-bash"
        ? ["--login", "-i"]
        : options.shell === "powershell"
          ? ["-NoLogo"]
          : options.shell === "cmd"
            ? ["/d"]
            : [];

  const spawnCwd = isWslDistro && process.platform === "win32" ? (env.SystemRoot || os.homedir()) : options.cwd;
  const ptyProc = spawn(file, args, {
    cwd: spawnCwd,
    cols: options.cols,
    rows: options.rows,
    env,
    name: env.TERM,
    useConptyDll: process.platform === "win32",
  });

  const now = Date.now();
  const session: ManagedSession = {
    id: options.id,
    cwd: options.cwd,
    shell: options.shell,
    cols: options.cols,
    rows: options.rows,
    agentLaunch: options.agentLaunch,
    pty: ptyProc,
    pid: ptyProc.pid,
    status: "running",
    buffer: new BoundedTerminalBuffer(),
    attachedSockets: new Set([socket]),
    stopping: false,
    closedByUser: false,
    createdAt: now,
    updatedAt: now,
  };
  sessions.set(options.id, session);
  scheduleIdleCheck();

  sendMsg(socket, { type: "event", id: session.id, event: { type: "ready", pid: ptyProc.pid } });

  ptyProc.onData((data) => {
    if (session.closedByUser) return;
    session.updatedAt = Date.now();
    session.buffer.append(data);
    for (const viewer of session.attachedSockets) {
      sendMsg(viewer, { type: "event", id: session.id, event: { type: "output", data } });
    }
  });

  ptyProc.onExit(({ exitCode }) => {
    session.status = "exited";
    session.exitCode = exitCode;
    session.exitedAt = Date.now();
    session.updatedAt = session.exitedAt;
    session.pty = undefined;

    if (session.closedByUser) {
      sessions.delete(session.id);
    }
    persistExitedSnapshots();

    for (const viewer of session.attachedSockets) {
      sendMsg(viewer, { type: "event", id: session.id, event: { type: "exit", code: exitCode } });
    }
    session.attachedSockets.clear();
    scheduleIdleCheck();
  });
}

function stopSession(id: string, byUser = true): void {
  const session = sessions.get(id);
  if (!session) return;
  if (byUser) session.closedByUser = true;
  if (session.status === "exited" || !session.pty) {
    if (byUser) {
      sessions.delete(id);
      persistExitedSnapshots();
    }
    scheduleIdleCheck();
    return;
  }
  if (session.stopping) return;
  session.stopping = true;
  try {
    session.pty.resume();
    session.pty.kill();
  } catch {
    session.status = "exited";
    session.exitCode = -1;
    session.pty = undefined;
    if (byUser) sessions.delete(id);
    persistExitedSnapshots();
  }
}

async function shutdownDaemon(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) clearTimeout(idleTimer);
  for (const s of [...sessions.values()]) {
    stopSession(s.id, true);
  }
  // Wait briefly for PTY handles to exit cleanly
  await new Promise((r) => setTimeout(r, 300));
  persistExitedSnapshots();
  try {
    if (fs.existsSync(metaFile)) {
      const cur = JSON.parse(fs.readFileSync(metaFile, "utf8")) as { pid?: number };
      if (cur.pid === process.pid) fs.unlinkSync(metaFile);
    }
  } catch {
    // ignore
  }
  try {
    server.close();
  } catch {
    // ignore
  }
  if (process.platform !== "win32" && fs.existsSync(pipePath)) {
    try { fs.unlinkSync(pipePath); } catch { /* ignore */ }
  }
  process.exit(0);
}

loadPersistedSnapshots();

if (process.platform !== "win32" && fs.existsSync(pipePath)) {
  try { fs.unlinkSync(pipePath); } catch { /* ignore */ }
}

const server = net.createServer((socket) => {
  let authed = false;
  let lineBuf = "";

  socket.on("data", (chunk) => {
    lineBuf += chunk.toString("utf8");
    let nl = lineBuf.indexOf("\n");
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      nl = lineBuf.indexOf("\n");
      if (!line) continue;

      let req: DaemonClientRequest;
      try {
        req = JSON.parse(line) as DaemonClientRequest;
      } catch {
        continue;
      }

      if (!authed) {
        if (req.type === "auth" && req.token === authToken) {
          authed = true;
          authedSockets.add(socket);
          scheduleIdleCheck();
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: { pid: process.pid } });
        } else {
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: false, error: "Unauthorized" });
          socket.destroy();
          return;
        }
        continue;
      }

      try {
        if (req.type === "ping") {
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: { pid: process.pid, running: countRunning() } });
        } else if (req.type === "list") {
          const now = Date.now();
          const list: TerminalDaemonSessionInfo[] = [];
          let expiredAny = false;
          for (const [id, s] of sessions.entries()) {
            if (s.status === "exited" && isSnapshotExpired(s.exitedAt ?? s.updatedAt, now, snapshotTtlMs)) {
              sessions.delete(id);
              expiredAny = true;
              continue;
            }
            list.push(toSessionInfo(s));
          }
          if (expiredAny) persistExitedSnapshots();
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: list });
        } else if (req.type === "start") {
          startSession(req.options, socket);
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true });
        } else if (req.type === "attach") {
          const s = sessions.get(req.id);
          if (!s || s.closedByUser) {
            const res: TerminalAttachResult = { found: false };
            sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: res });
          } else {
            if (s.status === "running" && s.pty) {
              s.attachedSockets.add(socket);
              if (req.cols >= 2 && req.rows >= 1) {
                s.cols = req.cols;
                s.rows = req.rows;
                try { s.pty.resize(req.cols, req.rows); } catch { /* ignore */ }
              }
            }
            const res: TerminalAttachResult = {
              found: true,
              status: s.status,
              pid: s.status === "running" ? s.pid : undefined,
              exitCode: s.exitCode,
              error: s.error,
              snapshot: s.buffer.read(),
              truncated: s.buffer.isTruncated(),
            };
            sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: res });
          }
        } else if (req.type === "detach") {
          if (req.id) {
            sessions.get(req.id)?.attachedSockets.delete(socket);
          } else {
            for (const s of sessions.values()) s.attachedSockets.delete(socket);
          }
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true });
        } else if (req.type === "action") {
          const s = sessions.get(req.id);
          if (req.action.type === "stop") {
            stopSession(req.id, true);
          } else if (s && s.status === "running" && s.pty) {
            if (req.action.type === "input") s.pty.write(req.action.data);
            else if (req.action.type === "resize") {
              s.cols = req.action.cols;
              s.rows = req.action.rows;
              s.pty.resize(req.action.cols, req.action.rows);
            }
          }
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true });
        } else if (req.type === "clear_buffer") {
          if (req.id) {
            const s = sessions.get(req.id);
            if (s) {
              s.buffer.clear();
              if (s.status === "exited") sessions.delete(req.id);
            }
          } else {
            for (const [id, s] of sessions.entries()) {
              s.buffer.clear();
              if (s.status === "exited") sessions.delete(id);
            }
          }
          persistExitedSnapshots();
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true });
        } else if (req.type === "kill_sessions") {
          void killSessionsBatch(req)
            .then((result) => {
              sendMsg(socket, { type: "response", reqId: req.reqId, ok: true, data: result });
            })
            .catch((err) => {
              sendMsg(socket, {
                type: "response",
                reqId: req.reqId,
                ok: false,
                error: sanitizePtyError(err),
              });
            });
        } else if (req.type === "shutdown_all") {
          sendMsg(socket, { type: "response", reqId: req.reqId, ok: true });
          void shutdownDaemon();
        }
      } catch (err) {
        sendMsg(socket, {
          type: "response",
          reqId: req.reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  socket.on("close", () => {
    authedSockets.delete(socket);
    for (const s of sessions.values()) {
      s.attachedSockets.delete(socket);
    }
    scheduleIdleCheck();
  });

  socket.on("error", () => {
    socket.destroy();
  });
});

server.listen(pipePath, () => {
  writeJsonAtomic(metaFile, {
    pid: process.pid,
    pipePath,
    token: authToken,
    startedAt: Date.now(),
  });
  scheduleIdleCheck();
});

server.on("error", () => {
  process.exit(1);
});

process.on("SIGTERM", () => { void shutdownDaemon(); });
process.on("SIGINT", () => { void shutdownDaemon(); });
