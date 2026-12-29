import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeReasoningEffort,
  resolveAgentHome,
  type ReasoningEffort,
  type RuntimeModelOption,
} from "@haoagent/shared";

/** Maximum JSON config file size (2 MiB) read during local Pi discovery. */
export const PI_CONFIG_MAX_BYTES = 2 * 1024 * 1024;

const DEFAULT_THINKING_LEVELS: readonly ReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
];
const OPT_IN_THINKING_LEVELS: readonly ReasoningEffort[] = ["xhigh", "max"];
const EFFORT_ORDER: readonly string[] = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

const ENV_KEY_CANDIDATES = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "MOONSHOT_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "BASETEN_API_KEY",
  "NVIDIA_API_KEY",
  "OPENCODE_API_KEY",
] as const;

export interface PiDiscoveryOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  maxBytes?: number;
}

export interface PiLocalAccountSummary {
  configDir: string;
  /** Provider IDs with stored credentials in auth.json (keys only, never values). */
  authProviders: string[];
  /**
   * Provider IDs declared in models.json with a literal inline
   * `apiKey` (IDs only, never key values). Dynamic values (`!command`, `$ENV`
   * interpolation, non-strings) are intentionally excluded.
   */
  modelCredentialProviders: string[];
  /** Provider IDs declared in models-store.json / models.json. */
  catalogProviders: string[];
  /** Environment variable names that appear configured (names only, never values). */
  envApiKeys: string[];
  defaultProvider: string | null;
  defaultModel: string | null;
  /** Endpoint base URL configured for the default provider (never a secret). */
  defaultProviderBaseUrl: string | null;
  /** True when the default provider points at a custom / local relay endpoint. */
  defaultProviderIsCustomEndpoint: boolean;
  modelCount: number;
  models: RuntimeModelOption[];
  /** Non-secret fingerprint representing the current local Pi configuration state. */
  fingerprint: string;
}

/**
 * Server-side connection details for Pi's default provider.
 * `apiKey` is a literal inline credential that must only be used for internal
 * comparisons — never return, persist, log, or serialize it.
 */
export interface PiDefaultProviderConnection {
  provider: string | null;
  baseUrl: string | null;
  /** Literal inline apiKey (internal comparison only; never expose). */
  apiKey: string | null;
  /** Raw default model id from settings.json (as Pi expects it). */
  model: string | null;
  isCustomEndpoint: boolean;
  hasInlineCredential: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFileSafe(
  filePath: string,
  maxBytes = PI_CONFIG_MAX_BYTES
): { data: Record<string, unknown> | null; stamp: string } {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) {
      return { data: null, stamp: stat.isFile() ? `oversize:${stat.size}` : "missing" };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(text) as unknown;
    const stamp = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
    return { data: isRecord(parsed) ? parsed : null, stamp };
  } catch {
    return { data: null, stamp: "missing" };
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readConfiguredObjectKeys(obj: Record<string, unknown> | null): string[] {
  if (!obj) return [];
  return Object.entries(obj)
    .filter(([, value]) => {
      if (value == null) return false;
      if (typeof value === "string") return value.trim().length > 0;
      if (isRecord(value)) return Object.keys(value).length > 0;
      return Boolean(value);
    })
    .map(([key]) => key);
}

function extractReasoningEfforts(entry: Record<string, unknown>): ReasoningEffort[] | undefined {
  const reasoning = entry.reasoning;
  const map = isRecord(entry.thinkingLevelMap) ? entry.thinkingLevelMap : null;
  if (reasoning === false && !map) {
    return [];
  }
  if (!map) {
    if (reasoning === true) {
      return [...DEFAULT_THINKING_LEVELS];
    }
    return undefined;
  }

  const levels = new Set<ReasoningEffort>();
  for (const level of DEFAULT_THINKING_LEVELS) {
    const mapped = map[level];
    if (mapped === undefined || (typeof mapped === "string" && mapped.trim().length > 0)) {
      levels.add(level);
    }
  }
  for (const level of OPT_IN_THINKING_LEVELS) {
    const mapped = map[level];
    if (typeof mapped === "string" && mapped.trim().length > 0) {
      levels.add(level);
    }
  }
  for (const [rawKey, mapped] of Object.entries(map)) {
    if (typeof mapped !== "string" || !mapped.trim()) continue;
    const normalized = normalizeReasoningEffort(rawKey);
    if (normalized) levels.add(normalized);
  }

  const sorted = [...levels].sort((a, b) => {
    const ai = EFFORT_ORDER.indexOf(a.toLowerCase());
    const bi = EFFORT_ORDER.indexOf(b.toLowerCase());
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.localeCompare(b);
  });
  return sorted;
}

function formatCostLabel(cost: unknown): string | undefined {
  if (!isRecord(cost)) return undefined;
  const input = typeof cost.input === "number" && Number.isFinite(cost.input) ? cost.input : null;
  const output = typeof cost.output === "number" && Number.isFinite(cost.output) ? cost.output : null;
  if (input === null || output === null) return undefined;
  if (input === 0 && output === 0) return undefined;
  const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3))));
  return `$${fmt(input)}/$${fmt(output)}`;
}

