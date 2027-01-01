import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ListeningPortEntry,
  ListeningPortFamily,
  ListeningPortsErrorCode,
  ListeningPortsResponse,
} from "@haoagent/shared";

const execFileAsync = promisify(execFile);

const DEFAULT_CACHE_TTL_MS = 2500;
const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_PARENT_CHAIN_DEPTH = 16;

export interface WorkspaceTarget {
  id: string;
  path: string;
  name: string;
  kind: "project" | "worktree" | "channel";
}

export interface RawListeningSocket {
  port: number;
  pid: number;
  address: string;
  family: ListeningPortFamily;
  processName?: string;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  parentPid?: number;
  cwd?: string;
  executablePath?: string;
  commandLine?: string;
}

export interface RawPortsSnapshot {
  sockets: RawListeningSocket[];
  processes: Map<number, ProcessInfo>;
  error?: string;
  errorCode?: ListeningPortsErrorCode;
}

export interface PortsScannerOptions {
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  now?: () => number;
  collectRawSnapshot?: () => Promise<RawPortsSnapshot>;
  resolveWorkspaces?: () => Promise<WorkspaceTarget[]>;
}

/** Trim trailing "/" characters in O(n) without polynomial regex backtracking. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** Strip surrounding ASCII whitespace or brackets/quotes without backtracking regexes. */
function stripQuotes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === "\"" || value[start] === "'")) start += 1;
  while (end > start && (value[end - 1] === "\"" || value[end - 1] === "'")) end -= 1;
  return value.slice(start, end);
}

/**
 * Normalize a filesystem path for prefix comparison across platforms.
 * Handles Windows extended-length prefixes (\\?\, \\?\UNC\), slash direction,
 * trailing slashes, and drive-letter/path case folding on win32.
 */
export function normalizePathForMatch(
  rawPath: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (!rawPath) return "";
  let value = stripQuotes(rawPath.trim());
  if (!value) return "";

  if (platform === "win32") {
    const upperPrefix = value.slice(0, 8).toUpperCase();
    if (upperPrefix === "\\\\?\\UNC\\" || upperPrefix === "//?/UNC/") {
      value = "//" + value.slice(8);
    } else if (value.startsWith("\\\\?\\") || value.startsWith("//?/")) {
      value = value.slice(4);
    } else if (value.startsWith("\\\\.\\") || value.startsWith("//./")) {
      value = value.slice(4);
    }
  }

  value = value.replaceAll("\\", "/");
  // Collapse duplicate separators (preserve leading "//" for UNC paths).
  const isUnc = platform === "win32" && value.startsWith("//");
  let collapsed = "";
  let prevSlash = false;
  for (let i = isUnc ? 2 : 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "/") {
      if (!prevSlash) {
        collapsed += "/";
        prevSlash = true;
      }
    } else {
      collapsed += ch;
      prevSlash = false;
    }
  }
  value = isUnc ? "//" + collapsed : collapsed;

  if (platform === "win32") {
    if (value.length === 2 && value[1] === ":") {
      value += "/";
    } else if (!(value.length === 3 && value[1] === ":" && value[2] === "/")) {
      value = trimTrailingSlashes(value);
      if (value.length === 2 && value[1] === ":") value += "/";
    }
    value = value.toLowerCase();
  } else if (value.length > 1) {
    value = trimTrailingSlashes(value) || "/";
  }

  return value;
}

/**
 * Boundary-aware directory prefix check.
 * Ensures "D:/repo-evil" never matches "D:/repo".
 */
export function pathHasPrefix(
  candidatePath: string,
  workspacePrefix: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const candidate = normalizePathForMatch(candidatePath, platform);
  const prefix = normalizePathForMatch(workspacePrefix, platform);
  if (!candidate || !prefix) return false;
  if (candidate === prefix) return true;
  const boundedPrefix = prefix.endsWith("/") ? prefix : prefix + "/";
  return candidate.startsWith(boundedPrefix);
}

function isBoundaryBefore(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\"" ||
    ch === "'" ||
    ch === "=" ||
    ch === "," ||
    ch === ";" ||
    ch === "(" ||
    ch === "[" ||
    ch === "{"
  );
}

function isBoundaryAfter(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === "/" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\"" ||
    ch === "'" ||
    ch === "," ||
    ch === ";" ||
    ch === ")" ||
    ch === "]" ||
    ch === "}"
  );
}

/**
 * Normalize a command line string so path matching is slash- and case-consistent
 * without compiling dynamic RegExp patterns.
 */
