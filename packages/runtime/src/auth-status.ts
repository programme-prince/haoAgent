import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RuntimeAuthStatus } from "@haoagent/shared";

const execFileAsync = promisify(execFile);

export interface RuntimeAuthProbeResult {
  authStatus: RuntimeAuthStatus;
  authDetail?: string;
}

const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_RE, "");
}

function readJsonObjectKeys(filePath: string): string[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return Object.entries(parsed as Record<string, unknown>)
      .filter(([, val]) => {
        if (val == null) return false;
        if (typeof val === "string") return val.trim().length > 0;
        if (typeof val === "object") return Object.keys(val as Record<string, unknown>).length > 0;
        return Boolean(val);
      })
      .map(([k]) => k);
  } catch {
    return [];
  }
}

export function parseClaudeAuthStatusOutput(raw: string): RuntimeAuthProbeResult | null {
  const cleaned = stripAnsi(raw).trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as {
      loggedIn?: boolean;
      authMethod?: string;
      email?: string;
      apiProvider?: string;
    };
    if (parsed.loggedIn === true) {
      const tag = parsed.email || parsed.authMethod || parsed.apiProvider;
      return {
        authStatus: "authenticated",
        authDetail: tag ? `已登录（${tag}）` : "已登录",
      };
    }
    if (parsed.loggedIn === false) {
      return { authStatus: "unauthenticated", authDetail: "尚未登录" };
    }
  } catch {
    if (/logged\s+in/i.test(cleaned) && !/not\s+logged\s+in/i.test(cleaned)) {
      return { authStatus: "authenticated", authDetail: "已登录" };
    }
    if (/not\s+logged\s+in|logged\s+out/i.test(cleaned)) {
      return { authStatus: "unauthenticated", authDetail: "尚未登录" };
    }
  }
  return null;
}

export async function probeClaudeAuthStatus(
  executable: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<RuntimeAuthProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(executable, ["auth", "status"], {
      timeout: 3500,
      windowsHide: true,
    });
    const parsed = parseClaudeAuthStatusOutput(stdout || stderr);
    if (parsed?.authStatus === "authenticated") return parsed;
    if (parsed?.authStatus === "unauthenticated") {
      if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) {
        return { authStatus: "authenticated", authDetail: "已配置 API Key（环境变量）" };
      }
      return parsed;
    }
  } catch {
    // Older Claude CLI without `auth status`
  }
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim()) {
    return { authStatus: "authenticated", authDetail: "已配置 API Key（环境变量）" };
  }
  const credKeys = readJsonObjectKeys(path.join(os.homedir(), ".claude", ".credentials.json"));
  if (credKeys.length > 0) {
    return { authStatus: "authenticated", authDetail: "已检测到本地登录凭证" };
  }
  return { authStatus: "unknown" };
}

export function parseCodexCustomProvider(tomlContent: string): string | null {
  const match = tomlContent.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
  if (!match) return null;
  const provider = match[1].trim();
  if (!provider || provider === "openai") return null;
  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hasSection = new RegExp(`^\\s*\\[model_providers\\.${escaped}\\]`, "m").test(tomlContent);
  return hasSection ? provider : null;
}

export async function probeCodexAuthStatus(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, ["login", "status"], {
      shell: process.platform === "win32",
      timeout: 3500,
      windowsHide: true,
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    if (/logged\s+in/i.test(text) && !/not\s+logged\s+in/i.test(text)) {
      return {
        authStatus: "authenticated",
        authDetail: text.split(/\r?\n/)[0]?.trim() || "已登录",
      };
    }
  } catch {
    // `codex login status` exits non-zero when not logged in via official OAuth
  }

  const codexDir = env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");
  const authKeys = readJsonObjectKeys(path.join(codexDir, "auth.json"));
  if (authKeys.some((k) => k === "OPENAI_API_KEY" || k === "tokens")) {
    return { authStatus: "authenticated", authDetail: "已配置本地凭证（auth.json）" };
  }

  try {
    const cfgPath = path.join(codexDir, "config.toml");
    if (fs.existsSync(cfgPath)) {
      const customProvider = parseCodexCustomProvider(fs.readFileSync(cfgPath, "utf8"));
      if (customProvider) {
        return {
          authStatus: "authenticated",
          authDetail: `已配置自定义供应商（${customProvider}）`,
        };
      }
    }
  } catch {
    // ignore malformed config
  }

  if (env.OPENAI_API_KEY?.trim()) {
    return { authStatus: "authenticated", authDetail: "已配置 OPENAI_API_KEY" };
  }

  return { authStatus: "unauthenticated", authDetail: "尚未登录" };
}

