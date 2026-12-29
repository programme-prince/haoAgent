import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeReasoningEffort,
  resolveContextWindow,
  resolveOpenCodeDirs,
  sortReasoningEfforts,
  type ReasoningEffort,
  type RuntimeModelOption,
} from "@haoagent/shared";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { DEFAULT_ROUTING_GROUP_LABEL, detectGatewayLabel } from "../../routing-gateway.js";
import { execCli } from "../../shared/process.js";

export interface OpenCodeCatalogModelEntry {
  name?: string;
  description?: string;
  reasoning?: boolean;
  reasoningEfforts?: ReasoningEffort[];
  contextLimit?: number;
  isFree?: boolean;
  costLabel?: string;
}

export interface OpenCodeLocalMetadata {
  defaultModel?: string;
  favorites: Set<string>;
  variants: Record<string, ReasoningEffort>;
  providerNames: Record<string, string>;
  providerBaseUrls?: Record<string, string>;
  /** Names that local routers publish at their root, keyed by provider id. */
  gatewayLabels?: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
  customModelIds: string[];
}

export interface OpenCodeModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** Fresh model metadata returned by the running OpenCode server (`GET /api/model`). */
export interface OpenCodeLiveModelEntry {
  id: string;
  providerId: string;
  name?: string;
  contextLimit?: number;
  reasoningEfforts?: ReasoningEffort[];
  isFree?: boolean;
  costLabel?: string;
}

function parseOpenCodeCostMeta(
  rawCost: unknown,
  idHint: string,
  nameHint?: string
): { isFree?: boolean; costLabel?: string } {
  const cost = rawCost && typeof rawCost === "object" ? (rawCost as { input?: unknown; output?: unknown }) : undefined;
  const input = typeof cost?.input === "number" && Number.isFinite(cost.input) && cost.input >= 0 ? cost.input : undefined;
  const output = typeof cost?.output === "number" && Number.isFinite(cost.output) && cost.output >= 0 ? cost.output : undefined;
  const fmt = (n: number) => (Number.isInteger(n) ? String(n) : Number(n.toFixed(2)).toString());
  if (input === 0 && (output === undefined || output === 0)) {
    return { isFree: true, costLabel: "free" };
  }
  if (input !== undefined && output !== undefined) {
    return { costLabel: `$${fmt(input)}/$${fmt(output)}` };
  }
  if (input !== undefined) {
    return { costLabel: `$${fmt(input)}/1M` };
  }
  if (/:free$/i.test(idHint) || /\bfree\b/i.test(nameHint ?? "")) {
    return { isFree: true, costLabel: "free" };
  }
  return {};
}

export interface OpenCodeLiveCatalog {
  providerNames: Record<string, string>;
  models: Record<string, OpenCodeLiveModelEntry>;
}

interface CatalogCacheEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  providerNames: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
}

let catalogCache: CatalogCacheEntry | null = null;

function normalizeEffort(value: unknown): ReasoningEffort | undefined {
  return normalizeReasoningEffort(value, { canonicalizeAliases: true });
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** Strips // and /* *\/ comments plus trailing commas outside string literals so opencode.jsonc parses cleanly. */
export function stripJsonComments(raw: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    noComments += ch;
    i += 1;
  }

  let out = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < noComments.length; j += 1) {
    const ch = noComments[j];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k])) k += 1;
      if (noComments[k] === "}" || noComments[k] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseOpenCodeModelsOutput(stdout: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /\s/.test(line)) continue;
    const slash = line.indexOf("/");
    if (slash <= 0 || slash === line.length - 1) continue;
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@-]+$/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    ids.push(line);
  }
  return ids;
}

