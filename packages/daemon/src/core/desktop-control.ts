import crypto from "node:crypto";
import {
  DESKTOP_CONTROL_DEFAULT_TIMEOUT_MS,
  formatMessage,
  isDesktopControlResponse,
  normalizeDesktopRestartDelayMs,
  type DesktopControlAction,
  type DesktopControlErrorCode,
  type DesktopControlPendingRestart,
  type DesktopControlRequest,
  type DesktopControlResult,
  type DesktopControlStatus,
  type ResolvedUiLocale,
} from "@haoagent/shared";

interface PendingRequestEntry {
  action: DesktopControlAction;
  resolve: (result: DesktopControlResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DesktopControlServiceOptions {
  isConnected?: () => boolean;
  send?: (msg: DesktopControlRequest) => void;
  timeoutMs?: number;
  now?: () => number;
}

const PENDING_RESTART_GRACE_MS = 5000;

function formatDelaySeconds(delayMs: number): string {
  const safeMs = Math.max(0, delayMs);
  const seconds = safeMs / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, "");
}

function buildBusyReason(result: DesktopControlResult, locale: ResolvedUiLocale): string {
  const parts: string[] = [];
  if (result.activeWork === true) {
    parts.push(formatMessage("desktopControl.busyActiveWork", locale));
  } else if (result.activeWork === undefined) {
    parts.push(formatMessage("desktopControl.busyUnknownWork", locale));
  }
  const termCount = result.terminalCount ?? 0;
  if (termCount > 0) {
    parts.push(
      formatMessage(
        termCount === 1 ? "desktopControl.busyTerminals_one" : "desktopControl.busyTerminals_other",
        locale,
        { count: termCount }
      )
    );
    const remoteCount = result.remoteTerminalCount ?? 0;
    if (remoteCount > 0) {
      parts.push(
        formatMessage(
          remoteCount === 1
            ? "desktopControl.busyTerminalsRemote_one"
            : "desktopControl.busyTerminalsRemote_other",
          locale,
          { count: remoteCount }
        )
      );
    }
  }
  if (parts.length > 0) {
    return parts.join(formatMessage("desktopControl.busySeparator", locale));
  }
  return result.reason?.trim() || formatMessage("desktopControl.busyUnknownWork", locale);
}

export function formatDesktopControlStatus(
  status: DesktopControlStatus,
  locale: ResolvedUiLocale = "zh-CN",
  nowMs = Date.now()
): string {
  if (!status.managed || !status.ipcConnected) {
    return formatMessage("desktopControl.statusUnmanaged", locale);
  }
  if (status.pendingRestart) {
    const remaining = Math.max(0, status.pendingRestart.scheduledAt + status.pendingRestart.delayMs - nowMs);
    return formatMessage("desktopControl.statusPendingRestart", locale, {
      seconds: formatDelaySeconds(remaining),
    });
  }
  return formatMessage("desktopControl.statusManaged", locale);
}

export function formatDesktopControlResult(
  result: DesktopControlResult,
  locale: ResolvedUiLocale = "zh-CN",
  options?: { includeFeishuForceHint?: boolean }
): string {
  if (result.ok) {
    if (result.action === "reload-ui") {
      return formatMessage("desktopControl.reloadScheduled", locale);
    }
    const seconds = formatDelaySeconds(result.scheduledDelayMs ?? 0);
    if (result.alreadyScheduled) {
      return formatMessage("desktopControl.restartAlreadyScheduled", locale, { seconds });
    }
    return formatMessage("desktopControl.restartScheduled", locale, { seconds });
  }

  if (result.busy || result.errorCode === "desktop_busy") {
    const reason = buildBusyReason(result, locale);
    const base = formatMessage("desktopControl.busy", locale, { reason });
    if (options?.includeFeishuForceHint) {
      const hint = formatMessage("desktopControl.feishuBusyHint", locale, {
        cmd: locale === "en-US" ? "/restart force" : "/\u91cd\u542f force",
      });
      return `${base}${locale === "en-US" ? ". " : "\u3002"}${hint}`;
    }
    return base;
  }

  switch (result.errorCode) {
    case "desktop_not_managed":
      return formatMessage("desktopControl.notManaged", locale);
    case "desktop_window_unavailable":
      return formatMessage("desktopControl.windowUnavailable", locale);
    case "desktop_timeout":
      return formatMessage("desktopControl.timeout", locale);
    case "desktop_ipc_failed":
      return formatMessage("desktopControl.ipcFailed", locale);
    case "invalid_request":
      return formatMessage("desktopControl.invalidRequest", locale);
    default:
      return formatMessage("desktopControl.failed", locale);
  }
}

export class DesktopControlService {
  private readonly isConnectedFn: () => boolean;
  private readonly sendFn: (msg: DesktopControlRequest) => void;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;
  private readonly pending = new Map<string, PendingRequestEntry>();
  private readonly inFlight = new Map<string, Promise<DesktopControlResult>>();
  private pendingRestart: DesktopControlPendingRestart | null = null;

