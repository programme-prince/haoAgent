import { execFileSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { executableEnvValue, isWindowsAppExecutionAliasStub } from "./local-executable.js";

const APPX_PROBE_DEFAULT_TIMEOUT_MS = 1500;
const APPX_PROBE_MAX_TIMEOUT_MS = 2000;
const DISCOVERY_CACHE_TTL_MS = 2 * 60 * 1000;
const STORE_PACKAGE_PREFIX_RE = /^OpenAI\.Codex_/i;
const STORE_ALIAS_PREFIX_RE = /^OpenAI\.Codex(?:_|\.|$)/i;
const WINDOWS_APPS_PATH_RE = /[/\\]WindowsApps[/\\]/i;

export type CodexInstallKind = "store-relocated" | "standalone" | "msix-package";

export interface CodexInstallDiscovery {
  /** Candidate from CODEX_CLI_PATH env var when it points to an existing non-stub executable file. */
  envCliPath?: string;
  /** Official standalone installer CLI: %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe */
  standaloneCliPath?: string;
  /** Microsoft Store desktop app relocated CLI: %LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe */
  storeRelocatedCliPath?: string;
  /** True when the Microsoft Store Codex desktop package appears installed. */
  storeAppInstalled: boolean;
  /** Discovered Microsoft Store package InstallLocation directories (best effort). */
  storePackageDirs: string[];
  /** Candidate Store/desktop data directories where models_cache.json may live. */
  storeDataDirs: string[];
}

export interface DiscoverCodexInstallOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Bypass in-process cache. */
  forceRefresh?: boolean;
  /** Injectable PowerShell command runner for unit tests. */
  runPowerShell?: (command: string, timeoutMs: number) => string | undefined;
  /** Skip PowerShell Get-AppxPackage fallback probe. */
  skipAppxProbe?: boolean;
  /** Timeout for Get-AppxPackage probe (default 1500ms, capped at 2000ms). */
  appxTimeoutMs?: number;
}

interface CacheEntry {
  expiresAt: number;
  value: CodexInstallDiscovery;
}

const discoveryCache = new Map<string, CacheEntry>();

export function resetCodexInstallCache(): void {
  discoveryCache.clear();
}

function getWindowsLocalData(env: NodeJS.ProcessEnv, home: string): string {
  return executableEnvValue(env, "LOCALAPPDATA", true)?.trim() || path.join(home, "AppData", "Local");
}

function getWindowsCodexPaths(env: NodeJS.ProcessEnv, home: string) {
  const localData = getWindowsLocalData(env, home);
  const programFiles = executableEnvValue(env, "ProgramFiles", true)?.trim();
  const standaloneBinDir = path.join(localData, "Programs", "OpenAI", "Codex", "bin");
  const storeRelocatedBinDir = path.join(localData, "OpenAI", "Codex", "bin");
  return {
    localData,
    standaloneBinDir,
    standaloneCliPath: path.join(standaloneBinDir, "codex.exe"),
    storeRelocatedBinDir,
    storeRelocatedCliPath: path.join(storeRelocatedBinDir, "codex.exe"),
    storeDataRoot: path.join(localData, "OpenAI", "Codex"),
    windowsAppsAliasDir: path.join(localData, "Microsoft", "WindowsApps"),
    packagesDir: path.join(localData, "Packages"),
    programFilesWindowsAppsDir: programFiles ? path.join(programFiles, "WindowsApps") : undefined,
  };
}

function isUsableExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stats = statSync(candidate);
    if (!stats.isFile()) return false;
    if (isWindowsAppExecutionAliasStub(candidate, stats.size, platform)) return false;
    if (platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveEnvCliPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const raw = executableEnvValue(env, "CODEX_CLI_PATH", platform === "win32")?.trim();
  if (!raw || /[\0\r\n"]/.test(raw)) return undefined;
  const resolved = path.resolve(raw);
  return isUsableExecutableFile(resolved, platform) ? resolved : undefined;
}

function addUniquePath(target: string[], seen: Set<string>, candidate: string, windows: boolean): void {
  const normalized = path.resolve(candidate);
  const key = windows ? normalized.toLowerCase() : normalized;
  if (seen.has(key)) return;
  seen.add(key);
  target.push(normalized);
}

function safeReaddir(dirPath: string): string[] {
  try {
    return readdirSync(dirPath);
  } catch {
    return [];
  }
}

function defaultRunPowerShell(command: string, timeoutMs: number): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const stdout = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    return typeof stdout === "string" ? stdout : undefined;
  } catch {
    return undefined;
  }
}