function normalizeTextForPathSearch(text: string, platform: NodeJS.Platform): string {
  if (!text) return "";
  let value = text;
  if (platform === "win32") {
    value = value.replaceAll("\\\\?\\UNC\\", "//").replaceAll("\\\\?\\", "").replaceAll("//?/", "");
  }
  value = value.replaceAll("\\", "/");
  // Collapse runs of "/" into single "/" in linear time.
  let out = "";
  let prevSlash = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "/") {
      if (!prevSlash) {
        out += "/";
        prevSlash = true;
      }
    } else {
      out += ch;
      prevSlash = false;
    }
  }
  return platform === "win32" ? out.toLowerCase() : out;
}

export function textContainsWorkspacePath(
  text: string,
  workspacePrefix: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const prefix = normalizePathForMatch(workspacePrefix, platform);
  if (!text || !prefix) return false;
  // Never match bare filesystem roots inside arbitrary command lines.
  if (prefix === "/" || (platform === "win32" && /^[a-z]:\/$/.test(prefix))) {
    return false;
  }
  const haystack = normalizeTextForPathSearch(text, platform);
  let fromIndex = 0;
  while (fromIndex <= haystack.length - prefix.length) {
    const idx = haystack.indexOf(prefix, fromIndex);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = idx + prefix.length < haystack.length ? haystack[idx + prefix.length] : undefined;
    if (isBoundaryBefore(before) && isBoundaryAfter(after)) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

interface NormalizedWorkspaceTarget {
  target: WorkspaceTarget;
  normalizedPath: string;
}

function prepareWorkspaceTargets(
  workspaces: WorkspaceTarget[],
  platform: NodeJS.Platform
): NormalizedWorkspaceTarget[] {
  const byPath = new Map<string, WorkspaceTarget>();
  for (const ws of workspaces) {
    const normalized = normalizePathForMatch(ws.path, platform);
    if (!normalized) continue;
    // Skip bare roots so system processes are not misattributed to a drive.
    if (normalized === "/" || (platform === "win32" && /^[a-z]:\/$/.test(normalized))) {
      continue;
    }
    const existing = byPath.get(normalized);
    if (!existing) {
      byPath.set(normalized, ws);
      continue;
    }
    // Prefer project > worktree > channel when the exact same directory is registered twice.
    const rank = { project: 3, worktree: 2, channel: 1 };
    if (rank[ws.kind] > rank[existing.kind]) {
      byPath.set(normalized, ws);
    }
  }
  return Array.from(byPath.entries())
    .map(([normalizedPath, target]) => ({ target, normalizedPath }))
    .sort((a, b) => b.normalizedPath.length - a.normalizedPath.length);
}

function matchProcessToWorkspace(
  proc: ProcessInfo,
  sortedWorkspaces: NormalizedWorkspaceTarget[],
  platform: NodeJS.Platform
): WorkspaceTarget | undefined {
  // 1. Exact/child cwd match (highest signal, longest workspace prefix first).
  if (proc.cwd) {
    for (const entry of sortedWorkspaces) {
      if (pathHasPrefix(proc.cwd, entry.normalizedPath, platform)) {
        return entry.target;
      }
    }
  }
  // 2. Executable path inside a workspace.
  if (proc.executablePath) {
    for (const entry of sortedWorkspaces) {
      if (pathHasPrefix(proc.executablePath, entry.normalizedPath, platform)) {
        return entry.target;
      }
    }
  }
  // 3. Command line referencing a workspace path (boundary-checked).
  if (proc.commandLine) {
    for (const entry of sortedWorkspaces) {
      if (textContainsWorkspacePath(proc.commandLine, entry.normalizedPath, platform)) {
        return entry.target;
      }
    }
  }
  return undefined;
}

export function attributePidToWorkspace(
  pid: number,
  processMap: Map<number, ProcessInfo>,
  workspaces: WorkspaceTarget[] | NormalizedWorkspaceTarget[],
  platform: NodeJS.Platform = process.platform
): WorkspaceTarget | undefined {
  if (!Number.isFinite(pid) || pid <= 0 || workspaces.length === 0) return undefined;
  const sorted =
    "normalizedPath" in workspaces[0]
      ? (workspaces as NormalizedWorkspaceTarget[])
      : prepareWorkspaceTargets(workspaces as WorkspaceTarget[], platform);

  const visited = new Set<number>();
  let currentPid: number | undefined = pid;
  for (let depth = 0; depth <= MAX_PARENT_CHAIN_DEPTH; depth += 1) {
    if (!currentPid || currentPid <= 0 || visited.has(currentPid)) break;
    visited.add(currentPid);
    const proc = processMap.get(currentPid);
    if (!proc) break;
    const matched = matchProcessToWorkspace(proc, sorted, platform);
    if (matched) return matched;
    if (!proc.parentPid || proc.parentPid === currentPid || proc.parentPid <= 1) break;
    currentPid = proc.parentPid;
  }
  return undefined;
}

/** Parse "127.0.0.1:18790", "[::1]:5173", "*:3000", or "0.0.0.0:80". */
export function parseEndpoint(endpoint: string): { address: string; port: number; family: ListeningPortFamily } | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1 || trimmed[closeIdx + 1] !== ":") return null;
    const address = trimmed.slice(1, closeIdx);
    const portStr = trimmed.slice(closeIdx + 2);
    const port = Number(portStr);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { address, port, family: "ipv6" };
  }

  const sepIdx = trimmed.lastIndexOf(":");
  if (sepIdx <= 0) return null;
  const rawAddress = trimmed.slice(0, sepIdx);
  const portStr = trimmed.slice(sepIdx + 1);
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;

  const isIpv6 = rawAddress.includes(":");
  const address = rawAddress === "*" ? (isIpv6 ? "::" : "0.0.0.0") : rawAddress;
  return { address, port, family: isIpv6 ? "ipv6" : "ipv4" };
}