function formatProviderLabel(providerId: string, providerObj: Record<string, unknown>): string {
  return nonEmptyString(providerObj.name) ?? providerId;
}

function extractProviderMap(
  doc: Record<string, unknown> | null,
  source: "store" | "config"
): Array<[string, Record<string, unknown>]> {
  if (!doc) return [];
  const root = source === "config"
    ? (isRecord(doc.providers) ? doc.providers : null)
    : (isRecord(doc.providers) ? doc.providers : doc);
  if (!root) return [];

  const out: Array<[string, Record<string, unknown>]> = [];
  for (const [key, val] of Object.entries(root)) {
    if (!key.trim() || !isRecord(val)) continue;
    if (Array.isArray(val.models)) {
      out.push([key.trim(), val]);
    }
  }
  return out;
}

function qualifyModelId(providerId: string, rawId: string): string {
  const lowerProvider = providerId.toLowerCase();
  return rawId.toLowerCase().startsWith(`${lowerProvider}/`) ? rawId : `${providerId}/${rawId}`;
}

function normalizeDefaultModelId(
  defaultModel: string | null,
  defaultProvider: string | null
): { exact: string | null; qualified: string | null } {
  if (!defaultModel) return { exact: null, qualified: null };
  if (defaultProvider) {
    return {
      exact: defaultModel,
      qualified: qualifyModelId(defaultProvider, defaultModel),
    };
  }
  return {
    exact: defaultModel,
    qualified: defaultModel.includes("/") ? defaultModel : null,
  };
}

