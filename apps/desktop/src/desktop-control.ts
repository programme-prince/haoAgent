import crypto from "node:crypto";
import {
  DESKTOP_RESTART_EXECUTING_ACK_TIMEOUT_MS,
  isDesktopRestartExecutingAck,
  normalizeDesktopRestartDelayMs,
  type DesktopControlPendingRestart,
  type DesktopControlRequest,
  type DesktopControlResponse,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { dt, getActiveDesktopLocale } from "./desktop-locale.js";

export interface DaemonIpcChildLike {
  connected: boolean;
  send(message: unknown): unknown;
  on(event: "message", listener: (msg: unknown) => void): unknown;
  off(event: "message", listener: (msg: unknown) => void): unknown;
  once(event: "exit" | "disconnect", listener: () => void): unknown;
  off(event: "exit" | "disconnect", listener: () => void): unknown;
}

/**
 * Notify daemon right before relaunch so it persists the restart completion marker to SQLite.
 * Always resolves (never rejects) so a slow or exited daemon cannot block a requested restart.
 */
export function notifyDaemonRestartExecuting(
  proc: DaemonIpcChildLike | null | undefined,
  options?: { timeoutMs?: number; requestId?: string }
): Promise<{ requestId: string; markerId?: string; acked: boolean } | null> {
  if (!proc || !proc.connected || typeof proc.send !== "function") {
    return Promise.resolve(null);
  }
  const requestId = options?.requestId?.trim() || crypto.randomUUID();
  const timeoutMs =
    typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.round(options.timeoutMs)
      : DESKTOP_RESTART_EXECUTING_ACK_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { requestId: string; markerId?: string; acked: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off("message", onMessage);
      proc.off("exit", onGone);
      proc.off("disconnect", onGone);
      resolve(result);
    };
    const onMessage = (msg: unknown) => {
      if (!isDesktopRestartExecutingAck(msg) || msg.requestId !== requestId) return;
      finish({
        requestId,
        acked: msg.ok,
        ...(typeof msg.markerId === "string" ? { markerId: msg.markerId } : {}),
      });
    };
    const onGone = () => finish({ requestId, acked: false });
    const timer = setTimeout(() => finish({ requestId, acked: false }), timeoutMs);
    timer.unref?.();

    proc.on("message", onMessage);
    proc.once("exit", onGone);
    proc.once("disconnect", onGone);
    try {
      proc.send({ type: "desktop_restart_executing", requestId });
    } catch {
      finish({ requestId, acked: false });
    }
  });
}

/** Best-effort cancel message so daemon deletes an executing marker if relaunch aborts. */
export function sendDaemonRestartCancelled(
  proc: DaemonIpcChildLike | null | undefined,
  params?: { requestId?: string; markerId?: string }
): void {
  if (!proc || !proc.connected || typeof proc.send !== "function") return;
  try {
    proc.send({
      type: "desktop_restart_cancelled",
      ...(params?.requestId ? { requestId: params.requestId } : {}),
      ...(params?.markerId ? { markerId: params.markerId } : {}),
    });
  } catch {
    // ignore if IPC channel already closed
  }
}

export interface DesktopControlDeps {
  hasMainWindow(): boolean;
  reloadMainWindow(): void;
  checkHealth(): Promise<{ activeWork?: boolean } | null>;
  getTerminalCounts(): { count: number; remoteCount: number };
  performRestart(): Promise<void>;
  getLocale?: () => ResolvedUiLocale;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  log?: (message: string) => void;
}

export interface DesktopControlHandler {
  handleRequest(request: DesktopControlRequest): Promise<DesktopControlResponse>;
  cancelPendingRestart(): void;
  getPendingRestart(): DesktopControlPendingRestart | null;
}

function buildBusyReason(
  locale: ResolvedUiLocale,
  activeWork: boolean | undefined,
  terminalCount: number,
  remoteCount: number
): string {
  const parts: string[] = [];
  if (activeWork === true) {
    parts.push(dt(locale, "control.busyActiveWork"));
  } else if (activeWork === undefined) {
    parts.push(dt(locale, "control.busyUnknownWork"));
  }
  if (terminalCount > 0) {
    parts.push(dt(locale, "control.busyTerminals", { count: terminalCount }));
    if (remoteCount > 0) {
      parts.push(dt(locale, "control.busyTerminalsRemote", { count: remoteCount }));
    }
  }
  return parts.join(dt(locale, "control.busySeparator"));
}

