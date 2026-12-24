import fs from "node:fs";
import path from "node:path";
import type {
  AiAccountProvider,
  AiCustomApiPublicConfig,
  AiCustomApiTestResult,
  ClaudeCustomAuthMode,
  CodexCustomWireApi,
  OpenCodeCustomProtocol,
} from "@haoagent/shared";

export const CUSTOM_API_FILE = "custom-api.json";
export const CUSTOM_CODEX_PROVIDER_ID = "haoagent_custom";
export const CUSTOM_OPENCODE_PROVIDER_ID = "haoagent_custom";
export const CUSTOM_OPENCODE_API_KEY_ENV = "HAOAGENT_OPENCODE_API_KEY";

export interface StoredCustomApiConfig {
  baseUrl: string;
  apiKey: string;
  defaultModel: string | null;
  claudeAuthMode?: ClaudeCustomAuthMode;
  codexWireApi?: CodexCustomWireApi;
  openCodeProtocol?: OpenCodeCustomProtocol;
  models?: string[];
}

export function normalizeCustomBaseUrl(raw: string): string {
  // Trailing-slash strip without regex: avoids polynomial backtracking
  // (CodeQL js/polynomial-redos) on inputs of repeated '/'.
  let out = raw.trim();
  while (out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

export function extractBaseUrlHost(raw: string): string {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "••••";
  const prefix = trimmed.startsWith("sk-") ? "sk-" : trimmed.slice(0, 3);
  const suffix = trimmed.slice(-4);
  return `${prefix}••••${suffix}`;
}

export function toPublicCustomApiConfig(
  provider: AiAccountProvider,
  stored: StoredCustomApiConfig
): AiCustomApiPublicConfig {
  return {
    baseUrl: stored.baseUrl,
    apiKeyMask: maskApiKey(stored.apiKey),
    hasApiKey: stored.apiKey.trim().length > 0,
    defaultModel: stored.defaultModel ?? null,
    ...(provider === "claude-sdk"
      ? { claudeAuthMode: stored.claudeAuthMode ?? "auth-token" }
      : {}),
    ...(provider === "codex-app"
      ? {
          codexWireApi: stored.codexWireApi ?? "responses",
          codexProviderId: CUSTOM_CODEX_PROVIDER_ID,
        }
      : {}),
    ...(provider === "opencode"
      ? {
          openCodeProtocol: stored.openCodeProtocol ?? "openai",
          openCodeProviderId: CUSTOM_OPENCODE_PROVIDER_ID,
          models: stored.models ?? [],
        }
      : {}),
  };
}

function writeSecretFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures on Windows filesystems
  }
}