function modelOptionFromEntry(
  providerId: string,
  providerLabel: string,
  raw: unknown,
  defaultMatch: { exact: string | null; qualified: string | null }
): RuntimeModelOption | null {
  if (typeof raw === "string") {
    const rawId = raw.trim();
    if (!rawId) return null;
    const fullId = qualifyModelId(providerId, rawId);
    const isDefault =
      fullId === defaultMatch.qualified ||
      (defaultMatch.qualified === null && (fullId === defaultMatch.exact || rawId === defaultMatch.exact));
    return {
      id: fullId,
      label: rawId,
      providerId,
      providerLabel,
      ...(isDefault ? { isDefault: true } : {}),
    };
  }
  if (!isRecord(raw)) return null;
  const type = nonEmptyString(raw.type);
  if (type && type !== "chat") return null;
  const rawId = nonEmptyString(raw.id);
  if (!rawId) return null;
  const entryProvider = nonEmptyString(raw.provider) ?? providerId;
  const fullId = qualifyModelId(entryProvider, rawId);
  const label = nonEmptyString(raw.name) ?? rawId;
  const contextWindow =
    typeof raw.contextWindow === "number" && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
      ? Math.round(raw.contextWindow)
      : undefined;
  const reasoningEfforts = extractReasoningEfforts(raw);
  const costLabel = formatCostLabel(raw.cost);
  const isFree =
    isRecord(raw.cost) && raw.cost.input === 0 && raw.cost.output === 0 ? true : undefined;
  const isDefault =
    fullId === defaultMatch.qualified ||
    (defaultMatch.qualified === null && (fullId === defaultMatch.exact || rawId === defaultMatch.exact));

  return {
    id: fullId,
    label,
    providerId: entryProvider,
    providerLabel,
    ...(isDefault ? { isDefault: true } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(costLabel ? { costLabel } : {}),
    ...(isFree ? { isFree } : {}),
  };
}

/** Official provider endpoints that should not be treated as custom relays. */
const OFFICIAL_PI_HOSTS = new Set([
  "api.anthropic.com",
  "api.openai.com",
  "chatgpt.com",
  "api.deepseek.com",
  "generativelanguage.googleapis.com",
  "aiplatform.googleapis.com",
  "api.openrouter.ai",
  "openrouter.ai",
  "api.groq.com",
  "api.mistral.ai",
  "api.x.ai",
  "api.moonshot.cn",
  "api.moonshot.ai",
  "api.z.ai",
  "open.bigmodel.cn",
  "api.minimax.io",
  "api.minimaxi.com",
  "api.together.xyz",
  "api.fireworks.ai",
  "api.cerebras.ai",
  "api.baseten.co",
  "integrate.api.nvidia.com",
  "api.siliconflow.cn",
  "dashscope.aliyuncs.com",
  "api.githubcopilot.com",
]);

const OFFICIAL_PI_HOST_SUFFIXES = [
  ".anthropic.com",
  ".openai.com",
  ".deepseek.com",
  ".openrouter.ai",
  ".googleapis.com",
];

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host === "[::]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** Accepts only credential-free http(s) URLs so malformed values never leak into UI output. */
function sanitizePiBaseUrl(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Query/hash fragments are not part of a provider endpoint and may carry
    // credentials or other private values. Keep only the origin and path.
    if (url.username || url.password || url.search || url.hash) return null;
    return trimmed;
  } catch {
    return null;
  }
}

function isOfficialPiProviderBaseUrl(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    if (isLoopbackHostname(host)) return false;
    if (OFFICIAL_PI_HOSTS.has(host)) return true;
    return OFFICIAL_PI_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

/**
 * Classifies Pi `apiKey` values following Pi's models.json semantics:
 * literal key, `$ENV` / `${ENV}` interpolation, or leading `!command`.
 * Returns the literal key only (for internal comparison); dynamic or non-string
 * values are never treated as an inline credential.
 */
function extractInlinePiApiKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // `$!` and `$$` are Pi's escapes for literal leading `!` / `$`.
  if (trimmed.startsWith("$!")) return trimmed.length > 2 ? trimmed : null;
  if (trimmed.startsWith("$$")) return trimmed.length > 2 ? trimmed : null;
  if (trimmed.startsWith("!")) return null;
  if (/\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)/.test(trimmed)) return null;
  return trimmed;
}

interface PiProviderRecord {
  id: string;
  baseUrl: string | null;
  apiKey: string | null;
  models: unknown[];
}

function extractProviderRecords(
  doc: Record<string, unknown> | null,
  source: "store" | "config"
): PiProviderRecord[] {
  if (!doc) return [];
  const root = source === "config"
    ? (isRecord(doc.providers) ? doc.providers : null)
    : (isRecord(doc.providers) ? doc.providers : doc);
  if (!root) return [];
  const out: PiProviderRecord[] = [];
  for (const [key, val] of Object.entries(root)) {
    const id = key.trim();
    if (!id || !isRecord(val)) continue;
    const apiKey = source === "config" ? extractInlinePiApiKey(val.apiKey) : null;
    const baseUrl = sanitizePiBaseUrl(val.baseUrl);
    out.push({
      id,
      // models-store.json is a model catalog cache. Only explicit models.json
      // providers are allowed to contribute inline credentials.
      baseUrl: baseUrl && apiKey && baseUrl.includes(apiKey) ? null : baseUrl,
      apiKey,
      models: Array.isArray(val.models) ? val.models : [],
    });
  }
  return out;
}

