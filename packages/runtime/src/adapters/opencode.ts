import { tokenUsage } from "../usage.js";
import { RequestClock, requestUsage } from "../request-timing.js";
import { probeOpenCodeAuthStatus } from "../auth-status.js";
import { truncateToolPreview } from "../preview.js";
import {
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  recordStreamedCommandDelta,
  type StreamedCommandOutputState,
} from "./codex-app.js";
import { setTimeout as waitForOutput } from "node:timers/promises";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import {
  hasQuestionAnswers,
  normalizeReasoningEffort,
  sortReasoningEfforts,
  type ApprovalActionType,
  type ApprovalPolicy,
  type AttachmentRecord,
  type McpServerConfig,
  type ReasoningEffort,
  type RuntimeEvent,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
  type ToolCallSnapshot,
  type UserQuestion,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { DEFAULT_ROUTING_GROUP_LABEL, detectGatewayLabel } from "../routing-gateway.js";

const execFileAsync = promisify(execFile);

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

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export interface OpenCodeMcpConfig {
  type: "local" | "remote";
  command?: string[];
  cwd?: string;
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauth?: false;
}

export interface OpenCodeFormOption {
  value?: string;
  label?: string;
  description?: string;
}

export interface OpenCodeFormField {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  placeholder?: string;
  default?: unknown;
  options?: Array<string | OpenCodeFormOption>;
  custom?: boolean;
}

export interface OpenCodeFormInfo {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: OpenCodeFormField[];
}

export interface OpenCodeFileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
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

async function requestOpenCodeApi(bin: string, apiPath: string): Promise<unknown> {
  try {
    const { stdout } = await execFileAsync(bin, ["api", "GET", apiPath], {
      shell: process.platform === "win32",
      timeout: 8000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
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
export async function fetchOpenCodeLiveCatalog(bin: string): Promise<OpenCodeLiveCatalog | undefined> {
  const [modelsRaw, providersRaw] = await Promise.all([
    requestOpenCodeApi(bin, "/api/model"),
    requestOpenCodeApi(bin, "/api/provider"),
  ]);
  let models = parseOpenCodeLiveModels(modelsRaw);
  if (Object.keys(models).length === 0) {
    // The first call after the service boots can return an empty catalog while it warms up.
    await delay(700);
    models = parseOpenCodeLiveModels(await requestOpenCodeApi(bin, "/api/model"));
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

export function readOpenCodeLocalMetadata(homeDir = os.homedir()): OpenCodeLocalMetadata {
  const configDir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(homeDir, ".config", "opencode");
  const stateDir = process.env.XDG_STATE_HOME
    ? path.join(process.env.XDG_STATE_HOME, "opencode")
    : path.join(homeDir, ".local", "state", "opencode");
  const cacheDir = process.env.XDG_CACHE_HOME
    ? path.join(process.env.XDG_CACHE_HOME, "opencode")
    : path.join(homeDir, ".cache", "opencode");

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

    const contextWindow = liveEntry?.contextLimit ?? catalog?.contextLimit;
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

export function buildOpenCodeSessionPermissions(policy: ApprovalPolicy): OpenCodePermissionRule[] {
  if (policy === "full-auto") {
    return [{ action: "*", resource: "*", effect: "allow" }];
  }
  // OpenCode's default `build` agent allows `*`. Override mutating actions to `ask`
  // so `ask-all` reliably prompts the host via `permission.asked`.
  return [
    { action: "edit", resource: "*", effect: "ask" },
    { action: "write", resource: "*", effect: "ask" },
    { action: "patch", resource: "*", effect: "ask" },
    { action: "bash", resource: "*", effect: "ask" },
    { action: "shell", resource: "*", effect: "ask" },
    { action: "external_directory", resource: "*", effect: "ask" },
    { action: "webfetch", resource: "*", effect: "ask" },
  ];
}

export function buildOpenCodeMcpConfigs(
  mcpServers: McpServerConfig[]
): Array<{ name: string; config: OpenCodeMcpConfig }> {
  const entries: Array<{ name: string; config: OpenCodeMcpConfig }> = [];
  for (const srv of mcpServers) {
    const name = srv.name?.trim();
    if (!name) continue;
    if (srv.transport === "http") {
      const url = srv.url?.trim();
      if (!url) continue;
      entries.push({
        name,
        config: {
          type: "remote",
          url,
          ...(srv.headers && Object.keys(srv.headers).length > 0 ? { headers: srv.headers } : {}),
          oauth: false,
        },
      });
    } else if (srv.command?.trim()) {
      entries.push({
        name,
        config: {
          type: "local",
          command: [srv.command.trim(), ...(srv.args ?? [])],
          ...(srv.env && Object.keys(srv.env).length > 0 ? { environment: srv.env } : {}),
        },
      });
    }
  }
  return entries;
}

export function buildOpenCodePromptFiles(
  attachments?: AttachmentRecord[],
  cwd?: string
): Array<{ uri: string; name?: string }> {
  if (!attachments || attachments.length === 0) return [];
  const files: Array<{ uri: string; name?: string }> = [];
  const seen = new Set<string>();
  for (const att of attachments) {
    if (!att.path) continue;
    const absPath = path.isAbsolute(att.path)
      ? att.path
      : cwd
        ? path.resolve(cwd, att.path)
        : "";
    if (!absPath || seen.has(absPath)) continue;
    try {
      const stat = fs.statSync(absPath);
      // OpenCode prompt attachments accept up to 20 MB
      if (!stat.isFile() || stat.size > 20 * 1024 * 1024) continue;
      seen.add(absPath);
      files.push({
        uri: pathToFileURL(absPath).href,
        ...(att.name ? { name: att.name } : {}),
      });
    } catch {
      // ignore missing/inaccessible attachment paths (prompt text still mentions path)
    }
  }
  return files;
}

export function parseUnifiedDiffLines(patch: string): string[] {
  const out: string[] = [];
  for (const rawLine of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (
      rawLine.startsWith("diff --git ") ||
      rawLine.startsWith("index ") ||
      rawLine.startsWith("--- ") ||
      rawLine.startsWith("+++ ") ||
      rawLine.startsWith("new file mode ") ||
      rawLine.startsWith("deleted file mode ") ||
      rawLine.startsWith("\\ No newline")
    ) {
      continue;
    }
    if (
      rawLine.startsWith("@@") ||
      rawLine.startsWith("+") ||
      rawLine.startsWith("-") ||
      rawLine.startsWith(" ")
    ) {
      out.push(rawLine);
    }
  }
  return out;
}

export function mapOpenCodeFormToUserQuestions(form: OpenCodeFormInfo): {
  questions: UserQuestion[];
  fieldByQuestion: Map<string, OpenCodeFormField>;
} {
  const questions: UserQuestion[] = [];
  const fieldByQuestion = new Map<string, OpenCodeFormField>();
  const usedPrompts = new Set<string>();

  for (const field of form.fields ?? []) {
    if (field.hidden) continue;
    let prompt = (field.title || field.description || field.key || form.title || "请补充信息").trim();
    if (!prompt) prompt = field.key || "请补充信息";
    if (usedPrompts.has(prompt)) {
      prompt = `${prompt} (${field.key})`;
    }
    usedPrompts.add(prompt);

    const header = field.title && field.description ? field.key.slice(0, 24) : undefined;
    let multiSelect = false;
    let options: UserQuestion["options"] = [];

    if (field.type === "boolean") {
      options = [
        { label: "是", description: "启用 / 同意" },
        { label: "否", description: "关闭 / 跳过" },
      ];
    } else if (Array.isArray(field.options) && field.options.length > 0) {
      multiSelect = field.type === "multiselect";
      options = field.options
        .map((opt) => {
          if (typeof opt === "string") return { label: opt };
          const label = (opt.label || opt.value || "").trim();
          return label ? { label, ...(opt.description ? { description: opt.description } : {}) } : null;
        })
        .filter((x): x is { label: string; description?: string } => Boolean(x));
    }

    if (options.length === 0) {
      const defLabel =
        field.default !== undefined && field.default !== null && String(field.default).trim()
          ? String(field.default).trim()
          : field.placeholder?.trim() || "使用默认";
      options = [{ label: defLabel, ...(field.description ? { description: field.description } : {}) }];
    }

    questions.push({ question: prompt, ...(header ? { header } : {}), multiSelect, options });
    fieldByQuestion.set(prompt, field);
  }

  return { questions, fieldByQuestion };
}

export function mapUserQuestionAnswersToFormAnswer(
  fieldByQuestion: Map<string, OpenCodeFormField>,
  answers: Record<string, string>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [questionText, field] of fieldByQuestion.entries()) {
    const raw = (answers[questionText] ?? "").trim();
    if (!raw) continue;
    if (field.type === "boolean") {
      result[field.key] = /^(true|yes|y|1|是)$/i.test(raw);
    } else if (field.type === "integer") {
      const n = Number.parseInt(raw, 10);
      result[field.key] = Number.isFinite(n) ? n : raw;
    } else if (field.type === "number") {
      const n = Number(raw);
      result[field.key] = Number.isFinite(n) ? n : raw;
    } else if (field.type === "multiselect") {
      const labels = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const mapOptionValue = (label: string): string => {
        if (!Array.isArray(field.options)) return label;
        for (const opt of field.options) {
          if (typeof opt !== "string" && (opt.label === label || opt.value === label)) {
            return opt.value ?? opt.label ?? label;
          }
        }
        return label;
      };
      result[field.key] = labels.map(mapOptionValue);
    } else {
      let mapped = raw;
      if (Array.isArray(field.options)) {
        for (const opt of field.options) {
          if (typeof opt !== "string" && (opt.label === raw || opt.value === raw)) {
            mapped = opt.value ?? opt.label ?? raw;
            break;
          }
        }
      }
      result[field.key] = mapped;
    }
  }
  return result;
}

export class SseEventParser {
  private buffer = "";

  feed(chunk: string): Array<{ event: string; data: string }> {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const events: Array<{ event: string; data: string }> = [];
    let sepIdx: number;
    while ((sepIdx = this.buffer.indexOf("\n\n")) !== -1) {
      const frame = this.buffer.slice(0, sepIdx);
      this.buffer = this.buffer.slice(sepIdx + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        events.push({ event, data: dataLines.join("\n") });
      }
    }
    return events;
  }
}

const MODELS_DISCOVERY_TTL_MS = 30_000;
const discoveredIdsCache = new Map<
  string,
  { ids: string[]; live?: OpenCodeLiveCatalog; fetchedAt: number }
>();

async function discoverOpenCodeModels(bin: string): Promise<RuntimeModelOption[]> {
  const meta = readOpenCodeLocalMetadata();
  await applyOpenCodeGatewayNames(meta);
  const cached = discoveredIdsCache.get(bin);
  if (cached && Date.now() - cached.fetchedAt < MODELS_DISCOVERY_TTL_MS) {
    return buildOpenCodeModelOptions(cached.ids, meta, cached.live);
  }

  const [idsResult, liveResult] = await Promise.allSettled([
    execFileAsync(bin, ["models"], {
      shell: process.platform === "win32",
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    }),
    fetchOpenCodeLiveCatalog(bin),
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
  bin: string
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
  try {
    const { stdout } = await execFileAsync("where.exe", [trimmed], {
      timeout: 3000,
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const directExe = candidates.find((c) => /\.exe$/i.test(c) && fs.existsSync(c));
    if (directExe) return { executable: directExe, useShell: false };
    for (const c of candidates) {
      const native = checkNpmNative(c);
      if (native) return { executable: native, useShell: false };
    }
  } catch {
    // Fall back to shell execution if `where.exe` fails
  }
  return { executable: trimmed, useShell: true };
}

export function buildOpenCodeRunArgs(params: {
  extraArgs?: string[];
  modelArg?: string;
  externalSessionId?: string;
  approvalPolicy?: ApprovalPolicy;
}): string[] {
  const args: string[] = [
    "run",
    "--format",
    "json",
    "--thinking",
    ...(params.extraArgs ?? []),
  ];
  if (params.approvalPolicy === "full-auto" || params.approvalPolicy === "auto-safe") {
    args.push("--auto");
  }
  if (params.modelArg) {
    args.push("--model", params.modelArg);
  }
  if (params.externalSessionId) {
    args.push("--session", params.externalSessionId);
  }
  return args;
}

export function buildOpenCodeStdinPrompt(
  prompt: string,
  systemPrompt?: string,
  isResumingSession = false
): string {
  if (!isResumingSession && systemPrompt?.trim()) {
    return `${systemPrompt.trim()}\n\n---\n\n${prompt}`;
  }
  return prompt;
}

export function getOpenCodeDbPath(homeDir = os.homedir()): string {
  return path.join(
    process.env.XDG_DATA_HOME || path.join(homeDir, ".local", "share"),
    "opencode",
    "opencode.db"
  );
}

// streamed is the end of the model stream. completed can include tool execution.
export function openCodeGenerationMs(time: unknown): number | undefined {
  const { firstToken, streamed } = (time ?? {}) as { firstToken?: number; streamed?: number };
  if (firstToken && streamed && Number.isSafeInteger(firstToken) && Number.isSafeInteger(streamed)
      && firstToken > 0 && streamed > firstToken) return streamed - firstToken;
}

export function readOpenCodeTimings(requests: { sessionId: string; messageId: string; output: number }[],
  dbPath = getOpenCodeDbPath()): Map<string, number> {
  const timings = new Map<string, number>();
  if (!requests.length || !fs.existsSync(dbPath)) return timings;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const query = db.prepare(`SELECT json_extract(data,'$.time.firstToken') AS firstToken,
      json_extract(data,'$.time.streamed') AS streamed FROM session_message
      WHERE id=? AND session_id=? AND type='assistant'
      AND json_extract(data,'$.tokens.output') + coalesce(json_extract(data,'$.tokens.reasoning'),0) = ?`);
    for (const { messageId, sessionId, output } of requests) {
      const ms = openCodeGenerationMs(query.get(messageId, sessionId, output));
      if (ms) timings.set(messageId, ms);
    }
  } catch {
    // Older or remote servers may not expose a local v2 database.
  } finally { db?.close(); }
  return timings;
}

export function readOpenCodeModelFromDb(
  params: { messageId?: string; sessionId?: string },
  dbPath = getOpenCodeDbPath()
): string | undefined {
  if (!params.messageId && !params.sessionId) return undefined;
  if (!fs.existsSync(dbPath)) return undefined;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let row: { providerID?: unknown; modelID?: unknown } | undefined;

    // 1. OpenCode v2 (`session_message`: data.model.providerID / data.model.id)
    const tryV2 = () => {
      if (params.messageId) {
        row = db!
          .prepare(
            `SELECT json_extract(data,'$.model.providerID') AS providerID, json_extract(data,'$.model.id') AS modelID
             FROM session_message WHERE id = ? LIMIT 1`
          )
          .get(params.messageId) as { providerID?: unknown; modelID?: unknown } | undefined;
      }
      if ((!row || typeof row.modelID !== "string" || !row.modelID.trim()) && params.sessionId) {
        row = db!
          .prepare(
            `SELECT json_extract(data,'$.model.providerID') AS providerID, json_extract(data,'$.model.id') AS modelID
             FROM session_message WHERE session_id = ? AND type = 'assistant'
               AND json_extract(data,'$.model.id') IS NOT NULL
             ORDER BY time_created DESC LIMIT 1`
          )
          .get(params.sessionId) as { providerID?: unknown; modelID?: unknown } | undefined;
      }
    };
    try {
      tryV2();
    } catch {
      // table may not exist on older OpenCode DBs
    }

    // 2. OpenCode v1 (`message`: data.providerID / data.modelID)
    if (!row || typeof row.modelID !== "string" || !row.modelID.trim()) {
      try {
        if (params.messageId) {
          row = db
            .prepare(
              `SELECT json_extract(data,'$.providerID') AS providerID, json_extract(data,'$.modelID') AS modelID
               FROM message WHERE id = ? LIMIT 1`
            )
            .get(params.messageId) as { providerID?: unknown; modelID?: unknown } | undefined;
        }
        if ((!row || typeof row.modelID !== "string" || !row.modelID.trim()) && params.sessionId) {
          row = db
            .prepare(
              `SELECT json_extract(data,'$.providerID') AS providerID, json_extract(data,'$.modelID') AS modelID
               FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'
               ORDER BY time_created DESC LIMIT 1`
            )
            .get(params.sessionId) as { providerID?: unknown; modelID?: unknown } | undefined;
        }
      } catch {
        // ignore missing legacy table
      }
    }

    const modelId = typeof row?.modelID === "string" ? row.modelID.trim() : "";
    if (!modelId) return undefined;
    const providerId = typeof row?.providerID === "string" ? row.providerID.trim() : "";
    return providerId && !modelId.includes("/") ? `${providerId}/${modelId}` : modelId;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function resolveOpenCodeUsageModel(params: {
  parsed: Record<string, unknown>;
  part: Record<string, unknown>;
  sessionId?: string;
  fallbackModel?: string;
  cache?: Map<string, string>;
  dbPath?: string;
}): string | undefined {
  const rawModel =
    (typeof params.part.modelID === "string" && params.part.modelID.trim()) ||
    (typeof params.parsed.modelID === "string" && params.parsed.modelID.trim()) ||
    (typeof params.part.model === "string" && params.part.model.trim()) ||
    (typeof params.parsed.model === "string" && params.parsed.model.trim()) ||
    "";
  const rawProvider =
    (typeof params.part.providerID === "string" && params.part.providerID.trim()) ||
    (typeof params.parsed.providerID === "string" && params.parsed.providerID.trim()) ||
    "";
  if (rawModel) {
    return rawProvider && !rawModel.includes("/") ? `${rawProvider}/${rawModel}` : rawModel;
  }
  const messageId =
    (typeof params.part.messageID === "string" && params.part.messageID.trim()) ||
    (typeof params.parsed.messageID === "string" && params.parsed.messageID.trim()) ||
    undefined;
  if (messageId && params.cache?.has(messageId)) {
    return params.cache.get(messageId);
  }
  const fromDb = readOpenCodeModelFromDb(
    { messageId, sessionId: params.sessionId },
    params.dbPath
  );
  if (fromDb) {
    if (messageId) params.cache?.set(messageId, fromDb);
    return fromDb;
  }
  return params.fallbackModel?.trim() || undefined;
}

function killChild(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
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

function classifyPermissionAction(action: string): ApprovalActionType {
  const lower = action.toLowerCase();
  if (/^(bash|shell|command|terminal)/.test(lower)) return "command";
  if (/^(edit|write|patch|apply_patch|multiedit|file)/.test(lower)) return "file_write";
  if (lower.startsWith("mcp") || lower.includes(":")) return "mcp_tool";
  return "other";
}

type CommandOutput = StreamedCommandOutputState & {
  shell?: { id: string; cursor: number; controller: AbortController };
};

function isCommandTool(name: string, args?: Record<string, unknown>): boolean {
  const shortName = name.trim().replace(/^mcp__.*__/, "");
  return (
    /^(shell|bash|powershell|command|run_command|commandexecution)$/i.test(shortName) ||
    (typeof args?.type === "string" && args.type.toLowerCase() === "commandexecution")
  );
}

function commandText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => part?.type === "text" && typeof part.text === "string" ? part.text : "").join("");
}

function progressDelta(state: CommandOutput, text: string): string {
  // Progress may be a cumulative snapshot or an independent chunk. Once the
  // full prefix is evicted, check the retained tail at its original offset.
  const prefix = state.fullText ?? state.tail;
  return text.startsWith(prefix, state.emittedChars - prefix.length)
    ? text.slice(state.emittedChars)
    : text;
}

function extractToolContentPreview(content: unknown, fallback?: string): string | undefined {
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (part && typeof part === "object") {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string" && obj.text.trim()) {
          texts.push(obj.text);
        } else if (typeof obj.uri === "string") {
          texts.push(`[file: ${obj.name || obj.uri}]`);
        }
      }
    }
    const joined = texts.join("\n").trim();
    if (joined) return truncateToolPreview(joined);
  }
  if (typeof content === "string" && content.trim()) {
    return truncateToolPreview(content);
  }
  return fallback?.trim() ? truncateToolPreview(fallback) : undefined;
}

function isFileEditToolName(toolName: string): boolean {
  return /^(edit|write|patch|apply_patch|multiedit|str_replace|create_file|file_edit|file_write)$/i.test(
    toolName.trim()
  );
}

function extractToolFilePath(input: Record<string, unknown>, metadata?: Record<string, unknown>): string | undefined {
  for (const candidate of [
    metadata?.filePath,
    metadata?.path,
    metadata?.file,
    input.filePath,
    input.file_path,
    input.path,
    input.file,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function extractMetadataFilePatch(
  toolName: string,
  input: Record<string, unknown>,
  metadata?: Record<string, unknown>
): ToolCallSnapshot["filePatch"] | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const rawDiff =
    typeof metadata.diff === "string"
      ? metadata.diff
      : typeof metadata.patch === "string"
        ? metadata.patch
        : typeof (metadata.filediff as { patch?: unknown } | undefined)?.patch === "string"
          ? String((metadata.filediff as { patch: string }).patch)
          : undefined;
  if (!rawDiff) return undefined;
  const lines = parseUnifiedDiffLines(rawDiff);
  if (lines.length === 0) return undefined;
  const filePath =
    extractToolFilePath(input, metadata) ||
    (typeof (metadata.filediff as { file?: unknown } | undefined)?.file === "string"
      ? String((metadata.filediff as { file: string }).file)
      : undefined);
  if (!filePath) return undefined;
  const isCreate =
    /^write$/i.test(toolName) ||
    metadata.status === "added" ||
    (metadata.filediff as { status?: unknown } | undefined)?.status === "added";
  return {
    path: filePath,
    kind: isCreate ? "create" : "update",
    lines,
  };
}

function extractTodoPlanSteps(
  toolName: string,
  input: Record<string, unknown>
): Array<{ title: string; status: string }> | undefined {
  if (!/^(todowrite|todo_write|update_plan|write_todos)$/i.test(toolName.trim())) return undefined;
  const raw = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.steps)
      ? input.steps
      : Array.isArray(input.plan)
        ? input.plan
        : null;
  if (!raw) return undefined;
  const steps: Array<{ title: string; status: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = String(obj.content || obj.title || obj.step || "").trim();
    if (!title) continue;
    steps.push({ title, status: String(obj.status || "pending") });
  }
  return steps.length > 0 ? steps : undefined;
}

function normalizePathForMatch(p: string, cwd: string): string {
  const abs = path.isAbsolute(p) ? p : path.resolve(cwd, p);
  return abs.replace(/\\/g, "/").toLowerCase();
}

export interface OpenCodeServerConnection {
  baseUrl: string;
  authHeader: string;
  close(): void;
}

async function spawnOpenCodeServer(params: {
  binary: string;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<OpenCodeServerConnection> {
  const { executable, useShell } = await resolveOpenCodeExecutable(params.binary);
  const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: params.cwd || process.cwd(),
    env: { ...process.env, ...params.env },
    shell: useShell,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    killChild(child);
  };

  let output = "";
  const timeoutMs = params.timeoutMs ?? 12_000;

  try {
    const { baseUrl, password } = await new Promise<{ baseUrl: string; password: string }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `OpenCode Server 启动超时（${timeoutMs}ms）：${output.trim().slice(-400) || "无输出"}`
            )
          );
        }, timeoutMs);

        const check = () => {
          const urlMatch = output.match(/server listening on (https?:\/\/\S+)/i);
          const passMatch = output.match(/server password (\S+)/i);
          if (urlMatch && passMatch) {
            clearTimeout(timer);
            resolve({ baseUrl: urlMatch[1].replace(/\/+$/, ""), password: passMatch[1] });
          }
        };

        const onData = (buf: Buffer) => {
          output = (output + buf.toString("utf-8")).slice(-8000);
          check();
        };

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(
            new Error(
              `OpenCode Server 启动失败 (code=${code ?? "unknown"}): ${output.trim().slice(-400)}`
            )
          );
        });
      }
    );

    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    return { baseUrl, authHeader, close };
  } catch (err) {
    close();
    throw err;
  }
}

type PendingApprovalEntry =
  | { kind: "permission"; requestId: string }
  | { kind: "form"; formId: string; fieldByQuestion: Map<string, OpenCodeFormField> };

/**
 * Persistent OpenCode v2 Server session backed by `opencode serve` HTTP + SSE.
 * Supports:
 * - Isolated per-session MCP injection (including `haoagent-hub`) via `/api/experimental/mcp/{server}`
 * - Native system prompt injection via `/api/experimental/session/{id}/instructions/entries/{key}`
 * - Bidirectional permission approval (`permission.asked` -> `/permission/{id}/reply`)
 * - Interactive user forms (`form.created` -> `/form/{id}/reply` via `human_input`)
 * - Real-time streaming deltas (text, reasoning, tool calls, progress heartbeats, retry notices, compaction, todo plans)
 * - Structured `filePatch` extraction via tool metadata & `/api/session/{id}/diff`
 * - Exact model ID & token usage from `session.step.started` / `session.step.ended`
 * - Native file/image attachments via `POST /api/session/{id}/prompt`
 * - Graceful turn interrupt via `POST /api/session/{id}/interrupt`
 */
export class OpenCodeServerSession implements RuntimeSession {
  readonly id = `opencode_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private conn: OpenCodeServerConnection | null = null;
  private sseAbort: AbortController | null = null;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private turnFinished = false;
  private cancelled = false;
  private closed = false;
  private accumulatedText = "";
  private thoughtState = { hasEmitted: false, needSeparator: false };
  private currentStepModel?: string;
  private fallbackUsageModel?: string;
  private stepCount = 0;
  private stepId?: string;
  private stepClock = new RequestClock();
  private stepHasTools = false;
  private stepHasReasoning = false;
  private compactionIndex = 0;
  private toolCalls = new Map<string, ToolCallSnapshot>();
  private toolNames = new Map<string, string>();
  private commandOutputs = new Map<string, CommandOutput>();
  private diffSnapshotByFile = new Map<string, string>();
  private pendingApprovals = new Map<string, PendingApprovalEntry>();
  private modelRef?: OpenCodeModelRef;

  constructor(
    private readonly options: StartSessionOptions,
    private readonly customConnection?: OpenCodeServerConnection
  ) {
    this.externalSessionId = options.reviewOnly ? undefined : options.resumeExternalSessionId;
  }

  private async requestJson<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<{ status: number; data: T | null; rawText: string }> {
    if (!this.conn) throw new Error("OpenCode Server 未连接");
    const headers: Record<string, string> = {
      Authorization: this.conn.authHeader,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.conn.baseUrl}${apiPath}`, {
      method,
      headers,
      signal,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const rawText = await res.text();
    let parsed: T | null = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as T;
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, data: parsed, rawText };
  }

  async init(): Promise<void> {
    const meta = readOpenCodeLocalMetadata();
    const configuredModel = this.options.runtimeConfig.model?.trim();
    const effectiveModel = configuredModel || meta.defaultModel;
    const effectiveEffort =
      this.options.runtimeConfig.reasoningEffort ||
      (effectiveModel ? meta.variants[effectiveModel] : undefined);
    this.fallbackUsageModel = effectiveModel;
    this.modelRef = effectiveModel
      ? parseOpenCodeModelRef(
          effectiveModel,
          effectiveEffort,
          meta.catalogModels[effectiveModel]?.reasoningEfforts
        )
      : undefined;

    this.conn =
      this.customConnection ??
      (await spawnOpenCodeServer({
        binary: this.options.runtimeConfig.binary || "opencode",
        cwd: this.options.cwd || process.cwd(),
        env: this.options.runtimeConfig.env,
      }));

    // 1. Inject per-session MCP servers (haoagent-hub + global + bot extra MCPs) without mutating global config
    const mcpConfigs = buildOpenCodeMcpConfigs(this.options.reviewOnly ? [] : this.options.mcpServers);
    if (mcpConfigs.length > 0) {
      await Promise.allSettled(
        mcpConfigs.map(({ name, config }) =>
          this.requestJson("PUT", `/api/experimental/mcp/${encodeURIComponent(name)}`, { config })
        )
      );
    }

    // 2. Start persistent SSE stream before creating/prompting session so no events are missed
    await this.connectEventStream();

    // 3. Resume existing session or create new session with permissions & model
    const permissions: OpenCodePermissionRule[] = this.options.reviewOnly
      ? [{ action: "*", resource: "*", effect: "deny" }]
      : buildOpenCodeSessionPermissions(this.options.approvalPolicy);
    let sessionOk = false;
    if (this.externalSessionId) {
      const existing = await this.requestJson<{ data?: { id?: string } }>(
        "GET",
        `/api/session/${encodeURIComponent(this.externalSessionId)}`
      );
      if (existing.status === 200 && existing.data?.data?.id) {
        sessionOk = true;
        await this.requestJson(
          "PATCH",
          `/api/session/${encodeURIComponent(this.externalSessionId)}`,
          { permissions }
        );
        if (this.modelRef) {
          await this.requestJson(
            "POST",
            `/api/session/${encodeURIComponent(this.externalSessionId)}/model`,
            { model: this.modelRef }
          ).catch(() => {});
        }
      }
    }

    if (!sessionOk) {
      const created = await this.requestJson<{ data?: { id?: string; permissions?: OpenCodePermissionRule[] } }>("POST", "/api/session", {
        location: { directory: this.options.cwd || process.cwd() },
        title: this.options.botName || "haoAgent",
        ...(this.modelRef ? { model: this.modelRef } : {}),
        permissions,
      });
      const sid = created.data?.data?.id;
      if (created.status < 200 || created.status >= 300 || !sid) {
        throw new Error(
          `OpenCode 创建会话失败 (${created.status}): ${created.rawText.slice(0, 300)}`
        );
      }
      this.externalSessionId = sid;
      const rules = created.data?.data?.permissions;
      if (this.options.reviewOnly && (!Array.isArray(rules) || rules.length !== 1 ||
          rules[0]?.action !== "*" || rules[0].resource !== "*" || rules[0].effect !== "deny")) {
        throw new Error("OpenCode 未确认禁用工具，请更新 OpenCode 后重试");
      }
    }

    // 4. Inject system prompt natively into OpenCode session instructions
    if (!this.options.reviewOnly && this.options.systemPrompt?.trim() && this.externalSessionId) {
      await this.requestJson(
        "PUT",
        `/api/experimental/session/${encodeURIComponent(this.externalSessionId)}/instructions/entries/haoagent-system`,
        { value: this.options.systemPrompt.trim() }
      ).catch(() => {});
    }
  }

  private async connectEventStream(): Promise<void> {
    if (!this.conn) throw new Error("OpenCode Server 未连接");
    const abort = new AbortController();
    this.sseAbort = abort;

    const res = await fetch(`${this.conn.baseUrl}/api/event`, {
      method: "GET",
      headers: {
        Authorization: this.conn.authHeader,
        Accept: "text/event-stream",
      },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`OpenCode SSE 事件流连接失败 (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();

    void (async () => {
      try {
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          const frames = parser.feed(decoder.decode(value, { stream: true }));
          for (const frame of frames) {
            await this.handleSseFrame(frame.event, frame.data);
          }
        }
      } catch (err) {
        if (!this.closed && !abort.signal.aborted && this.activeQueue && !this.turnFinished) {
          this.activeQueue.push({
            type: "error",
            code: "OPENCODE_SSE_ERROR",
            message: err instanceof Error ? err.message : "OpenCode 事件流中断",
          });
          this.finishTurn("error");
        }
      } finally {
        if (!this.closed && this.activeQueue && !this.turnFinished) {
          this.finishTurn(this.cancelled ? "cancelled" : "error");
        }
      }
    })();
  }

  private finishTurn(stopReason: "end_turn" | "cancelled" | "error"): void {
    if (this.turnFinished || !this.activeQueue) return;
    this.turnFinished = true;
    this.clearCommandOutputs();
    const queue = this.activeQueue;
    this.activeQueue = null;
    queue.push({
      type: "turn_complete",
      stopReason,
      finalText: this.accumulatedText,
      ...(this.stepCount > 0 ? { nativeTurns: this.stepCount } : {}),
    });
    queue.end();
  }

  private async refreshSessionDiffs(): Promise<OpenCodeFileDiff[]> {
    if (!this.externalSessionId || !this.conn) return [];
    try {
      const res = await this.requestJson<{ data?: OpenCodeFileDiff[] }>(
        "GET",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/diff`
      );
      return Array.isArray(res.data?.data) ? res.data.data : [];
    } catch {
      return [];
    }
  }

  private async attachSessionDiffPatch(
    callId: string,
    toolCall: ToolCallSnapshot,
    queue: AsyncEventQueue<RuntimeEvent>
  ): Promise<void> {
    const diffs = await this.refreshSessionDiffs();
    if (diffs.length === 0) return;

    const targetPath = extractToolFilePath(toolCall.args);
    const targetNorm = targetPath ? normalizePathForMatch(targetPath, this.options.cwd || process.cwd()) : null;

    let matched: OpenCodeFileDiff | undefined;
    for (const d of diffs) {
      const prevPatch = this.diffSnapshotByFile.get(d.file);
      const changed = prevPatch !== d.patch;
      this.diffSnapshotByFile.set(d.file, d.patch);
      if (targetNorm && normalizePathForMatch(d.file, this.options.cwd || process.cwd()) === targetNorm) {
        matched = d;
      } else if (!matched && changed) {
        matched = d;
      }
    }

    if (!matched || !matched.patch) return;
    const lines = parseUnifiedDiffLines(matched.patch);
    if (lines.length === 0) return;
    const updated: ToolCallSnapshot = {
      ...toolCall,
      filePatch: {
        path: targetPath || matched.file,
        kind: matched.status === "added" ? "create" : "update",
        lines,
      },
    };
    this.toolCalls.set(callId, updated);
    if (this.activeQueue === queue && !this.turnFinished) {
      queue.push({ type: "tool_call", toolCall: updated });
    }
  }

  private clearCommandOutputs(): void {
    for (const state of this.commandOutputs.values()) state.shell?.controller.abort();
    this.commandOutputs.clear();
  }

  private emitCommandOutput(callId: string, state: CommandOutput, delta: string): void {
    if (!delta) return;
    recordStreamedCommandDelta(state, delta);
    this.activeQueue?.push({ type: "tool_output", callId, delta, stream: "combined" });
  }

  // OpenCode 2.6.4 sends only metadata.shellID on progress. Its shell.output
  // API returns combined output and an absolute byte cursor, including while running.
  private async readShellOutput(callId: string, state: CommandOutput, follow: boolean): Promise<void> {
    const shell = state.shell;
    if (!shell) return;
    const signal = follow
      ? shell.controller.signal
      : AbortSignal.any([shell.controller.signal, AbortSignal.timeout(1500)]);
    try {
      while (!signal.aborted) {
        const res = await this.requestJson<{ data?: { output: string; cursor: number; size: number } }>(
          "GET", `/api/shell/${encodeURIComponent(shell.id)}/output?cursor=${shell.cursor}`, undefined, signal
        );
        const page = res.data?.data;
        if (signal.aborted || res.status !== 200 || !page || typeof page.output !== "string") return;
        if (!Number.isSafeInteger(page.cursor) || page.cursor < shell.cursor) return;
        if (page.cursor > shell.cursor) {
          shell.cursor = page.cursor;
          this.emitCommandOutput(callId, state, page.output);
          if (shell.cursor < page.size) continue;
        }
        if (!follow) return;
        await waitForOutput(300, undefined, { signal });
      }
    } catch {
      // Cancellation or unavailable shell endpoint: success still carries a preview.
    }
  }

  private async handleSseFrame(eventName: string, rawData: string): Promise<void> {
    const queue = this.activeQueue;
    if (!queue || this.turnFinished) return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    const evType = String(payload.type || eventName || "").replace(/^session\.next\./, "session.");
    const data = (payload.data as Record<string, unknown>) ?? payload;

    // Filter events strictly to this session
    const evSessionId =
      typeof data.sessionID === "string"
        ? data.sessionID
        : typeof (data.form as { sessionID?: unknown } | undefined)?.sessionID === "string"
          ? String((data.form as { sessionID: string }).sessionID)
          : undefined;
    if (evSessionId && this.externalSessionId && evSessionId !== this.externalSessionId) {
      return;
    }

    const messageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID || undefined : undefined;
    const sameStep = !this.stepId || !messageId || messageId === this.stepId;
    if (evType === "session.step.started") {
      this.stepCount += 1;
      this.stepId = messageId;
      this.stepClock.reset();
      this.stepHasTools = this.stepHasReasoning = false;
      const stepModel = formatOpenCodeModelRef(
        data.model as { providerID?: unknown; id?: unknown } | undefined
      );
      this.currentStepModel = stepModel || undefined;
      queue.push({ type: "runtime_activity", phase: "thinking" });
      return;
    }

    if (evType === "session.reasoning.started") {
      if (this.thoughtState.hasEmitted) {
        this.thoughtState.needSeparator = true;
      }
      queue.push({ type: "runtime_activity", phase: "thinking" });
      return;
    }

    if (evType === "session.reasoning.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        if (sameStep) {
          this.stepHasReasoning = true;
          this.stepClock.delta();
        }
        const text = this.thoughtState.needSeparator ? `\n\n${delta}` : delta;
        this.thoughtState.needSeparator = false;
        this.thoughtState.hasEmitted = true;
        queue.push({ type: "thought_delta", text });
      }
      return;
    }

    if (evType === "session.text.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        if (sameStep) this.stepClock.delta();
        this.accumulatedText += delta;
        queue.push({ type: "text_delta", text: delta });
      }
      return;
    }

    const toolCallId = String(data.callID || data.id || "");
    if (sameStep && evType.startsWith("session.tool.")) this.stepHasTools = true;
    if (evType === "session.tool.input.started") {
      const callId = toolCallId || crypto.randomBytes(4).toString("hex");
      const toolName = String(data.name || data.tool || "tool");
      this.toolNames.set(callId, toolName);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args: {},
        status: "running",
        ...(isCommandTool(toolName) ? { supportsLiveOutput: true } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      queue.push({ type: "runtime_activity" });
      return;
    }

    if (evType === "session.tool.called") {
      const callId = toolCallId || crypto.randomBytes(4).toString("hex");
      const prev = this.toolCalls.get(callId);
      const toolName = String(data.name || data.tool || prev?.toolName || "tool");
      this.toolNames.set(callId, toolName);
      const args = (data.input as Record<string, unknown>) ?? prev?.args ?? {};
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args,
        status: "running",
        ...(isCommandTool(toolName, args) ? { supportsLiveOutput: true } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      const steps = extractTodoPlanSteps(toolName, args);
      if (steps) queue.push({ type: "plan_update", steps });
      return;
    }

    if (evType === "session.tool.progress") {
      queue.push({ type: "runtime_activity" });
      const call = this.toolCalls.get(toolCallId);
      if (call?.status !== "running" || !call.supportsLiveOutput || this.cancelled) return;
      const state: CommandOutput = this.commandOutputs.get(toolCallId) ?? createStreamedCommandOutputState();
      this.commandOutputs.set(toolCallId, state);
      const text = commandText(data.content);
      const shellId = (data.metadata as { shellID?: unknown } | undefined)?.shellID;
      if (text) {
        state.shell?.controller.abort();
        state.shell = undefined;
        this.emitCommandOutput(toolCallId, state, progressDelta(state, text));
      } else if (typeof shellId === "string" && shellId && !state.shell && !state.receivedDelta) {
        state.shell = { id: shellId, cursor: 0, controller: new AbortController() };
        void this.readShellOutput(toolCallId, state, true);
      }
      return;
    }

    if (evType === "session.tool.success") {
      const callId = toolCallId;
      if (!callId) return;
      const prev = this.toolCalls.get(callId);
      const toolName = this.toolNames.get(callId) || prev?.toolName || "tool";
      const args = prev?.args ?? {};
      const metadata = (data.metadata as Record<string, unknown>) ?? undefined;
      const state = this.commandOutputs.get(callId);
      if (state) {
        state.shell?.controller.abort();
        if (state.shell && metadata?.truncated === true) {
          // A truncated success payload cannot supply the final bytes by prefix.
          state.shell.controller = new AbortController();
          await this.readShellOutput(callId, state, false);
          if (this.activeQueue !== queue) return;
        } else if (state.receivedDelta || (state.shell && metadata?.status === "completed")) {
          // A short foreground command can finish before the first nonempty page.
          this.emitCommandOutput(callId, state, computeMissingCommandOutput(state, commandText(data.content)));
        }
        this.commandOutputs.delete(callId);
      }
      const preview = extractToolContentPreview(data.content);
      const filePatch = extractMetadataFilePatch(toolName, args, metadata);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args,
        status: "completed",
        ...(preview ? { resultPreview: preview } : {}),
        ...(filePatch ? { filePatch } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      const steps = extractTodoPlanSteps(toolName, args);
      if (steps) queue.push({ type: "plan_update", steps });
      if (!filePatch && isFileEditToolName(toolName)) {
        void this.attachSessionDiffPatch(callId, snap, queue);
      }
      return;
    }

    if (evType === "session.tool.failed") {
      const callId = toolCallId;
      if (!callId) return;
      this.commandOutputs.get(callId)?.shell?.controller.abort();
      this.commandOutputs.delete(callId);
      const prev = this.toolCalls.get(callId);
      const toolName = this.toolNames.get(callId) || prev?.toolName || "tool";
      const errObj = (data.error as { message?: string } | undefined) ?? undefined;
      const preview = extractToolContentPreview(data.content, errObj?.message);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args: prev?.args ?? {},
        status: "error",
        ...(preview ? { resultPreview: preview } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      return;
    }

    if (evType === "session.step.ended" || evType === "session.step.failed") {
      const modelId = this.currentStepModel || this.fallbackUsageModel;
      const usage = tokenUsage("opencode", data.tokens, modelId, data.cost);
      if (usage) {
        const id = messageId ?? this.stepId;
        const key = id ?? `step:${this.stepCount}`;
        const hidden = !!(data.tokens as { reasoning?: number })?.reasoning && !this.stepHasReasoning;
        const native = openCodeGenerationMs(data.time ?? data) ??
          (id && this.externalSessionId && !this.customConnection
            ? readOpenCodeTimings([{ sessionId: this.externalSessionId, messageId: id, output: usage.output }]).get(id)
            : undefined);
        const ms = native ?? (sameStep && !this.stepHasTools && !hidden ? this.stepClock.duration() : undefined);
        queue.push(requestUsage(key, usage, ms));
      }
      if (sameStep) this.stepClock.reset();
      return;
    }

    if (evType === "session.retry.scheduled") {
      this.stepClock.reset();
      this.stepHasReasoning = false;
      const attempt = typeof data.attempt === "number" ? data.attempt : 1;
      const at = typeof data.at === "number" ? data.at : Date.now();
      const delaySec = Math.max(1, Math.ceil((at - Date.now()) / 1000));
      const errObj = data.error as { message?: string; status?: number } | undefined;
      const cause = errObj?.status
        ? `HTTP ${errObj.status}${errObj.message ? ` · ${errObj.message}` : ""}`
        : errObj?.message || "上游请求异常";
      queue.push({
        type: "runtime_notice",
        message: `OpenCode 请求未成功（${cause}），${delaySec} 秒后重试（第 ${attempt} 次）。请检查网络或中转服务。`,
      });
      return;
    }

    if (evType === "session.status") {
      const st = data.status as { type?: string; message?: string; attempt?: number; next?: number } | undefined;
      if (st?.type === "retry") {
        this.stepClock.reset();
        this.stepHasReasoning = false;
        const delaySec =
          typeof st.next === "number" ? Math.max(1, Math.ceil((st.next - Date.now()) / 1000)) : 3;
        queue.push({
          type: "runtime_notice",
          message: `OpenCode 正在重试（第 ${st.attempt ?? 1} 次，约 ${delaySec} 秒后）：${st.message || "上游限流或网络异常"}`,
        });
      } else if (st?.type === "busy") {
        queue.push({ type: "runtime_activity" });
      }
      return;
    }

    if (evType === "session.compaction.started") {
      this.compactionIndex++;
      this.stepClock.reset();
      queue.push({ type: "runtime_activity", phase: "compacting" });
      return;
    }

    if (evType === "session.compaction.ended") {
      const compactModel = formatOpenCodeModelRef(
        data.model as { providerID?: unknown; id?: unknown } | undefined
      );
      const usage = tokenUsage("opencode", data.tokens, compactModel || this.currentStepModel || this.fallbackUsageModel, data.cost);
      if (usage) queue.push({ type: "usage", usage, key: `compaction:${messageId ?? data.id ?? this.compactionIndex}` });
      this.stepClock.reset();
      queue.push({ type: "compaction" });
      return;
    }

    if (evType === "permission.asked") {
      const requestId = typeof data.id === "string" ? data.id : "";
      if (!requestId) return;
      const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
      const action = String(data.action || "tool");
      const resources = Array.isArray(data.resources)
        ? data.resources.map((r) => String(r))
        : [];
      const summary =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : resources.length > 0
            ? `${action}: ${resources.join(", ")}`
            : action;
      this.pendingApprovals.set(approvalId, { kind: "permission", requestId });
      queue.push({
        type: "approval_request",
        approvalId,
        actionType: classifyPermissionAction(action),
        summary,
        detail: {
          toolName: action,
          resources,
          metadata: data.metadata ?? {},
          requestId,
        },
      });
      return;
    }

    if (evType === "form.created") {
      const form = data.form as OpenCodeFormInfo | undefined;
      if (!form?.id || !Array.isArray(form.fields) || form.fields.length === 0) return;
      const { questions, fieldByQuestion } = mapOpenCodeFormToUserQuestions(form);
      if (questions.length === 0) return;
      const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
      this.pendingApprovals.set(approvalId, {
        kind: "form",
        formId: form.id,
        fieldByQuestion,
      });
      queue.push({
        type: "approval_request",
        approvalId,
        actionType: "human_input",
        summary: form.title || questions[0].question,
        detail: {
          toolName: "AskUserQuestion",
          input: { questions },
          formId: form.id,
        },
      });
      return;
    }

    if (evType === "session.execution.succeeded") {
      this.finishTurn(this.cancelled ? "cancelled" : "end_turn");
      return;
    }

    if (evType === "session.execution.interrupted") {
      this.finishTurn("cancelled");
      return;
    }

    if (evType === "session.execution.failed") {
      const errObj = data.error as { message?: string } | undefined;
      queue.push({
        type: "error",
        code: "OPENCODE_TURN_ERROR",
        message: errObj?.message || "OpenCode 执行失败",
      });
      this.finishTurn(this.cancelled ? "cancelled" : "error");
    }
  }

  sendTurn(prompt: string, attachments?: AttachmentRecord[]): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.activeQueue = queue;
    this.turnFinished = false;
    this.cancelled = false;
    this.accumulatedText = "";
    this.thoughtState = { hasEmitted: false, needSeparator: false };
    this.stepCount = 0;
    this.compactionIndex = 0;
    this.currentStepModel = this.stepId = undefined;
    this.stepClock.reset();
    this.stepHasTools = this.stepHasReasoning = false;
    this.toolCalls.clear();
    this.toolNames.clear();
    this.clearCommandOutputs();

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }

    const files = buildOpenCodePromptFiles(attachments, this.options.cwd);

    void (async () => {
      try {
        // Snapshot current diffs before the turn so per-tool diffs can detect new changes accurately
        const initialDiffs = await this.refreshSessionDiffs();
        this.diffSnapshotByFile.clear();
        for (const d of initialDiffs) this.diffSnapshotByFile.set(d.file, d.patch);

        if (!this.externalSessionId) {
          throw new Error("OpenCode 会话尚未初始化");
        }
        const res = await this.requestJson(
          "POST",
          `/api/session/${encodeURIComponent(this.externalSessionId)}/prompt`,
          {
            text: this.options.reviewOnly ? buildOpenCodeStdinPrompt(prompt, this.options.systemPrompt) : prompt,
            ...(files.length > 0 ? { files } : {}),
          }
        );
        if (res.status < 200 || res.status >= 300) {
          throw new Error(
            `OpenCode 发送消息失败 (${res.status}): ${res.rawText.slice(0, 300)}`
          );
        }
      } catch (err) {
        if (!this.cancelled && !this.turnFinished) {
          queue.push({
            type: "error",
            code: "OPENCODE_PROMPT_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        this.finishTurn(this.cancelled ? "cancelled" : "error");
      }
    })();

    return queue;
  }

  async resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    reason?: string,
    answers?: Record<string, string>
  ): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending || !this.externalSessionId) {
      throw new Error("运行时提问或审批已结束");
    }
    this.pendingApprovals.delete(approvalId);

    if (pending.kind === "permission") {
      const res = await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/permission/${encodeURIComponent(pending.requestId)}/reply`,
        {
          decision: decision === "allow" ? "once" : "reject",
          ...(reason?.trim() ? { message: reason.trim() } : {}),
        }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenCode 审批回复失败 (${res.status}): ${res.rawText.slice(0, 200)}`);
      }
      return;
    }

    // Interactive form reply / cancel
    const questions = Array.from(pending.fieldByQuestion.keys()).map((question) => ({
      question,
      multiSelect: false,
      options: [],
    }));
    if (decision === "allow" && hasQuestionAnswers(questions, answers)) {
      const mapped = mapUserQuestionAnswersToFormAnswer(pending.fieldByQuestion, answers);
      const res = await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/form/${encodeURIComponent(pending.formId)}/reply`,
        { answer: mapped }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenCode 表单回复失败 (${res.status}): ${res.rawText.slice(0, 200)}`);
      }
    } else {
      await this.requestJson(
        "DELETE",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/form/${encodeURIComponent(pending.formId)}`
      ).catch(() => {});
    }
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    this.clearCommandOutputs();
    const sid = this.externalSessionId;
    if (sid && this.conn) {
      // Reject/cancel any outstanding approvals/forms so the turn unblocks cleanly
      const pendingEntries = Array.from(this.pendingApprovals.entries());
      this.pendingApprovals.clear();
      await Promise.allSettled(
        pendingEntries.map(([, entry]) =>
          entry.kind === "permission"
            ? this.requestJson(
                "POST",
                `/api/session/${encodeURIComponent(sid)}/permission/${encodeURIComponent(entry.requestId)}/reply`,
                { decision: "reject", message: "用户取消了当前轮次" }
              )
            : this.requestJson(
                "DELETE",
                `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(entry.formId)}`
              )
        )
      );
      await this.requestJson("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`).catch(
        () => {}
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelled = true;
    this.pendingApprovals.clear();
    try {
      this.sseAbort?.abort();
    } catch {
      // ignore
    }
    this.sseAbort = null;
    this.finishTurn("cancelled");
    if (this.options.reviewOnly && this.externalSessionId) {
      await this.requestJson("DELETE", `/api/session/${encodeURIComponent(this.externalSessionId)}`,
        undefined, AbortSignal.timeout(2000)).catch(() => {});
    }
    this.conn?.close();
    this.conn = null;
  }
}

