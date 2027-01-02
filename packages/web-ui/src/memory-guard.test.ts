import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateRendererMemory, startRendererMemoryMonitor } from "./memory-guard.js";

const MB = 1024 * 1024;

describe("renderer memory guard", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns unsupported snapshot when memory info is unavailable", () => {
    expect(evaluateRendererMemory(null)).toEqual({
      supported: false,
      level: "ok",
      usedMb: 0,
      totalMb: 0,
      limitMb: 0,
      limitRatio: 0,
    });
  });

  it("classifies ok, high, and critical heap usage", () => {
    expect(
      evaluateRendererMemory({
        usedJSHeapSize: 300 * MB,
        totalJSHeapSize: 500 * MB,
        jsHeapSizeLimit: 4000 * MB,
      }).level
    ).toBe("ok");

    expect(
      evaluateRendererMemory({
        usedJSHeapSize: 950 * MB,
        totalJSHeapSize: 1100 * MB,
        jsHeapSizeLimit: 4000 * MB,
      }).level
    ).toBe("high");

    expect(
      evaluateRendererMemory({
        usedJSHeapSize: 1250 * MB,
        totalJSHeapSize: 1400 * MB,
        jsHeapSizeLimit: 4000 * MB,
      }).level
    ).toBe("critical");

    expect(
      evaluateRendererMemory({
        usedJSHeapSize: 860 * MB,
        totalJSHeapSize: 900 * MB,
        jsHeapSizeLimit: 1000 * MB,
      }).level
    ).toBe("critical");
  });

  it("respects visibility and cooldown when notifying pressure", () => {
    vi.useFakeTimers();
    let visible = false;
    let nowMs = 1_000;
    const alerts: string[] = [];

    const stop = startRendererMemoryMonitor({
      intervalMs: 1_000,
      cooldownMs: 10_000,
      isVisible: () => visible,
      now: () => nowMs,
      readMemory: () => ({
        usedJSHeapSize: 1000 * MB,
        totalJSHeapSize: 1200 * MB,
        jsHeapSizeLimit: 4000 * MB,
      }),
      onPressure: (snap) => alerts.push(snap.level),
    });

    vi.advanceTimersByTime(2_000);
    expect(alerts).toEqual([]);

    visible = true;
    nowMs = 3_000;
    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high"]);

    // Still inside cooldown
    nowMs = 8_000;
    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high"]);

    // After cooldown
    nowMs = 15_000;
    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high", "high"]);

    stop();
    nowMs = 60_000;
    vi.advanceTimersByTime(2_000);
    expect(alerts).toEqual(["high", "high"]);
  });

  it("breaks cooldown when pressure escalates from high to critical and isolates callback errors", () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    let usedMb = 950;
    const alerts: string[] = [];

    const stop = startRendererMemoryMonitor({
      intervalMs: 1_000,
      cooldownMs: 600_000,
      isVisible: () => true,
      now: () => nowMs,
      readMemory: () => ({
        usedJSHeapSize: usedMb * MB,
        totalJSHeapSize: (usedMb + 100) * MB,
        jsHeapSizeLimit: 4000 * MB,
      }),
      onPressure: (snap) => {
        alerts.push(snap.level);
        if (alerts.length === 1) throw new Error("toast failure");
      },
    });

    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high"]);

    // Escalating from high -> critical notifies immediately despite cooldown.
    nowMs = 5_000;
    usedMb = 1300;
    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high", "critical"]);

    // Repeated critical stays within cooldown and does not spam.
    nowMs = 10_000;
    vi.advanceTimersByTime(1_000);
    expect(alerts).toEqual(["high", "critical"]);

    stop();
  });
});