function resolveProviderBaseUrl(record: PiProviderRecord, defaultModel: string | null): string | null {
  if (record.baseUrl) return record.baseUrl;
  for (const raw of record.models) {
    if (!isRecord(raw)) continue;
    const rawId = nonEmptyString(raw.id);
    if (!rawId) continue;
    if (defaultModel) {
      const matches =
        rawId === defaultModel ||
        qualifyModelId(record.id, rawId) === defaultModel ||
        rawId === qualifyModelId(record.id, defaultModel);
      if (!matches) continue;
    }
    const entryBaseUrl = sanitizePiBaseUrl(raw.baseUrl);
    if (entryBaseUrl) return entryBaseUrl;
  }
  if (!defaultModel) {
    for (const raw of record.models) {
      if (!isRecord(raw)) continue;
      const entryBaseUrl = sanitizePiBaseUrl(raw.baseUrl);
      if (entryBaseUrl) return entryBaseUrl;
    }
  }
  return null;
}

interface LoadedPiConfig {
  configDir: string;
  settingsRead: { data: Record<string, unknown> | null; stamp: string };
  authRead: { data: Record<string, unknown> | null; stamp: string };
  storeRead: { data: Record<string, unknown> | null; stamp: string };
  modelsRead: { data: Record<string, unknown> | null; stamp: string };
  defaultProvider: string | null;
  defaultModel: string | null;
  authProviders: string[];
  envApiKeys: string[];
  /** Merged providers, with models.json entries overriding store cache entries. */
  providerRecords: PiProviderRecord[];
  defaultProviderRecord: PiProviderRecord | null;
  modelCredentialProviders: string[];
  defaultProviderBaseUrl: string | null;
  defaultProviderIsCustomEndpoint: boolean;
}

function loadPiConfig(options: PiDiscoveryOptions): LoadedPiConfig {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? PI_CONFIG_MAX_BYTES;
  const configDir = resolveAgentHome("pi", { env, home: homeDir, platform });

  const settingsRead = readJsonFileSafe(path.join(configDir, "settings.json"), maxBytes);
  const authRead = readJsonFileSafe(path.join(configDir, "auth.json"), maxBytes);
  const storeRead = readJsonFileSafe(path.join(configDir, "models-store.json"), maxBytes);
  const modelsRead = readJsonFileSafe(path.join(configDir, "models.json"), maxBytes);

  const defaultProvider = nonEmptyString(settingsRead.data?.defaultProvider);
  const defaultModel = nonEmptyString(settingsRead.data?.defaultModel);
  const authProviders = readConfiguredObjectKeys(authRead.data);
  const envApiKeys = ENV_KEY_CANDIDATES.filter((key) => Boolean(nonEmptyString(env[key])));

  const storeRecords = extractProviderRecords(storeRead.data, "store");
  const configRecords = extractProviderRecords(modelsRead.data, "config");
  const merged = new Map<string, PiProviderRecord>();
  for (const record of storeRecords) merged.set(record.id, record);
  for (const record of configRecords) merged.set(record.id, record);
  // Explicit models.json providers first, then store-only providers.
  const ordered: PiProviderRecord[] = [];
  const seen = new Set<string>();
  for (const record of [...configRecords, ...storeRecords]) {
    if (seen.has(record.id)) continue;
    const chosen = merged.get(record.id)!;
    seen.add(record.id);
    ordered.push(chosen);
  }
  const modelCredentialProviders = ordered
    .filter((record) => record.apiKey !== null)
    .map((record) => record.id);
  const defaultProviderRecord = defaultProvider ? merged.get(defaultProvider) ?? null : null;
  const defaultProviderBaseUrl = defaultProviderRecord
    ? resolveProviderBaseUrl(defaultProviderRecord, defaultModel)
    : null;
  const defaultProviderIsCustomEndpoint =
    defaultProviderRecord !== null &&
    defaultProviderBaseUrl !== null &&
    !isOfficialPiProviderBaseUrl(defaultProviderBaseUrl);

  return {
    configDir,
    settingsRead,
    authRead,
    storeRead,
    modelsRead,
    defaultProvider,
    defaultModel,
    authProviders,
    envApiKeys,
    providerRecords: ordered,
    defaultProviderRecord,
    modelCredentialProviders,
    defaultProviderBaseUrl,
    defaultProviderIsCustomEndpoint,
  };
}

