import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AvailableMemorySource,
  DesktopMetricsPayload,
  DesktopMetricsResponse,
  SystemMetricsAgentEntry,
  SystemMetricsBreakdown,
  SystemMetricsBrowserEntry,
  SystemMetricsErrorCode,
  SystemMetricsHaoagent,
  SystemMetricsHost,
  SystemMetricsSnapshot,
  SystemMetricsTerminalEntry,
} from "@haoagent/shared";
import { isDesktopMetricsResponse } from "@haoagent/shared";
import {
  normalizePathForMatch,
  pathHasPrefix,
  textContainsWorkspacePath,
  type ProcessInfo,
  type WorkspaceTarget,
} from "./ports-scanner.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 2500;
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_DESKTOP_IPC_TIMEOUT_MS = 1500;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_TREE_DEPTH = 16;

export interface ProcessResourceInfo extends ProcessInfo {
  /** Resident / working set memory in bytes, if measurable. */
  memoryBytes?: number;
  /** Instantaneous CPU percentage (0..100 * cores on POSIX `ps`), if available. */
  cpuPercent?: number;
  /** Cumulative CPU time (kernel + user) in milliseconds (used on Windows for delta CPU%). */
  cpuTimeMs?: number;
}

export interface HostCpuSample {
  totalMs: number;
  idleMs: number;
  coreCount: number;
}

export interface RawSystemMetricsSample {
  totalMemoryBytes: number;
  availableMemoryBytes: number;
  availableMemorySource: AvailableMemorySource;
  cpuSample: HostCpuSample;
  loadAverage1m: number | null;
  processes: Map<number, ProcessResourceInfo>;
  error?: string;
  errorCode?: SystemMetricsErrorCode;
}

export interface ActiveAgentSessionRef {
  sessionId: string;
  label: string;
  botId?: string;
  channelId?: string;
  runtimeType?: string;
  cwd?: string;
  pid?: number;
}

export interface SystemMetricsCollectorOptions {
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  now?: () => number;
  daemonPid?: number;
  readDaemonMemoryBytes?: () => number;
  collectRawSample?: () => Promise<RawSystemMetricsSample>;
  resolveWorkspaces?: () => Promise<WorkspaceTarget[]>;
  resolveActiveAgents?: () => Promise<ActiveAgentSessionRef[]>;
  resolveDesktopMetrics?: () => Promise<DesktopMetricsPayload | null>;
}

export function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

/**
 * Linear-time URL sanitizer: redacts embedded credentials (`user:pass@`) and
 * query strings (`?...`) without polynomial regex backtracking (CodeQL ReDoS).
 */
function sanitizeUrlsInText(text: string): string {
  const tokens = text.split(" ");
  let changed = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    const schemeIdx = lower.indexOf("http://") !== -1 ? lower.indexOf("http://") : lower.indexOf("https://");
    if (schemeIdx === -1) continue;
    const prefix = token.slice(0, schemeIdx);
    const candidate = token.slice(schemeIdx);
    const qIdx = candidate.indexOf("?");
    const hashIdx = candidate.indexOf("#");
    const schemeEnd = candidate.indexOf("://") + 3;
    const firstSlash = candidate.indexOf("/", schemeEnd);
    const authorityEnd =
      firstSlash !== -1
        ? firstSlash
        : qIdx !== -1
          ? qIdx
          : hashIdx !== -1
            ? hashIdx
            : candidate.length;
    const authority = candidate.slice(schemeEnd, authorityEnd);
    const atIdx = authority.lastIndexOf("@");
    const safeAuthority = atIdx !== -1 ? `[redacted]@${authority.slice(atIdx + 1)}` : authority;
    const restStart = authorityEnd;
    let rest = candidate.slice(restStart);
    const relQ = rest.indexOf("?");
    if (relQ !== -1) {
      const relHash = rest.indexOf("#", relQ);
      rest = relHash !== -1 ? `${rest.slice(0, relQ)}?[redacted]${rest.slice(relHash)}` : `${rest.slice(0, relQ)}?[redacted]`;
    }
    const rebuilt = `${prefix}${candidate.slice(0, schemeEnd)}${safeAuthority}${rest}`;
    if (rebuilt !== token) {
      tokens[i] = rebuilt;
      changed = true;
    }
  }
  return changed ? tokens.join(" ") : text;
}

/**
 * Redact local filesystem paths (Windows drive/UNC paths and Unix user-home paths)
 * in linear time so error messages never leak machine directory layout.
 */