function extractEffortsFromReasoningOptions(rawOptions: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(rawOptions)) return undefined;
  const out: ReasoningEffort[] = [];
  for (const opt of rawOptions) {
    if (!opt || typeof opt !== "object") continue;
    const entry = opt as { type?: unknown; values?: unknown };
    if (entry.type === "effort" && Array.isArray(entry.values)) {
      for (const val of entry.values) {
        const eff = normalizeEffort(val);
        if (eff && !out.includes(eff)) out.push(eff);
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

/** `GET /api/model` variants expose reasoning tiers as `{ id: "high", settings: { reasoningEffort: "high" } }`. */
function extractEffortsFromLiveVariants(rawVariants: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(rawVariants)) return undefined;
  const out: ReasoningEffort[] = [];
  for (const variant of rawVariants) {
    if (!variant || typeof variant !== "object") continue;
    const entry = variant as { id?: unknown; settings?: { reasoningEffort?: unknown } };
    const eff = normalizeEffort(entry.id) ?? normalizeEffort(entry.settings?.reasoningEffort);
    if (eff && !out.includes(eff)) out.push(eff);
  }
  return out;
}

function readApiDataList(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"));
  }
  if (payload && typeof payload === "object") {
    const data = (payload as { data?: unknown }).data;
    if (Array.isArray(data)) {
      return data.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object"));
    }
  }
  return [];
}

/**
 * Parses `opencode api GET /api/model` into a provider-aware catalog.
 * This is the freshest source of model display names: it comes from the live
 * server catalog, while `~/.cache/opencode/models.json` may lag behind by days.
 */
export function parseOpenCodeLiveModels(payload: unknown): Record<string, OpenCodeLiveModelEntry> {
  const models: Record<string, OpenCodeLiveModelEntry> = {};
  for (const row of readApiDataList(payload)) {
    const providerId = typeof row.providerID === "string" ? row.providerID.trim() : "";
    const rawId = typeof row.id === "string" ? row.id.trim() : "";
    const modelId =
      (typeof row.modelID === "string" && row.modelID.trim()) ||
      (rawId.includes("/") ? rawId.slice(rawId.indexOf("/") + 1) : rawId);
    if (!providerId || !modelId) continue;
    if (row.enabled === false) continue;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : undefined;
    const limit = row.limit as { context?: unknown } | undefined;
    const contextLimit =
      typeof limit?.context === "number" && Number.isSafeInteger(limit.context) && limit.context > 0
        ? limit.context
        : undefined;
    const reasoningEfforts = extractEffortsFromLiveVariants(row.variants);
    const costMeta = parseOpenCodeCostMeta(row.cost, `${providerId}/${modelId}`, name);
    models[`${providerId}/${modelId}`] = {
      id: `${providerId}/${modelId}`,
      providerId,
      ...(name ? { name } : {}),
      ...(contextLimit ? { contextLimit } : {}),
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...costMeta,
    };
  }
  return models;
}

/** Parses `opencode api GET /api/provider` into `providerId -> display name`. */
export function parseOpenCodeLiveProviders(payload: unknown): Record<string, string> {
  const names: Record<string, string> = {};
  for (const row of readApiDataList(payload)) {
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (id && name) names[id] = name;
  }
  return names;
}

function parseApiStdout(stdout: string): unknown {
  const raw = stripAnsi(stdout).trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.search(/[[{]/);
    if (start < 0) return undefined;
    try {
      return JSON.parse(raw.slice(start));
    } catch {
      return undefined;
    }
  }
}

async function requestOpenCodeApi(bin: string, apiPath: string, env?: NodeJS.ProcessEnv): Promise<unknown> {
  try {
    const { stdout } = await execCli(bin, ["api", "GET", apiPath], {
      env,
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parseApiStdout(stdout);
  } catch {
    return undefined;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Reads the live catalog through `opencode api` (served by the OpenCode background
 * service). Falls back to `undefined` on older CLIs or when the server is unreachable.
 */
export async function fetchOpenCodeLiveCatalog(bin: string, env?: NodeJS.ProcessEnv): Promise<OpenCodeLiveCatalog | undefined> {
  const [modelsRaw, providersRaw] = await Promise.all([
    requestOpenCodeApi(bin, "/api/model", env),
    requestOpenCodeApi(bin, "/api/provider", env),
  ]);
  let models = parseOpenCodeLiveModels(modelsRaw);
  if (Object.keys(models).length === 0) {
    // The first call after the service boots can return an empty catalog while it warms up.
    await delay(700);
    models = parseOpenCodeLiveModels(await requestOpenCodeApi(bin, "/api/model", env));
  }
  const providerNames = parseOpenCodeLiveProviders(providersRaw);
  if (Object.keys(models).length === 0 && Object.keys(providerNames).length === 0) return undefined;
  return { providerNames, models };
}

function readCachedModelsCatalog(cacheDir: string): {
  providerNames: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
} {
  const filePath = path.join(cacheDir, "models.json");
  try {
    const stat = fs.statSync(filePath);
    if (
      catalogCache &&
      catalogCache.filePath === filePath &&
      catalogCache.mtimeMs === stat.mtimeMs &&
      catalogCache.size === stat.size
    ) {
      return {
        providerNames: catalogCache.providerNames,
        catalogModels: catalogCache.catalogModels,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<
      string,
      {
        name?: unknown;
        models?: Record<
          string,
          {
            name?: unknown;
            description?: unknown;
            reasoning?: unknown;
            reasoning_options?: unknown;
            limit?: { context?: unknown };
            cost?: { input?: unknown; output?: unknown };
          }
        >;
      }
    >;
    const providerNames: Record<string, string> = {};
    const catalogModels: Record<string, OpenCodeCatalogModelEntry> = {};
    for (const [providerId, provider] of Object.entries(parsed)) {
      if (!provider || typeof provider !== "object") continue;
      if (typeof provider.name === "string" && provider.name.trim()) {
        providerNames[providerId] = provider.name.trim();
      }
      if (!provider.models || typeof provider.models !== "object") continue;
      for (const [modelId, model] of Object.entries(provider.models)) {
        if (!model || typeof model !== "object") continue;
        const ctxLimit =
          typeof model.limit?.context === "number" &&
          Number.isSafeInteger(model.limit.context) &&
          model.limit.context > 0
            ? model.limit.context
            : undefined;
        const modelName = typeof model.name === "string" && model.name.trim() ? model.name.trim() : undefined;
        const costMeta = parseOpenCodeCostMeta(model.cost, `${providerId}/${modelId}`, modelName);
        const parsedEfforts = extractEffortsFromReasoningOptions(model.reasoning_options);
        const reasoningFlag = typeof model.reasoning === "boolean" ? model.reasoning : undefined;
        catalogModels[`${providerId}/${modelId}`] = {
          name: modelName,
          description:
            typeof model.description === "string" && model.description.trim()
              ? model.description.trim()
              : undefined,
          reasoning: reasoningFlag,
          reasoningEfforts:
            parsedEfforts ?? (reasoningFlag === false ? [] : undefined),
          ...(ctxLimit ? { contextLimit: ctxLimit } : {}),
          ...costMeta,
        };
      }
    }
    catalogCache = {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      providerNames,
      catalogModels,
    };
    return { providerNames, catalogModels };
  } catch {
    return { providerNames: {}, catalogModels: {} };
  }
}

export function readOpenCodeLocalMetadata(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = homeDir === os.homedir() ? process.env : {}
): OpenCodeLocalMetadata {
  const { configDirCandidates, stateDir, cacheDirCandidates } = resolveOpenCodeDirs({ home: homeDir, env });
  const cacheDir = cacheDirCandidates.find((dir) => fs.existsSync(path.join(dir, "models.json"))) ?? cacheDirCandidates[0];
  const configDir =
    configDirCandidates.find(
      (dir) => fs.existsSync(path.join(dir, "opencode.json")) || fs.existsSync(path.join(dir, "opencode.jsonc"))
    ) ?? configDirCandidates[0];

  const { providerNames, catalogModels } = readCachedModelsCatalog(cacheDir);
  const mergedProviderNames: Record<string, string> = { ...providerNames };
  const mergedCatalogModels: Record<string, OpenCodeCatalogModelEntry> = { ...catalogModels };
  const providerBaseUrls: Record<string, string> = {};
  const favorites = new Set<string>();
  const variants: Record<string, ReasoningEffort> = {};
  const customModelIds: string[] = [];
  let defaultModel: string | undefined;

  // 1. Read ~/.config/opencode/opencode.json(c) (supports both v1 `provider` and v2 `providers`)
  type RawProviderMap = Record<
    string,
    {
      name?: unknown;
      options?: { baseURL?: unknown; baseUrl?: unknown };
      models?: Record<
        string,
        {
          name?: unknown;
          variants?: Record<string, unknown>;
          limit?: { context?: unknown };
        }
      >;
    }
  >;
  for (const filename of ["opencode.json", "opencode.jsonc"]) {
    const cfgPath = path.join(configDir, filename);
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, "utf-8"))) as {
        model?: unknown;
        provider?: RawProviderMap;
        providers?: RawProviderMap;
      };
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        defaultModel = parsed.model.trim();
      }
      const providerMaps = [parsed.provider, parsed.providers].filter(
        (m): m is RawProviderMap => Boolean(m && typeof m === "object")
      );
      for (const providerMap of providerMaps) {
        for (const [providerId, provider] of Object.entries(providerMap)) {
          if (!provider || typeof provider !== "object") continue;
          if (typeof provider.name === "string" && provider.name.trim()) {
            mergedProviderNames[providerId] = provider.name.trim();
          }
          const baseUrl = provider.options?.baseURL ?? provider.options?.baseUrl;
          if (typeof baseUrl === "string" && baseUrl.trim()) {
            providerBaseUrls[providerId] = baseUrl.trim();
          }
          if (!provider.models || typeof provider.models !== "object") continue;
          for (const [modelId, model] of Object.entries(provider.models)) {
            const fullId = `${providerId}/${modelId}`;
            if (!customModelIds.includes(fullId)) customModelIds.push(fullId);
            const variantEfforts =
              model?.variants && typeof model.variants === "object"
                ? sortReasoningEfforts(
                    Object.keys(model.variants)
                      .map((k) => normalizeEffort(k))
                      .filter((eff): eff is ReasoningEffort => Boolean(eff))
                  )
                : [];
            const ctxLimit =
              typeof model?.limit?.context === "number" &&
              Number.isSafeInteger(model.limit.context) &&
              model.limit.context > 0
                ? model.limit.context
                : undefined;
            const prev = mergedCatalogModels[fullId];
            mergedCatalogModels[fullId] = {
              ...prev,
              name:
                (typeof model?.name === "string" && model.name.trim() ? model.name.trim() : undefined) ??
                prev?.name,
              reasoningEfforts:
                variantEfforts.length > 0 ? variantEfforts : prev?.reasoningEfforts,
              contextLimit: ctxLimit ?? prev?.contextLimit,
            };
          }
        }
      }
    } catch {
      // ignore invalid config json/jsonc
    }
  }

  // 2. Read ~/.local/state/opencode/model.json for recent default, favorites, and saved variants
  const statePath = path.join(stateDir, "model.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf-8")) as {
        recent?: Array<{ providerID?: unknown; modelID?: unknown }>;
        favorite?: Array<{ providerID?: unknown; modelID?: unknown }>;
        variant?: Record<string, unknown>;
      };
      if (!defaultModel && Array.isArray(state.recent)) {
        for (const entry of state.recent) {
          if (typeof entry?.providerID === "string" && typeof entry?.modelID === "string") {
            const fullId = `${entry.providerID.trim()}/${entry.modelID.trim()}`;
            if (fullId.length > 2) {
              defaultModel = fullId;
              break;
            }
          }
        }
      }
      if (Array.isArray(state.favorite)) {
        for (const entry of state.favorite) {
          if (typeof entry?.providerID === "string" && typeof entry?.modelID === "string") {
            favorites.add(`${entry.providerID.trim()}/${entry.modelID.trim()}`);
          }
        }
      }
      if (state.variant && typeof state.variant === "object") {
        for (const [fullId, rawEffort] of Object.entries(state.variant)) {
          const eff = normalizeEffort(rawEffort);
          if (eff) variants[fullId] = eff;
        }
      }
    } catch {
      // ignore invalid model.json
    }
  }

  return {
    defaultModel,
    favorites,
    variants,
    providerNames: mergedProviderNames,
    providerBaseUrls,
    catalogModels: mergedCatalogModels,
    customModelIds,
  };
}

