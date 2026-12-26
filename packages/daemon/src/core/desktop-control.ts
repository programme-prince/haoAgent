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
  type DesktopControlSource,
  type DesktopControlStatus,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import type { DesktopRestartMarkerStore, DesktopRestartOrigin } from "./desktop-restart-notify.js";

interface PendingRequestEntry {
  action: DesktopControlAction;
  force: boolean;
  source?: DesktopControlSource;
  delayMs?: number;
  origin?: DesktopRestartOrigin;
  resolve: (result: DesktopControlResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DeferredRestartState {
  scheduledAt: number;
  delayMs: number;
  source: DesktopControlSource;
  origin: DesktopRestartOrigin;
  timer: ReturnType<typeof setTimeout> | null;
  dispatchInFlight: boolean;
  waitingInfo?: DesktopControlPendingRestart["waitingInfo"];
}

export interface DesktopControlRequestOptions {
  delayMs?: number;
  force?: boolean;
  timeoutMs?: number;
  source?: DesktopControlSource;
  deferUntilIdle?: boolean;
  origin?: Omit<DesktopRestartOrigin, "requestedAt"> & { requestedAt?: string };
}

export interface DesktopControlServiceOptions {
  isConnected?: () => boolean;
  send?: (msg: DesktopControlRequest) => void;
  hasActiveWork?: () => boolean;
  markerStore?: DesktopRestartMarkerStore;
  idlePollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  startedAtMs?: number;
}

const PENDING_RESTART_GRACE_MS = 5000;
const DEFAULT_IDLE_POLL_MS = 1000;

function formatDelaySeconds(delayMs: number): string {
  const safeMs = Math.max(0, delayMs);
  const seconds = safeMs / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, "");
}

export function formatDaemonUptime(uptimeMs: number, locale: ResolvedUiLocale = "zh-CN"): string {
  const totalSeconds = Math.max(0, Math.floor(uptimeMs / 1000));
  if (totalSeconds < 60) {
    return formatMessage("desktopControl.uptimeSeconds", locale, { seconds: totalSeconds });
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0
      ? formatMessage("desktopControl.uptimeMinutes", locale, { minutes: totalMinutes })
      : formatMessage("desktopControl.uptimeMinutesSeconds", locale, { minutes: totalMinutes, seconds });
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes === 0
      ? formatMessage("desktopControl.uptimeHours", locale, { hours: totalHours })
      : formatMessage("desktopControl.uptimeHoursMinutes", locale, { hours: totalHours, minutes });
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return formatMessage("desktopControl.uptimeDaysHoursMinutes", locale, { days, hours, minutes });
}

export function formatDaemonStatusMessage(
  params: { status: DesktopControlStatus; uptimeMs: number; nowMs?: number },
  locale: ResolvedUiLocale = "zh-CN"
): string {
  const nowMs = params.nowMs ?? Date.now();
  const control =
    params.status.managed && params.status.ipcConnected
      ? formatMessage("desktopControl.daemonStatusControlConnected", locale)
      : formatMessage("desktopControl.daemonStatusControlUnmanaged", locale);
  let pending = formatMessage("desktopControl.daemonStatusNoPending", locale);
  if (params.status.pendingRestart) {
    if (params.status.pendingRestart.waitingForIdle) {
      if (params.status.pendingRestart.waitingInfo) {
        const info = params.status.pendingRestart.waitingInfo;
        const reason = buildBusyReason(
          {
            ok: false,
            action: "restart",
            activeWork: info.activeWork,
            terminalCount: info.terminalCount,
            remoteTerminalCount: info.remoteTerminalCount,
            reason: info.reason,
          },
          locale
        );
        pending = formatMessage("desktopControl.daemonStatusPendingWaitingWithReason", locale, { reason });
      } else {
        pending = formatMessage("desktopControl.daemonStatusPendingWaiting", locale);
      }
    } else {
      const remaining = Math.max(
        0,
        params.status.pendingRestart.scheduledAt + params.status.pendingRestart.delayMs - nowMs
      );
      pending = formatMessage("desktopControl.daemonStatusPendingScheduled", locale, {
        seconds: formatDelaySeconds(remaining),
      });
    }
  }
  return formatMessage("desktopControl.daemonStatus", locale, {
    uptime: formatDaemonUptime(params.uptimeMs, locale),
    control,
    pending,
  });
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
    if (status.pendingRestart.waitingForIdle) {
      if (status.pendingRestart.waitingInfo) {
        const info = status.pendingRestart.waitingInfo;
        const reason = buildBusyReason(
          {
            ok: false,
            action: "restart",
            activeWork: info.activeWork,
            terminalCount: info.terminalCount,
            remoteTerminalCount: info.remoteTerminalCount,
            reason: info.reason,
          },
          locale
        );
        return formatMessage("desktopControl.statusWaitingForIdleWithReason", locale, { reason });
      }
      return formatMessage("desktopControl.statusWaitingForIdle", locale);
    }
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
    if (result.waitingForIdle) {
      return formatMessage(
        result.alreadyScheduled
          ? "desktopControl.restartWaitingForIdleAlready"
          : "desktopControl.restartWaitingForIdle",
        locale
      );
    }
    const seconds = formatDelaySeconds(result.scheduledDelayMs ?? 0);
    if (result.forced) {
      return formatMessage(
        result.alreadyScheduled
          ? "desktopControl.restartForcedAlreadyScheduled"
          : "desktopControl.restartForcedScheduled",
        locale,
        { seconds }
      );
    }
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
  private hasActiveWorkFn?: () => boolean;
  private markerStore?: DesktopRestartMarkerStore;
  private readonly idlePollMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private readonly pending = new Map<string, PendingRequestEntry>();
  private readonly inFlight = new Map<string, Promise<DesktopControlResult>>();
  private pendingRestart: DesktopControlPendingRestart | null = null;
  private deferredRestart: DeferredRestartState | null = null;
  private restartOrigin: DesktopRestartOrigin | null = null;
  private lastExecRequestId: string | null = null;
  private lastMarkerId: string | null = null;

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
    this.hasActiveWorkFn = options?.hasActiveWork;
    this.markerStore = options?.markerStore;
    this.idlePollMs =
      typeof options?.idlePollMs === "number" && Number.isFinite(options.idlePollMs) && options.idlePollMs > 0
        ? Math.max(10, Math.round(options.idlePollMs))
        : DEFAULT_IDLE_POLL_MS;
    this.defaultTimeoutMs = options?.timeoutMs ?? DESKTOP_CONTROL_DEFAULT_TIMEOUT_MS;
    this.now = options?.now ?? (() => Date.now());
    this.startedAtMs = options?.startedAtMs ?? this.now();
  }

  setHasActiveWork(fn: () => boolean, options?: { onlyIfUnset?: boolean }): void {
    if (options?.onlyIfUnset && this.hasActiveWorkFn) return;
    this.hasActiveWorkFn = fn;
  }

  setMarkerStore(store: DesktopRestartMarkerStore, options?: { onlyIfUnset?: boolean }): void {
    if (options?.onlyIfUnset && this.markerStore) return;
    this.markerStore = store;
  }

  getUptimeMs(nowMs = this.now()): number {
    return Math.max(0, nowMs - this.startedAtMs);
  }

  /**
   * Persist the pending restart completion marker when desktop confirms it is about to relaunch.
   * Idempotent per ipcRequestId so duplicate IPC notifications never create duplicate markers.
   */
  markRestartExecuting(ipcRequestId: string): { ok: boolean; markerId?: string } {
    const reqId = ipcRequestId.trim();
    if (!reqId) return { ok: false };
    if (this.lastExecRequestId === reqId && this.lastMarkerId) {
      return { ok: true, markerId: this.lastMarkerId };
    }
    if (!this.markerStore || !this.restartOrigin) {
      return { ok: false };
    }
    const record = this.markerStore.recordExecuting(this.restartOrigin, { ipcRequestId: reqId });
    this.restartOrigin = null;
    this.lastExecRequestId = reqId;
    this.lastMarkerId = record.id;
    return { ok: true, markerId: record.id };
  }

  /** Clear a persisted executing marker if desktop reports restart was cancelled or failed. */
  cancelRestartExecuting(params?: { requestId?: string; markerId?: string }): boolean {
    const markerId = params?.markerId?.trim() || undefined;
    const requestId = params?.requestId?.trim() || undefined;
    let cleared = false;
    if (this.markerStore && (markerId || requestId)) {
      cleared = this.markerStore.clearMarker({ id: markerId, ipcRequestId: requestId });
    } else if (this.markerStore && (this.lastMarkerId || this.lastExecRequestId)) {
      cleared = this.markerStore.clearMarker({
        id: this.lastMarkerId ?? undefined,
        ipcRequestId: this.lastExecRequestId ?? undefined,
      });
    }
    if (
      (markerId && markerId === this.lastMarkerId) ||
      (requestId && requestId === this.lastExecRequestId) ||
      (!markerId && !requestId)
    ) {
      this.lastMarkerId = null;
      this.lastExecRequestId = null;
    }
    this.pendingRestart = null;
    this.restartOrigin = null;
    return cleared;
  }

  isManaged(): boolean {
    try {
      return this.isConnectedFn();
    } catch {
      return false;
    }
  }

  private clearDeferredRestart(): void {
    if (!this.deferredRestart) return;
    if (this.deferredRestart.timer) {
      clearTimeout(this.deferredRestart.timer);
    }
    this.deferredRestart = null;
  }

  private scheduleDeferredPoll(entry: DeferredRestartState): void {
    if (this.deferredRestart !== entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.tickDeferredRestart(entry);
    }, this.idlePollMs);
    entry.timer.unref?.();
  }

