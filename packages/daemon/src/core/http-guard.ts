import type { IncomingMessage, ServerResponse } from "node:http";

export const DEFAULT_HTTP_MAX_ACTIVE = 64;
export const DEFAULT_HTTP_MAX_QUEUE = 128;
export const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_HTTP_LONG_REQUEST_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_HTTP_QUEUE_TIMEOUT_MS = 10_000;
const PERF_WARN_INTERVAL_MS = 10_000;

export type HttpRouteClass = "bypass" | "stream" | "long" | "normal";

export interface HttpGuardOptions {
  maxActive?: number;
  maxQueue?: number;
  requestTimeoutMs?: number;
  longRequestTimeoutMs?: number;
  queueTimeoutMs?: number;
  onOverload?: (res: ServerResponse, req: IncomingMessage) => void;
  onTimeout?: (res: ServerResponse, req: IncomingMessage, timeoutMs: number) => void;
}

export interface HttpGuardMetrics {
  active: number;
  maxActive: number;
  peakActive: number;
  queued: number;
  maxQueue: number;
  peakQueue: number;
  requestTimeoutMs: number;
  longRequestTimeoutMs: number;
  queueTimeoutMs: number;
  accepted: number;
  rejected: number;
  timedOut: number;
  queueTimedOut: number;
  completed: number;
  bypassed: number;
  streamed: number;
  lastDurationMs: number;
  maxDurationMs: number;
}

