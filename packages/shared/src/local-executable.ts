import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDataDir } from "./constants.js";

const windowsExtensions = [".exe", ".com", ".cmd", ".bat"];
const PATH_BEGIN_MARK = "__HAOAGENT_PATH_BEGIN__";
const PATH_END_MARK = "__HAOAGENT_PATH_END__";
const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

let cachedLoginShellPath: string | null | undefined;

export function parseLoginShellPathOutput(stdout: string): string | undefined {
  const cleaned = stdout.replace(ANSI_ESCAPE_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const start = cleaned.indexOf(PATH_BEGIN_MARK);
  if (start < 0) return undefined;
  const end = cleaned.indexOf(PATH_END_MARK, start + PATH_BEGIN_MARK.length);
  if (end < 0) return undefined;
  const extracted = cleaned.slice(start + PATH_BEGIN_MARK.length, end).trim();
  return extracted && extracted.length <= 8000 ? extracted : undefined;
}

function stripTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function mergePathLists(primary: string, secondary: string, platform: NodeJS.Platform = process.platform): string {
  const sep = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...primary.split(sep), ...secondary.split(sep)]) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const stripped = dir.length > 1 ? stripTrailingSeparators(dir) : dir;
    const key = platform === "win32"
      ? (/^[a-zA-Z]:$/.test(stripped) ? `${stripped}\\` : stripped).toLowerCase()
      : (stripped || "/");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out.join(sep);
}

/**
 * On macOS/Linux GUI launches (Finder, Dock, .desktop), Electron inherits a minimal PATH.
 * Probe the user's login shell once per process and merge the discovered PATH entries.
 */
export function loadLoginShellPath(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  forceRefresh?: boolean;
} = {}): string | undefined {
  const { env = process.env, platform = process.platform, timeoutMs = 2500, forceRefresh = false } = options;
  if (platform === "win32") return undefined;
  if (!forceRefresh && cachedLoginShellPath !== undefined) {
    return cachedLoginShellPath ?? undefined;
  }
  const rawCandidates = [env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"].filter(
    (s): s is string => Boolean(s && path.posix.isAbsolute(s))
  );
  const candidates = Array.from(new Set(rawCandidates));
  const posixShells = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh"]);
  const posixDumpCmd = `printf '${PATH_BEGIN_MARK}%s${PATH_END_MARK}' "$PATH"`;
  const fishDumpCmd = `printf '${PATH_BEGIN_MARK}%s${PATH_END_MARK}' (string join : $PATH)`;
  for (const shell of candidates) {
    const base = path.posix.basename(shell).toLowerCase();
    let shellArgs: string[];
    if (base === "fish") {
      shellArgs = ["-lc", fishDumpCmd];
    } else if (posixShells.has(base)) {
      shellArgs = ["-ilc", posixDumpCmd];
    } else {
      continue;
    }
    try {
      const stdout = execFileSync(shell, shellArgs, {
        encoding: "utf8",
        timeout: timeoutMs,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...env, TERM: "dumb" },
      });
      const parsed = parseLoginShellPathOutput(stdout);
      if (parsed) {
        cachedLoginShellPath = parsed;
        return parsed;
      }
    } catch {
      // Try next shell candidate or silently fall back.
    }
  }
  cachedLoginShellPath = null;
  return undefined;
}

export function resetLoginShellPathCache(): void {
  cachedLoginShellPath = undefined;
}

export function executableEnvValue(env: NodeJS.ProcessEnv, key: string, windows: boolean): string | undefined {
  if (!windows) return env[key];
  // Match Node's convention when an environment contains both Path and PATH.
  const actualKey = Object.keys(env).sort().find((entry) => entry.toUpperCase() === key.toUpperCase());
  return actualKey === undefined ? undefined : env[actualKey];
}

export function isWindowsAppExecutionAliasStub(
  candidate: string,
  size: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && size === 0 && /[/\\]microsoft[/\\]windowsapps[/\\]/i.test(candidate);
}

