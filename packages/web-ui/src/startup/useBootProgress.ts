import {
  INTERACTIVE_RUNTIME_TYPES,
  isInteractiveRuntimeType,
  type BootRuntimeProgressItem,
  type BootStatusResponse,
  type BootStatusSummary,
  type DesktopBootContext,
  type DesktopBootStagePayload,
  type RuntimeHealthInfo,
  type StartupAnimationSpeed,
  type WsServerEvent,
} from "@haoagent/shared";

export const STARTUP_SPEED_DURATIONS: Readonly<Record<StartupAnimationSpeed, number>> = {
  fast: 900,
  normal: 1500,
  cinematic: 2300,
};

export type OrbitAnimationPhase = "entering" | "orbiting" | "scattering" | "activated";

export interface OrbitPhaseTimings {
  entryStartMs: number;
  entryStaggerMs: number;
  entryItemMs: number;
  minHoldMs: number;
  scatterStaggerMs: number;
  scatterItemMs: number;
  scatterHoldMs: number;
}

export const STARTUP_ORBIT_TIMINGS: Readonly<Record<StartupAnimationSpeed, OrbitPhaseTimings>> = {
  fast: {
    entryStartMs: 100,
    entryStaggerMs: 120,
    entryItemMs: 440,
    minHoldMs: 400,
    scatterStaggerMs: 60,
    scatterItemMs: 380,
    scatterHoldMs: 100,
  },
  normal: {
    entryStartMs: 180,
    entryStaggerMs: 140,
    entryItemMs: 500,
    minHoldMs: 500,
    scatterStaggerMs: 70,
    scatterItemMs: 440,
    scatterHoldMs: 120,
  },
  cinematic: {
    entryStartMs: 240,
    entryStaggerMs: 170,
    entryItemMs: 560,
    minHoldMs: 600,
    scatterStaggerMs: 80,
    scatterItemMs: 480,
    scatterHoldMs: 160,
  },
};

export function getOrbitEntryDurationMs(
  timings: OrbitPhaseTimings,
  itemCount = INTERACTIVE_RUNTIME_TYPES.length
): number {
  const lastIndex = Math.max(0, itemCount - 1);
  return timings.entryStartMs + lastIndex * timings.entryStaggerMs + timings.entryItemMs;
}

export function getOrbitScatterDurationMs(
  timings: OrbitPhaseTimings,
  itemCount = INTERACTIVE_RUNTIME_TYPES.length
): number {
  const lastIndex = Math.max(0, itemCount - 1);
  return lastIndex * timings.scatterStaggerMs + timings.scatterItemMs + timings.scatterHoldMs;
}

export function getOrbitSlotAngleDeg(
  index: number,
  total = INTERACTIVE_RUNTIME_TYPES.length
): number {
  if (total <= 0) return -90;
  return -90 + (index * 360) / total;
}

export type OrbitRuntimeVisualState = "idle" | "probing" | "ready" | "muted";

export function mapBootRuntimeVisualState(
  status: BootRuntimeProgressItem["status"]
): OrbitRuntimeVisualState {
  switch (status) {
    case "checking":
      return "probing";
    case "available":
      return "ready";
    case "unavailable":
      return "muted";
    case "pending":
    default:
      return "idle";
  }
}

export function evaluateOrbitPhase(input: {
  elapsedMs: number;
  speed: StartupAnimationSpeed;
  readyToScatter: boolean;
  scatterStartedAtMs: number | null;
  reducedMotion?: boolean;
  itemCount?: number;
}): OrbitAnimationPhase {
  const {
    elapsedMs,
    speed,
    readyToScatter,
    scatterStartedAtMs,
    reducedMotion = false,
    itemCount,
  } = input;
  if (reducedMotion) {
    return readyToScatter ? "activated" : "orbiting";
  }
  const timings = STARTUP_ORBIT_TIMINGS[speed] ?? STARTUP_ORBIT_TIMINGS.normal;
  const entryTotalMs = getOrbitEntryDurationMs(timings, itemCount);
  const scatterTotalMs = getOrbitScatterDurationMs(timings, itemCount);

  if (scatterStartedAtMs !== null) {
    return elapsedMs - scatterStartedAtMs >= scatterTotalMs ? "activated" : "scattering";
  }
  if (elapsedMs < entryTotalMs) {
    return "entering";
  }
  if (readyToScatter && elapsedMs >= entryTotalMs + timings.minHoldMs) {
    return "scattering";
  }
  return "orbiting";
}

