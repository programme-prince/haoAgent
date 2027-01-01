import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STARTUP_ANIMATION_PREFERENCES,
  INTERACTIVE_RUNTIME_TYPES,
  normalizeStartupAnimationPreferences,
  type BootStatusResponse,
  type DesktopBootStagePayload,
} from "@haoagent/shared";
import {
  STARTUP_DAILY_SHOWN_KEY,
  STARTUP_PREFS_STORAGE_KEY,
  STARTUP_SESSION_SHOWN_KEY,
  _resetStartupPrefsCacheForTest,
  getLocalDayKey,
  readStartupPrefs,
  shouldPlayStartupAnimation,
  syncStartupPrefsFromServer,
  writeStartupPrefs,
} from "./prefs.js";
import {
  STARTUP_BROWSER_ERROR_TIMEOUT_MS,
  STARTUP_CORE_RETRY_MAX_ATTEMPTS,
  STARTUP_ORBIT_TIMINGS,
  STARTUP_SLOW_SUBTITLE_MS,
  computeBootProgressPercent,
  createInitialBootTelemetry,
  evaluateBootGate,
  evaluateOrbitPhase,
  getCoreBootRetryDelayMs,
  getOrbitEntryDurationMs,
  getOrbitScatterDurationMs,
  getOrbitSlotAngleDeg,
  mapBootRuntimeVisualState,
  markBootWarmupDone,
  mergeBootProgressEvent,
  mergeBootSnapshot,
  reconcilePolledDaemonStage,
  resolveCoreBootFailureAction,
  shouldMountAppOnBoot,
  shouldPollDesktopDaemonHealth,
  subscribeDesktopBootStage,
} from "./useBootProgress.js";

function createMemoryStorage(initial?: Record<string, string>): Storage {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("startup animation preferences", () => {
  afterEach(() => {
    _resetStartupPrefsCacheForTest();
    vi.unstubAllGlobals();
  });

  it("falls back to safe defaults (enabled, light theme, cold-start) and sanitizes invalid enums", () => {
    expect(normalizeStartupAnimationPreferences(undefined)).toEqual(
      DEFAULT_STARTUP_ANIMATION_PREFERENCES
    );
    expect(DEFAULT_STARTUP_ANIMATION_PREFERENCES.enabled).toBe(true);
    expect(DEFAULT_STARTUP_ANIMATION_PREFERENCES.theme).toBe("light");
    expect(DEFAULT_STARTUP_ANIMATION_PREFERENCES.frequency).toBe("cold-start");

    const cleaned = normalizeStartupAnimationPreferences({
      enabled: "yes",
      frequency: "invalid",
      style: "unknown",
      theme: "neon",
      speed: "warp",
      waitForRuntimes: false,
      allowSkip: "nope",
      sound: true,
    });
    expect(cleaned).toEqual({
      enabled: true,
      frequency: "cold-start",
      style: "atelier",
      theme: "light",
      speed: "normal",
      waitForRuntimes: false,
      allowSkip: true,
      sound: true,
    });
  });

  it("backfills local cache and desktop mirror from authoritative server settings", () => {
    const ls = createMemoryStorage();
    const syncPrefs = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {
      localStorage: ls,
      addEventListener: vi.fn(),
      __HAOAGENT_BOOT__: { syncPrefs },
    });

    writeStartupPrefs({ speed: "fast", sound: true });
    expect(readStartupPrefs().speed).toBe("fast");
    expect(JSON.parse(ls.getItem(STARTUP_PREFS_STORAGE_KEY)!).sound).toBe(true);

    const serverPrefs = {
      ...DEFAULT_STARTUP_ANIMATION_PREFERENCES,
      speed: "cinematic" as const,
      sound: false,
      theme: "dark" as const,
    };
    syncStartupPrefsFromServer(serverPrefs);

    expect(readStartupPrefs()).toEqual(serverPrefs);
    expect(JSON.parse(ls.getItem(STARTUP_PREFS_STORAGE_KEY)!)).toEqual(serverPrefs);
    expect(syncPrefs).toHaveBeenLastCalledWith(serverPrefs);
    const callCountAfterChange = syncPrefs.mock.calls.length;

    // Repeated authoritative sync with identical prefs must not trigger redundant IPC/disk writes.
    syncStartupPrefsFromServer(serverPrefs);
    expect(syncPrefs).toHaveBeenCalledTimes(callCountAfterChange);
  });

  it("mounts App instead of stranding on a blank screen when startup screen is skipped and daemon errors", () => {
    expect(
      shouldMountAppOnBoot({
        isDesktop: true,
        shouldPlay: false,
        daemonReady: false,
        daemonError: true,
        forceEnter: false,
      })
    ).toBe(true);
    expect(
      shouldMountAppOnBoot({
        isDesktop: true,
        shouldPlay: false,
        daemonReady: false,
        daemonError: false,
        forceEnter: false,
      })
    ).toBe(false);
    expect(
      shouldMountAppOnBoot({
        isDesktop: true,
        shouldPlay: true,
        daemonReady: false,
        daemonError: true,
        forceEnter: false,
      })
    ).toBe(false);
    expect(
      shouldMountAppOnBoot({
        isDesktop: true,
        shouldPlay: true,
        daemonReady: false,
        daemonError: true,
        forceEnter: true,
      })
    ).toBe(true);
  });
});