export class OpenCodeAdapter implements AgentRuntimeAdapter {
  readonly type = "opencode" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "opencode";
    const meta = {
      type: "opencode" as const,
      displayName: "OpenCode CLI",
      description: "开源终端编程智能体（opencode），支持持久化 v2 Server、MCP 注入、双向审批与多模型供应商",
      installCommand: "npm install -g @opencode/cli",
      updateCommand: "npm install -g @opencode/cli@latest",
      loginCommand: "opencode auth login",
      docsUrl: "https://opencode.ai/docs/cli/",
      isDebug: false,
      models: [],
      automaticApproval: {
        available: false,
        reason: "OpenCode CLI 原生不支持 AI 自动审查，仅支持「请求批准」与「完全权限」",
      },
    };

    try {
      const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 4000,
        windowsHide: true,
      });
      let resolvedPath = bin;
      const locatePromise = (async () => {
        try {
          const locateCmd = process.platform === "win32" ? "where" : "which";
          const loc = await execFileAsync(locateCmd, [bin], {
            shell: process.platform === "win32",
            timeout: 3000,
            windowsHide: true,
          });
          const firstLine = loc.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
          if (firstLine) resolvedPath = firstLine.trim();
        } catch {
          // fallback to bin
        }
      })();
      const [models, rawAuth] = await Promise.all([
        discoverOpenCodeModels(bin),
        probeOpenCodeAuthStatus(bin),
        locatePromise,
      ]);
      const hasBuiltInFreeModels = models.some((m) => m.id.startsWith("opencode/"));
      let auth = rawAuth;
      if (hasBuiltInFreeModels) {
        if (rawAuth.authStatus === "unauthenticated" || rawAuth.authStatus === "unknown") {
          auth = {
            authStatus: "free",
            authLabel: "免费可用",
            authDetail: "未配置付费凭证，可直接使用 OpenCode 内置免费模型",
          };
        } else if (rawAuth.authStatus === "configured" && rawAuth.authDetail) {
          auth = {
            ...rawAuth,
            authDetail: `${rawAuth.authDetail}（另含内置免费模型）`,
          };
        }
      }
      const version = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || "installed";
      return { ...meta, available: true, version, binaryPath: resolvedPath, models, ...auth };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 OpenCode CLI (${bin})，可按需点击安装或配置自定义路径`,
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new OpenCodeServerSession(options);
    try {
      await session.init();
      return session;
    } catch (err) {
      await session.close();
      throw err;
    }
  }
}