export function parseOpenCodeAuthListOutput(raw: string): string[] {
  const providers: string[] = [];
  const seen = new Set<string>();
  const lines = stripAnsi(raw).split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Strip optional box-drawing prefixes from older clack-style OpenCode CLI outputs
    const cleaned = trimmed.replace(/^[┌┐└┘├┤│●◆◇○•\s]+/, "").trim();
    if (!cleaned) continue;
    if (
      /^(credentials|environment|provider\b|no\s+credentials|0\s+credentials|none\b|error\b)/i.test(
        cleaned
      ) ||
      /\b0\s+credentials\b/i.test(cleaned) ||
      /^[~\/\\]|^[A-Za-z]:[\\/]/.test(cleaned)
    ) {
      continue;
    }

    // Match either "Name   API key   stored" / "DeepSeek   DEEPSEEK_API_KEY   environment"
    // or clack-style "Anthropic oauth" / "OpenAI api"
    const cols = cleaned.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const name = cols[0];
      if (name && !seen.has(name)) {
        seen.add(name);
        providers.push(name);
      }
      continue;
    }

    const tokenMatch = cleaned.match(/^([A-Za-z0-9._-]+)\s+(oauth|api|stored|environment|env)\b/i);
    if (tokenMatch?.[1] && !seen.has(tokenMatch[1])) {
      seen.add(tokenMatch[1]);
      providers.push(tokenMatch[1]);
    }
  }

  return providers;
}

function readOpenCodeLocalAuthProviders(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const candidates = [
    path.join(homeDir, ".local", "share", "opencode", "auth.json"),
    env.APPDATA ? path.join(env.APPDATA, "opencode", "auth.json") : "",
    env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, "opencode", "auth.json") : "",
  ].filter(Boolean);

  const providers: string[] = [];
  const seen = new Set<string>();
  for (const filePath of candidates) {
    for (const key of readJsonObjectKeys(filePath)) {
      if (!seen.has(key)) {
        seen.add(key);
        providers.push(key);
      }
    }
  }
  return providers;
}

export async function probeOpenCodeAuthStatus(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  let cliSucceeded = false;
  let providers: string[] = [];

  try {
    const { stdout, stderr } = await execFileAsync(bin, ["auth", "list"], {
      shell: process.platform === "win32",
      timeout: 4000,
      windowsHide: true,
    });
    cliSucceeded = true;
    providers = parseOpenCodeAuthListOutput(`${stdout || ""}\n${stderr || ""}`);
  } catch {
    // Fallback to auth.json check below
  }

  const localProviders = readOpenCodeLocalAuthProviders(homeDir, env);
  for (const name of localProviders) {
    if (!providers.includes(name)) providers.push(name);
  }

  if (providers.length > 0) {
    const preview = providers.slice(0, 3).join("、");
    const suffix = providers.length > 3 ? ` 等 ${providers.length} 项` : "";
    return {
      authStatus: "authenticated",
      authDetail: `已配置凭证：${preview}${suffix}`,
    };
  }

  if (cliSucceeded) {
    return { authStatus: "unauthenticated", authDetail: "尚未登录或配置凭证" };
  }
  return { authStatus: "unknown" };
}

export async function probeAntigravityAuthStatus(bin: string): Promise<RuntimeAuthProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, ["auth", "status"], {
      shell: process.platform === "win32",
      timeout: 3500,
      windowsHide: true,
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    if (/logged\s+in|authenticated|signed\s+in/i.test(text) && !/not\s+(logged|signed)\s+in/i.test(text)) {
      return { authStatus: "authenticated", authDetail: "已登录" };
    }
    if (/not\s+(logged|signed)\s+in|unauthenticated/i.test(text)) {
      return { authStatus: "unauthenticated", authDetail: "尚未登录" };
    }
  } catch {
    // ignore unsupported subcommand
  }
  return { authStatus: "unknown" };
}

export function probePiAuthStatus(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): RuntimeAuthProbeResult {
  const keys = readJsonObjectKeys(path.join(homeDir, ".pi", "agent", "auth.json"));
  if (keys.length > 0) {
    const preview = keys.slice(0, 3).join("、");
    return {
      authStatus: "authenticated",
      authDetail: `已配置凭证：${preview}${keys.length > 3 ? ` 等 ${keys.length} 项` : ""}`,
    };
  }
  if (env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()) {
    return { authStatus: "authenticated", authDetail: "已检测到环境变量 API Key" };
  }
  return { authStatus: "unknown" };
}
