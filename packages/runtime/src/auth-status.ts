import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execCli } from "./shared/process.js";
import { readPiLocalAccountSummary } from "./adapters/pi-models.js";
import type { RuntimeAuthStatus } from "@haoagent/shared";

export interface RuntimeAuthProbeResult {
  authStatus: RuntimeAuthStatus;
  authLabel?: string;
  /** Structured locale key for the label (rendered by web-ui before `authLabel`). */
  authLabelCode?: string;
  authDetail?: string;
  /** Structured locale key + params for the detail (rendered by web-ui before `authDetail`). */
  authDetailCode?: string;
  authDetailParams?: Record<string, string | number>;
  /** Optional structured suffix locale key appended to `authDetail` (e.g. built-in free models). */
  authDetailSuffixCode?: string;
}

/** Stable locale keys shared with the web-ui `errors.json` locale files (`runtime.auth.*`). */
export const AuthLabelCodes = {
  signedIn: "runtime.auth.signedIn",
  signedInWith: "runtime.auth.signedInWith",
  signedOut: "runtime.auth.signedOut",
  customApi: "runtime.auth.customApi",
  apiKey: "runtime.auth.apiKey",
  credentialsConfigured: "runtime.auth.credentialsConfigured",
  free: "runtime.auth.free",
} as const;

export const AuthDetailCodes = {
  officialSignedInWith: "runtime.auth.detail.officialSignedInWith",
  officialSignedIn: "runtime.auth.detail.officialSignedIn",
  officialLocalCreds: "runtime.auth.detail.officialLocalCreds",
  officialLocalAuthJson: "runtime.auth.detail.officialLocalAuthJson",
  signedOut: "runtime.auth.detail.signedOut",
  anthropicApiKey: "runtime.auth.detail.anthropicApiKey",
  authTokenApiKey: "runtime.auth.detail.authTokenApiKey",
  apiKeyToken: "runtime.auth.detail.apiKeyToken",
  thirdParty: "runtime.auth.detail.thirdParty",
  customProvider: "runtime.auth.detail.customProvider",
  customProviderWithHost: "runtime.auth.detail.customProviderWithHost",
  openaiApiKey: "runtime.auth.detail.openaiApiKey",
  openaiApiKeyWithSuffix: "runtime.auth.detail.openaiApiKeyWithSuffix",
  openaiApiKeyAuthJson: "runtime.auth.detail.openaiApiKeyAuthJson",
  envOpenaiApiKey: "runtime.auth.detail.envOpenaiApiKey",
  signedInOpenCodeWith: "runtime.auth.detail.signedInOpenCodeWith",
  signedInOpenCodeWithProviders: "runtime.auth.detail.signedInOpenCodeWithProviders",
  signedInOpenCodeWithProvidersMore: "runtime.auth.detail.signedInOpenCodeWithProvidersMore",
  providersConfigured: "runtime.auth.detail.providersConfigured",
  providersConfiguredMore: "runtime.auth.detail.providersConfiguredMore",
  configuredPreview: "runtime.auth.detail.configuredPreview",
  configuredPreviewMore: "runtime.auth.detail.configuredPreviewMore",
  envApiKey: "runtime.auth.detail.envApiKey",
  envApiKeyNames: "runtime.auth.detail.envApiKeyNames",
  envApiKeyNamesMore: "runtime.auth.detail.envApiKeyNamesMore",
  piModelsConfigured: "runtime.auth.detail.piModelsConfigured",
  noCredentials: "runtime.auth.detail.noCredentials",
  openCodeFreeOnly: "runtime.auth.detail.openCodeFreeOnly",
  withBuiltInFreeModels: "runtime.auth.detail.withBuiltInFreeModels",
} as const;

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

/** Reusable configured-via-custom-endpoint result (legacy strings kept for old clients). */
function thirdPartyConfigured(customHost: string | null): RuntimeAuthProbeResult {
  return {
    authStatus: "configured",
    authLabel: "自定义接口",
    authLabelCode: AuthLabelCodes.customApi,
    authDetail: `第三方接口（${customHost}），非官方账号`,
    authDetailCode: AuthDetailCodes.thirdParty,
    authDetailParams: { host: customHost ?? "" },
  };
}