function redactLocalPathsInText(text: string): string {
  return text
    .replace(/(?:\\\\\?\\)?[A-Za-z]:\\[^\s"'`<>|;,)(\]]+/g, "[path]")
    .replace(/\/(?:Users|home|root|private\/var|var\/folders)\/[^\s"'`<>|;,)(\]]+/g, "[path]");
}

/**
 * Sanitize error text before surfacing in HTTP responses: strip stack frames,
 * full execFile command lines, bearer/basic/authorization tokens, URL credentials
 * & query strings, local paths, and control characters (CODE_STANDARDS §5).
 */
export function sanitizeMetricsError(err: unknown): string {
  if (err && typeof err === "object") {
    const execErr = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; cmd?: string };
    if (execErr.code === "ETIMEDOUT" || (execErr.killed && execErr.signal === "SIGTERM")) {
      return "Command timed out";
    }
  }
  let raw = err instanceof Error ? err.message : typeof err === "string" ? err : "Metrics collection failed";
  const lines = raw
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s/.test(line))
    .join(" ");
  raw = lines.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  // Node execFile prefixes errors with "Command failed: <binary> <full args...>" —
  // never echo the full command line or binary path back to HTTP callers.
  if (raw.startsWith("Command failed:")) {
    raw = "Command execution failed";
  }
  raw = sanitizeUrlsInText(raw)
    .replace(/Authorization:\s*\S+(?:\s+\S+)?/gi, "Authorization: [redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/Basic\s+\S+/gi, "Basic [redacted]")
    .replace(/(?:token|password|secret|apikey|api_key|authorization)=[^\s&;]+/gi, "[redacted]");
  raw = redactLocalPathsInText(raw).replace(/\s+/g, " ").trim();
  return raw.slice(0, 300) || "Metrics collection failed";
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function sampleHostCpu(cpus: os.CpuInfo[] = os.cpus()): HostCpuSample {
  let totalMs = 0;
  let idleMs = 0;
  for (const cpu of cpus) {
    const t = cpu.times;
    const cpuTotal = (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
    totalMs += cpuTotal;
    idleMs += t.idle || 0;
  }
  return {
    totalMs,
    idleMs,
    coreCount: cpus.length > 0 ? cpus.length : 1,
  };
}

export function computeHostCpuPercent(
  prev: HostCpuSample | null,
  curr: HostCpuSample
): number | null {
  if (!prev) return null;
  const deltaTotal = curr.totalMs - prev.totalMs;
  const deltaIdle = curr.idleMs - prev.idleMs;
  if (!Number.isFinite(deltaTotal) || deltaTotal <= 0) return null;
  const busy = Math.max(0, deltaTotal - Math.max(0, deltaIdle));
  return round1(clamp((busy / deltaTotal) * 100, 0, 100));
}

/**
 * Parse macOS `vm_stat` output into available memory bytes.
 * Uses (free + inactive + speculative + purgeable) * pageSize.
 */
export function parseMacVmStat(output: string): number | null {
  if (!output || !output.trim()) return null;
  const pageSizeMatch = output.match(/page size of (\d+) bytes/i);
  const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  const readPages = (label: string): number => {
    const prefix = `${label}:`;
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith(prefix)) continue;
      const numPart = line.slice(prefix.length).trim().replace(/\.$/, "");
      const parsed = Number(numPart);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return 0;
  };

  const freePages = readPages("Pages free");
  const inactivePages = readPages("Pages inactive");
  const speculativePages = readPages("Pages speculative");
  const purgeablePages = readPages("Pages purgeable");
  const totalAvailablePages = freePages + inactivePages + speculativePages + purgeablePages;
  if (totalAvailablePages <= 0) return null;
  return totalAvailablePages * pageSize;
}

/** Parse Linux `/proc/meminfo` `MemAvailable` into bytes. */
export function parseLinuxProcMeminfo(output: string): number | null {
  if (!output) return null;
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("MemAvailable:")) continue;
    const parts = trimmed.slice("MemAvailable:".length).trim().split(/\s+/);
    const kb = Number(parts[0]);
    if (Number.isFinite(kb) && kb >= 0) {
      return kb * 1024;
    }
  }
  return null;
}

/** Parse Windows `Get-CimInstance Win32_OperatingSystem` JSON output. */
export function parseWindowsOperatingSystemJson(
  output: string
): { freeBytes: number; totalBytes?: number } | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const rec = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | null;
    if (!rec || typeof rec !== "object") return null;
    const freeKb = Number(rec.FreePhysicalMemory);
    if (!Number.isFinite(freeKb) || freeKb < 0) return null;
    const totalKb = Number(rec.TotalVisibleMemorySize);
    return {
      freeBytes: freeKb * 1024,
      ...(Number.isFinite(totalKb) && totalKb > 0 ? { totalBytes: totalKb * 1024 } : {}),
    };
  } catch {
    return null;
  }
}

function parseWindowsProcessRecord(item: unknown): ProcessResourceInfo | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const pid = Number(rec.ProcessId);
  if (!Number.isInteger(pid) || pid < 0) return null;
  const parentPidNum = Number(rec.ParentProcessId);
  const name = typeof rec.Name === "string" && rec.Name.trim() ? rec.Name.trim() : `pid-${pid}`;
  const wsNum = Number(rec.WorkingSetSize);
  const kernelTicks = Number(rec.KernelModeTime);
  const userTicks = Number(rec.UserModeTime);
  // Win32_Process KernelModeTime and UserModeTime are in 100-nanosecond units (10,000 ticks = 1 ms).
  const hasCpuTicks = Number.isFinite(kernelTicks) && kernelTicks >= 0 && Number.isFinite(userTicks) && userTicks >= 0;
  return {
    pid,
    name,
    parentPid: Number.isInteger(parentPidNum) && parentPidNum > 0 ? parentPidNum : undefined,
    executablePath:
      typeof rec.ExecutablePath === "string" && rec.ExecutablePath.trim()
        ? rec.ExecutablePath.trim()
        : undefined,
    commandLine:
      typeof rec.CommandLine === "string" && rec.CommandLine.trim() ? rec.CommandLine : undefined,
    memoryBytes: Number.isFinite(wsNum) && wsNum >= 0 ? wsNum : undefined,
    cpuTimeMs: hasCpuTicks ? (kernelTicks + userTicks) / 10_000 : undefined,
  };
}

/** Parse Windows `Get-CimInstance Win32_Process` JSON with memory & CPU time fields. */
export function parseWindowsProcessMetricsJson(output: string): Map<number, ProcessResourceInfo> {
  const map = new Map<number, ProcessResourceInfo>();
  const trimmed = output.trim();
  if (!trimmed) return map;
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    const info = parseWindowsProcessRecord(item);
    if (info) map.set(info.pid, info);
  }
  return map;
}

/** Parse combined Windows PowerShell JSON `{ os: {...}, processes: [...] }`. */
export function parseWindowsCombinedCimJson(output: string): {
  osInfo: { freeBytes: number; totalBytes?: number } | null;
  processes: Map<number, ProcessResourceInfo>;
} {
  const map = new Map<number, ProcessResourceInfo>();
  const trimmed = output.trim();
  if (!trimmed) return { osInfo: null, processes: map };
  const parsed = JSON.parse(trimmed) as { os?: unknown; processes?: unknown };
  let osInfo: { freeBytes: number; totalBytes?: number } | null = null;
  if (parsed?.os && typeof parsed.os === "object") {
    const osRec = (Array.isArray(parsed.os) ? parsed.os[0] : parsed.os) as Record<string, unknown> | undefined;
    if (osRec) {
      const freeKb = Number(osRec.FreePhysicalMemory);
      const totalKb = Number(osRec.TotalVisibleMemorySize);
      if (Number.isFinite(freeKb) && freeKb >= 0) {
        osInfo = {
          freeBytes: freeKb * 1024,
          ...(Number.isFinite(totalKb) && totalKb > 0 ? { totalBytes: totalKb * 1024 } : {}),
        };
      }
    }
  }
  const rawProcs = parsed?.processes;
  const items = Array.isArray(rawProcs) ? rawProcs : rawProcs ? [rawProcs] : [];
  for (const item of items) {
    const info = parseWindowsProcessRecord(item);
    if (info) map.set(info.pid, info);
  }
  return { osInfo, processes: map };
}

