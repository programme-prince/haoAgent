import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RuntimeAuthStatus } from "@haoagent/shared";

const execFileAsync = promisify(execFile);

export interface RuntimeAuthProbeResult {
  authStatus: RuntimeAuthStatus;
  authLabel?: string;
  authDetail?: string;
}

const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(raw: string): string {
  return raw.replace(ANSI_RE, "");
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readJsonObjectKeys(filePath: string): string[] {
  const parsed = readJsonObject(filePath);
  if (!parsed) return [];
  return Object.entries(parsed)
    .filter(([, val]) => {
      if (val == null) return false;
      if (typeof val === "string") return val.trim().length > 0;
      if (typeof val === "object") return Object.keys(val as Record<string, unknown>).length > 0;
      return Boolean(val);
    })
    .map(([k]) => k);
}

function extractHostLabel(rawUrl?: string): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).host || null;
  } catch {
    return null;
  }
}

function isOfficialAnthropicBaseUrl(rawUrl?: string): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return true;
  const host = extractHostLabel(trimmed)?.toLowerCase();
  return host === "api.anthropic.com";
}

function readClaudeSettingsEnv(configDir: string): Record<string, string> {
  const settings = readJsonObject(path.join(configDir, "settings.json"));
  const envObj = settings?.env;
  if (!envObj || typeof envObj !== "object" || Array.isArray(envObj)) return {};
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(envObj as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) {
      result[k] = v.trim();
    }
  }
  return result;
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
      if (parsed.authMethod && /api[_-]?key/i.test(parsed.authMethod)) {
        return {
          authStatus: "configured",
          authLabel: "API Key",
          authDetail: "已配置 Anthropic API Key",
        };
      }
      const tag = parsed.email || parsed.authMethod || parsed.apiProvider;
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authDetail: tag ? `官方账号已登录（${tag}）` : "官方账号已登录",
      };
    }
    if (parsed.loggedIn === false) {
      return { authStatus: "unauthenticated", authLabel: "未登录", authDetail: "尚未登录" };
    }
  } catch {
    if (/logged\s+in/i.test(cleaned) && !/not\s+logged\s+in/i.test(cleaned)) {
      return { authStatus: "authenticated", authLabel: "已登录", authDetail: "官方账号已登录" };
    }
    if (/not\s+logged\s+in|logged\s+out/i.test(cleaned)) {
      return { authStatus: "unauthenticated", authLabel: "未登录", authDetail: "尚未登录" };
    }
  }
  return null;
}

export async function probeClaudeAuthStatus(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude");
  const settingsEnv = readClaudeSettingsEnv(claudeConfigDir);
  const effectiveBaseUrl = env.ANTHROPIC_BASE_URL?.trim() || settingsEnv.ANTHROPIC_BASE_URL;
  const effectiveApiKey = env.ANTHROPIC_API_KEY?.trim() || settingsEnv.ANTHROPIC_API_KEY;
  const effectiveAuthToken = env.ANTHROPIC_AUTH_TOKEN?.trim() || settingsEnv.ANTHROPIC_AUTH_TOKEN;
  const hasCustomBaseUrl = Boolean(effectiveBaseUrl && !isOfficialAnthropicBaseUrl(effectiveBaseUrl));
  const customHost = extractHostLabel(effectiveBaseUrl) || effectiveBaseUrl;
  const credKeys = readJsonObjectKeys(path.join(claudeConfigDir, ".credentials.json"));
  const hasLocalOAuthCreds = credKeys.length > 0;

  if (hasCustomBaseUrl && (effectiveApiKey || effectiveAuthToken)) {
    return {
      authStatus: "configured",
      authLabel: "自定义接口",
      authDetail: `第三方接口（${customHost}），非官方账号`,
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(executable, ["auth", "status"], {
      env,
      timeout: 3500,
      windowsHide: true,
    });
    const rawOut = stdout || stderr;
    const parsed = parseClaudeAuthStatusOutput(rawOut);
    if (parsed?.authStatus === "authenticated") {
      if (hasCustomBaseUrl) {
        return {
          authStatus: "configured",
          authLabel: "自定义接口",
          authDetail: `第三方接口（${customHost}），非官方账号`,
        };
      }
      // `claude auth status` reports `loggedIn: true, authMethod: "oauth_token"` even when
      // only `ANTHROPIC_AUTH_TOKEN` is injected via settings.json/env without a local OAuth login.
      let hasEmail = false;
      try {
        const json = JSON.parse(stripAnsi(rawOut).trim()) as { email?: string };
        hasEmail = Boolean(json.email?.trim());
      } catch {
        // ignore non-JSON output
      }
      if (!hasLocalOAuthCreds && !hasEmail && (effectiveAuthToken || effectiveApiKey)) {
        return {
          authStatus: "configured",
          authLabel: "API Key",
          authDetail: "已配置认证 Token / API Key（非官方 OAuth 登录）",
        };
      }
      return parsed;
    }
    if (parsed?.authStatus === "configured") {
      if (hasCustomBaseUrl) {
        return {
          authStatus: "configured",
          authLabel: "自定义接口",
          authDetail: `第三方接口（${customHost}），非官方账号`,
        };
      }
      return parsed;
    }
    if (parsed?.authStatus === "unauthenticated") {
      if (effectiveApiKey || effectiveAuthToken) {
        return {
          authStatus: "configured",
          authLabel: "API Key",
          authDetail: "已配置 API Key / Token",
        };
      }
      return parsed;
    }
  } catch {
    // Older Claude CLI without `auth status`
  }

  if (effectiveApiKey || effectiveAuthToken) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已配置 API Key / Token",
    };
  }
  if (hasCustomBaseUrl && hasLocalOAuthCreds) {
    return {
      authStatus: "configured",
      authLabel: "自定义接口",
      authDetail: `第三方接口（${customHost}），非官方账号`,
    };
  }
  if (hasLocalOAuthCreds) {
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "已检测到官方本地登录凭证",
    };
  }
  return { authStatus: "unknown" };
}