describe("shouldPlayStartupAnimation main vs child window matrix", () => {
  it("plays on desktop main window even when __HAOAGENT_WINDOW__ is present with empty channelId", () => {
    expect(
      shouldPlayStartupAnimation({
        boot: {
          isChildWindow: false,
          plan: "play",
          initialPrefs: DEFAULT_STARTUP_ANIMATION_PREFERENCES,
        },
        sessionWindow: { channelId: "" },
      })
    ).toBe(true);
  });

  it("never plays on detached child window (isChildWindow or non-empty channelId)", () => {
    expect(
      shouldPlayStartupAnimation({
        boot: {
          isChildWindow: true,
          plan: "play",
          initialPrefs: DEFAULT_STARTUP_ANIMATION_PREFERENCES,
        },
        sessionWindow: { channelId: "" },
      })
    ).toBe(false);

    expect(
      shouldPlayStartupAnimation({
        boot: {
          isChildWindow: false,
          plan: "play",
          initialPrefs: DEFAULT_STARTUP_ANIMATION_PREFERENCES,
        },
        sessionWindow: { channelId: "ch_detached_1" },
      })
    ).toBe(false);
  });

  it("never plays when disabled or when desktop main process returns plan=skip", () => {
    expect(
      shouldPlayStartupAnimation({
        boot: {
          isChildWindow: false,
          plan: "play",
          initialPrefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, enabled: false },
        },
      })
    ).toBe(false);

    expect(
      shouldPlayStartupAnimation({
        boot: {
          isChildWindow: false,
          plan: "skip",
          initialPrefs: DEFAULT_STARTUP_ANIMATION_PREFERENCES,
        },
      })
    ).toBe(false);
  });

  it("handles browser cold-start, daily, and every-load frequencies", () => {
    const today = new Date(2026, 11, 27, 10, 0, 0);
    const tomorrow = new Date(2026, 11, 28, 10, 0, 0);
    const emptySs = createMemoryStorage();
    const shownSs = createMemoryStorage({ [STARTUP_SESSION_SHOWN_KEY]: "1" });
    const todayLs = createMemoryStorage({ [STARTUP_DAILY_SHOWN_KEY]: getLocalDayKey(today) });

    expect(
      shouldPlayStartupAnimation({
        boot: undefined,
        sessionWindow: undefined,
        prefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, frequency: "cold-start" },
        sessionStorageRef: emptySs,
      })
    ).toBe(true);
    expect(
      shouldPlayStartupAnimation({
        boot: undefined,
        sessionWindow: undefined,
        prefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, frequency: "cold-start" },
        sessionStorageRef: shownSs,
      })
    ).toBe(false);

    expect(
      shouldPlayStartupAnimation({
        boot: undefined,
        sessionWindow: undefined,
        prefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, frequency: "daily" },
        localStorageRef: todayLs,
        now: today,
      })
    ).toBe(false);
    expect(
      shouldPlayStartupAnimation({
        boot: undefined,
        sessionWindow: undefined,
        prefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, frequency: "daily" },
        localStorageRef: todayLs,
        now: tomorrow,
      })
    ).toBe(true);

    expect(
      shouldPlayStartupAnimation({
        boot: undefined,
        sessionWindow: undefined,
        prefs: { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES, frequency: "every-load" },
        sessionStorageRef: shownSs,
        localStorageRef: todayLs,
        now: today,
      })
    ).toBe(true);
  });
});

