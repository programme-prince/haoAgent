import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAntigravityOrchestrator, resolveOpenCodeDirs, type CostSource } from "@haoagent/shared";

/** Official per-1M-token pricing in USD. */
export interface ModelPriceEntry {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Optional long-context (>200K input tokens) official tier in USD / 1M tokens. */
  over200k?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

export interface UsageCostInput {
  model: string;
  runtime?: string;
  input: number;
  output: number;
  cached?: number | null;
  cacheWrite?: number | null;
  reportedCostUsd?: number | null;
  /** Number of individual requests aggregated in this bucket (prevents false >200K tier triggers on grouped rows). */
  records?: number;
  /** True when the row rolls up multiple requests (e.g. Claude SDK modelUsage); disables the >200K tier. */
  aggregated?: boolean;
}

export interface ResolvedUsageCost {
  costUsd: number | null;
  source: CostSource;
}

export interface ModelPricingServiceOptions {
  dataDir?: string;
  /** Disable background HTTP refresh (e.g. in unit tests). */
  disableNetworkSync?: boolean;
  /** Optional override for OpenCode local catalog path. */
  opencodeCatalogPath?: string;
  /** Initial fallback USD -> CNY rate before FX sync completes. */
  fallbackUsdToCny?: number;
}

export const DEFAULT_USD_TO_CNY_RATE = 7.25;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MODELS_DEV_API_URL = "https://models.dev/api.json";
const FX_API_URLS = [
  "https://open.er-api.com/v6/latest/USD",
  "https://api.frankfurter.app/latest?from=USD&to=CNY",
];

/**
 * Offline fallback official API pricing snapshot (USD per 1M tokens).
 * Kept in sync automatically at runtime via models.dev/api.json & OpenCode local catalog.
 */
export const BUILTIN_OFFICIAL_PRICING: Record<string, ModelPriceEntry> = {
  // Anthropic Claude
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, over200k: { input: 10, output: 37.5, cacheRead: 1, cacheWrite: 12.5 } },
  "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-1": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-opus-4": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-3-opus": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, over200k: { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 } },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, over200k: { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 } },
  "claude-sonnet-4": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, over200k: { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 } },
  "claude-3-7-sonnet": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-3-5-sonnet": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-3-5-haiku": { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  "claude-3-haiku": { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },

  // OpenAI GPT / Codex / o-series
  "gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cacheRead: 0.175 },
  "gpt-5.2-codex": { input: 1.75, output: 14, cacheRead: 0.175 },
  "gpt-5.2": { input: 1.75, output: 14, cacheRead: 0.175 },
  "gpt-5.1-codex-max": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gpt-5.1-codex-mini": { input: 0.25, output: 2, cacheRead: 0.025 },
  "gpt-5.1-codex": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gpt-5.1": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gpt-5-codex": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gpt-5-pro": { input: 15, output: 120 },
  "gpt-5-mini": { input: 0.25, output: 2, cacheRead: 0.025 },
  "gpt-5-nano": { input: 0.05, output: 0.4, cacheRead: 0.005 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cacheRead: 0.025 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075 },
  "o3-pro": { input: 20, output: 80 },
  "o3": { input: 2, output: 8, cacheRead: 0.5 },
  "o3-mini": { input: 1.1, output: 4.4, cacheRead: 0.55 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275 },
  "codex-mini-latest": { input: 1.5, output: 6, cacheRead: 0.375 },

  // Google Gemini
  "gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2 },
  "gemini-4-argon": { input: 4, output: 20, cacheRead: 0.2 },
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "gemini-3-pro": { input: 2, output: 12, cacheRead: 0.2, over200k: { input: 4, output: 18, cacheRead: 0.4 } },
  "gemini-3-flash": { input: 0.5, output: 3, cacheRead: 0.05 },
  "gemini-2.5-pro": { input: 1.25, output: 10, cacheRead: 0.125, over200k: { input: 2.5, output: 15, cacheRead: 0.25 } },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.01 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025 },

  // DeepSeek
  "deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "deepseek-v4-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022 },
  "deepseek-chat": { input: 0.28, output: 0.42, cacheRead: 0.028 },
  "deepseek-reasoner": { input: 0.28, output: 0.42, cacheRead: 0.028 },
  "deepseek-v3.2": { input: 0.28, output: 0.42, cacheRead: 0.028 },
  "deepseek-v3.1": { input: 0.27, output: 1.1, cacheRead: 0.07 },
  "deepseek-v3": { input: 0.27, output: 1.1, cacheRead: 0.07 },
  "deepseek-r1": { input: 0.55, output: 2.19, cacheRead: 0.14 },

  // Qwen / Alibaba
  "qwen3-coder-plus": { input: 1, output: 5, cacheRead: 0.2 },
  "qwen3-coder": { input: 0.3, output: 1.2, cacheRead: 0.06 },
  "qwen3-max": { input: 1.2, output: 6, cacheRead: 0.24 },
  "qwen-max": { input: 1.6, output: 6.4, cacheRead: 0.32 },
  "qwen-plus": { input: 0.4, output: 1.2, cacheRead: 0.08 },
  "qwen-turbo": { input: 0.05, output: 0.2, cacheRead: 0.01 },

  // Moonshot / Kimi
  "kimi-k2.5": { input: 0.6, output: 3, cacheRead: 0.1 },
  "kimi-k2-thinking": { input: 0.6, output: 2.5, cacheRead: 0.15 },
  "kimi-k2": { input: 0.6, output: 2.5, cacheRead: 0.15 },

  // Zhipu / GLM
  "glm-5": { input: 0.8, output: 2.56, cacheRead: 0.2 },
  "glm-4.7": { input: 0.6, output: 2.2, cacheRead: 0.11 },
  "glm-4.6": { input: 0.6, output: 2.2, cacheRead: 0.11 },
  "glm-4.5-air": { input: 0.2, output: 1.1, cacheRead: 0.03 },
  "glm-4.5": { input: 0.6, output: 2.2, cacheRead: 0.11 },

  // MiniMax
  "minimax-m2.5": { input: 0.3, output: 1.2, cacheRead: 0.03 },
  "minimax-m2.1": { input: 0.3, output: 1.2, cacheRead: 0.03 },
  "minimax-m1": { input: 0.4, output: 2.2 },

  // xAI Grok
  "grok-code-fast-1": { input: 0.2, output: 1.5, cacheRead: 0.02 },
  "grok-4-fast": { input: 0.2, output: 0.5, cacheRead: 0.05 },
  "grok-4": { input: 3, output: 15, cacheRead: 0.75 },
  "grok-3-mini": { input: 0.3, output: 0.5, cacheRead: 0.075 },
  "grok-3": { input: 3, output: 15, cacheRead: 0.75 },
};