  constructor(options?: DesktopControlServiceOptions) {
    this.isConnectedFn =
      options?.isConnected ?? (() => Boolean(process.connected && typeof process.send === "function"));
    this.sendFn =
      options?.send ??
      ((msg) => {
        if (!process.connected || typeof process.send !== "function") {
          throw new Error("Desktop IPC channel is not connected");
        }
        process.send(msg);
      });
    this.defaultTimeoutMs = options?.timeoutMs ?? DESKTOP_CONTROL_DEFAULT_TIMEOUT_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  isManaged(): boolean {
    try {
      return this.isConnectedFn();
    } catch {
      return false;
    }
  }

  private getActivePendingRestart(allowGrace = false): DesktopControlPendingRestart | null {
    if (!this.pendingRestart) return null;
    const expiry =
      this.pendingRestart.scheduledAt +
      this.pendingRestart.delayMs +
      (allowGrace ? PENDING_RESTART_GRACE_MS : 0);
    if (this.now() >= expiry) {
      if (this.now() >= this.pendingRestart.scheduledAt + this.pendingRestart.delayMs + PENDING_RESTART_GRACE_MS) {
        this.pendingRestart = null;
      }
      return null;
    }
    return { ...this.pendingRestart };
  }

  getStatus(): DesktopControlStatus {
    const connected = this.isManaged();
    if (!connected) {
      this.pendingRestart = null;
    }
    return {
      managed: connected,
      ipcConnected: connected,
      pendingRestart: connected ? this.getActivePendingRestart(true) : null,
    };
  }

  receiveResponse(msg: unknown): boolean {
    if (!isDesktopControlResponse(msg)) return false;
    const entry = this.pending.get(msg.requestId);
    if (!entry) return false;
    this.pending.delete(msg.requestId);
    clearTimeout(entry.timer);

    const errorCode: DesktopControlErrorCode | undefined = msg.ok
      ? undefined
      : msg.errorCode ?? (msg.busy ? "desktop_busy" : "desktop_control_failed");
    const result: DesktopControlResult = {
      ok: msg.ok,
      action: msg.action ?? entry.action,
      ...(msg.alreadyScheduled !== undefined ? { alreadyScheduled: msg.alreadyScheduled } : {}),
      ...(msg.scheduledDelayMs !== undefined ? { scheduledDelayMs: msg.scheduledDelayMs } : {}),
      ...(msg.busy !== undefined ? { busy: msg.busy } : {}),
      ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      ...(msg.activeWork !== undefined ? { activeWork: msg.activeWork } : {}),
      ...(msg.terminalCount !== undefined ? { terminalCount: msg.terminalCount } : {}),
      ...(msg.remoteTerminalCount !== undefined ? { remoteTerminalCount: msg.remoteTerminalCount } : {}),
    };
    entry.resolve(result);
    return true;
  }

  lost(): void {
    this.pendingRestart = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({
        ok: false,
        action: entry.action,
        errorCode: "desktop_not_managed",
        error: "Desktop IPC channel disconnected",
      });
    }
  }

  dispose(): void {
    this.pendingRestart = null;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({
        ok: false,
        action: entry.action,
        errorCode: "desktop_ipc_failed",
        error: "Daemon shutting down",
      });
    }
  }

  reloadUi(timeoutMs?: number): Promise<DesktopControlResult> {
    return this.request("reload-ui", { timeoutMs });
  }

  restart(options?: { delayMs?: number; force?: boolean; timeoutMs?: number }): Promise<DesktopControlResult> {
    return this.request("restart", options);
  }

  async request(
    action: DesktopControlAction,
    options?: { delayMs?: number; force?: boolean; timeoutMs?: number }
  ): Promise<DesktopControlResult> {
    if (!this.isManaged()) {
      this.pendingRestart = null;
      return {
        ok: false,
        action,
        errorCode: "desktop_not_managed",
        error: "Daemon is not managed by the desktop app",
      };
    }

    const force = Boolean(options?.force);
    const delayMs = action === "restart" ? normalizeDesktopRestartDelayMs(options?.delayMs) : undefined;

    if (action === "restart") {
      const existing = this.getActivePendingRestart(false);
      if (existing) {
        const remaining = Math.max(0, existing.scheduledAt + existing.delayMs - this.now());
        return {
          ok: true,
          action: "restart",
          alreadyScheduled: true,
          scheduledDelayMs: remaining,
        };
      }
    }

    const flightKey = action === "restart" ? `restart:${force ? "1" : "0"}` : action;
    const existingFlight = this.inFlight.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const timeoutMs =
      typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.min(30_000, Math.round(options.timeoutMs))
        : this.defaultTimeoutMs;

    const promise = new Promise<DesktopControlResult>((resolve) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        if (!this.pending.delete(requestId)) return;
        resolve({
          ok: false,
          action,
          errorCode: "desktop_timeout",
          error: "Timed out waiting for desktop response",
        });
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, { action, resolve, timer });

      const message: DesktopControlRequest = {
        type: "desktop_control_request",
        requestId,
        action,
        ...(action === "restart" ? { options: { delayMs, force } } : {}),
      };

      try {
        this.sendFn(message);
      } catch {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          clearTimeout(entry.timer);
          entry.resolve({
            ok: false,
            action,
            errorCode: "desktop_ipc_failed",
            error: "Failed to send desktop control IPC message",
          });
        }
      }
    }).then((result) => {
      if (action === "restart" && result.ok) {
        const resolvedDelay = result.scheduledDelayMs ?? delayMs ?? 0;
        if (!result.alreadyScheduled || !this.getActivePendingRestart(true)) {
          this.pendingRestart = {
            scheduledAt: this.now(),
            delayMs: resolvedDelay,
            force,
          };
        }
      }
      return result;
    }).finally(() => {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey);
      }
    });

    this.inFlight.set(flightKey, promise);
    return promise;
  }
}