export interface CodexCustomProviderInfo {
  provider: string;
  baseUrl?: string;
}

export function parseCodexCustomProviderInfo(tomlContent: string): CodexCustomProviderInfo | null {
  const match = tomlContent.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
  if (!match) return null;
  const provider = match[1].trim();
  if (!provider || provider === "openai") return null;
  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sectionRe = new RegExp(`^\\s*\\[model_providers\\.${escaped}\\][^\\r\\n]*`, "m");
  const sectionMatch = sectionRe.exec(tomlContent);
  if (!sectionMatch) return null;
  const afterHeader = tomlContent.slice(sectionMatch.index + sectionMatch[0].length);
  const nextSectionIdx = afterHeader.search(/^\s*\[/m);
  const sectionBody = nextSectionIdx >= 0 ? afterHeader.slice(0, nextSectionIdx) : afterHeader;
  const baseUrlMatch = sectionBody.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m);
  return {
    provider,
    baseUrl: baseUrlMatch?.[1]?.trim() || undefined,
  };
}

export function parseCodexCustomProvider(tomlContent: string): string | null {
  return parseCodexCustomProviderInfo(tomlContent)?.provider ?? null;
}

export async function probeCodexAuthStatus(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  const codexDir = env.CODEX_HOME?.trim() || path.join(homeDir, ".codex");

  // Custom model_provider in config.toml routes Codex away from official OpenAI OAuth
  try {
    const cfgPath = path.join(codexDir, "config.toml");
    if (fs.existsSync(cfgPath)) {
      const customInfo = parseCodexCustomProviderInfo(fs.readFileSync(cfgPath, "utf8"));
      if (customInfo) {
        const host = extractHostLabel(customInfo.baseUrl);
        return {
          authStatus: "configured",
          authLabel: "自定义接口",
          authDetail: host
            ? `自定义供应商（${customInfo.provider} · ${host}）`
            : `自定义供应商（${customInfo.provider}）`,
        };
      }
    }
  } catch {
    // ignore malformed config
  }

  try {
    const { stdout, stderr } = await execFileAsync(bin, ["login", "status"], {
      env,
      shell: process.platform === "win32",
      timeout: 3500,
      windowsHide: true,
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    if (/logged\s+in/i.test(text) && !/not\s+logged\s+in/i.test(text)) {
      const firstLine = text.split(/\r?\n/)[0]?.trim();
      if (/api\s*key/i.test(text)) {
        return {
          authStatus: "configured",
          authLabel: "API Key",
          authDetail: firstLine || "已配置 OpenAI API Key",
        };
      }
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authDetail: firstLine || "官方账号已登录",
      };
    }
  } catch {
    // `codex login status` exits non-zero when not logged in via official OAuth
  }

  const authKeys = readJsonObjectKeys(path.join(codexDir, "auth.json"));
  if (authKeys.includes("tokens")) {
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: "已检测到官方本地凭证（auth.json）",
    };
  }
  if (authKeys.includes("OPENAI_API_KEY")) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已配置 API Key（auth.json）",
    };
  }

  if (env.OPENAI_API_KEY?.trim()) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已配置环境变量 OPENAI_API_KEY",
    };
  }

  return { authStatus: "unauthenticated", authLabel: "未登录", authDetail: "尚未登录" };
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