function nonNegFinite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function parseCostEntry(raw: unknown): ModelPriceEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  const input = nonNegFinite(c.input);
  const output = nonNegFinite(c.output);
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = nonNegFinite(c.cache_read ?? c.cacheRead);
  const cacheWrite = nonNegFinite(c.cache_write ?? c.cacheWrite);
  const overRaw = c.context_over_200k ?? c.over200k;
  let over200k: ModelPriceEntry["over200k"];
  if (overRaw && typeof overRaw === "object") {
    const o = overRaw as Record<string, unknown>;
    const oi = nonNegFinite(o.input);
    const oo = nonNegFinite(o.output);
    if (oi !== undefined && oo !== undefined) {
      over200k = {
        input: oi,
        output: oo,
        ...(nonNegFinite(o.cache_read ?? o.cacheRead) !== undefined
          ? { cacheRead: nonNegFinite(o.cache_read ?? o.cacheRead) }
          : {}),
        ...(nonNegFinite(o.cache_write ?? o.cacheWrite) !== undefined
          ? { cacheWrite: nonNegFinite(o.cache_write ?? o.cacheWrite) }
          : {}),
      };
    }
  }
  return {
    input,
    output,
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(over200k ? { over200k } : {}),
  };
}

/**
 * Extracts a compact provider/model -> ModelPriceEntry map from a models.dev / OpenCode models.json payload.
 */
