export const DESKTOP_CONTROL_DEFAULT_RESTART_DELAY_MS = 5000;
export const DESKTOP_CONTROL_MIN_RESTART_DELAY_MS = 0;
export const DESKTOP_CONTROL_MAX_RESTART_DELAY_MS = 30_000;
export const DESKTOP_CONTROL_DEFAULT_TIMEOUT_MS = 3000;
export const DESKTOP_RESTART_EXECUTING_ACK_TIMEOUT_MS = 2000;
export const DESKTOP_RESTART_MARKER_MAX_AGE_MS = 10 * 60 * 1000;

export type DesktopControlAction = "reload-ui" | "restart";

export type DesktopControlSource = "tool" | "gateway" | "api";

export type DesktopControlToolAction = "reload_ui" | "restart_app" | "status";

export type DesktopControlErrorCode =
  | "desktop_not_managed"
  | "desktop_window_unavailable"
  | "desktop_busy"
  | "desktop_timeout"
  | "desktop_ipc_failed"
  | "desktop_control_failed"
  | "invalid_request";

export interface DesktopControlRequestOptions {
  delayMs?: number;
  force?: boolean;
}

export interface DesktopControlRequest {
  type: "desktop_control_request";
  requestId: string;
  action: DesktopControlAction;
  options?: DesktopControlRequestOptions;
}

export interface DesktopControlResponse {
  type: "desktop_control_response";
  requestId: string;
  ok: boolean;
  action?: DesktopControlAction;
  alreadyScheduled?: boolean;
  scheduledDelayMs?: number;
  forced?: boolean;
  busy?: boolean;
  reason?: string;
  errorCode?: DesktopControlErrorCode;
  error?: string;
  activeWork?: boolean;
  terminalCount?: number;
  remoteTerminalCount?: number;
}

export interface DesktopControlResult {
  ok: boolean;
  action: DesktopControlAction;
  alreadyScheduled?: boolean;
  scheduledDelayMs?: number;
  forced?: boolean;
  waitingForIdle?: boolean;
  busy?: boolean;
  reason?: string;
  errorCode?: DesktopControlErrorCode;
  error?: string;
  activeWork?: boolean;
  terminalCount?: number;
  remoteTerminalCount?: number;
}

export interface DesktopControlPendingRestart {
  scheduledAt: number;
  delayMs: number;
  force: boolean;
  waitingForIdle?: boolean;
  source?: DesktopControlSource;
  waitingInfo?: {
    activeWork?: boolean;
    terminalCount?: number;
    remoteTerminalCount?: number;
    reason?: string;
  };
}

export interface DesktopControlStatus {
  managed: boolean;
  ipcConnected: boolean;
  pendingRestart: DesktopControlPendingRestart | null;
}

/**
 * Clamp and round a requested restart delay into [0, 30000] ms.
 * Non-finite or omitted values fall back to the default delay (5000 ms).
 */
export function normalizeDesktopRestartDelayMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DESKTOP_CONTROL_DEFAULT_RESTART_DELAY_MS;
  }
  const rounded = Math.round(value);
  if (rounded < DESKTOP_CONTROL_MIN_RESTART_DELAY_MS) {
    return DESKTOP_CONTROL_MIN_RESTART_DELAY_MS;
  }
  if (rounded > DESKTOP_CONTROL_MAX_RESTART_DELAY_MS) {
    return DESKTOP_CONTROL_MAX_RESTART_DELAY_MS;
  }
  return rounded;
}

export function isDesktopControlRequest(msg: unknown): msg is DesktopControlRequest {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  if (candidate.type !== "desktop_control_request") return false;
  if (typeof candidate.requestId !== "string" || !candidate.requestId.trim()) return false;
  if (candidate.action !== "reload-ui" && candidate.action !== "restart") return false;
  return true;
}

export interface DesktopRestartExecutingMessage {
  type: "desktop_restart_executing";
  requestId: string;
}

export interface DesktopRestartExecutingAck {
  type: "desktop_restart_executing_ack";
  requestId: string;
  ok: boolean;
  markerId?: string;
}

export interface DesktopRestartCancelledMessage {
  type: "desktop_restart_cancelled";
  requestId?: string;
  markerId?: string;
}

export function isDesktopControlResponse(msg: unknown): msg is DesktopControlResponse {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  if (candidate.type !== "desktop_control_response") return false;
  if (typeof candidate.requestId !== "string" || !candidate.requestId.trim()) return false;
  if (typeof candidate.ok !== "boolean") return false;
  return true;
}

export function isDesktopRestartExecutingMessage(msg: unknown): msg is DesktopRestartExecutingMessage {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  return candidate.type === "desktop_restart_executing" && typeof candidate.requestId === "string" && candidate.requestId.trim().length > 0;
}

export function isDesktopRestartExecutingAck(msg: unknown): msg is DesktopRestartExecutingAck {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === "desktop_restart_executing_ack" &&
    typeof candidate.requestId === "string" &&
    candidate.requestId.trim().length > 0 &&
    typeof candidate.ok === "boolean"
  );
}

export function isDesktopRestartCancelledMessage(msg: unknown): msg is DesktopRestartCancelledMessage {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  return candidate.type === "desktop_restart_cancelled";
}
