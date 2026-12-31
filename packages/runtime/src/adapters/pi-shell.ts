import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAgentHome } from "@haoagent/shared";

const CHAR_BACKSLASH = 0x5c;

export interface PiWindowsShellResolution {
  env: NodeJS.ProcessEnv;
  mode:
    | "native"
    | "user-configured"
    | "wsl-bash-configured"
    | "git-bash-injected"
    | "powershell-fallback"
    | "wsl-fallback-risk";
  shellPath?: string;
  /** True when Pi should run with `--tools read,powershell,edit,write` to avoid legacy WSL bash. */
  usePowerShellFallback?: boolean;
  /** Optional bilingual notice emitted to the session when falling back or detecting WSL bash. */
  notice?: string;
}

export interface ResolvePiWindowsShellOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  pathExists?: (filePath: string) => boolean;
  locateExecutable?: (exeName: string, env: NodeJS.ProcessEnv) => string[];
  hasExplicitToolsFlag?: boolean;
  isRemoteTransport?: boolean;
}

function defaultPathExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvValue(env: NodeJS.ProcessEnv, target: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toLowerCase() === target.toLowerCase());
  const val = key ? env[key] : undefined;
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

/**
 * Returns true if `filePath` is the legacy WSL `bash.exe` launcher under Windows
 * (`System32\bash.exe`, `Sysnative\bash.exe`, or `WindowsApps\*bash*.exe`).
 */
export function isLegacyWslBashPath(
  filePath: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const normalized = path.win32.normalize(filePath.trim()).toLowerCase();
  const segments = normalized.split("\\");
  if (segments.includes("windowsapps")) {
    const base = segments.at(-1) ?? "";
    if (base === "bash.exe" || base === "bash") return true;
  }
  const systemRoot = getEnvValue(env, "SystemRoot") ?? getEnvValue(env, "windir");
  if (systemRoot && /^[a-z]:[\\/]/i.test(systemRoot)) {
    const sys32 = path.win32.join(systemRoot, "System32", "bash.exe").toLowerCase();
    const sysnative = path.win32.join(systemRoot, "Sysnative", "bash.exe").toLowerCase();
    return normalized === sys32 || normalized === sysnative;
  }
  return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

/**
 * Reads an explicit `shellPath` from Pi's `settings.json` if configured by the user.
 */
export function readPiConfiguredShellPath(
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}
): string | null {
  try {
    const dir = resolveAgentHome("pi", {
      env: options.env ?? process.env,
      home: options.homeDir ?? os.homedir(),
      platform: options.platform ?? process.platform,
    });
    const settingsPath = path.join(dir, "settings.json");
    if (!fs.existsSync(settingsPath)) return null;
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const shellPath = (parsed as Record<string, unknown>).shellPath;
      if (typeof shellPath === "string" && shellPath.trim()) {
        return shellPath.trim();
      }
    }
  } catch {
    // ignore malformed or unreadable settings
  }
  return null;
}

function defaultLocateExecutable(exeName: string, env: NodeJS.ProcessEnv): string[] {
  const pathVal = getEnvValue(env, "PATH");
  const out: string[] = [];
  if (pathVal) {
    for (const rawDir of pathVal.split(";")) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
      if (!dir) continue;
      const candidate = path.win32.join(dir, exeName);
      if (defaultPathExists(candidate)) out.push(candidate);
    }
  }
  if (out.length > 0) return out;
  try {
    const res = spawnSync("where", [exeName], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      env,
    });
    if (res.status === 0 && res.stdout) {
      return res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
  } catch {
    // ignore lookup errors
  }
  return [];
}

/**
 * Discovers a native Windows Git Bash / MSYS2 / Cygwin `bash.exe` without hardcoding
 * drive letters or requiring Git 2.47+ (`git var GIT_SHELL_PATH`).
 * Always ignores legacy WSL `bash.exe` launchers.
 */
