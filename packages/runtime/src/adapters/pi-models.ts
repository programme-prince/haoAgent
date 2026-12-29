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
  /** Provider IDs declared in models-store.json / models.json. */
  catalogProviders: string[];
  /** Environment variable names that appear configured (names only, never values). */
  envApiKeys: string[];
  defaultProvider: string | null;
  defaultModel: string | null;
  modelCount: number;
  models: RuntimeModelOption[];
  /** Non-secret fingerprint representing the current local Pi configuration state. */
  fingerprint: string;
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

/**
 * Reads local Pi configuration (`settings.json`, `auth.json`, `models-store.json`, `models.json`)
 * in read-only mode via `resolveAgentHome("pi")`. Never returns API keys, tokens, or header values.
 */
export function readPiLocalAccountSummary(options: PiDiscoveryOptions = {}): PiLocalAccountSummary {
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
  const defaultMatch = normalizeDefaultModelId(defaultModel, defaultProvider);

  const authProviders = readConfiguredObjectKeys(authRead.data);
  const envApiKeys = ENV_KEY_CANDIDATES.filter((key) => Boolean(nonEmptyString(env[key])));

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
    envApiKeys,
  ]);

  return {
    configDir,
    authProviders,
    catalogProviders: [...catalogProvidersSet],
    envApiKeys,
    defaultProvider,
    defaultModel,
    modelCount: models.length,
    models,
    fingerprint,
  };
}

/**
 * Discovers available Pi models from `models-store.json` and `models.json`
 * inside `resolveAgentHome("pi")`.
 */
export function discoverPiModels(options: PiDiscoveryOptions = {}): RuntimeModelOption[] {
  return readPiLocalAccountSummary(options).models;
}