/**
 * Parse `tasklist /FO CSV /NH` output including column 5 (Mem Usage, e.g. "45,120 K").
 * Used as a lightweight fallback when Windows CIM / PowerShell is unavailable or times out.
 */
export function parseWindowsTasklistCsvWithMemory(output: string): Map<number, ProcessResourceInfo> {
  const map = new Map<number, ProcessResourceInfo>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("\"")) continue;
    const fields: string[] = [];
    let i = 0;
    while (i < line.length && fields.length < 5) {
      if (line[i] !== "\"") break;
      i += 1;
      let val = "";
      while (i < line.length) {
        if (line[i] === "\"") {
          if (line[i + 1] === "\"") {
            val += "\"";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        val += line[i];
        i += 1;
      }
      fields.push(val);
      if (line[i] === ",") i += 1;
    }
    if (fields.length < 2) continue;
    const pid = Number(fields[1]);
    if (!Number.isInteger(pid) || pid < 0) continue;

    let memoryBytes: number | undefined;
    if (fields[4]) {
      const memField = fields[4].trim();
      const digitsOnly = memField.replace(/[^\d]/g, "");
      const num = Number(digitsOnly);
      if (digitsOnly.length > 0 && Number.isFinite(num) && num >= 0) {
        // tasklist always reports Mem Usage in kilobytes (localized suffix: "K", "KB", "КБ", etc.).
        memoryBytes = num * 1024;
      }
    }
    map.set(pid, {
      pid,
      name: fields[0] || `pid-${pid}`,
      ...(memoryBytes !== undefined ? { memoryBytes } : {}),
    });
  }
  return map;
}

/**
 * Parse POSIX `ps -e -o pid=,ppid=,pcpu=,rss=,args=` output (macOS & Linux).
 * `rss` is in kilobytes; `pcpu` may use `.` or `,` decimal separator.
 */
export function parsePosixPsMetrics(output: string): Map<number, ProcessResourceInfo> {
  const map = new Map<number, ProcessResourceInfo>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+([0-9]+(?:[.,][0-9]+)?)\s+(\d+)(?:\s+(.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const pcpu = Number(match[3].replace(",", "."));
    const rssKb = Number(match[4]);
    const args = match[5]?.trim() ?? "";
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const firstToken = args.split(/\s+/)[0] || "";
    const name = firstToken ? path.basename(firstToken) || firstToken : `pid-${pid}`;
    map.set(pid, {
      pid,
      parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
      name,
      executablePath: firstToken.startsWith("/") ? firstToken : undefined,
      commandLine: args || undefined,
      cpuPercent: Number.isFinite(pcpu) && pcpu >= 0 ? round1(pcpu) : undefined,
      memoryBytes: Number.isFinite(rssKb) && rssKb >= 0 ? rssKb * 1024 : undefined,
    });
  }
  return map;
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function runCmd(
  command: string,
  args: string[],
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER,
    encoding: "utf8",
    shell: false,
    env: cleanChildEnv(),
  });
  return stdout;
}