export function findNativeWindowsBash(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    pathExists?: (filePath: string) => boolean;
    locateExecutable?: (exeName: string, env: NodeJS.ProcessEnv) => string[];
  } = {}
): string | null {
  const pathExists = options.pathExists ?? defaultPathExists;
  const locateExecutable = options.locateExecutable ?? defaultLocateExecutable;
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string | undefined) => {
    if (!p?.trim()) return;
    const norm = path.win32.normalize(p.trim());
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(norm);
  };

  // 1. Standard Git for Windows install roots derived from environment variables.
  const programFiles = getEnvValue(env, "ProgramFiles");
  const programFilesX86 = getEnvValue(env, "ProgramFiles(x86)");
  const localAppData = getEnvValue(env, "LOCALAPPDATA");
  const userProfile = getEnvValue(env, "USERPROFILE");
  const scoopDir = getEnvValue(env, "SCOOP");
  const chocoInstall = getEnvValue(env, "ChocolateyInstall");
  if (programFiles) addCandidate(path.win32.join(programFiles, "Git", "bin", "bash.exe"));
  if (programFilesX86) addCandidate(path.win32.join(programFilesX86, "Git", "bin", "bash.exe"));
  if (localAppData) addCandidate(path.win32.join(localAppData, "Programs", "Git", "bin", "bash.exe"));
  if (scoopDir) addCandidate(path.win32.join(scoopDir, "apps", "git", "current", "bin", "bash.exe"));
  if (userProfile) addCandidate(path.win32.join(userProfile, "scoop", "apps", "git", "current", "bin", "bash.exe"));
  if (chocoInstall) addCandidate(path.win32.join(chocoInstall, "lib", "git.install", "tools", "bin", "bash.exe"));

  // 2. Derive Git Bash from any `git.exe` on PATH (works on any drive and Git < 2.47).
  for (const gitExe of locateExecutable("git.exe", env)) {
    const dir = path.win32.dirname(gitExe);
    addCandidate(path.win32.join(dir, "bash.exe"));
    addCandidate(path.win32.join(dir, "..", "bin", "bash.exe"));
    addCandidate(path.win32.join(dir, "..", "..", "bin", "bash.exe"));
  }

  // 3. Any non-WSL `bash.exe` already on PATH (MSYS2, Cygwin, portable Git Bash, etc.).
  for (const bashExe of locateExecutable("bash.exe", env)) {
    if (!isLegacyWslBashPath(bashExe, env)) {
      addCandidate(bashExe);
    }
  }

  for (const candidate of candidates) {
    if (!isLegacyWslBashPath(candidate, env) && pathExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function hasNativePowerShell(
  env: NodeJS.ProcessEnv,
  pathExists: (filePath: string) => boolean,
  locateExecutable: (exeName: string, env: NodeJS.ProcessEnv) => string[]
): boolean {
  if (locateExecutable("pwsh.exe", env).some((p) => pathExists(p))) return true;
  if (locateExecutable("powershell.exe", env).some((p) => pathExists(p))) return true;
  const systemRoot = getEnvValue(env, "SystemRoot") ?? getEnvValue(env, "windir");
  if (systemRoot) {
    return pathExists(path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  }
  return false;
}

export function normalizeWinPathEntry(entry: string): string {
  const cleaned = entry.trim().replace(/^"(.*)"$/, "$1");
  if (!cleaned) return "";
  const norm = path.win32.normalize(cleaned).toLowerCase();
  if (/^[a-z]:\\$/.test(norm)) return norm;
  // Linear-time trailing-backslash trim: `/\\+$/` triggers CodeQL
  // js/polynomial-redos on long runs of backslashes.
  let end = norm.length;
  while (end > 0 && norm.charCodeAt(end - 1) === CHAR_BACKSLASH) end--;
  return norm.slice(0, end);
}

function prependDirToPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === "path");
  const pathKey = pathKeys[0] ?? "PATH";
  const normDir = normalizeWinPathEntry(dir);
  const rawEntries: string[] = [];
  for (const key of pathKeys) {
    const val = env[key];
    if (typeof val === "string" && val) {
      rawEntries.push(...val.split(";"));
    }
  }
  const entries = rawEntries.filter((e) => e.trim().length > 0);
  if (pathKeys.length === 1 && entries[0] && normalizeWinPathEntry(entries[0]) === normDir) {
    return env;
  }
  const seen = new Set<string>([normDir]);
  const deduped: string[] = [];
  for (const entry of entries) {
    const key = normalizeWinPathEntry(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of pathKeys) {
    if (key !== pathKey) delete next[key];
  }
  next[pathKey] = [dir, ...deduped].join(";");
  return next;
}

/**
 * Ensures local Windows Pi sessions do not accidentally fall back to legacy WSL
 * `System32\bash.exe` (which causes `/mnt/*` paths, missing `HAOAGENT_*` env vars,
 * and unreachable `127.0.0.1` loopback when Git for Windows is < 2.47 or on a non-default drive).
 */
export function resolveWindowsPiShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: ResolvePiWindowsShellOptions = {}
): PiWindowsShellResolution {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || options.isRemoteTransport) {
    return { env: baseEnv, mode: "native" };
  }

  const pathExists = options.pathExists ?? defaultPathExists;
  const locateExecutable = options.locateExecutable ?? defaultLocateExecutable;

  const configuredShell = readPiConfiguredShellPath({
    homeDir: options.homeDir,
    env: baseEnv,
    platform,
  });
  if (configuredShell) {
    if (isLegacyWslBashPath(configuredShell, baseEnv)) {
      return {
        env: baseEnv,
        mode: "wsl-bash-configured",
        shellPath: configuredShell,
        notice:
          "检测到 Pi 配置的 shellPath 指向 WSL bash（可能导致 Windows 路径与环境变量不一致）。建议改为 Git Bash 或改用 powershell 工具。 / Pi shellPath points to legacy WSL bash (may cause Windows path/env mismatch). Consider switching to Git Bash or the powershell tool.",
      };
    }
    return { env: baseEnv, mode: "user-configured", shellPath: configuredShell };
  }

  const nativeBash = findNativeWindowsBash(baseEnv, { pathExists, locateExecutable });
  if (nativeBash) {
    const bashDir = path.win32.dirname(nativeBash);
    return {
      env: prependDirToPath(baseEnv, bashDir),
      mode: "git-bash-injected",
      shellPath: nativeBash,
    };
  }

  if (!options.hasExplicitToolsFlag && hasNativePowerShell(baseEnv, pathExists, locateExecutable)) {
    return {
      env: baseEnv,
      mode: "powershell-fallback",
      usePowerShellFallback: true,
      notice:
        "未检测到 Windows 原生 Git Bash，Pi 本轮自动切换为 PowerShell 工具以避免误入 WSL2 环境。 / Native Windows Git Bash not found; Pi switched to the PowerShell tool for this turn to avoid falling back to WSL2.",
    };
  }

  return {
    env: baseEnv,
    mode: "wsl-fallback-risk",
    notice:
      "未检测到 Windows 原生 Git Bash 或 PowerShell，Pi 的 bash 工具可能回退到 WSL2，导致路径与 HAOAGENT_* 环境变量不一致。请安装 Git for Windows 或升级至 Git 2.47+。 / Neither native Windows Git Bash nor PowerShell was found; Pi bash may fall back to WSL2 with mismatched paths and missing HAOAGENT_* env vars. Install Git for Windows or upgrade Git to 2.47+.",
  };
}