describe("boot telemetry monotonic merge and progress", () => {
  it("keeps snapshot status when stale WS events arrive later", () => {
    const initial = createInitialBootTelemetry();
    expect(initial.runtimes).toHaveLength(INTERACTIVE_RUNTIME_TYPES.length);

    const snapshot: BootStatusResponse = {
      startedAt: 1000,
      daemonReady: true,
      runtimesWarmupStatus: "done",
      runtimes: INTERACTIVE_RUNTIME_TYPES.map((type, idx) => ({
        type,
        status: idx < 3 ? "available" : "unavailable",
        version: idx < 3 ? `1.${idx}.0` : undefined,
      })),
      summary: { total: INTERACTIVE_RUNTIME_TYPES.length, completed: INTERACTIVE_RUNTIME_TYPES.length, available: 3 },
    };

    const afterSnap = mergeBootSnapshot(initial, snapshot);
    expect(afterSnap.runtimesWarmupStatus).toBe("done");
    expect(afterSnap.summary.available).toBe(3);

    const staleEvent = mergeBootProgressEvent(afterSnap, {
      type: "boot.progress",
      runtimesWarmupStatus: "running",
      runtime: { type: INTERACTIVE_RUNTIME_TYPES[0]!, status: "checking" },
      summary: { total: INTERACTIVE_RUNTIME_TYPES.length, completed: 0, available: 0 },
    });
    expect(staleEvent.runtimesWarmupStatus).toBe("done");
    expect(staleEvent.runtimes[0]?.status).toBe("available");
    expect(staleEvent.runtimes[0]?.version).toBe("1.0.0");
    expect(staleEvent.summary.completed).toBe(INTERACTIVE_RUNTIME_TYPES.length);
  });

  it("computes progress weights accurately with and without waitForRuntimes", () => {
    expect(
      computeBootProgressPercent({
        daemonReady: true,
        coreLoaded: true,
        waitForRuntimes: true,
        summary: { total: 6, completed: 3, available: 2 },
      })
    ).toBe(78);

    expect(
      computeBootProgressPercent({
        daemonReady: true,
        coreLoaded: true,
        waitForRuntimes: false,
        summary: { total: 6, completed: 0, available: 0 },
      })
    ).toBe(100);

    expect(
      computeBootProgressPercent({
        daemonReady: true,
        coreLoaded: true,
        waitForRuntimes: true,
        summary: { total: 6, completed: 6, available: 5 },
        runtimesWarmupDone: true,
        appRuntimesLoaded: false,
      })
    ).toBe(99);
  });

  it("applies health results monotonically when markBootWarmupDone receives runtimes", () => {
    const initial = createInitialBootTelemetry();
    const updated = markBootWarmupDone(initial, [
      {
        type: INTERACTIVE_RUNTIME_TYPES[0]!,
        displayName: "First",
        description: "",
        available: true,
        version: "2.3.4",
        authStatus: "authenticated",
        models: [],
        isDebug: false,
      },
      {
        type: INTERACTIVE_RUNTIME_TYPES[1]!,
        displayName: "Second",
        description: "",
        available: false,
        models: [],
        isDebug: false,
      },
    ]);
    expect(updated.runtimesWarmupStatus).toBe("done");
    expect(updated.runtimes[0]).toMatchObject({
      type: INTERACTIVE_RUNTIME_TYPES[0],
      status: "available",
      version: "2.3.4",
      authStatus: "authenticated",
    });
    expect(updated.runtimes[1]).toMatchObject({
      type: INTERACTIVE_RUNTIME_TYPES[1],
      status: "unavailable",
    });
    expect(updated.summary.available).toBe(1);
    expect(updated.summary.completed).toBe(2);
  });
});

