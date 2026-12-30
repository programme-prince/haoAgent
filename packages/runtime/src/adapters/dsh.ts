import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { executableEnvValue, locateLocalExecutables } from "@haoagent/shared/local-executable";
import { execCli, isTransientProbeError, probeCliBinary } from "../shared/process.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import {
  resolveContextWindow,
  RUNTIME_METADATA,
  type ApprovalPolicy,
  type McpServerConfig,
  type RuntimeContextUsage,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
} from "@haoagent/shared";
import type {
  AgentRuntimeAdapter,
  ReadContextUsageOptions,
  RuntimeSession,
  StartSessionOptions,
} from "../interface.js";
import { AcpRuntimeSession, parseAcpConfigOptions, type AcpConfigState } from "./acp-client.js";

const execFileAsync = promisify(execFile);
const DSH_DEFAULT_BINARY = "dsh";
const DSH_DEFAULT_ARGS = ["--profile", "acp"];
const DSH_INIT_TIMEOUT_MS = 60_000;
const DSH_CONTEXT_CACHE_LIMIT = 256;
const DSH_DOCS_URL = "https://github.com/deepseek-ai/deepseek-harness";
export const DSH_OFFICIAL_UPDATE_URL = "https://harness.deepseek.com";

export interface DshDesktopLaunchResult {
  ok: boolean;
  launched: boolean;
  path?: string;
  message: string;
  docsUrl: string;
}

/**
 * DSH only returns its model catalog from `session/new` / `session/resume` / `session/set_config_option`.
 * Cache the latest discovered catalog per binary so health checks and model pickers can show it
 * without issuing a catalog probe on every health check.
 *
 * The cache is in-process only (never persisted to disk): once the daemon restarts the catalog is
 * probed again from a live ACP handshake, so the list always tracks what DSH currently reports and
 * never freezes an outdated snapshot.
 */
const DSH_MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
const DSH_PROBE_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const DSH_PROBE_INIT_TIMEOUT_MS = 60_000;

interface DshModelsCacheEntry {
  models: RuntimeModelOption[];
  probedAt: number;
}

interface DshProbeFailureEntry {
  failedAt: number;
  message: string;
}

const dshModelsCache = new Map<string, DshModelsCacheEntry>();
const dshCalibratedWindows = new Map<string, number>();
const dshProbeFailures = new Map<string, DshProbeFailureEntry>();
const dshProbeInFlight = new Map<string, Promise<{ models: RuntimeModelOption[]; message?: string }>>();

function cacheKey(bin?: string): string {
  const trimmed = bin?.trim() || DSH_DEFAULT_BINARY;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isCacheFresh(entry: DshModelsCacheEntry | undefined): boolean {
  return Boolean(entry && Date.now() - entry.probedAt < DSH_MODEL_CACHE_TTL_MS);
}

export function getCachedDshModels(bin?: string): RuntimeModelOption[] {
  return dshModelsCache.get(cacheKey(bin))?.models ?? [];
}

function applyCalibratedWindows(models: RuntimeModelOption[]): RuntimeModelOption[] {
  if (dshCalibratedWindows.size === 0) return models;
  return models.map((model) => {
    const calibrated = dshCalibratedWindows.get(model.id);
    return calibrated ? { ...model, contextWindow: calibrated } : model;
  });
}

export function cacheDshModels(bin: string | undefined, models: RuntimeModelOption[]): void {
  if (models.length === 0) return;
  dshModelsCache.set(cacheKey(bin), { models: applyCalibratedWindows(models), probedAt: Date.now() });
  dshProbeFailures.delete(cacheKey(bin));
}

export function updateCachedDshModelContextWindow(
  bin: string | undefined,
  modelId: string | undefined,
  contextWindow: number
): void {
  if (!modelId || !Number.isFinite(contextWindow) || contextWindow <= 0) return;
  const key = cacheKey(bin);
  const entry = dshModelsCache.get(key);
  const cachedModel = entry?.models.find((m) => m.id === modelId);
  const rounded = Math.round(
    resolveContextWindow({
      modelId,
      modelLabel: cachedModel?.label,
      runtimeType: "dsh",
      reportedWindow: contextWindow,
      catalogWindow: cachedModel?.contextWindow,
    }) ?? contextWindow
  );
  dshCalibratedWindows.set(modelId, rounded);
  if (!entry) return;
  const updated = entry.models.map((m) =>
    m.id === modelId ? { ...m, contextWindow: rounded } : m
  );
  dshModelsCache.set(key, { ...entry, models: updated });
}

export function clearDshModelsCache(): void {
  dshModelsCache.clear();
  dshCalibratedWindows.clear();
  dshProbeFailures.clear();
  dshProbeInFlight.clear();
  commandPathCache.clear();
  dshBinaryResolutionCache = null;
  windowsInstallDirCache = null;
  windowsInstallDirInFlight = null;
}

/**
 * Runs a throwaway ACP handshake (`initialize` + `session/new`) against the DSH CLI purely to
 * collect the model catalog from `configOptions`, then kills the process. Never sends a prompt.
 */
async function probeDshModelCatalog(
  bin: string,
  env?: Record<string, string>
): Promise<{ models: RuntimeModelOption[]; message?: string }> {
  const rpc = new StdioJsonRpcClient(bin, [...DSH_DEFAULT_ARGS], {
    cwd: os.tmpdir(),
    env,
  });
  let configState: AcpConfigState | undefined;
  let sessionId: string | undefined;
  try {
    rpc.start();
    await rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "haoAgent", version: "0.1.0" },
    }, DSH_PROBE_INIT_TIMEOUT_MS);
    const sessionRes = await rpc.request<{ sessionId?: string; configOptions?: unknown }>(
      "session/new",
      { cwd: os.tmpdir(), mcpServers: [] },
      DSH_PROBE_INIT_TIMEOUT_MS
    );
    sessionId = sessionRes?.sessionId ? String(sessionRes.sessionId) : undefined;
    configState = parseAcpConfigOptions(sessionRes?.configOptions, "dsh");
  } finally {
    // Best-effort cleanup so DSH does not keep a dangling probe session around.
    if (sessionId) {
      await rpc.request("session/close", { sessionId }, 3_000).catch(() => {});
    }
    await rpc.close().catch(() => {});
  }
  if (!configState || configState.models.length === 0) {
    return {
      models: [],
      message: "DSH 握手成功但未返回模型目录（可能尚未登录或未配置 provider）。",
    };
  }
  return { models: configState.models };
}

