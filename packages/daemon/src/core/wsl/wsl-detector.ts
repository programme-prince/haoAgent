import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import type { WslDiscoveryResult, WslDistroInfo } from "@haoagent/shared";

const FILTERED_DISTROS = new Set(["docker-desktop", "docker-desktop-data"]);
// Localized Windows wsl.exe markers encoded with Unicode escapes to keep non-UI parser regexes clean.
const DEFAULT_MARKER_RE = /\(\s*(?:default|\u9ed8\u8ba4(?:\u503c)?|\u9810\u8a2d|d\u00e9faut|standard|predeterminado|\u65e2\u5b9a)\s*\)$/i;
const RUNNING_RE = /^(?:running|\u6b63\u5728\u8fd0\u884c|\u8fd0\u884c\u4e2d|\u57f7\u884c\u4e2d|en cours|wird ausgef\u00fchrt|en ejecuci\u00f3n|\u5b9f\u884c\u4e2d)$/i;
const STOPPED_RE = /^(?:stopped|\u5df2\u505c\u6b62|\u505c\u6b62|\u5df2\u505c\u7528|arr\u00eat\u00e9|angehalten|detenido|\u505c\u6b62\u4e2d)$/i;

export interface WslRegistryEntry {
  guid?: string;
  name: string;
  version?: 1 | 2;
  basePath?: string;
  isDefault?: boolean;
}

export interface WslExecBufferResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

export type WslExecBufferFn = (
  file: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
) => Promise<WslExecBufferResult>;

export function isValidWslDistroName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.trim().length > 0 &&
    name.trim() === name &&
    name.length <= 256 &&
    !name.startsWith("-") &&
    !/[\\/\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name)
  );
}

/**
 * Decodes raw output from `wsl.exe`, handling both UTF-16LE (older builds or
 * builds ignoring WSL_UTF8=1) and UTF-8 outputs cleanly.
 */
export function decodeWslOutput(buf: Buffer): string {
  if (!buf || buf.length === 0) return "";
  let text: string;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    text = buf.subarray(2).toString("utf16le");
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    text = buf.subarray(3).toString("utf8");
  } else {
    let nulCount = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0) nulCount++;
    }
    text = nulCount / buf.length > 0.2 ? buf.toString("utf16le") : buf.toString("utf8");
  }
  return text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function defaultFileExists(filePath: string): boolean {
  try {
    return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

export interface ResolveWslExecutableOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean;
}

/**
 * Dynamically locates `wsl.exe` via PATH, SystemRoot, and Microsoft Store WindowsApps
 * without hardcoding a single absolute path. Returns `null` on non-Windows hosts.
 */
export function resolveWslExecutable(options?: ResolveWslExecutableOptions): string | null {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return null;
  const env = options?.env ?? process.env;
  const exists = options?.exists ?? defaultFileExists;
  const candidates: string[] = [];

  for (const rawDir of (env.PATH || env.Path || "").split(";")) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (dir && path.win32.isAbsolute(dir)) {
      candidates.push(path.win32.join(dir, "wsl.exe"));
    }
  }
  if (env.SystemRoot) {
    candidates.push(path.win32.join(env.SystemRoot, "System32", "wsl.exe"));
  }
  if (env.windir) {
    candidates.push(path.win32.join(env.windir, "System32", "wsl.exe"));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(path.win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "wsl.exe"));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function defaultWslExecBuffer(
  file: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<WslExecBufferResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        shell: false,
        windowsHide: true,
        encoding: "buffer",
        timeout: options.timeoutMs ?? 6_000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, WSL_UTF8: "1", ...(options.env ?? {}) },
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        const errBuf = Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? "");
        const code = error
          ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1)
          : 0;
        resolve({ stdout: outBuf, stderr: errBuf, exitCode: code });
      }
    );
  });
}

/**
 * Parses `reg.exe query HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss /s` output.
 * Extracts DefaultDistribution GUID, per-distro DistributionName, Version, and BasePath.
 */