export const STARTUP_SLOW_SUBTITLE_MS = 8000;
export const STARTUP_BROWSER_ERROR_TIMEOUT_MS = 30000;
export const STARTUP_EXIT_LIGHT_MS = 320;
export const STARTUP_EXIT_DARK_MS = 420;
export const STARTUP_SKIP_EXIT_MS = 220;
export const STARTUP_HEALTH_POLL_MS = 400;
export const STARTUP_CORE_RETRY_MAX_ATTEMPTS = 4;

export function getCoreBootRetryDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.min(10, Math.floor(attempt)));
  return Math.min(3000, 500 * 2 ** safeAttempt);
}

export type CoreBootFailureAction = "ignore" | "retry" | "error";

export function resolveCoreBootFailureAction(input: {
  attempt: number;
  maxAttempts?: number;
  manualRetry?: boolean;
  hasAppliedCore: boolean;
  isLatestSeq: boolean;
  isUnmounted: boolean;
}): CoreBootFailureAction {
  if (input.isUnmounted || !input.isLatestSeq || input.hasAppliedCore) {
    return "ignore";
  }
  if (input.manualRetry) {
    return "error";
  }
  const maxAttempts = input.maxAttempts ?? STARTUP_CORE_RETRY_MAX_ATTEMPTS;
  return input.attempt < maxAttempts ? "retry" : "error";
}

export function reconcilePolledDaemonStage(
  prev: DesktopBootStagePayload,
  snapshot: DesktopBootStagePayload
): DesktopBootStagePayload {
  if (prev.stage === "daemon_ready" || prev.stage === snapshot.stage) {
    return prev;
  }
  return snapshot;
}

/**
 * During normal desktop `daemon_spawning`, the Electron main process already
 * polls `/api/v1/health` in Node and pushes `haoagent:boot-stage` via IPC.
 * Only fall back to renderer-side HTTP health polling when the desktop boot
 * stage is `daemon_error` so DevTools is not spammed with `ERR_CONNECTION_REFUSED`
 * during routine cold starts while external daemon recovery still works.
 */
export function shouldPollDesktopDaemonHealth(
  stage: DesktopBootStagePayload["stage"]
): boolean {
  return stage === "daemon_error";
}

export type BootProgressWsEvent = Extract<WsServerEvent, { type: "boot.progress" }>;

const STATUS_RANK: Readonly<Record<BootRuntimeProgressItem["status"], number>> = {
  pending: 0,
  checking: 1,
  available: 2,
  unavailable: 2,
};

const WARMUP_RANK: Readonly<Record<BootStatusResponse["runtimesWarmupStatus"], number>> = {
  idle: 0,
  running: 1,
  done: 2,
};

export interface BootTelemetryState {
  runtimesWarmupStatus: "idle" | "running" | "done";
  runtimes: BootRuntimeProgressItem[];
  summary: BootStatusSummary;
}

export function createInitialBootTelemetry(): BootTelemetryState {
  const runtimes: BootRuntimeProgressItem[] = INTERACTIVE_RUNTIME_TYPES.map((type) => ({
    type,
    status: "pending",
  }));
  return {
    runtimesWarmupStatus: "idle",
    runtimes,
    summary: computeBootSummary(runtimes),
  };
}