function apiKeyTokenConfigured(): RuntimeAuthProbeResult {
  return {
    authStatus: "configured",
    authLabel: "API Key",
    authLabelCode: AuthLabelCodes.apiKey,
    authDetail: "已配置 API Key / Token",
    authDetailCode: AuthDetailCodes.apiKeyToken,
  };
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
          authLabelCode: AuthLabelCodes.apiKey,
          authDetail: "已配置 Anthropic API Key",
          authDetailCode: AuthDetailCodes.anthropicApiKey,
        };
      }
      const tag = parsed.email || parsed.authMethod || parsed.apiProvider;
      return tag
        ? {
            authStatus: "authenticated",
            authLabel: "已登录",
            authLabelCode: AuthLabelCodes.signedIn,
            authDetail: `官方账号已登录（${tag}）`,
            authDetailCode: AuthDetailCodes.officialSignedInWith,
            authDetailParams: { account: tag },
          }
        : {
            authStatus: "authenticated",
            authLabel: "已登录",
            authLabelCode: AuthLabelCodes.signedIn,
            authDetail: "官方账号已登录",
            authDetailCode: AuthDetailCodes.officialSignedIn,
          };
    }
    if (parsed.loggedIn === false) {
      return {
        authStatus: "unauthenticated",
        authLabel: "未登录",
        authLabelCode: AuthLabelCodes.signedOut,
        authDetail: "尚未登录",
        authDetailCode: AuthDetailCodes.signedOut,
      };
    }
  } catch {
    if (/logged\s+in/i.test(cleaned) && !/not\s+logged\s+in/i.test(cleaned)) {
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: AuthLabelCodes.signedIn,
        authDetail: "官方账号已登录",
        authDetailCode: AuthDetailCodes.officialSignedIn,
      };
    }
    if (/not\s+logged\s+in|logged\s+out/i.test(cleaned)) {
      return {
        authStatus: "unauthenticated",
        authLabel: "未登录",
        authLabelCode: AuthLabelCodes.signedOut,
        authDetail: "尚未登录",
        authDetailCode: AuthDetailCodes.signedOut,
      };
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
    return thirdPartyConfigured(customHost);
  }

  try {
    const { stdout, stderr } = await execCli(executable, ["auth", "status"], {
      env,
      timeout: 3500,
    });
    const rawOut = stdout || stderr;
    const parsed = parseClaudeAuthStatusOutput(rawOut);
    if (parsed?.authStatus === "authenticated") {
      if (hasCustomBaseUrl) {
        return thirdPartyConfigured(customHost);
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
          authLabelCode: AuthLabelCodes.apiKey,
          authDetail: "已配置认证 Token / API Key（非官方 OAuth 登录）",
          authDetailCode: AuthDetailCodes.authTokenApiKey,
        };
      }
      return parsed;
    }
    if (parsed?.authStatus === "configured") {
      if (hasCustomBaseUrl) {
        return thirdPartyConfigured(customHost);
      }
      return parsed;
    }
    if (parsed?.authStatus === "unauthenticated") {
      if (effectiveApiKey || effectiveAuthToken) {
        return apiKeyTokenConfigured();
      }
      return parsed;
    }
  } catch {
    // Older Claude CLI without `auth status`
  }

  if (effectiveApiKey || effectiveAuthToken) {
    return apiKeyTokenConfigured();
  }
  if (hasCustomBaseUrl && hasLocalOAuthCreds) {
    return thirdPartyConfigured(customHost);
  }
  if (hasLocalOAuthCreds) {
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: AuthLabelCodes.signedIn,
      authDetail: "已检测到官方本地登录凭证",
      authDetailCode: AuthDetailCodes.officialLocalCreds,
    };
  }
  return { authStatus: "unknown" };
}

export interface CodexCustomProviderInfo {
  provider: string;
  baseUrl?: string;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const raw = Buffer.from(parts[1].replace(/[\r\n]/g, ""), "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatCodexPlanLabel(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower.includes("enterprise")) return "Enterprise";
  if (lower.includes("team")) return "Team";
  if (lower.includes("max")) return "Max";
  if (lower.includes("pro")) return "Pro";
  if (lower.includes("plus")) return "Plus";
  if (lower.includes("free")) return "Free";
  return raw;
}

function extractCodexAuthIdentity(rawAuth: Record<string, unknown> | null): {
  email: string | null;
  planLabel: string | null;
} {
  const tokens = rawAuth?.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
    return { email: null, planLabel: null };
  }
  const tokenObj = tokens as Record<string, unknown>;
  const idToken =
    typeof tokenObj.id_token === "string" && tokenObj.id_token.trim()
      ? tokenObj.id_token.trim()
      : typeof tokenObj.idToken === "string" && tokenObj.idToken.trim()
        ? tokenObj.idToken.trim()
        : null;
  const jwt = idToken ? decodeJwtPayload(idToken) : null;
  if (!jwt) return { email: null, planLabel: null };