export function parseModelsDevPayload(payload: unknown): Record<string, ModelPriceEntry> {
  if (!payload || typeof payload !== "object") return {};
  const result: Record<string, ModelPriceEntry> = {};
  for (const [providerId, provider] of Object.entries(payload as Record<string, unknown>)) {
    if (!provider || typeof provider !== "object") continue;
    const models = (provider as { models?: unknown }).models;
    if (!models || typeof models !== "object") continue;
    const pKey = providerId.trim().toLowerCase();
    for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
      if (!model || typeof model !== "object") continue;
      const entry = parseCostEntry((model as { cost?: unknown }).cost);
      if (!entry) continue;
      const mKey = modelId.trim().toLowerCase();
      if (!mKey) continue;
      result[`${pKey}/${mKey}`] = entry;
    }
  }
  return result;
}

/** Returns true when a model identifier is a router routing-group alias (`group/<name>`). */
export function isRoutingGroupModel(model: string): boolean {
  return model.trim().toLowerCase().startsWith("group/");
}

/** Returns true when a model identifier is an Anthropic Claude family model. */
export function isAnthropicClaudeModel(model: string): boolean {
  const s = model.trim().toLowerCase();
  if (!s) return false;
  const bare = s.includes("/") ? s.slice(s.lastIndexOf("/") + 1) : s;
  return bare.startsWith("claude-");
}

/** Returns true when a model identifier explicitly denotes a free tier. */
export function isExplicitlyFreeModel(model: string): boolean {
  const s = model.trim().toLowerCase();
  if (!s) return false;
  return /:free$/i.test(s) || /(?:^|[/\-_\s])free(?:$|[/\-_\s])/i.test(s);
}

const FAMILY_ANCHOR_RE =
  /(?:^|[-_/.:])((?:claude|gpt|codex|gemini|deepseek|qwen|kimi|moonshot|glm|minimax|grok)[-_.\d].*|o[134](?:$|[-_].*))$/;

const SHORT_CLAUDE_RE = /^(opus|sonnet|haiku)[-_\s]?(\d+(?:[.-]\d+)?.*)$/;

/**
 * Produces normalized lookup candidates for a raw model string, ordered from most specific to most general.
 */