function readOpenCodeLocalAuthEntries(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): { providers: string[]; hasOfficialOAuth: boolean } {
  const xdgOverride = env.XDG_DATA_HOME?.trim();
  const candidates = xdgOverride
    ? [path.join(xdgOverride, "opencode", "auth.json")]
    : [
        path.join(homeDir, ".local", "share", "opencode", "auth.json"),
        env.APPDATA ? path.join(env.APPDATA, "opencode", "auth.json") : "",
      ].filter(Boolean);

  const providers: string[] = [];
  const seen = new Set<string>();
  let hasOfficialOAuth = false;
  for (const filePath of candidates) {
    const obj = readJsonObject(filePath);
    if (!obj) continue;
    for (const [key, val] of Object.entries(obj)) {
      if (val == null) continue;
      if (typeof val === "string" && !val.trim()) continue;
      if (typeof val === "object" && Object.keys(val as Record<string, unknown>).length === 0) {
        continue;
      }
      if (!seen.has(key)) {
        seen.add(key);
        providers.push(key);
      }
      if (
        /^opencode$/i.test(key) &&
        typeof val === "object" &&
        !Array.isArray(val) &&
        (val as { type?: string }).type === "oauth"
      ) {
        hasOfficialOAuth = true;
      }
    }
  }
  return { providers, hasOfficialOAuth };
}

export async function probeOpenCodeAuthStatus(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  let cliSucceeded = false;
  let providers: string[] = [];

  const listArgs = env.XDG_DATA_HOME?.trim()
    ? ["auth", "list", "--standalone"]
    : ["auth", "list"];
  try {
    const { stdout, stderr } = await execFileAsync(bin, listArgs, {
      env,
      shell: process.platform === "win32",
      timeout: 4000,
      windowsHide: true,
    });
    cliSucceeded = true;
    providers = parseOpenCodeAuthListOutput(`${stdout || ""}\n${stderr || ""}`);
  } catch {
    // Fallback to auth.json check below
  }

  const local = readOpenCodeLocalAuthEntries(homeDir, env);
  for (const name of local.providers) {
    if (!providers.includes(name)) providers.push(name);
  }

  if (local.hasOfficialOAuth) {
    const preview = providers.slice(0, 3).join("、");
    const suffix = providers.length > 3 ? ` 等 ${providers.length} 项` : "";
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authDetail: `已登录 OpenCode 官方账号（凭证：${preview}${suffix}）`,
    };
  }

  if (providers.length > 0) {
    const preview = providers.slice(0, 3).join("、");
    const suffix = providers.length > 3 ? ` 等 ${providers.length} 项` : "";
    return {
      authStatus: "configured",
      authLabel: "已配置凭证",
      authDetail: `已配置供应商凭证：${preview}${suffix}`,
    };
  }

  if (cliSucceeded) {
    return {
      authStatus: "unauthenticated",
      authLabel: "未登录",
      authDetail: "尚未配置供应商凭证",
    };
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
      return { authStatus: "authenticated", authLabel: "已登录", authDetail: "官方账号已登录" };
    }
    if (/not\s+(logged|signed)\s+in|unauthenticated/i.test(text)) {
      return { authStatus: "unauthenticated", authLabel: "未登录", authDetail: "尚未登录" };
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
      authStatus: "configured",
      authLabel: "已配置凭证",
      authDetail: `已配置供应商凭证：${preview}${keys.length > 3 ? ` 等 ${keys.length} 项` : ""}`,
    };
  }
  if (env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authDetail: "已检测到环境变量 API Key",
    };
  }
  return { authStatus: "unknown" };
}