const NON_LISTENING_TCP_STATES = new Set([
  "BOUND",
  "CLOSED",
  "CLOSE_WAIT",
  "CLOSING",
  "DELETE_TCB",
  "ESTABLISHED",
  "FIN_WAIT_1",
  "FIN_WAIT_2",
  "LAST_ACK",
  "SYN_RCVD",
  "SYN_RECEIVED",
  "SYN_SENT",
  "TIME_WAIT",
]);

function isZeroForeignEndpoint(endpoint: string): boolean {
  return endpoint === "0.0.0.0:0" || endpoint === "[::]:0" || endpoint === "*:*" || endpoint === "*:0";
}

/** Parse Windows `netstat -ano` output into listening TCP sockets (IPv4 & IPv6). */
export function parseWindowsNetstat(output: string): RawListeningSocket[] {
  const results: RawListeningSocket[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const proto = parts[0].toUpperCase();
    if (proto !== "TCP" && proto !== "TCPV6") continue;
    const localEndpoint = parts[1];
    const foreignEndpoint = parts[2];
    const stateUpper = parts[3].toUpperCase();
    const pidStr = parts[parts.length - 1];
    if (!/^\d+$/.test(pidStr)) continue;
    const isListening =
      stateUpper === "LISTENING" ||
      stateUpper === "LISTEN" ||
      (isZeroForeignEndpoint(foreignEndpoint) && !NON_LISTENING_TCP_STATES.has(stateUpper));
    if (!isListening) continue;

    const parsed = parseEndpoint(localEndpoint);
    if (!parsed) continue;
    const pid = Number(pidStr);
    if (!Number.isInteger(pid) || pid < 0) continue;
    results.push({
      port: parsed.port,
      pid,
      address: parsed.address,
      family: proto === "TCPV6" ? "ipv6" : parsed.family,
    });
  }
  return results;
}

/** Parse PowerShell `Get-NetTCPConnection -State Listen | ConvertTo-Json -Compress`. */
export function parseWindowsTcpConnectionsJson(output: string): RawListeningSocket[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const results: RawListeningSocket[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawAddr = typeof rec.LocalAddress === "string" ? rec.LocalAddress.trim() : "";
    const port = Number(rec.LocalPort);
    const pid = Number(rec.OwningProcess);
    if (!rawAddr || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    if (!Number.isInteger(pid) || pid < 0) continue;
    results.push({
      port,
      pid,
      address: rawAddr,
      family: rawAddr.includes(":") ? "ipv6" : "ipv4",
    });
  }
  return results;
}

/** Parse PowerShell `Get-CimInstance Win32_Process | ConvertTo-Json -Compress`. */
export function parseWindowsProcessesJson(output: string): Map<number, ProcessInfo> {
  const map = new Map<number, ProcessInfo>();
  const trimmed = output.trim();
  if (!trimmed) return map;
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const pid = Number(rec.ProcessId);
    if (!Number.isInteger(pid) || pid < 0) continue;
    const parentPidNum = Number(rec.ParentProcessId);
    const name = typeof rec.Name === "string" && rec.Name.trim() ? rec.Name.trim() : `pid-${pid}`;
    map.set(pid, {
      pid,
      name,
      parentPid: Number.isInteger(parentPidNum) && parentPidNum > 0 ? parentPidNum : undefined,
      executablePath: typeof rec.ExecutablePath === "string" && rec.ExecutablePath.trim() ? rec.ExecutablePath.trim() : undefined,
      commandLine: typeof rec.CommandLine === "string" && rec.CommandLine.trim() ? rec.CommandLine : undefined,
    });
  }
  return map;
}