export function buildModelLookupKeys(rawModel: string): string[] {
  const cleaned = rawModel.trim().toLowerCase().replace(/\s+/g, "-");
  if (
    !cleaned ||
    cleaned === "未上报模型" ||
    cleaned === "<synthetic>" ||
    isRoutingGroupModel(cleaned) ||
    isAntigravityOrchestrator(cleaned)
  ) {
    return [];
  }

  const keys: string[] = [];
  const push = (k: string) => {
    const t = k.trim();
    if (t && !keys.includes(t)) keys.push(t);
  };

  // Strip context/variant modifiers like `[1m]`, `:thinking`, `:extended`, `@latest`
  const stripModifiers = (s: string) =>
    s
      .replace(/\[\d+[km]\]$/i, "")
      .replace(/@(latest|default)$/i, "")
      .replace(/:(thinking|extended|exacto|nitro|online|tee)$/i, "")
      .trim();

  // Strip trailing snapshot dates like `-20250929`, `-2025-08-07`, `-0528`, `-preview`, `-exp`
  const stripDateAndStage = (s: string) =>
    s
      .replace(/-\d{4}-\d{2}-\d{2}$/, "")
      .replace(/-\d{8}$/, "")
      .replace(/-\d{4}$/, "")
      .replace(/-(preview|exp|experimental|latest)(-\d{2}-\d{2})?$/, "")
      .trim();

  // Normalize Anthropic reversed ordering (`claude-4-5-sonnet` -> `claude-sonnet-4-5`)
  // and short aliases (`opus-5.5` -> `claude-opus-5-5`).
  const normalizeFamily = (s: string) => {
    let v = s;
    const shortClaude = v.match(SHORT_CLAUDE_RE);
    if (shortClaude) {
      v = `claude-${shortClaude[1]}-${shortClaude[2]}`;
    }
    const revClaude = v.match(/^claude-(\d+)[.-](\d+)-(opus|sonnet|haiku)(.*)$/);
    if (revClaude) {
      v = `claude-${revClaude[3]}-${revClaude[1]}-${revClaude[2]}${revClaude[4]}`;
    } else {
      const revClaudeSingle = v.match(/^claude-(\d+)-(opus|sonnet|haiku)(.*)$/);
      if (revClaudeSingle) {
        v = `claude-${revClaudeSingle[2]}-${revClaudeSingle[1]}${revClaudeSingle[3]}`;
      }
    }
    return v;
  };

  const addCanonicalAliases = (id: string) => {
    // DeepSeek V4.1 Flash / V4 Flash are officially billed under `deepseek-flash` / `deepseek-v4-flash`
    if (/^deepseek-v4[.-]1-flash(?:$|-)/.test(id)) {
      push("deepseek-v4-flash");
      push("deepseek-flash");
    }
    // Antigravity Gemini 4 codename aliases: `gemini-neon-high` -> `gemini-4-neon`, `gemini-4-helium-high` -> `gemini-helium`
    const shortGemini4 = id.match(/^gemini-(neon|carbon|hydrogen|argon)(?:$|-)/);
    if (shortGemini4) {
      push(`gemini-4-${shortGemini4[1]}`);
    }
    if (/^gemini-4-helium(?:$|-)/.test(id)) {
      push("gemini-helium");
    }
  };

  const addVariants = (id: string) => {
    const base = stripModifiers(id);
    push(base);
    const noDate = stripDateAndStage(base);
    push(noDate);
    const fam = normalizeFamily(noDate);
    push(fam);
    if (fam.startsWith("claude-")) {
      push(fam.replace(/(\d+)\.(\d+)/g, "$1-$2"));
      push(fam.replace(/(\d+)-(\d+)/g, "$1.$2"));
    } else {
      push(fam.replace(/(\d+)-(\d+)/g, "$1.$2"));
    }
    addCanonicalAliases(fam);

    // Strip arbitrary gateway/channel alias prefixes before a known official model family
    // e.g. `wb-deepseek-v4.1-flash` -> `deepseek-v4.1-flash`, `vip-minimax-m4-highspeed` -> `minimax-m4-highspeed`
    if (!base.includes("/")) {
      const anchorMatch = base.match(FAMILY_ANCHOR_RE);
      if (anchorMatch && anchorMatch[1] && anchorMatch[1] !== base) {
        addVariants(anchorMatch[1]);
      }
    }
  };

  push(cleaned);
  addVariants(cleaned);

  // If prefixed with provider(s) like `anthropic/claude-sonnet-4-5` or `openrouter/anthropic/claude-sonnet-4.5`
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length >= 2) {
    if (parts.length >= 3) {
      addVariants(`${parts[parts.length - 2]}/${parts[parts.length - 1]}`);
    }
    addVariants(parts[parts.length - 1]);
  }

  return keys;
}

function lookupInTable(
  keys: string[],
  table: Map<string, ModelPriceEntry>,
  sortedKeys: string[]
): ModelPriceEntry | undefined {
  for (const key of keys) {
    const exact = table.get(key);
    if (exact) return exact;
  }
  // Boundary-checked longest prefix match (sortedKeys is descending by length)
  for (const candidate of keys) {
    if (candidate.includes("/")) continue;
    for (const known of sortedKeys) {
      if (known.includes("/")) continue;
      if (candidate.length > known.length && candidate.startsWith(known)) {
        const nextChar = candidate[known.length];
        if (nextChar === "-" || nextChar === "." || nextChar === "_" || nextChar === ":") {
          return table.get(known);
        }
      }
    }
  }
  return undefined;
}

export function calculateTokenCostUsd(
  price: ModelPriceEntry,
  input: number,
  output: number,
  cached?: number | null,
  cacheWrite?: number | null,
  records = 1,
  aggregated = false
): number {
  const avgInputPerRequest = records > 1 ? input / records : input;
  const tier =
    !aggregated && price.over200k && avgInputPerRequest > 200_000 ? price.over200k : price;
  const cacheReadTokens = Math.min(Math.max(0, cached ?? 0), Math.max(0, input));
  const cacheWriteTokens = Math.min(
    Math.max(0, cacheWrite ?? 0),
    Math.max(0, input - cacheReadTokens)
  );
  const uncachedInputTokens = Math.max(0, input - cacheReadTokens - cacheWriteTokens);

  const pIn = tier.input;
  const pOut = tier.output;
  const pCacheRead = tier.cacheRead ?? tier.input;
  const pCacheWrite = tier.cacheWrite ?? tier.input;

  const usd =
    (uncachedInputTokens * pIn +
      cacheReadTokens * pCacheRead +
      cacheWriteTokens * pCacheWrite +
      Math.max(0, output) * pOut) /
    1_000_000;
  return Number.isFinite(usd) && usd >= 0 ? usd : 0;
}