export function computeBootSummary(
  runtimes: readonly BootRuntimeProgressItem[]
): BootStatusSummary {
  let completed = 0;
  let available = 0;
  for (const item of runtimes) {
    if (item.status === "available" || item.status === "unavailable") {
      completed += 1;
      if (item.status === "available") available += 1;
    }
  }
  return {
    total: runtimes.length,
    completed,
    available,
  };
}

export function mergeBootRuntimeItem(
  current: BootRuntimeProgressItem,
  incoming: BootRuntimeProgressItem
): BootRuntimeProgressItem {
  const curRank = STATUS_RANK[current.status];
  const nextRank = STATUS_RANK[incoming.status];
  if (nextRank < curRank) {
    return current;
  }
  return {
    type: current.type,
    status: incoming.status,
    version: incoming.version ?? current.version,
    authStatus: incoming.authStatus ?? current.authStatus,
    elapsedMs: incoming.elapsedMs ?? current.elapsedMs,
  };
}

export function mergeBootSnapshot(
  current: BootTelemetryState,
  snapshot: BootStatusResponse
): BootTelemetryState {
  const incomingByType = new Map(snapshot.runtimes.map((item) => [item.type, item]));
  const nextRuntimes = current.runtimes.map((item) => {
    const incoming = incomingByType.get(item.type);
    return incoming ? mergeBootRuntimeItem(item, incoming) : item;
  });
  const nextWarmup =
    WARMUP_RANK[snapshot.runtimesWarmupStatus] >= WARMUP_RANK[current.runtimesWarmupStatus]
      ? snapshot.runtimesWarmupStatus
      : current.runtimesWarmupStatus;
  return {
    runtimesWarmupStatus: nextWarmup,
    runtimes: nextRuntimes,
    summary: computeBootSummary(nextRuntimes),
  };
}

export function mergeBootProgressEvent(
  current: BootTelemetryState,
  event: BootProgressWsEvent
): BootTelemetryState {
  const nextRuntimes = event.runtime
    ? current.runtimes.map((item) =>
        item.type === event.runtime!.type ? mergeBootRuntimeItem(item, event.runtime!) : item
      )
    : current.runtimes;
  const nextWarmup =
    WARMUP_RANK[event.runtimesWarmupStatus] >= WARMUP_RANK[current.runtimesWarmupStatus]
      ? event.runtimesWarmupStatus
      : current.runtimesWarmupStatus;
  return {
    runtimesWarmupStatus: nextWarmup,
    runtimes: nextRuntimes,
    summary: computeBootSummary(nextRuntimes),
  };
}

export function markBootWarmupDone(
  current: BootTelemetryState,
  runtimes?: readonly RuntimeHealthInfo[]
): BootTelemetryState {
  if (!runtimes || runtimes.length === 0) {
    if (current.runtimesWarmupStatus === "done") return current;
    return {
      ...current,
      runtimesWarmupStatus: "done",
    };
  }
  const incomingByType = new Map<string, BootRuntimeProgressItem>();
  for (const info of runtimes) {
    if (!isInteractiveRuntimeType(info.type)) continue;
    incomingByType.set(info.type, {
      type: info.type,
      status: info.available ? "available" : "unavailable",
      ...(info.version ? { version: info.version } : {}),
      ...(info.authStatus ? { authStatus: info.authStatus } : {}),
    });
  }
  const nextRuntimes = current.runtimes.map((item) => {
    const incoming = incomingByType.get(item.type);
    return incoming ? mergeBootRuntimeItem(item, incoming) : item;
  });
  return {
    runtimesWarmupStatus: "done",
    runtimes: nextRuntimes,
    summary: computeBootSummary(nextRuntimes),
  };
}