describe("boot gate evaluator (no slow_wait card)", () => {
  const base = {
    elapsedMs: 500,
    minDurationMs: 1500,
    daemonReady: true,
    coreLoaded: true,
    waitForRuntimes: true,
    runtimesWarmupDone: true,
    appRuntimesLoaded: true,
    orbitComplete: true,
    skipRequested: false,
    hasDaemonError: false,
    forceEnter: false,
    isDesktop: true,
  };

  it("waits for minDurationMs and orbitComplete even when everything is already ready", () => {
    expect(evaluateBootGate(base)).toBe("playing");
    expect(evaluateBootGate({ ...base, elapsedMs: 1500, orbitComplete: false })).toBe("playing");
    expect(evaluateBootGate({ ...base, elapsedMs: 1500, orbitComplete: true })).toBe("reveal");
  });

  it("stays playing past 8s without slow_wait while runtimes warmup or App runtime state is pending", () => {
    expect(
      evaluateBootGate({ ...base, elapsedMs: 2000, runtimesWarmupDone: false, appRuntimesLoaded: false })
    ).toBe("playing");
    expect(
      evaluateBootGate({ ...base, elapsedMs: 2000, runtimesWarmupDone: true, appRuntimesLoaded: false })
    ).toBe("playing");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: 2000,
        runtimesWarmupDone: false,
        appRuntimesLoaded: false,
        waitForRuntimes: false,
      })
    ).toBe("reveal");
    expect(
      evaluateBootGate({ ...base, elapsedMs: STARTUP_SLOW_SUBTITLE_MS, runtimesWarmupDone: false })
    ).toBe("playing");
    expect(
      evaluateBootGate({ ...base, elapsedMs: STARTUP_SLOW_SUBTITLE_MS + 10_000, appRuntimesLoaded: false })
    ).toBe("playing");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_SLOW_SUBTITLE_MS + 10_500,
        runtimesWarmupDone: true,
        appRuntimesLoaded: true,
      })
    ).toBe("reveal");
  });

  it("stays playing past 8s when waitForRuntimes is false but coreLoaded is still false", () => {
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_SLOW_SUBTITLE_MS,
        coreLoaded: false,
        waitForRuntimes: false,
      })
    ).toBe("playing");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_SLOW_SUBTITLE_MS + 1000,
        coreLoaded: true,
        waitForRuntimes: false,
        runtimesWarmupDone: false,
        appRuntimesLoaded: false,
      })
    ).toBe("reveal");
  });

  it("keeps desktop waiting past 8s when daemon is starting, while browser errors after 30s", () => {
    expect(
      evaluateBootGate({ ...base, elapsedMs: STARTUP_SLOW_SUBTITLE_MS, daemonReady: false, coreLoaded: false })
    ).toBe("playing");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_BROWSER_ERROR_TIMEOUT_MS,
        daemonReady: false,
        coreLoaded: false,
        isDesktop: true,
      })
    ).toBe("playing");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_BROWSER_ERROR_TIMEOUT_MS,
        daemonReady: false,
        coreLoaded: false,
        isDesktop: false,
      })
    ).toBe("error");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_BROWSER_ERROR_TIMEOUT_MS,
        daemonReady: true,
        coreLoaded: true,
        runtimesWarmupDone: false,
        isDesktop: false,
      })
    ).toBe("playing");
  });

  it("shows error when daemon_error is active and auto-recovers when daemonReady flips true", () => {
    expect(
      evaluateBootGate({ ...base, daemonReady: false, hasDaemonError: true })
    ).toBe("error");
    expect(
      evaluateBootGate({ ...base, elapsedMs: 1600, daemonReady: true, hasDaemonError: true })
    ).toBe("reveal");
  });

  it("allows immediate user skip/force-enter even when runtimes or orbit are still pending", () => {
    expect(
      evaluateBootGate({ ...base, skipRequested: true, coreLoaded: false })
    ).toBe("skip_waiting");
    expect(
      evaluateBootGate({
        ...base,
        skipRequested: true,
        daemonReady: true,
        coreLoaded: true,
        runtimesWarmupDone: false,
        appRuntimesLoaded: false,
        orbitComplete: false,
      })
    ).toBe("reveal_fast");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_SLOW_SUBTITLE_MS,
        daemonReady: true,
        coreLoaded: false,
        runtimesWarmupDone: false,
        appRuntimesLoaded: false,
        forceEnter: true,
      })
    ).toBe("reveal_fast");
    expect(
      evaluateBootGate({
        ...base,
        elapsedMs: STARTUP_BROWSER_ERROR_TIMEOUT_MS,
        skipRequested: true,
        daemonReady: false,
        coreLoaded: false,
        isDesktop: false,
      })
    ).toBe("error");
  });
});