function readJsonObj(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function customApiConfigPath(homeDir: string): string {
  return path.join(homeDir, CUSTOM_API_FILE);
}

export function readStoredCustomApiConfig(homeDir: string): StoredCustomApiConfig | null {
  const parsed = readJsonObj(customApiConfigPath(homeDir));
  if (!parsed) return null;
  const baseUrl = typeof parsed.baseUrl === "string" ? normalizeCustomBaseUrl(parsed.baseUrl) : "";
  const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
  if (!baseUrl) return null;
  const defaultModel =
    typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
      ? parsed.defaultModel.trim()
      : null;
  const claudeAuthMode =
    parsed.claudeAuthMode === "api-key" || parsed.claudeAuthMode === "auth-token"
      ? parsed.claudeAuthMode
      : undefined;
  const codexWireApi =
    parsed.codexWireApi === "chat" || parsed.codexWireApi === "responses"
      ? parsed.codexWireApi
      : undefined;
  const openCodeProtocol =
    parsed.openCodeProtocol === "anthropic" || parsed.openCodeProtocol === "openai"
      ? parsed.openCodeProtocol
      : undefined;
  const models = Array.isArray(parsed.models)
    ? parsed.models
        .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
        .map((m) => m.trim())
    : undefined;
  return {
    baseUrl,
    apiKey,
    defaultModel,
    claudeAuthMode,
    codexWireApi,
    openCodeProtocol,
    models,
  };
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

const STALE_CODEX_TOP_LEVEL_KEYS_RE =
  /^\s*(?:model_provider|model_catalog_json|model_reasoning_effort|plan_mode_reasoning_effort|model_reasoning_summary|openai_base_url|base_url)\s*=/;

/**
 * Generates or updates a Codex `config.toml` pointing at the managed custom provider table,
 * stripping relay-specific model/reasoning/provider settings while preserving unrelated sections
 * (e.g. MCP servers) if present.
 */
export function buildCodexCustomConfigToml(
  existingToml: string,
  config: StoredCustomApiConfig
): string {
  const providerId = CUSTOM_CODEX_PROVIDER_ID;
  const wireApi = config.codexWireApi ?? "responses";
  const lines = existingToml.replace(/\r\n/g, "\n").split("\n");

  // Drop existing top-level provider/model/reasoning overrides and all [model_providers.*] tables.
  const keptTopLevel: string[] = [];
  const keptSections: string[] = [];
  let currentSectionHeader: string | null = null;
  let currentSectionBody: string[] = [];

  const flushSection = () => {
    if (currentSectionHeader === null) return;
    const isAnyProviderTable = /^\s*\[model_providers(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(
      currentSectionHeader
    );
    if (!isAnyProviderTable) {
      keptSections.push(currentSectionHeader, ...currentSectionBody);
    }
    currentSectionHeader = null;
    currentSectionBody = [];
  };

  for (const line of lines) {
    if (/^\s*\[/.test(line)) {
      flushSection();
      currentSectionHeader = line;
      continue;
    }
    if (currentSectionHeader !== null) {
      currentSectionBody.push(line);
      continue;
    }
    if (STALE_CODEX_TOP_LEVEL_KEYS_RE.test(line)) continue;
    // Always drop the old top-level model: an explicit cleared defaultModel must not
    // leave a stale model id behind in config.toml.
    if (/^\s*model\s*=/.test(line)) continue;
    if (!line.trim() && keptTopLevel.length === 0) continue;
    keptTopLevel.push(line);
  }
  flushSection();

  while (keptTopLevel.length > 0 && !keptTopLevel[keptTopLevel.length - 1].trim()) {
    keptTopLevel.pop();
  }
  while (keptSections.length > 0 && !keptSections[keptSections.length - 1].trim()) {
    keptSections.pop();
  }

  const headerLines = [`model_provider = ${escapeTomlString(providerId)}`];
  if (config.defaultModel) {
    headerLines.push(`model = ${escapeTomlString(config.defaultModel)}`);
  }
  const providerTable = [
    `[model_providers.${providerId}]`,
    `name = ${escapeTomlString("Custom Relay")}`,
    `base_url = ${escapeTomlString(config.baseUrl)}`,
    `env_key = ${escapeTomlString("OPENAI_API_KEY")}`,
    `wire_api = ${escapeTomlString(wireApi)}`,
  ];

  const blocks: string[] = [
    [...headerLines, ...keptTopLevel].join("\n"),
    providerTable.join("\n"),
  ];
  if (keptSections.length > 0) {
    blocks.push(keptSections.join("\n"));
  }
  return `${blocks.join("\n\n")}\n`;
}

export function sanitizeCodexCustomConfigIfNeeded(
  homeDir: string,
  config: StoredCustomApiConfig
): boolean {
  const cfgPath = path.join(homeDir, "config.toml");
  if (!fs.existsSync(cfgPath)) return false;
  let existingToml = "";
  try {
    existingToml = fs.readFileSync(cfgPath, "utf8");
  } catch {
    return false;
  }
  const nextToml = buildCodexCustomConfigToml(existingToml, config);
  if (nextToml === existingToml.replace(/\r\n/g, "\n")) return false;
  writeSecretFile(cfgPath, nextToml);
  return true;
}

const STALE_CLAUDE_TOP_LEVEL_KEYS = ["model", "effortLevel", "modelPicker"] as const;
const STALE_CLAUDE_ENV_KEYS = [
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_CUSTOM_MODEL_OPTION",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME",
  "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION",
] as const;

export function buildClaudeCustomSettings(
  existing: Record<string, unknown>,
  config: StoredCustomApiConfig
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...existing };
  for (const key of STALE_CLAUDE_TOP_LEVEL_KEYS) {
    delete next[key];
  }
  const existingEnv =
    existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
      ? { ...(existing.env as Record<string, unknown>) }
      : {};
  for (const key of STALE_CLAUDE_ENV_KEYS) {
    delete existingEnv[key];
  }
  existingEnv.ANTHROPIC_BASE_URL = config.baseUrl;
  if ((config.claudeAuthMode ?? "auth-token") === "api-key") {
    existingEnv.ANTHROPIC_API_KEY = config.apiKey;
    delete existingEnv.ANTHROPIC_AUTH_TOKEN;
  } else {
    existingEnv.ANTHROPIC_AUTH_TOKEN = config.apiKey;
    delete existingEnv.ANTHROPIC_API_KEY;
  }
  if (config.defaultModel) {
    existingEnv.ANTHROPIC_MODEL = config.defaultModel;
  } else {
    delete existingEnv.ANTHROPIC_MODEL;
  }
  next.env = existingEnv;
  return next;
}

export function sanitizeClaudeCustomSettingsIfNeeded(
  homeDir: string,
  config: StoredCustomApiConfig
): boolean {
  const settingsPath = path.join(homeDir, "settings.json");
  if (!fs.existsSync(settingsPath)) return false;
  let existingText = "";
  let existing: Record<string, unknown> | null = null;
  try {
    existingText = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(existingText) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    return false;
  }
  if (!existing) return false;
  const next = buildClaudeCustomSettings(existing, config);
  const nextText = JSON.stringify(next, null, 2);
  if (nextText === existingText.trim()) return false;
  writeSecretFile(settingsPath, nextText);
  return true;
}

/**
 * Persists custom API credentials & generates CLI-native configuration files inside `homeDir`.
 */
export function writeCustomApiAccountFiles(
  provider: AiAccountProvider,
  homeDir: string,
  displayName: string,
  config: StoredCustomApiConfig
): void {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  writeSecretFile(customApiConfigPath(homeDir), JSON.stringify(config, null, 2));

  if (provider === "claude-sdk") {
    const settingsPath = path.join(homeDir, "settings.json");
    const existing = readJsonObj(settingsPath) ?? {};
    const next = buildClaudeCustomSettings(existing, config);
    writeSecretFile(settingsPath, JSON.stringify(next, null, 2));
    return;
  }

  if (provider === "codex-app") {
    const cfgPath = path.join(homeDir, "config.toml");
    const existingToml = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, "utf8") : "";
    const nextToml = buildCodexCustomConfigToml(existingToml, config);
    writeSecretFile(cfgPath, nextToml);
    // Keep auth.json aligned for tools that check OPENAI_API_KEY directly.
    writeSecretFile(
      path.join(homeDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: config.apiKey }, null, 2)
    );
    return;
  }

  if (provider === "opencode") {
    const protocol: OpenCodeCustomProtocol = config.openCodeProtocol ?? "openai";
    const npmPkg = protocol === "anthropic" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible";
    const modelIds = new Set<string>();
    if (config.defaultModel) modelIds.add(config.defaultModel);
    for (const m of config.models ?? []) {
      const trimmed = m.trim();
      if (trimmed) modelIds.add(trimmed);
    }
    const modelsMap: Record<string, { name: string }> = {};
    for (const id of modelIds) {
      modelsMap[id] = { name: id };
    }
    const openCodeConfig: Record<string, unknown> = {
      $schema: "https://opencode.ai/config.json",
      ...(config.defaultModel
        ? { model: `${CUSTOM_OPENCODE_PROVIDER_ID}/${config.defaultModel}` }
        : {}),
      provider: {
        [CUSTOM_OPENCODE_PROVIDER_ID]: {
          npm: npmPkg,
          name: displayName || "Custom API",
          options: {
            baseURL: config.baseUrl,
            apiKey: `{env:${CUSTOM_OPENCODE_API_KEY_ENV}}`,
          },
          models: modelsMap,
        },
      },
    };
    writeSecretFile(
      path.join(homeDir, "config", "opencode", "opencode.json"),
      JSON.stringify(openCodeConfig, null, 2)
    );
    writeSecretFile(
      path.join(homeDir, "data", "opencode", "auth.json"),
      JSON.stringify(
        {
          [CUSTOM_OPENCODE_PROVIDER_ID]: {
            type: "api",
            key: config.apiKey,
          },
        },
        null,
        2
      )
    );
  }
}

export function buildCustomApiLaunchEnv(
  provider: AiAccountProvider,
  homeDir: string,
  config: StoredCustomApiConfig
): Record<string, string> {
  if (provider === "claude-sdk") {
    const authMode: ClaudeCustomAuthMode = config.claudeAuthMode ?? "auth-token";
    const modelOverride = config.defaultModel ?? "";
    return {
      CLAUDE_CONFIG_DIR: homeDir,
      ANTHROPIC_BASE_URL: config.baseUrl,
      ANTHROPIC_AUTH_TOKEN: authMode === "auth-token" ? config.apiKey : "",
      ANTHROPIC_API_KEY: authMode === "api-key" ? config.apiKey : "",
      // Prevent host/system router model mappings (e.g. group/wb-*) from leaking into custom relays.
      ANTHROPIC_DEFAULT_SONNET_MODEL: modelOverride,
      ANTHROPIC_DEFAULT_OPUS_MODEL: modelOverride,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: modelOverride,
      ANTHROPIC_SMALL_FAST_MODEL: modelOverride,
      ...(config.defaultModel ? { ANTHROPIC_MODEL: config.defaultModel } : {}),
    };
  }
  if (provider === "codex-app") {
    return {
      CODEX_HOME: homeDir,
      OPENAI_API_KEY: config.apiKey,
      OPENAI_BASE_URL: config.baseUrl,
    };
  }
  if (provider === "opencode") {
    return {
      XDG_DATA_HOME: path.join(homeDir, "data"),
      XDG_STATE_HOME: path.join(homeDir, "state"),
      XDG_CONFIG_HOME: path.join(homeDir, "config"),
      OPENCODE_DB: "opencode.db",
      OPENCODE_AUTH_CONTENT: "",
      [CUSTOM_OPENCODE_API_KEY_ENV]: config.apiKey,
    };
  }
  return {};
}

export function buildModelsProbeEndpoint(baseUrl: string): string {
  const normalized = normalizeCustomBaseUrl(baseUrl);
  // Avoid duplicating /v1 when the user already supplied .../v1, .../v1beta, .../api/v1, etc.
  if (/\/v\d+(?:beta|alpha)?$/i.test(normalized)) {
    return `${normalized}/models`;
  }
  return `${normalized}/v1/models`;
}

/**
 * Returns ordered `/models` probe candidates. Many Anthropic-compatible endpoints (e.g.
 * `https://api.deepseek.com/anthropic`) expose `/messages` under the subpath but serve
 * `/models` only at the origin root (`https://api.deepseek.com/v1/models`).
 */
export function buildModelsProbeCandidates(baseUrl: string): string[] {
  const primary = buildModelsProbeEndpoint(baseUrl);
  const candidates = [primary];
  try {
    const parsed = new URL(normalizeCustomBaseUrl(baseUrl));
    if (parsed.pathname && parsed.pathname !== "/") {
      const originV1 = `${parsed.origin}/v1/models`;
      if (!candidates.includes(originV1)) {
        candidates.push(originV1);
      }
    }
  } catch {
    // ignore invalid URL
  }
  return candidates;
}

function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const ids: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      ids.push(item.trim());
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const id =
        typeof rec.id === "string"
          ? rec.id.trim()
          : typeof rec.name === "string"
            ? rec.name.trim()
            : "";
      if (id) ids.push(id);
    }
  }
  return ids;
}

