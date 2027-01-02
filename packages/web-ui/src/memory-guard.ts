export type RendererMemoryLevel = "ok" | "high" | "critical";

export interface ChromiumMemoryInfo {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

export interface RendererMemorySnapshot {
  supported: boolean;
  level: RendererMemoryLevel;
  usedMb: number;
  totalMb: number;
  limitMb: number;
  limitRatio: number;
}

export const DEFAULT_RENDERER_HIGH_MB = 900;
export const DEFAULT_RENDERER_CRITICAL_MB = 1200;
export const DEFAULT_RENDERER_CHECK_INTERVAL_MS = 60_000;
export const DEFAULT_RENDERER_COOLDOWN_MS = 10 * 60_000;

const MB = 1024 * 1024;

export function readChromiumMemory(): ChromiumMemoryInfo | null {
  if (typeof performance === "undefined") return null;
  const mem = (performance as unknown as { memory?: Partial<ChromiumMemoryInfo> }).memory;
  if (
    !mem ||
    typeof mem.usedJSHeapSize !== "number" ||
    !Number.isFinite(mem.usedJSHeapSize) ||
    mem.usedJSHeapSize < 0 ||
    typeof mem.totalJSHeapSize !== "number" ||
    !Number.isFinite(mem.totalJSHeapSize) ||
    mem.totalJSHeapSize < 0 ||
    typeof mem.jsHeapSizeLimit !== "number" ||
    !Number.isFinite(mem.jsHeapSizeLimit) ||
    mem.jsHeapSizeLimit < 0
  ) {
    return null;
  }
  return {
    usedJSHeapSize: mem.usedJSHeapSize,
    totalJSHeapSize: mem.totalJSHeapSize,
    jsHeapSizeLimit: mem.jsHeapSizeLimit,
  };
}

export function evaluateRendererMemory(
  info: ChromiumMemoryInfo | null,
  thresholds: { highMb?: number; criticalMb?: number } = {}
): RendererMemorySnapshot {
  if (!info) {
    return { supported: false, level: "ok", usedMb: 0, totalMb: 0, limitMb: 0, limitRatio: 0 };
  }
  const highMb = thresholds.highMb ?? DEFAULT_RENDERER_HIGH_MB;
  const criticalMb = thresholds.criticalMb ?? DEFAULT_RENDERER_CRITICAL_MB;
  const usedMb = Math.round(info.usedJSHeapSize / MB);
  const totalMb = Math.round(info.totalJSHeapSize / MB);
  const limitMb = Math.round(info.jsHeapSizeLimit / MB);
  const limitRatio = info.jsHeapSizeLimit > 0 ? info.usedJSHeapSize / info.jsHeapSizeLimit : 0;

  let level: RendererMemoryLevel = "ok";
  if (usedMb >= criticalMb || (info.jsHeapSizeLimit > 0 && limitRatio >= 0.85)) {
    level = "critical";
  } else if (usedMb >= highMb || (info.jsHeapSizeLimit > 0 && limitRatio >= 0.7)) {
    level = "high";
  }

  return {
    supported: true,
    level,
    usedMb,
    totalMb,
    limitMb,
    limitRatio: Math.round(limitRatio * 1000) / 1000,
  };
}

export interface RendererMemoryMonitorOptions {
  intervalMs?: number;
  cooldownMs?: number;
  highMb?: number;
  criticalMb?: number;
  readMemory?: () => ChromiumMemoryInfo | null;
  isVisible?: () => boolean;
  now?: () => number;
  onPressure: (snapshot: RendererMemorySnapshot) => void;
}

/**
 * Periodically inspects Chromium's `performance.memory` with zero HTTP traffic
 * and notifies the user (with cooldown) when heap pressure becomes high.
 */
export function startRendererMemoryMonitor(options: RendererMemoryMonitorOptions): () => void {
  const rawInterval = options.intervalMs ?? DEFAULT_RENDERER_CHECK_INTERVAL_MS;
  const intervalMs = Number.isFinite(rawInterval) && rawInterval > 0 ? Math.max(50, rawInterval) : DEFAULT_RENDERER_CHECK_INTERVAL_MS;
  const rawCooldown = options.cooldownMs ?? DEFAULT_RENDERER_COOLDOWN_MS;
  const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : DEFAULT_RENDERER_COOLDOWN_MS;
  const readMemory = options.readMemory ?? readChromiumMemory;
  const isVisible =
    options.isVisible ??
    (() => typeof document === "undefined" || document.visibilityState === "visible");
  const now = options.now ?? (() => Date.now());

  let lastNotifiedAt = 0;
  let lastNotifiedLevel: RendererMemoryLevel | null = null;

  const check = () => {
    if (!isVisible()) return;
    const snap = evaluateRendererMemory(readMemory(), {
      highMb: options.highMb,
      criticalMb: options.criticalMb,
    });
    if (!snap.supported || snap.level === "ok") {
      lastNotifiedLevel = null;
      return;
    }
    const t = now();
    const escalatedToCritical = snap.level === "critical" && lastNotifiedLevel === "high";
    if (!escalatedToCritical && lastNotifiedAt > 0 && t - lastNotifiedAt < cooldownMs) return;
    lastNotifiedAt = t;
    lastNotifiedLevel = snap.level;
    try {
      options.onPressure(snap);
    } catch {
      // Never break periodic monitoring on toast/UI callback errors.
    }
  };

  const timer = globalThis.setInterval(check, intervalMs);
  return () => {
    globalThis.clearInterval(timer);
  };
}