function isExistingDirectory(dir: string): boolean {
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

export function resolveBundledNodeBinDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const root = executableEnvValue(env, "HAOAGENT_BUNDLED_NODE_DIR", windows)?.trim();
  if (!root || !paths.isAbsolute(root)) return undefined;
  return windows ? root : paths.join(root, "bin");
}

export function resolveManagedNpmBinDir(
  prefix: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32" ? prefix : path.posix.join(prefix, "bin");
}

export function resolveManagedNpmPrefix(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home?: string,
): string | undefined {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const explicitNpm = executableEnvValue(env, "HAOAGENT_RUNTIME_NPM_DIR", windows)?.trim();
  if (explicitNpm && paths.isAbsolute(explicitNpm)) return explicitNpm;
  const dataDir = executableEnvValue(env, "HAOAGENT_DATA_DIR", windows)?.trim();
  if (dataDir && paths.isAbsolute(dataDir)) return paths.join(dataDir, "runtime", "npm");
  if (home !== undefined) {
    return paths.isAbsolute(home) ? paths.join(home, ".haoagent", "runtime", "npm") : undefined;
  }
  const defaultDataDir = getDataDir();
  return paths.isAbsolute(defaultDataDir) ? paths.join(defaultDataDir, "runtime", "npm") : undefined;
}

export function resolveFallbackRuntimeBinDirs(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  bundledNodeDir?: string;
  managedNpmPrefix?: string;
  includeManagedNpm?: boolean;
  includeBundledNode?: boolean;
  requireExisting?: boolean;
} = {}): string[] {
  const {
    env = process.env,
    platform = process.platform,
    home,
    includeManagedNpm = true,
    includeBundledNode = true,
    requireExisting = true,
  } = options;
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const dirs: string[] = [];

  if (includeManagedNpm) {
    const prefix = options.managedNpmPrefix?.trim() || resolveManagedNpmPrefix(env, platform, home);
    if (prefix && paths.isAbsolute(prefix)) {
      dirs.push(resolveManagedNpmBinDir(prefix, platform));
    }
  }
  if (includeBundledNode) {
    const rawBundled = options.bundledNodeDir?.trim();
    const bundledBin = rawBundled && paths.isAbsolute(rawBundled)
      ? (windows ? rawBundled : paths.join(rawBundled, "bin"))
      : resolveBundledNodeBinDir(env, platform);
    if (bundledBin && paths.isAbsolute(bundledBin)) {
      dirs.push(bundledBin);
    }
  }

  return requireExisting ? dirs.filter((dir) => isExistingDirectory(dir)) : dirs;
}

function findEnvKey(env: NodeJS.ProcessEnv, key: string, windows: boolean): string | undefined {
  if (!windows) return key in env ? key : undefined;
  return Object.keys(env).sort().find((entry) => entry.toUpperCase() === key.toUpperCase());
}

/**
 * Append managed npm CLI and bundled Node.js bin directories strictly at the
 * tail of PATH so system-installed binaries always retain priority.
 * Order: existing PATH > managed npm CLI > bundled node-runtime.
 */
export function appendFallbackRuntimePath(
  env: NodeJS.ProcessEnv,
  options: {
    platform?: NodeJS.Platform;
    home?: string;
    bundledNodeDir?: string;
    managedNpmPrefix?: string;
    includeManagedNpm?: boolean;
    includeBundledNode?: boolean;
    requireExisting?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const fallbackDirs = resolveFallbackRuntimeBinDirs({ ...options, env, platform });
  if (fallbackDirs.length === 0) return env;

  const sep = windows ? ";" : ":";
  const pathKey = findEnvKey(env, "PATH", windows) ?? "PATH";
  const currentPath = env[pathKey] ?? "";
  const merged = mergePathLists(currentPath, fallbackDirs.join(sep), platform);
  if (merged === currentPath) return env;
  return { ...env, [pathKey]: merged };
}

function normalizeDirForCompare(dir: string, platform: NodeJS.Platform): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  const resolved = stripTrailingSeparators(paths.resolve(dir));
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function hasExecutableOnPath(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  excludeDirs: readonly string[] = [],
): boolean {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const rawPath = executableEnvValue(env, "PATH", windows) ?? "";
  if (!rawPath) return false;
  const excluded = new Set(excludeDirs.map((dir) => normalizeDirForCompare(dir, platform)));
  const extensions = (executableEnvValue(env, "PATHEXT", windows) ?? windowsExtensions.join(";"))
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => windowsExtensions.includes(extension));
  const names = windows && !paths.extname(binary)
    ? [...new Set(extensions)].map((extension) => binary + extension)
    : [binary];

  for (const rawDir of rawPath.split(windows ? ";" : ":")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !paths.isAbsolute(dir)) continue;
    if (excluded.has(normalizeDirForCompare(dir, platform))) continue;
    for (const name of names) {
      const candidate = paths.resolve(dir, name);
      try {
        const stats = statSync(candidate);
        if (!stats.isFile()) continue;
        if (isWindowsAppExecutionAliasStub(candidate, stats.size, platform)) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return true;
      } catch {
        // Missing, unreadable or non-executable candidate.
      }
    }
  }
  return false;
}