describe("logo orbit choreography and visual state mapping", () => {
  it("maps boot runtime statuses to icon visual states without erroring on unavailable", () => {
    expect(mapBootRuntimeVisualState("pending")).toBe("idle");
    expect(mapBootRuntimeVisualState("checking")).toBe("probing");
    expect(mapBootRuntimeVisualState("available")).toBe("ready");
    expect(mapBootRuntimeVisualState("unavailable")).toBe("muted");
  });

  it("spaces 6 runtime logos evenly around the circle starting at 12 o'clock", () => {
    const angles = INTERACTIVE_RUNTIME_TYPES.map((_, idx) =>
      getOrbitSlotAngleDeg(idx, INTERACTIVE_RUNTIME_TYPES.length)
    );
    expect(angles).toEqual([-90, -30, 30, 90, 150, 210]);
  });

  it("keeps orbit timings ordered across speeds and within choreography bounds", () => {
    const { fast, normal, cinematic } = STARTUP_ORBIT_TIMINGS;
    for (const preset of [fast, normal, cinematic]) {
      expect(preset.entryStaggerMs).toBeGreaterThanOrEqual(120);
      expect(preset.entryStaggerMs).toBeLessThanOrEqual(180);
      expect(preset.minHoldMs).toBeGreaterThanOrEqual(400);
      expect(preset.minHoldMs).toBeLessThanOrEqual(600);
      expect(preset.scatterStaggerMs).toBeGreaterThanOrEqual(60);
      expect(preset.scatterStaggerMs).toBeLessThanOrEqual(80);
    }
    expect(getOrbitEntryDurationMs(fast)).toBeLessThan(getOrbitEntryDurationMs(normal));
    expect(getOrbitEntryDurationMs(normal)).toBeLessThan(getOrbitEntryDurationMs(cinematic));
  });

  it("holds the formed ring briefly even when probes complete instantaneously", () => {
    const timings = STARTUP_ORBIT_TIMINGS.normal;
    const entryTotal = getOrbitEntryDurationMs(timings);
    const scatterTotal = getOrbitScatterDurationMs(timings);

    expect(
      evaluateOrbitPhase({
        elapsedMs: entryTotal - 1,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: null,
      })
    ).toBe("entering");

    expect(
      evaluateOrbitPhase({
        elapsedMs: entryTotal + timings.minHoldMs - 1,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: null,
      })
    ).toBe("orbiting");

    const scatterStart = entryTotal + timings.minHoldMs;
    expect(
      evaluateOrbitPhase({
        elapsedMs: scatterStart,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: null,
      })
    ).toBe("scattering");

    expect(
      evaluateOrbitPhase({
        elapsedMs: scatterStart + scatterTotal - 1,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: scatterStart,
      })
    ).toBe("scattering");

    expect(
      evaluateOrbitPhase({
        elapsedMs: scatterStart + scatterTotal,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: scatterStart,
      })
    ).toBe("activated");
  });

  it("keeps orbiting on slow cold starts until readyToScatter flips true", () => {
    const timings = STARTUP_ORBIT_TIMINGS.normal;
    const scatterTotal = getOrbitScatterDurationMs(timings);

    expect(
      evaluateOrbitPhase({
        elapsedMs: 12_000,
        speed: "normal",
        readyToScatter: false,
        scatterStartedAtMs: null,
      })
    ).toBe("orbiting");

    expect(
      evaluateOrbitPhase({
        elapsedMs: 12_000,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: null,
      })
    ).toBe("scattering");

    expect(
      evaluateOrbitPhase({
        elapsedMs: 12_000 + scatterTotal,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: 12_000,
      })
    ).toBe("activated");
  });

  it("collapses entering/scattering when prefers-reduced-motion is enabled", () => {
    expect(
      evaluateOrbitPhase({
        elapsedMs: 100,
        speed: "normal",
        readyToScatter: false,
        scatterStartedAtMs: null,
        reducedMotion: true,
      })
    ).toBe("orbiting");

    expect(
      evaluateOrbitPhase({
        elapsedMs: 100,
        speed: "normal",
        readyToScatter: true,
        scatterStartedAtMs: null,
        reducedMotion: true,
      })
    ).toBe("activated");
  });
});

