import { tokenUsage } from "../usage.js";
import { requestUsage } from "../request-timing.js";
import { extractTodoPlanSteps } from "../shared/plan-extract.js";
import {
  buildFilePatchFromSnapshot,
  captureFileSnapshot,
  type FileContentSnapshot,
} from "../shared/file-diff.js";
import { probeAntigravityAuthStatus } from "../auth-status.js";
import crypto from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { killProcessTree as killChild, isTransientProbeError, probeCliBinary, resolveDirectCli } from "../shared/process.js";
export {
  readAntigravitySubagentTrace,
  type AntigravitySubagentStep,
  type AntigravitySubagentTrace,
} from "./antigravity-subagent-trace.js";
import { truncateToolPreview } from "../preview.js";
import {
  isAntigravityOrchestrator,
  resolveAgentHome,
  type AntigravityOrchestrator,
  normalizeReasoningEffort,
  resolveReasoningEffortForModel,
  RUNTIME_METADATA,
  sortReasoningEfforts,
  type ReasoningEffort,
  type RuntimeEvent,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
  type TokenUsage,
  type ToolCallSnapshot,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

function resolveAntigravityBinary(binaryOverride?: string, env?: NodeJS.ProcessEnv): string {
  const override = binaryOverride?.trim();
  if (override) return override;
  const effectiveEnv = env ?? process.env;
  const extraDirs = process.platform === "win32"
    ? [path.join(effectiveEnv.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agy", "bin")]
    : [];
  return locateLocalExecutables("agy", { env: effectiveEnv, extraDirs })[0] ?? "agy";
}

const execFileAsync = promisify(execFile);
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const ANTIGRAVITY_MODELS_TTL_MS = 5 * 60 * 1000;
const ANTIGRAVITY_MODELS_TIMEOUT_MS = 20_000;

interface AntigravityVariantGroup {
  baseId: string;
  defaultEffort?: ReasoningEffort;
  efforts: ReasoningEffort[];
  /** Maps canonical effort id (e.g. `xhigh`) -> exact `agy` CLI model id (e.g. `gemini-4-neon-xhigh`). */
  effortToCliId: Map<string, string>;
}

interface ParsedAntigravityCatalog {
  models: RuntimeModelOption[];
  variantGroups: Map<string, AntigravityVariantGroup>;
  /** Reverse lookup from exact CLI variant id (e.g. `gemini-4-neon-high`) -> `{ baseId, effort }`. */
  cliIdToVariant: Map<string, { baseId: string; effort: ReasoningEffort }>;
}

interface CachedAntigravityModels {
  catalog: ParsedAntigravityCatalog;
  fetchedAt: number;
}

const antigravityModelsCache = new Map<string, CachedAntigravityModels>();
const inFlightAntigravityModelProbes = new Map<string, Promise<ParsedAntigravityCatalog>>();
let antigravityModelsCacheEpoch = 0;

export function clearAntigravityModelsCache(): void {
  antigravityModelsCacheEpoch += 1;
  antigravityModelsCache.clear();
  inFlightAntigravityModelProbes.clear();
}

const EFFORT_ID_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_SUFFIX_RE = /^(.+?)\s*\((none|minimal|low|medium|high|xhigh|extra[\s_-]*high|max)\)$/i;

function splitAntigravityEffortVariant(
  id: string,
  label: string
): { baseId: string; baseLabel: string; effort: ReasoningEffort } | null {
  const idMatch = id.match(EFFORT_ID_SUFFIX_RE);
  if (!idMatch) return null;
  const baseId = idMatch[1].trim();
  const idEffort = normalizeReasoningEffort(idMatch[2], { canonicalizeAliases: true });
  if (!baseId || !idEffort) return null;

  const trimmedLabel = label.trim();
  if (!trimmedLabel || trimmedLabel.toLowerCase() === id.toLowerCase()) {
    return { baseId, baseLabel: baseId, effort: idEffort };
  }
  const labelMatch = trimmedLabel.match(EFFORT_LABEL_SUFFIX_RE);
  if (!labelMatch) return null;
  const labelEffort = normalizeReasoningEffort(labelMatch[2].replace(/\s+/g, "_"), {
    canonicalizeAliases: true,
  });
  if (labelEffort !== idEffort) return null;
  const baseLabel = labelMatch[1].trim();
  if (!baseLabel) return null;
  return { baseId, baseLabel, effort: idEffort };
}

function inferAntigravityProvider(modelId: string): { providerId: string; providerLabel: string } {
  const lower = modelId.trim().toLowerCase();
  if (lower.startsWith("gemini")) {
    return { providerId: "google", providerLabel: "Google" };
  }
  if (lower.startsWith("claude")) {
    return { providerId: "anthropic", providerLabel: "Anthropic" };
  }
  if (/^(?:gpt|o[134])(?:[-_.]|$)/.test(lower)) {
    return { providerId: "openai", providerLabel: "OpenAI" };
  }
  return { providerId: "antigravity", providerLabel: "Antigravity" };
}

function readAntigravityDefaultModel(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = homeDir === os.homedir() ? process.env : {}
): string {
  try {
    const cfgPath = path.join(resolveAgentHome("antigravity", { home: homeDir, env }), "settings.json");
    if (!fs.existsSync(cfgPath)) return "";
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
      model?: string | { name?: string };
    };
    return typeof parsed.model === "string"
      ? parsed.model.trim()
      : typeof parsed.model?.name === "string"
        ? parsed.model.name.trim()
        : "";
  } catch {
    return "";
  }
}

function pickGroupDefaultEffort(
  rawOrder: ReasoningEffort[],
  sorted: ReasoningEffort[]
): ReasoningEffort | undefined {
  if (sorted.length === 0) return undefined;
  const first = rawOrder[0];
  // If `agy models` already lists a non-ascending order (e.g. `high, xhigh, medium, low` or
  // `medium, high, low`), its first entry is the CLI's default variant; otherwise pick `medium`
  // when available (e.g. `low, medium, high` for Claude models).
  const isStrictlyAscending =
    rawOrder.length === sorted.length && rawOrder.every((e, idx) => e === sorted[idx]);
  if (!isStrictlyAscending && first) return first;
  if (sorted.includes("medium")) return "medium";
  return first ?? sorted[0];
}

function parseAntigravityCatalog(raw: string): ParsedAntigravityCatalog {
  const clean = raw.replace(ANSI_RE, "");
  const seen = new Set<string>();
  const entries: Array<{ id: string; label: string }> = [];

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:fetching\b|usage:|flags:|error:|warning:)/i.test(line)) continue;

    let id = "";
    let label = "";
    const tabIdx = line.indexOf("\t");
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:/-]*)\s{2,}(.+)$/);
      if (match) {
        id = match[1].trim();
        label = match[2].trim();
      }
    }

    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)) continue;
    if (/^(?:id|model|models|name)$/i.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, label: label || id });
  }

  // Group effort-suffixed variants (e.g. `gemini-4-neon-low/medium/high/xhigh`) into
  // a single logical model with a native reasoning-effort slider whenever a base model
  // exposes >= 2 effort variants.
  interface PendingGroup {
    baseId: string;
    baseLabel: string;
    items: Array<{ cliId: string; rawLabel: string; effort: ReasoningEffort }>;
  }
  const candidateGroups = new Map<string, PendingGroup>();
  for (const entry of entries) {
    const split = splitAntigravityEffortVariant(entry.id, entry.label);
    if (!split) continue;
    let group = candidateGroups.get(split.baseId);
    if (!group) {
      group = { baseId: split.baseId, baseLabel: split.baseLabel, items: [] };
      candidateGroups.set(split.baseId, group);
    }
    if (!group.items.some((i) => i.effort === split.effort)) {
      group.items.push({ cliId: entry.id, rawLabel: entry.label, effort: split.effort });
    }
  }

  const emittedGroups = new Set<string>();
  const models: RuntimeModelOption[] = [];
  const variantGroups = new Map<string, AntigravityVariantGroup>();
  const cliIdToVariant = new Map<string, { baseId: string; effort: ReasoningEffort }>();

  for (const entry of entries) {
    const split = splitAntigravityEffortVariant(entry.id, entry.label);
    const group = split ? candidateGroups.get(split.baseId) : undefined;
    if (split && group && group.items.length >= 2) {
      if (emittedGroups.has(group.baseId)) continue;
      emittedGroups.add(group.baseId);
      const rawOrder = group.items.map((i) => i.effort);
      const sortedEfforts = sortReasoningEfforts(rawOrder);
      const defaultEffort = pickGroupDefaultEffort(rawOrder, sortedEfforts);
      const effortToCliId = new Map<string, string>();
      for (const item of group.items) {
        effortToCliId.set(item.effort, item.cliId);
        cliIdToVariant.set(item.cliId, { baseId: group.baseId, effort: item.effort });
      }
      variantGroups.set(group.baseId, {
        baseId: group.baseId,
        defaultEffort,
        efforts: sortedEfforts,
        effortToCliId,
      });
      models.push({
        id: group.baseId,
        label: group.baseLabel,
        isDefault: false,
        ...inferAntigravityProvider(group.baseId),
        reasoningEfforts: sortedEfforts,
        antigravityVariants: Object.fromEntries(effortToCliId),
        ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
      });
      continue;
    }

    models.push({
      id: entry.id,
      label: entry.label,
      isDefault: false,
      ...inferAntigravityProvider(entry.id),
      reasoningEfforts: [],
    });
  }

  return { models, variantGroups, cliIdToVariant };
}

