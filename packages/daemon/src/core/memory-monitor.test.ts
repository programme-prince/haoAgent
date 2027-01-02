import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonMemoryMonitor, classifyMemoryPressure } from "./memory-monitor.js";

const MB = 1024 * 1024;

describe("DaemonMemoryMonitor", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("classifies ok, elevated, high, and critical pressure levels", () => {
    const thresholds = {
      elevatedMb: 512,
      highMb: 1024,
      criticalMb: 1536,
      eventLoopWarnMs: 100,
      eventLoopCriticalMs: 500,
    };

    expect(
      classifyMemoryPressure({
        rssBytes: 200 * MB,
        heapUsedBytes: 100 * MB,
        heapTotalBytes: 200 * MB,
        systemTotalBytes: 16_000 * MB,
        systemFreeBytes: 8_000 * MB,
        eventLoopP99Ms: 20,
        thresholds,
      }).level
    ).toBe("ok");

    expect(
      classifyMemoryPressure({
        rssBytes: 600 * MB,
        heapUsedBytes: 120 * MB,
        heapTotalBytes: 250 * MB,
        systemTotalBytes: 16_000 * MB,
        systemFreeBytes: 8_000 * MB,
        eventLoopP99Ms: 25,
        thresholds,
      }).level
    ).toBe("elevated");

    expect(
      classifyMemoryPressure({
        rssBytes: 1100 * MB,
        heapUsedBytes: 400 * MB,
        heapTotalBytes: 600 * MB,
        systemTotalBytes: 16_000 * MB,
        systemFreeBytes: 8_000 * MB,
        eventLoopP99Ms: 25,
        thresholds,
      }).level
    ).toBe("high");

    expect(
      classifyMemoryPressure({
        rssBytes: 200 * MB,
        heapUsedBytes: 100 * MB,
        heapTotalBytes: 200 * MB,
        systemTotalBytes: 16_000 * MB,
        systemFreeBytes: 500 * MB,
        eventLoopP99Ms: 20,
        thresholds,
      }).level
    ).toBe("critical");

    expect(
      classifyMemoryPressure({
        rssBytes: 200 * MB,
        heapUsedBytes: 100 * MB,
        heapTotalBytes: 200 * MB,
        systemTotalBytes: 16_000 * MB,
        systemFreeBytes: 8_000 * MB,
        eventLoopP99Ms: 600,
        thresholds,
      }).level
    ).toBe("critical");
  });

  it("rate-limits warning emissions and tracks RSS/heap peaks", () => {
    let nowMs = 1_000;
    let rssMb = 1200;
    let heapUsedMb = 400;
    const warnings: string[] = [];

    const monitor = new DaemonMemoryMonitor({
      elevatedMb: 512,
      highMb: 1024,
      criticalMb: 1536,
      warnIntervalMs: 30_000,
      now: () => nowMs,
      readProcessMemory: () => ({
        rss: rssMb * MB,
        heapUsed: heapUsedMb * MB,
        heapTotal: 800 * MB,
        external: 10 * MB,
        arrayBuffers: 4 * MB,
      }),
      readSystemMemory: () => ({
        totalBytes: 16_000 * MB,
        freeBytes: 8_000 * MB,
      }),
      onWarn: (msg) => warnings.push(msg),
    });

    const s1 = monitor.check();
    expect(s1.status).toBe("high");
    expect(s1.warningsTotal).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("pressure=high");

    // Within cooldown: no second warning emitted, peak updated.
    nowMs = 10_000;
    rssMb = 1700;
    heapUsedMb = 500;
    const s2 = monitor.check();
    expect(s2.status).toBe("critical");
    expect(s2.warningsTotal).toBe(1);
    expect(s2.rssPeakBytes).toBe(1700 * MB);
    expect(s2.heapUsedPeakBytes).toBe(500 * MB);
    expect(warnings).toHaveLength(1);

    // After cooldown: emits again.
    nowMs = 31_000;
    const s3 = monitor.check();
    expect(s3.warningsTotal).toBe(2);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toContain("pressure=critical");

    monitor.stop();
  });

  it("starts and stops event-loop monitoring cleanly", () => {
    const monitor = new DaemonMemoryMonitor({ sampleIntervalMs: 60_000, onWarn: () => {} });
    monitor.start();
    const snap = monitor.getSnapshot();
    expect(snap.rssBytes).toBeGreaterThan(0);
    expect(snap.system.totalBytes).toBeGreaterThan(0);
    expect(snap.eventLoop.p99Ms).toBeGreaterThanOrEqual(0);
    monitor.stop();
    monitor.stop(); // idempotent
  });

  it("isolates throwing onWarn callbacks and clamps invalid intervals", () => {
    let calls = 0;
    const monitor = new DaemonMemoryMonitor({
      elevatedMb: 100,
      highMb: 200,
      criticalMb: 300,
      sampleIntervalMs: 0,
      warnIntervalMs: Number.NaN,
      readProcessMemory: () => ({
        rss: 400 * MB,
        heapUsed: 100 * MB,
        heapTotal: 200 * MB,
        external: 1 * MB,
        arrayBuffers: 1 * MB,
      }),
      readSystemMemory: () => ({
        totalBytes: 16_000 * MB,
        freeBytes: 8_000 * MB,
      }),
      onWarn: () => {
        calls += 1;
        throw new Error("sink unavailable");
      },
    });

    const snap = monitor.check();
    expect(calls).toBe(1);
    expect(snap.status).toBe("critical");
    expect(snap.warningsTotal).toBe(1);
    expect(snap.lastWarningReason).toContain("daemon_rss_400MB");
    monitor.stop();
  });
});