function readPositiveIntEnv(name: string, fallback: number, min = 1, max = 10_000_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function classifyHttpRoute(method: string | undefined, pathname: string): HttpRouteClass {
  const normalizedMethod = method?.toUpperCase();
  if (normalizedMethod === "OPTIONS") return "bypass";
  if (
    pathname === "/api/v1/health" ||
    pathname === "/api/v1/boot/status" ||
    pathname === "/api/v1/metrics"
  ) {
    return "bypass";
  }
  if (
    pathname === "/mcp" ||
    pathname === "/api/v1/git-hosts/github/login" ||
    /\/file\/(?:raw|download)$/.test(pathname)
  ) {
    return "stream";
  }
  if (
    /\/(?:upload|file-upload)$/.test(pathname) ||
    pathname.startsWith("/api/v1/runtimes/") ||
    pathname.startsWith("/api/v1/remote-hosts/") ||
    pathname.startsWith("/api/v1/agent-history/") ||
    pathname.startsWith("/api/v1/swarm/") ||
    /\/(?:git|github|code-host)(?:\/|$)/.test(pathname) ||
    /\/(?:checkpoints|side-chats|review-guide)(?:\/|$)/.test(pathname) ||
    pathname === "/api/v1/github-issue" ||
    pathname === "/api/v1/usage/scan" ||
    pathname === "/api/v1/ai-accounts/quota/refresh" ||
    /\/ai-accounts\/[^/]+\/quota$/.test(pathname)
  ) {
    return "long";
  }
  return "normal";
}

interface QueuedHttpEntry {
  start: () => void;
  cancel: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  onClose: () => void;
}

export class DaemonHttpGuard {
  private readonly maxActive: number;
  private readonly maxQueue: number;
  private readonly requestTimeoutMs: number;
  private readonly longRequestTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly onOverload?: (res: ServerResponse, req: IncomingMessage) => void;
  private readonly onTimeout?: (res: ServerResponse, req: IncomingMessage, timeoutMs: number) => void;

  private active = 0;
  private peakActive = 0;
  private peakQueue = 0;
  private accepted = 0;
  private rejected = 0;
  private timedOut = 0;
  private queueTimedOut = 0;
  private completed = 0;
  private bypassed = 0;
  private streamed = 0;
  private lastDurationMs = 0;
  private maxDurationMs = 0;
  private lastWarnAtMs = 0;
  private readonly queue: QueuedHttpEntry[] = [];

  constructor(options: HttpGuardOptions = {}) {
    this.maxActive = Math.max(
      1,
      options.maxActive ?? readPositiveIntEnv("HAOAGENT_HTTP_MAX_ACTIVE", DEFAULT_HTTP_MAX_ACTIVE, 1, 1024)
    );
    this.maxQueue = Math.max(
      0,
      options.maxQueue ?? readPositiveIntEnv("HAOAGENT_HTTP_MAX_QUEUE", DEFAULT_HTTP_MAX_QUEUE, 0, 4096)
    );
    this.requestTimeoutMs = Math.max(
      0,
      options.requestTimeoutMs ??
        readPositiveIntEnv("HAOAGENT_HTTP_REQUEST_TIMEOUT_MS", DEFAULT_HTTP_REQUEST_TIMEOUT_MS, 0, 600_000)
    );
    this.longRequestTimeoutMs = Math.max(
      0,
      options.longRequestTimeoutMs ??
        readPositiveIntEnv(
          "HAOAGENT_HTTP_LONG_REQUEST_TIMEOUT_MS",
          DEFAULT_HTTP_LONG_REQUEST_TIMEOUT_MS,
          0,
          3_600_000
        )
    );
    this.queueTimeoutMs = Math.max(
      0,
      options.queueTimeoutMs ??
        readPositiveIntEnv("HAOAGENT_HTTP_QUEUE_TIMEOUT_MS", DEFAULT_HTTP_QUEUE_TIMEOUT_MS, 0, 120_000)
    );
    this.onOverload = options.onOverload;
    this.onTimeout = options.onTimeout;
  }

  async run(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    handler: () => Promise<void>
  ): Promise<void> {
    const routeClass = classifyHttpRoute(req.method, pathname);
    if (routeClass === "bypass") {
      this.bypassed += 1;
      await handler();
      return;
    }
    if (routeClass === "stream") {
      this.streamed += 1;
      await handler();
      return;
    }

    const timeoutMs = routeClass === "long" ? this.longRequestTimeoutMs : this.requestTimeoutMs;
    if (this.active < this.maxActive) {
      await this.execute(req, res, timeoutMs, handler);
      return;
    }

    if (this.queue.length >= this.maxQueue) {
      this.rejected += 1;
      this.warnRateLimited("HTTP request rejected due to overload", pathname);
      this.respondOverload(req, res);
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const entry: QueuedHttpEntry = {
        timer: null,
        onClose: () => {
          if (settled) return;
          settled = true;
          this.removeQueued(entry);
          resolve();
        },
        cancel: () => {
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
          }
          res.removeListener("close", entry.onClose);
        },
        start: () => {
          if (settled) return;
          settled = true;
          entry.cancel();
          void this.execute(req, res, timeoutMs, handler).finally(resolve);
        },
      };

      res.once("close", entry.onClose);
      if (this.queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.removeQueued(entry);
          this.queueTimedOut += 1;
          this.warnRateLimited("HTTP queued request timed out", pathname);
          this.respondOverload(req, res);
          resolve();
        }, this.queueTimeoutMs);
        entry.timer.unref?.();
      }

      this.queue.push(entry);
      if (this.queue.length > this.peakQueue) {
        this.peakQueue = this.queue.length;
      }
    });
  }

  private removeQueued(entry: QueuedHttpEntry): void {
    entry.cancel();
    const idx = this.queue.indexOf(entry);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  private async execute(
    req: IncomingMessage,
    res: ServerResponse,
    timeoutMs: number,
    handler: () => Promise<void>
  ): Promise<void> {
    this.active += 1;
    this.accepted += 1;
    if (this.active > this.peakActive) this.peakActive = this.active;
    const startedAt = Date.now();
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    let released = false;
    let timedOutHere = false;

    const release = () => {
      if (released) return;
      released = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      const durationMs = Math.max(0, Date.now() - startedAt);
      this.lastDurationMs = durationMs;
      if (durationMs > this.maxDurationMs) this.maxDurationMs = durationMs;
      this.completed += 1;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) {
        next.start();
      }
    };

    if (timeoutMs > 0) {
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        if (released || res.writableEnded || res.destroyed) return;
        timedOutHere = true;
        this.timedOut += 1;
        this.warnRateLimited(`HTTP request exceeded ${timeoutMs}ms deadline`, req.url || "/");
        if (!res.headersSent) {
          if (this.onTimeout) {
            this.onTimeout(res, req, timeoutMs);
          } else {
            res.writeHead(504, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ code: "server.requestTimeout", error: `Request timed out after ${timeoutMs}ms` }));
          }
        }
        release();
      }, timeoutMs);
      deadlineTimer.unref?.();
    }

    try {
      await handler();
    } finally {
      if (!timedOutHere) {
        release();
      }
    }
  }

  private respondOverload(req: IncomingMessage, res: ServerResponse): void {
    if (res.writableEnded || res.destroyed || res.headersSent) return;
    res.setHeader("Retry-After", "1");
    if (this.onOverload) {
      this.onOverload(res, req);
    } else {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: "server.overloaded", error: "Server is busy. Please try again shortly." }));
    }
  }

  private warnRateLimited(message: string, target: string): void {
    const now = Date.now();
    if (now - this.lastWarnAtMs < PERF_WARN_INTERVAL_MS) return;
    this.lastWarnAtMs = now;
    console.warn(`[perf][http-guard] ${message}`, {
      target: target.split("?")[0],
      active: this.active,
      maxActive: this.maxActive,
      queued: this.queue.length,
      maxQueue: this.maxQueue,
      rejected: this.rejected,
      timedOut: this.timedOut,
      queueTimedOut: this.queueTimedOut,
    });
  }

  getMetrics(): HttpGuardMetrics {
    return {
      active: this.active,
      maxActive: this.maxActive,
      peakActive: this.peakActive,
      queued: this.queue.length,
      maxQueue: this.maxQueue,
      peakQueue: this.peakQueue,
      requestTimeoutMs: this.requestTimeoutMs,
      longRequestTimeoutMs: this.longRequestTimeoutMs,
      queueTimeoutMs: this.queueTimeoutMs,
      accepted: this.accepted,
      rejected: this.rejected,
      timedOut: this.timedOut,
      queueTimedOut: this.queueTimedOut,
      completed: this.completed,
      bypassed: this.bypassed,
      streamed: this.streamed,
      lastDurationMs: this.lastDurationMs,
      maxDurationMs: this.maxDurationMs,
    };
  }
}