function defaultOpenCodeCatalogPath(): string {
  const { cacheDirCandidates, cacheDir } = resolveOpenCodeDirs();
  const dir = cacheDirCandidates.find((candidate) => {
    try {
      return fs.existsSync(path.join(candidate, "models.json"));
    } catch {
      return false;
    }
  });
  return path.join(dir ?? cacheDir, "models.json");
}

interface PricingDiskCache {
  updatedAt: number;
  models: Record<string, ModelPriceEntry>;
}

interface FxDiskCache {
  updatedAt: number;
  usdToCny: number;
}

export class ModelPricingService {
  private readonly cacheDir?: string;
  private readonly disableNetworkSync: boolean;
  private readonly opencodeCatalogPath: string;

  private readonly builtinMap = new Map<string, ModelPriceEntry>();
  private readonly builtinSortedKeys: string[];

  private catalogExact = new Map<string, ModelPriceEntry>();
  private catalogOfficialBare = new Map<string, ModelPriceEntry>();
  private catalogOfficialBareSortedKeys: string[] = [];
  private catalogFallbackBare = new Map<string, ModelPriceEntry>();
  private catalogFallbackBareSortedKeys: string[] = [];

  private usdToCnyRate: number;
  private syncStarted = false;

  constructor(options: ModelPricingServiceOptions = {}) {
    this.cacheDir = options.dataDir ? path.join(options.dataDir, "cache") : undefined;
    const networkDisabledByEnv =
      process.env.HAOAGENT_PRICING_SYNC === "0" ||
      process.env.NODE_ENV === "test" ||
      Boolean(process.env.VITEST);
    this.disableNetworkSync = Boolean(options.disableNetworkSync) || networkDisabledByEnv;
    this.opencodeCatalogPath = options.opencodeCatalogPath ?? defaultOpenCodeCatalogPath();
    this.usdToCnyRate = options.fallbackUsdToCny ?? DEFAULT_USD_TO_CNY_RATE;

    for (const [k, v] of Object.entries(BUILTIN_OFFICIAL_PRICING)) {
      this.builtinMap.set(k.toLowerCase(), v);
    }
    this.builtinSortedKeys = [...this.builtinMap.keys()].sort((a, b) => b.length - a.length);

    this.loadLocalCaches();
    if (!this.disableNetworkSync) {
      this.triggerBackgroundSync();
    }
  }

  getUsdToCnyRate(): number {
    return this.usdToCnyRate;
  }