  const authClaim =
    jwt["https://api.openai.com/auth"] &&
    typeof jwt["https://api.openai.com/auth"] === "object" &&
    !Array.isArray(jwt["https://api.openai.com/auth"])
      ? (jwt["https://api.openai.com/auth"] as Record<string, unknown>)
      : null;
  const profileClaim =
    jwt["https://api.openai.com/profile"] &&
    typeof jwt["https://api.openai.com/profile"] === "object" &&
    !Array.isArray(jwt["https://api.openai.com/profile"])
      ? (jwt["https://api.openai.com/profile"] as Record<string, unknown>)
      : null;

  const getStr = (obj: Record<string, unknown> | null, key: string): string | null => {
    const val = obj?.[key];
    return typeof val === "string" && val.trim() ? val.trim() : null;
  };

  const email = getStr(jwt, "email") ?? getStr(profileClaim, "email");
  const workspaceName =
    getStr(authClaim, "workspace_name") ?? getStr(profileClaim, "workspace_name");
  const planLabel = workspaceName || formatCodexPlanLabel(getStr(authClaim, "chatgpt_plan_type"));
  return { email, planLabel };
}

function parseTomlStringValue(line: string, key: string): string | undefined {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')\\s*(?:#.*)?$`).exec(line);
  if (!m) return undefined;
  const value = (m[1] ?? m[2]).trim();
  return value || undefined;
}