export function createDesktopControlHandler(deps: DesktopControlDeps): DesktopControlHandler {
  const getLocale = deps.getLocale ?? getActiveDesktopLocale;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  const log = deps.log ?? ((msg) => console.log(msg));

  let pendingRestart: (DesktopControlPendingRestart & { timer: ReturnType<typeof setTimeout> }) | null = null;
  let restarting = false;

  const cancelPendingRestart = () => {
    if (!pendingRestart) return;
    clearTimer(pendingRestart.timer);
    pendingRestart = null;
  };

  const getPendingRestart = (): DesktopControlPendingRestart | null => {
    if (!pendingRestart) return null;
    return {
      scheduledAt: pendingRestart.scheduledAt,
      delayMs: pendingRestart.delayMs,
      force: pendingRestart.force,
    };
  };

  const handleRequest = async (request: DesktopControlRequest): Promise<DesktopControlResponse> => {
    const locale = getLocale();
    const { requestId, action, options } = request;

    if (action === "reload-ui") {
      if (!deps.hasMainWindow()) {
        return {
          type: "desktop_control_response",
          requestId,
          ok: false,
          action,
          errorCode: "desktop_window_unavailable",
          error: dt(locale, "control.windowUnavailable"),
        };
      }
      try {
        deps.reloadMainWindow();
        log("[haoAgent Desktop] Remote reload-ui executed");
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
        };
      } catch {
        return {
          type: "desktop_control_response",
          requestId,
          ok: false,
          action,
          errorCode: "desktop_control_failed",
          error: dt(locale, "control.failed"),
        };
      }
    }

    if (action === "restart") {
      const delayMs = normalizeDesktopRestartDelayMs(options?.delayMs);
      const force = options?.force === true;

      if (restarting) {
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
          alreadyScheduled: true,
          scheduledDelayMs: 0,
          ...(force ? { forced: true } : {}),
        };
      }

      if (pendingRestart && (!force || pendingRestart.force)) {
        const remainingMs = Math.max(0, pendingRestart.scheduledAt + pendingRestart.delayMs - now());
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
          alreadyScheduled: true,
          scheduledDelayMs: remainingMs,
          ...(pendingRestart.force ? { forced: true } : {}),
        };
      }

      const inspectBusy = async () => {
        let health: { activeWork?: boolean } | null = null;
        try {
          health = await deps.checkHealth();
        } catch {
          health = null;
        }
        const { count: terminalCount, remoteCount } = deps.getTerminalCounts();
        const activeWork = health?.activeWork;
        return { activeWork, terminalCount, remoteCount, isBusy: activeWork !== false || terminalCount > 0 };
      };

      if (!force) {
        const { activeWork, terminalCount, remoteCount, isBusy } = await inspectBusy();
        if (isBusy) {
          const reason = buildBusyReason(locale, activeWork, terminalCount, remoteCount);
          return {
            type: "desktop_control_response",
            requestId,
            ok: false,
            action,
            busy: true,
            errorCode: "desktop_busy",
            reason,
            error: reason,
            ...(activeWork !== undefined ? { activeWork } : {}),
            terminalCount,
            remoteTerminalCount: remoteCount,
          };
        }
      }

      // If a non-force restart was pending and an explicit force request arrives, replace it.
      if (restarting) {
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
          alreadyScheduled: true,
          scheduledDelayMs: 0,
          ...(force ? { forced: true } : {}),
        };
      }
      if (pendingRestart && (!force || pendingRestart.force)) {
        const remainingMs = Math.max(0, pendingRestart.scheduledAt + pendingRestart.delayMs - now());
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
          alreadyScheduled: true,
          scheduledDelayMs: remainingMs,
          ...(pendingRestart.force ? { forced: true } : {}),
        };
      }
      if (pendingRestart && force && !pendingRestart.force) {
        cancelPendingRestart();
      }

      // Schedule after returning ok so the IPC response flushes before daemon shutdown.
      const scheduledAt = now();
      const timer = setTimer(() => {
        void (async () => {
          if (restarting || pendingRestart?.timer !== timer) return;
          if (!force) {
            const { activeWork, terminalCount, remoteCount, isBusy } = await inspectBusy();
            if (restarting || pendingRestart?.timer !== timer) return;
            if (isBusy) {
              const reason = buildBusyReason(locale, activeWork, terminalCount, remoteCount);
              pendingRestart = null;
              log(`[haoAgent Desktop] Non-force restart aborted because system became busy: ${reason}`);
              return;
            }
          }
          if (restarting || pendingRestart?.timer !== timer) return;
          pendingRestart = null;
          restarting = true;
          try {
            await deps.performRestart();
          } catch (err) {
            restarting = false;
            log(`[haoAgent Desktop] Remote restart failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
      }, delayMs);

      pendingRestart = { scheduledAt, delayMs, force, timer };
      log(`[haoAgent Desktop] Remote restart scheduled in ${delayMs}ms (force=${force})`);
      return {
        type: "desktop_control_response",
        requestId,
        ok: true,
        action,
        alreadyScheduled: false,
        scheduledDelayMs: delayMs,
        ...(force ? { forced: true } : {}),
      };
    }

    return {
      type: "desktop_control_response",
      requestId,
      ok: false,
      errorCode: "invalid_request",
      error: dt(locale, "control.invalidRequest"),
    };
  };

  return {
    handleRequest,
    cancelPendingRestart,
    getPendingRestart,
  };
}
