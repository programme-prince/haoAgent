import { execFile, spawn, type ChildProcess } from "node:child_process";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { isCodexStoreManagedPath, resetCodexInstallCache } from "@haoagent/shared/codex-store";
import { killProcessTree, spawnCli, withoutElectronRunAsNode } from "./shared/process.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { formatMessage, getDataDir } from "@haoagent/shared";
import type { RuntimeCapabilities, RuntimeContextUsage, RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { AntigravityAdapter, clearAntigravityModelsCache } from "./adapters/antigravity.js";
import { ClaudeSdkAdapter } from "./adapters/claude-sdk.js";
import { CodexAppServerAdapter, resolveCodexBinary } from "./adapters/codex-app.js";
import { DshAdapter, clearDshModelsCache } from "./adapters/dsh.js";
import { MockRuntimeAdapter } from "./adapters/mock.js";
import { OpenCodeAdapter } from "./adapters/opencode.js";
import { PiAdapter } from "./adapters/pi.js";
import { PtyFallbackAdapter } from "./adapters/pty.js";
import type {
  AgentRuntimeAdapter,
  ReadContextUsageOptions,
  RuntimeSession,
  StartSessionOptions,
} from "./interface.js";
import { execNpm, resolveNpmCommand, withBundledNodeFallbackPath, withNpmAgentPath, type NpmCommand } from "./npm-runtime.js";
import {
  findInstalledBinary,
  findNpmPrefix,
  isUpdateAlreadyInProgressOutput,
  npmInstallCommand,
  runInstallCommand,
  type InstallCommand,
} from "./installer.js";

const NPM_INSTALLERS: Partial<Record<RuntimeType, { packageName: string; bin: string }>> = {
  "claude-sdk": { packageName: "@anthropic-ai/claude-code", bin: "claude" },
  "codex-app": { packageName: "@openai/codex", bin: "codex" },
  opencode: { packageName: "@opencode/cli", bin: "opencode" },
  pi: { packageName: "@earendil-works/pi-coding-agent", bin: "pi" },
  acp: { packageName: "@agentclientprotocol/claude-agent-acp", bin: "claude-agent-acp" },
};

/**
 * Runtimes whose latest version is tracked from npm for update notices even though
 * haoAgent must not install/update them itself (e.g. DSH is bundled with its desktop app
 * and needs its own Node runtime).
 */
const VERSION_PROBE_PACKAGES: Partial<Record<RuntimeType, string>> = {
  dsh: "@deepseek-ai/dsh",
};

function versionPackageName(type: RuntimeType): string | undefined {
  return NPM_INSTALLERS[type]?.packageName ?? VERSION_PROBE_PACKAGES[type];
}

const SCRIPT_INSTALLERS: Partial<
  Record<
    RuntimeType,
    {
      win32: string;
      unix: string;
      packageLabel: string;
      manifestBaseUrl?: string;
      updateArgs?: string[];
      requiresProxyHint?: string;
    }
  >
> = {
  antigravity: {
    win32: "irm https://antigravity.google/cli/install.ps1 | iex",
    unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    packageLabel: "antigravity-cli",
    manifestBaseUrl: "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app",
    updateArgs: ["update"],
    requiresProxyHint: "请确认当前网络/代理（VPN）可正常访问 Google 服务后重试。",
  },
};

export function selectInstallFailureHint(params: {
  ok: boolean;
  output: string;
  versionStillBehind: boolean;
  requiresProxyHint?: string;
}): { code: string; hint: string } | undefined {
  if (!params.ok && isUpdateAlreadyInProgressOutput(params.output)) {
    return {
      code: "runtime.install.lockBusy",
      hint: "检测到 CLI 自身已有更新任务正在进行（或上次更新异常中断留下了锁）。请稍候片刻重试，或在任务管理器中确认没有残留的更新进程。",
    };
  }
  if ((!params.ok || params.versionStillBehind) && params.requiresProxyHint) {
    return {
      code: "runtime.install.requiresProxy",
      hint: params.requiresProxyHint,
    };
  }
  return undefined;
}

export function resolveManifestPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const mappedArch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!mappedArch) return null;
  if (platform === "win32") return `windows_${mappedArch}`;
  if (platform === "darwin") return `darwin_${mappedArch}`;
  if (platform === "linux") {
    const muslLoader = `/lib/libc.musl-${mappedArch === "amd64" ? "x86_64" : "aarch64"}.so.1`;
    return fs.existsSync(muslLoader) ? `linux_${mappedArch}_musl` : `linux_${mappedArch}`;
  }
  return null;
}

const LOGIN_SPECS: Partial<
  Record<RuntimeType, { defaultBin: string; args: string[]; title: string; titleCode: string; preferTerminal?: boolean }>
> = {
  "claude-sdk": {
    defaultBin: "claude", args: ["auth", "login"], title: "Claude Code 登录",
    titleCode: "runtime.login.titleClaude",
  },
  "codex-app": {
    defaultBin: "codex", args: ["login"], title: "OpenAI Codex 登录",
    titleCode: "runtime.login.titleCodex",
  },
  antigravity: {
    defaultBin: "agy", args: ["login"], title: "Antigravity CLI 登录",
    titleCode: "runtime.login.titleAntigravity",
  },
  opencode: {
    defaultBin: "opencode",
    args: ["auth", "login"],
    title: "OpenCode 凭证配置",
    titleCode: "runtime.login.titleOpenCode",
    preferTerminal: true,
  },
  pi: {
    defaultBin: "pi", args: [], title: "Pi CLI 凭证配置",
    titleCode: "runtime.login.titlePi", preferTerminal: true,
  },
};

const HEALTH_CACHE_TTL_MS = 5 * 60 * 1000;
const HEALTH_NEGATIVE_CACHE_TTL_MS = 15_000;
const HEALTH_TRANSIENT_FAILURE_TTL_MS = 5_000;
const HEALTH_CHECK_CONCURRENCY = 2;
const LATEST_VERSION_TTL_MS = 5 * 60 * 1000;
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const execFileAsync = promisify(execFile);

function isTransientUnavailableHealth(info: RuntimeHealthInfo): boolean {
  if (info.available) return false;
  if (info.hintCode && /(?:ProbeTimeout|AcpTimeout|AcpUnavailable)$/.test(info.hintCode)) {
    return true;
  }
  if (info.hint && /timeout|timed\s*out|超时|ETIMEDOUT|暂时无响应/i.test(info.hint)) {
    return true;
  }
  return Boolean(info.binaryPath && fs.existsSync(info.binaryPath));
}

function cacheTtlForHealth(info: RuntimeHealthInfo): number {
  if (info.available) return HEALTH_CACHE_TTL_MS;
  return isTransientUnavailableHealth(info)
    ? HEALTH_TRANSIENT_FAILURE_TTL_MS
    : HEALTH_NEGATIVE_CACHE_TTL_MS;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

function healthCacheKey(
  binaryOverride: string | undefined,
  env: Record<string, string> | undefined
): string {
  const sortedEnv = env
    ? Object.keys(env)
        .sort()
        .map((k) => [k, env[k]])
    : null;
  return JSON.stringify([binaryOverride?.trim() || "", sortedEnv]);
}

function normalizeNpmRegistry(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed.replace(/\/+$/, "") : undefined;
}

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  /** Structured locale key for the actionable failure hint appended to `output`. */
  failureHintCode?: string;
  failureHintParams?: Record<string, string | number>;
  runtime: RuntimeHealthInfo;
}

interface NpmLatestInfo {
  version: string | null;
  /** Registry that reported the selected version. */
  registry: string;
  /** Registry npm uses by default for this package. */
  configuredRegistry: string;
}

export type RuntimeLoginMode = "link" | "device" | "terminal";
export type RuntimeLoginStatus = "waiting" | "success" | "failed" | "cancelled";

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
  messageCode?: string;
  messageParams?: Record<string, string | number>;
  /** Structured locale key for the runtime's login title (e.g. `runtime.login.titleClaude`). */
  titleCode?: string;
  mode?: RuntimeLoginMode;
  accountId?: string;
  sessionId?: string;
  status?: RuntimeLoginStatus;
  loginUrl?: string;
  userCode?: string;
  output?: string;
}

