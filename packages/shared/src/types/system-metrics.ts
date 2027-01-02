export type AvailableMemorySource =
  | "freemem"
  | "vm_stat"
  | "win32_os"
  | "proc_meminfo"
  | "unknown";

export type SystemMetricsErrorCode = "collection_failed" | "unsupported_platform";

export interface SystemMetricsHost {
  /** Whole-machine CPU utilization percentage (0-100), null on first sample before delta exists. */
  cpuPercent: number | null;
  cpuCoreCount: number;
  /** 1-minute load average on POSIX; null on Windows where os.loadavg() is always 0. */
  loadAverage1m: number | null;
  usedMemoryBytes: number;
  totalMemoryBytes: number;
  availableMemorySource: AvailableMemorySource;
}

export interface SystemMetricsRendererProcess {
  pid: number;
  memoryBytes: number;
  cpuPercent?: number | null;
  label?: string;
}

export interface SystemMetricsHaoagent {
  /** Main Electron process memory (bytes), omitted in headless daemon mode. */
  main?: number;
  /** Daemon process RSS memory (bytes). */
  daemon?: number;
  /** App UI renderer processes from Electron app.getAppMetrics(); empty in headless mode. */
  renderers: SystemMetricsRendererProcess[];
  /** Electron GPU / utility / network helper processes memory (bytes). */
  utility?: number;
  /** Combined memory bytes attributed to haoAgent itself. */
  totalMemoryBytes?: number;
  /** False when daemon runs headless without an Electron desktop parent. */
  desktopMetricsAvailable?: boolean;
}

export interface SystemMetricsTerminalEntry {
  sessionId: string;
  pid?: number;
  label?: string;
  shell?: string;
  cwd?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspacePath?: string;
  cpuPercent: number | null;
  memoryBytes: number | null;
}

export interface SystemMetricsAgentEntry {
  sessionId: string;
  label: string;
  botId?: string;
  channelId?: string;
  runtimeType?: string;
  cwd?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspacePath?: string;
  pid?: number;
  cpuPercent: number | null;
  memoryBytes: number | null;
}

export interface SystemMetricsBrowserEntry {
  label: string;
  webContentsId?: number;
  pid?: number;
  memoryBytes: number | null;
}

/**
 * Memory breakdown across the 5 v1 categories.
 * Remaining host processes and unattributed external terminals are merged into `otherBytes`.
 */
export interface SystemMetricsBreakdown {
  haoagentBytes: number;
  agentsBytes: number;
  terminalsBytes: number;
  browsersBytes: number;
  otherBytes: number;
  trackedBytes: number;
}

export interface SystemMetricsSnapshot {
  sampledAt: string;
  host: SystemMetricsHost;
  haoagent: SystemMetricsHaoagent;
  terminals: SystemMetricsTerminalEntry[];
  agents: SystemMetricsAgentEntry[];
  browsers: SystemMetricsBrowserEntry[];
  breakdown: SystemMetricsBreakdown;
  unmeasuredTerminalCount: number;
  unmeasuredAgentCount?: number;
  /** Non-fatal error details (sanitized, no tokens/credentials/stack traces). */
  error?: string;
  /** Machine-readable error code for localized frontend display. */
  errorCode?: SystemMetricsErrorCode;
}

export interface DesktopMetricsTerminalSummary {
  sessionId: string;
  pid?: number;
  cwd?: string;
  shell?: string;
  label?: string;
  status: "running" | "exited";
}

export interface DesktopMetricsPayload {
  mainPid?: number;
  mainMemoryBytes?: number;
  renderers: SystemMetricsRendererProcess[];
  utilityMemoryBytes?: number;
  utilityPids?: number[];
  browsers: SystemMetricsBrowserEntry[];
  terminals: DesktopMetricsTerminalSummary[];
}

export interface DesktopMetricsRequest {
  type: "desktop_metrics_request";
  requestId: string;
}

export interface DesktopMetricsResponse {
  type: "desktop_metrics_response";
  requestId: string;
  ok: boolean;
  metrics?: DesktopMetricsPayload;
  error?: string;
}

export function isDesktopMetricsRequest(msg: unknown): msg is DesktopMetricsRequest {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === "desktop_metrics_request" &&
    typeof candidate.requestId === "string" &&
    candidate.requestId.trim().length > 0
  );
}

export function isDesktopMetricsResponse(msg: unknown): msg is DesktopMetricsResponse {
  if (!msg || typeof msg !== "object") return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === "desktop_metrics_response" &&
    typeof candidate.requestId === "string" &&
    candidate.requestId.trim().length > 0 &&
    typeof candidate.ok === "boolean"
  );
}
