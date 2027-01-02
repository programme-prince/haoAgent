import type {
  DesktopMetricsPayload,
  DesktopMetricsTerminalSummary,
  SystemMetricsBrowserEntry,
  SystemMetricsRendererProcess,
} from "@haoagent/shared";

export interface ElectronProcessMetricLike {
  pid: number;
  type: string;
  name?: string;
  cpu?: { percentCPUUsage?: number };
  memory?: {
    workingSetSize?: number;
    privateBytes?: number;
  };
}

export interface ElectronWebContentsLike {
  id: number;
  isDestroyed(): boolean;
  getType(): string;
  getOSProcessId(): number;
  getTitle(): string;
  getURL(): string;
}

export interface CollectDesktopMetricsDeps {
  getAppMetrics: () => ElectronProcessMetricLike[];
  getAllWebContents: () => ElectronWebContentsLike[];
  listTerminals?: () => Promise<DesktopMetricsTerminalSummary[]>;
  mainPid?: number;
}

/**
 * Convert Electron MemoryInfo values (reported in kilobytes) into bytes.
 * Prefers `privateBytes` (Windows committed private bytes) when available,
 * falling back to `workingSetSize` (cross-platform).
 */
function metricMemoryBytes(metric: ElectronProcessMetricLike): number {
  const priv = metric.memory?.privateBytes;
  if (typeof priv === "number" && Number.isFinite(priv) && priv > 0) {
    return Math.round(priv * 1024);
  }
  const ws = metric.memory?.workingSetSize;
  if (typeof ws === "number" && Number.isFinite(ws) && ws > 0) {
    return Math.round(ws * 1024);
  }
  return 0;
}

function isAsciiScheme(value: string): boolean {
  if (!value) return false;
  const first = value.charCodeAt(0);
  const isAlpha = (first >= 65 && first <= 90) || (first >= 97 && first <= 122);
  if (!isAlpha) return false;
  for (let i = 1; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    const ok =
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      (ch >= 48 && ch <= 57) ||
      ch === 43 || // +
      ch === 45 || // -
      ch === 46; // .
    if (!ok) return false;
  }
  return true;
}

function trySanitizeUrlString(candidate: string, id: number): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed === "about:blank") return null;

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const afterColon = trimmed.slice(colonIdx + 1);
    // Distinguish `host:port` (e.g. "localhost:3000/app?token=...") from URI schemes.
    if (/^\d+(?:$|\/)/.test(afterColon)) {
      try {
        const parsed = new URL(`http://${trimmed}`);
        return parsed.host || `Browser #${id}`;
      } catch {
        return `Browser #${id}`;
      }
    }
    const scheme = trimmed.slice(0, colonIdx);
    // Treat any non-spaced `<scheme>:...` as a URI and apply a strict scheme allowlist
    // (http/https/file only; rejects data/blob/javascript/vbscript/chrome/etc.).
    if (isAsciiScheme(scheme) && afterColon.length > 0 && !/^\s/.test(afterColon)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.host || `Browser #${id}`;
        }
        if (parsed.protocol === "file:") {
          return "Local preview";
        }
      } catch {
        // Malformed URI with a scheme prefix — fall back to generic label.
      }
      return `Browser #${id}`;
    }
  }

  // Scheme-less host/path with query string (e.g. "example.com/cb?token=secret").
  if (
    !trimmed.includes(" ") &&
    trimmed.includes("/") &&
    trimmed.includes("?") &&
    trimmed.indexOf("/") < trimmed.indexOf("?")
  ) {
    try {
      const parsed = new URL(`http://${trimmed}`);
      return parsed.host || `Browser #${id}`;
    } catch {
      return `Browser #${id}`;
    }
  }

  return null;
}

/**
 * Format a safe, sanitized display label for a browser preview webContents.
 * Never exposes query strings, fragments, local paths, or embedded credentials —
 * including when Chromium uses the raw URL as the page title.
 */