function parseTomlBoolValue(line: string, key: string): boolean | undefined {
  const m = new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\s*(?:#.*)?$`).exec(line);
  if (!m) return undefined;
  return m[1] === "true";
}

/** Reads connection fields for local use. Bearer token values must stay server-side. */
export function parseCodexProviderSettings(tomlContent: string) {
  const lines = tomlContent.split(/\r?\n/);

  let provider: string | undefined;
  let topLevelOpenAiBaseUrl: string | undefined;
  let model: string | undefined;
  for (const line of lines) {
    if (/^\s*\[/.test(line)) break;
    if (/^\s*(?:#|$)/.test(line)) continue;
    model ??= parseTomlStringValue(line, "model");
    if (provider === undefined) {
      const parsed = parseTomlStringValue(line, "model_provider");
      if (parsed !== undefined) {
        provider = parsed;
        continue;
      }
    }
    if (topLevelOpenAiBaseUrl === undefined) {
      const parsedOpenAiBase = parseTomlStringValue(line, "openai_base_url");
      if (parsedOpenAiBase !== undefined) {
        topLevelOpenAiBaseUrl = parsedOpenAiBase;
      }
    }
  }
  if (!provider || provider === "openai") return { provider: "openai", baseUrl: topLevelOpenAiBaseUrl, model };

  const escaped = provider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isBareKey = /^[A-Za-z0-9_-]+$/.test(provider);
  const keyPattern = isBareKey
    ? `(?:"${escaped}"|'${escaped}'|${escaped})`
    : `(?:"${escaped}"|'${escaped}')`;
  const headerRe = new RegExp(`^\\s*\\[\\s*model_providers\\s*\\.\\s*${keyPattern}\\s*\\]\\s*(?:#.*)?$`);

  let sectionStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headerRe.test(lines[i])) {
      sectionStart = i + 1;
      break;
    }
  }
  if (sectionStart < 0) return null;

  let baseUrl: string | undefined;
  let envKey: string | undefined;
  let experimentalBearerToken: string | undefined;
  let requiresOpenAiAuth: boolean | undefined;
  let wireApi: string | undefined;

  for (let i = sectionStart; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\[/.test(line)) break;
    wireApi ??= parseTomlStringValue(line, "wire_api");
    if (/^\s*(?:#|$)/.test(line)) continue;
    const parsedBaseUrl = parseTomlStringValue(line, "base_url");
    if (parsedBaseUrl !== undefined) {
      baseUrl = parsedBaseUrl;
      continue;
    }
    const parsedEnvKey = parseTomlStringValue(line, "env_key");
    if (parsedEnvKey !== undefined) {
      envKey = parsedEnvKey;
      continue;
    }
    const parsedBearer = parseTomlStringValue(line, "experimental_bearer_token");
    if (parsedBearer !== undefined) {
      experimentalBearerToken = parsedBearer;
      continue;
    }
    const parsedReqAuth = parseTomlBoolValue(line, "requires_openai_auth");
    if (parsedReqAuth !== undefined) {
      requiresOpenAiAuth = parsedReqAuth;
    }
  }

  // Codex desktop writes a `[model_providers.custom]` wrapper with `requires_openai_auth = true`
  // and no endpoint/key override; that still authenticates via official OpenAI OAuth.
  if (
    requiresOpenAiAuth === true &&
    !baseUrl &&
    !envKey &&
    !experimentalBearerToken &&
    !topLevelOpenAiBaseUrl
  ) {
    return null;
  }

  return {
    provider,
    baseUrl: baseUrl ?? (requiresOpenAiAuth === true ? topLevelOpenAiBaseUrl : undefined),
    model,
    wireApi,
    envKey,
    experimentalBearerToken,
    requiresOpenAiAuth,
  };
}

export function parseCodexCustomProviderInfo(tomlContent: string): CodexCustomProviderInfo | null {
  const settings = parseCodexProviderSettings(tomlContent);
  if (!settings || settings.provider === "openai") return null;
  return { provider: settings.provider, baseUrl: settings.baseUrl };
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
          authLabelCode: AuthLabelCodes.customApi,
          authDetail: host
            ? `自定义供应商（${customInfo.provider} · ${host}）`
            : `自定义供应商（${customInfo.provider}）`,
          authDetailCode: host
            ? AuthDetailCodes.customProviderWithHost
            : AuthDetailCodes.customProvider,
          authDetailParams: host
            ? { provider: customInfo.provider, host }
            : { provider: customInfo.provider },
        };
      }
    }
  } catch {
    // ignore malformed config
  }

  try {
    const { stdout, stderr } = await execCli(bin, ["login", "status"], {
      env,
      timeout: 3500,
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    if (/logged\s+in/i.test(text) && !/not\s+logged\s+in/i.test(text)) {
      const firstLine = text.split(/\r?\n/)[0]?.trim();
      if (/api\s*key/i.test(text)) {
        return {
          authStatus: "configured",
          authLabel: "API Key",
          authLabelCode: AuthLabelCodes.apiKey,
          authDetail: firstLine || "已配置 OpenAI API Key",
          ...(firstLine
            ? {}
            : { authDetailCode: AuthDetailCodes.openaiApiKey }),
        };
      }
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: AuthLabelCodes.signedIn,
        authDetail: firstLine || "官方账号已登录",
        ...(firstLine
          ? {}
          : { authDetailCode: AuthDetailCodes.officialSignedIn }),
      };
    }
  } catch {
    // `codex login status` exits non-zero when not logged in via official OAuth
  }

  const authFilePath = path.join(codexDir, "auth.json");
  const rawAuth = readJsonObject(authFilePath);
  const rawTokens = rawAuth?.tokens;
  const hasTokens =
    Boolean(rawTokens && typeof rawTokens === "object" && !Array.isArray(rawTokens)) &&
    Object.keys(rawTokens as Record<string, unknown>).length > 0;
  if (hasTokens) {
    const identity = extractCodexAuthIdentity(rawAuth);
    const accountTag = [identity.email, identity.planLabel].filter(Boolean).join(" · ");
    if (accountTag) {
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: AuthLabelCodes.signedIn,
        authDetail: `官方账号已登录（${accountTag}）`,
        authDetailCode: AuthDetailCodes.officialSignedInWith,
        authDetailParams: { account: accountTag },
      };
    }
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: AuthLabelCodes.signedIn,
      authDetail: "已检测到官方本地凭证（auth.json）",
      authDetailCode: AuthDetailCodes.officialLocalAuthJson,
    };
  }
  if (typeof rawAuth?.OPENAI_API_KEY === "string" && rawAuth.OPENAI_API_KEY.trim()) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authLabelCode: AuthLabelCodes.apiKey,
      authDetail: "已配置 API Key（auth.json）",
      authDetailCode: AuthDetailCodes.openaiApiKeyAuthJson,
    };
  }

  if (env.OPENAI_API_KEY?.trim()) {
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authLabelCode: AuthLabelCodes.apiKey,
      authDetail: "已配置环境变量 OPENAI_API_KEY",
      authDetailCode: AuthDetailCodes.envOpenaiApiKey,
    };
  }

  return {
    authStatus: "unauthenticated",
    authLabel: "未登录",
    authLabelCode: AuthLabelCodes.signedOut,
    authDetail: "尚未登录",
    authDetailCode: AuthDetailCodes.signedOut,
  };
}