export function parseAntigravityModelsOutput(
  raw: string,
  defaultModel?: string
): RuntimeModelOption[] {
  const catalog = parseAntigravityCatalog(raw);
  return applyAntigravityDefaultModel(catalog, defaultModel);
}

function applyAntigravityDefaultModel(
  catalog: ParsedAntigravityCatalog,
  defaultModel?: string
): RuntimeModelOption[] {
  const normalizedDefault = defaultModel?.trim() || "";
  const defaultVariant = normalizedDefault
    ? catalog.cliIdToVariant.get(normalizedDefault)
    : undefined;
  const effectiveDefaultId = defaultVariant?.baseId ?? normalizedDefault;

  const result = catalog.models.map((m) => {
    const isDefault = Boolean(effectiveDefaultId && m.id === effectiveDefaultId);
    return {
      ...m,
      isDefault,
      ...(isDefault && defaultVariant?.effort
        ? { defaultReasoningEffort: defaultVariant.effort }
        : {}),
    };
  });

  if (effectiveDefaultId && !result.some((m) => m.id === effectiveDefaultId)) {
    result.unshift({
      id: normalizedDefault,
      label: normalizedDefault,
      description: "来自 ~/.gemini/antigravity-cli/settings.json 默认配置",
      descriptionCode: "runtime.modelDesc.antigravityDefault",
      isDefault: true,
      ...inferAntigravityProvider(normalizedDefault),
      reasoningEfforts: [],
    });
  }

  result.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return result;
}

const EMPTY_CATALOG: ParsedAntigravityCatalog = {
  models: [],
  variantGroups: new Map(),
  cliIdToVariant: new Map(),
};