export function sanitizeWebContentsLabel(title: string, rawUrl: string, id: number): string {
  const cleanTitle = (title || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (cleanTitle && cleanTitle !== "about:blank") {
    const urlLabel = trySanitizeUrlString(cleanTitle, id);
    if (urlLabel !== null) return urlLabel;
    // Guard against titles matching rawUrl without scheme (e.g. "example.com/cb?token=secret").
    const trimmedUrl = (rawUrl || "").trim();
    if (trimmedUrl && (cleanTitle === trimmedUrl || trimmedUrl.endsWith(cleanTitle))) {
      const fromRaw = trySanitizeUrlString(trimmedUrl, id);
      if (fromRaw !== null) return fromRaw;
    }
    return cleanTitle.slice(0, 80);
  }
  const trimmedUrl = (rawUrl || "").trim();
  if (trimmedUrl && trimmedUrl !== "about:blank") {
    const urlLabel = trySanitizeUrlString(trimmedUrl, id);
    if (urlLabel !== null) return urlLabel;
  }
  return `Browser #${id}`;
}

export async function collectDesktopMetrics(
  deps: CollectDesktopMetricsDeps
): Promise<DesktopMetricsPayload> {
  let appMetrics: ElectronProcessMetricLike[] = [];
  try {
    appMetrics = deps.getAppMetrics();
  } catch {
    appMetrics = [];
  }

  let allContents: ElectronWebContentsLike[] = [];
  try {
    allContents = deps.getAllWebContents();
  } catch {
    allContents = [];
  }

  const webviewsByPid = new Map<number, ElectronWebContentsLike[]>();
  const appRendererPids = new Set<number>();
  const unmappedWebviews: ElectronWebContentsLike[] = [];

  for (const wc of allContents) {
    try {
      if (wc.isDestroyed()) continue;
      const wcType = wc.getType();
      const osPid = wc.getOSProcessId();
      if (wcType === "webview") {
        if (Number.isInteger(osPid) && osPid > 0) {
          let list = webviewsByPid.get(osPid);
          if (!list) {
            list = [];
            webviewsByPid.set(osPid, list);
          }
          list.push(wc);
        } else {
          unmappedWebviews.push(wc);
        }
      } else if (wcType === "window" || wcType === "browserView") {
        if (Number.isInteger(osPid) && osPid > 0) {
          appRendererPids.add(osPid);
        }
      }
    } catch {
      // Ignore transient destroyed webContents.
    }
  }

  let mainPid = deps.mainPid;
  let mainMemoryBytes: number | undefined;
  const renderers: SystemMetricsRendererProcess[] = [];
  let utilityMemoryBytes = 0;
  let hasUtility = false;
  const utilityPids: number[] = [];
  const browsers: SystemMetricsBrowserEntry[] = [];
  const handledBrowserPids = new Set<number>();

  for (const metric of appMetrics) {
    const memBytes = metricMemoryBytes(metric);
    const cpuPct =
      typeof metric.cpu?.percentCPUUsage === "number" && Number.isFinite(metric.cpu.percentCPUUsage)
        ? Math.round(metric.cpu.percentCPUUsage * 10) / 10
        : null;

    if (metric.type === "Browser") {
      mainPid = metric.pid;
      mainMemoryBytes = (mainMemoryBytes ?? 0) + memBytes;
      continue;
    }

    if (metric.type === "Tab") {
      const webviews = webviewsByPid.get(metric.pid);
      if (webviews && webviews.length > 0 && !appRendererPids.has(metric.pid)) {
        handledBrowserPids.add(metric.pid);
        const perViewMem = Math.round(memBytes / webviews.length);
        for (const wv of webviews) {
          browsers.push({
            label: sanitizeWebContentsLabel(wv.getTitle(), wv.getURL(), wv.id),
            webContentsId: wv.id,
            pid: metric.pid,
            memoryBytes: perViewMem,
          });
        }
        continue;
      }
      renderers.push({
        pid: metric.pid,
        memoryBytes: memBytes,
        cpuPercent: cpuPct,
        ...(metric.name ? { label: metric.name } : {}),
      });
      continue;
    }

    // GPU, Utility, Network, Zygote, Sandbox helper, etc.
    utilityMemoryBytes += memBytes;
    hasUtility = true;
    if (metric.pid > 0) utilityPids.push(metric.pid);
  }

  // Include any live webviews whose process wasn't in getAppMetrics() (memoryBytes = null, honest).
  // If a webview shares a PID with an app renderer already accounted for in `renderers`,
  // omit `pid` so downstream attribution does not double-count the renderer process memory.
  for (const [pid, list] of webviewsByPid.entries()) {
    if (handledBrowserPids.has(pid)) continue;
    const sharedWithRenderer = appRendererPids.has(pid);
    for (const wv of list) {
      browsers.push({
        label: sanitizeWebContentsLabel(wv.getTitle(), wv.getURL(), wv.id),
        webContentsId: wv.id,
        ...(sharedWithRenderer ? {} : { pid }),
        memoryBytes: null,
      });
    }
  }
  for (const wv of unmappedWebviews) {
    browsers.push({
      label: sanitizeWebContentsLabel(wv.getTitle(), wv.getURL(), wv.id),
      webContentsId: wv.id,
      memoryBytes: null,
    });
  }

  let terminals: DesktopMetricsTerminalSummary[] = [];
  if (deps.listTerminals) {
    try {
      terminals = await deps.listTerminals();
    } catch {
      terminals = [];
    }
  }

  return {
    ...(mainPid !== undefined ? { mainPid } : {}),
    ...(mainMemoryBytes !== undefined ? { mainMemoryBytes } : {}),
    renderers,
    ...(hasUtility ? { utilityMemoryBytes, utilityPids } : {}),
    browsers,
    terminals,
  };
}
