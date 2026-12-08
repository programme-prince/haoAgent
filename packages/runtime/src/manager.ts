import { execFile, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { AntigravityAdapter } from "./adapters/antigravity.js";
import { ClaudeSdkAdapter } from "./adapters/claude-sdk.js";
import { CodexAppServerAdapter } from "./adapters/codex-app.js";
import { MockRuntimeAdapter } from "./adapters/mock.js";
import { OpenCodeAdapter } from "./adapters/opencode.js";
import { PiAdapter } from "./adapters/pi.js";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "./interface.js";

const execFileAsync = promisify(execFile);

const NPM_PACKAGES: Partial<Record<RuntimeType, string>> = {
  "claude-sdk": "@anthropic-ai/claude-code",
  "codex-app": "@openai/codex",
  opencode: "@opencode/cli",
  pi: "@earendil-works/pi-coding-agent",
  acp: "@agentclientprotocol/claude-agent-acp",
};

const SCRIPT_INSTALLERS: Partial<
  Record<RuntimeType, { win32: string; unix: string; packageLabel: string }>
> = {
  antigravity: {
    win32: "irm https://antigravity.google/cli/install.ps1 | iex",
    unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    packageLabel: "antigravity-cli",
  },
};

const LOGIN_SPECS: Partial<
  Record<RuntimeType, { defaultBin: string; args: string[]; title: string; preferTerminal?: boolean }>
> = {
  "claude-sdk": { defaultBin: "claude", args: ["auth", "login"], title: "Claude Code 登录" },
  "codex-app": { defaultBin: "codex", args: ["login"], title: "OpenAI Codex 登录" },
  antigravity: { defaultBin: "agy", args: ["login"], title: "Antigravity CLI 登录" },
  opencode: { defaultBin: "opencode", args: ["auth", "login"], title: "OpenCode CLI 登录" },
  pi: { defaultBin: "pi", args: [], title: "Pi CLI 登录", preferTerminal: true },
};

const LATEST_VERSION_TTL_MS = 5 * 60 * 1000;

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  runtime: RuntimeHealthInfo;
}

export type RuntimeLoginMode = "link" | "device" | "terminal";
export type RuntimeLoginStatus = "waiting" | "success" | "failed" | "cancelled";

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
  mode?: RuntimeLoginMode;
  sessionId?: string;
  status?: RuntimeLoginStatus;
  loginUrl?: string;
  userCode?: string;
  output?: string;
}