  private async tickDeferredRestart(entry: DeferredRestartState): Promise<void> {
    if (this.deferredRestart !== entry) return;
    if (!this.isManaged()) {
      this.clearDeferredRestart();
      this.pendingRestart = null;
      return;
    }
    if (entry.dispatchInFlight) return;

    let active = true;
    try {
      active = this.hasActiveWorkFn ? this.hasActiveWorkFn() : true;
    } catch {
      active = true;
    }
    if (active) {
      entry.waitingInfo = { activeWork: true };
      this.scheduleDeferredPoll(entry);
      return;
    }

    entry.dispatchInFlight = true;
    try {
      const result = await this.sendIpcRequest("restart", {
        delayMs: entry.delayMs,
        force: false,
        source: entry.source,
        origin: entry.origin,
      });
      if (this.deferredRestart !== entry) return;
      if (result.ok) {
        const resolvedDelay = result.scheduledDelayMs ?? entry.delayMs;
        this.clearDeferredRestart();
        this.pendingRestart = {
          scheduledAt: this.now(),
          delayMs: resolvedDelay,
          force: false,
          waitingForIdle: false,
          source: entry.source,
        };
        if (!result.alreadyScheduled || !this.restartOrigin) {
          this.restartOrigin = entry.origin;
        }
        return;
      }
      if (result.busy || result.errorCode === "desktop_busy") {
        entry.waitingInfo = {
          ...(result.activeWork !== undefined ? { activeWork: result.activeWork } : {}),
          ...(result.terminalCount !== undefined ? { terminalCount: result.terminalCount } : {}),
          ...(result.remoteTerminalCount !== undefined ? { remoteTerminalCount: result.remoteTerminalCount } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
        };
        this.scheduleDeferredPoll(entry);
        return;
      }
      if (result.errorCode === "desktop_timeout") {
        this.scheduleDeferredPoll(entry);
        return;
      }
      // Fatal error (unmanaged, ipc failed, invalid request): stop retrying.
      this.clearDeferredRestart();
    } finally {
      entry.dispatchInFlight = false;
    }
  }

  private getActivePendingRestart(allowGrace = false): DesktopControlPendingRestart | null {
    if (this.deferredRestart) {
      return {
        scheduledAt: this.deferredRestart.scheduledAt,
        delayMs: this.deferredRestart.delayMs,
        force: false,
        waitingForIdle: true,
        source: this.deferredRestart.source,
        ...(this.deferredRestart.waitingInfo ? { waitingInfo: { ...this.deferredRestart.waitingInfo } } : {}),
      };
    }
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
      this.clearDeferredRestart();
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
      ...(msg.forced !== undefined ? { forced: msg.forced } : {}),
      ...(msg.busy !== undefined ? { busy: msg.busy } : {}),
      ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(typeof msg.error === "string" ? { error: msg.error } : {}),
      ...(msg.activeWork !== undefined ? { activeWork: msg.activeWork } : {}),
      ...(msg.terminalCount !== undefined ? { terminalCount: msg.terminalCount } : {}),
      ...(msg.remoteTerminalCount !== undefined ? { remoteTerminalCount: msg.remoteTerminalCount } : {}),
    };
    const normalizedResult = this.applyRestartResponseState(entry, result);
    entry.resolve(normalizedResult);
    return true;
  }

