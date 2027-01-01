import os from "node:os";
import { CodedError } from "@haoagent/shared";

export const DEFAULT_MIN_CONCURRENT_TURNS = 6;
export const DEFAULT_MAX_CONCURRENT_TURNS_CAP = 12;
export const DEFAULT_MAX_QUEUED_TURNS = 32;
export const DEFAULT_TURN_QUEUE_TIMEOUT_MS = 60_000;
const PERF_WARN_INTERVAL_MS = 10_000;

export function resolveDefaultMaxConcurrentTurns(): number {
  const cpuCount = typeof os.cpus === "function" ? os.cpus().length : DEFAULT_MIN_CONCURRENT_TURNS;
  return Math.max(
    DEFAULT_MIN_CONCURRENT_TURNS,
    Math.min(DEFAULT_MAX_CONCURRENT_TURNS_CAP, cpuCount || DEFAULT_MIN_CONCURRENT_TURNS)
  );
}

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export interface TurnConcurrencyOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
}

export interface TurnConcurrencyMetrics {
  active: number;
  maxConcurrent: number;
  peakActive: number;
  queued: number;
  maxQueued: number;
  peakQueued: number;
  queueTimeoutMs: number;
  acquired: number;
  queuedTotal: number;
  rejected: number;
  timedOut: number;
  cancelledWhileQueued: number;
}

interface QueuedWaiter {
  grant: () => void;
  cleanup: () => void;
}

/**
 * Global admission controller for concurrent Agent turns.
 * Prevents unbounded child-process / memory / handle fan-out when many bots
 * or channels are triggered simultaneously.
 */
export class TurnConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly queueTimeoutMs: number;
  private active = 0;
  private peakActive = 0;
  private peakQueued = 0;
  private acquired = 0;
  private queuedTotal = 0;
  private rejected = 0;
  private timedOut = 0;
  private cancelledWhileQueued = 0;
  private lastWarnAtMs = 0;
  private readonly queue: QueuedWaiter[] = [];

  constructor(options: TurnConcurrencyOptions = {}) {
    this.maxConcurrent = Math.max(
      1,
      options.maxConcurrent ??
        readIntEnv("HAOAGENT_MAX_CONCURRENT_TURNS", resolveDefaultMaxConcurrentTurns(), 1, 64)
    );
    this.maxQueued = Math.max(
      0,
      options.maxQueued ?? readIntEnv("HAOAGENT_MAX_QUEUED_TURNS", DEFAULT_MAX_QUEUED_TURNS, 0, 512)
    );
    this.queueTimeoutMs = Math.max(
      0,
      options.queueTimeoutMs ??
        readIntEnv("HAOAGENT_TURN_QUEUE_TIMEOUT_MS", DEFAULT_TURN_QUEUE_TIMEOUT_MS, 0, 600_000)
    );
  }

  /**
   * Synchronous fast-path acquisition when a slot is immediately available,
   * avoiding an extra microtask hop on uncontended turns.
   */
  tryAcquire(): (() => void) | null {
    if (this.active >= this.maxConcurrent) return null;
    this.active += 1;
    this.acquired += 1;
    if (this.active > this.peakActive) this.peakActive = this.active;
    return this.createReleaser();
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Turn aborted before acquiring slot");
    }

    if (this.active < this.maxConcurrent) {
      this.active += 1;
      this.acquired += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
      return this.createReleaser();
    }

    if (this.queue.length >= this.maxQueued) {
      this.rejected += 1;
      this.warnRateLimited("turn rejected due to concurrency limit");
      throw new CodedError(
        "collab.turnConcurrencyLimit",
        {
          active: this.active,
          max: this.maxConcurrent,
          queued: this.queue.length,
        },
        429
      );
    }

    this.queuedTotal += 1;
    this.warnRateLimited("turn queued waiting for global slot");

    return await new Promise<() => void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        this.removeWaiter(waiter);
        this.cancelledWhileQueued += 1;
        reject(signal?.reason ?? new Error("Turn cancelled while queued"));
      };

      const waiter: QueuedWaiter = {
        cleanup: () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener("abort", onAbort);
        },
        grant: () => {
          if (settled) return;
          settled = true;
          waiter.cleanup();
          // Slot ownership is transferred directly from the releasing turn.
          this.acquired += 1;
          if (this.active > this.peakActive) this.peakActive = this.active;
          resolve(this.createReleaser());
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      if (this.queueTimeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          this.removeWaiter(waiter);
          this.timedOut += 1;
          reject(
            new CodedError(
              "collab.turnQueueTimeout",
              { timeoutMs: this.queueTimeoutMs },
              429
            )
          );
        }, this.queueTimeoutMs);
        timer.unref?.();
      }

      this.queue.push(waiter);
      if (this.queue.length > this.peakQueued) {
        this.peakQueued = this.queue.length;
      }
    });
  }

  private removeWaiter(waiter: QueuedWaiter): void {
    waiter.cleanup();
    const idx = this.queue.indexOf(waiter);
    if (idx !== -1) this.queue.splice(idx, 1);
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.grant();
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }

  private warnRateLimited(reason: string): void {
    const now = Date.now();
    if (now - this.lastWarnAtMs < PERF_WARN_INTERVAL_MS) return;
    this.lastWarnAtMs = now;
    console.warn(`[perf][turn-concurrency] ${reason}`, {
      active: this.active,
      maxConcurrent: this.maxConcurrent,
      queued: this.queue.length,
      maxQueued: this.maxQueued,
      rejected: this.rejected,
      timedOut: this.timedOut,
    });
  }

  getMetrics(): TurnConcurrencyMetrics {
    return {
      active: this.active,
      maxConcurrent: this.maxConcurrent,
      peakActive: this.peakActive,
      queued: this.queue.length,
      maxQueued: this.maxQueued,
      peakQueued: this.peakQueued,
      queueTimeoutMs: this.queueTimeoutMs,
      acquired: this.acquired,
      queuedTotal: this.queuedTotal,
      rejected: this.rejected,
      timedOut: this.timedOut,
      cancelledWhileQueued: this.cancelledWhileQueued,
    };
  }
}