/**
 * A provider's `name` in opencode.json is user-chosen, so a provider wired to a
 * local router (e.g. magpie at `http://127.0.0.1:3425/v1`) can be called anything.
 * Probe its base URL and record the name the router publishes at its root.
 */
export async function applyOpenCodeGatewayNames(meta: OpenCodeLocalMetadata): Promise<void> {
  const entries = Object.entries(meta.providerBaseUrls ?? {});
  const detected = await Promise.all(
    entries.map(async ([providerId, baseUrl]) => {
      const label = await detectGatewayLabel(baseUrl);
      return [providerId, label] as const;
    })
  );
  meta.gatewayLabels = {};
  for (const [providerId, label] of detected) {
    if (label !== DEFAULT_ROUTING_GROUP_LABEL) meta.gatewayLabels[providerId] = label;
  }
}

export function buildOpenCodeModelOptions(
  discoveredIds: string[],
  meta: OpenCodeLocalMetadata,
  live?: OpenCodeLiveCatalog
): RuntimeModelOption[] {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id?: string) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  };

  for (const id of discoveredIds) addId(id);
  for (const id of Object.keys(live?.models ?? {})) addId(id);
  if (orderedIds.length === 0) {
    addId(meta.defaultModel);
    for (const fav of meta.favorites) addId(fav);
    for (const custom of meta.customModelIds) addId(custom);
  } else if (meta.defaultModel) {
    addId(meta.defaultModel);
  }

  const options: RuntimeModelOption[] = orderedIds.map((id) => {
    const slash = id.indexOf("/");
    const providerId = slash > 0 ? id.slice(0, slash) : "";
    const modelPart = slash > 0 ? id.slice(slash + 1) : id;
    const catalog = meta.catalogModels[id];
    const liveEntry = live?.models[id];
    // A detected router outranks both the live and cached provider names: those are
    // the user-chosen `name` from opencode.json (`custom`), not who serves the tokens.
    const providerLabel =
      (providerId &&
        (meta.gatewayLabels?.[providerId] ||
          live?.providerNames[providerId] ||
          meta.providerNames[providerId])) ||
      providerId;
    // Live server catalog wins over the on-disk cache: `~/.cache/opencode/models.json`
    // can be days stale (e.g. "DeepSeek V4.1 Flash Free" vs "DeepSeek V4.1 Flash 1214 Free").
    const label = liveEntry?.name || catalog?.name || modelPart || id;
    const description =
      catalog?.description ||
      (providerLabel ? `${providerLabel} · ${id}` : id);
    const efforts =
      liveEntry?.reasoningEfforts !== undefined
        ? liveEntry.reasoningEfforts
        : catalog?.reasoningEfforts !== undefined
          ? catalog.reasoningEfforts
          : catalog?.reasoning === false
            ? []
            : undefined;
    const savedVariant = meta.variants[id];
    const defaultReasoningEffort =
      efforts && efforts.length > 0
        ? savedVariant && efforts.includes(savedVariant)
          ? savedVariant
          : efforts.includes("medium")
            ? "medium"
            : efforts.includes("high")
              ? "high"
              : efforts[0]
        : undefined;

    const rawContextWindow = liveEntry?.contextLimit ?? catalog?.contextLimit;
    const contextWindow =
      rawContextWindow !== undefined
        ? (resolveContextWindow({
            modelId: id,
            modelLabel: label,
            reportedWindow: liveEntry?.contextLimit,
            catalogWindow: catalog?.contextLimit,
          }) ?? undefined)
        : undefined;
    const pricing = liveEntry?.costLabel || liveEntry?.isFree !== undefined ? liveEntry : catalog;
    const { isFree, costLabel } = pricing ?? {};
    return {
      id,
      label,
      description,
      ...(providerId ? { providerId } : {}),
      ...(providerLabel && providerLabel !== providerId ? { providerLabel } : {}),
      isDefault: Boolean(meta.defaultModel && id === meta.defaultModel),
      ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(isFree ? { isFree: true } : {}),
      ...(costLabel ? { costLabel } : {}),
    };
  });

  options.sort((a, b) => {
    const defDiff = Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault));
    if (defDiff !== 0) return defDiff;
    const favDiff = Number(meta.favorites.has(b.id)) - Number(meta.favorites.has(a.id));
    if (favDiff !== 0) return favDiff;
    return 0;
  });

  return options;
}