export function parseLxssRegistryOutput(output: string): WslRegistryEntry[] {
  let defaultGuid: string | undefined;
  const sections = new Map<string, Partial<WslRegistryEntry>>();
  let currentKey: string | undefined;

  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss$/i.test(line)) {
      currentKey = "__root__";
      continue;
    }
    const subMatch = /^HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\(\{[^}]+\})$/i.exec(line);
    if (subMatch) {
      currentKey = subMatch[1].toLowerCase();
      if (!sections.has(currentKey)) sections.set(currentKey, { guid: subMatch[1] });
      continue;
    }
    if (!currentKey) continue;
    const valueMatch = /^(\S+)\s+REG_[A-Z0-9_]+\s+(.*)$/i.exec(line);
    if (!valueMatch) continue;
    const [, valueName, rawValue] = valueMatch;
    const value = rawValue.trim();

    if (currentKey === "__root__") {
      if (valueName.toLowerCase() === "defaultdistribution") {
        defaultGuid = value.toLowerCase();
      }
      continue;
    }

    const entry = sections.get(currentKey)!;
    const lowerName = valueName.toLowerCase();
    if (lowerName === "distributionname") {
      entry.name = value;
    } else if (lowerName === "basepath") {
      entry.basePath = value;
    } else if (lowerName === "version") {
      const parsed = value.startsWith("0x") ? Number.parseInt(value, 16) : Number.parseInt(value, 10);
      if (parsed === 1 || parsed === 2) entry.version = parsed;
    }
  }

  const results: WslRegistryEntry[] = [];
  for (const [guid, entry] of sections.entries()) {
    if (!entry.name || !isValidWslDistroName(entry.name)) continue;
    results.push({
      guid: entry.guid,
      name: entry.name,
      version: entry.version,
      basePath: entry.basePath,
      isDefault: defaultGuid ? guid === defaultGuid : false,
    });
  }
  return results;
}

function classifyState(token: string | undefined): WslDistroInfo["state"] {
  if (!token) return "unknown";
  const cleaned = token.trim();
  if (RUNNING_RE.test(cleaned)) return "running";
  if (STOPPED_RE.test(cleaned)) return "stopped";
  return "unknown";
}

function stripDefaultSuffix(raw: string): { name: string; markedDefault: boolean } {
  const trimmed = raw.trim();
  if (DEFAULT_MARKER_RE.test(trimmed)) {
    return { name: trimmed.replace(DEFAULT_MARKER_RE, "").trim(), markedDefault: true };
  }
  return { name: trimmed, markedDefault: false };
}

/**
 * Cross-parses WSL distro outputs in a locale-agnostic manner:
 * 1) `--list --quiet` provides exact, header-free distro names.
 * 2) `--list --verbose` provides `*` default marker, numeric WSL version (1/2), and best-effort state.
 * 3) `--list` (optional) provides `(Default)`/`(默认)` fallback marker.
 * 4) Registry Lxss entries enrich version, default flag, and BasePath.
 */
export function parseWslDistroList(
  quietOutput: string,
  verboseOutput = "",
  listOutput = "",
  registryEntries: WslRegistryEntry[] = []
): WslDistroInfo[] {
  const byName = new Map<string, WslDistroInfo>();
  const regByName = new Map<string, WslRegistryEntry>();
  for (const entry of registryEntries) {
    regByName.set(entry.name.toLowerCase(), entry);
  }

  const addDistro = (name: string) => {
    const clean = name.trim();
    if (!clean || !isValidWslDistroName(clean)) return;
    if (FILTERED_DISTROS.has(clean.toLowerCase())) return;
    const key = clean.toLowerCase();
    if (!byName.has(key)) {
      const reg = regByName.get(key);
      byName.set(key, {
        name: clean,
        version: reg?.version ?? 2,
        isDefault: Boolean(reg?.isDefault),
        state: "unknown",
        ...(reg?.basePath ? { basePath: reg.basePath } : {}),
      });
    }
  };

  for (const line of quietOutput.split("\n")) {
    addDistro(line);
  }

  // Parse `--list` (non-verbose) for default marker if `--quiet` was empty or to mark default.
  for (const line of listOutput.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const { name, markedDefault } = stripDefaultSuffix(trimmed);
    const key = name.toLowerCase();
    if (markedDefault && byName.has(key)) {
      byName.get(key)!.isDefault = true;
    }
  }

  // Parse `--list --verbose` skipping header row by matching known distro names or numeric trailing version column.
  const verboseLines = verboseOutput.split("\n").filter((l) => l.trim().length > 0);
  for (let i = 0; i < verboseLines.length; i++) {
    const rawLine = verboseLines[i];
    const isStarred = /^\s*\*\s+/.test(rawLine);
    const cleaned = rawLine.replace(/^\s*\*\s*/, "").trim();
    if (!cleaned) continue;
    const cols = cleaned.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const versionToken = cols[cols.length - 1];
      const versionNum = versionToken === "1" ? 1 : versionToken === "2" ? 2 : undefined;
      if (!versionNum && i === 0) continue; // Header line
      const distroName = cols[0];
      if (!versionNum) continue;
      if (byName.size === 0 || !byName.has(distroName.toLowerCase())) {
        // Fallback if `--quiet` failed or omitted this entry.
        if (i > 0 || isStarred || byName.size > 0) addDistro(distroName);
      }
      const existing = byName.get(distroName.toLowerCase());
      if (existing) {
        existing.version = versionNum;
        if (isStarred) existing.isDefault = true;
        if (cols.length >= 3) {
          const state = classifyState(cols[cols.length - 2]);
          if (state !== "unknown") existing.state = state;
        }
      }
    }
  }

  const list = Array.from(byName.values());
  if (list.length > 0 && !list.some((d) => d.isDefault)) {
    list[0].isDefault = true;
  }
  return list.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