  /**
   * Resolves official USD cost for a usage entry or aggregated model bucket.
   * Priority: runtime reported cost -> synced official catalog (models.dev / OpenCode) -> builtin snapshot.
   */
  resolveUsageCost(usage: UsageCostInput): ResolvedUsageCost {
    if (isExplicitlyFreeModel(usage.model)) {
      return { costUsd: 0, source: "catalog" };
    }

    const reported = nonNegFinite(usage.reportedCostUsd);
    // Claude Code CLI computes costUSD using Claude Opus fallback rates even when proxying
    // non-Claude models (DeepSeek, GLM, Kimi, Qwen, etc.). Only trust claude-sdk reported cost
    // for genuine Claude models. Also ignore reported=0 for non-free models so custom providers
    // without local cost metadata fall through to official catalog/builtin pricing.
    const canTrustReported =
      reported !== undefined &&
      reported > 0 &&
      (usage.runtime !== "claude-sdk" || isAnthropicClaudeModel(usage.model));
    if (canTrustReported) {
      return { costUsd: reported, source: "reported" };
    }

    const keys = buildModelLookupKeys(usage.model);
    if (keys.length === 0) {
      return { costUsd: null, source: "unknown" };
    }

    // 1. Official synced catalog: exact provider/model -> first-party official bare -> aggregator/reseller bare
    const recCount = usage.records && usage.records > 1 ? usage.records : 1;
    for (const key of keys) {
      const exact = this.catalogExact.get(key);
      if (exact) {
        return {
          costUsd: calculateTokenCostUsd(exact, usage.input, usage.output, usage.cached, usage.cacheWrite, recCount, Boolean(usage.aggregated)),
          source: "catalog",
        };
      }
    }
    const officialHit = lookupInTable(
      keys,
      this.catalogOfficialBare,
      this.catalogOfficialBareSortedKeys
    );
    if (officialHit) {
      return {
        costUsd: calculateTokenCostUsd(officialHit, usage.input, usage.output, usage.cached, usage.cacheWrite, recCount, Boolean(usage.aggregated)),
        source: "catalog",
      };
    }
    const fallbackHit = lookupInTable(
      keys,
      this.catalogFallbackBare,
      this.catalogFallbackBareSortedKeys
    );
    if (fallbackHit) {
      return {
        costUsd: calculateTokenCostUsd(fallbackHit, usage.input, usage.output, usage.cached, usage.cacheWrite, recCount, Boolean(usage.aggregated)),
        source: "catalog",
      };
    }

    // 2. Builtin offline official snapshot
    const builtinHit = lookupInTable(keys, this.builtinMap, this.builtinSortedKeys);
    if (builtinHit) {
      return {
        costUsd: calculateTokenCostUsd(builtinHit, usage.input, usage.output, usage.cached, usage.cacheWrite, recCount, Boolean(usage.aggregated)),
        source: "builtin",
      };
    }

    return { costUsd: null, source: "unknown" };
  }

  /** Allows tests or callers to inject parsed catalog pricing entries directly. */
  loadCatalogEntries(entries: Record<string, ModelPriceEntry>): void {
    const exact = new Map<string, ModelPriceEntry>();
    const officialBare = new Map<string, ModelPriceEntry>();
    const fallbackBare = new Map<string, ModelPriceEntry>();
    const fallbackTier = new Map<string, number>();

    // First-party official model providers in models.dev
    const firstPartyProviders = new Set([
      "anthropic",
      "openai",
      "google",
      "deepseek",
      "zai",
      "zhipuai",
      "minimax",
      "moonshotai",
      "alibaba",
      "dashscope",
      "qwen",
      "xai",
      "mistral",
      "cohere",
    ]);
    // Pass-through / cloud official-rate aggregators
    const standardAggregators = new Set([
      "openrouter",
      "vercel",
      "amazon-bedrock",
      "google-vertex",
      "azure",
      "cloudflare-ai-gateway",
    ]);

    for (const [fullKey, entry] of Object.entries(entries)) {
      const lower = fullKey.toLowerCase();
      exact.set(lower, entry);
      const firstSlash = lower.indexOf("/");
      const lastSlash = lower.lastIndexOf("/");
      const provider = firstSlash >= 0 ? lower.slice(0, firstSlash) : "";
      const bareId = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
      if (!bareId) continue;

      const isZeroCost = entry.input === 0 && entry.output === 0;
      const isPlanBucket = /(?:token-plan|coding-plan|subscription)/i.test(provider);

      if (firstPartyProviders.has(provider)) {
        if (!isZeroCost || isExplicitlyFreeModel(bareId) || !officialBare.has(bareId)) {
          officialBare.set(bareId, entry);
        }
        continue;
      }

      // Skip $0 subscription/plan buckets when indexing generic bare fallback prices
      if (isZeroCost && (isPlanBucket || !isExplicitlyFreeModel(bareId))) {
        continue;
      }

      const tier = standardAggregators.has(provider) ? 2 : 1;
      const prevTier = fallbackTier.get(bareId) ?? 0;
      if (tier > prevTier) {
        fallbackBare.set(bareId, entry);
        fallbackTier.set(bareId, tier);
      }
    }

    this.catalogExact = exact;
    this.catalogOfficialBare = officialBare;
    this.catalogOfficialBareSortedKeys = [...officialBare.keys()].sort((a, b) => b.length - a.length);
    this.catalogFallbackBare = fallbackBare;
    this.catalogFallbackBareSortedKeys = [...fallbackBare.keys()].sort((a, b) => b.length - a.length);
  }

