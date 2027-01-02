import os from "node:os";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

export type MemoryPressureLevel = "ok" | "elevated" | "high" | "critical";

export const DEFAULT_MEM_ELEVATED_MB = 512;
export const DEFAULT_MEM_HIGH_MB = 1024;
export const DEFAULT_MEM_CRITICAL_MB = 1536;
export const DEFAULT_EVENT_LOOP_WARN_MS = 100;
export const DEFAULT_EVENT_LOOP_CRITICAL_MS = 500;
export const DEFAULT_MEM_SAMPLE_INTERVAL_MS = 30_000;
export const DEFAULT_MEM_WARN_INTERVAL_MS = 30_000;

const MB = 1024 * 1024;
const NS_PER_MS = 1_000_000;

function clampPositiveInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function readPositiveIntEnv(name: string, fallback: number, min = 1, max = 10_000_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export interface MemoryThresholdsMb {
  elevatedMb: number;
  highMb: number;
  criticalMb: number;
  eventLoopWarnMs: number;
  eventLoopCriticalMs: number;
}

export interface DaemonMemorySnapshot {
  status: MemoryPressureLevel;
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
  rssPeakBytes: number;
  heapUsedPeakBytes: number;
  thresholdsMb: MemoryThresholdsMb;
  system: {
    totalBytes: number;
    freeBytes: number;
    usedRatio: number;
  };
  eventLoop: {
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
    meanMs: number;
  };
  warningsTotal: number;
  lastWarningAt: string | null;
  lastWarningReason: string | null;
}

export interface DaemonMemoryMonitorOptions {
  elevatedMb?: number;
  highMb?: number;
  criticalMb?: number;
  eventLoopWarnMs?: number;
  eventLoopCriticalMs?: number;
  sampleIntervalMs?: number;
  warnIntervalMs?: number;
  onWarn?: (message: string, snapshot: DaemonMemorySnapshot) => void;
  now?: () => number;
  readProcessMemory?: () => NodeJS.MemoryUsage;
  readSystemMemory?: () => { totalBytes: number; freeBytes: number };
}

export function classifyMemoryPressure(params: {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  systemTotalBytes: number;
  systemFreeBytes: number;
  eventLoopP99Ms: number;
  thresholds: MemoryThresholdsMb;
}): { level: MemoryPressureLevel; reasons: string[] } {
  const {
    rssBytes,
    heapUsedBytes,
    heapTotalBytes,
    systemTotalBytes,
    systemFreeBytes,
    eventLoopP99Ms,
    thresholds,
  } = params;
  const rssMb = rssBytes / MB;
  const heapRatio = heapTotalBytes > 0 ? heapUsedBytes / heapTotalBytes : 0;
  const freeRatio = systemTotalBytes > 0 ? systemFreeBytes / systemTotalBytes : 1;

  const reasons: string[] = [];
  let level: MemoryPressureLevel = "ok";

  const raise = (next: MemoryPressureLevel, reason: string) => {
    const rank: Record<MemoryPressureLevel, number> = { ok: 0, elevated: 1, high: 2, critical: 3 };
    if (rank[next] > rank[level]) level = next;
    reasons.push(reason);
  };

  if (rssMb >= thresholds.criticalMb) {
    raise("critical", `daemon_rss_${Math.round(rssMb)}MB>=${thresholds.criticalMb}MB`);
  } else if (rssMb >= thresholds.highMb) {
    raise("high", `daemon_rss_${Math.round(rssMb)}MB>=${thresholds.highMb}MB`);
  } else if (rssMb >= thresholds.elevatedMb) {
    raise("elevated", `daemon_rss_${Math.round(rssMb)}MB>=${thresholds.elevatedMb}MB`);
  }

  if (heapUsedBytes >= 256 * MB) {
    if (heapRatio >= 0.92) {
      raise("critical", `heap_ratio_${Math.round(heapRatio * 100)}%`);
    } else if (heapRatio >= 0.85) {
      raise("high", `heap_ratio_${Math.round(heapRatio * 100)}%`);
    }
  }

  if (systemTotalBytes > 0) {
    if (freeRatio <= 0.05) {
      raise("critical", `host_free_${Math.round(freeRatio * 100)}%`);
    } else if (freeRatio <= 0.10) {
      raise("high", `host_free_${Math.round(freeRatio * 100)}%`);
    }
  }

  if (eventLoopP99Ms >= thresholds.eventLoopCriticalMs) {
    raise("critical", `event_loop_p99_${Math.round(eventLoopP99Ms)}ms`);
  } else if (eventLoopP99Ms >= thresholds.eventLoopWarnMs) {
    raise("high", `event_loop_p99_${Math.round(eventLoopP99Ms)}ms`);
  }

  return { level, reasons };
}

function roundMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / NS_PER_MS) * 10) / 10;
}