export interface DetectWslDistrosOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (filePath: string) => boolean;
  execBuffer?: WslExecBufferFn;
}

export async function detectWslDistros(options?: DetectWslDistrosOptions): Promise<WslDiscoveryResult> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return { supported: false, distros: [] };
  const executable = resolveWslExecutable({
    platform,
    env: options?.env,
    exists: options?.exists,
  });
  if (!executable) return { supported: false, distros: [] };

  const execBuf = options?.execBuffer ?? defaultWslExecBuffer;
  const regExe = path.win32.join(
    (options?.env ?? process.env).SystemRoot || (options?.env ?? process.env).windir || "C:\\Windows",
    "System32",
    "reg.exe"
  );

  const [quietRes, verboseRes, listRes, regRes] = await Promise.all([
    execBuf(executable, ["--list", "--quiet"], { timeoutMs: 5_000 }).catch(() => null),
    execBuf(executable, ["--list", "--verbose"], { timeoutMs: 5_000 }).catch(() => null),
    execBuf(executable, ["--list"], { timeoutMs: 5_000 }).catch(() => null),
    execBuf(regExe, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss", "/s"], { timeoutMs: 3_000 }).catch(() => null),
  ]);

  const quietText = quietRes && quietRes.exitCode === 0 ? decodeWslOutput(quietRes.stdout) : "";
  const verboseText = verboseRes && verboseRes.exitCode === 0 ? decodeWslOutput(verboseRes.stdout) : "";
  const listText = listRes && listRes.exitCode === 0 ? decodeWslOutput(listRes.stdout) : "";
  const registryEntries = regRes && regRes.exitCode === 0
    ? parseLxssRegistryOutput(decodeWslOutput(regRes.stdout))
    : [];

  // Fallback to registry names only if both quiet and verbose commands yielded nothing.
  let effectiveQuiet = quietText;
  if (!effectiveQuiet.trim() && !verboseText.trim() && registryEntries.length > 0) {
    effectiveQuiet = registryEntries.map((e) => e.name).join("\n");
  }

  const distros = parseWslDistroList(effectiveQuiet, verboseText, listText, registryEntries);
  return {
    supported: true,
    executable,
    distros,
  };
}

/**
 * Extracts the automount root prefix from `wslpath -u C:\` output (e.g. `/mnt/c` -> `/mnt/`, `/c` -> `/`).
 */
export function parseAutomountRootFromWslpath(output: string): string {
  const cleaned = output.trim().replace(/\/+$/, "");
  const match = /^(.*)\/[a-zA-Z]$/.exec(cleaned);
  if (!match) return "/mnt/";
  const prefix = match[1];
  return prefix ? `${prefix}/` : "/";
}

const automountCache = new Map<string, string>();

export function clearWslAutomountCache(distro?: string): void {
  if (distro) automountCache.delete(distro.toLowerCase());
  else automountCache.clear();
}

export async function detectWslAutomountRoot(
  distro: string,
  options?: { executable?: string | null; execBuffer?: WslExecBufferFn }
): Promise<string> {
  if (!isValidWslDistroName(distro)) return "/mnt/";
  const key = distro.toLowerCase();
  const cached = automountCache.get(key);
  if (cached) return cached;

  const executable = options?.executable ?? resolveWslExecutable();
  if (!executable) return "/mnt/";
  const execBuf = options?.execBuffer ?? defaultWslExecBuffer;
  try {
    const res = await execBuf(executable, ["-d", distro, "--exec", "wslpath", "-u", "C:\\"], { timeoutMs: 4_000 });
    if (res.exitCode === 0) {
      const root = parseAutomountRootFromWslpath(decodeWslOutput(res.stdout));
      automountCache.set(key, root);
      return root;
    }
  } catch {
    // Fall back to default /mnt/
  }
  return "/mnt/";
}
