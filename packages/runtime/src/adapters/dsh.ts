import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { probeCliBinary } from "../shared/process.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import {
  RUNTIME_METADATA,
  type ApprovalPolicy,
  type McpServerConfig,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
} from "@haoagent/shared";
import type {
  AgentRuntimeAdapter,
  RuntimeSession,
  StartSessionOptions,
} from "../interface.js";
import { AcpRuntimeSession, parseAcpConfigOptions, type AcpConfigState } from "./acp-client.js";

const execFileAsync = promisify(execFile);
const DSH_DEFAULT_BINARY = "dsh";
const DSH_DEFAULT_ARGS = ["--profile", "acp"];
const DSH_INIT_TIMEOUT_MS = 60_000;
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

export function cacheDshModels(bin: string | undefined, models: RuntimeModelOption[]): void {
  if (models.length === 0) return;
  dshModelsCache.set(cacheKey(bin), { models, probedAt: Date.now() });
  dshProbeFailures.delete(cacheKey(bin));
}

export function clearDshModelsCache(): void {
  dshModelsCache.clear();
  dshProbeFailures.clear();
  dshProbeInFlight.clear();
  commandPathCache.clear();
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
        dshModelsCache.set(key, { models: result.models, probedAt: Date.now() });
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

async function probeDshBinary(
  bin: string
): Promise<{ version: string; binaryPath: string; probedBin: string }> {
  try {
    return { ...(await probeCliBinary(bin)), probedBin: bin };
  } catch (error) {
    // Windows PATH may expose dsh.cmd even when the shell-less probe cannot resolve `dsh`.
    if (process.platform === "win32" && bin.toLowerCase() === DSH_DEFAULT_BINARY) {
      try {
        return { ...(await probeCliBinary("dsh.cmd")), probedBin: "dsh.cmd" };
      } catch {
        // fall through to the original error
      }
    }
    throw error;
  }
}

function describeLaunchError(error: unknown, bin: string, cwd: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (!fs.existsSync(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return new Error(`DSH 工作目录不存在：${cwd}`);
  }
  if (/ENOENT|not recognized as an internal or external command|spawn .{0,200}ENOENT/i.test(message)) {
    return new Error(
      `无法启动 DeepSeek Harness (${bin})：未找到命令或可执行路径无效。请在设置中填写 dsh.cmd 或完整的 dsh 路径。`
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
async function toAbsoluteMcpCommand(command: string): Promise<string> {
  const trimmed = command.trim();
  if (!trimmed) return command;
  if (path.isAbsolute(trimmed)) return trimmed;
  const cached = commandPathCache.get(trimmed);
  if (cached) return cached;
  try {
    const locateCmd = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(locateCmd, [trimmed], {
      shell: process.platform === "win32",
      timeout: 5000,
      windowsHide: true,
    });
    const candidates = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const winner =
      candidates.find((line) => /\.(exe|cmd|bat)$/i.test(line)) ?? candidates[0];
    if (winner && fs.existsSync(winner)) {
      commandPathCache.set(trimmed, winner);
      return winner;
    }
  } catch {
    // Fall through: keep the original command; DSH will surface its own validation error.
  }
  return command;
}

export async function absolutizeMcpCommands(servers: McpServerConfig[]): Promise<McpServerConfig[]> {
  return Promise.all(
    servers.map(async (server) => {
      if (server.transport !== "stdio" || !server.command) return server;
      const resolved = await toAbsoluteMcpCommand(server.command);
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

function deepSeekHarnessDesktopIn(dir: string): string | undefined {
  if (process.platform === "win32") {
    const exe = path.join(dir, "DeepSeek Harness.exe");
    if (fs.existsSync(exe) && fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) return exe;
  } else if (process.platform === "darwin") {
    const app = path.join(dir, "DeepSeek Harness.app");
    if (fs.existsSync(app)) return app;
  }
  return undefined;
}

function deriveDesktopFromDshPath(rawPath: string): string | undefined {
  const cleaned = rawPath.trim().replace(/^"|"$/g, "");
  if (!cleaned || cleaned.includes("%~dp0")) return undefined;
  if (/DeepSeek Harness\.exe$/i.test(cleaned) && fs.existsSync(cleaned)) return cleaned;
  if (process.platform === "darwin" && /DeepSeek Harness\.app$/i.test(cleaned) && fs.existsSync(cleaned)) {
    return cleaned;
  }
  let current = path.dirname(cleaned);
  // dsh.cmd lives under <install root>/resources/runtime/cli/bin.
  for (let i = 0; i < 6; i++) {
    const hit = deepSeekHarnessDesktopIn(current);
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

  for (const raw of inputs) {
    const cleaned = raw.replace(/^"|"$/g, "");
    if (!cleaned) continue;
    const direct = deriveDesktopFromDshPath(cleaned);
    if (direct) return direct;
    const variants = [cleaned];
    if (process.platform === "win32" && !/\.[a-z0-9]+$/i.test(cleaned)) {
      variants.push(`${cleaned}.cmd`);
    }
    for (const variant of variants) {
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
  }

  const roots = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs") : undefined,
    process.env.LOCALAPPDATA,
  ].filter((value): value is string => Boolean(value));
  for (const root of roots) {
    for (const name of ["DeepSeek Harness", "deepseek harness"]) {
      const hit = deepSeekHarnessDesktopIn(path.join(root, name));
      if (hit) return hit;
    }
  }
  if (process.platform === "darwin") {
    for (const dir of ["/Applications", path.join(process.env.HOME ?? "", "Applications")]) {
      const hit = deepSeekHarnessDesktopIn(dir);
      if (hit) return hit;
    }
  }
  return null;
}

export async function launchDshDesktopApp(options?: {
  binaryPath?: string;
  binaryOverride?: string;
}): Promise<DshDesktopLaunchResult> {
  const exe = findDshDesktopExecutable(options);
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

  async checkHealth(
    binaryOverride?: string,
    env?: Record<string, string>
  ): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || DSH_DEFAULT_BINARY;
    const meta = {
      type: "dsh" as const,
      displayName: "DeepSeek Harness",
      description:
        "DeepSeek Harness ACP 服务（dsh --profile acp）。凭据由 DSH 自行管理，仅支持一次性权限确认；自动安装与登录由 DSH 官方渠道负责。",
      docsUrl: DSH_DOCS_URL,
      isDebug: false,
      models: getCachedDshModels(bin),
    };

    let probe: { version: string; binaryPath: string; probedBin: string };
    try {
      probe = await probeDshBinary(bin);
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 DeepSeek Harness CLI (${bin})。请先安装 DeepSeek Harness 桌面端，或在设置中填写 dsh.cmd / 完整路径。`,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(probe.probedBin, [...DSH_DEFAULT_ARGS, "--help"], {
        shell: process.platform === "win32",
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        env: env ? { ...process.env, ...env } : process.env,
      });
      const helpText = `${stdout ?? ""}\n${stderr ?? ""}`;
      if (!/agent client protocol|profile acp/i.test(helpText)) {
        return {
          ...meta,
          available: false,
          version: probe.version,
          binaryPath: probe.binaryPath,
          hint: "检测到 dsh 命令，但 --profile acp 帮助信息与预期不符，请升级 DeepSeek Harness。",
        };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ...meta,
        available: false,
        version: probe.version,
        binaryPath: probe.binaryPath,
        hint: `检测到 dsh (${probe.version})，但 ACP 服务不可用（${probe.probedBin} --profile acp --help 失败）：${detail}`,
      };
    }

    return this.healthWithModels(
      { ...meta, available: true, version: probe.version, binaryPath: probe.binaryPath },
      probe.probedBin,
      env
    );
  }

  private async healthWithModels(
    base: RuntimeHealthInfo,
    bin: string,
    env?: Record<string, string>
  ): Promise<RuntimeHealthInfo> {
    const probe = await ensureDshModels(bin, env);
    const models = probe.models.length > 0 ? probe.models : getCachedDshModels(bin);
    const hint =
      probe.models.length === 0 && probe.message
        ? `DSH 在线，但模型目录不可用：${probe.message} 可在 DSH 官方桌面端完成登录后点击「重新探测」。`
        : base.hint;
    return { ...base, models, ...(hint ? { hint } : {}) };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const bin = options.runtimeConfig.binary?.trim() || DSH_DEFAULT_BINARY;
    const cwd = options.cwd || process.cwd();
    if (!fs.existsSync(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`DSH 工作目录不存在：${cwd}`);
    }

    // DSH requires absolute paths for stdio MCP commands; resolve bare names via PATH.
    const sessionOptions: StartSessionOptions = {
      ...options,
      mcpServers: await absolutizeMcpCommands(options.mcpServers),
      runtimeConfig: {
        ...options.runtimeConfig,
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