/** Parse `tasklist /FO CSV /NH` as a lightweight fallback for Windows process names. */
export function parseWindowsTasklistCsv(output: string): Map<number, ProcessInfo> {
  const map = new Map<number, ProcessInfo>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("\"")) continue;
    const fields: string[] = [];
    let i = 0;
    while (i < line.length && fields.length < 3) {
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
    map.set(pid, { pid, name: fields[0] || `pid-${pid}` });
  }
  return map;
}

/** Parse macOS / Unix `lsof -nP -iTCP -sTCP:LISTEN` tabular output. */
export function parseMacLsofSockets(output: string): RawListeningSocket[] {
  const results: RawListeningSocket[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("COMMAND ")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 9) continue;
    const processName = parts[0].replaceAll("\\x20", " ");
    const pid = Number(parts[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const isListenToken = parts[parts.length - 1] === "(LISTEN)";
    const endpointToken = isListenToken ? parts[parts.length - 2] : parts[parts.length - 1];
    const parsed = parseEndpoint(endpointToken);
    if (!parsed) continue;
    const familyToken = (parts[4] || "").toUpperCase();
    const family: ListeningPortFamily = familyToken === "IPV6" ? "ipv6" : parsed.family;
    results.push({
      port: parsed.port,
      pid,
      address: parsed.address,
      family,
      processName,
    });
  }
  return results;
}

/** Parse `lsof -nP -a -d cwd -p <pids> -F pn` output into pid -> cwd map. */
export function parseLsofCwd(output: string): Map<number, string> {
  const map = new Map<number, string>();
  let currentPid: number | undefined;
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === "p") {
      const pid = Number(value);
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } else if (tag === "n" && currentPid !== undefined && value.trim()) {
      map.set(currentPid, value.trim());
    }
  }
  return map;
}

/**
 * Parse `ps -e -o pid=,ppid=,args=` output into ProcessInfo map (macOS/Linux).
 * Avoids `comm=` splitting bugs when executable paths contain spaces.
 * `name` is intentionally left empty so socket-level process names (lsof/ss) take precedence.
 */
export function parsePsArgsOutput(output: string): Map<number, ProcessInfo> {
  const map = new Map<number, ProcessInfo>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const args = match[3].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    map.set(pid, {
      pid,
      parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
      name: "",
      commandLine: args || undefined,
    });
  }
  return map;
}

/** Parse `ps -e -o pid=,ppid=,comm=,args=` output into ProcessInfo map (macOS/Linux). */
export function parsePsOutput(output: string): Map<number, ProcessInfo> {
  const map = new Map<number, ProcessInfo>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const comm = match[3];
    const args = match[4]?.trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    map.set(pid, {
      pid,
      parentPid: Number.isInteger(parentPid) && parentPid > 0 ? parentPid : undefined,
      name: path.basename(comm) || comm,
      executablePath: comm.startsWith("/") ? comm : undefined,
      commandLine: args || undefined,
    });
  }
  return map;
}

/** Parse Linux `ss -ltnpH` output into listening TCP sockets. */
export function parseLinuxSs(output: string): RawListeningSocket[] {
  const results: RawListeningSocket[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const state = parts[0].toUpperCase();
    if (state !== "LISTEN" && state !== "LISTENING") continue;
    const localEndpoint = parts[3];
    const parsed = parseEndpoint(localEndpoint);
    if (!parsed) continue;
    const usersChunk = parts.slice(5).join(" ");
    const users = extractSsUsers(usersChunk);
    if (users.length === 0) {
      results.push({
        port: parsed.port,
        pid: 0,
        address: parsed.address,
        family: parsed.family,
      });
      continue;
    }
    for (const user of users) {
      results.push({
        port: parsed.port,
        pid: user.pid,
        address: parsed.address,
        family: parsed.family,
        processName: user.name,
      });
    }
  }
  return results;
}