/**
 * Probes the catalog when the cache is cold/stale, with a failure backoff so an offline DSH
 * does not get hammered on every health check. Concurrent callers share one probe.
 */
async function ensureDshModels(
  bin: string,
  env?: Record<string, string>,
  options?: { forceRefresh?: boolean }
): Promise<{ models: RuntimeModelOption[]; message?: string }> {
  const key = cacheKey(bin);
  if (!options?.forceRefresh) {
    const cached = dshModelsCache.get(key);
    if (isCacheFresh(cached)) return { models: cached!.models };
    const failure = dshProbeFailures.get(key);
    if (failure && Date.now() - failure.failedAt < DSH_PROBE_FAILURE_BACKOFF_MS) {
      return { models: [], message: failure.message };
    }
  }
  const inFlight = dshProbeInFlight.get(key);
  if (inFlight) return inFlight;
  const probe = probeDshModelCatalog(bin, env)
    .then((result) => {
      if (result.models.length > 0) {
        dshModelsCache.set(key, { models: applyCalibratedWindows(result.models), probedAt: Date.now() });
        dshProbeFailures.delete(key);
      } else {
        dshProbeFailures.set(key, {
          failedAt: Date.now(),
          message: result.message ?? "DSH 未返回模型目录。",
        });
      }
      return result;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      dshProbeFailures.set(key, { failedAt: Date.now(), message });
      return { models: [] as RuntimeModelOption[], message };
    })
    .finally(() => {
      dshProbeInFlight.delete(key);
    });
  dshProbeInFlight.set(key, probe);
  return probe;
}

function stripQuotes(value: string): string {
  return value.trim().replace(/^"|"$/g, "");
}

/**
 * On Windows `spawn`/`execFile` run through `cmd.exe` when `shell: true`, which does not
 * quote the executable path for us. Absolute paths containing spaces (e.g. installed
 * under `C:\Program Files`) must be quoted or cmd.exe truncates them at the first space.
 */
function executableToken(candidate: string): string {
  if (process.platform !== "win32") return candidate;
  if (!path.isAbsolute(candidate)) return candidate;
  if (!/\s/.test(candidate) || /^".*"$/.test(candidate)) return candidate;
  return `"${candidate}"`;
}

async function probeDshBinary(
  bin: string,
  options?: { allowWindowsCmdFallback?: boolean; env?: NodeJS.ProcessEnv }
): Promise<DshBinaryResolution> {
  const token = executableToken(bin);
  try {
    const result = await probeCliBinary(stripQuotes(bin), { env: options?.env });
    return { ...result, binaryPath: stripQuotes(result.binaryPath), probedBin: token };
  } catch (error) {
    // Windows PATH may expose dsh.cmd even when the shell-less probe cannot resolve `dsh`.
    if (
      options?.allowWindowsCmdFallback !== false &&
      process.platform === "win32" &&
      stripQuotes(bin).toLowerCase() === DSH_DEFAULT_BINARY
    ) {
      try {
        const result = await probeCliBinary("dsh.cmd", { env: options?.env });
        return { ...result, binaryPath: stripQuotes(result.binaryPath), probedBin: "dsh.cmd" };
      } catch {
        // fall through to the original error
      }
    }
    throw error;
  }
}

interface DshBinaryResolution {
  version: string;
  binaryPath: string;
  probedBin: string;
}

const DSH_BINARY_CACHE_TTL_MS = 60_000;
const WINDOWS_INSTALL_DIR_CACHE_TTL_MS = 5 * 60_000;
const REGISTRY_QUERY_TIMEOUT_MS = 4_000;
const DSH_DESKTOP_DIR_NAMES = [
  "DeepSeek Harness",
  "deepseek harness",
  "DeepSeek-Harness",
  "deepseek-harness",
] as const;

let dshBinaryResolutionCache: { key: string; resolvedAt: number; value: DshBinaryResolution } | null = null;
let windowsInstallDirCache: { fetchedAt: number; dirs: string[] } | null = null;
let windowsInstallDirInFlight: Promise<string[]> | null = null;

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
}

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

function userHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || os.homedir();
}

/**
 * Possible DeepSeek Harness desktop install directories discovered from standard locations
 * (no hard-coded drive or custom path). Windows custom install locations are additionally
 * resolved from the uninstall registry by {@link queryWindowsDshInstallDirs}.
 */
