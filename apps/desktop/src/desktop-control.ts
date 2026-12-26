import {
  normalizeDesktopRestartDelayMs,
  type DesktopControlPendingRestart,
  type DesktopControlRequest,
  type DesktopControlResponse,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { dt, getActiveDesktopLocale } from "./desktop-locale.js";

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
      if (restarting || pendingRestart) {
        const remainingMs = pendingRestart
          ? Math.max(0, pendingRestart.scheduledAt + pendingRestart.delayMs - now())
          : 0;
        return {
          type: "desktop_control_response",
          requestId,
          ok: true,
          action,
          alreadyScheduled: true,
          scheduledDelayMs: remainingMs,
        };
      }

      const delayMs = normalizeDesktopRestartDelayMs(options?.delayMs);
      const force = options?.force === true;

      if (!force) {
        let health: { activeWork?: boolean } | null = null;
        try {
          health = await deps.checkHealth();
        } catch {
          health = null;
        }
        const { count: terminalCount, remoteCount } = deps.getTerminalCounts();
        const activeWork = health?.activeWork;
        if (activeWork !== false || terminalCount > 0) {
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

      // Schedule after returning ok so the IPC response flushes before daemon shutdown.
      const scheduledAt = now();
      const timer = setTimer(() => {
        pendingRestart = null;
        if (restarting) return;
        restarting = true;
        void Promise.resolve()
          .then(() => deps.performRestart())
          .catch((err) => {
            restarting = false;
            log(`[haoAgent Desktop] Remote restart failed: ${err instanceof Error ? err.message : String(err)}`);
          });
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