function extractSsUsers(chunk: string): Array<{ pid: number; name?: string }> {
  const out: Array<{ pid: number; name?: string }> = [];
  if (!chunk) return out;
  let idx = 0;
  while (idx < chunk.length) {
    const start = chunk.indexOf("(\"", idx);
    if (start === -1) break;
    const nameEnd = chunk.indexOf("\",", start + 2);
    if (nameEnd === -1) break;
    const name = chunk.slice(start + 2, nameEnd);
    const pidKey = chunk.indexOf("pid=", nameEnd + 2);
    const closeParen = chunk.indexOf(")", nameEnd + 2);
    if (pidKey !== -1 && (closeParen === -1 || pidKey < closeParen)) {
      let end = pidKey + 4;
      while (end < chunk.length && chunk.charCodeAt(end) >= 48 && chunk.charCodeAt(end) <= 57) {
        end += 1;
      }
      const pid = Number(chunk.slice(pidKey + 4, end));
      if (Number.isInteger(pid) && pid > 0) {
        out.push({ pid, name: name || undefined });
      }
    }
    idx = closeParen === -1 ? nameEnd + 2 : closeParen + 1;
  }
  return out;
}

function decodeProcHexIpv4(hex: string): string | null {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return null;
  const octets = [
    parseInt(hex.slice(6, 8), 16),
    parseInt(hex.slice(4, 6), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(0, 2), 16),
  ];
  return octets.join(".");
}

function decodeProcHexIpv6(hex: string): string | null {
  if (!/^[0-9A-Fa-f]{32}$/.test(hex)) return null;
  const groups: string[] = [];
  for (let word = 0; word < 4; word += 1) {
    const chunk = hex.slice(word * 8, word * 8 + 8);
    // Each 32-bit word is little-endian in /proc/net/tcp6.
    const reversed = chunk.slice(6, 8) + chunk.slice(4, 6) + chunk.slice(2, 4) + chunk.slice(0, 2);
    groups.push(reversed.slice(0, 4).toLowerCase());
    groups.push(reversed.slice(4, 8).toLowerCase());
  }
  const allZero = groups.every((g) => g === "0000");
  if (allZero) return "::";
  const isLoopback = groups.slice(0, 7).every((g) => g === "0000") && groups[7] === "0001";
  if (isLoopback) return "::1";
  return groups.map((g) => g.replace(/^0+/, "") || "0").join(":");
}

/** Parse Linux `/proc/net/tcp` or `/proc/net/tcp6` content (state `0A` = LISTEN). */
export function parseLinuxProcNetTcp(
  output: string,
  family: ListeningPortFamily,
  inodeToPid?: Map<string, number>
): RawListeningSocket[] {
  const results: RawListeningSocket[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("sl ")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 10) continue;
    const state = parts[3].toUpperCase();
    if (state !== "0A") continue;
    const localParts = parts[1].split(":");
    if (localParts.length !== 2) continue;
    const address =
      family === "ipv6" ? decodeProcHexIpv6(localParts[0]) : decodeProcHexIpv4(localParts[0]);
    const port = parseInt(localParts[1], 16);
    if (!address || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const inode = parts[9];
    const pid = inodeToPid?.get(inode) ?? 0;
    results.push({ port, pid, address, family });
  }
  return results;
}