function isUnderDir(candidate: string, dir: string, windows: boolean): boolean {
  const normalizedCandidate = path.resolve(candidate);
  const normalizedDir = path.resolve(dir);
  const prefix = normalizedDir.endsWith(path.sep) ? normalizedDir : normalizedDir + path.sep;
  if (windows) {
    return normalizedCandidate.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return normalizedCandidate.startsWith(prefix);
}

/**
 * Classifies whether a Windows Codex executable belongs to a Store/standalone install
 * that haoAgent must not attempt to update via npm.
 */
export function isCodexStoreManagedPath(
  binaryPath: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): CodexInstallKind | undefined {
  if (platform !== "win32" || !binaryPath.trim()) return undefined;
  if (WINDOWS_APPS_PATH_RE.test(binaryPath)) return "msix-package";
  const paths = getWindowsCodexPaths(env, home);
  if (isUnderDir(binaryPath, paths.storeRelocatedBinDir, true)) return "store-relocated";
  if (isUnderDir(binaryPath, paths.standaloneBinDir, true)) return "standalone";
  return undefined;
}

/**
 * Discovers Windows Codex installation variants (CODEX_CLI_PATH, official standalone installer,
 * Microsoft Store relocated CLI, Store package presence, and Store sandbox data directories).
 * On non-Windows platforms, returns empty Windows fields (still honoring CODEX_CLI_PATH if valid).
 */
export function discoverCodexInstall(options: DiscoverCodexInstallOptions = {}): CodexInstallDiscovery {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const envCliPath = resolveEnvCliPath(env, platform);

  if (platform !== "win32") {
    return {
      ...(envCliPath ? { envCliPath } : {}),
      storeAppInstalled: false,
      storePackageDirs: [],
      storeDataDirs: [],
    };
  }

  const paths = getWindowsCodexPaths(env, home);
  const useCache = !options.runPowerShell && !options.skipAppxProbe;
  const cacheKey = `${platform}|${home}|${paths.localData}|${paths.programFilesWindowsAppsDir ?? ""}|${envCliPath ?? ""}`;
  if (useCache && !options.forceRefresh) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
  }

  const standaloneCliPath = isUsableExecutableFile(paths.standaloneCliPath, platform)
    ? paths.standaloneCliPath
    : undefined;
  const storeRelocatedCliPath = isUsableExecutableFile(paths.storeRelocatedCliPath, platform)
    ? paths.storeRelocatedCliPath
    : undefined;

  let storeAppInstalled = false;
  const storePackageDirs: string[] = [];
  const seenPackageDirs = new Set<string>();
  const storeDataDirs: string[] = [];
  const seenDataDirs = new Set<string>();

  // 1. Check %LOCALAPPDATA%\Microsoft\WindowsApps for OpenAI.Codex* entries.
  const aliasEntries = safeReaddir(paths.windowsAppsAliasDir);
  if (aliasEntries.some((entry) => STORE_ALIAS_PREFIX_RE.test(entry))) {
    storeAppInstalled = true;
  }

  // 2. Check %ProgramFiles%\WindowsApps for OpenAI.Codex_* package directories (often EPERM; fail silently).
  if (paths.programFilesWindowsAppsDir) {
    for (const entry of safeReaddir(paths.programFilesWindowsAppsDir)) {
      if (!STORE_PACKAGE_PREFIX_RE.test(entry)) continue;
      const fullPath = path.join(paths.programFilesWindowsAppsDir, entry);
      if (isDirectory(fullPath)) {
        storeAppInstalled = true;
        addUniquePath(storePackageDirs, seenPackageDirs, fullPath, true);
      }
    }
  }

  // 3. Check %LOCALAPPDATA%\OpenAI\Codex data directory.
  if (isDirectory(paths.storeDataRoot)) {
    addUniquePath(storeDataDirs, seenDataDirs, paths.storeDataRoot, true);
  }

  // 4. Check %LOCALAPPDATA%\Packages\OpenAI.Codex_* sandbox data directories.
  for (const entry of safeReaddir(paths.packagesDir)) {
    if (!STORE_PACKAGE_PREFIX_RE.test(entry)) continue;
    const pkgDataDir = path.join(paths.packagesDir, entry);
    if (!isDirectory(pkgDataDir)) continue;
    storeAppInstalled = true;
    const candidateSubdirs = [
      path.join(pkgDataDir, "LocalCache", "Local", "OpenAI", "Codex"),
      path.join(pkgDataDir, "LocalCache"),
      path.join(pkgDataDir, "LocalCache", "Local"),
      path.join(pkgDataDir, "LocalCache", "Roaming"),
      path.join(pkgDataDir, "LocalState"),
    ];
    for (const sub of candidateSubdirs) {
      if (isDirectory(sub)) {
        addUniquePath(storeDataDirs, seenDataDirs, sub, true);
      }
    }
  }

  // 5. Bounded PowerShell Get-AppxPackage fallback when filesystem probes didn't confirm the Store package.
  if (!storeAppInstalled && !options.skipAppxProbe) {
    const requestedTimeout = options.appxTimeoutMs ?? APPX_PROBE_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(100, Math.min(requestedTimeout, APPX_PROBE_MAX_TIMEOUT_MS));
    const runner = options.runPowerShell ?? defaultRunPowerShell;
    try {
      const output = runner(
        "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation",
        timeoutMs,
      );
      const installLocation = output?.trim().split(/\r?\n/)[0]?.trim();
      if (installLocation) {
        storeAppInstalled = true;
        addUniquePath(storePackageDirs, seenPackageDirs, installLocation, true);
      }
    } catch {
      // Timeout or PowerShell unavailable; fall back silently.
    }
  }

  const value: CodexInstallDiscovery = {
    ...(envCliPath ? { envCliPath } : {}),
    ...(standaloneCliPath ? { standaloneCliPath } : {}),
    ...(storeRelocatedCliPath ? { storeRelocatedCliPath } : {}),
    storeAppInstalled,
    storePackageDirs,
    storeDataDirs,
  };

  if (useCache) {
    discoveryCache.set(cacheKey, {
      expiresAt: Date.now() + DISCOVERY_CACHE_TTL_MS,
      value,
    });
  }

  return value;
}