  private pricingCachePath(): string | undefined {
    return this.cacheDir ? path.join(this.cacheDir, "models-dev-pricing.json") : undefined;
  }

  private fxCachePath(): string | undefined {
    return this.cacheDir ? path.join(this.cacheDir, "fx-rates.json") : undefined;
  }

  private loadLocalCaches(): void {
    const merged: Record<string, ModelPriceEntry> = {};

    // 1. Load OpenCode's local models.json if installed on this machine
    try {
      if (this.opencodeCatalogPath && fs.existsSync(this.opencodeCatalogPath)) {
        const raw = JSON.parse(fs.readFileSync(this.opencodeCatalogPath, "utf-8"));
        Object.assign(merged, parseModelsDevPayload(raw));
      }
    } catch {
      // Ignore unreadable local OpenCode cache
    }

    // 2. Load haoAgent's synced models.dev pricing cache (wins over older OpenCode cache)
    const pricingPath = this.pricingCachePath();
    if (pricingPath) {
      try {
        if (fs.existsSync(pricingPath)) {
          const parsed = JSON.parse(fs.readFileSync(pricingPath, "utf-8")) as PricingDiskCache;
          if (parsed?.models && typeof parsed.models === "object") {
            Object.assign(merged, parsed.models);
          }
        }
      } catch {
        // Ignore corrupt pricing cache
      }
    }

    if (Object.keys(merged).length > 0) {
      this.loadCatalogEntries(merged);
    }

    // 3. Load cached USD -> CNY exchange rate
    const fxPath = this.fxCachePath();
    if (fxPath) {
      try {
        if (fs.existsSync(fxPath)) {
          const parsed = JSON.parse(fs.readFileSync(fxPath, "utf-8")) as FxDiskCache;
          const rate = nonNegFinite(parsed?.usdToCny);
          if (rate !== undefined && rate > 1 && rate < 30) {
            this.usdToCnyRate = rate;
          }
        }
      } catch {
        // Ignore corrupt FX cache
      }
    }
  }

  private isCacheFresh(filePath: string | undefined): boolean {
    if (!filePath) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as { updatedAt?: unknown };
      return typeof parsed?.updatedAt === "number" && Date.now() - parsed.updatedAt < CACHE_TTL_MS;
    } catch {
      return false;
    }
  }

  private triggerBackgroundSync(): void {
    if (this.syncStarted) return;
    this.syncStarted = true;
    void this.refreshPricingIfStale();
    void this.refreshFxIfStale();
  }

  private async refreshPricingIfStale(): Promise<void> {
    const cacheFile = this.pricingCachePath();
    if (this.isCacheFresh(cacheFile)) return;
    try {
      const res = await fetch(MODELS_DEV_API_URL, {
        signal: AbortSignal.timeout(8000),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) return;
      const json = await res.json();
      const models = parseModelsDevPayload(json);
      if (Object.keys(models).length < 10) return;
      this.loadCatalogEntries(models);
      if (cacheFile && this.cacheDir) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        const payload: PricingDiskCache = { updatedAt: Date.now(), models };
        fs.writeFileSync(cacheFile, JSON.stringify(payload), "utf-8");
      }
    } catch {
      // Silent fallback to local cache + builtin official table
    }
  }

  private async refreshFxIfStale(): Promise<void> {
    const fxFile = this.fxCachePath();
    if (this.isCacheFresh(fxFile)) return;
    for (const url of FX_API_URLS) {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(6000),
          headers: { Accept: "application/json" },
        });
        if (!res.ok) continue;
        const json = (await res.json()) as { rates?: Record<string, unknown> };
        const rate = nonNegFinite(json?.rates?.CNY);
        if (rate !== undefined && rate > 1 && rate < 30) {
          this.usdToCnyRate = rate;
          if (fxFile && this.cacheDir) {
            fs.mkdirSync(this.cacheDir, { recursive: true });
            const payload: FxDiskCache = { updatedAt: Date.now(), usdToCny: rate };
            fs.writeFileSync(fxFile, JSON.stringify(payload), "utf-8");
          }
          return;
        }
      } catch {
        // Try next public FX endpoint
      }
    }
  }
}