/** Pure builder turning raw sockets, process metadata, and workspaces into the API response. */
export function buildListeningPortsResponse(
  sockets: RawListeningSocket[],
  processMap: Map<number, ProcessInfo>,
  workspaces: WorkspaceTarget[],
  options?: {
    platform?: NodeJS.Platform;
    scannedAt?: string;
    error?: string;
    errorCode?: ListeningPortsErrorCode;
  }
): ListeningPortsResponse {
  const platform = options?.platform ?? process.platform;
  const scannedAt = options?.scannedAt ?? new Date().toISOString();
  const sortedWorkspaces = prepareWorkspaceTargets(workspaces, platform);
  const seen = new Set<string>();
  const ports: ListeningPortEntry[] = [];

  for (const sock of sockets) {
    if (!Number.isInteger(sock.port) || sock.port <= 0 || sock.port > 65535) continue;
    const dedupKey = `${sock.family}|${sock.address}|${sock.port}|${sock.pid}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const proc = sock.pid > 0 ? processMap.get(sock.pid) : undefined;
    const processName =
      proc?.name ||
      sock.processName ||
      (sock.pid === 0 ? "unknown" : sock.pid === 4 && platform === "win32" ? "System" : `pid-${sock.pid}`);
    const matched = attributePidToWorkspace(sock.pid, processMap, sortedWorkspaces, platform);

    if (matched) {
      ports.push({
        port: sock.port,
        pid: sock.pid,
        processName,
        address: sock.address,
        family: sock.family,
        workspaceId: matched.id,
        workspacePath: matched.path,
        workspaceName: matched.name,
        external: false,
      });
    } else {
      ports.push({
        port: sock.port,
        pid: sock.pid,
        processName,
        address: sock.address,
        family: sock.family,
        external: true,
      });
    }
  }

  ports.sort((a, b) => {
    if (a.external !== b.external) return a.external ? 1 : -1;
    if (!a.external) {
      const nameCmp = (a.workspaceName ?? "").localeCompare(b.workspaceName ?? "");
      if (nameCmp !== 0) return nameCmp;
    }
    if (a.port !== b.port) return a.port - b.port;
    const addrCmp = a.address.localeCompare(b.address);
    if (addrCmp !== 0) return addrCmp;
    return a.pid - b.pid;
  });

  let workspaceCount = 0;
  let externalCount = 0;
  for (const entry of ports) {
    if (entry.external) externalCount += 1;
    else workspaceCount += 1;
  }

  return {
    ports,
    counts: {
      workspace: workspaceCount,
      external: externalCount,
    },
    scannedAt,
    ...(options?.error ? { error: options.error } : {}),
    ...(options?.errorCode ? { errorCode: options.errorCode } : {}),
  };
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

async function runWindowsPowerShell(script: string): Promise<string> {
  const wrapped = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`;
  let lastError: unknown;
  for (const bin of resolveWindowsPowerShellCandidates()) {
    try {
      return await runCmd(bin, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrapped]);
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") continue;
      throw err;
    }
  }
  throw lastError ?? new Error("PowerShell executable not found");
}

function formatError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, " ").trim().slice(0, 300) || "Port enumeration failed";
}

async function collectWindowsSnapshot(): Promise<RawPortsSnapshot> {
  const errors: string[] = [];
  let sockets: RawListeningSocket[] = [];
  let processes = new Map<number, ProcessInfo>();

  const socketsPromise = (async () => {
    try {
      const out = await runCmd("netstat", ["-ano"]);
      const parsed = parseWindowsNetstat(out);
      if (parsed.length > 0) return parsed;
    } catch (err) {
      errors.push(`netstat: ${formatError(err)}`);
    }
    try {
      const out = await runWindowsPowerShell(
        "Get-NetTCPConnection -State Listen -ErrorAction Stop | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress"
      );
      return parseWindowsTcpConnectionsJson(out);
    } catch (err) {
      errors.push(`Get-NetTCPConnection: ${formatError(err)}`);
      return [];
    }
  })();

  const procsPromise = (async () => {
    try {
      const out = await runWindowsPowerShell(
        "Get-CimInstance Win32_Process -Property ProcessId,Name,ParentProcessId,ExecutablePath,CommandLine -ErrorAction Stop | Select-Object ProcessId,Name,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
      );
      return parseWindowsProcessesJson(out);
    } catch (err) {
      errors.push(`Win32_Process: ${formatError(err)}`);
    }
    try {
      const out = await runCmd("tasklist", ["/FO", "CSV", "/NH"]);
      return parseWindowsTasklistCsv(out);
    } catch (err) {
      errors.push(`tasklist: ${formatError(err)}`);
      return new Map<number, ProcessInfo>();
    }
  })();

  [sockets, processes] = await Promise.all([socketsPromise, procsPromise]);

  if (sockets.length === 0 && errors.length > 0) {
    return {
      sockets: [],
      processes,
      error: errors.join("; ").slice(0, 300),
      errorCode: "enumeration_failed",
    };
  }
  if (sockets.length > 0 && processes.size === 0 && errors.length > 0) {
    return {
      sockets,
      processes,
      error: errors.join("; ").slice(0, 300),
      errorCode: "enumeration_failed",
    };
  }
  return { sockets, processes };
}

function resolveUnixBinary(name: string, fallbacks: string[]): string {
  for (const full of fallbacks) {
    if (fs.existsSync(full)) return full;
  }
  return name;
}