export interface OpenCodeLocalAuthSnapshot {
  providers: string[];
  hasOfficialOAuth: boolean;
  email: string | null;
  providerAccountId: string | null;
}

interface ParsedOpenCodeAuthList {
  providers: string[];
  hasOfficialOAuth: boolean;
  email: string | null;
}

export function parseOpenCodeAuthListDetails(raw: string): ParsedOpenCodeAuthList {
  const providers: string[] = [];
  const seenLower = new Set<string>();
  let hasOfficialOAuth = false;
  let email: string | null = null;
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
    // or "OpenCode   user@example.com   stored" or clack-style "Anthropic oauth" / "OpenAI api"
    const cols = cleaned.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const name = cols[0];
      const lower = name.toLowerCase();
      if (name && !seenLower.has(lower)) {
        seenLower.add(lower);
        providers.push(name);
      }
      if (/^opencode$/i.test(name)) {
        const labelCol = cols[1] ?? "";
        const sourceCol = cols[2] ?? "";
        const looksLikeEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(labelCol);
        const isOAuth = /\boauth\b/i.test(labelCol) || /\boauth\b/i.test(sourceCol);
        if (looksLikeEmail || isOAuth) {
          hasOfficialOAuth = true;
          if (!email && looksLikeEmail) {
            email = labelCol;
          }
        }
      }
      continue;
    }

    const tokenMatch = cleaned.match(/^([A-Za-z0-9._-]+)\s+(oauth|api|stored|environment|env)\b/i);
    if (tokenMatch?.[1]) {
      const name = tokenMatch[1];
      const kind = tokenMatch[2] ?? "";
      const lower = name.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        providers.push(name);
      }
      if (/^opencode$/i.test(name) && /^oauth$/i.test(kind)) {
        hasOfficialOAuth = true;
      }
    }
  }

  return { providers, hasOfficialOAuth, email };
}

export function parseOpenCodeAuthListOutput(raw: string): string[] {
  return parseOpenCodeAuthListDetails(raw).providers;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function extractOpenCodeOAuthIdentity(
  value: unknown,
  fallbackLabel?: unknown
): { email: string | null; providerAccountId: string | null } {
  let email: string | null = null;
  let providerAccountId: string | null = null;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const meta =
      obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)
        ? (obj.metadata as Record<string, unknown>)
        : null;
    email = asNonEmptyString(meta?.email) ?? asNonEmptyString(obj.email);
    providerAccountId =
      asNonEmptyString(meta?.accountID) ??
      asNonEmptyString(meta?.accountId) ??
      asNonEmptyString(obj.accountID) ??
      asNonEmptyString(obj.accountId);
  }
  if (!email) {
    const labelStr = asNonEmptyString(fallbackLabel);
    if (labelStr && labelStr.includes("@")) {
      email = labelStr;
    }
  }
  return { email, providerAccountId };
}

function mergeOpenCodeSnapshots(snapshots: OpenCodeLocalAuthSnapshot[]): OpenCodeLocalAuthSnapshot {
  const providers: string[] = [];
  const seenLower = new Set<string>();
  let hasOfficialOAuth = false;
  let email: string | null = null;
  let providerAccountId: string | null = null;

  for (const snap of snapshots) {
    for (const p of snap.providers) {
      const lower = p.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        providers.push(p);
      }
    }
    if (snap.hasOfficialOAuth) hasOfficialOAuth = true;
    if (!email && snap.email) email = snap.email;
    if (!providerAccountId && snap.providerAccountId) {
      providerAccountId = snap.providerAccountId;
    }
  }

  return { providers, hasOfficialOAuth, email, providerAccountId };
}

