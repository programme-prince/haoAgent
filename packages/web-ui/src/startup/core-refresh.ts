export const CORE_HYDRATION_DEADLINE_MS = 12_000;
export const CORE_REQUIRED_REQUEST_TIMEOUT_MS = 10_000;
export const CORE_OPTIONAL_REQUEST_TIMEOUT_MS = 6_000;
export const REFRESH_CORE_COALESCE_MS = 150;

export interface CoreRefreshMetrics {
  count: number;
  coalescedCount: number;
  abortedCount: number;
  timeoutCount: number;
  failureCount: number;
  lastDurationMs: number;
  maxDurationMs: number;
  inFlight: boolean;
  lastError: string | null;
}

export interface CoreRefreshRunOptions {
  /** Force aborting any in-flight round and start a fresh one (e.g. manual retry button). */
  abortPrevious?: boolean;
  /** Optional override for the per-round hard deadline in milliseconds. */
  deadlineMs?: number;
}

export interface CoreRefreshTaskContext {
  signal: AbortSignal;
  generation: number;
}

function createTimeoutError(deadlineMs: number): Error {
  const err = new Error(`Core hydration timed out after ${deadlineMs}ms`);
  err.name = "TimeoutError";
  return err;
}

function createAbortError(): Error {
  const err = new Error("Core hydration aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Coordinates `refreshCore()` calls with:
 * - Single-flight deduplication (overlapping calls reuse the active promise)
 * - Explicit abort on manual retry, forced refresh, or unmount
 * - Hard per-round deadline via both AbortController and Promise.race so a
 *   never-resolving fetch always settles into the retry/error path
 * - Trailing debounce/coalesce helper for bursty recovery events
 * - Lightweight runtime metrics for observability
 */
export class CoreRefreshCoordinator {
  private generation = 0;
  private activeController: AbortController | null = null;
  private activePromise: Promise<boolean> | null = null;
  private scheduledTimer: ReturnType<typeof setTimeout> | null = null;
  private count = 0;
  private coalescedCount = 0;
  private abortedCount = 0;
  private timeoutCount = 0;
  private failureCount = 0;
  private lastDurationMs = 0;
  private maxDurationMs = 0;
  private lastError: string | null = null;
  private cancelActiveFlight: (() => void) | null = null;

  constructor(private readonly defaultDeadlineMs = CORE_HYDRATION_DEADLINE_MS) {}

  get currentGeneration(): number {
    return this.generation;
  }

  get inFlight(): boolean {
    return this.activePromise !== null;
  }

  run(
    task: (ctx: CoreRefreshTaskContext) => Promise<boolean>,
    options: CoreRefreshRunOptions = {}
  ): Promise<boolean> {
    if (this.activePromise && !options.abortPrevious) {
      this.coalescedCount += 1;
      return this.activePromise;
    }

    if (this.activeController) {
      this.abortedCount += 1;
      this.activeController.abort(createAbortError());
      this.cancelActiveFlight?.();
      this.activeController = null;
      this.activePromise = null;
      this.cancelActiveFlight = null;
    }

    const gen = ++this.generation;
    const controller = new AbortController();
    this.activeController = controller;
    this.count += 1;
    const startedAt = Date.now();
    const deadlineMs = Math.max(1, options.deadlineMs ?? this.defaultDeadlineMs);

    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
    const clearDeadline = () => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };

    const deadlinePromise = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        if (this.generation === gen) {
          this.timeoutCount += 1;
        }
        const err = createTimeoutError(deadlineMs);
        controller.abort(err);
        reject(err);
      }, deadlineMs);
    });
    const cancellationPromise = new Promise<boolean>((resolve) => {
      this.cancelActiveFlight = () => resolve(false);
    });

    let taskPromise: Promise<boolean>;
    try {
      taskPromise = Promise.resolve(task({ signal: controller.signal, generation: gen }));
    } catch (err) {
      taskPromise = Promise.reject(err);
    }

    const promise = Promise.race([taskPromise, deadlinePromise, cancellationPromise])
      .catch((err) => {
        if (this.generation === gen) {
          this.failureCount += 1;
          this.lastError = err instanceof Error ? err.message : String(err);
        }
        throw err;
      })
      .finally(() => {
        clearDeadline();
        const durationMs = Math.max(0, Date.now() - startedAt);
        if (this.generation === gen) {
          this.lastDurationMs = durationMs;
          if (durationMs > this.maxDurationMs) this.maxDurationMs = durationMs;
          this.activeController = null;
          this.activePromise = null;
          this.cancelActiveFlight = null;
        }
      });

    this.activePromise = promise;
    return promise;
  }

  /**
   * Debounces and coalesces repeated triggers (e.g., WS reconnect, browser
   * `online` event, event-bus invalidations) into a single hydration call.
   */
  schedule(trigger: () => void, delayMs = REFRESH_CORE_COALESCE_MS): void {
    if (this.scheduledTimer !== null) {
      clearTimeout(this.scheduledTimer);
      this.coalescedCount += 1;
    }
    this.scheduledTimer = setTimeout(() => {
      this.scheduledTimer = null;
      trigger();
    }, Math.max(0, delayMs));
  }

  clearScheduled(): void {
    if (this.scheduledTimer !== null) {
      clearTimeout(this.scheduledTimer);
      this.scheduledTimer = null;
    }
  }

  abort(): void {
    this.clearScheduled();
    if (this.activeController) {
      this.abortedCount += 1;
      this.generation += 1;
      this.activeController.abort(createAbortError());
      this.cancelActiveFlight?.();
      this.activeController = null;
      this.activePromise = null;
      this.cancelActiveFlight = null;
    }
  }

  getMetrics(): CoreRefreshMetrics {
    return {
      count: this.count,
      coalescedCount: this.coalescedCount,
      abortedCount: this.abortedCount,
      timeoutCount: this.timeoutCount,
      failureCount: this.failureCount,
      lastDurationMs: this.lastDurationMs,
      maxDurationMs: this.maxDurationMs,
      inFlight: this.activePromise !== null,
      lastError: this.lastError,
    };
  }
}

/**
 * Runs a non-critical hydration request in isolation so a slow/failed secondary
 * fetch never blocks or rejects the startup boot gate.
 */
export async function settleOptionalCoreRequest<T>(
  run: () => Promise<T>,
  onError?: (error: unknown) => void
): Promise<boolean> {
  try {
    await run();
    return true;
  } catch (err) {
    onError?.(err);
    return false;
  }
}