/**
 * Lightweight, low-overhead Daemon memory and event-loop lag monitor.
 * Exposes structured snapshots for `/api/v1/metrics` and emits rate-limited
 * warnings when memory pressure or event-loop delay crosses thresholds.
 */
export class DaemonMemoryMonitor {
  private readonly thresholds: MemoryThresholdsMb;
  private readonly sampleIntervalMs: number;
  private readonly warnIntervalMs: number;
  private readonly onWarn: (message: string, snapshot: DaemonMemorySnapshot) => void;
  private readonly now: () => number;
  private readonly readProcessMemory: () => NodeJS.MemoryUsage;
  private readonly readSystemMemory: () => { totalBytes: number; freeBytes: number };

  private histogram: IntervalHistogram | null = null;
  private lastWindowEventLoop: DaemonMemorySnapshot["eventLoop"] | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private rssPeakBytes = 0;
  private heapUsedPeakBytes = 0;
  private warningsTotal = 0;
  private lastWarnAtMs = 0;
  private lastWarningAt: string | null = null;
  private lastWarningReason: string | null = null;

  constructor(options: DaemonMemoryMonitorOptions = {}) {
    const elevatedMb = clampPositiveInt(
      options.elevatedMb,
      readPositiveIntEnv("HAOAGENT_MEM_ELEVATED_MB", DEFAULT_MEM_ELEVATED_MB, 64, 65536),
      1,
      65536
    );
    const highMb = Math.max(
      elevatedMb,
      clampPositiveInt(
        options.highMb,
        readPositiveIntEnv("HAOAGENT_MEM_HIGH_MB", DEFAULT_MEM_HIGH_MB, 128, 65536),
        1,
        65536
      )
    );
    const criticalMb = Math.max(
      highMb,
      clampPositiveInt(
        options.criticalMb,
        readPositiveIntEnv("HAOAGENT_MEM_CRITICAL_MB", DEFAULT_MEM_CRITICAL_MB, 256, 131072),
        1,
        131072
      )
    );
    const eventLoopWarnMs = clampPositiveInt(
      options.eventLoopWarnMs,
      readPositiveIntEnv("HAOAGENT_EVENT_LOOP_WARN_MS", DEFAULT_EVENT_LOOP_WARN_MS, 20, 60_000),
      1,
      60_000
    );
    const eventLoopCriticalMs = Math.max(
      eventLoopWarnMs,
      clampPositiveInt(
        options.eventLoopCriticalMs,
        readPositiveIntEnv("HAOAGENT_EVENT_LOOP_CRITICAL_MS", DEFAULT_EVENT_LOOP_CRITICAL_MS, 50, 120_000),
        1,
        120_000
      )
    );

    this.thresholds = {
      elevatedMb,
      highMb,
      criticalMb,
      eventLoopWarnMs,
      eventLoopCriticalMs,
    };
    this.sampleIntervalMs = clampPositiveInt(
      options.sampleIntervalMs,
      readPositiveIntEnv("HAOAGENT_MEM_SAMPLE_INTERVAL_MS", DEFAULT_MEM_SAMPLE_INTERVAL_MS, 1000, 600_000),
      50,
      600_000
    );
    this.warnIntervalMs = clampPositiveInt(
      options.warnIntervalMs,
      readPositiveIntEnv("HAOAGENT_MEM_WARN_INTERVAL_MS", DEFAULT_MEM_WARN_INTERVAL_MS, 1000, 3_600_000),
      50,
      3_600_000
    );
    this.onWarn =
      options.onWarn ??
      ((message) => {
        console.warn(message);
      });
    this.now = options.now ?? (() => Date.now());
    this.readProcessMemory = options.readProcessMemory ?? (() => process.memoryUsage());
    this.readSystemMemory =
      options.readSystemMemory ??
      (() => ({
        totalBytes: os.totalmem(),
        freeBytes: os.freemem(),
      }));
  }