async function collectMacSnapshot(): Promise<RawPortsSnapshot> {
  const lsofBin = resolveUnixBinary("lsof", ["/usr/sbin/lsof", "/usr/bin/lsof"]);
  const psBin = resolveUnixBinary("ps", ["/bin/ps", "/usr/bin/ps"]);
  let sockets: RawListeningSocket[] = [];
  let processes = new Map<number, ProcessInfo>();

  try {
    const lsofOut = await runCmd(lsofBin, ["-nP", "-iTCP", "-sTCP:LISTEN"]);
    sockets = parseMacLsofSockets(lsofOut);
  } catch (err) {
    const execErr = err as { code?: unknown; stdout?: string; stderr?: string };
    // lsof exits with code 1 and empty output when no sockets match the filter.
    const noMatches =
      execErr?.code === 1 &&
      !(execErr.stdout && execErr.stdout.trim()) &&
      !(execErr.stderr && execErr.stderr.trim());
    if (!noMatches) {
      return {
        sockets: [],
        processes,
        error: formatError(err),
        errorCode: "enumeration_failed",
      };
    }
    sockets = [];
  }

  try {
    const psOut = await runCmd(psBin, ["-e", "-o", "pid=,ppid=,args="]);
    processes = parsePsArgsOutput(psOut);
  } catch {
    // Non-fatal: we still have socket-level process names from lsof.
  }

  const pidsToQuery = new Set<number>();
  for (const sock of sockets) {
    if (sock.pid > 0) pidsToQuery.add(sock.pid);
  }
  // Include immediate parent PIDs so cwd fallback works across shells/wrappers.
  for (const pid of Array.from(pidsToQuery)) {
    const proc = processes.get(pid);
    if (proc?.parentPid && proc.parentPid > 1) pidsToQuery.add(proc.parentPid);
  }

  if (pidsToQuery.size > 0) {
    try {
      const pidList = Array.from(pidsToQuery).slice(0, 200).join(",");
      const cwdOut = await runCmd(lsofBin, ["-nP", "-a", "-d", "cwd", "-p", pidList, "-F", "pn"]);
      const cwdMap = parseLsofCwd(cwdOut);
      for (const [pid, cwd] of cwdMap) {
        const existing = processes.get(pid);
        if (existing) existing.cwd = cwd;
        else processes.set(pid, { pid, name: `pid-${pid}`, cwd });
      }
    } catch {
      // Non-fatal: permissions or transient exits can omit cwd entries.
    }
  }

  return { sockets, processes };
}

function readProcInodeMap(): Map<string, number> {
  const map = new Map<string, number>();
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const fdDir = `/proc/${entry}/fd`;
    let fds: string[];
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`${fdDir}/${fd}`);
        if (target.startsWith("socket:[") && target.endsWith("]")) {
          const inode = target.slice(8, -1);
          if (inode) map.set(inode, pid);
        }
      } catch {
        // Ignore vanished or unreadable fds.
      }
    }
  }
  return map;
}

function enrichLinuxProcessFromProc(pid: number, existing?: ProcessInfo): ProcessInfo | undefined {
  if (pid <= 0) return existing;
  const procDir = `/proc/${pid}`;
  if (!fs.existsSync(procDir)) return existing;
  const info: ProcessInfo = existing ? { ...existing } : { pid, name: `pid-${pid}` };
  try {
    if (!info.cwd) info.cwd = fs.readlinkSync(`${procDir}/cwd`);
  } catch {}
  try {
    if (!info.executablePath) info.executablePath = fs.readlinkSync(`${procDir}/exe`);
  } catch {}
  try {
    if (!info.commandLine) {
      const cmdRaw = fs.readFileSync(`${procDir}/cmdline`, "utf8");
      const cmd = cmdRaw.replaceAll("\0", " ").trim();
      if (cmd) info.commandLine = cmd;
    }
  } catch {}
  try {
    if (!info.parentPid || info.name === `pid-${pid}`) {
      const stat = fs.readFileSync(`${procDir}/stat`, "utf8");
      const closeIdx = stat.lastIndexOf(")");
      const openIdx = stat.indexOf("(");
      if (openIdx !== -1 && closeIdx > openIdx) {
        if (info.name === `pid-${pid}`) info.name = stat.slice(openIdx + 1, closeIdx);
        const after = stat.slice(closeIdx + 2).split(/\s+/);
        const ppid = Number(after[1]);
        if (Number.isInteger(ppid) && ppid > 0) info.parentPid = ppid;
      }
    }
  } catch {}
  return info;
}