export function formatOpenCodeModelArg(
  model: string,
  effort?: ReasoningEffort,
  supportedEfforts?: ReasoningEffort[]
): string {
  const trimmed = model.trim();
  if (!trimmed || !effort || trimmed.includes("#")) return trimmed;
  if (supportedEfforts && supportedEfforts.includes(effort)) {
    return `${trimmed}#${effort}`;
  }
  return trimmed;
}

export function parseOpenCodeModelRef(
  model?: string,
  effort?: ReasoningEffort,
  supportedEfforts?: ReasoningEffort[]
): OpenCodeModelRef | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const formatted = formatOpenCodeModelArg(trimmed, effort, supportedEfforts);
  const hashIdx = formatted.indexOf("#");
  const base = hashIdx > 0 ? formatted.slice(0, hashIdx) : formatted;
  const variant = hashIdx > 0 ? formatted.slice(hashIdx + 1).trim() : undefined;
  const slashIdx = base.indexOf("/");
  if (slashIdx <= 0 || slashIdx === base.length - 1) return undefined;
  return {
    providerID: base.slice(0, slashIdx),
    id: base.slice(slashIdx + 1),
    ...(variant ? { variant } : {}),
  };
}

export function formatOpenCodeModelRef(ref?: { providerID?: unknown; id?: unknown } | null): string | undefined {
  if (!ref || typeof ref !== "object") return undefined;
  const id = typeof ref.id === "string" ? ref.id.trim() : "";
  if (!id) return undefined;
  const providerID = typeof ref.providerID === "string" ? ref.providerID.trim() : "";
  return providerID && !id.includes("/") ? `${providerID}/${id}` : id;
}