  start(): void {
    if (this.histogram || this.timer) return;
    try {
      this.histogram = monitorEventLoopDelay({ resolution: 20 });
      this.histogram.enable();
    } catch {
      this.histogram = null;
    }
    try {
      this.check();
    } catch {
      // Never crash the daemon from memory telemetry startup.
    }
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch {
        // Never crash the daemon from periodic memory telemetry.
      }
    }, this.sampleIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.histogram) {
      try {
        this.histogram.disable();
      } catch {
        // best effort
      }
      this.histogram = null;
    }
    this.lastWindowEventLoop = null;
  }

  private readEventLoopMetrics(): DaemonMemorySnapshot["eventLoop"] {
    if (!this.histogram) {
      return { p50Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
    }
    if (this.histogram.count < 5) {
      if (this.lastWindowEventLoop) return { ...this.lastWindowEventLoop };
      if (this.histogram.count === 0) return { p50Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
    }
    return {
      p50Ms: roundMs(this.histogram.percentile(50)),
      p99Ms: roundMs(this.histogram.percentile(99)),
      maxMs: roundMs(this.histogram.max),
      meanMs: roundMs(this.histogram.mean),
    };
  }

  private resetHistogramWindow(currentEventLoop: DaemonMemorySnapshot["eventLoop"]): void {
    if (!this.histogram) return;
    if (this.histogram.count > 0) {
      this.lastWindowEventLoop = { ...currentEventLoop };
    }
    try {
      this.histogram.reset();
    } catch {
      // ignore
    }
  }

  private sampleInternal(): { snapshot: DaemonMemorySnapshot; reasons: string[] } {
    const mem = this.readProcessMemory();
    const sys = this.readSystemMemory();
    const arrayBuffersBytes = Number.isFinite(mem.arrayBuffers) ? mem.arrayBuffers : 0;

    if (mem.rss > this.rssPeakBytes) this.rssPeakBytes = mem.rss;
    if (mem.heapUsed > this.heapUsedPeakBytes) this.heapUsedPeakBytes = mem.heapUsed;

    const eventLoop = this.readEventLoopMetrics();

    const totalBytes = Math.max(0, sys.totalBytes);
    const freeBytes = Math.max(0, Math.min(totalBytes || sys.freeBytes, sys.freeBytes));
    const usedRatio = totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 1000 : 0;

    const { level, reasons } = classifyMemoryPressure({
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      systemTotalBytes: totalBytes,
      systemFreeBytes: freeBytes,
      eventLoopP99Ms: eventLoop.p99Ms,
      thresholds: this.thresholds,
    });

    return {
      reasons,
      snapshot: {
        status: level,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        arrayBuffersBytes,
        rssPeakBytes: this.rssPeakBytes,
        heapUsedPeakBytes: this.heapUsedPeakBytes,
        thresholdsMb: { ...this.thresholds },
        system: {
          totalBytes,
          freeBytes,
          usedRatio,
        },
        eventLoop,
        warningsTotal: this.warningsTotal,
        lastWarningAt: this.lastWarningAt,
        lastWarningReason: this.lastWarningReason,
      },
    };
  }

  getSnapshot(): DaemonMemorySnapshot {
    return this.sampleInternal().snapshot;
  }

  check(): DaemonMemorySnapshot {
    const { snapshot: snap, reasons } = this.sampleInternal();
    const level = snap.status;

    if (level === "high" || level === "critical") {
      const nowMs = this.now();
      if (this.lastWarnAtMs === 0 || nowMs - this.lastWarnAtMs >= this.warnIntervalMs) {
        const reason = reasons.join(", ");
        this.lastWarnAtMs = nowMs;
        this.warningsTotal += 1;
        this.lastWarningAt = new Date(nowMs).toISOString();
        this.lastWarningReason = reason;
        const updated: DaemonMemorySnapshot = {
          ...snap,
          warningsTotal: this.warningsTotal,
          lastWarningAt: this.lastWarningAt,
          lastWarningReason: this.lastWarningReason,
        };
        try {
          this.onWarn(
            `[haoAgent Daemon][memory] pressure=${level} reasons=${reason} ` +
              `rss=${Math.round(snap.rssBytes / MB)}MB heap=${Math.round(snap.heapUsedBytes / MB)}/${Math.round(snap.heapTotalBytes / MB)}MB ` +
              `el_p99=${snap.eventLoop.p99Ms}ms host_free=${Math.round(snap.system.freeBytes / MB)}MB`,
            updated
          );
        } catch {
          // Never let warning callbacks break monitoring or crash the daemon.
        }
        // Reset histogram window after alerting so a past spike does not pin pressure forever.
        this.resetHistogramWindow(snap.eventLoop);
        return updated;
      }
    }
    if (this.histogram && this.histogram.count > 1000) {
      // Keep the rolling histogram fresh across both healthy and cooldown windows.
      this.resetHistogramWindow(snap.eventLoop);
    }
    return snap;
  }
}