interface ActiveLoginSession {
  id: string;
  type: RuntimeType;
  accountId?: string;
  mode: RuntimeLoginMode;
  title: string;
  /** Structured locale key for `title` (e.g. `runtime.login.titleClaude`). */
  titleCode?: string;
  command: string;
  child: ChildProcess;
  status: RuntimeLoginStatus;
  loginUrl?: string;
  userCode?: string;
  output: string;
  startedAt: number;
  finishedAt?: number;
  timeoutTimer: NodeJS.Timeout;
}

const LOGIN_URL_WAIT_MS = 5500;
const LOGIN_DEVICE_CODE_GRACE_MS = 500;
const LOGIN_SESSION_TTL_MS = 5 * 60 * 1000;

export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function extractLoginUrl(raw: string): string | undefined {
  const clean = stripAnsi(raw);
  const matches = clean.match(/https?:\/\/[^\s<>"'`]+/g);
  if (!matches) return undefined;

  const cleanedUrls = matches
    .map((u) => u.replace(/[.,;:!?)\]}'"]+$/, ""))
    .filter((u) => {
      if (!/^https?:\/\//i.test(u)) return false;
      if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(u)) {
        return false;
      }
      return true;
    });

  if (cleanedUrls.length === 0) return undefined;

  const preferred = cleanedUrls.find((u) =>
    /(?:oauth|authorize|login|auth|device|signin|sso|claude\.ai|anthropic\.com|openai\.com)/i.test(u)
  );
  return preferred ?? cleanedUrls[0];
}

export function extractDeviceCode(raw: string): string | undefined {
  const clean = stripAnsi(raw);
  // Pattern 1: explicit prompt near "code" / "验证码" / "一次性"
  const labeled = clean.match(
    /(?:one-time\s+code|user\s+code|device\s+code|enter\s+(?:the\s+)?code|验证码)[^\r\nA-Z0-9]{0,24}([A-Z0-9]{3,5}-[A-Z0-9]{4,5})\b/i
  );
  if (labeled?.[1]) return labeled[1].toUpperCase();

  // Pattern 2: standalone uppercase code line like "ABCD-1234" or "ABCD-12345"
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

export function extractSemver(raw?: string): string | null {
  if (!raw) return null;
  // Tolerate prefixed versions like "opencode v2.6.6": `\b` alone fails before "v2"
  // because v→2 is word-char→word-char, so allow an optional "v" with a non-word
  // separator (or string start) before it.
  const match = raw.match(/(?:^|[^0-9A-Za-z_.])v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
  if (!match) return null;
  return match[0].replace(/^[^0-9]+/, "");
}

/** Compare two semver strings (prerelease-aware, per semver 2.0 precedence). */
function compareSemver(aRaw?: string, bRaw?: string): number {
  const a = extractSemver(aRaw);
  const b = extractSemver(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 0;
  const split = (v: string) => {
    const dash = v.indexOf("-");
    return {
      main: (dash >= 0 ? v.slice(0, dash) : v).split(".").map((n) => Number(n) || 0),
      pre: dash >= 0 ? v.slice(dash + 1) : undefined,
    };
  };
  const left = split(a);
  const right = split(b);
  const len = Math.max(left.main.length, right.main.length);
  for (let i = 0; i < len; i++) {
    const diff = (left.main[i] ?? 0) - (right.main[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  // Stable > prerelease
  if (left.pre === undefined) return 1;
  if (right.pre === undefined) return -1;
  const aIds = left.pre.split(".");
  const bIds = right.pre.split(".");
  const idLen = Math.max(aIds.length, bIds.length);
  for (let i = 0; i < idLen; i++) {
    const x = aIds[i];
    const y = bIds[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1;
    } else if (x !== y) {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

function isNewerSemver(currentRaw?: string, latestRaw?: string): boolean {
  return compareSemver(latestRaw, currentRaw) > 0;
}

function quoteForShell(token: string): string {
  if (process.platform === "win32") {
    if (!/[\s"&|<>^()%]/.test(token)) return token;
    const safe = token.replace(/"/g, '""');
    return `"${safe.endsWith("\\") ? `${safe}\\` : safe}"`;
  }
  if (!/[\s"'\\$&|<>^()`]/.test(token)) return token;
  return `"${token.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")}"`;
}

function psSingleQuote(str: string): string {
  return `'${str.replace(/'/g, "''")}'`;
}

const LOGIN_SCRIPT_PREFIX = "haoagent-login-";
const LOGIN_SCRIPT_TTL_MS = 60 * 60 * 1000;

function cleanupStaleLoginScripts(): void {
  try {
    const tmpDir = os.tmpdir();
    const cutoff = Date.now() - LOGIN_SCRIPT_TTL_MS;
    for (const name of fs.readdirSync(tmpDir)) {
      if (!name.startsWith(LOGIN_SCRIPT_PREFIX) || !name.endsWith(".cmd")) continue;
      const fullPath = path.join(tmpDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoff) fs.unlinkSync(fullPath);
      } catch {
        // ignore individual file errors
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

export function formatCopyableLoginCommand(
  fullCmd: string,
  envEntries: Array<[string, string]>
): string {
  const displayEntries = envEntries.filter(([k]) => k.toUpperCase() !== "PATH");
  if (displayEntries.length === 0) return fullCmd;
  if (process.platform === "win32") {
    const psPrefix = displayEntries
      .map(([k, v]) => `$env:${k}=${psSingleQuote(v)}`)
      .join("; ");
    return `${psPrefix}; ${fullCmd}`;
  }
  const shPrefix = displayEntries.map(([k, v]) => `${k}=${quoteForShell(v)}`).join(" ");
  return `${shPrefix} ${fullCmd}`;
}

export function buildWindowsLoginScript(title: string, fullCmd: string): string {
  const safeTitle = title.replace(/[&|<>^%"]/g, " ");
  return [
    "@echo off",
    "chcp 65001 >nul",
    "setlocal",
    `title haoAgent - ${safeTitle}`,
    "echo ============================================================",
    `echo   haoAgent: ${safeTitle}`,
    "echo ============================================================",
    "echo.",
    `call ${fullCmd}`,
    'set "HAOAGENT_LOGIN_EXIT=%ERRORLEVEL%"',
    "echo.",
    "echo ------------------------------------------------------------",
    'if not "%HAOAGENT_LOGIN_EXIT%"=="0" goto :login_failed',
    "echo 授权已完成，可关闭此窗口，并在 haoAgent「AI 账户」中点击保存或刷新状态。",
    "goto :login_done",
    ":login_failed",
    "echo 登录失败（退出码：%HAOAGENT_LOGIN_EXIT%），请查看上方错误信息并处理后重试。",
    ":login_done",
    "echo ------------------------------------------------------------",
    "endlocal",
    "",
  ].join("\r\n");
}

const LINUX_TERMINALS: Array<{ bin: string; buildArgs: (title: string, command: string, args: string[]) => string[] }> = [
  { bin: "xdg-terminal-exec", buildArgs: (_title, command, args) => [command, ...args] },
  { bin: "gnome-terminal", buildArgs: (title, command, args) => [`--title=${title}`, "--", command, ...args] },
  { bin: "konsole", buildArgs: (title, command, args) => ["-p", `tabtitle=${title}`, "-e", command, ...args] },
  { bin: "xfce4-terminal", buildArgs: (title, command, args) => [`--title=${title}`, "-x", command, ...args] },
  { bin: "kitty", buildArgs: (title, command, args) => ["--title", title, command, ...args] },
  { bin: "alacritty", buildArgs: (title, command, args) => ["--title", title, "-e", command, ...args] },
  { bin: "wezterm", buildArgs: (_title, command, args) => ["start", "--", command, ...args] },
  { bin: "x-terminal-emulator", buildArgs: (_title, command, args) => ["-e", command, ...args] },
];

export async function launchLinuxVisibleTerminal(
  title: string,
  command: string,
  args: string[],
  extraEnv?: Record<string, string>,
  locator: (bin: string) => string | undefined = (bin) => locateLocalExecutables(bin)[0],
): Promise<boolean> {
  for (const candidate of LINUX_TERMINALS) {
    const resolved = locator(candidate.bin);
    if (!resolved) continue;
    try {
      const child = spawn(resolved, candidate.buildArgs(title, command, args), {
        detached: true,
        stdio: "ignore",
        env: withoutElectronRunAsNode({ ...process.env, ...extraEnv }),
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
      return true;
    } catch {
      // Try next terminal emulator candidate.
    }
  }
  return false;
}

function launchWindowsVisibleTerminal(
  title: string,
  fullCmd: string,
  extraEnv?: Record<string, string>
): Promise<void> {
  cleanupStaleLoginScripts();
  const batPath = path.join(
    os.tmpdir(),
    `${LOGIN_SCRIPT_PREFIX}${crypto.randomBytes(6).toString("hex")}.cmd`
  );
  const scriptContent = buildWindowsLoginScript(title, fullCmd);
  fs.writeFileSync(batPath, scriptContent, { encoding: "utf8" });

  return new Promise<void>((resolve, reject) => {
    const psCmd = `Start-Process -FilePath "cmd.exe" -ArgumentList @('/k', ${psSingleQuote(`"${batPath}"`)}) -WindowStyle Normal`;
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psCmd],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: withoutElectronRunAsNode({ ...process.env, ...extraEnv }),
      }
    );
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve();
      }
    }, 6000);
    timer.unref?.();
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `启动终端窗口失败 (exit=${code ?? "unknown"})`));
    });
  });
}

export class RuntimeManager {
  private readonly adapters = new Map<RuntimeType, AgentRuntimeAdapter>();
  private readonly latestVersionCache = new Map<string, NpmLatestInfo & { checkedAt: number }>();
  private npmRegistryCache: {
    registry: string;
    scoped: Record<string, string>;
    checkedAt: number;
  } | null = null;
  private readonly lastHealthCache = new Map<RuntimeType, RuntimeHealthInfo>();
  private readonly healthCacheMeta = new Map<RuntimeType, { checkedAt: number; key: string; ttlMs: number }>();
  private readonly inFlightHealthProbes = new Map<
    RuntimeType,
    { key: string; promise: Promise<RuntimeHealthInfo> }
  >();
  private readonly inFlightTargetedRefreshes = new Map<
    RuntimeType,
    { epoch: number; key: string; promise: Promise<{ info: RuntimeHealthInfo; stale: boolean }> }
  >();
  private readonly runtimeEpochs = new Map<RuntimeType, number>();
  private inFlightVersionRefresh: Promise<boolean> | null = null;
  private activeHealthProbeCount = 0;
  private readonly healthProbeQueue: Array<() => void> = [];

  private async runWithHealthProbeLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeHealthProbeCount >= HEALTH_CHECK_CONCURRENCY) {
      await new Promise<void>((resolve) => {
        this.healthProbeQueue.push(resolve);
      });
    }
    this.activeHealthProbeCount += 1;
    try {
      return await fn();
    } finally {
      this.activeHealthProbeCount -= 1;
      const next = this.healthProbeQueue.shift();
      if (next) next();
    }
  }
  private healthCacheEpoch = 0;
  private readonly activeInstalls = new Map<RuntimeType, Promise<RuntimeInstallResult>>();
  private readonly activeLogins = new Map<RuntimeType, ActiveLoginSession>();
  private runtimeEnvResolver?: (type: RuntimeType) => Record<string, string> | undefined;
  private beforeCreateSessionHook?: (type: RuntimeType) => Promise<void>;
  private readonly npmPrefix: string;

  private bumpRuntimeEpoch(type?: RuntimeType): void {
    this.healthCacheEpoch += 1;
    if (type) {
      this.runtimeEpochs.set(type, (this.runtimeEpochs.get(type) ?? 0) + 1);
    } else {
      const allTypes = new Set<RuntimeType>([
        ...this.adapters.keys(),
        ...this.runtimeEpochs.keys(),
      ]);
      for (const rt of allTypes) {
        this.runtimeEpochs.set(rt, (this.runtimeEpochs.get(rt) ?? 0) + 1);
      }
    }
  }

  getRuntimeEpoch(type: RuntimeType): number {
    return this.runtimeEpochs.get(type) ?? 0;
  }

  private clearAdapterModelCaches(type?: RuntimeType): void {
    if (!type || type === "antigravity") {
      clearAntigravityModelsCache();
    }
    if (!type || type === "dsh") {
      clearDshModelsCache();
    }
    if (!type || type === "codex-app") {
      resetCodexInstallCache();
    }
  }

  setRuntimeEnvResolver(resolver?: (type: RuntimeType) => Record<string, string> | undefined): void {
    this.runtimeEnvResolver = resolver;
    this.bumpRuntimeEpoch();
    this.lastHealthCache.clear();
    this.healthCacheMeta.clear();
    this.inFlightHealthProbes.clear();
    this.inFlightTargetedRefreshes.clear();
  }

  setBeforeCreateSession(hook?: (type: RuntimeType) => Promise<void>): void {
    this.beforeCreateSessionHook = hook;
  }

  invalidateHealthCache(type?: RuntimeType): void {
    this.bumpRuntimeEpoch(type);
    if (type) {
      this.lastHealthCache.delete(type);
      this.healthCacheMeta.delete(type);
      this.inFlightHealthProbes.delete(type);
      this.inFlightTargetedRefreshes.delete(type);
    } else {
      this.lastHealthCache.clear();
      this.healthCacheMeta.clear();
      this.inFlightHealthProbes.clear();
      this.inFlightTargetedRefreshes.clear();
    }
    this.clearAdapterModelCaches(type);
  }

  /**
   * Transitions a single runtime's cached health state on account switch:
   * - Bumps the runtime epoch so stale in-flight probes from the outgoing account cannot overwrite cache.
   * - Clears TTL metadata so the next probe refreshes from the new account.
   * - Replaces cached models immediately with quickModels (never retaining outgoing account models)
   *   and clears outgoing auth labels when requested, while preserving binary/availability metadata.
   */
  prepareForAccountSwitch(
    type: RuntimeType,
    options?: {
      quickModels?: RuntimeHealthInfo["models"];
      clearAuth?: boolean;
      authStatus?: RuntimeHealthInfo["authStatus"];
    }
  ): void {
    this.bumpRuntimeEpoch(type);
    this.healthCacheMeta.delete(type);
    this.inFlightHealthProbes.delete(type);
    this.inFlightTargetedRefreshes.delete(type);
    this.clearAdapterModelCaches(type);

    const existing = this.lastHealthCache.get(type);
    if (!existing) return;
    const clearAuth = options?.clearAuth !== false;
    const {
      authLabel: _authLabel,
      authLabelCode: _authLabelCode,
      authLabelParams: _authLabelParams,
      authDetail: _authDetail,
      authDetailCode: _authDetailCode,
      authDetailParams: _authDetailParams,
      authDetailSuffixCode: _authDetailSuffixCode,
      ...withoutAuth
    } = existing;
    const base = clearAuth ? withoutAuth : existing;
    this.lastHealthCache.set(type, {
      ...base,
      ...(clearAuth ? { authStatus: options?.authStatus ?? "unknown" } : {}),
      models: options?.quickModels ? [...options.quickModels] : [],
    });
  }

  /**
   * Probes a single runtime with per-(type, epoch, key) single-flight and no remote update checks.
   * Returns `stale: true` if an account switch or cache invalidation occurred while probing.
   */
  async refreshRuntimeHealth(
    type: RuntimeType,
    binaryOverride?: string,
    options?: {
      forceRefresh?: boolean;
      checkUpdates?: boolean;
      allowPendingQuickCache?: boolean;
    }
  ): Promise<{ info: RuntimeHealthInfo; stale: boolean }> {
    const forceRefresh = options?.forceRefresh === true;
    const checkUpdates = options?.checkUpdates === true;
    const allowPendingQuickCache = options?.allowPendingQuickCache === true;
    const resolvedEnv = this.resolveRuntimeEnv(type);
    const cacheKey = healthCacheKey(binaryOverride, resolvedEnv);
    const startEpoch = this.getRuntimeEpoch(type);
    const adapter = this.getAdapter(type);

    if (!forceRefresh) {
      const meta = this.healthCacheMeta.get(type);
      const cached = this.lastHealthCache.get(type);
      if (meta && cached && meta.key === cacheKey && Date.now() - meta.checkedAt < meta.ttlMs) {
        return { info: cached, stale: false };
      }
      // After prepareForAccountSwitch clears healthCacheMeta and seeds quickModels,
      // allow non-forced callers to return the prepared snapshot immediately while
      // the targeted background probe finishes and emits runtimes.updated.
      if (allowPendingQuickCache && cached) {
        const pending = this.inFlightTargetedRefreshes.get(type);
        if (pending && pending.epoch === startEpoch && pending.key === cacheKey) {
          return { info: cached, stale: false };
        }
      }
    }

    const inFlight = this.inFlightTargetedRefreshes.get(type);
    if (inFlight && inFlight.epoch === startEpoch && inFlight.key === cacheKey) {
      return inFlight.promise;
    }

    const promise = (async (): Promise<{ info: RuntimeHealthInfo; stale: boolean }> => {
      const info = await this.checkHealthWithUpdates(type, binaryOverride, {
        checkUpdates,
        forceRefresh,
        allowStale: false,
      });
      const stale =
        this.adapters.get(type) !== adapter || this.getRuntimeEpoch(type) !== startEpoch;
      return { info, stale };
    })().finally(() => {
      if (this.inFlightTargetedRefreshes.get(type)?.promise === promise) {
        this.inFlightTargetedRefreshes.delete(type);
      }
    });

    this.inFlightTargetedRefreshes.set(type, {
      epoch: startEpoch,
      key: cacheKey,
      promise,
    });
    return promise;
  }

  private resolveRuntimeEnv(type: RuntimeType, explicitEnv?: Record<string, string>): Record<string, string> | undefined {
    const resolved = this.runtimeEnvResolver?.(type);
    const env = resolved || explicitEnv ? { ...resolved, ...explicitEnv } : undefined;
    return NPM_INSTALLERS[type]
      ? withNpmAgentPath(env, this.npmPrefix)
      : withBundledNodeFallbackPath(env);
  }

  constructor(options?: { npmPrefix?: string }) {
    this.npmPrefix = options?.npmPrefix ?? path.resolve(getDataDir(), "runtime", "npm");
    this.register(new ClaudeSdkAdapter());
    this.register(new CodexAppServerAdapter());
    this.register(new AntigravityAdapter());
    this.register(new OpenCodeAdapter());
    this.register(new PiAdapter());
    this.register(new DshAdapter());
    this.register(new AcpAdapter());
    this.register(new PtyFallbackAdapter());
    this.register(new MockRuntimeAdapter());
  }

  register(adapter: AgentRuntimeAdapter): void {
    this.adapters.set(adapter.type, adapter);
    this.bumpRuntimeEpoch(adapter.type);
    this.lastHealthCache.delete(adapter.type);
    this.healthCacheMeta.delete(adapter.type);
    this.inFlightHealthProbes.delete(adapter.type);
    this.inFlightTargetedRefreshes.delete(adapter.type);
  }

  private cacheHealth(adapter: AgentRuntimeAdapter, info: RuntimeHealthInfo): RuntimeHealthInfo {
    const result = { ...info, capabilities: adapter.capabilities };
    // A slow probe may finish after register() has replaced its adapter.
    if (this.adapters.get(adapter.type) === adapter) this.lastHealthCache.set(adapter.type, result);
    return result;
  }

  async checkHealth(type: RuntimeType, binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const adapter = this.getAdapter(type);
    const info = await adapter.checkHealth(binaryOverride, this.resolveRuntimeEnv(type, env));
    this.healthCacheMeta.delete(type);
    return this.cacheHealth(adapter, info);
  }

  getCapabilities(type: RuntimeType): RuntimeCapabilities {
    return this.getAdapter(type).capabilities;
  }

  async readContextUsage(
    type: RuntimeType,
    options: ReadContextUsageOptions
  ): Promise<RuntimeContextUsage | null> {
    const adapter = this.adapters.get(type);
    if (!adapter?.readContextUsage) return null;
    const mergedEnv = this.resolveRuntimeEnv(type, options.env);
    return adapter.readContextUsage(mergedEnv ? { ...options, env: mergedEnv } : options);
  }

  getCachedHealth(types?: readonly RuntimeType[]): RuntimeHealthInfo[] {
    if (!types) return Array.from(this.lastHealthCache.values());
    const result: RuntimeHealthInfo[] = [];
    for (const type of types) {
      const cached = this.lastHealthCache.get(type);
      if (cached) result.push(cached);
    }
    return result;
  }

  getRegisteredTypes(): RuntimeType[] {
    return Array.from(this.adapters.keys());
  }

  getAdapter(type: RuntimeType): AgentRuntimeAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new Error(`Unsupported runtime adapter: ${type}`);
    }
    return adapter;
  }

  /**
   * Resolve the registry npm will actually use for installs. Probing registry.npmjs.org
   * while `npm install` follows the user's configured mirror (e.g. npmmirror) makes the
   * app advertise versions the mirror does not serve yet, so every update appears to fail.
   */
  private async getNpmRegistryConfig(selectedNpm?: NpmCommand): Promise<{ registry: string; scoped: Record<string, string> }> {
    if (!selectedNpm && this.npmRegistryCache && Date.now() - this.npmRegistryCache.checkedAt < LATEST_VERSION_TTL_MS) {
      return this.npmRegistryCache;
    }
    const result = { registry: DEFAULT_NPM_REGISTRY, scoped: {} as Record<string, string> };
    try {
      const npm = selectedNpm ?? await resolveNpmCommand();
      if (npm) {
        const { stdout } = await execNpm(npm, ["config", "list", "--json"]);
        const parsed = JSON.parse(stdout) as Record<string, unknown>;
        const registry = normalizeNpmRegistry(parsed.registry);
        if (registry) result.registry = registry;
        for (const [key, value] of Object.entries(parsed)) {
          if (!key.startsWith("@") || !key.endsWith(":registry")) continue;
          const scoped = normalizeNpmRegistry(value);
          if (scoped) result.scoped[key.slice(0, -":registry".length)] = scoped;
        }
      }
    } catch {
      // Fall back to the public registry when npm config is unavailable.
    }
    this.npmRegistryCache = { ...result, checkedAt: Date.now() };
    return result;
  }

  private async fetchLatestNpmVersionFromRegistry(
    registry: string,
    pkgName: string,
    tag = "latest"
  ): Promise<string | null> {
    try {
      const res = await fetch(`${registry}/${encodeURIComponent(pkgName)}/${tag}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { version?: string };
      return typeof data.version === "string" ? data.version.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * Public mirrors (e.g. npmmirror) lag behind registry.npmjs.org. Probe the registry
   * npm will use first, and only consult the official registry as a fallback source so
   * the app neither advertises versions the mirror cannot serve nor hides releases the
   * mirror has not synced yet.
   */
  private async getLatestNpmInfo(
    pkgName: string,
    forceRefresh = false,
    tags: readonly string[] = ["latest"],
    npm?: NpmCommand,
  ): Promise<NpmLatestInfo> {
    const cached = this.latestVersionCache.get(pkgName);
    if (!forceRefresh && cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS) {
      return cached;
    }
    const registryConfig = await this.getNpmRegistryConfig(npm);
    const scope = pkgName.startsWith("@") ? pkgName.slice(0, pkgName.indexOf("/")) : "";
    const configuredRegistry = (scope && registryConfig.scoped[scope]) || registryConfig.registry;
    const registries = configuredRegistry.toLowerCase() === DEFAULT_NPM_REGISTRY
      ? [configuredRegistry]
      : [configuredRegistry, DEFAULT_NPM_REGISTRY];
    const candidates = await Promise.all(
      registries.flatMap((registry) =>
        tags.map(async (tag) => ({
          registry,
          version: await this.fetchLatestNpmVersionFromRegistry(registry, pkgName, tag),
        }))
      )
    );
    let chosen = candidates[0]!;
    for (const candidate of candidates.slice(1)) {
      if (candidate.version && (!chosen.version || isNewerSemver(chosen.version, candidate.version))) {
        chosen = candidate;
      }
    }
    const info: NpmLatestInfo = {
      version: chosen.version,
      registry: chosen.version ? chosen.registry : configuredRegistry,
      configuredRegistry,
    };
    this.latestVersionCache.set(pkgName, { ...info, checkedAt: Date.now() });
    return info;
  }

  private async getLatestManifestVersion(
    manifestBaseUrl: string,
    cacheKey: string,
    forceRefresh = false
  ): Promise<string | null> {
    const key = `manifest:${cacheKey}`;
    const cached = this.latestVersionCache.get(key);
    if (!forceRefresh && cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS) {
      return cached.version;
    }
    const platform = resolveManifestPlatform();
    if (!platform) return null;
    let version: string | null = null;
    try {
      const base = manifestBaseUrl.replace(/\/+$/, "");
      const res = await fetch(`${base}/manifests/${platform}.json`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = (await res.json()) as { version?: unknown };
        version = typeof data.version === "string" && data.version.trim() ? data.version.trim() : null;
      }
    } catch {
      version = null;
    }
    this.latestVersionCache.set(key, {
      version,
      registry: manifestBaseUrl,
      configuredRegistry: manifestBaseUrl,
      checkedAt: Date.now(),
    });
    return version;
  }

  private peekCachedLatestVersion(type: RuntimeType): string | undefined {
    const pkgName = versionPackageName(type);
    if (pkgName) {
      return this.latestVersionCache.get(pkgName)?.version ?? undefined;
    }
    const scriptSpec = SCRIPT_INSTALLERS[type];
    if (scriptSpec?.manifestBaseUrl) {
      return this.latestVersionCache.get(`manifest:${type}`)?.version ?? undefined;
    }
    return undefined;
  }

  private hasFreshLatestVersionCache(type: RuntimeType): boolean {
    const pkgName = versionPackageName(type);
    const key = pkgName || (SCRIPT_INSTALLERS[type]?.manifestBaseUrl ? `manifest:${type}` : null);
    if (!key) return true;
    const cached = this.latestVersionCache.get(key);
    return Boolean(cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS);
  }

  private async resolveLatestVersionForType(
    type: RuntimeType,
    forceRefresh = false
  ): Promise<string | undefined> {
    const pkgName = versionPackageName(type);
    if (pkgName) {
      // DSH's `latest` is itself an rc; include `next` so prerelease RC updates are visible.
      const tags = type === "dsh" ? ["latest", "next"] : ["latest"];
      return (await this.getLatestNpmInfo(pkgName, forceRefresh, tags)).version ?? undefined;
    }
    const scriptSpec = SCRIPT_INSTALLERS[type];
    if (scriptSpec?.manifestBaseUrl) {
      return (
        (await this.getLatestManifestVersion(scriptSpec.manifestBaseUrl, type, forceRefresh)) ??
        undefined
      );
    }
    return undefined;
  }

  private enrichHealthMetadata(
    adapter: AgentRuntimeAdapter,
    info: RuntimeHealthInfo,
    latestVersion?: string
  ): RuntimeHealthInfo {
    const type = adapter.type;
    const canInstall = Boolean(NPM_INSTALLERS[type]?.packageName || SCRIPT_INSTALLERS[type]);
    const effectiveLatest = latestVersion ?? info.latestVersion;
    return {
      ...info,
      latestVersion: effectiveLatest,
      hasUpdate: isNewerSemver(info.version, effectiveLatest),
      canInstall,
      canUpdate: canInstall,
      canLogin: Boolean(LOGIN_SPECS[type]),
      loginPreferTerminal: Boolean(LOGIN_SPECS[type]?.preferTerminal),
      capabilities: adapter.capabilities,
    };
  }

  private startLocalHealthProbe(
    type: RuntimeType,
    binaryOverride: string | undefined,
    resolvedEnv: Record<string, string> | undefined,
    cacheKey: string,
    forceRefresh: boolean
  ): Promise<RuntimeHealthInfo> {
    if (!forceRefresh) {
      const inFlight = this.inFlightHealthProbes.get(type);
      if (inFlight && inFlight.key === cacheKey) {
        return inFlight.promise;
      }
    } else if (type === "antigravity") {
      clearAntigravityModelsCache();
    } else if (type === "dsh") {
      clearDshModelsCache();
    } else if (type === "codex-app") {
      resetCodexInstallCache();
    }

    const adapter = this.getAdapter(type);
    const epoch = this.healthCacheEpoch;
    const typeEpoch = this.getRuntimeEpoch(type);
    const probe = this.runWithHealthProbeLimit(async () => {
      const startedAt = Date.now();
      const info = await adapter.checkHealth(binaryOverride, resolvedEnv);
      const elapsedMs = Date.now() - startedAt;
      const previous = this.lastHealthCache.get(type);
      const previousMeta = this.healthCacheMeta.get(type);

      if (!info.available && (info.binaryPath || isTransientUnavailableHealth(info))) {
        console.warn(
          `[runtime-health] ${type} probe failed in ${elapsedMs}ms: ${info.hintCode ?? info.hint ?? "unavailable"}`
        );
      }

      // Guard against background revalidations downgrading a previously healthy runtime
      // to unavailable on transient timeout while the binary still exists on disk.
      const previousBinaryOnDisk = (() => {
        if (!previous?.binaryPath) return false;
        const resolvedPrev = path.isAbsolute(previous.binaryPath)
          ? previous.binaryPath
          : locateLocalExecutables(previous.binaryPath, {
              env: resolvedEnv ? { ...process.env, ...resolvedEnv } : process.env,
            })[0];
        return Boolean(resolvedPrev && fs.existsSync(resolvedPrev));
      })();
      if (
        !forceRefresh &&
        !info.available &&
        previous?.available === true &&
        previousMeta?.key === cacheKey &&
        isTransientUnavailableHealth(info) &&
        previousBinaryOnDisk
      ) {
        console.warn(
          `[runtime-health] keeping previous healthy cache for ${type} after transient failure (${elapsedMs}ms)`
        );
        if (
          this.adapters.get(type) === adapter &&
          this.healthCacheEpoch === epoch &&
          this.getRuntimeEpoch(type) === typeEpoch
        ) {
          this.healthCacheMeta.set(type, {
            checkedAt: Date.now(),
            key: cacheKey,
            ttlMs: HEALTH_TRANSIENT_FAILURE_TTL_MS,
          });
        }
        return previous;
      }

      const cachedLatest = !forceRefresh && info.available ? this.peekCachedLatestVersion(type) : undefined;
      const result = this.enrichHealthMetadata(adapter, info, cachedLatest);
      if (
        this.adapters.get(type) === adapter &&
        this.healthCacheEpoch === epoch &&
        this.getRuntimeEpoch(type) === typeEpoch
      ) {
        this.cacheHealth(adapter, result);
        this.healthCacheMeta.set(type, {
          checkedAt: Date.now(),
          key: cacheKey,
          ttlMs: cacheTtlForHealth(result),
        });
      }
      return result;
    });

    const wrapped = probe.finally(() => {
      if (this.inFlightHealthProbes.get(type)?.promise === wrapped) {
        this.inFlightHealthProbes.delete(type);
      }
    });
    if (!forceRefresh) {
      this.inFlightHealthProbes.set(type, { key: cacheKey, promise: wrapped });
    }
    return wrapped;
  }

  private async checkHealthWithUpdates(
    type: RuntimeType,
    binaryOverride?: string,
    options?: {
      checkUpdates?: boolean;
      forceRefresh?: boolean;
      allowStale?: boolean;
      revalidations?: Array<Promise<unknown>>;
    }
  ): Promise<RuntimeHealthInfo> {
    const checkUpdates = options?.checkUpdates !== false;
    const forceRefresh = options?.forceRefresh === true;
    const allowStale = options?.allowStale === true;
    const resolvedEnv = this.resolveRuntimeEnv(type);
    const cacheKey = healthCacheKey(binaryOverride, resolvedEnv);
    const adapter = this.getAdapter(type);
    const epoch = this.healthCacheEpoch;
    const typeEpoch = this.getRuntimeEpoch(type);

    let base: RuntimeHealthInfo | undefined;
    if (!forceRefresh) {
      const meta = this.healthCacheMeta.get(type);
      const cached = this.lastHealthCache.get(type);
      if (meta && cached && meta.key === cacheKey) {
        const isFresh = Date.now() - meta.checkedAt < meta.ttlMs;
        if (isFresh) {
          base = cached;
        } else if (allowStale) {
          // Stale-while-revalidate: return cached snapshot immediately and refresh in background.
          const bg = this.startLocalHealthProbe(type, binaryOverride, resolvedEnv, cacheKey, false);
          options?.revalidations?.push(bg);
          base = cached;
        }
      }
    }

    if (!base) {
      base = await this.startLocalHealthProbe(type, binaryOverride, resolvedEnv, cacheKey, forceRefresh);
    }

    if (!base.available) {
      return base;
    }

    if (!checkUpdates) {
      const cachedLatest = this.peekCachedLatestVersion(type);
      if (cachedLatest && cachedLatest !== base.latestVersion) {
        const updated = this.enrichHealthMetadata(adapter, base, cachedLatest);
        if (
          this.adapters.get(type) === adapter &&
          this.healthCacheEpoch === epoch &&
          this.getRuntimeEpoch(type) === typeEpoch
        ) {
          this.cacheHealth(adapter, updated);
        }
        return updated;
      }
      return base;
    }

    const latestVersion = await this.resolveLatestVersionForType(type, forceRefresh);
    const updated: RuntimeHealthInfo = {
      ...this.enrichHealthMetadata(adapter, base),
      latestVersion,
      hasUpdate: isNewerSemver(base.version, latestVersion),
    };
    if (
      this.adapters.get(type) === adapter &&
      this.healthCacheEpoch === epoch &&
      this.getRuntimeEpoch(type) === typeEpoch
    ) {
      this.cacheHealth(adapter, updated);
    }
    return updated;
  }

  /**
   * Refreshes remote latest-version metadata in the background for currently cached available runtimes.
   * Returns true if any cached runtime's latestVersion or hasUpdate flag changed.
   */
  async refreshLatestVersions(options?: { forceRefresh?: boolean }): Promise<boolean> {
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh && this.inFlightVersionRefresh) {
      return this.inFlightVersionRefresh;
    }
    const candidates = Array.from(this.lastHealthCache.values()).filter(
      (info) =>
        info.available &&
        (forceRefresh || !this.hasFreshLatestVersionCache(info.type))
    );
    if (candidates.length === 0) return false;

    const epoch = this.healthCacheEpoch;
    const run = (async () => {
      let changed = false;
      await Promise.allSettled(
        candidates.map(async (info) => {
          const adapter = this.adapters.get(info.type);
          if (!adapter) return;
          const latestVersion = await this.resolveLatestVersionForType(info.type, forceRefresh);
          if (this.adapters.get(info.type) !== adapter || this.healthCacheEpoch !== epoch) return;
          const current = this.lastHealthCache.get(info.type) ?? info;
          const nextHasUpdate = isNewerSemver(current.version, latestVersion);
          if (current.latestVersion !== latestVersion || current.hasUpdate !== nextHasUpdate) {
            this.cacheHealth(adapter, {
              ...current,
              latestVersion,
              hasUpdate: nextHasUpdate,
            });
            changed = true;
          }
        })
      );
      return changed;
    })();

    if (!forceRefresh) {
      const tracked = run.finally(() => {
        if (this.inFlightVersionRefresh === tracked) {
          this.inFlightVersionRefresh = null;
        }
      });
      this.inFlightVersionRefresh = tracked;
      return tracked;
    }
    return run;
  }

  async checkAllHealth(
    binaryOverrides?: Record<string, string>,
    options?: {
      checkUpdates?: boolean;
      forceRefresh?: boolean;
      allowStale?: boolean;
      onRevalidated?: () => void;
      prioritizeTypes?: readonly RuntimeType[];
      onlyTypes?: readonly RuntimeType[];
      onItemStarted?: (type: RuntimeType) => void;
      onItemChecked?: (info: RuntimeHealthInfo, elapsedMs: number) => void;
    }
  ): Promise<RuntimeHealthInfo[]> {
    const revalidations: Array<Promise<unknown>> = [];
    const registeredTypes = Array.from(this.adapters.keys());
    const baseTypes =
      options?.onlyTypes !== undefined
        ? Array.from(new Set(options.onlyTypes.filter((t) => this.adapters.has(t))))
        : registeredTypes;
    const baseTypeSet = new Set(baseTypes);
    const prioritized =
      options?.prioritizeTypes && options.prioritizeTypes.length > 0
        ? Array.from(new Set(options.prioritizeTypes.filter((t) => baseTypeSet.has(t))))
        : [];
    const prioritizedSet = new Set(prioritized);
    const orderedTypes =
      prioritized.length > 0
        ? [
            ...prioritized,
            ...baseTypes.filter((t) => !prioritizedSet.has(t)),
          ]
        : baseTypes;
    const results = await mapWithConcurrency(
      orderedTypes,
      HEALTH_CHECK_CONCURRENCY,
      async (type) => {
        const startedAt = Date.now();
        options?.onItemStarted?.(type);
        const info = await this.checkHealthWithUpdates(type, binaryOverrides?.[type], {
          checkUpdates: options?.checkUpdates,
          forceRefresh: options?.forceRefresh,
          allowStale: options?.allowStale,
          revalidations,
        });
        options?.onItemChecked?.(info, Math.max(0, Date.now() - startedAt));
        return info;
      }
    );
    if (revalidations.length > 0 && options?.onRevalidated) {
      const onRevalidated = options.onRevalidated;
      const epoch = this.healthCacheEpoch;
      void Promise.allSettled(revalidations).then(() => {
        if (this.healthCacheEpoch === epoch) {
          onRevalidated();
        }
      });
    }
    return results;
  }

  async installOrUpdate(type: RuntimeType, binaryOverride?: string): Promise<RuntimeInstallResult> {
    const active = this.activeInstalls.get(type);
    if (active) return active;
    const install = this.performInstall(type, binaryOverride).finally(() => this.activeInstalls.delete(type));
    this.activeInstalls.set(type, install);
    return install;
  }

  private async performInstall(type: RuntimeType, binaryOverride?: string): Promise<RuntimeInstallResult> {
    const script = SCRIPT_INSTALLERS[type];
    const npm = NPM_INSTALLERS[type];
    if (!script && !npm) throw new Error(`该智能体类型 (${type}) 不支持自动安装/更新`);

    const before = await this.checkHealth(type, binaryOverride);
    const isWin = process.platform === "win32";
    const packageName = npm ? `${npm.packageName}@latest` : script!.packageLabel;
    const cliEnv = () => ({ ...process.env, ...this.resolveRuntimeEnv(type) });
    const beforePath = npm
      ? await findInstalledBinary(before.binaryPath, binaryOverride?.trim() || npm.bin, cliEnv())
      : before.binaryPath;
    let plan: InstallCommand;
    let usesNpm = false;
    let usesNativeUpdate = false;
    let registryNotice: string | undefined;
    if (npm) {
      const prefix = beforePath && await findNpmPrefix(beforePath, npm.packageName, npm.bin);
      const nativeClaude = type === "claude-sdk" && before.available && beforePath && !prefix &&
        !/[/\\]node_modules[/\\]/i.test(beforePath) && (!isWin || /\.exe$/i.test(beforePath));
      const codexInstallKind =
        type === "codex-app" && beforePath && isWin
          ? isCodexStoreManagedPath(beforePath, cliEnv())
          : undefined;
      if (!prefix && beforePath && isWin && /[/\\]WindowsApps[/\\]/i.test(beforePath)) {
        return {
          ok: false,
          packageName,
          command: "",
          output: `检测到 ${beforePath} 来自 Microsoft Store（MSIX 应用包），haoAgent 无法代为更新。请在 Microsoft Store 中更新该应用，或卸载后改用 npm 安装（npm install -g ${npm.packageName}）以便 haoAgent 管理更新。`,
          runtime: before,
        };
      } else if (!prefix && beforePath && isWin && codexInstallKind === "store-relocated") {
        const failureHintCode = "runtime.install.codexStoreManaged";
        const failureHintParams = { bin: beforePath, packageName: npm.packageName };
        return {
          ok: false,
          packageName,
          command: "",
          output: formatMessage(failureHintCode, "zh-CN", failureHintParams),
          failureHintCode,
          failureHintParams,
          runtime: before,
        };
      } else if (!prefix && beforePath && isWin && codexInstallKind === "standalone") {
        const failureHintCode = "runtime.install.codexStandaloneManaged";
        const failureHintParams = { bin: beforePath, packageName: npm.packageName };
        return {
          ok: false,
          packageName,
          command: "",
          output: formatMessage(failureHintCode, "zh-CN", failureHintParams),
          failureHintCode,
          failureHintParams,
          runtime: before,
        };
      } else if (nativeClaude) {
        plan = { command: `${quoteForShell(beforePath)} update`, file: beforePath, args: ["update"] };
      } else if (!prefix && (beforePath || before.available || binaryOverride?.trim())) {
        const targetBin = beforePath || before.binaryPath || binaryOverride?.trim() || npm.bin;
        return {
          ok: false,
          packageName,
          command: "",
          output: `无法确认 CLI 路径 ${targetBin} 所属的 npm 全局目录。请使用原安装方式更新，或在设置中指定由 npm 安装的 CLI 路径后重试。`,
          failureHintCode: "runtime.install.npmPrefixUnknown",
          failureHintParams: { bin: targetBin },
          runtime: before,
        };
      } else {
        const npmCommand = await resolveNpmCommand();
        if (!npmCommand) {
          const failureHintCode = "runtime.install.npmUnavailable";
          const failureHintParams = { packageName: npm.packageName };
          return {
            ok: false,
            packageName,
            command: "",
            output: formatMessage(failureHintCode, "zh-CN", failureHintParams),
            failureHintCode,
            failureHintParams,
            runtime: before,
          };
        }
        const latestInfo = await this.getLatestNpmInfo(npm.packageName, true, ["latest"], npmCommand);
        const registryOverride = latestInfo.version &&
          latestInfo.registry.toLowerCase() !== latestInfo.configuredRegistry.toLowerCase()
          ? latestInfo.registry
          : undefined;
        if (registryOverride) {
          registryNotice = `已配置的 npm 源（${latestInfo.configuredRegistry}）尚未提供 ${latestInfo.version}，本次改用 ${registryOverride} 安装。`;
        }
        plan = npmInstallCommand(npmCommand, packageName, prefix || (npmCommand.bundled ? this.npmPrefix : undefined), registryOverride);
        usesNpm = true;
      }
    } else if (script?.updateArgs && before.available && before.binaryPath) {
      plan = {
        command: `${quoteForShell(before.binaryPath)} ${script.updateArgs.join(" ")}`,
        file: before.binaryPath,
        args: script.updateArgs,
      };
      usesNativeUpdate = true;
    } else {
      plan = isWin ? {
        command: `powershell -NoProfile -ExecutionPolicy Bypass -Command "${script!.win32}"`,
        shell: "powershell.exe",
        shellArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script!.win32],
      } : { command: script!.unix, shell: "bash", shellArgs: ["-o", "pipefail", "-c", script!.unix] };
    }

    const result = await runInstallCommand(plan);
    const runtime = await this.checkHealthWithUpdates(type, binaryOverride, { forceRefresh: true });
    const afterPath = npm && runtime.available
      ? await findInstalledBinary(runtime.binaryPath, binaryOverride?.trim() || npm.bin, cliEnv())
      : runtime.binaryPath;
    const pathChanged = Boolean(beforePath && afterPath &&
      (isWin ? beforePath.toLowerCase() !== afterPath.toLowerCase() : beforePath !== afterPath));
    const diagnostics = [result.output];
    if (registryNotice) diagnostics.push(registryNotice);
    if (!runtime.available) {
      diagnostics.push(`安装命令结束后未检测到可用的 CLI。${runtime.hint || ""}`);
    }
    if (pathChanged) {
      diagnostics.push(`CLI 路径发生变化，请检查 PATH 顺序或自定义可执行路径。\n更新前：${beforePath}\n更新后：${afterPath}`);
    }
    const pathUnverified = Boolean(result.ok && runtime.available && beforePath && !afterPath);
    if (pathUnverified) {
      diagnostics.push(`无法确认更新后的 CLI 路径。更新前：${beforePath}`);
    }
    const versionStillBehind = result.ok && (usesNpm || usesNativeUpdate) && runtime.hasUpdate;
    if (versionStillBehind) {
      const sourceLabel = usesNpm ? "npm 最新版" : "官方最新版";
      diagnostics.push(`当前检测到的 CLI 仍为 ${runtime.version}（${afterPath || runtime.binaryPath || npm?.bin || type}），${sourceLabel}为 ${runtime.latestVersion}。`);
    }
    // The last actionable diagnostic is surfaced with a structured code so the UI can
    // localize it instead of matching the legacy Chinese text (output stays as fallback).
    let lastDiagnosticCode: string | undefined;
    const failureHint = selectInstallFailureHint({
      ok: result.ok,
      output: result.output,
      versionStillBehind: Boolean(versionStillBehind),
      requiresProxyHint: script?.requiresProxyHint,
    });
    if (failureHint) {
      diagnostics.push(failureHint.hint);
      lastDiagnosticCode = failureHint.code;
    }
    return {
      ok: result.ok && runtime.available && !pathChanged && !pathUnverified && !versionStillBehind,
      packageName,
      command: plan.command,
      output: diagnostics.join("\n\n"),
      // Structured code lets the UI localize the final diagnostic line instead of
      // matching the legacy Chinese hint text.
      ...(lastDiagnosticCode ? { failureHintCode: lastDiagnosticCode } : {}),
      runtime,
    };
  }

  private formatLoginResult(session: ActiveLoginSession): RuntimeLoginResult {
    let message: string;
    let messageCode: string;
    let messageParams: Record<string, string | number> | undefined;
    if (session.status === "success") {
      message = `「${session.title}」已完成授权登录。`;
      messageCode = "runtime.login.terminalSuccess";
      messageParams = { title: session.title };
    } else if (session.status === "cancelled") {
      message = `已取消「${session.title}」。`;
      messageCode = "runtime.login.terminalCancelled";
      messageParams = { title: session.title };
    } else if (session.status === "failed") {
      message = `「${session.title}」未完成，请查看输出日志或重试。`;
      messageCode = "runtime.login.terminalFailed";
      messageParams = { title: session.title };
    } else if (session.loginUrl) {
      message = session.userCode
        ? `已生成登录链接与一次性验证码，请打开链接完成授权。`
        : `已生成登录链接，请点击下方链接在浏览器中完成授权。`;
      messageCode = session.userCode ? "runtime.login.linkWithCode" : "runtime.login.linkReady";
    } else {
      message = `正在启动「${session.title}」并等待登录链接…`;
      messageCode = "runtime.login.starting";
      messageParams = { title: session.title };
    }
    return {
      ok: session.status !== "failed",
      launched: true,
      mode: session.mode,
      accountId: session.accountId,
      sessionId: session.id,
      status: session.status,
      titleCode: session.titleCode,
      loginUrl: session.loginUrl,
      messageCode,
      ...(messageParams ? { messageParams } : {}),
      userCode: session.userCode,
      command: session.command,
      output: session.output.trim(),
      message,
    };
  }

  getLoginStatus(type: RuntimeType): RuntimeLoginResult | null {
    const session = this.activeLogins.get(type);
    if (!session) return null;
    return this.formatLoginResult(session);
  }

  cancelLogin(type: RuntimeType): { ok: boolean; cancelled: boolean } {
    const existing = this.activeLogins.get(type);
    if (!existing) return { ok: true, cancelled: false };
    clearTimeout(existing.timeoutTimer);
    if (existing.status === "waiting") {
      existing.status = "cancelled";
      existing.finishedAt = Date.now();
      killProcessTree(existing.child);
    }
    this.activeLogins.delete(type);
    return { ok: true, cancelled: true };
  }

  async launchLogin(
    type: RuntimeType,
    binaryOverride?: string,
    options?: { mode?: RuntimeLoginMode; env?: Record<string, string>; accountId?: string }
  ): Promise<RuntimeLoginResult> {
    const spec = LOGIN_SPECS[type];
    if (!spec) {
      throw new Error(`该智能体类型 (${type}) 不需要单独执行 CLI 登录`);
    }
    const mode: RuntimeLoginMode =
      options?.mode ?? (spec.preferTerminal ? "terminal" : "link");
    const loginEnv = options?.env ?? this.runtimeEnvResolver?.(type);
    const resolvedBin =
      binaryOverride?.trim() ||
      this.lastHealthCache.get(type)?.binaryPath?.trim() ||
      (type === "codex-app"
        ? resolveCodexBinary(
            undefined,
            loginEnv ? { ...process.env, ...loginEnv } : process.env,
            { skipAppxProbe: true },
          ).binaryPath
        : spec.defaultBin);
    const args =
      mode === "device" && type === "codex-app"
        ? [...spec.args, "--device-auth"]
        : type === "opencode" && (options?.accountId || options?.env?.XDG_DATA_HOME)
          ? [...spec.args, "--standalone"]
          : [...spec.args];
    const fullCmd = [quoteForShell(resolvedBin), ...args.map(quoteForShell)].join(" ");
    const extraEnv = NPM_INSTALLERS[type]
      ? withNpmAgentPath(loginEnv, this.npmPrefix)
      : withBundledNodeFallbackPath(loginEnv);
    const displayEnvEntries = Object.entries(extraEnv ?? {}).filter(
      ([key, value]) => typeof value === "string" && key.toUpperCase() !== "PATH"
    );
    const copyableCmd = formatCopyableLoginCommand(fullCmd, displayEnvEntries);

    // Stop any previous login attempt for this runtime so callback ports are freed
    this.cancelLogin(type);

    if (mode === "terminal") {
      try {
        if (process.platform === "win32") {
          await launchWindowsVisibleTerminal(spec.title, fullCmd, extraEnv);
        } else if (process.platform === "darwin") {
          const envPrefix = displayEnvEntries
            .map(([k, v]) => `${k}=${quoteForShell(v)}`)
            .join(" ");
          const terminalCmd = envPrefix ? `${envPrefix} ${fullCmd}` : fullCmd;
          const escaped = terminalCmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const child = spawn(
            "osascript",
            [
              "-e",
              `tell application "Terminal" to do script "${escaped}"`,
              "-e",
              'tell application "Terminal" to activate',
            ],
            { detached: true, stdio: "ignore" }
          );
          child.unref();
        } else {
          const launched = await launchLinuxVisibleTerminal(spec.title, resolvedBin, args, extraEnv);
          if (!launched) {
            return {
              ok: false,
              launched: false,
              mode: "terminal",
              accountId: options?.accountId,
              status: "failed",
              command: copyableCmd,
              message: `未检测到可用的 Linux 终端模拟器（已尝试 xdg-terminal-exec / gnome-terminal / konsole / xfce4-terminal / kitty / alacritty / wezterm / x-terminal-emulator）。请复制下方命令在终端中手动执行。`,
              messageCode: "runtime.login.noLinuxTerminal",
            };
          }
        }
        return {
          ok: true,
          launched: true,
          mode: "terminal",
          accountId: options?.accountId,
          status: "waiting",
          titleCode: spec.titleCode,
          command: copyableCmd,
          message: `已启动「${spec.title}」终端窗口，请在弹出的终端或浏览器中完成授权，完成后点击下方「已完成登录，刷新状态」。`,
          messageCode: "runtime.login.terminalLaunched",
          messageParams: { title: spec.title },
        };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          launched: false,
          mode: "terminal",
          accountId: options?.accountId,
          status: "failed",
          command: copyableCmd,
          message: `启动登录终端失败：${detail}。你也可以复制下方命令到任意终端手动执行。`,
          messageCode: "runtime.login.terminalLaunchFailed",
          messageParams: { detail },
        };
      }
    }

    const useShell =
      process.platform === "win32" && !resolvedBin.toLowerCase().endsWith(".exe");

    let child: ChildProcess;
    try {
      child = spawnCli(resolvedBin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...extraEnv,
          BROWSER: "none",
          NO_COLOR: "1",
          FORCE_COLOR: "0",
        },
      });
    } catch (err) {
      return {
        ok: false,
        launched: false,
        mode,
        accountId: options?.accountId,
        status: "failed",
        command: fullCmd,
        message: `启动登录失败：${err instanceof Error ? err.message : String(err)}`,
        messageCode: "runtime.login.startFailed",
        messageParams: { detail: err instanceof Error ? err.message : String(err) },
      };
    }

    const session: ActiveLoginSession = {
      id: crypto.randomUUID().slice(0, 12),
      type,
      accountId: options?.accountId,
      mode,
      title: spec.title,
      titleCode: spec.titleCode,
      command: fullCmd,
      child,
      status: "waiting",
      output: "",
      startedAt: Date.now(),
      timeoutTimer: setTimeout(() => {
        if (session.status === "waiting") {
          session.status = "cancelled";
          session.finishedAt = Date.now();
          killProcessTree(child);
        }
      }, LOGIN_SESSION_TTL_MS),
    };
    this.activeLogins.set(type, session);

    return new Promise<RuntimeLoginResult>((resolve) => {
      let settled = false;
      let graceTimer: NodeJS.Timeout | null = null;
      const finishWait = () => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        clearTimeout(initialTimer);
        resolve(this.formatLoginResult(session));
      };

      const appendOutput = (chunk: Buffer | string) => {
        const text = stripAnsi(chunk.toString("utf-8"));
        session.output = (session.output + text).slice(-12_000);
        const foundUrl = extractLoginUrl(session.output);
        if (foundUrl) session.loginUrl = foundUrl;
        const foundCode = extractDeviceCode(session.output);
        if (foundCode) session.userCode = foundCode;

        if (!settled && session.loginUrl) {
          if (mode === "device" && !session.userCode) {
            if (!graceTimer) {
              graceTimer = setTimeout(finishWait, LOGIN_DEVICE_CODE_GRACE_MS);
            }
          } else {
            finishWait();
          }
        }
      };

      child.stdout?.on("data", appendOutput);
      child.stderr?.on("data", appendOutput);

      child.on("error", (err) => {
        clearTimeout(session.timeoutTimer);
        if (session.status === "waiting") {
          session.status = "failed";
          session.finishedAt = Date.now();
          session.output = `${session.output}\n${err.message}`.trim();
        }
        finishWait();
      });

      child.on("close", (code) => {
        clearTimeout(session.timeoutTimer);
        if (session.status === "waiting") {
          session.status = code === 0 ? "success" : "failed";
          session.finishedAt = Date.now();
        }
        finishWait();
      });

      const initialTimer = setTimeout(finishWait, LOGIN_URL_WAIT_MS);
    });
  }

  async createSession(
    type: RuntimeType,
    options: StartSessionOptions
  ): Promise<RuntimeSession> {
    // SSH sessions use the remote CLI's account, credentials and provider settings.
    if (options.transport?.kind === "ssh") {
      return this.getAdapter(type).createSession(options);
    }
    if (this.beforeCreateSessionHook) {
      await this.beforeCreateSessionHook(type);
    }
    const mergedEnv = this.resolveRuntimeEnv(type, options.runtimeConfig.env);
    await options.validateResumeEnvironment?.(mergedEnv);
    const mergedOptions = mergedEnv
      ? {
          ...options,
          runtimeConfig: {
            ...options.runtimeConfig,
            env: mergedEnv,
          },
        }
      : options;
    return this.getAdapter(type).createSession(mergedOptions);
  }
}