interface ActiveLoginSession {
  id: string;
  type: RuntimeType;
  mode: RuntimeLoginMode;
  title: string;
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

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

function extractSemver(raw?: string): string | null {
  if (!raw) return null;
  const match = raw.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

function isNewerSemver(currentRaw?: string, latestRaw?: string): boolean {
  const cur = extractSemver(currentRaw);
  const lat = extractSemver(latestRaw);
  if (!cur || !lat || cur === lat) return false;
  const parse = (v: string) => v.split("-")[0].split(".").map((n) => Number(n) || 0);
  const [cMaj, cMin, cPat] = parse(cur);
  const [lMaj, lMin, lPat] = parse(lat);
  if (lMaj !== cMaj) return lMaj > cMaj;
  if (lMin !== cMin) return lMin > cMin;
  if (lPat !== cPat) return lPat > cPat;
  // Prerelease < stable
  if (cur.includes("-") && !lat.includes("-")) return true;
  return false;
}

function quoteForShell(token: string): string {
  if (!/[\s"&|<>^()]/.test(token)) return token;
  return `"${token.replace(/"/g, '\\"')}"`;
}

function psSingleQuote(str: string): string {
  return `'${str.replace(/'/g, "''")}'`;
}

export class RuntimeManager {
  private readonly adapters = new Map<RuntimeType, AgentRuntimeAdapter>();
  private readonly latestVersionCache = new Map<string, { version: string | null; checkedAt: number }>();
  private readonly lastHealthCache = new Map<RuntimeType, RuntimeHealthInfo>();
  private readonly activeLogins = new Map<RuntimeType, ActiveLoginSession>();

  constructor() {
    this.register(new ClaudeSdkAdapter());
    this.register(new CodexAppServerAdapter());
    this.register(new AntigravityAdapter());
    this.register(new OpenCodeAdapter());
    this.register(new PiAdapter());
    this.register(new AcpAdapter());
    this.register(new MockRuntimeAdapter());
  }

  register(adapter: AgentRuntimeAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  async checkHealth(type: RuntimeType, binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const info = await this.getAdapter(type).checkHealth(binaryOverride);
    this.lastHealthCache.set(type, info);
    return info;
  }

  getCachedHealth(): RuntimeHealthInfo[] {
    return Array.from(this.lastHealthCache.values());
  }

  getAdapter(type: RuntimeType): AgentRuntimeAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new Error(`Unsupported runtime adapter: ${type}`);
    }
    return adapter;
  }

  private async getLatestNpmVersion(pkgName: string, forceRefresh = false): Promise<string | null> {
    const cached = this.latestVersionCache.get(pkgName);
    if (!forceRefresh && cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS) {
      return cached.version;
    }
    try {
      const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        this.latestVersionCache.set(pkgName, { version: null, checkedAt: Date.now() });
        return null;
      }
      const data = (await res.json()) as { version?: string };
      const version = typeof data.version === "string" ? data.version.trim() : null;
      this.latestVersionCache.set(pkgName, { version, checkedAt: Date.now() });
      return version;
    } catch {
      this.latestVersionCache.set(pkgName, { version: null, checkedAt: Date.now() });
      return null;
    }
  }

  async checkAllHealth(
    binaryOverrides?: Record<string, string>,
    options?: { checkUpdates?: boolean; forceRefresh?: boolean }
  ): Promise<RuntimeHealthInfo[]> {
    const checkUpdates = options?.checkUpdates !== false;
    const forceRefresh = Boolean(options?.forceRefresh);

    const checks = Array.from(this.adapters.values()).map(async (a) => {
      const info = await a.checkHealth(binaryOverrides?.[a.type]);
      const pkgName = NPM_PACKAGES[a.type];
      const scriptSpec = SCRIPT_INSTALLERS[a.type];
      const canInstall = Boolean(pkgName || scriptSpec);
      const canUpdate = Boolean(pkgName || scriptSpec);
      const canLogin = Boolean(LOGIN_SPECS[a.type]);

      let latestVersion: string | undefined;
      let hasUpdate = false;
      if (checkUpdates && info.available && pkgName) {
        const latest = await this.getLatestNpmVersion(pkgName, forceRefresh);
        if (latest) {
          latestVersion = latest;
          hasUpdate = isNewerSemver(info.version, latest);
        }
      }

      const result: RuntimeHealthInfo = {
        ...info,
        latestVersion,
        hasUpdate,
        canInstall,
        canUpdate,
        canLogin,
      };
      this.lastHealthCache.set(a.type, result);
      return result;
    });
    return Promise.all(checks);
  }

  async installOrUpdate(
    type: RuntimeType,
    binaryOverride?: string
  ): Promise<RuntimeInstallResult> {
    const scriptSpec = SCRIPT_INSTALLERS[type];
    if (scriptSpec) {
      const isWin = process.platform === "win32";
      const command = isWin
        ? `powershell -NoProfile -ExecutionPolicy Bypass -Command "${scriptSpec.win32}"`
        : scriptSpec.unix;
      let output = "";
      let ok = true;
      try {
        const res = isWin
          ? await execFileAsync(
              "powershell.exe",
              ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", scriptSpec.win32],
              { timeout: 180_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
            )
          : await execFileAsync("bash", ["-c", scriptSpec.unix], {
              timeout: 180_000,
              maxBuffer: 4 * 1024 * 1024,
            });
        output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      } catch (err) {
        ok = false;
        const e = err as { stdout?: string; stderr?: string; message?: string };
        output = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
      }
      const refreshed = await this.checkAllHealth(
        binaryOverride ? { [type]: binaryOverride } : undefined,
        { forceRefresh: true }
      );
      const runtime =
        refreshed.find((r) => r.type === type) ?? (await this.getAdapter(type).checkHealth(binaryOverride));
      return {
        ok: ok && runtime.available,
        packageName: scriptSpec.packageLabel,
        command,
        output,
        runtime,
      };
    }

    const pkgName = NPM_PACKAGES[type];
    if (!pkgName) {
      throw new Error(`该智能体类型 (${type}) 不支持自动安装/更新`);
    }
    const pkgLatest = `${pkgName}@latest`;
    this.latestVersionCache.delete(pkgName);

    // 对本机已通过原生二进制安装的 Claude Code，优先尝试 `claude update`
    if (type === "claude-sdk") {
      const before = await this.getAdapter(type).checkHealth(binaryOverride);
      const binPath = (before.binaryPath || "").toLowerCase();
      const looksNativeClaude =
        before.available &&
        Boolean(binPath) &&
        !binPath.includes("node_modules") &&
        !binPath.endsWith(".cmd") &&
        !binPath.endsWith(".ps1");

      if (looksNativeClaude) {
        const bin = binaryOverride?.trim() || before.binaryPath || "claude";
        try {
          const res = await execFileAsync(bin, ["update"], {
            shell: process.platform === "win32",
            timeout: 180_000,
            maxBuffer: 4 * 1024 * 1024,
          });
          const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
          const runtime = (await this.checkAllHealth(
            binaryOverride ? { [type]: binaryOverride } : undefined,
            { forceRefresh: true }
          )).find((r) => r.type === type)!;
          return {
            ok: runtime.available,
            packageName: pkgLatest,
            command: `${bin} update`,
            output: output || "已完成更新",
            runtime,
          };
        } catch {
          // fallback to npm install -g
        }
      }
    }

    const command = `npm install -g ${pkgLatest}`;
    let output = "";
    let ok = true;
    try {
      const res = await execFileAsync("npm", ["install", "-g", pkgLatest], {
        shell: process.platform === "win32",
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    } catch (err) {
      ok = false;
      const e = err as { stdout?: string; stderr?: string; message?: string };
      output = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
    }

    const refreshed = await this.checkAllHealth(
      binaryOverride ? { [type]: binaryOverride } : undefined,
      { forceRefresh: true }
    );
    const runtime = refreshed.find((r) => r.type === type) ?? (await this.getAdapter(type).checkHealth(binaryOverride));
    return { ok: ok && runtime.available, packageName: pkgLatest, command, output, runtime };
  }

  private formatLoginResult(session: ActiveLoginSession): RuntimeLoginResult {
    let message: string;
    if (session.status === "success") {
      message = `「${session.title}」已完成授权登录。`;
    } else if (session.status === "cancelled") {
      message = `已取消「${session.title}」。`;
    } else if (session.status === "failed") {
      message = `「${session.title}」未完成，请查看输出日志或重试。`;
    } else if (session.loginUrl) {
      message = session.userCode
        ? `已生成登录链接与一次性验证码，请打开链接完成授权。`
        : `已生成登录链接，请点击下方链接在浏览器中完成授权。`;
    } else {
      message = `正在启动「${session.title}」并等待登录链接…`;
    }
    return {
      ok: session.status !== "failed",
      launched: true,
      mode: session.mode,
      sessionId: session.id,
      status: session.status,
      loginUrl: session.loginUrl,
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
    options?: { mode?: RuntimeLoginMode }
  ): Promise<RuntimeLoginResult> {
    const spec = LOGIN_SPECS[type];
    if (!spec) {
      throw new Error(`该智能体类型 (${type}) 不需要单独执行 CLI 登录`);
    }
    const mode: RuntimeLoginMode =
      options?.mode ?? (spec.preferTerminal ? "terminal" : "link");
    const resolvedBin =
      binaryOverride?.trim() ||
      this.lastHealthCache.get(type)?.binaryPath?.trim() ||
      spec.defaultBin;
    const args =
      mode === "device" && type === "codex-app"
        ? [...spec.args, "--device-auth"]
        : [...spec.args];
    const fullCmd = [quoteForShell(resolvedBin), ...args.map(quoteForShell)].join(" ");

    // Stop any previous login attempt for this runtime so callback ports are freed
    this.cancelLogin(type);

    if (mode === "terminal") {
      try {
        if (process.platform === "win32") {
          const child = spawn(
            "powershell.exe",
            [
              "-NoProfile",
              "-WindowStyle",
              "Hidden",
              "-Command",
              `Start-Process -FilePath "cmd.exe" -ArgumentList @('/k', ${psSingleQuote(fullCmd)})`,
            ],
            { detached: true, stdio: "ignore" }
          );
          child.unref();
        } else if (process.platform === "darwin") {
          const escaped = fullCmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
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
          const child = spawn(resolvedBin, args, { detached: true, stdio: "ignore" });
          child.unref();
        }
        return {
          ok: true,
          launched: true,
          mode: "terminal",
          status: "waiting",
          command: fullCmd,
          message: `已启动「${spec.title}」终端窗口，请在弹出的终端或浏览器中完成授权，完成后点击刷新即可。`,
        };
      } catch (err) {
        return {
          ok: false,
          launched: false,
          mode: "terminal",
          status: "failed",
          command: fullCmd,
          message: `启动登录失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const useShell =
      process.platform === "win32" && !resolvedBin.toLowerCase().endsWith(".exe");

    let child: ChildProcess;
    try {
      child = spawn(resolvedBin, args, {
        shell: useShell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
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
        status: "failed",
        command: fullCmd,
        message: `启动登录失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const session: ActiveLoginSession = {
      id: crypto.randomUUID().slice(0, 12),
      type,
      mode,
      title: spec.title,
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
    return this.getAdapter(type).createSession(options);
  }
}