function readOpenCodeDbAuthEntries(dbPath: string): OpenCodeLocalAuthSnapshot {
  const empty: OpenCodeLocalAuthSnapshot = {
    providers: [],
    hasOfficialOAuth: false,
    email: null,
    providerAccountId: null,
  };
  if (!fs.existsSync(dbPath)) return empty;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const providers: string[] = [];
    const seenLower = new Set<string>();
    let hasOfficialOAuth = false;
    let email: string | null = null;
    let providerAccountId: string | null = null;

    // OpenCode v2 stores active integrations & OAuth credentials in `credential` (active = 1).
    try {
      const rows = db
        .prepare(
          "SELECT integration_id, label, value FROM credential WHERE active = 1 ORDER BY time_updated DESC"
        )
        .all() as Array<{ integration_id?: unknown; label?: unknown; value?: unknown }>;

      for (const row of rows) {
        const integrationId = asNonEmptyString(row.integration_id);
        if (!integrationId) continue;

        let parsedVal: unknown = null;
        if (typeof row.value === "string") {
          const trimmed = row.value.trim();
          if (!trimmed) continue;
          try {
            parsedVal = JSON.parse(trimmed);
          } catch {
            parsedVal = trimmed;
          }
        } else if (row.value != null) {
          parsedVal = row.value;
        }
        if (parsedVal == null) continue;
        if (typeof parsedVal === "string" && !parsedVal.trim()) continue;
        if (
          typeof parsedVal === "object" &&
          !Array.isArray(parsedVal) &&
          Object.keys(parsedVal as Record<string, unknown>).length === 0
        ) {
          continue;
        }

        const lower = integrationId.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          providers.push(integrationId);
        }

        if (/^opencode$/i.test(integrationId) && typeof parsedVal === "object" && !Array.isArray(parsedVal)) {
          const valObj = parsedVal as Record<string, unknown>;
          const isOAuth =
            valObj.type === "oauth" ||
            Boolean(asNonEmptyString(valObj.access) || asNonEmptyString(valObj.refresh));
          if (isOAuth) {
            hasOfficialOAuth = true;
            const identity = extractOpenCodeOAuthIdentity(valObj, row.label);
            if (!email && identity.email) email = identity.email;
            if (!providerAccountId && identity.providerAccountId) {
              providerAccountId = identity.providerAccountId;
            }
          }
        }
      }
    } catch {
      // Table `credential` may not exist in older v2 databases.
    }

    // Fallback for earlier OpenCode v2 schemas (`control_account`).
    if (!hasOfficialOAuth) {
      try {
        const row = db
          .prepare(
            "SELECT email, access_token, refresh_token FROM control_account WHERE active = 1 ORDER BY time_updated DESC LIMIT 1"
          )
          .get() as { email?: unknown; access_token?: unknown; refresh_token?: unknown } | undefined;
        if (row && (asNonEmptyString(row.access_token) || asNonEmptyString(row.refresh_token))) {
          hasOfficialOAuth = true;
          if (!seenLower.has("opencode")) {
            seenLower.add("opencode");
            providers.push("opencode");
          }
          if (!email) email = asNonEmptyString(row.email);
        }
      } catch {
        // Ignore if table does not exist.
      }
    }

    return { providers, hasOfficialOAuth, email, providerAccountId };
  } catch {
    return empty;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

function readOpenCodeAuthJsonEntries(filePath: string): OpenCodeLocalAuthSnapshot {
  const obj = readJsonObject(filePath);
  if (!obj) {
    return { providers: [], hasOfficialOAuth: false, email: null, providerAccountId: null };
  }
  const providers: string[] = [];
  const seenLower = new Set<string>();
  let hasOfficialOAuth = false;
  let email: string | null = null;
  let providerAccountId: string | null = null;

  for (const [key, val] of Object.entries(obj)) {
    if (val == null) continue;
    if (typeof val === "string" && !val.trim()) continue;
    if (typeof val === "object" && Object.keys(val as Record<string, unknown>).length === 0) {
      continue;
    }
    const lower = key.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      providers.push(key);
    }
    if (
      /^opencode$/i.test(key) &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      (val as { type?: string }).type === "oauth"
    ) {
      hasOfficialOAuth = true;
      const identity = extractOpenCodeOAuthIdentity(val);
      if (!email && identity.email) email = identity.email;
      if (!providerAccountId && identity.providerAccountId) {
        providerAccountId = identity.providerAccountId;
      }
    }
  }
  return { providers, hasOfficialOAuth, email, providerAccountId };
}

export function readOpenCodeDataDirAuth(dataDir: string): OpenCodeLocalAuthSnapshot {
  return mergeOpenCodeSnapshots([
    readOpenCodeDbAuthEntries(path.join(dataDir, "opencode.db")),
    readOpenCodeAuthJsonEntries(path.join(dataDir, "auth.json")),
  ]);
}