export async function testCustomApiConnection(
  provider: AiAccountProvider,
  params: {
    baseUrl: string;
    apiKey: string;
    claudeAuthMode?: ClaudeCustomAuthMode;
    openCodeProtocol?: OpenCodeCustomProtocol;
  },
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000
): Promise<AiCustomApiTestResult> {
  const candidates = buildModelsProbeCandidates(params.baseUrl);
  const primaryEndpoint = candidates[0];
  const isAnthropicStyle =
    provider === "claude-sdk" ||
    (provider === "opencode" && params.openCodeProtocol === "anthropic");
  // Keep connection probes aligned with runtime auth: Claude API-key mode and OpenCode's
  // Anthropic provider use x-api-key, Claude auth-token uses Authorization: Bearer.
  const useApiKeyPrimary =
    provider === "claude-sdk"
      ? (params.claudeAuthMode ?? "auth-token") === "api-key"
      : provider === "opencode" && params.openCodeProtocol === "anthropic";

  const makeHeaders = (useBearer: boolean): Record<string, string> => ({
    Accept: "application/json",
    ...(useBearer
      ? { Authorization: `Bearer ${params.apiKey}` }
      : { "x-api-key": params.apiKey }),
    ...(isAnthropicStyle ? { "anthropic-version": "2023-06-01" } : {}),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    let lastEndpoint = primaryEndpoint;
    let lastRes: Response | null = null;

    for (let i = 0; i < candidates.length; i++) {
      const endpoint = candidates[i];
      const isFallback = i > 0;
      lastEndpoint = endpoint;

      let res = await fetchImpl(endpoint, {
        method: "GET",
        headers: makeHeaders(isFallback ? true : !useApiKeyPrimary),
        signal: controller.signal,
      });
      // When falling back to origin /v1/models with a Bearer header fails auth, try x-api-key too.
      if (isFallback && (res.status === 401 || res.status === 403) && isAnthropicStyle) {
        res = await fetchImpl(endpoint, {
          method: "GET",
          headers: makeHeaders(false),
          signal: controller.signal,
        });
      }

      lastRes = res;
      if (res.ok) {
        const latencyMs = Date.now() - start;
        let modelIds: string[] = [];
        try {
          const text = await res.text();
          if (text.trim()) {
            modelIds = extractModelIds(JSON.parse(text));
          }
        } catch {
          // Relay returned 2xx non-JSON; still treat as reachable.
        }
        return {
          ok: true,
          statusCode: res.status,
          latencyMs,
          endpoint,
          modelCount: modelIds.length > 0 ? modelIds.length : undefined,
          sampleModels: modelIds.length > 0 ? modelIds.slice(0, 5) : undefined,
          message:
            modelIds.length > 0
              ? `连接成功（${latencyMs}ms，发现 ${modelIds.length} 个模型）`
              : `连接成功（HTTP ${res.status}，${latencyMs}ms）`,
        };
      }

      // Only try fallback origin /v1/models when primary returned 404/405.
      if (res.status !== 404 && res.status !== 405) {
        break;
      }
    }

    const latencyMs = Date.now() - start;
    const status = lastRes?.status ?? 0;
    if (status === 401 || status === 403) {
      return {
        ok: false,
        statusCode: status,
        latencyMs,
        endpoint: lastEndpoint,
        message: `鉴权失败（HTTP ${status}），请检查 API Key 或认证方式是否正确`,
      };
    }
    if (status === 404 || status === 405) {
      return {
        ok: false,
        statusCode: status,
        latencyMs,
        endpoint: primaryEndpoint,
        message: `接口可达，但 ${primaryEndpoint} 返回 HTTP ${status}（请确认 Base URL 路径，或该中转站未开启 /models 接口；若无 /models，可直接填写默认模型保存使用）`,
      };
    }
    let detail = "";
    try {
      const body = lastRes ? (await lastRes.text()).trim() : "";
      if (body) detail = body.slice(0, 160);
    } catch {
      // ignore body read failure
    }
    return {
      ok: false,
      statusCode: status,
      latencyMs,
      endpoint: lastEndpoint,
      message: detail
        ? `请求失败（HTTP ${status}）：${detail}`
        : `请求失败（HTTP ${status}）`,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    if (err instanceof Error && err.name === "AbortError") {
      return {
        ok: false,
        latencyMs,
        endpoint: primaryEndpoint,
        message: `连接超时（${Math.round(timeoutMs / 1000)}s），请检查 Base URL 或网络/代理设置`,
      };
    }
    const cause =
      err instanceof Error
        ? (err as Error & { cause?: unknown }).cause instanceof Error
          ? ((err as Error & { cause?: Error }).cause?.message ?? err.message)
          : err.message
        : String(err);
    return {
      ok: false,
      latencyMs,
      endpoint: primaryEndpoint,
      message: `连接失败：${cause}`,
    };
  } finally {
    clearTimeout(timer);
  }
}