async function collectLinuxSnapshot(): Promise<RawPortsSnapshot> {
  const ssBin = resolveUnixBinary("ss", ["/usr/sbin/ss", "/usr/bin/ss", "/bin/ss"]);
  const psBin = resolveUnixBinary("ps", ["/bin/ps", "/usr/bin/ps"]);
  let sockets: RawListeningSocket[] = [];
  let ssError: string | undefined;

  try {
    const ssOut = await runCmd(ssBin, ["-ltnpH"]);
    sockets = parseLinuxSs(ssOut);
  } catch (err) {
    ssError = formatError(err);
    const inodeMap = readProcInodeMap();
    for (const [file, family] of [
      ["/proc/net/tcp", "ipv4"],
      ["/proc/net/tcp6", "ipv6"],
    ] as const) {
      try {
        const content = fs.readFileSync(file, "utf8");
        sockets.push(...parseLinuxProcNetTcp(content, family, inodeMap));
      } catch {}
    }
    if (sockets.length === 0) {
      return {
        sockets: [],
        processes: new Map(),
        error: ssError,
        errorCode: "enumeration_failed",
      };
    }
  }

  let processes = new Map<number, ProcessInfo>();
  try {
    const psOut = await runCmd(psBin, ["-e", "-o", "pid=,ppid=,comm=,args="]);
    processes = parsePsOutput(psOut);
  } catch {}

  const queue = new Set<number>();
  for (const sock of sockets) {
    if (sock.pid > 0) queue.add(sock.pid);
  }
  const enriched = new Set<number>();
  for (const pid of queue) {
    let current: number | undefined = pid;
    for (let depth = 0; depth <= MAX_PARENT_CHAIN_DEPTH && current && current > 1; depth += 1) {
      if (enriched.has(current)) break;
      enriched.add(current);
      const next = enrichLinuxProcessFromProc(current, processes.get(current));
      if (!next) break;
      processes.set(current, next);
      current = next.parentPid;
    }
  }

  return { sockets, processes };
}

export async function collectSystemPortsSnapshot(
  platform: NodeJS.Platform = process.platform
): Promise<RawPortsSnapshot> {
  if (platform === "win32") return collectWindowsSnapshot();
  if (platform === "darwin") return collectMacSnapshot();
  if (platform === "linux") return collectLinuxSnapshot();
  return {
    sockets: [],
    processes: new Map(),
    error: `Unsupported platform: ${platform}`,
    errorCode: "unsupported_platform",
  };
}

export class PortsScanner {
  private readonly platform: NodeJS.Platform;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly collectRawSnapshot: () => Promise<RawPortsSnapshot>;
  private readonly resolveWorkspaces: () => Promise<WorkspaceTarget[]>;

  private cached: { expiresAt: number; response: ListeningPortsResponse } | null = null;
  private inFlight: Promise<ListeningPortsResponse> | null = null;

  constructor(options: PortsScannerOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
    this.collectRawSnapshot =
      options.collectRawSnapshot ?? (() => collectSystemPortsSnapshot(this.platform));
    this.resolveWorkspaces = options.resolveWorkspaces ?? (async () => []);
  }

  async scan(forceRefresh = false): Promise<ListeningPortsResponse> {
    const currentMs = this.now();
    if (!forceRefresh && this.cached && currentMs < this.cached.expiresAt) {
      return this.cached.response;
    }
    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = (async () => {
      try {
        const [raw, workspaces] = await Promise.all([
          this.collectRawSnapshot(),
          this.resolveWorkspaces().catch(() => [] as WorkspaceTarget[]),
        ]);
        const response = buildListeningPortsResponse(raw.sockets, raw.processes, workspaces, {
          platform: this.platform,
          scannedAt: new Date(this.now()).toISOString(),
          error: raw.error,
          errorCode: raw.errorCode,
        });
        const ttlMs = raw.error ? Math.min(this.cacheTtlMs, 1000) : this.cacheTtlMs;
        this.cached = {
          expiresAt: this.now() + ttlMs,
          response,
        };
        return response;
      } catch (err) {
        const response: ListeningPortsResponse = {
          ports: [],
          counts: { workspace: 0, external: 0 },
          scannedAt: new Date(this.now()).toISOString(),
          error: formatError(err),
          errorCode: "enumeration_failed",
        };
        this.cached = {
          expiresAt: this.now() + Math.min(this.cacheTtlMs, 1000),
          response,
        };
        return response;
      } finally {
        this.inFlight = null;
      }
    })();

    this.inFlight = promise;
    return promise;
  }
}
