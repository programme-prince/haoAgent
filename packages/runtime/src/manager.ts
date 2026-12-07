import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { ClaudeSdkAdapter } from "./adapters/claude-sdk.js";
import { CodexAppServerAdapter } from "./adapters/codex-app.js";
import { MockRuntimeAdapter } from "./adapters/mock.js";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "./interface.js";

const execFileAsync = promisify(execFile);

const NPM_PACKAGES: Partial<Record<RuntimeType, string>> = {
  "claude-sdk": "@anthropic-ai/claude-code",
  "codex-app": "@openai/codex",
  acp: "@agentclientprotocol/claude-agent-acp",
};

const LOGIN_SPECS: Partial<Record<RuntimeType, { defaultBin: string; args: string[]; title: string }>> = {
  "claude-sdk": { defaultBin: "claude", args: ["auth", "login"], title: "Claude Code 登录" },
  "codex-app": { defaultBin: "codex", args: ["login"], title: "OpenAI Codex 登录" },
};

const LATEST_VERSION_TTL_MS = 5 * 60 * 1000;

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  runtime: RuntimeHealthInfo;
}

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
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

  constructor() {
    this.register(new ClaudeSdkAdapter());
    this.register(new CodexAppServerAdapter());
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
      const canInstall = Boolean(pkgName);
      const canUpdate = Boolean(pkgName);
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

  async launchLogin(type: RuntimeType, binaryOverride?: string): Promise<RuntimeLoginResult> {
    const spec = LOGIN_SPECS[type];
    if (!spec) {
      throw new Error(`该智能体类型 (${type}) 不需要单独执行 CLI 登录`);
    }
    const bin = binaryOverride?.trim() || spec.defaultBin;
    const fullCmd = [quoteForShell(bin), ...spec.args.map(quoteForShell)].join(" ");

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
          ["-e", `tell application "Terminal" to do script "${escaped}"`, "-e", 'tell application "Terminal" to activate'],
          { detached: true, stdio: "ignore" }
        );
        child.unref();
      } else {
        const child = spawn(bin, spec.args, { detached: true, stdio: "ignore" });
        child.unref();
      }
      return {
        ok: true,
        launched: true,
        command: fullCmd,
        message: `已启动「${spec.title}」窗口，请在弹出的终端或浏览器中完成授权，完成后点击刷新即可。`,
      };
    } catch (err) {
      return {
        ok: false,
        launched: false,
        command: fullCmd,
        message: `启动登录失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async createSession(
    type: RuntimeType,
    options: StartSessionOptions
  ): Promise<RuntimeSession> {
    return this.getAdapter(type).createSession(options);
  }
}
