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

export const STARTUP_MAX_TIMEOUT_MS = 8000;
export const STARTUP_BROWSER_ERROR_TIMEOUT_MS = 30000;
export const STARTUP_EXIT_LIGHT_MS = 320;
export const STARTUP_EXIT_DARK_MS = 420;
export const STARTUP_SKIP_EXIT_MS = 220;
export const STARTUP_HEALTH_POLL_MS = 400;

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
  | "slow_wait"
  | "error"
  | "skip_waiting"
  | "reveal"
  | "reveal_fast";

export interface BootGateInput {
  elapsedMs: number;
  minDurationMs: number;
  maxTimeoutMs?: number;
  daemonReady: boolean;
  coreLoaded: boolean;
  waitForRuntimes: boolean;
  runtimesWarmupDone: boolean;
  appRuntimesLoaded: boolean;
  skipRequested: boolean;
  hasDaemonError: boolean;
  slowWaitDismissed: boolean;
  forceEnter: boolean;
  isDesktop: boolean;
}

export function evaluateBootGate(input: BootGateInput): BootGateDecision {
  const maxTimeoutMs = input.maxTimeoutMs ?? STARTUP_MAX_TIMEOUT_MS;
  if (input.forceEnter) return "reveal_fast";
  if (input.hasDaemonError && !input.daemonReady) return "error";

  const isReady =
    input.daemonReady &&
    input.coreLoaded &&
    (!input.waitForRuntimes || (input.runtimesWarmupDone && input.appRuntimesLoaded));

  if (input.skipRequested && input.daemonReady && input.coreLoaded) {
    return "reveal_fast";
  }

  if (input.elapsedMs >= input.minDurationMs && isReady) {
    return "reveal";
  }

  if (input.elapsedMs >= maxTimeoutMs) {
    if (!input.isDesktop && !input.daemonReady && input.elapsedMs >= STARTUP_BROWSER_ERROR_TIMEOUT_MS) {
      return "error";
    }
    if (!input.slowWaitDismissed) {
      return "slow_wait";
    }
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