export function readOpenCodeLocalAuthEntries(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): OpenCodeLocalAuthSnapshot {
  const xdgOverride = env.XDG_DATA_HOME?.trim();
  const dataDirs = xdgOverride
    ? [path.join(xdgOverride, "opencode")]
    : [
        path.join(homeDir, ".local", "share", "opencode"),
        env.APPDATA ? path.join(env.APPDATA, "opencode") : "",
      ].filter(Boolean);

  return mergeOpenCodeSnapshots(dataDirs.map((dir) => readOpenCodeDataDirAuth(dir)));
}

export async function probeOpenCodeAuthStatus(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir()
): Promise<RuntimeAuthProbeResult> {
  let cliSucceeded = false;
  let cliParsed: ParsedOpenCodeAuthList = {
    providers: [],
    hasOfficialOAuth: false,
    email: null,
  };

  const listArgs = env.XDG_DATA_HOME?.trim()
    ? ["auth", "list", "--standalone"]
    : ["auth", "list"];
  try {
    const { stdout, stderr } = await execCli(bin, listArgs, {
      env,
      timeout: 4000,
    });
    cliSucceeded = true;
    cliParsed = parseOpenCodeAuthListDetails(`${stdout || ""}\n${stderr || ""}`);
  } catch {
    // Fallback to local SQLite/auth.json check below
  }

  const local = readOpenCodeLocalAuthEntries(homeDir, env);
  const providers: string[] = [];
  const seenLower = new Set<string>();
  for (const name of [...cliParsed.providers, ...local.providers]) {
    const lower = name.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      providers.push(name);
    }
  }
  const hasOfficialOAuth = local.hasOfficialOAuth || cliParsed.hasOfficialOAuth;
  const email = local.email ?? cliParsed.email;

  if (hasOfficialOAuth) {
    if (email) {
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: AuthLabelCodes.signedIn,
        authDetail: `已登录 OpenCode 官方账号（${email}）`,
        authDetailCode: AuthDetailCodes.signedInOpenCodeWith,
        authDetailParams: { account: email },
      };
    }
    const preview = providers.slice(0, 3).join("、");
    const hasMore = providers.length > 3;
    const suffix = hasMore ? ` 等 ${providers.length} 项` : "";
    return {
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: AuthLabelCodes.signedIn,
      authDetail: `已登录 OpenCode 官方账号（凭证：${preview}${suffix}）`,
      authDetailCode: hasMore
        ? AuthDetailCodes.signedInOpenCodeWithProvidersMore
        : AuthDetailCodes.signedInOpenCodeWithProviders,
      authDetailParams: hasMore
        ? { preview, count: providers.length }
        : { preview },
    };
  }

  if (providers.length > 0) {
    const preview = providers.slice(0, 3).join("、");
    const hasMore = providers.length > 3;
    const suffix = hasMore ? ` 等 ${providers.length} 项` : "";
    return {
      authStatus: "configured",
      authLabel: "已配置凭证",
      authLabelCode: AuthLabelCodes.credentialsConfigured,
      authDetail: `已配置供应商凭证：${preview}${suffix}`,
      authDetailCode: hasMore
        ? AuthDetailCodes.providersConfiguredMore
        : AuthDetailCodes.providersConfigured,
      authDetailParams: hasMore
        ? { preview, count: providers.length }
        : { preview },
    };
  }

  if (cliSucceeded) {
    return {
      authStatus: "unauthenticated",
      authLabel: "未登录",
      authLabelCode: AuthLabelCodes.signedOut,
      authDetail: "尚未配置供应商凭证",
      authDetailCode: AuthDetailCodes.noCredentials,
    };
  }
  return { authStatus: "unknown" };
}

const unsupportedAntigravityAuthBins = new Set<string>();
const UNSUPPORTED_AUTH_SUBCOMMAND_RE =
  /unexpected\s+argument\s+["']?auth["']?|unknown\s+(?:sub)?command\s+["']?auth["']?|unrecognized\s+(?:sub)?command\s+["']?auth["']?/i;