  private applyRestartResponseState(
    entry: PendingRequestEntry,
    result: DesktopControlResult
  ): DesktopControlResult {
    const normalizedResult: DesktopControlResult =
      entry.action === "restart" && result.ok && (entry.force || result.forced)
        ? { ...result, forced: true }
        : result;
    if (entry.action === "restart" && normalizedResult.ok) {
      const resolvedDelay = normalizedResult.scheduledDelayMs ?? entry.delayMs ?? 0;
      const resultForced = Boolean(entry.force || normalizedResult.forced);
      const alreadyForced = Boolean(this.pendingRestart?.force && !this.pendingRestart.waitingForIdle);
      if (this.deferredRestart && (resultForced || !alreadyForced)) {
        this.clearDeferredRestart();
      }
      if (alreadyForced && !resultForced) {
        return {
          ...normalizedResult,
          alreadyScheduled: true,
          forced: true,
        };
      }
      if (
        !normalizedResult.alreadyScheduled ||
        (!this.lastMarkerId && (!this.pendingRestart || (resultForced && !this.pendingRestart.force)))
      ) {
        this.pendingRestart = {
          scheduledAt: this.now(),
          delayMs: resolvedDelay,
          force: resultForced,
          waitingForIdle: false,
          ...(entry.source ? { source: entry.source } : {}),
        };
        if (entry.origin) {
          this.restartOrigin = { ...entry.origin, force: resultForced };
        } else {
          this.restartOrigin = {
            source: entry.source ?? "api",
            force: resultForced,
            requestedAt: new Date(this.now()).toISOString(),
          };
        }
        this.lastExecRequestId = null;
        this.lastMarkerId = null;
      } else if (!this.restartOrigin && !this.lastMarkerId && entry.origin) {
        this.restartOrigin = { ...entry.origin, force: resultForced };
      }
    }
    return normalizedResult;
  }