function desktopInstallDirsFromEnvironment(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  if (process.platform === "win32") {
    const roots = [
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.ProgramData,
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs") : undefined,
      env.LOCALAPPDATA,
    ].filter((value): value is string => Boolean(value));
    for (const root of roots) {
      for (const name of DSH_DESKTOP_DIR_NAMES) {
        const dir = path.join(root, name);
        if (isExistingDir(dir)) dirs.push(dir);
      }
    }
  } else if (process.platform === "darwin") {
    const home = userHomeDir(env);
    for (const root of ["/Applications", path.join(home, "Applications")]) {
      for (const name of ["DeepSeek Harness.app", "deepseek harness.app"]) {
        const app = path.join(root, name);
        if (fs.existsSync(app)) dirs.push(app);
      }
    }
  } else {
    const home = userHomeDir(env);
    const roots = [
      "/opt",
      "/usr/local/lib",
      "/usr/lib",
      path.join(home, ".local", "share"),
      path.join(home, ".local", "opt"),
      path.join(home, ".local", "bin"),
    ];
    for (const root of roots) {
      for (const name of DSH_DESKTOP_DIR_NAMES) {
        const dir = path.join(root, name);
        if (isExistingDir(dir)) dirs.push(dir);
      }
    }
  }
  return dirs;
}