const MODELS_DISCOVERY_TTL_MS = 30_000;
const discoveredIdsCache = new Map<
  string,
  { ids: string[]; live?: OpenCodeLiveCatalog; fetchedAt: number }
>();

export async function discoverOpenCodeModels(bin: string, env?: NodeJS.ProcessEnv): Promise<RuntimeModelOption[]> {
  const meta = readOpenCodeLocalMetadata();
  await applyOpenCodeGatewayNames(meta);
  const cached = discoveredIdsCache.get(bin);
  if (cached && Date.now() - cached.fetchedAt < MODELS_DISCOVERY_TTL_MS) {
    return buildOpenCodeModelOptions(cached.ids, meta, cached.live);
  }

  const [idsResult, liveResult] = await Promise.allSettled([
    execCli(bin, ["models"], {
      env,
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
    }),
    fetchOpenCodeLiveCatalog(bin, env),
  ]);

  const discoveredIds =
    idsResult.status === "fulfilled" ? parseOpenCodeModelsOutput(idsResult.value.stdout) : [];
  const live = liveResult.status === "fulfilled" ? liveResult.value : undefined;

  if (discoveredIds.length > 0 || live) {
    discoveredIdsCache.set(bin, {
      ids: discoveredIds.length > 0 ? discoveredIds : (cached?.ids ?? []),
      live: live ?? cached?.live,
      fetchedAt: Date.now(),
    });
  }

  const effectiveIds = discoveredIds.length > 0 ? discoveredIds : (cached?.ids ?? []);
  return buildOpenCodeModelOptions(effectiveIds, meta, live ?? cached?.live);
}

export async function resolveOpenCodeExecutable(
  bin: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ executable: string; useShell: boolean }> {
  const trimmed = bin.trim() || "opencode";
  if (process.platform !== "win32") {
    return { executable: trimmed, useShell: false };
  }
  if (/\.exe$/i.test(trimmed)) {
    return { executable: trimmed, useShell: false };
  }
  const checkNpmNative = (locatedPath: string): string | null => {
    const candidate = path.join(
      path.dirname(locatedPath),
      "node_modules",
      "@opencode",
      "cli",
      "bin",
      "opencode.exe"
    );
    return fs.existsSync(candidate) ? candidate : null;
  };
  if (fs.existsSync(trimmed)) {
    const native = checkNpmNative(trimmed);
    if (native) return { executable: native, useShell: false };
  }
  const candidates = locateLocalExecutables(trimmed, { env, extraWindowsExtensions: [".ps1"] });
  const directExe = candidates.find((c) => /\.exe$/i.test(c) && fs.existsSync(c));
  if (directExe) return { executable: directExe, useShell: false };
  for (const c of candidates) {
    const native = checkNpmNative(c);
    if (native) return { executable: native, useShell: false };
  }
  return { executable: candidates[0] ?? trimmed, useShell: false };
}