function antigravityAuthCacheKey(bin: string): string {
  const trimmed = bin.trim();
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function clearAntigravityAuthProbeCache(): void {
  unsupportedAntigravityAuthBins.clear();
}

export async function probeAntigravityAuthStatus(
  bin: string,
  env?: NodeJS.ProcessEnv
): Promise<RuntimeAuthProbeResult> {
  const key = antigravityAuthCacheKey(bin);
  if (unsupportedAntigravityAuthBins.has(key)) {
    return { authStatus: "unknown" };
  }
  try {
    const { stdout, stderr } = await execCli(bin, ["auth", "status"], {
      timeout: 3500,
      ...(env ? { env } : {}),
    });
    const text = stripAnsi(`${stdout || ""}\n${stderr || ""}`).trim();
    if (UNSUPPORTED_AUTH_SUBCOMMAND_RE.test(text)) {
      unsupportedAntigravityAuthBins.add(key);
      return { authStatus: "unknown" };
    }
    if (/logged\s+in|authenticated|signed\s+in/i.test(text) && !/not\s+(logged|signed)\s+in/i.test(text)) {
      return {
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: AuthLabelCodes.signedIn,
        authDetail: "官方账号已登录",
        authDetailCode: AuthDetailCodes.officialSignedIn,
      };
    }
    if (/not\s+(logged|signed)\s+in|unauthenticated/i.test(text)) {
      return {
        authStatus: "unauthenticated",
        authLabel: "未登录",
        authLabelCode: AuthLabelCodes.signedOut,
        authDetail: "尚未登录",
        authDetailCode: AuthDetailCodes.signedOut,
      };
    }
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const text = stripAnsi(`${err?.stdout || ""}\n${err?.stderr || ""}\n${err?.message || ""}`);
    if (UNSUPPORTED_AUTH_SUBCOMMAND_RE.test(text)) {
      unsupportedAntigravityAuthBins.add(key);
    }
  }
  return { authStatus: "unknown" };
}

function piProvidersConfiguredResult(keys: string[]): RuntimeAuthProbeResult {
  const preview = keys.slice(0, 3).join("、");
  const hasMore = keys.length > 3;
  return {
    authStatus: "configured",
    authLabel: "已配置凭证",
    authLabelCode: AuthLabelCodes.credentialsConfigured,
    authDetail: `已配置供应商凭证：${preview}${hasMore ? ` 等 ${keys.length} 项` : ""}`,
    authDetailCode: hasMore
      ? AuthDetailCodes.providersConfiguredMore
      : AuthDetailCodes.providersConfigured,
    authDetailParams: hasMore
      ? { preview, count: keys.length }
      : { preview },
  };
}

export function probePiAuthStatus(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env
): RuntimeAuthProbeResult {
  const summary = readPiLocalAccountSummary({ homeDir, env });
  const keys = summary.authProviders;
  if (keys.length > 0) {
    return piProvidersConfiguredResult(keys);
  }
  // Pi's own explicit provider config (models.json inline credentials) takes priority over
  // ambient environment variables, matching what Pi itself will actually use.
  const inlineProviders = summary.modelCredentialProviders;
  if (inlineProviders.length > 0) {
    const defaultProvider = summary.defaultProvider;
    const defaultUsesInlineCredential =
      Boolean(defaultProvider) && inlineProviders.includes(defaultProvider!);
    if (
      defaultUsesInlineCredential &&
      summary.defaultProviderBaseUrl &&
      summary.defaultProviderIsCustomEndpoint
    ) {
      const baseUrl = summary.defaultProviderBaseUrl;
      return thirdPartyConfigured(extractHostLabel(baseUrl) || baseUrl);
    }
    return piProvidersConfiguredResult(inlineProviders);
  }
  if (summary.envApiKeys.length > 0) {
    const envPreview = summary.envApiKeys.slice(0, 3).join("、");
    const envCount = summary.envApiKeys.length;
    const hasMoreEnv = envCount > 3;
    return {
      authStatus: "configured",
      authLabel: "API Key",
      authLabelCode: AuthLabelCodes.apiKey,
      authDetail: hasMoreEnv
        ? `已检测到环境变量 API Key：${envPreview} 等 ${envCount} 项`
        : `已检测到环境变量 API Key：${envPreview}`,
      authDetailCode: hasMoreEnv
        ? AuthDetailCodes.envApiKeyNamesMore
        : AuthDetailCodes.envApiKeyNames,
      authDetailParams: hasMoreEnv
        ? { preview: envPreview, count: envCount }
        : { preview: envPreview },
    };
  }
  if (summary.modelCount > 0) {
    const catalogPreview = summary.catalogProviders.slice(0, 3).join("、");
    return {
      authStatus: "configured",
      authLabel: "已配置凭证",
      authLabelCode: AuthLabelCodes.credentialsConfigured,
      authDetail: `已配置本地模型：${catalogPreview}`,
      authDetailCode: AuthDetailCodes.piModelsConfigured,
      authDetailParams: { preview: catalogPreview },
    };
  }
  return { authStatus: "unknown" };
}