function desktopExecutableInInstallDir(dir: string): string | undefined {
  if (process.platform === "win32") {
    const exe = path.join(dir, "DeepSeek Harness.exe");
    if (isExistingFile(exe)) return exe;
    return undefined;
  }
  if (process.platform === "darwin") {
    if (/DeepSeek Harness\.app$/i.test(dir) && fs.existsSync(dir)) return dir;
    const app = path.join(dir, "DeepSeek Harness.app");
    if (fs.existsSync(app)) return app;
    return undefined;
  }
  for (const name of ["deepseek-harness", "DeepSeek Harness", "DeepSeekHarness.AppImage", "deepseek-harness.AppImage"]) {
    const candidate = path.join(dir, name);
    if (isExistingFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Candidate paths to the CLI bundled inside the official desktop app. The bundled CLI is not
 * added to PATH by the installer, so discovering the install directory is the only generic way
 * to find it on machines that did not also install the npm package globally.
 */
function bundledDshCliCandidates(installDir: string): string[] {
  const bases =
    process.platform === "darwin" && /\.app$/i.test(installDir)
      ? [path.join(installDir, "Contents", "Resources"), path.join(installDir, "Resources")]
      : [installDir];
  const out: string[] = [];
  for (const base of bases) {
    if (process.platform === "win32") {
      out.push(
        path.join(base, "resources", "runtime", "cli", "bin", "dsh.cmd"),
        path.join(base, "resources", "runtime", "cli", "bin", "dsh.exe"),
        path.join(base, "resources", "runtime", "cli", "bin", "dsh.bat")
      );
    } else {
      out.push(path.join(base, "resources", "runtime", "cli", "bin", "dsh"));
    }
  }
  return out;
}

function extractRegistryPaths(stdout: string): { dirs: string[]; executables: string[] } {
  const dirs: string[] = [];
  const executables: string[] = [];
  const valueRe = /^\s*(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/;
  const pushFromPath = (raw: string, allowCommaVersion: boolean): void => {
    let value = raw.trim();
    if (allowCommaVersion) value = value.replace(/,\s*-?\d+\s*$/, "");
    // UninstallString / DisplayIcon may append command-line switches after a quoted path
    // (e.g. `"C:\Apps\DeepSeek Harness\Uninstall DeepSeek Harness.exe" /allusers`).
    // Extract the quoted executable BEFORE stripping quotes, otherwise the leading quote is
    // removed and the regex no longer matches.
    const quoted = value.match(/^"([^"]+\.(?:exe|cmd|bat))"/i);
    const cleaned = quoted ? quoted[1].trim() : stripQuotes(value);
    if (!cleaned) return;
    if (isExistingFile(cleaned)) {
      if (/DeepSeek Harness\.exe$/i.test(cleaned)) executables.push(cleaned);
      const parent = path.dirname(cleaned);
      if (isExistingDir(parent)) dirs.push(parent);
      return;
    }
    if (isExistingDir(cleaned)) dirs.push(cleaned);
  };
  for (const line of stdout.split(/\r?\n/)) {
    const match = valueRe.exec(line);
    if (!match) continue;
    const name = match[1].trim().toLowerCase();
    const data = match[2].trim();
    if (name === "installlocation") {
      pushFromPath(data, false);
    } else if (name === "displayicon") {
      pushFromPath(data, true);
    } else if (name === "uninstallstring") {
      pushFromPath(data, false);
    }
  }
  return { dirs, executables };
}

/**
 * Reads Windows uninstall registry entries so installs on a custom drive/folder (the installer
 * lets users pick any directory) are still found. Cached because `reg query` is relatively slow.
 */
function queryWindowsDshInstallDirs(): Promise<string[]> {
  if (process.platform !== "win32") return Promise.resolve([]);
  const now = Date.now();
  if (windowsInstallDirCache && now - windowsInstallDirCache.fetchedAt < WINDOWS_INSTALL_DIR_CACHE_TTL_MS) {
    return Promise.resolve(windowsInstallDirCache.dirs);
  }
  if (windowsInstallDirInFlight) return windowsInstallDirInFlight;
  const keys = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  const query = (async () => {
    const dirs = new Set<string>();
    for (const key of keys) {
      try {
        const { stdout } = await execFileAsync(
          "reg",
          ["query", key, "/s", "/f", "DeepSeek Harness", "/d"],
          { timeout: REGISTRY_QUERY_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }
        );
        const parsed = extractRegistryPaths(stdout);
        for (const dir of parsed.dirs) dirs.add(dir);
        for (const exe of parsed.executables) {
          const parent = path.dirname(exe);
          if (isExistingDir(parent)) dirs.add(parent);
        }
      } catch {
        // Missing key or no match: fall back to the environment-based roots.
      }
    }
    const result = Array.from(dirs);
    windowsInstallDirCache = { fetchedAt: Date.now(), dirs: result };
    return result;
  })().finally(() => {
    windowsInstallDirInFlight = null;
  });
  windowsInstallDirInFlight = query;
  return query;
}

/** Standard global CLI bin directories that may not be on the daemon's PATH. */
function globalDshCliCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = userHomeDir(env);
  const out: string[] = [];
  if (process.platform === "win32") {
    if (env.APPDATA) out.push(path.join(env.APPDATA, "npm", "dsh.cmd"));
    if (env.LOCALAPPDATA) {
      out.push(path.join(env.LOCALAPPDATA, "pnpm", "dsh.cmd"));
      out.push(path.join(env.LOCALAPPDATA, "Yarn", "bin", "dsh.cmd"));
    }
    if (env.PNPM_HOME) out.push(path.join(env.PNPM_HOME, "dsh.cmd"));
    if (env.NPM_CONFIG_PREFIX) out.push(path.join(env.NPM_CONFIG_PREFIX, "dsh.cmd"));
    if (env.ProgramFiles) out.push(path.join(env.ProgramFiles, "nodejs", "dsh.cmd"));
    out.push(path.join(home, ".dsh", "bin", "dsh.cmd"));
  } else {
    if (env.PNPM_HOME) out.push(path.join(env.PNPM_HOME, "dsh"));
    if (env.NPM_CONFIG_PREFIX) out.push(path.join(env.NPM_CONFIG_PREFIX, "bin", "dsh"));
    out.push(
      path.join(home, ".local", "bin", "dsh"),
      path.join(home, ".npm-global", "bin", "dsh"),
      path.join(home, ".npm", "bin", "dsh"),
      path.join(home, ".pnpm-global", "bin", "dsh"),
      path.join(home, ".dsh", "bin", "dsh"),
      "/usr/local/bin/dsh",
      "/opt/homebrew/bin/dsh",
      "/usr/bin/dsh"
    );
  }
  if (env.DSH_HOME) {
    out.push(path.join(env.DSH_HOME, "bin", process.platform === "win32" ? "dsh.cmd" : "dsh"));
  }
  return out;
}

function desktopCandidatesInDir(dir: string): string[] {
  const out: string[] = [];
  for (const cli of bundledDshCliCandidates(dir)) {
    if (isExistingFile(cli)) out.push(cli);
  }
  return out;
}

function describeLaunchError(error: unknown, bin: string, cwd: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const displayBin = stripQuotes(bin);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return new Error(`DSH 工作目录不存在：${cwd}`);
  }
  if (/ENOENT|not recognized as an internal or external command|spawn .{0,200}ENOENT/i.test(message)) {
    return new Error(
      `无法启动 DeepSeek Harness (${displayBin})：未找到命令或可执行路径无效。请在设置中填写 dsh.cmd 或完整的 dsh 路径。`
    );
  }
  if (/api[ _-]?key|unauthori[sz]ed|authentication required|\b401\b|provider.{0,40}(?:not configured|missing|unknown)/i.test(message)) {
    return new Error(`DeepSeek Harness 凭据或 provider 未配置：${message}`);
  }
  if (/mcp/i.test(message) && /(?:invalid|error|fail|config)/i.test(message)) {
    return new Error(`DeepSeek Harness MCP 配置错误：${message}`);
  }
  return error instanceof Error ? error : new Error(message);
}

const commandPathCache = new Map<string, string>();

/**
 * DSH validates stdio MCP `command` fields as absolute paths and rejects bare command
 * names (e.g. `npx`) that other runtimes happily resolve via PATH. Resolve relative
 * commands to their absolute executable path (with `.cmd`/`.exe` fallback on Windows)
 * before handing them to DSH; already-absolute paths pass through untouched.
 */
async function toAbsoluteMcpCommand(command: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const trimmed = command.trim();
  if (!trimmed) return command;
  if (path.isAbsolute(trimmed)) return trimmed;
  const mergedEnv = env ? { ...process.env, ...env } : process.env;
  const windows = process.platform === "win32";
  const pathVal = executableEnvValue(mergedEnv, "PATH", windows) ?? "";
  const bundledDir = executableEnvValue(mergedEnv, "HAOAGENT_BUNDLED_NODE_DIR", windows) ?? "";
  const cacheKey = `${pathVal}\0${bundledDir}\0${trimmed}`;
  const cached = commandPathCache.get(cacheKey);
  if (cached) return cached;
  const winner = locateLocalExecutables(trimmed, { env: mergedEnv })[0];
  if (winner) {
    commandPathCache.set(cacheKey, winner);
    return winner;
  }
  return command;
}

export async function absolutizeMcpCommands(
  servers: McpServerConfig[],
  env?: NodeJS.ProcessEnv,
): Promise<McpServerConfig[]> {
  return Promise.all(
    servers.map(async (server) => {
      if (server.transport !== "stdio" || !server.command) return server;
      const resolved = await toAbsoluteMcpCommand(server.command, env);
      return resolved === server.command ? server : { ...server, command: resolved };
    })
  );
}

/**
 * Maps haoAgent's approval policy onto DSH's sandbox mode. DSH reads its permission
 * mode exclusively from `DSH_PERMISSION_MODE` (profile default: `workspace-write`),
 * which is a separate axis from ACP approval requests: `workspace-write` keeps the
 * `dsh-sandbox-local` ACL materialization active (which can fail with
 * `SetNamedSecurityInfoW` errors on locked-down Windows setups), while
 * `danger-full-access` disables the sandbox and auto-approves everything. Without
 * this mapping haoAgent's "full access" never reached the sandbox layer.
 */
export function dshPermissionModeEnv(policy: ApprovalPolicy): Record<string, string> {
  return {
    DSH_PERMISSION_MODE: policy === "full-auto" ? "danger-full-access" : "workspace-write",
  };
}

function deriveDesktopFromDshPath(rawPath: string): string | undefined {
  const cleaned = stripQuotes(rawPath);
  if (!cleaned || cleaned.includes("%~dp0")) return undefined;
  if (/DeepSeek Harness\.exe$/i.test(cleaned) && fs.existsSync(cleaned)) return cleaned;
  if (process.platform === "darwin" && /DeepSeek Harness\.app$/i.test(cleaned) && fs.existsSync(cleaned)) {
    return cleaned;
  }
  let current = path.dirname(cleaned);
  // dsh.cmd lives under <install root>/resources/runtime/cli/bin.
  for (let i = 0; i < 6; i++) {
    const hit = desktopExecutableInInstallDir(current);
    if (hit) return hit;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function readShimReferencedPaths(filePath: string): string[] {
  const refs: string[] = [];
  try {
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > 256 * 1024) return refs;
    const content = fs.readFileSync(filePath, "utf8");
    for (const match of content.matchAll(/"([^"\r\n]+)"/g)) {
      refs.push(match[1].trim());
    }
    for (const match of content.matchAll(/([A-Za-z]:\\[^\r\n"]+?\.(?:cmd|exe))/gi)) {
      refs.push(match[1].trim());
    }
  } catch {
    // Unreadable shims simply produce no references.
  }
  return refs;
}

function shimVariants(filePath: string): string[] {
  const variants = [filePath];
  if (process.platform === "win32" && !/\.[a-z0-9]+$/i.test(filePath)) {
    variants.push(`${filePath}.cmd`);
  }
  return variants;
}

/** Returns the desktop executable referenced by (or implied by) a `dsh` shim path. */
function desktopExecutableBehindPath(input: string): string | undefined {
  for (const variant of shimVariants(input)) {
    const direct = deriveDesktopFromDshPath(variant);
    if (direct) return direct;
    if (!fs.existsSync(variant)) continue;
    for (const ref of readShimReferencedPaths(variant)) {
      const derived = deriveDesktopFromDshPath(ref);
      if (derived) return derived;
    }
    // Follow relative sibling references such as `$basedir/dsh.cmd` or `%~dp0\dsh.cmd`.
    if (/\.[cC][mM][dD]$/.test(variant)) {
      const sibling = path.join(path.dirname(variant), "dsh.cmd");
      if (sibling !== variant && fs.existsSync(sibling)) {
        for (const ref of readShimReferencedPaths(sibling)) {
          const derived = deriveDesktopFromDshPath(ref);
          if (derived) return derived;
        }
      }
    }
  }
  return undefined;
}

function desktopDirOfExecutable(exe: string): string {
  if (process.platform === "darwin" && /\.app$/i.test(exe)) return exe;
  return path.dirname(exe);
}

function desktopInstallDirsFromInputs(inputs: string[]): string[] {
  const dirs: string[] = [];
  for (const input of inputs) {
    const desktop = desktopExecutableBehindPath(input);
    if (desktop) dirs.push(desktopDirOfExecutable(desktop));
  }
  return dirs;
}

/**
 * Locates the official DeepSeek Harness desktop executable that owns the bundled `dsh` CLI.
 * haoAgent never replaces this runtime itself; the returned path is used only to open the
 * desktop app's own updater flow.
 */
export function findDshDesktopExecutable(options?: {
  binaryPath?: string;
  binaryOverride?: string;
}): string | null {
  const inputs = [options?.binaryOverride, options?.binaryPath]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));

  const fromInputs = desktopInstallDirsFromInputs(inputs);
  if (fromInputs.length > 0) {
    for (const dir of fromInputs) {
      const hit = desktopExecutableInInstallDir(dir);
      if (hit) return hit;
    }
  }

  for (const dir of desktopInstallDirsFromEnvironment()) {
    const hit = desktopExecutableInInstallDir(dir);
    if (hit) return hit;
  }
  return null;
}

/** Same as {@link findDshDesktopExecutable} but also consults the Windows uninstall registry. */
async function findDshDesktopExecutableAsync(options?: {
  binaryPath?: string;
  binaryOverride?: string;
}): Promise<string | null> {
  const syncHit = findDshDesktopExecutable(options);
  if (syncHit) return syncHit;
  for (const dir of await queryWindowsDshInstallDirs()) {
    const hit = desktopExecutableInInstallDir(dir);
    if (hit) return hit;
  }
  return null;
}

/**
 * Ordered list of `dsh` executable candidates: explicit override, PATH, the CLI bundled with
 * a discovered desktop install, and common global package-manager bin directories. Bare names
 * are handed to the OS PATH lookup; absolute candidates are only kept when they exist.
 */
export async function discoverDshCliCandidates(
  binaryOverride?: string,
  env?: Record<string, string>,
  options?: { includeWindowsRegistry?: boolean }
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const keyOf = (value: string) => (process.platform === "win32" ? value.toLowerCase() : value);
  const add = (value: string | undefined, addOpts?: { requireExists?: boolean }): void => {
    const trimmed = stripQuotes(value ?? "");
    if (!trimmed) return;
    if (addOpts?.requireExists && path.isAbsolute(trimmed) && !isExistingFile(trimmed)) return;
    const key = keyOf(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };

  const explicit = stripQuotes(binaryOverride?.trim() ?? "");
  // An explicit override is authoritative: do not silently fall back to auto-discovery,
  // otherwise a deliberately invalid path would pick up some other install instead of failing.
  if (explicit) return [explicit];

  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  add(DSH_DEFAULT_BINARY);
  if (process.platform === "win32") add("dsh.cmd");

  const installDirs = new Set<string>();
  for (const dir of desktopInstallDirsFromEnvironment(effectiveEnv)) installDirs.add(dir);
  if (options?.includeWindowsRegistry !== false) {
    for (const dir of await queryWindowsDshInstallDirs()) installDirs.add(dir);
  }
  for (const dir of installDirs) {
    for (const cand of desktopCandidatesInDir(dir)) add(cand, { requireExists: true });
    const desktop = desktopExecutableInInstallDir(dir);
    if (desktop) {
      for (const cand of desktopCandidatesInDir(desktopDirOfExecutable(desktop))) {
        add(cand, { requireExists: true });
      }
    }
  }

  for (const cand of globalDshCliCandidates(effectiveEnv)) add(cand, { requireExists: true });
  return out;
}

/**
 * Probes candidates in priority order and returns the first working `dsh`.
 * Fast candidates (explicit, PATH, env-based desktop dirs, global dirs) run first;
 * the slow Windows uninstall registry scan runs only if all fast candidates miss.
 * Results are cached briefly so health checks and session creation agree on the same binary;
 * `clearDshModelsCache()` clears the cache when the user explicitly re-detects.
 */
async function resolveDshBinary(
  binaryOverride?: string,
  env?: Record<string, string>
): Promise<DshBinaryResolution> {
  const hasCustomEnv = Boolean(env && Object.keys(env).length > 0);
  const probeEnv = hasCustomEnv ? { ...process.env, ...env } : process.env;
  const key = `${process.platform}:${binaryOverride?.trim() ?? ""}`;
  const cached = dshBinaryResolutionCache;
  if (!hasCustomEnv && cached && cached.key === key && Date.now() - cached.resolvedAt < DSH_BINARY_CACHE_TTL_MS) {
    return cached.value;
  }
  const fastCandidates = await discoverDshCliCandidates(binaryOverride, env, {
    includeWindowsRegistry: false,
  });
  const probeList = async (
    candidates: string[]
  ): Promise<{ hit?: DshBinaryResolution; error?: unknown; existingCandidate?: string }> => {
    const hasSeparateCmdCandidate =
      process.platform === "win32" && candidates.some((cand) => cand.toLowerCase() === "dsh.cmd");
    let lastError: unknown;
    let existingCandidate: string | undefined;
    for (const candidate of candidates) {
      const located = locateLocalExecutables(stripQuotes(candidate), { env: probeEnv })[0] ?? stripQuotes(candidate);
      const candidateFile = path.isAbsolute(located) && isExistingFile(located) ? located : undefined;
      try {
        const result = await probeDshBinary(candidate, {
          allowWindowsCmdFallback: !hasSeparateCmdCandidate,
          env: probeEnv,
        });
        if (!hasCustomEnv) {
          dshBinaryResolutionCache = { key, resolvedAt: Date.now(), value: result };
        }
        return { hit: result };
      } catch (error) {
        if (candidateFile && isTransientProbeError(error)) {
          lastError = error;
          existingCandidate = candidateFile;
        } else if (!lastError || isTransientProbeError(error)) {
          lastError = error;
          if (candidateFile) existingCandidate = candidateFile;
        }
      }
    }
    return { error: lastError, existingCandidate };
  };

  const fastResult = await probeList(fastCandidates);
  if (fastResult.hit) return fastResult.hit;
  let lastError = fastResult.error;
  let existingCandidate = fastResult.existingCandidate;

  const explicit = stripQuotes(binaryOverride?.trim() ?? "");
  if (!explicit && process.platform === "win32") {
    const seen = new Set(fastCandidates.map((c) => c.toLowerCase()));
    const regCandidates: string[] = [];
    for (const dir of await queryWindowsDshInstallDirs()) {
      for (const cand of desktopCandidatesInDir(dir)) {
        const norm = stripQuotes(cand);
        if (norm && isExistingFile(norm) && !seen.has(norm.toLowerCase())) {
          seen.add(norm.toLowerCase());
          regCandidates.push(norm);
        }
      }
      const desktop = desktopExecutableInInstallDir(dir);
      if (desktop) {
        for (const cand of desktopCandidatesInDir(desktopDirOfExecutable(desktop))) {
          const norm = stripQuotes(cand);
          if (norm && isExistingFile(norm) && !seen.has(norm.toLowerCase())) {
            seen.add(norm.toLowerCase());
            regCandidates.push(norm);
          }
        }
      }
    }
    if (regCandidates.length > 0) {
      const regResult = await probeList(regCandidates);
      if (regResult.hit) return regResult.hit;
      if (regResult.error && (!lastError || isTransientProbeError(regResult.error))) {
        lastError = regResult.error;
        if (regResult.existingCandidate) existingCandidate = regResult.existingCandidate;
      }
    }
  }
  const finalError =
    lastError ?? new Error(`未找到可用的 DeepSeek Harness CLI (${binaryOverride?.trim() || DSH_DEFAULT_BINARY})`);
  if (existingCandidate && finalError && typeof finalError === "object") {
    (finalError as { dshExistingPath?: string }).dshExistingPath = existingCandidate;
  }
  throw finalError;
}

export async function launchDshDesktopApp(options?: {
  binaryPath?: string;
  binaryOverride?: string;
}): Promise<DshDesktopLaunchResult> {
  const exe = await findDshDesktopExecutableAsync(options);
  if (!exe) {
    return {
      ok: false,
      launched: false,
      docsUrl: DSH_OFFICIAL_UPDATE_URL,
      message:
        "未找到本机 DeepSeek Harness 桌面端安装目录。请先启动官方桌面端完成更新，或前往官网下载最新版本。",
    };
  }
  try {
    const child =
      process.platform === "darwin" && exe.endsWith(".app")
        ? spawn("open", [exe], { detached: true, stdio: "ignore" })
        : spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => {});
    child.unref();
    return {
      ok: true,
      launched: true,
      path: exe,
      docsUrl: DSH_OFFICIAL_UPDATE_URL,
      message:
        "已打开 DeepSeek Harness 桌面端，请在其中完成更新，完成后返回 haoAgent 点击「重新检测」。",
    };
  } catch (error) {
    return {
      ok: false,
      launched: false,
      docsUrl: DSH_OFFICIAL_UPDATE_URL,
      message: `启动 DeepSeek Harness 桌面端失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export class DshAdapter implements AgentRuntimeAdapter {
  readonly type = "dsh" as const;
  readonly capabilities = RUNTIME_METADATA.dsh.capabilities;
  private readonly latestContextUsage = new Map<string, RuntimeContextUsage>();

  async readContextUsage({ externalSessionId, cwd }: ReadContextUsageOptions): Promise<RuntimeContextUsage | null> {
    return this.latestContextUsage.get(`${cwd}\0${externalSessionId}`) ?? null;
  }

  async checkHealth(
    binaryOverride?: string,
    env?: Record<string, string>
  ): Promise<RuntimeHealthInfo> {
    const explicit = binaryOverride?.trim();
    const displayBin = explicit || DSH_DEFAULT_BINARY;
    let probe: DshBinaryResolution;
    try {
      probe = await resolveDshBinary(explicit, env);
    } catch (error) {
      const existingPath =
        error && typeof error === "object" && typeof (error as { dshExistingPath?: unknown }).dshExistingPath === "string"
          ? (error as { dshExistingPath: string }).dshExistingPath
          : undefined;
      if (existingPath && isTransientProbeError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[dsh] health probe timed out for ${existingPath}: ${detail}`);
        return {
          type: "dsh" as const,
          displayName: "DeepSeek Harness",
          description:
            "DeepSeek Harness ACP 服务（dsh --profile acp）。凭据由 DSH 自行管理，仅支持一次性权限确认；自动安装与登录由 DSH 官方渠道负责。",
          docsUrl: DSH_DOCS_URL,
          isDebug: false,
          models: getCachedDshModels(explicit),
          available: false,
          binaryPath: existingPath,
          hint: `检测到 DeepSeek Harness CLI (${existingPath})，但本次探测超时或暂时无响应，请稍后刷新重试`,
          hintCode: "runtime.hint.dshProbeTimeout",
          hintParams: { bin: existingPath },
        };
      }
      return {
        type: "dsh" as const,
        displayName: "DeepSeek Harness",
        description:
          "DeepSeek Harness ACP 服务（dsh --profile acp）。凭据由 DSH 自行管理，仅支持一次性权限确认；自动安装与登录由 DSH 官方渠道负责。",
        docsUrl: DSH_DOCS_URL,
        isDebug: false,
        models: getCachedDshModels(explicit),
        available: false,
        hint: `未检测到 DeepSeek Harness CLI (${displayBin})。请先安装 DeepSeek Harness 桌面端，或在设置中填写 dsh.cmd / 完整路径。`,
        hintCode: "runtime.hint.dshNotFound",
        hintParams: { bin: displayBin },
      };
    }
    const meta = {
      type: "dsh" as const,
      displayName: "DeepSeek Harness",
      description:
        "DeepSeek Harness ACP 服务（dsh --profile acp）。凭据由 DSH 自行管理，仅支持一次性权限确认；自动安装与登录由 DSH 官方渠道负责。",
      docsUrl: DSH_DOCS_URL,
      isDebug: false,
      models: getCachedDshModels(probe.probedBin),
    };

    const probeEnv = env ? { ...process.env, ...env } : process.env;
    const acpHelpTimeoutMs = 15_000;
    let acpHelpOutput: { stdout: string; stderr: string } | undefined;
    let acpHelpError: unknown;
    for (let attempt = 0; attempt <= 1; attempt++) {
      try {
        acpHelpOutput = await execCli(probe.probedBin, [...DSH_DEFAULT_ARGS, "--help"], {
          timeout: acpHelpTimeoutMs,
          maxBuffer: 1024 * 1024,
          env: probeEnv,
        });
        acpHelpError = undefined;
        break;
      } catch (error) {
        acpHelpError = error;
        if (attempt === 0 && isTransientProbeError(error)) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }
        break;
      }
    }
    if (acpHelpError !== undefined || !acpHelpOutput) {
      const detail = acpHelpError instanceof Error ? acpHelpError.message : String(acpHelpError);
      const isTimeout = isTransientProbeError(acpHelpError);
      console.warn(
        `[dsh] ACP help probe ${isTimeout ? "timed out" : "failed"} for ${probe.binaryPath}: ${detail}`
      );
      return {
        ...meta,
        available: false,
        version: probe.version,
        binaryPath: probe.binaryPath,
        hint: isTimeout
          ? `检测到 dsh (${probe.version})，但 ACP 服务探测超时，请稍后刷新重试`
          : `检测到 dsh (${probe.version})，但 ACP 服务不可用（${stripQuotes(probe.probedBin)} --profile acp --help 失败）：${detail}`,
        hintCode: isTimeout ? "runtime.hint.dshAcpTimeout" : "runtime.hint.dshAcpUnavailable",
        hintParams: { version: probe.version ?? "", bin: stripQuotes(probe.probedBin), detail },
      };
    }
    const helpText = `${acpHelpOutput.stdout ?? ""}\n${acpHelpOutput.stderr ?? ""}`;
    if (!/agent client protocol|profile acp/i.test(helpText)) {
      return {
        ...meta,
        available: false,
        version: probe.version,
        binaryPath: probe.binaryPath,
        hint: "检测到 dsh 命令，但 --profile acp 帮助信息与预期不符，请升级 DeepSeek Harness。",
        hintCode: "runtime.hint.dshAcpHelpMismatch",
      };
    }

    try {
      return await this.healthWithModels(
        { ...meta, available: true, version: probe.version, binaryPath: probe.binaryPath },
        probe.probedBin,
        env
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[dsh] model catalog probe failed for ${probe.binaryPath}: ${detail}`);
      return { ...meta, available: true, version: probe.version, binaryPath: probe.binaryPath };
    }
  }

  private async healthWithModels(
    base: RuntimeHealthInfo,
    bin: string,
    env?: Record<string, string>
  ): Promise<RuntimeHealthInfo> {
    const probe = await ensureDshModels(bin, env);
    const models = probe.models.length > 0 ? probe.models : getCachedDshModels(bin);
    const catalogUnavailable = probe.models.length === 0 && Boolean(probe.message);
    const hint = catalogUnavailable
      ? `DSH 在线，但模型目录不可用：${probe.message} 可在 DSH 官方桌面端完成登录后点击「重新探测」。`
      : base.hint;
    return {
      ...base,
      models,
      ...(hint ? { hint } : {}),
      ...(catalogUnavailable
        ? {
            hintCode: "runtime.hint.dshCatalogUnavailable",
            hintParams: { detail: probe.message ?? "" },
          }
        : {}),
    };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const explicit = options.runtimeConfig.binary?.trim();
    let bin = explicit || DSH_DEFAULT_BINARY;
    if (!explicit) {
      try {
        bin = (await resolveDshBinary(undefined, options.runtimeConfig.env)).probedBin;
      } catch {
        // Fall back to the bare command so the launch error still explains what is missing.
        bin = DSH_DEFAULT_BINARY;
      }
    } else {
      bin = executableToken(explicit);
    }
    const cwd = options.cwd || process.cwd();
    if (!fs.existsSync(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`DSH 工作目录不存在：${cwd}`);
    }

    // DSH requires absolute paths for stdio MCP commands; resolve bare names via PATH.
    const sessionOptions: StartSessionOptions = {
      ...options,
      mcpServers: await absolutizeMcpCommands(options.mcpServers, options.runtimeConfig.env),
      runtimeConfig: {
        ...options.runtimeConfig,
        binary: bin,
        env: {
          ...options.runtimeConfig.env,
          ...dshPermissionModeEnv(options.approvalPolicy),
        },
      },
    };
    const session = new AcpRuntimeSession(sessionOptions, {
      runtimeType: "dsh",
      usageSource: "dsh",
      defaultBinary: DSH_DEFAULT_BINARY,
      defaultArgs: DSH_DEFAULT_ARGS,
      // `session/new` cold-starts every mounted stdio MCP server (npx downloads can
      // easily exceed the 15s default), so give the handshake a wider window.
      initTimeoutMs: DSH_INIT_TIMEOUT_MS,
      applyRuntimeConfig: true,
      closeSessionOnClose: true,
      onConfigState: (state: AcpConfigState) => {
        cacheDshModels(bin, state.models);
      },
      onContextUsage: (sessionId, usage, modelId) => {
        const key = `${cwd}\0${sessionId}`;
        this.latestContextUsage.delete(key);
        this.latestContextUsage.set(key, usage);
        if (usage.window && usage.window > 0) {
          updateCachedDshModelContextWindow(bin, modelId, usage.window);
        }
        if (this.latestContextUsage.size > DSH_CONTEXT_CACHE_LIMIT) {
          const oldestKey = this.latestContextUsage.keys().next().value;
          if (oldestKey !== undefined) this.latestContextUsage.delete(oldestKey);
        }
      },
    });
    try {
      await session.init();
      return session;
    } catch (error) {
      await session.close();
      throw describeLaunchError(error, bin, cwd);
    }
  }
}
