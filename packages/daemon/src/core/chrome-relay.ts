import crypto from "node:crypto";
import type { ChromeRelayStatus } from "@haoagent/shared";

export type { ChromeRelayStatus };

export interface ChromeRelaySocket {
  send: (data: string) => void;
  close: () => void;
}

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_HEARTBEAT_TIMEOUT_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/**
 * Local WebSocket relay hub connecting the haoAgent Chrome MV3 extension so agents
 * can drive an isolated `"haoAgent"` tab group inside the user's real browser
 * across Windows, macOS, and Linux without decrypting cookies on disk.
 */
export class ChromeRelayHub {
  private token: string;
  private socket: ChromeRelaySocket | null = null;
  private connectedAt?: string;
  private lastHeartbeatAt = 0;
  private extensionVersion?: string;
  private tabGroupId?: number;
  private lastError?: string;
  private readonly pending = new Map<string, PendingCommand>();
  private readonly heartbeatTimeoutMs: number;
  private readonly now: () => number;

  constructor(options?: { token?: string; heartbeatTimeoutMs?: number; now?: () => number }) {
    this.token = options?.token?.trim() || crypto.randomBytes(24).toString("hex");
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  getToken(): string {
    return this.token;
  }

  rotateToken(nextToken?: string): string {
    this.token = nextToken?.trim() || crypto.randomBytes(24).toString("hex");
    if (this.socket) {
      const stale = this.socket;
      this.detach(stale);
      try {
        stale.close();
      } catch {
        // Ignore close errors.
      }
    }
    return this.token;
  }

  verifyToken(candidate: string | null | undefined): boolean {
    if (!candidate) return false;
    const a = Buffer.from(this.token, "utf8");
    const b = Buffer.from(candidate.trim(), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  attach(socket: ChromeRelaySocket, meta?: { extensionVersion?: string }): void {
    if (this.socket && this.socket !== socket) {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Chrome relay replaced by new connection"));
        this.pending.delete(id);
      }
      try {
        this.socket.close();
      } catch {
        // Ignore close errors on stale socket.
      }
    }
    this.socket = socket;
    this.connectedAt = new Date(this.now()).toISOString();
    this.lastHeartbeatAt = this.now();
    this.extensionVersion = meta?.extensionVersion;
    this.lastError = undefined;
  }

  detach(socket?: ChromeRelaySocket): void {
    if (socket && this.socket && this.socket !== socket) return;
    this.socket = null;
    this.connectedAt = undefined;
    this.lastHeartbeatAt = 0;
    this.tabGroupId = undefined;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Chrome relay disconnected"));
      this.pending.delete(id);
    }
  }

  isConnected(): boolean {
    if (!this.socket) return false;
    return this.now() - this.lastHeartbeatAt <= this.heartbeatTimeoutMs;
  }

  getStatus(extra?: { wsUrl?: string }): ChromeRelayStatus {
    const connected = this.isConnected();
    return {
      connected,
      ...(connected && this.connectedAt ? { connectedAt: this.connectedAt } : {}),
      ...(connected && this.lastHeartbeatAt ? { lastHeartbeatAt: this.lastHeartbeatAt } : {}),
      ...(connected && this.extensionVersion ? { extensionVersion: this.extensionVersion } : {}),
      ...(connected && this.tabGroupId !== undefined ? { tabGroupId: this.tabGroupId } : {}),
      ...(extra?.wsUrl ? { wsUrl: extra.wsUrl } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      this.lastHeartbeatAt = this.now();
      try {
        this.socket?.send(JSON.stringify({ type: "pong", at: this.now() }));
      } catch {
        // Ignore send errors on closing socket.
      }
      return;
    }
    if (msg.type === "hello") {
      this.lastHeartbeatAt = this.now();
      if (typeof msg.version === "string") this.extensionVersion = msg.version;
      if (typeof msg.tabGroupId === "number") this.tabGroupId = msg.tabGroupId;
      this.lastError = undefined;
      return;
    }
    if (msg.type === "result" && typeof msg.id === "string") {
      this.lastHeartbeatAt = this.now();
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (typeof msg.error === "string" && msg.error) {
        this.lastError = msg.error;
        pending.reject(new Error(msg.error));
      } else {
        this.lastError = undefined;
        pending.resolve(msg.result);
      }
    }
  }

  sendCommand(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
  ): Promise<unknown> {
    if (!this.isConnected() || !this.socket) {
      return Promise.reject(new Error("Chrome extension relay is not connected"));
    }
    const id = `cr_${crypto.randomBytes(6).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error(`Chrome relay command timed out: ${method}`);
        this.lastError = err.message;
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.send(JSON.stringify({ type: "command", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        const e = err instanceof Error ? err : new Error(String(err));
        this.lastError = e.message;
        reject(e);
      }
    });
  }
}