  lost(): void {
    this.clearDeferredRestart();
    this.pendingRestart = null;
    this.restartOrigin = null;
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
    this.clearDeferredRestart();
    this.pendingRestart = null;
    this.restartOrigin = null;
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

  restart(options?: DesktopControlRequestOptions): Promise<DesktopControlResult> {
    return this.request("restart", options);
  }

  private sendIpcRequest(
    action: DesktopControlAction,
    options?: {
      delayMs?: number;
      force?: boolean;
      timeoutMs?: number;
      source?: DesktopControlSource;
      origin?: DesktopRestartOrigin;
    }
  ): Promise<DesktopControlResult> {
    const force = options?.force === true;
    const delayMs = action === "restart" ? normalizeDesktopRestartDelayMs(options?.delayMs) : undefined;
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

      this.pending.set(requestId, {
        action,
        force,
        source: options?.source,
        delayMs,
        origin: options?.origin,
        resolve,
        timer,
      });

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
    }).finally(() => {
      if (this.inFlight.get(flightKey) === promise) {
        this.inFlight.delete(flightKey);
      }
    });

    this.inFlight.set(flightKey, promise);
    return promise;
  }

  async request(
    action: DesktopControlAction,
    options?: DesktopControlRequestOptions
  ): Promise<DesktopControlResult> {
    if (!this.isManaged()) {
      this.clearDeferredRestart();
      this.pendingRestart = null;
      return {
        ok: false,
        action,
        errorCode: "desktop_not_managed",
        error: "Daemon is not managed by the desktop app",
      };
    }

    const force = options?.force === true;
    const source: DesktopControlSource = options?.source ?? "api";
    const origin: DesktopRestartOrigin = {
      source,
      ...(options?.origin ?? {}),
      force,
      requestedAt: options?.origin?.requestedAt ?? new Date(this.now()).toISOString(),
    };
    const deferUntilIdle =
      action === "restart" &&
      !force &&
      (options?.deferUntilIdle !== undefined ? options.deferUntilIdle : source === "tool");
    const delayMs = action === "restart" ? normalizeDesktopRestartDelayMs(options?.delayMs) : undefined;

    if (action === "restart") {
      // Explicit force cancels any waiting deferred restart and proceeds straight to desktop IPC.
      if (force && this.deferredRestart) {
        this.clearDeferredRestart();
      }

      if (this.deferredRestart && !force) {
        if (deferUntilIdle) {
          return {
            ok: true,
            action: "restart",
            waitingForIdle: true,
            alreadyScheduled: true,
            scheduledDelayMs: this.deferredRestart.delayMs,
          };
        }
        // Gateway/API non-force request while a tool restart is waiting: ask desktop directly
        // so the user gets an immediate accurate busy response (with force hint) rather than false countdown.
        return this.sendIpcRequest("restart", {
          delayMs,
          force: false,
          timeoutMs: options?.timeoutMs,
          source,
          origin,
        });
      }

      const existing = this.getActivePendingRestart(false);
      if (existing && !existing.waitingForIdle && (!force || existing.force)) {
        const remaining = Math.max(0, existing.scheduledAt + existing.delayMs - this.now());
        return {
          ok: true,
          action: "restart",
          alreadyScheduled: true,
          scheduledDelayMs: remaining,
          ...(existing.force ? { forced: true } : {}),
        };
      }

      if (deferUntilIdle && this.hasActiveWorkFn) {
        let active = true;
        try {
          active = this.hasActiveWorkFn();
        } catch {
          active = true;
        }
        const entry: DeferredRestartState = {
          scheduledAt: this.now(),
          delayMs: delayMs ?? normalizeDesktopRestartDelayMs(undefined),
          source,
          origin,
          timer: null,
          dispatchInFlight: false,
          ...(active ? { waitingInfo: { activeWork: true } } : {}),
        };
        this.deferredRestart = entry;
        this.scheduleDeferredPoll(entry);
        return {
          ok: true,
          action: "restart",
          waitingForIdle: true,
          alreadyScheduled: false,
          scheduledDelayMs: entry.delayMs,
        };
      }
    }

    return this.sendIpcRequest(action, {
      delayMs,
      force,
      timeoutMs: options?.timeoutMs,
      source,
      origin,
    });
  }
}