/**
 * Configure an embedded terminal shell environment when running with a bundled
 * Node runtime and/or managed npm prefix:
 * - Appends managed npm CLI and bundled Node bin directories strictly at the tail of PATH.
 * - Sets NPM_CONFIG_PREFIX to the managed npm prefix only when the user has not
 *   configured one and the original PATH has no non-bundled `node` or `npm`.
 */
export function applyTerminalRuntimeEnv(
  env: NodeJS.ProcessEnv,
  options: {
    platform?: NodeJS.Platform;
    home?: string;
    bundledNodeDir?: string;
    managedNpmPrefix?: string;
    requireExisting?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const bundledRoot = options.bundledNodeDir?.trim();
  const managedPrefix = options.managedNpmPrefix?.trim();
  if (!bundledRoot && !managedPrefix) return env;

  const bundledBin = bundledRoot && paths.isAbsolute(bundledRoot)
    ? (windows ? bundledRoot : paths.join(bundledRoot, "bin"))
    : undefined;
  const excludeDirs = bundledBin ? [bundledBin] : [];

  const result = { ...env };
  const explicitPrefix =
    executableEnvValue(result, "NPM_CONFIG_PREFIX", windows)?.trim() ||
    executableEnvValue(result, "npm_config_prefix", windows)?.trim();
  if (managedPrefix && paths.isAbsolute(managedPrefix) && !explicitPrefix) {
    const hasSystemNode = hasExecutableOnPath("node", env, platform, excludeDirs);
    const hasSystemNpm = hasExecutableOnPath("npm", env, platform, excludeDirs);
    if (!hasSystemNode || !hasSystemNpm) {
      result.NPM_CONFIG_PREFIX = managedPrefix;
    }
  }

  // Keep managed npm bin in PATH even before the directory is created so a CLI
  // installed via `npm install -g` in the first terminal session works immediately.
  let nextEnv = result;
  if (managedPrefix && paths.isAbsolute(managedPrefix)) {
    nextEnv = appendFallbackRuntimePath(nextEnv, {
      platform,
      home: options.home,
      managedNpmPrefix: managedPrefix,
      includeManagedNpm: true,
      includeBundledNode: false,
      requireExisting: false,
    });
  }
  if (bundledRoot && paths.isAbsolute(bundledRoot)) {
    nextEnv = appendFallbackRuntimePath(nextEnv, {
      platform,
      home: options.home,
      bundledNodeDir: bundledRoot,
      includeManagedNpm: false,
      includeBundledNode: true,
      requireExisting: options.requireExisting ?? true,
    });
  }
  return nextEnv;
}

function globalBinDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  const windows = platform === "win32";
  const get = (key: string) => executableEnvValue(env, key, windows);
  const under = (base: string | undefined, ...parts: string[]) => base && path.join(base, ...parts);
  const npmPrefix = get("NPM_CONFIG_PREFIX") || get("npm_config_prefix");
  const localData = get("LOCALAPPDATA") || path.join(home, "AppData", "Local");
  const appData = get("APPDATA") || path.join(home, "AppData", "Roaming");
  const xdgData = get("XDG_DATA_HOME") || path.join(home, ".local", "share");
  const dirs = [
    windows ? npmPrefix : under(npmPrefix, "bin"),
    get("PNPM_HOME"),
    under(get("VOLTA_HOME") || path.join(home, ".volta"), "bin"),
    get("FNM_MULTISHELL_PATH"),
    get("NVM_BIN"),
    windows ? get("NVM_SYMLINK") : under(get("NVM_DIR"), "current", "bin"),
    under(get("BUN_INSTALL") || path.join(home, ".bun"), "bin"),
    ...(windows ? [
      under(appData, "npm"),
      under(localData, "pnpm"),
      under(localData, "Yarn", "bin"),
      under(get("SCOOP") || path.join(home, "scoop"), "shims"),
      under(get("SCOOP_GLOBAL"), "shims"),
      under(get("ProgramFiles"), "nodejs"),
      under(get("ProgramFiles(x86)"), "nodejs"),
    ] : [
      under(get("FNM_DIR") || path.join(xdgData, "fnm"), "aliases", "default", "bin"),
      path.join(xdgData, "pnpm"),
      path.join(xdgData, "mise", "shims"),
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".yarn", "bin"),
      path.join(home, ".asdf", "shims"),
      ...(platform === "darwin" ? ["/opt/homebrew/bin", path.join(home, "Library", "pnpm")] : []),
      "/usr/local/bin", "/usr/bin", "/bin",
    ]),
    path.join(home, ".local", "bin"),
    ...(windows ? [
      under(localData, "Programs", "OpenAI", "Codex", "bin"),
      under(localData, "OpenAI", "Codex", "bin"),
    ] : []),
    ...resolveFallbackRuntimeBinDirs({ env, platform, home, requireExisting: false }),
  ];
  return dirs.filter((entry): entry is string => Boolean(entry));
}