function resolveWindowsPowerShellCandidates(): string[] {
  const candidates = ["powershell.exe"];
  const sysRoot = process.env.SystemRoot || process.env.WINDIR;
  if (sysRoot) {
    candidates.push(path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  }
  candidates.push("pwsh.exe");
  return candidates;
}

async function runWindowsPowerShell(script: string, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<string> {
  const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`;
  let lastError: unknown;
  for (const bin of resolveWindowsPowerShellCandidates()) {
    try {
      return await runCmd(
        bin,
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrapped],
        timeoutMs
      );
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") continue;
      throw err;
    }
  }
  throw lastError ?? new Error("PowerShell executable not found");
}

function resolveUnixBinary(name: string, fallbacks: string[]): string {
  for (const full of fallbacks) {
    if (fs.existsSync(full)) return full;
  }
  return name;
}

async function collectWindowsSample(): Promise<RawSystemMetricsSample> {
  const totalMemOs = os.totalmem();
  const freeMemOs = os.freemem();
  const cpuSample = sampleHostCpu();

  const errors: string[] = [];
  let cimOsInfo: { freeBytes: number; totalBytes?: number } | null = null;
  try {
    const out = await runWindowsPowerShell(
      "$os = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory,TotalVisibleMemorySize -ErrorAction Stop | Select-Object FreePhysicalMemory,TotalVisibleMemorySize; " +
        "$procs = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,WorkingSetSize,KernelModeTime,UserModeTime -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,WorkingSetSize,KernelModeTime,UserModeTime; " +
        "@{ os = $os; processes = @($procs) } | ConvertTo-Json -Depth 3 -Compress",
      DEFAULT_COMMAND_TIMEOUT_MS
    );
    const { osInfo, processes } = parseWindowsCombinedCimJson(out);
    cimOsInfo = osInfo;
    if (processes.size > 0) {
      const totalMemoryBytes = osInfo?.totalBytes && osInfo.totalBytes > 0 ? Math.max(totalMemOs, osInfo.totalBytes) : totalMemOs;
      const availableMemoryBytes = osInfo ? Math.min(totalMemoryBytes, osInfo.freeBytes) : Math.min(totalMemoryBytes, freeMemOs);
      const availableMemorySource: AvailableMemorySource = osInfo ? "win32_os" : "freemem";
      return {
        totalMemoryBytes,
        availableMemoryBytes,
        availableMemorySource,
        cpuSample,
        loadAverage1m: null,
        processes,
      };
    }
    errors.push("CIM: empty process list");
  } catch (err) {
    errors.push(`CIM: ${sanitizeMetricsError(err)}`);
  }

  // Fallback: tasklist CSV for memory + os.freemem() (or CIM OS info if available) for host memory
  let processes = new Map<number, ProcessResourceInfo>();
  try {
    const csvOut = await runCmd("tasklist", ["/FO", "CSV", "/NH"], DEFAULT_COMMAND_TIMEOUT_MS);
    processes = parseWindowsTasklistCsvWithMemory(csvOut);
  } catch (err) {
    errors.push(`tasklist: ${sanitizeMetricsError(err)}`);
  }

  const totalMemoryBytes =
    cimOsInfo?.totalBytes && cimOsInfo.totalBytes > 0 ? Math.max(totalMemOs, cimOsInfo.totalBytes) : totalMemOs;
  const availableMemoryBytes = cimOsInfo
    ? Math.min(totalMemoryBytes, cimOsInfo.freeBytes)
    : Math.min(totalMemoryBytes, freeMemOs);
  const availableMemorySource: AvailableMemorySource = cimOsInfo ? "win32_os" : "freemem";

  return {
    totalMemoryBytes,
    availableMemoryBytes,
    availableMemorySource,
    cpuSample,
    loadAverage1m: null,
    processes,
    ...(processes.size === 0 && errors.length > 0
      ? { error: sanitizeMetricsError(errors.join("; ")), errorCode: "collection_failed" as const }
      : {}),
  };
}

async function collectMacSample(): Promise<RawSystemMetricsSample> {
  const totalMemoryBytes = os.totalmem();
  const freeMemOs = os.freemem();
  const cpuSample = sampleHostCpu();
  const load = os.loadavg();
  const loadAverage1m = Number.isFinite(load[0]) ? round2(load[0]) : null;

  const vmStatBin = resolveUnixBinary("vm_stat", ["/usr/bin/vm_stat"]);
  const psBin = resolveUnixBinary("ps", ["/bin/ps", "/usr/bin/ps"]);

  const [vmStatResult, psResult] = await Promise.allSettled([
    runCmd(vmStatBin, []),
    runCmd(psBin, ["-e", "-o", "pid=,ppid=,pcpu=,rss=,args="]),
  ]);

  let availableMemoryBytes = Math.min(totalMemoryBytes, freeMemOs);
  let availableMemorySource: AvailableMemorySource = "freemem";
  if (vmStatResult.status === "fulfilled") {
    const parsed = parseMacVmStat(vmStatResult.value);
    if (parsed !== null) {
      availableMemoryBytes = Math.min(totalMemoryBytes, Math.max(parsed, freeMemOs));
      availableMemorySource = "vm_stat";
    }
  }

  let processes = new Map<number, ProcessResourceInfo>();
  let error: string | undefined;
  let errorCode: SystemMetricsErrorCode | undefined;
  if (psResult.status === "fulfilled") {
    processes = parsePosixPsMetrics(psResult.value);
  } else {
    error = sanitizeMetricsError(psResult.reason);
    errorCode = "collection_failed";
  }

  return {
    totalMemoryBytes,
    availableMemoryBytes,
    availableMemorySource,
    cpuSample,
    loadAverage1m,
    processes,
    ...(error ? { error, errorCode } : {}),
  };
}

async function collectLinuxSample(): Promise<RawSystemMetricsSample> {
  const totalMemoryBytes = os.totalmem();
  const freeMemOs = os.freemem();
  const cpuSample = sampleHostCpu();
  const load = os.loadavg();
  const loadAverage1m = Number.isFinite(load[0]) ? round2(load[0]) : null;

  let availableMemoryBytes = Math.min(totalMemoryBytes, freeMemOs);
  let availableMemorySource: AvailableMemorySource = "freemem";
  try {
    const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
    const parsed = parseLinuxProcMeminfo(meminfo);
    if (parsed !== null) {
      availableMemoryBytes = Math.min(totalMemoryBytes, parsed);
      availableMemorySource = "proc_meminfo";
    }
  } catch {
    // Fallback to os.freemem().
  }

  const psBin = resolveUnixBinary("ps", ["/bin/ps", "/usr/bin/ps"]);
  let processes = new Map<number, ProcessResourceInfo>();
  let error: string | undefined;
  let errorCode: SystemMetricsErrorCode | undefined;
  try {
    const psOut = await runCmd(psBin, ["-e", "-o", "pid=,ppid=,pcpu=,rss=,args="]);
    processes = parsePosixPsMetrics(psOut);
  } catch (err) {
    error = sanitizeMetricsError(err);
    errorCode = "collection_failed";
  }

  return {
    totalMemoryBytes,
    availableMemoryBytes,
    availableMemorySource,
    cpuSample,
    loadAverage1m,
    processes,
    ...(error ? { error, errorCode } : {}),
  };
}

export async function collectRawSystemMetricsSample(
  platform: NodeJS.Platform = process.platform
): Promise<RawSystemMetricsSample> {
  if (platform === "win32") return collectWindowsSample();
  if (platform === "darwin") return collectMacSample();
  if (platform === "linux") return collectLinuxSample();
  const totalMemoryBytes = os.totalmem();
  const freeMemOs = os.freemem();
  return {
    totalMemoryBytes,
    availableMemoryBytes: Math.min(totalMemoryBytes, freeMemOs),
    availableMemorySource: "unknown",
    cpuSample: sampleHostCpu(),
    loadAverage1m: null,
    processes: new Map(),
    error: `Unsupported platform: ${platform}`,
    errorCode: "unsupported_platform",
  };
}

function buildChildrenMap(processes: Map<number, ProcessResourceInfo>): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const proc of processes.values()) {
    if (!proc.parentPid || proc.parentPid <= 0 || proc.parentPid === proc.pid) continue;
    let list = children.get(proc.parentPid);
    if (!list) {
      list = [];
      children.set(proc.parentPid, list);
    }
    list.push(proc.pid);
  }
  return children;
}

function computeProcessCpuPercent(
  proc: ProcessResourceInfo,
  prevCpuTimeByPid: Map<number, number> | null,
  elapsedMs: number | null,
  cpuCoreCount: number
): number | null {
  if (typeof proc.cpuPercent === "number" && Number.isFinite(proc.cpuPercent)) {
    return proc.cpuPercent;
  }
  if (
    typeof proc.cpuTimeMs === "number" &&
    Number.isFinite(proc.cpuTimeMs) &&
    prevCpuTimeByPid &&
    elapsedMs !== null &&
    elapsedMs > 0
  ) {
    const prevMs = prevCpuTimeByPid.get(proc.pid);
    if (prevMs !== undefined && proc.cpuTimeMs >= prevMs) {
      const deltaCpuMs = proc.cpuTimeMs - prevMs;
      const denom = elapsedMs * Math.max(1, cpuCoreCount);
      return round1(clamp((deltaCpuMs / denom) * 100, 0, 100));
    }
  }
  return null;
}

function measureProcessTree(
  rootPid: number,
  processes: Map<number, ProcessResourceInfo>,
  childrenMap: Map<number, number[]>,
  claimedPids: Set<number>,
  prevCpuTimeByPid: Map<number, number> | null,
  elapsedMs: number | null,
  cpuCoreCount: number
): { measured: boolean; memoryBytes: number | null; cpuPercent: number | null } {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { measured: false, memoryBytes: null, cpuPercent: null };
  }
  if (!processes.has(rootPid) || claimedPids.has(rootPid)) {
    return { measured: false, memoryBytes: null, cpuPercent: null };
  }

  let memSum = 0;
  let hasAnyMem = false;
  let cpuSum = 0;
  let hasAnyCpu = false;

  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];
  const visited = new Set<number>([rootPid]);

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (claimedPids.has(current.pid)) continue;
    const proc = processes.get(current.pid);
    if (!proc) continue;

    claimedPids.add(current.pid);
    if (typeof proc.memoryBytes === "number" && Number.isFinite(proc.memoryBytes) && proc.memoryBytes >= 0) {
      memSum += proc.memoryBytes;
      hasAnyMem = true;
    }
    const cpu = computeProcessCpuPercent(proc, prevCpuTimeByPid, elapsedMs, cpuCoreCount);
    if (cpu !== null) {
      cpuSum += cpu;
      hasAnyCpu = true;
    }

    if (current.depth < MAX_TREE_DEPTH) {
      const kids = childrenMap.get(current.pid);
      if (kids) {
        for (const childPid of kids) {
          if (!visited.has(childPid) && !claimedPids.has(childPid)) {
            visited.add(childPid);
            queue.push({ pid: childPid, depth: current.depth + 1 });
          }
        }
      }
    }
  }

  return {
    measured: hasAnyMem || hasAnyCpu,
    memoryBytes: hasAnyMem ? memSum : null,
    cpuPercent: hasAnyCpu ? round1(clamp(cpuSum, 0, 100 * Math.max(1, cpuCoreCount))) : null,
  };
}

function resolveWorkspaceByCwd(
  cwd: string | undefined,
  workspaces: WorkspaceTarget[],
  platform: NodeJS.Platform
): WorkspaceTarget | undefined {
  if (!cwd || workspaces.length === 0) return undefined;
  let best: { target: WorkspaceTarget; len: number } | undefined;
  for (const ws of workspaces) {
    const norm = normalizePathForMatch(ws.path, platform);
    if (!norm) continue;
    if (norm === "/" || (platform === "win32" && /^[a-z]:\/$/.test(norm))) continue;
    if (pathHasPrefix(cwd, norm, platform)) {
      if (!best || norm.length > best.len) {
        best = { target: ws, len: norm.length };
      }
    }
  }
  return best?.target;
}

function collectDescendants(
  rootPid: number,
  childrenMap: Map<number, number[]>,
  maxDepth = MAX_TREE_DEPTH
): number[] {
  const out: number[] = [];
  if (!Number.isInteger(rootPid) || rootPid <= 0) return out;
  const visited = new Set<number>([rootPid]);
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPid, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const kids = childrenMap.get(current.pid);
    if (!kids) continue;
    for (const childPid of kids) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      out.push(childPid);
      queue.push({ pid: childPid, depth: current.depth + 1 });
    }
  }
  return out;
}

const PROBE_BINARY_NAMES = new Set([
  "git",
  "git.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "tasklist",
  "tasklist.exe",
  "netstat",
  "netstat.exe",
  "ps",
  "vm_stat",
  "lsof",
  "ss",
]);

function expandRuntimeHints(runtimeType: string | undefined): string[] {
  if (!runtimeType) return [];
  const lower = runtimeType.trim().toLowerCase();
  if (!lower) return [];
  const hints = new Set<string>([lower]);
  if (lower === "codex-app" || lower.startsWith("codex")) hints.add("codex");
  if (lower === "claude-sdk" || lower.startsWith("claude")) hints.add("claude");
  if (lower === "antigravity") hints.add("agy");
  if (lower.includes("-")) {
    const prefix = lower.split("-")[0];
    if (prefix.length >= 2) hints.add(prefix);
  }
  return Array.from(hints);
}

function isProbeProcess(proc: ProcessResourceInfo): boolean {
  const baseName = path.basename(proc.name || "").toLowerCase();
  return PROBE_BINARY_NAMES.has(baseName);
}

export interface BuildSystemMetricsParams {
  raw: RawSystemMetricsSample;
  previousCpuSample: HostCpuSample | null;
  previousProcessCpuTimes?: Map<number, number> | null;
  elapsedMs?: number | null;
  desktopMetrics: DesktopMetricsPayload | null;
  activeAgents: ActiveAgentSessionRef[];
  workspaces: WorkspaceTarget[];
  daemonPid: number;
  daemonMemoryBytes: number;
  platform: NodeJS.Platform;
  sampledAt: string;
}

export function buildSystemMetricsSnapshot(params: BuildSystemMetricsParams): SystemMetricsSnapshot {
  const {
    raw,
    previousCpuSample,
    previousProcessCpuTimes = null,
    elapsedMs = null,
    desktopMetrics,
    activeAgents,
    workspaces,
    daemonPid,
    daemonMemoryBytes,
    platform,
    sampledAt,
  } = params;

  const totalMemoryBytes = Math.max(0, Math.round(raw.totalMemoryBytes));
  const availableMemoryBytes = Math.max(0, Math.min(totalMemoryBytes, Math.round(raw.availableMemoryBytes)));
  const usedMemoryBytes = Math.max(0, totalMemoryBytes - availableMemoryBytes);

  const host: SystemMetricsHost = {
    cpuPercent: computeHostCpuPercent(previousCpuSample, raw.cpuSample),
    cpuCoreCount: raw.cpuSample.coreCount,
    loadAverage1m: raw.loadAverage1m,
    usedMemoryBytes,
    totalMemoryBytes,
    availableMemorySource: raw.availableMemorySource,
  };

  const processes = raw.processes;
  const childrenMap = buildChildrenMap(processes);
  const claimedPids = new Set<number>();

  // 1. haoAgent own processes (Electron main + renderers + utility + daemon) first
  // so shared PIDs are never double-counted into browsers or other buckets.
  const safeDaemonMem = Number.isFinite(daemonMemoryBytes) && daemonMemoryBytes > 0 ? Math.round(daemonMemoryBytes) : 0;
  if (daemonPid > 0) claimedPids.add(daemonPid);

  let mainBytes: number | undefined;
  let utilityBytes: number | undefined;
  const renderers: SystemMetricsHaoagent["renderers"] = [];
  let desktopMetricsAvailable = false;

  if (desktopMetrics) {
    desktopMetricsAvailable = true;
    if (typeof desktopMetrics.mainMemoryBytes === "number" && Number.isFinite(desktopMetrics.mainMemoryBytes) && desktopMetrics.mainMemoryBytes >= 0) {
      mainBytes = Math.round(desktopMetrics.mainMemoryBytes);
    }
    if (desktopMetrics.mainPid && desktopMetrics.mainPid > 0) {
      claimedPids.add(desktopMetrics.mainPid);
    }
    for (const r of desktopMetrics.renderers) {
      if (r.pid > 0) claimedPids.add(r.pid);
      renderers.push({
        pid: r.pid,
        memoryBytes: Math.max(0, Math.round(r.memoryBytes)),
        ...(r.cpuPercent !== undefined ? { cpuPercent: r.cpuPercent } : {}),
        ...(r.label ? { label: r.label } : {}),
      });
    }
    if (typeof desktopMetrics.utilityMemoryBytes === "number" && Number.isFinite(desktopMetrics.utilityMemoryBytes) && desktopMetrics.utilityMemoryBytes >= 0) {
      utilityBytes = Math.round(desktopMetrics.utilityMemoryBytes);
    }
    if (desktopMetrics.utilityPids) {
      for (const upid of desktopMetrics.utilityPids) {
        if (upid > 0) claimedPids.add(upid);
      }
    }
  }

  const rendererSum = renderers.reduce((sum, r) => sum + r.memoryBytes, 0);
  const haoagentTotalBytes = (mainBytes ?? 0) + safeDaemonMem + rendererSum + (utilityBytes ?? 0);

  const haoagent: SystemMetricsHaoagent = {
    ...(mainBytes !== undefined ? { main: mainBytes } : {}),
    daemon: safeDaemonMem,
    renderers,
    ...(utilityBytes !== undefined ? { utility: utilityBytes } : {}),
    totalMemoryBytes: haoagentTotalBytes,
    desktopMetricsAvailable,
  };

  // 2. Browsers (embedded webview webContents reported by Electron desktop).
  // When multiple unmeasured webviews share the same unclaimed OS process, split
  // process memory evenly across them to avoid double-counting.
  const browsers: SystemMetricsBrowserEntry[] = [];
  if (desktopMetrics) {
    const unmeasuredCountByPid = new Map<number, number>();
    for (const b of desktopMetrics.browsers) {
      const hasMem = typeof b.memoryBytes === "number" && Number.isFinite(b.memoryBytes);
      if (!hasMem && b.pid && b.pid > 0 && !claimedPids.has(b.pid)) {
        unmeasuredCountByPid.set(b.pid, (unmeasuredCountByPid.get(b.pid) ?? 0) + 1);
      }
    }
    const browserPidsToClaim = new Set<number>();
    for (const b of desktopMetrics.browsers) {
      let mem = typeof b.memoryBytes === "number" && Number.isFinite(b.memoryBytes) ? b.memoryBytes : null;
      if (b.pid && b.pid > 0) {
        if (mem === null && !claimedPids.has(b.pid)) {
          const proc = processes.get(b.pid);
          if (proc && typeof proc.memoryBytes === "number") {
            const shareCount = unmeasuredCountByPid.get(b.pid) ?? 1;
            mem = Math.round(proc.memoryBytes / Math.max(1, shareCount));
          }
        }
        browserPidsToClaim.add(b.pid);
      }
      browsers.push({
        label: b.label,
        ...(b.webContentsId !== undefined ? { webContentsId: b.webContentsId } : {}),
        ...(b.pid !== undefined ? { pid: b.pid } : {}),
        memoryBytes: mem,
      });
    }
    for (const pid of browserPidsToClaim) {
      claimedPids.add(pid);
    }
  }

  // 3. Running local terminals reported by desktop terminal bridge.
  const terminals: SystemMetricsTerminalEntry[] = [];
  let unmeasuredTerminalCount = 0;

  if (desktopMetrics) {
    for (const term of desktopMetrics.terminals) {
      if (term.status !== "running") continue;
      const ws = resolveWorkspaceByCwd(term.cwd, workspaces, platform);
      const measured =
        term.pid && term.pid > 0
          ? measureProcessTree(
              term.pid,
              processes,
              childrenMap,
              claimedPids,
              previousProcessCpuTimes,
              elapsedMs,
              host.cpuCoreCount
            )
          : { measured: false, memoryBytes: null, cpuPercent: null };

      if (!measured.measured || (measured.memoryBytes === null && measured.cpuPercent === null)) {
        unmeasuredTerminalCount += 1;
      }

      terminals.push({
        sessionId: term.sessionId,
        ...(term.pid !== undefined ? { pid: term.pid } : {}),
        ...(term.label ? { label: term.label } : {}),
        ...(term.shell ? { shell: term.shell } : {}),
        ...(term.cwd ? { cwd: term.cwd } : {}),
        ...(ws ? { workspaceId: ws.id, workspaceName: ws.name, workspacePath: ws.path } : {}),
        cpuPercent: measured.cpuPercent,
        memoryBytes: measured.memoryBytes,
      });
    }
  }

  // 4. Active agent sessions from CollabEngine.
  const agents: SystemMetricsAgentEntry[] = [];
  let unmeasuredAgentCount = 0;
  const daemonDescendants = collectDescendants(daemonPid, childrenMap);

  for (const agent of activeAgents) {
    const ws = resolveWorkspaceByCwd(agent.cwd, workspaces, platform);
    let rootPid = agent.pid;

    if ((!rootPid || rootPid <= 0 || !processes.has(rootPid)) && daemonDescendants.length > 0) {
      const runtimeHints = expandRuntimeHints(agent.runtimeType);
      let fallbackCandidatePid: number | undefined;
      for (const candidatePid of daemonDescendants) {
        if (claimedPids.has(candidatePid)) continue;
        const proc = processes.get(candidatePid);
        if (!proc || isProbeProcess(proc)) continue;
        const cmdMatch =
          agent.cwd && proc.commandLine
            ? textContainsWorkspacePath(proc.commandLine, agent.cwd, platform)
            : false;
        const cwdMatch =
          agent.cwd && proc.cwd ? pathHasPrefix(proc.cwd, agent.cwd, platform) : false;
        const procNameLower = (proc.name || "").toLowerCase();
        const procCmdLower = (proc.commandLine || "").toLowerCase();
        const runtimeMatch = runtimeHints.some(
          (hint) => procNameLower.includes(hint) || procCmdLower.includes(hint)
        );
        if ((cmdMatch || cwdMatch) && (runtimeHints.length === 0 || runtimeMatch)) {
          rootPid = candidatePid;
          break;
        }
        if (!fallbackCandidatePid && (cmdMatch || cwdMatch || (runtimeMatch && activeAgents.length === 1))) {
          fallbackCandidatePid = candidatePid;
        }
      }
      if ((!rootPid || rootPid <= 0) && fallbackCandidatePid !== undefined) {
        rootPid = fallbackCandidatePid;
      }
    }

    const measured =
      rootPid && rootPid > 0
        ? measureProcessTree(
            rootPid,
            processes,
            childrenMap,
            claimedPids,
            previousProcessCpuTimes,
            elapsedMs,
            host.cpuCoreCount
          )
        : { measured: false, memoryBytes: null, cpuPercent: null };

    if (!measured.measured || (measured.memoryBytes === null && measured.cpuPercent === null)) {
      unmeasuredAgentCount += 1;
    }

    agents.push({
      sessionId: agent.sessionId,
      label: agent.label,
      ...(agent.botId ? { botId: agent.botId } : {}),
      ...(agent.channelId ? { channelId: agent.channelId } : {}),
      ...(agent.runtimeType ? { runtimeType: agent.runtimeType } : {}),
      ...(agent.cwd ? { cwd: agent.cwd } : {}),
      ...(ws ? { workspaceId: ws.id, workspaceName: ws.name, workspacePath: ws.path } : {}),
      ...(rootPid && rootPid > 0 ? { pid: rootPid } : {}),
      cpuPercent: measured.cpuPercent,
      memoryBytes: measured.memoryBytes,
    });
  }

  // 5. Breakdown across the 5 agreed v1 categories (remaining processes + other terminals => otherBytes).
  const agentsBytes = agents.reduce((sum, a) => sum + (a.memoryBytes ?? 0), 0);
  const terminalsBytes = terminals.reduce((sum, t) => sum + (t.memoryBytes ?? 0), 0);
  const browsersBytes = browsers.reduce((sum, b) => sum + (b.memoryBytes ?? 0), 0);
  const trackedBytes = haoagentTotalBytes + agentsBytes + terminalsBytes + browsersBytes;
  const otherBytes = Math.max(0, usedMemoryBytes - trackedBytes);

  const breakdown: SystemMetricsBreakdown = {
    haoagentBytes: haoagentTotalBytes,
    agentsBytes,
    terminalsBytes,
    browsersBytes,
    otherBytes,
    trackedBytes,
  };

  return {
    sampledAt,
    host,
    haoagent,
    terminals,
    agents,
    browsers,
    breakdown,
    unmeasuredTerminalCount,
    ...(unmeasuredAgentCount > 0 ? { unmeasuredAgentCount } : {}),
    ...(raw.error ? { error: raw.error } : {}),
    ...(raw.errorCode ? { errorCode: raw.errorCode } : {}),
  };
}

/**
 * Lightweight IPC bridge for requesting Electron `app.getAppMetrics()`, embedded
 * browser webContents, and local terminal sessions from the parent desktop app.
 * Immediately resolves to `null` when daemon runs headless (no parent IPC).
 */
export class DesktopMetricsBridge {
  private readonly isConnectedFn: () => boolean;
  private readonly sendFn: (msg: { type: "desktop_metrics_request"; requestId: string }) => void;
  private readonly timeoutMs: number;
  private readonly pending = new Map<
    string,
    { resolve: (val: DesktopMetricsPayload | null) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private inFlightRequest: Promise<DesktopMetricsPayload | null> | null = null;
  private seq = 0;

  constructor(options?: {
    isConnected?: () => boolean;
    send?: (msg: { type: "desktop_metrics_request"; requestId: string }) => void;
    timeoutMs?: number;
  }) {
    this.isConnectedFn =
      options?.isConnected ?? (() => Boolean(process.connected && typeof process.send === "function"));
    this.sendFn =
      options?.send ??
      ((msg) => {
        if (process.connected && typeof process.send === "function") {
          process.send(msg);
        }
      });
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_DESKTOP_IPC_TIMEOUT_MS;
  }

  request(): Promise<DesktopMetricsPayload | null> {
    try {
      if (!this.isConnectedFn()) return Promise.resolve(null);
    } catch {
      return Promise.resolve(null);
    }
    if (this.inFlightRequest) {
      return this.inFlightRequest;
    }

    const requestId = `dm_${Date.now()}_${++this.seq}`;
    const promise = new Promise<DesktopMetricsPayload | null>((resolve) => {
      const finish = (value: DesktopMetricsPayload | null) => {
        if (this.inFlightRequest === promise) {
          this.inFlightRequest = null;
        }
        resolve(value);
      };
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          finish(null);
        }
      }, this.timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, { resolve: finish, timer });
      try {
        this.sendFn({ type: "desktop_metrics_request", requestId });
      } catch {
        const entry = this.pending.get(requestId);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(requestId);
          finish(null);
        }
      }
    });
    this.inFlightRequest = promise;
    return promise;
  }

  receiveResponse(msg: unknown): boolean {
    if (!isDesktopMetricsResponse(msg)) return false;
    const entry = this.pending.get(msg.requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(msg.requestId);
    entry.resolve(msg.ok && msg.metrics ? msg.metrics : null);
    return true;
  }

  lost(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(null);
    }
  }
}

export class SystemMetricsCollector {
  private readonly platform: NodeJS.Platform;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly daemonPid: number;
  private readonly readDaemonMemoryBytes: () => number;
  private readonly collectRawSample: () => Promise<RawSystemMetricsSample>;
  private readonly resolveWorkspaces: () => Promise<WorkspaceTarget[]>;
  private readonly resolveActiveAgents: () => Promise<ActiveAgentSessionRef[]>;
  private readonly resolveDesktopMetrics: () => Promise<DesktopMetricsPayload | null>;

  private cached: { expiresAt: number; snapshot: SystemMetricsSnapshot } | null = null;
  private inFlight: Promise<SystemMetricsSnapshot> | null = null;
  private previousCpuSample: HostCpuSample | null = null;
  private previousProcessCpuTimes: Map<number, number> | null = null;
  private previousSampleAtMs: number | null = null;

  constructor(options: SystemMetricsCollectorOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.daemonPid = options.daemonPid ?? process.pid;
    this.readDaemonMemoryBytes = options.readDaemonMemoryBytes ?? (() => process.memoryUsage().rss);
    this.collectRawSample =
      options.collectRawSample ?? (() => collectRawSystemMetricsSample(this.platform));
    this.resolveWorkspaces = options.resolveWorkspaces ?? (async () => []);
    this.resolveActiveAgents = options.resolveActiveAgents ?? (async () => []);
    this.resolveDesktopMetrics = options.resolveDesktopMetrics ?? (async () => null);
  }

  async collect(forceRefresh = false): Promise<SystemMetricsSnapshot> {
    const currentMs = this.now();
    if (!forceRefresh && this.cached && currentMs < this.cached.expiresAt) {
      return this.cached.snapshot;
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = (async () => {
      try {
        const [raw, workspaces, activeAgents, desktopMetrics] = await Promise.all([
          this.collectRawSample(),
          this.resolveWorkspaces().catch(() => [] as WorkspaceTarget[]),
          this.resolveActiveAgents().catch(() => [] as ActiveAgentSessionRef[]),
          this.resolveDesktopMetrics().catch(() => null),
        ]);

        const finishedAtMs = this.now();
        const elapsedMs =
          this.previousSampleAtMs !== null && finishedAtMs > this.previousSampleAtMs
            ? finishedAtMs - this.previousSampleAtMs
            : null;

        const snapshot = buildSystemMetricsSnapshot({
          raw,
          previousCpuSample: this.previousCpuSample,
          previousProcessCpuTimes: this.previousProcessCpuTimes,
          elapsedMs,
          desktopMetrics,
          activeAgents,
          workspaces,
          daemonPid: this.daemonPid,
          daemonMemoryBytes: this.readDaemonMemoryBytes(),
          platform: this.platform,
          sampledAt: new Date(finishedAtMs).toISOString(),
        });

        this.previousCpuSample = raw.cpuSample;
        const nextCpuTimes = new Map<number, number>();
        for (const proc of raw.processes.values()) {
          if (typeof proc.cpuTimeMs === "number" && Number.isFinite(proc.cpuTimeMs)) {
            nextCpuTimes.set(proc.pid, proc.cpuTimeMs);
          }
        }
        this.previousProcessCpuTimes = nextCpuTimes.size > 0 ? nextCpuTimes : null;
        this.previousSampleAtMs = finishedAtMs;

        const ttlMs = raw.error ? Math.min(this.cacheTtlMs, 1000) : this.cacheTtlMs;
        this.cached = {
          expiresAt: finishedAtMs + ttlMs,
          snapshot,
        };
        return snapshot;
      } catch (err) {
        const finishedAtMs = this.now();
        const totalMemoryBytes = Math.max(0, os.totalmem());
        const availableMemoryBytes = Math.max(0, Math.min(totalMemoryBytes, os.freemem()));
        const usedMemoryBytes = Math.max(0, totalMemoryBytes - availableMemoryBytes);
        const rawDaemonMem = (() => {
          try {
            const v = this.readDaemonMemoryBytes();
            return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
          } catch {
            return 0;
          }
        })();
        const daemonMem = rawDaemonMem;
        const snapshot: SystemMetricsSnapshot = {
          sampledAt: new Date(finishedAtMs).toISOString(),
          host: {
            cpuPercent: null,
            cpuCoreCount: os.cpus().length || 1,
            loadAverage1m: this.platform === "win32" ? null : round2(os.loadavg()[0] ?? 0),
            usedMemoryBytes,
            totalMemoryBytes,
            availableMemorySource: "freemem",
          },
          haoagent: {
            daemon: daemonMem,
            renderers: [],
            totalMemoryBytes: daemonMem,
            desktopMetricsAvailable: false,
          },
          terminals: [],
          agents: [],
          browsers: [],
          breakdown: {
            haoagentBytes: daemonMem,
            agentsBytes: 0,
            terminalsBytes: 0,
            browsersBytes: 0,
            otherBytes: Math.max(0, usedMemoryBytes - daemonMem),
            trackedBytes: daemonMem,
          },
          unmeasuredTerminalCount: 0,
          error: sanitizeMetricsError(err),
          errorCode: "collection_failed",
        };
        this.cached = {
          expiresAt: finishedAtMs + Math.min(this.cacheTtlMs, 1000),
          snapshot,
        };
        return snapshot;
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = promise;
    return promise;
  }
}
