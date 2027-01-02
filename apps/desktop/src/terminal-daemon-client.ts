import { dtCurrent } from "./desktop-locale.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  summarizeKillResults,
  type TerminalAction,
  type TerminalAttachResult,
  type TerminalDaemonSessionInfo,
  type TerminalEvent,
  type TerminalKillBatchResult,
  type TerminalKillRequest,
} from "@haoagent/shared";
import type { DaemonClientRequest, DaemonServerMessage, DaemonStartPayload } from "./terminal-daemon.js";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type DaemonClientPayload = DistributiveOmit<DaemonClientRequest, "reqId">;

interface DaemonMetaFile {
  pid: number;
  pipePath: string;
  token: string;
  startedAt: number;
}

export interface TerminalDaemonClientOptions {
  stateDir: string;
  daemonPath?: string;
  snapshotTtlMs?: number;
  idleExitMs?: number;
  onEvent: (id: string, event: TerminalEvent) => void;
  onDisconnect: (reason: string) => void;
}

export function buildPipePath(stateDir: string): string {
  const hash = crypto.createHash("sha256").update(path.resolve(stateDir).toLowerCase()).digest("hex").slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\haoagent-pty-${hash}`;
  }
  return path.join(stateDir, `pty-daemon-${hash}.sock`);
}

export class TerminalDaemonClient {
  private socket: net.Socket | null = null;
  private socketIntentionalDisconnect = new WeakSet<net.Socket>();
  private connecting: Promise<void> | null = null;
  private restarting: Promise<{ ok: boolean; pid?: number }> | null = null;
  private pending = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void; socket?: net.Socket }>();
  private lineBuf = "";
  private daemonPid = 0;
  private intentionalDisconnect = false;

  constructor(private readonly options: TerminalDaemonClientOptions) {}

  get pid(): number {
    return this.daemonPid;
  }

  private metaPath(): string {
    return path.join(this.options.stateDir, "terminal-daemon.json");
  }

  private readMeta(): DaemonMetaFile | null {
    try {
      const raw = fs.readFileSync(this.metaPath(), "utf8");
      const parsed = JSON.parse(raw) as DaemonMetaFile;
      if (parsed?.pid && parsed.pipePath && parsed.token) return parsed;
    } catch {
      // missing or corrupt
    }
    return null;
  }

  private async connectPipe(pipePath: string, token: string): Promise<net.Socket> {
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection(pipePath);
      const onErr = (err: Error) => {
        s.destroy();
        reject(err);
      };
      s.once("error", onErr);
      s.once("connect", () => {
        s.off("error", onErr);
        resolve(s);
      });
    });

    this.socket = socket;
    this.lineBuf = "";
    this.intentionalDisconnect = false;

    socket.on("data", (chunk) => {
      if (this.socket !== socket) return;
      this.lineBuf += chunk.toString("utf8");
      let nl = this.lineBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.lineBuf.slice(0, nl).trim();
        this.lineBuf = this.lineBuf.slice(nl + 1);
        nl = this.lineBuf.indexOf("\n");
        if (!line) continue;
        let msg: DaemonServerMessage;
        try {
          msg = JSON.parse(line) as DaemonServerMessage;
        } catch {
          continue;
        }
        if (msg.type === "event") {
          this.options.onEvent(msg.id, msg.event);
        } else if (msg.type === "response") {
          const waiter = this.pending.get(msg.reqId);
          if (waiter) {
            this.pending.delete(msg.reqId);
            if (msg.ok) waiter.resolve(msg.data);
            else waiter.reject(new Error(msg.error || dtCurrent("terminal.daemonOpFailed")));
          }
        }
      }
    });

    socket.on("close", () => {
      const wasIntentional =
        this.socketIntentionalDisconnect.has(socket) ||
        (this.socket === socket && this.intentionalDisconnect);
      this.rejectPendingForSocket(socket, new Error(dtCurrent("terminal.daemonDisconnected")));
      // Always ignore stale socket close events after a replacement socket has connected
      // so they cannot clear the new daemon's state or fire spurious disconnect notices.
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      this.daemonPid = 0;
      if (!wasIntentional) {
        this.options.onDisconnect(dtCurrent("terminal.daemonReadOnly"));
      }
    });

    socket.on("error", () => {
      socket.destroy();
    });

    const authData = (await this.sendRaw({ reqId: crypto.randomUUID(), type: "auth", token })) as { pid?: number };
    this.daemonPid = authData?.pid ?? 0;
    return socket;
  }

  async ensureConnected(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      // 1. Try attaching to an already-running detached PTY daemon!
      const existing = this.readMeta();
      if (existing) {
        try {
          await this.connectPipe(existing.pipePath, existing.token);
          return;
        } catch {
          // Stale daemon metadata; spawn a fresh detached daemon below.
        }
      }

      // 2. Spawn detached independent PTY daemon process
      fs.mkdirSync(this.options.stateDir, { recursive: true });
      const pipePath = buildPipePath(this.options.stateDir);
      const token = crypto.randomBytes(24).toString("hex");
      const daemonScript =
        this.options.daemonPath || fileURLToPath(new URL("./terminal-daemon.js", import.meta.url));

      const child = spawn(process.execPath, [daemonScript], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          HAOAGENT_PTY_STATE_DIR: this.options.stateDir,
          HAOAGENT_PTY_PIPE: pipePath,
          HAOAGENT_PTY_TOKEN: token,
          ...(this.options.snapshotTtlMs ? { HAOAGENT_PTY_TTL_MS: String(this.options.snapshotTtlMs) } : {}),
          ...(this.options.idleExitMs ? { HAOAGENT_PTY_IDLE_EXIT_MS: String(this.options.idleExitMs) } : {}),
        },
      });
      child.unref();

      let lastErr: unknown;
      for (let attempt = 0; attempt < 40; attempt++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          await this.connectPipe(pipePath, token);
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      throw new Error(
        dtCurrent("terminal.daemonConnectFailed", { detail: lastErr instanceof Error ? lastErr.message : String(lastErr) })
      );
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  private rejectPendingForSocket(socket: net.Socket | null, err: Error): void {
    for (const [reqId, waiter] of this.pending.entries()) {
      if (!socket || waiter.socket === socket) {
        this.pending.delete(reqId);
        waiter.reject(err);
      }
    }
  }

  private sendRaw(req: DaemonClientRequest, targetSocket = this.socket): Promise<unknown> {
    if (!targetSocket || targetSocket.destroyed) {
      return Promise.reject(new Error(dtCurrent("terminal.daemonNotConnected")));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(req.reqId, { resolve, reject, socket: targetSocket });
      targetSocket.write(`${JSON.stringify(req)}\n`, (err) => {
        if (err) {
          this.pending.delete(req.reqId);
          reject(err);
        }
      });
    });
  }

  async request<T = void>(payload: DaemonClientPayload): Promise<T> {
    await this.ensureConnected();
    const req = { ...payload, reqId: crypto.randomUUID() } as DaemonClientRequest;
    return (await this.sendRaw(req)) as T;
  }

  async listSessions(): Promise<TerminalDaemonSessionInfo[]> {
    return this.request<TerminalDaemonSessionInfo[]>({ type: "list" });
  }

  async start(options: DaemonStartPayload): Promise<void> {
    await this.request({ type: "start", options });
  }

  async attach(id: string, cols: number, rows: number): Promise<TerminalAttachResult> {
    return this.request<TerminalAttachResult>({ type: "attach", id, cols, rows });
  }

  async detach(id?: string): Promise<void> {
    if (!this.socket || this.socket.destroyed) return;
    await this.sendRaw({ reqId: crypto.randomUUID(), type: "detach", id }).catch(() => {});
  }

  sendAction(id: string, action: TerminalAction): void {
    if (!this.socket || this.socket.destroyed) return;
    void this.sendRaw({ reqId: crypto.randomUUID(), type: "action", id, action }).catch(() => {});
  }

  async clearHistory(id?: string): Promise<void> {
    await this.request({ type: "clear_buffer", id });
  }

  async killSessions(
    request: TerminalKillRequest & { claimedIds?: string[]; attachedIds?: string[] }
  ): Promise<TerminalKillBatchResult> {
    if (request.ids.length === 0) {
      return summarizeKillResults([]);
    }
    if ((!this.socket || this.socket.destroyed) && !this.readMeta()) {
      return summarizeKillResults(
        request.ids.map((id) => ({ id, outcome: "already_exited" as const }))
      );
    }
    return this.request<TerminalKillBatchResult>({
      type: "kill_sessions",
      ids: request.ids,
      requireIdle: request.requireIdle,
      force: request.force,
      expectedStartedAt: request.expectedStartedAt,
      claimedIds: request.claimedIds,
      attachedIds: request.attachedIds,
    });
  }

  async disconnectOnly(): Promise<void> {
    this.intentionalDisconnect = true;
    const sock = this.socket;
    if (sock) this.socketIntentionalDisconnect.add(sock);
    await this.detach();
    if (sock && !sock.destroyed) {
      sock.end();
      sock.destroy();
    }
    if (sock) this.rejectPendingForSocket(sock, new Error(dtCurrent("terminal.daemonDisconnected")));
    if (this.socket === sock) {
      this.socket = null;
      this.daemonPid = 0;
    }
  }

  async shutdownAll(): Promise<void> {
    this.intentionalDisconnect = true;
    const sock = this.socket;
    if (sock) {
      this.socketIntentionalDisconnect.add(sock);
      if (!sock.destroyed) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.sendRaw({ reqId: crypto.randomUUID(), type: "shutdown_all" }, sock).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        sock.destroy();
      }
      this.rejectPendingForSocket(sock, new Error(dtCurrent("terminal.daemonDisconnected")));
    }
    if (this.socket === sock) {
      this.socket = null;
      this.daemonPid = 0;
    }
  }

  async restartDaemon(): Promise<{ ok: boolean; pid?: number }> {
    if (this.restarting) return this.restarting;
    this.restarting = this.doRestartDaemon().finally(() => {
      this.restarting = null;
    });
    return this.restarting;
  }

  private async doRestartDaemon(): Promise<{ ok: boolean; pid?: number }> {
    let oldPid = this.daemonPid;
    let waitForMetaExit = Boolean(this.socket && !this.socket.destroyed);
    if (!waitForMetaExit && oldPid === 0) {
      const existing = this.readMeta();
      if (existing) {
        oldPid = existing.pid;
        try {
          await this.connectPipe(existing.pipePath, existing.token);
          if (this.daemonPid > 0) oldPid = this.daemonPid;
          waitForMetaExit = true;
        } catch {
          // Existing meta file is stale; proceed to unlink and spawn a fresh daemon.
          waitForMetaExit = false;
        }
      }
    }
    await this.shutdownAll();
    // The dying daemon needs ~300ms of PTY cleanup before it unlinks the meta
    // file and closes the pipe. Waiting for the meta file to disappear avoids
    // reconnecting to (and then losing) the old daemon, which would surface a
    // spurious "daemon crashed" disconnect.
    const meta = this.metaPath();
    if (waitForMetaExit) {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (!fs.existsSync(meta)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (fs.existsSync(meta)) {
      try {
        const cur = JSON.parse(fs.readFileSync(meta, "utf8")) as { pid?: number };
        if (cur.pid && oldPid > 0 && cur.pid !== oldPid) {
          // A different daemon took over; leave it alone.
        } else {
          try { fs.unlinkSync(meta); } catch { /* stale file */ }
        }
      } catch {
        try { fs.unlinkSync(meta); } catch { /* stale file */ }
      }
    }
    await this.ensureConnected();
    return { ok: true, pid: this.daemonPid || undefined };
  }
}