export function locateLocalExecutables(
  binary: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    home?: string;
    cwd?: string;
    extraWindowsExtensions?: readonly string[];
    extraDirs?: readonly string[];
    includeLoginShellPath?: boolean;
  } = {},
): string[] {
  const { env = process.env, platform = process.platform, home = os.homedir(), cwd = process.cwd() } = options;
  const command = binary.trim();
  if (!command || /[\0\r\n"]/.test(command)) return [];

  const windows = platform === "win32";
  const explicitPath = path.isAbsolute(command) || command.includes("/") || (windows && /[\\:]/.test(command));
  const supportedExtensions = [...windowsExtensions, ...(options.extraWindowsExtensions ?? [])];
  const extensions = (executableEnvValue(env, "PATHEXT", windows) ?? windowsExtensions.join(";"))
    .split(";").map((extension) => extension.trim().toLowerCase());
  const names = windows && !path.extname(command)
    ? [...new Set([...extensions, ...(options.extraWindowsExtensions ?? [])])]
        .filter((extension) => supportedExtensions.includes(extension))
        .map((extension) => command + extension)
    : [command];

  const basePath = executableEnvValue(env, "PATH", windows) ?? "";
  const loginPath = !windows && options.includeLoginShellPath && env === process.env
    ? loadLoginShellPath({ env, platform })
    : undefined;
  const searchPath = loginPath ? mergePathLists(basePath, loginPath, platform) : basePath;
  const directories = explicitPath ? [cwd] : [
    ...searchPath.split(windows ? ";" : ":").map((dir) => dir.trim().replace(/^"(.*)"$/, "$1")),
    ...(options.extraDirs ?? []),
    ...globalBinDirectories(env, platform, home),
  ].filter((dir) => path.isAbsolute(dir));

  const seen = new Set<string>();
  const results: string[] = [];
  for (const dir of directories) {
    for (const name of names) {
      const candidate = path.resolve(dir, name);
      const key = windows ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const stats = statSync(candidate);
        if (!stats.isFile()) continue;
        if (isWindowsAppExecutionAliasStub(candidate, stats.size, platform)) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        results.push(candidate);
      } catch {
        // Missing, unreadable or non-executable candidate.
      }
    }
  }
  return results;
}