describe("subscribeDesktopBootStage ordering", () => {
  it("subscribes before getDaemonStage and ignores stale snapshot if live event arrived first", async () => {
    let listener: ((payload: DesktopBootStagePayload) => void) | null = null;
    let resolveSnapshot!: (payload: DesktopBootStagePayload) => void;
    const events: DesktopBootStagePayload[] = [];
    const boot = {
      onDaemonStage(cb: (payload: DesktopBootStagePayload) => void) {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      getDaemonStage() {
        return new Promise<DesktopBootStagePayload>((resolve) => {
          resolveSnapshot = resolve;
        });
      },
    };

    const unsub = subscribeDesktopBootStage(boot, (p) => events.push(p));
    expect(listener).not.toBeNull();

    // Live daemon_ready arrives before getDaemonStage() resolves.
    listener!({ stage: "daemon_ready", port: 18790, elapsedMs: 420 });
    resolveSnapshot({ stage: "daemon_spawning", startedAt: 1 });
    await Promise.resolve();
    await Promise.resolve();

    expect(events).toEqual([{ stage: "daemon_ready", port: 18790, elapsedMs: 420 }]);
    unsub();
    expect(listener).toBeNull();
  });
});

describe("core load error recovery and desktop health polling regressions", () => {
  it("surfaces error card when initial core hydration fails and auto-recovers once coreLoaded flips true", () => {
    const base = {
      elapsedMs: 1600,
      minDurationMs: 1500,
      daemonReady: true,
      coreLoaded: false,
      waitForRuntimes: true,
      runtimesWarmupDone: true,
      appRuntimesLoaded: true,
      orbitComplete: true,
      skipRequested: false,
      hasDaemonError: false,
      hasCoreError: true,
      forceEnter: false,
      isDesktop: true,
    };
    expect(evaluateBootGate(base)).toBe("error");
    expect(evaluateBootGate({ ...base, daemonReady: false })).toBe("playing");
    expect(evaluateBootGate({ ...base, skipRequested: true })).toBe("error");
    expect(evaluateBootGate({ ...base, coreLoaded: true })).toBe("reveal");
    expect(evaluateBootGate({ ...base, forceEnter: true })).toBe("reveal_fast");
  });

  it("handles core retry decisions without dropping manual retries into hidden backoff loops", () => {
    expect(
      resolveCoreBootFailureAction({
        attempt: 0,
        hasAppliedCore: false,
        isLatestSeq: true,
        isUnmounted: false,
      })
    ).toBe("retry");
    expect(
      resolveCoreBootFailureAction({
        attempt: STARTUP_CORE_RETRY_MAX_ATTEMPTS,
        hasAppliedCore: false,
        isLatestSeq: true,
        isUnmounted: false,
      })
    ).toBe("error");
    expect(
      resolveCoreBootFailureAction({
        attempt: 0,
        manualRetry: true,
        hasAppliedCore: false,
        isLatestSeq: true,
        isUnmounted: false,
      })
    ).toBe("error");
    expect(
      resolveCoreBootFailureAction({
        attempt: 0,
        manualRetry: true,
        hasAppliedCore: false,
        isLatestSeq: false,
        isUnmounted: false,
      })
    ).toBe("ignore");
    expect(
      resolveCoreBootFailureAction({
        attempt: 0,
        hasAppliedCore: true,
        isLatestSeq: true,
        isUnmounted: false,
      })
    ).toBe("ignore");
    expect(
      resolveCoreBootFailureAction({
        attempt: 0,
        hasAppliedCore: false,
        isLatestSeq: true,
        isUnmounted: true,
      })
    ).toBe("ignore");
  });

  it("prevents stale polled daemon snapshots from regressing daemon_ready", () => {
    const ready = { stage: "daemon_ready" as const, port: 18790, elapsedMs: 120 };
    const spawning = { stage: "daemon_spawning" as const, startedAt: 100 };
    const errored = {
      stage: "daemon_error" as const,
      code: "timeout" as const,
      message: "timed out",
    };

    expect(reconcilePolledDaemonStage(ready, spawning)).toBe(ready);
    expect(reconcilePolledDaemonStage(ready, errored)).toBe(ready);
    expect(reconcilePolledDaemonStage(spawning, { stage: "daemon_spawning", startedAt: 200 })).toBe(spawning);
    expect(reconcilePolledDaemonStage(spawning, errored)).toBe(errored);
    expect(reconcilePolledDaemonStage(spawning, ready)).toBe(ready);
  });

  it("defers overlapping core retries and keeps coreError visible during manual retry", () => {
    const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const mainSource = readFileSync(new URL("../main.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect(appSource).toMatch(/coreRetryPendingRef\.current = true/);
    expect(appSource).toMatch(/runRefreshCore\(false, \{ manualRetry: true \}\)/);
    expect(appSource).not.toMatch(/registerCoreRetry\?\.\(async \(\) => \{[\s\S]{0,160}onCoreError\?\.\(null\)/);
    expect(mainSource).toMatch(/reconcilePolledDaemonStage\(prev, snapshot\)/);
    expect(mainSource).not.toMatch(/if \(daemonReady && coreError && retryCoreRef\.current\) \{\s*setCoreError\(null\)/);
  });

  it("only runs renderer HTTP health polling on desktop during daemon_error, not daemon_spawning", () => {
    expect(shouldPollDesktopDaemonHealth("daemon_spawning")).toBe(false);
    expect(shouldPollDesktopDaemonHealth("daemon_ready")).toBe(false);
    expect(shouldPollDesktopDaemonHealth("daemon_error")).toBe(true);
  });

  it("computes bounded exponential backoff for transient initial refreshCore retries", () => {
    expect(STARTUP_CORE_RETRY_MAX_ATTEMPTS).toBeGreaterThanOrEqual(3);
    expect(getCoreBootRetryDelayMs(0)).toBe(500);
    expect(getCoreBootRetryDelayMs(1)).toBe(1000);
    expect(getCoreBootRetryDelayMs(2)).toBe(2000);
    expect(getCoreBootRetryDelayMs(3)).toBe(3000);
    expect(getCoreBootRetryDelayMs(8)).toBe(3000);
  });

  it("keeps showToastMsg memoized in App.tsx so desktop browser download listener effect never loops", () => {
    const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    expect(appSource).toMatch(/const showToastMsg = useCallback\(/);
  });
});