export function computeBootProgressPercent(input: {
  daemonReady: boolean;
  coreLoaded: boolean;
  waitForRuntimes: boolean;
  summary: BootStatusSummary;
  runtimesWarmupDone?: boolean;
  appRuntimesLoaded?: boolean;
}): number {
  const { daemonReady, coreLoaded, waitForRuntimes, summary, runtimesWarmupDone, appRuntimesLoaded } = input;
  let pct = 0;
  if (waitForRuntimes) {
    pct += daemonReady ? 30 : 8;
    if (coreLoaded) pct += 25;
    if (summary.total > 0) {
      const ratio = runtimesWarmupDone ? 1 : Math.min(1, summary.completed / summary.total);
      pct += Math.round(ratio * 45);
    } else if (runtimesWarmupDone) {
      pct += 45;
    }
    if (appRuntimesLoaded === false && pct >= 100) {
      pct = 99;
    }
  } else {
    pct += daemonReady ? 55 : 15;
    if (coreLoaded) pct += 45;
  }
  return Math.max(0, Math.min(100, pct));
}

export type BootGateDecision =
  | "playing"
  | "error"
  | "skip_waiting"
  | "reveal"
  | "reveal_fast";

export interface BootGateInput {
  elapsedMs: number;
  minDurationMs: number;
  daemonReady: boolean;
  coreLoaded: boolean;
  waitForRuntimes: boolean;
  runtimesWarmupDone: boolean;
  appRuntimesLoaded: boolean;
  orbitComplete?: boolean;
  skipRequested: boolean;
  hasDaemonError: boolean;
  hasCoreError?: boolean;
  forceEnter: boolean;
  isDesktop: boolean;
}

export function evaluateBootGate(input: BootGateInput): BootGateDecision {
  if (input.forceEnter) return "reveal_fast";
  if (input.hasDaemonError && !input.daemonReady) return "error";
  if (input.hasCoreError && input.daemonReady && !input.coreLoaded) return "error";

  // Browser mode falls back to an error diagnostic if daemon stays unreachable for 30s.
  if (
    !input.isDesktop &&
    !input.daemonReady &&
    input.elapsedMs >= STARTUP_BROWSER_ERROR_TIMEOUT_MS
  ) {
    return "error";
  }

  const isReady =
    input.daemonReady &&
    input.coreLoaded &&
    (!input.waitForRuntimes || (input.runtimesWarmupDone && input.appRuntimesLoaded));

  if (input.skipRequested && input.daemonReady && input.coreLoaded) {
    return "reveal_fast";
  }

  if (input.elapsedMs >= input.minDurationMs && isReady && (input.orbitComplete ?? true)) {
    return "reveal";
  }

  if (input.skipRequested) {
    return "skip_waiting";
  }

  return "playing";
}

export function shouldMountAppOnBoot(input: {
  isDesktop: boolean;
  shouldPlay: boolean;
  daemonReady: boolean;
  daemonError: boolean;
  forceEnter: boolean;
}): boolean {
  if (!input.isDesktop || input.daemonReady || input.forceEnter) return true;
  // When startup overlay is skipped (e.g. enabled: false), never strand the user
  // on a blank placeholder if daemon startup failed — mount App so it shows its error UI.
  if (!input.shouldPlay && input.daemonError) return true;
  return false;
}

/**
 * Subscribe FIRST, then reconcile with getDaemonStage() so no transition pushed
 * between the two calls can ever be lost.
 */
export function subscribeDesktopBootStage(
  boot: Pick<DesktopBootContext, "onDaemonStage" | "getDaemonStage">,
  onStage: (payload: DesktopBootStagePayload) => void
): () => void {
  let active = true;
  let receivedLiveEvent = false;
  const off = boot.onDaemonStage((payload) => {
    if (!active) return;
    receivedLiveEvent = true;
    onStage(payload);
  });
  void boot
    .getDaemonStage()
    .then((snapshot) => {
      if (active && !receivedLiveEvent) onStage(snapshot);
    })
    .catch(() => {
      // Ignore transient IPC rejection; health poll remains active.
    });
  return () => {
    active = false;
    off();
  };
}