/**
 * Reads local Pi configuration (`settings.json`, `auth.json`, `models-store.json`, `models.json`)
 * in read-only mode via `resolveAgentHome("pi")`. Never returns API keys, tokens, or header values.
 */
export function readPiLocalAccountSummary(options: PiDiscoveryOptions = {}): PiLocalAccountSummary {
  const loaded = loadPiConfig(options);
  const {
    configDir,
    settingsRead,
    authRead,
    storeRead,
    modelsRead,
    defaultProvider,
    defaultModel,
    authProviders,
    envApiKeys,
    modelCredentialProviders,
    defaultProviderBaseUrl,
    defaultProviderIsCustomEndpoint,
  } = loaded;
  const defaultMatch = normalizeDefaultModelId(defaultModel, defaultProvider);

  const catalogProvidersSet = new Set<string>();
  const modelMap = new Map<string, RuntimeModelOption>();

  const ingest = (pairs: Array<[string, Record<string, unknown>]>) => {
    for (const [providerId, providerObj] of pairs) {
      catalogProvidersSet.add(providerId);
      const providerLabel = formatProviderLabel(providerId, providerObj);
      const entries = Array.isArray(providerObj.models) ? providerObj.models : [];
      for (const entry of entries) {
        const option = modelOptionFromEntry(providerId, providerLabel, entry, defaultMatch);
        if (!option) continue;
        modelMap.set(option.id, option);
      }
    }
  };

  // Load cached store first so explicit user overrides in models.json win.
  ingest(extractProviderMap(storeRead.data, "store"));
  ingest(extractProviderMap(modelsRead.data, "config"));

  const models = [...modelMap.values()];
  // Ensure the explicitly configured default model appears first (and mark it default if missing).
  const defaultIdx = models.findIndex((m) => m.isDefault);
  if (defaultIdx > 0) {
    const [def] = models.splice(defaultIdx, 1);
    models.unshift(def);
  }

  const fingerprint = JSON.stringify([
    configDir,
    settingsRead.stamp,
    authRead.stamp,
    storeRead.stamp,
    modelsRead.stamp,
    // Environment credentials are intentionally excluded. They are only
    // re-read when the daemon probes Pi again and must not flow into any
    // fingerprint hash.
    modelCredentialProviders,
    defaultProviderBaseUrl,
    defaultProviderIsCustomEndpoint,
  ]);

  return {
    configDir,
    authProviders,
    modelCredentialProviders,
    catalogProviders: [...catalogProvidersSet],
    envApiKeys,
    defaultProvider,
    defaultModel,
    defaultProviderBaseUrl,
    defaultProviderIsCustomEndpoint,
    modelCount: models.length,
    models,
    fingerprint,
  };
}

/**
 * Reads connection details for Pi's default provider (for auth probing and
 * AI-account reconciliation). The returned `apiKey` is for internal comparison
 * only and must never be exposed to clients or logs.
 */
export function readPiDefaultProviderConnection(
  options: PiDiscoveryOptions = {}
): PiDefaultProviderConnection {
  const loaded = loadPiConfig(options);
  const record = loaded.defaultProviderRecord;
  const provider = record?.id ?? loaded.defaultProvider;
  const baseUrl = record ? loaded.defaultProviderBaseUrl : null;
  const apiKey = record?.apiKey ?? null;
  return {
    provider,
    baseUrl,
    apiKey,
    model: loaded.defaultModel,
    isCustomEndpoint: Boolean(baseUrl && !isOfficialPiProviderBaseUrl(baseUrl)),
    hasInlineCredential: Boolean(record?.apiKey),
  };
}

/**
 * Discovers available Pi models from `models-store.json` and `models.json`
 * inside `resolveAgentHome("pi")`.
 */
export function discoverPiModels(options: PiDiscoveryOptions = {}): RuntimeModelOption[] {
  return readPiLocalAccountSummary(options).models;
}