async function discoverAntigravityCatalog(
  bin: string,
  env?: NodeJS.ProcessEnv
): Promise<ParsedAntigravityCatalog> {
  const cached = antigravityModelsCache.get(bin);
  if (cached && Date.now() - cached.fetchedAt < ANTIGRAVITY_MODELS_TTL_MS) {
    return cached.catalog;
  }

  let probe = inFlightAntigravityModelProbes.get(bin);
  if (!probe) {
    const probeEpoch = antigravityModelsCacheEpoch;
    const createdProbe = Promise.resolve().then(() => {
      const cli = resolveDirectCli(bin, env ?? process.env);
      return execFileAsync(cli.file, [...cli.args, "models"], {
        env: cli.env,
        timeout: ANTIGRAVITY_MODELS_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
    })
      .then(({ stdout }) => {
        const parsed = parseAntigravityCatalog(stdout || "");
        if (parsed.models.length > 0 && probeEpoch === antigravityModelsCacheEpoch) {
          antigravityModelsCache.set(bin, { catalog: parsed, fetchedAt: Date.now() });
        }
        return parsed;
      })
      .catch(() => EMPTY_CATALOG)
      .finally(() => {
        if (inFlightAntigravityModelProbes.get(bin) === createdProbe) {
          inFlightAntigravityModelProbes.delete(bin);
        }
      });
    probe = createdProbe;
    inFlightAntigravityModelProbes.set(bin, probe);
  }

  const discovered = await probe;
  return discovered.models.length > 0 ? discovered : (cached?.catalog ?? EMPTY_CATALOG);
}

export async function discoverAntigravityModels(
  bin: string,
  env?: NodeJS.ProcessEnv,
  homeDir = os.homedir()
): Promise<RuntimeModelOption[]> {
  const defaultModel = readAntigravityDefaultModel(homeDir);
  const catalog = await discoverAntigravityCatalog(bin, env);
  return applyAntigravityDefaultModel(catalog, defaultModel);
}

export function resolveAntigravityCliModelArgs(
  catalog: ParsedAntigravityCatalog | undefined,
  configuredModel?: string,
  configuredEffort?: ReasoningEffort,
  orchestrator?: AntigravityOrchestrator
): string[] {
  const model = configuredModel?.trim();
  const effort = normalizeReasoningEffort(configuredEffort, { canonicalizeAliases: true });

  if (!model) {
    return effort ? ["--effort", effort] : [];
  }

  if (isAntigravityOrchestrator(model)) {
    const args = ["--model", model];
    if (orchestrator) args.push("--settings", JSON.stringify({ orchestrator }));
    return args;
  }

  if (catalog) {
    // 1. Folded base model id (e.g. `gemini-4-neon` + `xhigh` -> `--model gemini-4-neon-xhigh`)
    const directGroup = catalog.variantGroups.get(model);
    if (directGroup) {
      const modelOption = catalog.models.find((m) => m.id === model);
      const resolvedEffort =
        resolveReasoningEffortForModel(modelOption, "antigravity", effort) ??
        directGroup.defaultEffort ??
        directGroup.efforts[0];
      const cliId =
        (resolvedEffort ? directGroup.effortToCliId.get(resolvedEffort) : undefined) ??
        directGroup.effortToCliId.values().next().value;
      if (cliId) return ["--model", cliId];
    }

    // 2. Concrete variant id already saved in a legacy session (e.g. `gemini-4-neon-high`)
    const reverse = catalog.cliIdToVariant.get(model);
    if (reverse) {
      const group = catalog.variantGroups.get(reverse.baseId);
      if (group && effort && effort !== reverse.effort) {
        const modelOption = catalog.models.find((m) => m.id === reverse.baseId);
        const resolvedEffort = resolveReasoningEffortForModel(modelOption, "antigravity", effort);
        const cliId = resolvedEffort ? group.effortToCliId.get(resolvedEffort) : undefined;
        if (cliId) return ["--model", cliId];
      }
      return ["--model", model];
    }

    // 3. Known non-effort model (e.g. `gemini-pro-orchestrator-neon`)
    const knownFlat = catalog.models.find((m) => m.id === model);
    if (knownFlat && (knownFlat.reasoningEfforts?.length ?? 0) === 0) {
      return ["--model", model];
    }
  }

  // Fallback for unknown/custom model ids or cold catalog
  const args = ["--model", model];
  if (effort && !EFFORT_ID_SUFFIX_RE.test(model)) {
    args.push("--effort", effort);
  }
  return args;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractErrorMessage(obj: Record<string, unknown> | undefined): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
  const nestedErr = asRecord(obj.error);
  if (typeof nestedErr?.message === "string" && nestedErr.message.trim()) {
    return nestedErr.message.trim();
  }
  return undefined;
}

function parseAntigravityUsage(raw: unknown, model?: string) {
  const u = asRecord(raw);
  if (!u) return undefined;
  const inputRaw =
    typeof u.input_tokens === "number" && Number.isSafeInteger(u.input_tokens) && u.input_tokens >= 0
      ? u.input_tokens
      : undefined;
  const hasCacheRead =
    typeof u.cache_read_tokens === "number" &&
    Number.isSafeInteger(u.cache_read_tokens) &&
    u.cache_read_tokens >= 0;
  const cacheRead = hasCacheRead ? (u.cache_read_tokens as number) : 0;
  // `agy` reports `input_tokens` excluding `cache_read_tokens` (e.g. input_tokens=2999, cache_read_tokens=15341).
  if (inputRaw !== undefined && hasCacheRead) {
    return tokenUsage(
      "generic",
      { ...u, input_tokens: inputRaw + cacheRead, cachedInputTokens: cacheRead },
      model
    );
  }
  return tokenUsage(
    "generic",
    hasCacheRead ? { ...u, cachedInputTokens: cacheRead } : u,
    model
  );
}

function parseDurationMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = Math.round(value * 1000);
  return ms > 0 && Number.isSafeInteger(ms) ? ms : undefined;
}

function parseAntigravityGenerationMs(value: unknown): number | undefined {
  const ms = parseDurationMs(value);
  return ms !== undefined && ms >= 100 ? ms : undefined;
}

function subtractEmittedStepUsage(
  total: TokenUsage,
  emitted: Iterable<TokenUsage>
): TokenUsage | undefined {
  let sumInput = 0;
  let sumOutput = 0;
  let sumCached = 0;
  let sumCacheWrite = 0;
  let allHaveCached = true;
  for (const item of emitted) {
    sumInput += item.input;
    sumOutput += item.output;
    if (item.cached !== null && Number.isFinite(item.cached)) {
      sumCached += item.cached;
    } else {
      allHaveCached = false;
    }
    if (typeof item.cacheWrite === "number" && Number.isFinite(item.cacheWrite)) {
      sumCacheWrite += item.cacheWrite;
    }
  }
  const remInput = Math.max(0, total.input - sumInput);
  const remOutput = Math.max(0, total.output - sumOutput);
  if (remInput === 0 && remOutput === 0) return undefined;
  const remCached =
    total.cached !== null && allHaveCached
      ? Math.min(remInput, Math.max(0, total.cached - sumCached))
      : null;
  const remCacheWrite =
    total.cacheWrite === undefined
      ? undefined
      : total.cacheWrite === null
        ? null
        : Math.max(0, total.cacheWrite - sumCacheWrite);
  return {
    model: total.model,
    input: remInput,
    output: remOutput,
    cached: remCached,
    ...(remCacheWrite !== undefined ? { cacheWrite: remCacheWrite } : {}),
  };
}

const ANTIGRAVITY_FILE_MUTATION_TOOLS = new Set([
  "edit",
  "edit_file",
  "multiedit",
  "replace_file_content",
  "multi_replace_file_content",
  "write",
  "write_file",
  "write_to_file",
]);

function extractAntigravityToolFilePath(args: Record<string, unknown>): string | undefined {
  for (const key of ["Path", "path", "file_path", "TargetFile", "target_file", "AbsolutePath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export interface AntigravityStreamParserState {
  externalSessionId?: string;
  model?: string;
  cwd?: string;
  captureFilePatches?: boolean;
  finalText: string;
  sawError: boolean;
  sawSuccessResult: boolean;
  toolCalls: Map<string, ToolCallSnapshot>;
  fileSnapshots: Map<string, FileContentSnapshot>;
  stepUsages: Map<string, TokenUsage>;
  lastPlanJson?: string;
}

export function createAntigravityStreamParserState(
  initialSessionId?: string,
  initialModel?: string,
  options?: { cwd?: string; captureFilePatches?: boolean }
): AntigravityStreamParserState {
  return {
    externalSessionId: initialSessionId,
    model: initialModel,
    cwd: options?.cwd,
    captureFilePatches: options?.captureFilePatches,
    finalText: "",
    sawError: false,
    sawSuccessResult: false,
    toolCalls: new Map(),
    fileSnapshots: new Map(),
    stepUsages: new Map(),
  };
}

function extractAntigravitySubagentArgs(
  subagentInfo: Record<string, unknown>,
  existingArgs?: Record<string, unknown>,
  toolInfoArgs?: Record<string, unknown>
): { args: Record<string, unknown>; summaryPreview?: string } {
  const baseArgs =
    existingArgs || toolInfoArgs ? { ...(toolInfoArgs ?? {}), ...(existingArgs ?? {}) } : undefined;
  const existingList = Array.isArray(baseArgs?.subagents)
    ? baseArgs.subagents.map((item) => asRecord(item) ?? {})
    : [];
  const rawList = Array.isArray(subagentInfo.subagents) ? subagentInfo.subagents : [];
  const pickNonEmpty = (...values: unknown[]): string | undefined => {
    for (const val of values) {
      if (typeof val === "string" && val.trim()) return val;
    }
    return undefined;
  };
  const pickStringArray = (a: unknown, b: unknown): string[] | undefined => {
    if (Array.isArray(a) && a.length > 0) {
      const strs = a.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      if (strs.length > 0) return strs;
    }
    if (Array.isArray(b) && b.length > 0) {
      const strs = b.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
      if (strs.length > 0) return strs;
    }
    return undefined;
  };

  const normalized: Array<Record<string, unknown>> = rawList.map((entry, idx) => {
    const rec = asRecord(entry) ?? {};
    const prev =
      existingList[idx] ??
      (rawList.length === 1 && baseArgs ? baseArgs : {});
    const role = pickNonEmpty(rec.role, rec.Role, prev.role, prev.Role);
    const typeName = pickNonEmpty(rec.type_name, rec.typeName, rec.TypeName, prev.typeName, prev.type_name, prev.TypeName);
    const prompt = pickNonEmpty(rec.initial_prompt, rec.prompt, rec.Prompt, prev.prompt, prev.initial_prompt, prev.Prompt);
    const conversationId = pickNonEmpty(rec.conversation_id, rec.conversationId, prev.conversationId, prev.conversation_id);
    const logUri = pickNonEmpty(rec.log_uri, rec.logUri, prev.logUri, prev.log_uri);
    const workspaceUris = pickStringArray(rec.workspace_uris ?? rec.workspaceUris, prev.workspaceUris ?? prev.workspace_uris);
    return {
      ...(role ? { role } : {}),
      ...(typeName ? { typeName } : {}),
      ...(prompt ? { prompt } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(logUri ? { logUri } : {}),
      ...(workspaceUris ? { workspaceUris } : {}),
    };
  });

  if (normalized.length === 0) {
    return { args: baseArgs ? { ...baseArgs } : {} };
  }

  const merged: Record<string, unknown> = { ...(baseArgs ?? {}) };
  if (normalized.length === 1) {
    Object.assign(merged, normalized[0]);
    delete merged.subagents;
  } else {
    merged.subagents = normalized;
    merged.count = normalized.length;
  }

  const previewParts = normalized
    .map((sub) => {
      const id = typeof sub.conversationId === "string" ? sub.conversationId : "";
      if (!id) return "";
      const label =
        (typeof sub.role === "string" && sub.role) ||
        (typeof sub.typeName === "string" && sub.typeName) ||
        "subagent";
      return `${label} (${id})`;
    })
    .filter(Boolean);

  return {
    args: merged,
    summaryPreview: previewParts.length > 0 ? previewParts.join("\n") : undefined,
  };
}

export function parseAntigravityStreamLine(
  rawLine: string,
  state: AntigravityStreamParserState
): RuntimeEvent[] {
  const line = rawLine.trim();
  if (!line) return [];
  const events: RuntimeEvent[] = [];

  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate = JSON.parse(line) as unknown;
    parsed = asRecord(candidate) ?? null;
  } catch {
    // Plain text fallback if CLI does not emit JSON lines
    const prefix = state.finalText ? "\n" : "";
    const delta = prefix + line;
    state.finalText += delta;
    events.push({ type: "text_delta", text: delta });
    return events;
  }
  if (!parsed) return [];

  const initPayload = asRecord(parsed.init);
  const stepPayload = asRecord(parsed.step_update);
  const resultPayload = asRecord(parsed.result);

  const convId = [
    parsed.conversation_id,
    parsed.session_id,
    initPayload?.conversation_id,
    stepPayload?.conversation_id,
    resultPayload?.conversation_id,
  ].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (convId && convId !== state.externalSessionId) {
    state.externalSessionId = convId;
    events.push({ type: "session_ready", externalSessionId: convId });
  }

  const eventName = typeof parsed.event === "string" ? parsed.event.trim().toLowerCase() : "";
  if (eventName) {
    if (eventName === "init") {
      if (typeof initPayload?.model === "string" && initPayload.model.trim()) {
        state.model = initPayload.model.trim();
      }
      if (!state.cwd && typeof initPayload?.cwd === "string" && initPayload.cwd.trim()) {
        state.cwd = initPayload.cwd.trim();
      }
      return events;
    }

    if (eventName === "step_update" && stepPayload) {
      const stepType =
        typeof stepPayload.step_type === "string" ? stepPayload.step_type.trim().toLowerCase() : "";
      const stepState =
        typeof stepPayload.state === "string" ? stepPayload.state.trim().toUpperCase() : "";

      const thoughtDelta =
        typeof stepPayload.thought_delta === "string"
          ? stepPayload.thought_delta
          : typeof stepPayload.thinking_delta === "string"
            ? stepPayload.thinking_delta
            : stepType === "thought" || stepType === "thinking"
              ? typeof stepPayload.text_delta === "string"
                ? stepPayload.text_delta
                : typeof stepPayload.text === "string"
                  ? stepPayload.text
                  : ""
              : "";
      if (thoughtDelta) {
        events.push({ type: "thought_delta", text: thoughtDelta });
      }

      const textDelta =
        stepType !== "thought" && stepType !== "thinking" && typeof stepPayload.text_delta === "string"
          ? stepPayload.text_delta
          : "";
      if (textDelta) {
        state.finalText += textDelta;
        events.push({ type: "text_delta", text: textDelta });
      } else if (stepType === "agent_response" && stepState === "ACTIVE" && !thoughtDelta) {
        events.push({ type: "runtime_activity", phase: "thinking" });
      }

      const toolInfo = asRecord(stepPayload.tool_info);
      const subagentInfo = asRecord(stepPayload.subagent_info);
      const isToolStep =
        stepType === "tool" ||
        stepType === "subagent" ||
        Boolean(toolInfo) ||
        Boolean(subagentInfo) ||
        typeof stepPayload.tool_name === "string";
      if (isToolStep) {
        const callId = String(
          stepPayload.tool_call_id ||
            stepPayload.id ||
            (typeof stepPayload.step_index === "number"
              ? `step-${stepPayload.step_index}`
              : crypto.randomBytes(4).toString("hex"))
        );
        const existing = state.toolCalls.get(callId);
        const rawOutput =
          toolInfo?.output ?? toolInfo?.result ?? stepPayload.output ?? stepPayload.result;
        const rawError = toolInfo?.error ?? stepPayload.error;
        const isError = Boolean(
          stepPayload.is_error ||
            toolInfo?.is_error ||
            rawError ||
            stepState === "ERROR" ||
            stepState === "FAILED"
        );
        const status: ToolCallSnapshot["status"] = isError
          ? "error"
          : stepState === "DONE" || stepState === "COMPLETED"
            ? "completed"
            : "running";
        const toolInfoArgs =
          asRecord(toolInfo?.parameters) ??
          asRecord(toolInfo?.args) ??
          asRecord(toolInfo?.input);
        const subagentExtracted = subagentInfo
          ? extractAntigravitySubagentArgs(subagentInfo, existing?.args, toolInfoArgs)
          : undefined;
        const previewSource =
          rawOutput !== undefined
            ? rawOutput
            : rawError !== undefined
              ? rawError
              : status === "completed" && subagentExtracted?.summaryPreview
                ? subagentExtracted.summaryPreview
                : undefined;
        const resultPreview =
          previewSource !== undefined
            ? truncateToolPreview(
                typeof previewSource === "string" ? previewSource : JSON.stringify(previewSource)
              )
            : existing?.resultPreview;
        const durationMs =
          status === "completed" || status === "error"
            ? parseDurationMs(stepPayload.duration_seconds) ?? existing?.durationMs
            : existing?.durationMs;
        const toolName = String(
          stepPayload.tool_name ||
            toolInfo?.name ||
            existing?.toolName ||
            (subagentInfo || stepType === "subagent" ? "invoke_subagent" : "tool")
        );
        const args = subagentExtracted
          ? subagentExtracted.args
          : asRecord(toolInfo?.parameters) ??
            asRecord(toolInfo?.args) ??
            asRecord(toolInfo?.input) ??
            existing?.args ??
            {};
        let filePatch = existing?.filePatch;
        if (
          state.captureFilePatches &&
          ANTIGRAVITY_FILE_MUTATION_TOOLS.has(toolName.trim().toLowerCase())
        ) {
          const targetPath = extractAntigravityToolFilePath(args);
          if (status === "running") {
            if (targetPath && !state.fileSnapshots.has(callId)) {
              state.fileSnapshots.set(callId, captureFileSnapshot(targetPath, state.cwd));
            }
          } else {
            const snapshot = state.fileSnapshots.get(callId);
            state.fileSnapshots.delete(callId);
            if (status === "completed" && !isError && snapshot) {
              filePatch = buildFilePatchFromSnapshot(snapshot) ?? filePatch;
            }
          }
        }
        const snap: ToolCallSnapshot = {
          callId,
          toolName,
          args,
          status,
          ...(resultPreview !== undefined ? { resultPreview } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(filePatch ? { filePatch } : {}),
        };
        state.toolCalls.set(callId, snap);
        events.push({ type: "tool_call", toolCall: snap });
        if (!isError) {
          const planSteps = extractTodoPlanSteps(snap.toolName, snap.args);
          if (planSteps) {
            const planJson = JSON.stringify(planSteps);
            if (planJson !== state.lastPlanJson) {
              state.lastPlanJson = planJson;
              events.push({ type: "plan_update", steps: planSteps });
            }
          } else if (snap.toolName.trim().toLowerCase() === "update_focus") {
            const focus = typeof snap.args.focus === "string" ? snap.args.focus.trim() : "";
            if (focus) {
              events.push({ type: "runtime_activity", phase: "thinking", message: focus });
            }
          }
        }
      } else if (stepType === "compacting" || stepType === "compaction_start") {
        events.push({ type: "runtime_activity", phase: "compacting" });
      } else if (stepType === "compaction" || stepType === "compacted") {
        events.push({ type: "compaction" });
      } else if (stepState === "ERROR" || stepState === "FAILED") {
        const msg = extractErrorMessage(stepPayload);
        if (msg) {
          state.sawError = true;
          events.push({ type: "error", code: "AGY_ERROR", message: msg });
        }
      }

      if (stepPayload.usage !== undefined && !isToolStep) {
        const usageRecord = asRecord(stepPayload.usage);
        const model =
          (typeof stepPayload.model === "string" && stepPayload.model.trim()) ||
          (typeof usageRecord?.model === "string" && usageRecord.model.trim()) ||
          state.model;
        const usage = parseAntigravityUsage(stepPayload.usage, model);
        if (usage) {
          const stepKey =
            typeof stepPayload.step_index === "number"
              ? `step:${stepPayload.step_index}`
              : `step:${state.stepUsages.size + 1}`;
          const genMs =
            usage.output > 0 ? parseAntigravityGenerationMs(stepPayload.duration_seconds) : undefined;
          state.stepUsages.set(stepKey, usage);
          events.push({ ...requestUsage(stepKey, usage, genMs), aggregated: false });
        }
      }

      return events;
    }

    if (eventName === "result" && resultPayload) {
      const resultUsageRecord = asRecord(resultPayload.usage);
      const model =
        (typeof resultPayload.model === "string" && resultPayload.model.trim()) ||
        (typeof resultUsageRecord?.model === "string" && resultUsageRecord.model.trim()) ||
        state.model;
      const usage = parseAntigravityUsage(resultPayload.usage, model);
      if (usage) {
        if (state.stepUsages.size === 0) {
          events.push({ type: "usage", usage, key: "result", aggregated: true });
        } else {
          const remainder = subtractEmittedStepUsage(usage, state.stepUsages.values());
          if (remainder) {
            events.push({ type: "usage", usage: remainder, key: "result-remainder", aggregated: true });
          }
        }
      }

      const responseText =
        typeof resultPayload.response === "string" ? resultPayload.response : "";
      if (responseText && !state.finalText) {
        state.finalText = responseText;
        events.push({ type: "text_delta", text: responseText });
      }

      const status =
        typeof resultPayload.status === "string" ? resultPayload.status.trim().toUpperCase() : "";
      if (status === "ERROR" || status === "FAILED" || resultPayload.is_error === true) {
        state.sawError = true;
        const msg = extractErrorMessage(resultPayload) || "Antigravity CLI 执行失败";
        events.push({ type: "error", code: "AGY_ERROR", message: msg });
      } else if (status === "SUCCESS" || status === "OK" || status === "COMPLETED") {
        state.sawSuccessResult = true;
      }
      return events;
    }

    if (eventName === "error") {
      state.sawError = true;
      const msg = extractErrorMessage(parsed) || "Antigravity CLI 返回错误";
      events.push({ type: "error", code: "AGY_ERROR", message: msg });
      return events;
    }

    return events;
  }

  // Legacy flat `type`-based NDJSON fallback
  const evType = String(parsed.type || "");
  if (evType === "result" || evType === "usage") {
    const model = (typeof parsed.model === "string" && parsed.model.trim()) || state.model;
    const usage = parseAntigravityUsage(parsed.usage ?? parsed, model);
    if (usage) events.push({ type: "usage", usage, key: "result", aggregated: true });
  }
  if (evType === "thought" || evType === "thinking") {
    const text = String(parsed.text || parsed.delta || parsed.content || "");
    if (text) events.push({ type: "thought_delta", text });
    else events.push({ type: "runtime_activity", phase: "thinking" });
  } else if (evType === "compacting" || evType === "compaction_start") {
    events.push({ type: "runtime_activity", phase: "compacting" });
  } else if (evType === "compaction" || evType === "compacted") {
    events.push({ type: "compaction" });
  } else if (evType === "text" || evType === "message" || evType === "assistant" || evType === "delta") {
    const text =
      typeof parsed.delta === "string"
        ? parsed.delta
        : typeof parsed.text === "string"
          ? parsed.text
          : typeof parsed.content === "string"
            ? parsed.content
            : "";
    if (text) {
      state.finalText += text;
      events.push({ type: "text_delta", text });
    }
  } else if (evType === "tool_use" || evType === "tool_call" || evType === "tool_result") {
    const callId = String(parsed.id || parsed.tool_call_id || crypto.randomBytes(4).toString("hex"));
    const existing = state.toolCalls.get(callId);
    const snap: ToolCallSnapshot = {
      callId,
      toolName: String(parsed.name || parsed.tool || existing?.toolName || "tool"),
      args:
        (parsed.input as Record<string, unknown>) ??
        (parsed.args as Record<string, unknown>) ??
        existing?.args ??
        {},
      status:
        evType === "tool_result"
          ? parsed.is_error
            ? "error"
            : "completed"
          : "running",
      resultPreview:
        parsed.output !== undefined
          ? truncateToolPreview(String(parsed.output))
          : parsed.result !== undefined
            ? truncateToolPreview(String(parsed.result))
            : existing?.resultPreview,
    };
    state.toolCalls.set(callId, snap);
    events.push({ type: "tool_call", toolCall: snap });
    if (snap.status !== "error") {
      const planSteps = extractTodoPlanSteps(snap.toolName, snap.args);
      if (planSteps) {
        const planJson = JSON.stringify(planSteps);
        if (planJson !== state.lastPlanJson) {
          state.lastPlanJson = planJson;
          events.push({ type: "plan_update", steps: planSteps });
        }
      } else if (snap.toolName.trim().toLowerCase() === "update_focus") {
        const focus = typeof snap.args.focus === "string" ? snap.args.focus.trim() : "";
        if (focus) {
          events.push({ type: "runtime_activity", phase: "thinking", message: focus });
        }
      }
    }
  } else if (typeof parsed.response === "string" && parsed.response && !state.finalText) {
    state.finalText = parsed.response;
    events.push({ type: "text_delta", text: parsed.response });
  } else if (evType === "error" && typeof parsed.message === "string") {
    state.sawError = true;
    events.push({ type: "error", code: "AGY_ERROR", message: parsed.message });
  }

  return events;
}

class AntigravitySession implements RuntimeSession {
  readonly id = `agy_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeChild: ChildProcess | null = null;
  private cancelled = false;
  private hasSentStaticPrompt: boolean;

  constructor(private readonly options: StartSessionOptions) {
    this.externalSessionId = options.resumeExternalSessionId;
    this.hasSentStaticPrompt = Boolean(options.resumeExternalSessionId && !options.forceInitialStaticPrompt);
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>({
      label: "antigravity",
      onOverflow: () => {
        queue.push({
          type: "error",
          code: "RUNTIME_QUEUE_OVERFLOW",
          message: "Runtime event queue overflow; aborting turn to prevent memory exhaustion",
        });
        queue.end();
        void this.cancelTurn().catch(() => {});
      },
    });
    this.cancelled = false;
    void this.run(prompt, queue);
    return queue;
  }

  private async run(prompt: string, queue: AsyncEventQueue<RuntimeEvent>): Promise<void> {
    const binary = resolveAntigravityBinary(this.options.runtimeConfig.binary);
    const staticPrompt = (this.options.staticSystemPrompt ?? this.options.systemPrompt).trim();
    const dynamicPrompt = (this.options.dynamicSystemPrompt ?? "").trim();
    const includeStatic = !this.hasSentStaticPrompt && Boolean(staticPrompt);
    const prefix = [includeStatic ? staticPrompt : "", dynamicPrompt].filter(Boolean).join("\n\n");
    const fullPrompt = prefix ? `${prefix}\n\n---\n\n${prompt}` : prompt;
    const mergedEnv = { ...process.env, ...this.options.runtimeConfig.env };
    const configuredModel = this.options.runtimeConfig.model;
    const configuredEffort = this.options.runtimeConfig.reasoningEffort;
    let catalog = antigravityModelsCache.get(binary)?.catalog;
    if (
      !catalog &&
      configuredModel && !isAntigravityOrchestrator(configuredModel) &&
      (!EFFORT_ID_SUFFIX_RE.test(configuredModel) || Boolean(configuredEffort))
    ) {
      // Cold daemon start: resolve folded base model ids or legacy variant ids when switching effort.
      catalog = await discoverAntigravityCatalog(binary, mergedEnv);
    }
    if (this.cancelled) {
      queue.push({ type: "turn_complete", stopReason: "cancelled", finalText: "" });
      queue.end();
      return;
    }

    const args: string[] = [
      ...(this.options.runtimeConfig.args ?? []),
      "-p",
      fullPrompt,
      "--output-format",
      "stream-json",
      ...resolveAntigravityCliModelArgs(catalog, configuredModel, configuredEffort, this.options.runtimeConfig.orchestrator),
    ];
    if (this.externalSessionId) {
      args.push("--resume", this.externalSessionId);
    }
    if (this.options.approvalPolicy === "full-auto") {
      args.push("--dangerously-skip-permissions");
    }

    const parserState = createAntigravityStreamParserState(
      this.externalSessionId,
      this.options.runtimeConfig.model,
      { cwd: this.options.cwd || process.cwd(), captureFilePatches: true }
    );
    let stderrText = "";
    let lineBuffer = "";

    try {
      const cwd = this.options.cwd || process.cwd();
      const cli = resolveDirectCli(binary, mergedEnv, cwd);
      const child = spawn(cli.file, [...cli.args, ...args], {
        cwd,
        env: cli.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChild = child;

      const handleLine = (rawLine: string) => {
        const events = parseAntigravityStreamLine(rawLine, parserState);
        if (parserState.externalSessionId) {
          this.externalSessionId = parserState.externalSessionId;
        }
        for (const ev of events) queue.push(ev);
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        lineBuffer += chunk.toString("utf-8");
        const parts = lineBuffer.split(/\r?\n/);
        lineBuffer = parts.pop() ?? "";
        for (const p of parts) handleLine(p);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrText = (stderrText + chunk.toString("utf-8")).slice(-4000);
      });

      await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          if (lineBuffer.trim()) handleLine(lineBuffer);
          if (this.cancelled) {
            queue.push({
              type: "turn_complete",
              stopReason: "cancelled",
              finalText: parserState.finalText,
            });
            resolve();
            return;
          }
          if (parserState.sawError) {
            queue.push({
              type: "turn_complete",
              stopReason: "error",
              finalText: parserState.finalText,
            });
          } else if (code !== 0 && !parserState.sawSuccessResult) {
            queue.push({
              type: "error",
              code: "AGY_EXIT_ERROR",
              message: stderrText.trim() || `Antigravity CLI 退出异常 (code=${code ?? "unknown"})`,
            });
            queue.push({
              type: "turn_complete",
              stopReason: "error",
              finalText: parserState.finalText,
            });
          } else {
            if (includeStatic) this.hasSentStaticPrompt = true;
            queue.push({
              type: "turn_complete",
              stopReason: "end_turn",
              finalText: parserState.finalText,
            });
          }
          resolve();
        });
      });
    } catch (err) {
      if (!this.cancelled) {
        queue.push({
          type: "error",
          code: "AGY_SPAWN_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      queue.push({
        type: "turn_complete",
        stopReason: this.cancelled ? "cancelled" : "error",
        finalText: parserState.finalText,
      });
    } finally {
      this.activeChild = null;
      queue.end();
    }
  }

  async resolveApproval(): Promise<void> {
    // Headless agy uses CLI policy settings
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    killChild(this.activeChild);
    this.activeChild = null;
  }

  async close(): Promise<void> {
    await this.cancelTurn();
  }
}

export class AntigravityAdapter implements AgentRuntimeAdapter {
  readonly type = "antigravity" as const;
  readonly capabilities = RUNTIME_METADATA.antigravity.capabilities;

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const probeEnv = env && Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env;
    const bin = resolveAntigravityBinary(binaryOverride, probeEnv);
    const installCommand =
      process.platform === "win32"
        ? 'powershell -NoProfile -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
    const meta = {
      type: "antigravity" as const,
      displayName: "Antigravity CLI",
      description: "Google Antigravity 终端智能体（agy），原生支持无头 JSON 流与多模型协同",
      installCommand,
      updateCommand: installCommand,
      loginCommand: "agy login",
      docsUrl: "https://antigravity.google/docs/cli/reference",
      isDebug: false,
    };

    try {
      const { version, binaryPath: resolvedPath } = await probeCliBinary(bin, { env: probeEnv, directOnly: true });
      const effectiveBin = resolvedPath || bin;
      const [auth, models] = await Promise.all([
        probeAntigravityAuthStatus(effectiveBin, probeEnv).catch(() => ({ authStatus: "unknown" as const })),
        discoverAntigravityModels(effectiveBin, probeEnv).catch(() => []),
      ]);
      return { ...meta, available: true, version, binaryPath: resolvedPath, models, ...auth };
    } catch (error) {
      const located = locateLocalExecutables(bin, { env: probeEnv })[0] ?? bin;
      let existingPath: string | undefined;
      if (path.isAbsolute(located)) {
        try {
          if (fs.statSync(located).isFile()) existingPath = located;
        } catch {
          // ignore
        }
      }
      if (existingPath && isTransientProbeError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[antigravity] health probe timed out for ${existingPath}: ${detail}`);
        return {
          ...meta,
          available: false,
          binaryPath: existingPath,
          models: [],
          hint: `检测到 Antigravity CLI (${existingPath})，但本次探测超时或暂时无响应，请稍后刷新重试`,
          hintCode: "runtime.hint.antigravityProbeTimeout",
          hintParams: { bin: existingPath },
        };
      }
      return {
        ...meta,
        available: false,
        models: [],
        hint: `未检测到 Antigravity CLI (${bin})，可按需点击安装或指定可执行路径`,
        hintCode: "runtime.hint.antigravityNotFound",
        hintParams: { bin },
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new AntigravitySession(options);
  }
}
