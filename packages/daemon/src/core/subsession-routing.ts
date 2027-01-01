import {
  SUBSESSION_PRESET_KEYS,
  SUBSESSION_PROFILE_DEFAULT_EFFORTS,
  alignReasoningEffort,
  clampReasoningEffort,
  cloneDefaultSubsessionRouting,
  modelGovernanceKey,
  type InteractiveRuntimeType,
  type ModelGovernanceEntry,
  type ReasoningEffort,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
  type RuntimeType,
  type SubsessionPresetKey,
  type SubsessionProfile,
  type SubsessionRoutingPreferences,
  CodedError,
} from "@haoagent/shared";
import { replaceBracketedText } from "./bracketed-text.js";

export const RUNTIME_UNAVAILABLE_COOLDOWN_MS = 5 * 60 * 1000;

export interface RuntimeUnavailableInfo {
  reason: string;
  kind?: "network" | "region";
  untilMs?: number;
}

/**
 * Detect transport/connectivity/geo-restriction failures that indicate the upstream
 * runtime endpoint is currently unreachable or blocked (e.g. VPN off / region denied).
 * Intentionally conservative so normal tool/shell errors never trigger cooldown.
 */
export function detectRuntimeConnectivityError(message: string): {
  isUnavailable: boolean;
  kind?: "network" | "region";
  reason?: string;
} {
  const text = (message ?? "").trim();
  if (!text) return { isUnavailable: false };

  if (
    /(?:not available|unsupported).{0,24}(?:country|region|location)|geo[- ]?restrict|location is not supported|user location is not supported|当前地区不支持|不支持的地区/i.test(
      text
    )
  ) {
    return { isUnavailable: true, kind: "region", reason: "当前网络/地区不可用" };
  }

  if (
    /\b(?:ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)\b/i.test(
      text
    ) ||
    /fetch failed|failed to fetch|socket hang up|connection (?:refused|reset|timed? ?out|failed)|could not connect|unable to connect|network (?:is )?unreachable|network error|tls handshake|proxy error|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b|无法连接|连接超时|连接被拒绝|网络不可达|网络错误/i.test(
      text
    )
  ) {
    return { isUnavailable: true, kind: "network", reason: "网络连接失败或超时" };
  }

  return { isUnavailable: false };
}

export interface ResolveSubsessionDispatchInput {
  profile?: SubsessionProfile;
  runtimeType?: InteractiveRuntimeType;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  selectionReason?: string;
  isReuse?: boolean;
  existing?: {
    runtimeType?: InteractiveRuntimeType;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  primary: {
    runtimeType: InteractiveRuntimeType;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  bot: {
    runtimeType: RuntimeType;
    model?: string;
    reasoningEffort?: ReasoningEffort;
  };
  routing?: SubsessionRoutingPreferences;
  availableRuntimes: RuntimeHealthInfo[];
  /** On SSH, local presets and saved aliases must be present in the host catalog. */
  remote?: boolean;
  /** Runtimes currently in failure cooldown (e.g. network unreachable / VPN off). */
  unavailableRuntimes?: Partial<Record<InteractiveRuntimeType, RuntimeUnavailableInfo>>;
}

export interface ResolvedSubsessionDispatch {
  runtimeType: InteractiveRuntimeType;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  profile?: SubsessionProfile;
  selectionReason?: string;
  routingNote?: string;
}

export type ModelFreshness = "latest" | "superseded" | "single";

export interface EnrichedRuntimeModel {
  model: RuntimeModelOption;
  isPrimary: boolean;
  presetRoles: SubsessionPresetKey[];
  recommended: boolean;
  hidden: boolean;
  note?: string;
  freshness: ModelFreshness;
  supersededBy?: string;
  familyKey?: string;
}

export interface ListAvailableModelsParams {
  runtimeType?: InteractiveRuntimeType;
  provider?: string;
  query?: string;
  latestOnly?: boolean;
  includeHidden?: boolean;
  page?: number;
  pageSize?: number;
}

const RUNTIME_DISPLAY_NAMES: Record<InteractiveRuntimeType, string> = {
  "codex-app": "Codex",
  dsh: "DeepSeek Harness",
  "claude-sdk": "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
};

function getGovernance(
  routing: SubsessionRoutingPreferences,
  runtimeType: string,
  modelId: string
): ModelGovernanceEntry | undefined {
  return routing.modelGovernance[modelGovernanceKey(runtimeType, modelId)];
}

function isModelHidden(
  routing: SubsessionRoutingPreferences,
  runtimeType: string,
  modelId?: string
): boolean {
  if (!modelId?.trim()) return false;
  return Boolean(getGovernance(routing, runtimeType, modelId)?.hidden);
}

function getPresetRolesForModel(
  routing: SubsessionRoutingPreferences,
  runtimeType: InteractiveRuntimeType,
  modelId: string
): SubsessionPresetKey[] {
  const roles: SubsessionPresetKey[] = [];
  for (const key of SUBSESSION_PRESET_KEYS) {
    const preset = routing.presets[key];
    if (!preset?.model) continue;
    if (preset.model === modelId && (!preset.runtimeType || preset.runtimeType === runtimeType)) {
      roles.push(key);
    }
  }
  return roles;
}

function findRuntimeModels(
  availableRuntimes: RuntimeHealthInfo[],
  runtimeType: InteractiveRuntimeType
): RuntimeModelOption[] {
  return availableRuntimes.find((r) => r.type === runtimeType)?.models ?? [];
}

/**
 * Extracts a generic `(familyKey, versionTuple)` from any model ID without hardcoding vendor/model names.
 * Examples:
 * - `gpt-6.2-astra` / `gpt-6.3-astra` -> family `gpt-<v>-astra`, version `[6, 2]` / `[6, 3]`
 * - `claude-sonnet-4-5` / `claude-sonnet-4-6` -> family `claude-sonnet-<v>`, version `[4, 5]` / `[4, 6]`
 * - `trae-cn/glm-5.2[1m]` / `trae-cn/glm-5.3[1m]` -> family `trae-cn/glm-<v>[1m]`, version `[5, 2]` / `[5, 3]`
 * Avoids misclassifying context/size suffixes (`[1m]`, `128k`, `70b`) or 8-digit dates (`20251001`).
 */
export function extractModelFamilyVersion(
  modelId: string
): { familyKey: string; version: number[] } | null {
  const lower = modelId.trim().toLowerCase();
  if (!lower) return null;

  // Mask bracketed suffixes like `[1m]` so we never parse them as versions.
  const masked = replaceBracketedText(lower, (length) => " ".repeat(length));

  // 1. Prefer dotted semantic versions like `6.3`, `5.2.1`, `3.5` (not followed by size units k/m/b/t).
  const dottedRe = /(?<![a-z0-9])(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?(?![a-z0-9])/gi;
  let match: RegExpExecArray | null = null;
  let lastDotted: RegExpExecArray | null = null;
  while ((match = dottedRe.exec(masked)) !== null) {
    // Allow `v3.5` / `k2.5` by also checking letter-prefixed versions below if none matched.
    lastDotted = match;
  }
  if (!lastDotted) {
    // Also match `v3.5`, `k2.5`, `r1.5` (single version-prefix letter followed by dotted version).
    const prefixedDottedRe = /(?<=^|[-_/][a-z])(\d{1,2})\.(\d{1,2})(?:\.(\d{1,2}))?(?=$|[-_/:[\s])/gi;
    while ((match = prefixedDottedRe.exec(masked)) !== null) {
      lastDotted = match;
    }
  }
  if (lastDotted) {
    const start = lastDotted.index;
    const end = start + lastDotted[0].length;
    const familyKey = `${lower.slice(0, start)}<v>${lower.slice(end)}`;
    const version = [
      Number(lastDotted[1]),
      Number(lastDotted[2]),
      lastDotted[3] !== undefined ? Number(lastDotted[3]) : 0,
    ];
    return { familyKey, version };
  }

  // 2. Fallback: hyphenated major-minor versions like `claude-sonnet-4-6` vs `claude-sonnet-4-5`.
  const hyphenRe = /(?<=[-_])(\d{1,2})-(\d{1,2})(?=$|[-_/:[\s])/g;
  let lastHyphen: RegExpExecArray | null = null;
  while ((match = hyphenRe.exec(masked)) !== null) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major <= 20 && minor <= 20) lastHyphen = match;
  }
  if (lastHyphen) {
    const start = lastHyphen.index;
    const end = start + lastHyphen[0].length;
    const familyKey = `${lower.slice(0, start)}<v>${lower.slice(end)}`;
    return { familyKey, version: [Number(lastHyphen[1]), Number(lastHyphen[2]), 0] };
  }

  return null;
}

function compareVersions(a: number[], b: number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function annotateFamilyFreshness(
  models: RuntimeModelOption[],
  routing: SubsessionRoutingPreferences,
  runtimeType: InteractiveRuntimeType
): Map<string, { freshness: ModelFreshness; supersededBy?: string; familyKey?: string }> {
  const result = new Map<
    string,
    { freshness: ModelFreshness; supersededBy?: string; familyKey?: string }
  >();
  const families = new Map<
    string,
    Array<{ id: string; version: number[]; hidden: boolean }>
  >();

  for (const m of models) {
    const extracted = extractModelFamilyVersion(m.id);
    if (!extracted) {
      result.set(m.id, { freshness: "single" });
      continue;
    }
    const list = families.get(extracted.familyKey) ?? [];
    list.push({
      id: m.id,
      version: extracted.version,
      hidden: isModelHidden(routing, runtimeType, m.id),
    });
    families.set(extracted.familyKey, list);
  }

  for (const [familyKey, members] of families.entries()) {
    const visibleMembers = members.filter((m) => !m.hidden);
    const pool = visibleMembers.length > 0 ? visibleMembers : members;
    if (members.length < 2) {
      result.set(members[0].id, { freshness: "single", familyKey });
      continue;
    }
    let newest = pool[0];
    for (const candidate of pool.slice(1)) {
      if (compareVersions(candidate.version, newest.version) > 0) {
        newest = candidate;
      }
    }
    for (const member of members) {
      const cmp = compareVersions(member.version, newest.version);
      if (cmp < 0) {
        result.set(member.id, {
          freshness: "superseded",
          supersededBy: newest.id,
          familyKey,
        });
      } else {
        result.set(member.id, {
          freshness: "latest",
          familyKey,
        });
      }
    }
  }

  // Respect explicit upstream upgradeTarget when declared by an adapter (e.g. codex model/list).
  for (const m of models) {
    if (m.upgradeTarget && m.upgradeTarget !== m.id && !isModelHidden(routing, runtimeType, m.upgradeTarget)) {
      const prev = result.get(m.id);
      result.set(m.id, {
        freshness: "superseded",
        supersededBy: m.upgradeTarget,
        familyKey: prev?.familyKey,
      });
    }
  }

  return result;
}

export function enrichAndRankModelsForRuntime(
  runtime: RuntimeHealthInfo,
  routing: SubsessionRoutingPreferences,
  primary?: { runtimeType: InteractiveRuntimeType; model?: string },
  options?: { includeHidden?: boolean }
): EnrichedRuntimeModel[] {
  const models = runtime.models ?? [];
  const runtimeType = runtime.type as InteractiveRuntimeType;
  const freshnessMap = annotateFamilyFreshness(models, routing, runtimeType);
  const ranked: Array<EnrichedRuntimeModel & { priority: number; idx: number }> = [];

  for (let idx = 0; idx < models.length; idx++) {
    const model = models[idx];
    const gov = getGovernance(routing, runtimeType, model.id);
    const hidden = Boolean(gov?.hidden);
    if (hidden && !options?.includeHidden) continue;

    const isPrimary = Boolean(
      primary && primary.runtimeType === runtimeType && primary.model && primary.model === model.id
    );
    const presetRoles = getPresetRolesForModel(routing, runtimeType, model.id);
    const recommended = Boolean(gov?.recommended);
    const note = gov?.note?.trim() || undefined;
    const fresh = freshnessMap.get(model.id) ?? { freshness: "single" as const };

    let priority = 4;
    if (hidden) priority = 6;
    else if (recommended) priority = 0;
    else if (model.isDefault) priority = 1;
    else if (presetRoles.length > 0) priority = 2;
    else if (fresh.freshness === "latest") priority = 3;
    else if (fresh.freshness === "superseded") priority = 5;

    ranked.push({
      model,
      isPrimary,
      presetRoles,
      recommended,
      hidden,
      note,
      freshness: fresh.freshness,
      supersededBy: fresh.supersededBy,
      familyKey: fresh.familyKey,
      priority,
      idx,
    });
  }

  ranked.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.idx - b.idx));
  return ranked.map(({ priority: _p, idx: _i, ...rest }) => rest);
}

function isModelExplicitlyAllowed(
  routing: SubsessionRoutingPreferences,
  runtimeType: InteractiveRuntimeType,
  modelId: string,
  primary: ResolveSubsessionDispatchInput["primary"]
): { allowed: boolean; reason?: "hidden" | "restricted" } {
  if (isModelHidden(routing, runtimeType, modelId)) {
    return { allowed: false, reason: "hidden" };
  }
  if (!routing.restrictToAllowedModels) {
    return { allowed: true };
  }
  const gov = getGovernance(routing, runtimeType, modelId);
  if (gov?.recommended) return { allowed: true };
  if (runtimeType === primary.runtimeType && primary.model && primary.model === modelId) {
    return { allowed: true };
  }
  return { allowed: false, reason: "restricted" };
}

function pickFallbackModel(
  models: RuntimeModelOption[],
  routing: SubsessionRoutingPreferences,
  runtimeType: InteractiveRuntimeType,
  preferredSuccessor?: string
): string | undefined {
  if (preferredSuccessor && !isModelHidden(routing, runtimeType, preferredSuccessor)) {
    return preferredSuccessor;
  }
  const visible = models.filter((m) => !isModelHidden(routing, runtimeType, m.id));
  const recommended = visible.find((m) => getGovernance(routing, runtimeType, m.id)?.recommended);
  if (recommended) return recommended.id;
  const def = visible.find((m) => m.isDefault);
  if (def) return def.id;
  const rawDefault = models.find((m) => m.isDefault);
  if (rawDefault && isModelHidden(routing, runtimeType, rawDefault.id)) {
    return visible[0]?.id;
  }
  return undefined;
}

export function resolveSubsessionDispatchConfig(
  input: ResolveSubsessionDispatchInput
): ResolvedSubsessionDispatch {
  const routing = input.routing ?? cloneDefaultSubsessionRouting();
  const notes: string[] = [];

  const profile: SubsessionProfile | undefined = input.profile;
  const presetKey: SubsessionPresetKey | undefined =
    profile && profile !== "inherit" ? profile : undefined;
  const preset = presetKey ? routing.presets[presetKey] : undefined;

  // 1. Resolve runtimeType (Agent first)
  let effectiveRuntime: InteractiveRuntimeType;
  if (input.runtimeType) {
    effectiveRuntime = input.runtimeType;
  } else if (preset?.runtimeType) {
    const knownAvailable =
      input.availableRuntimes.length === 0 ||
      input.availableRuntimes.some((r) => r.type === preset.runtimeType && r.available);
    effectiveRuntime = knownAvailable
      ? preset.runtimeType
      : input.isReuse
        ? (input.existing?.runtimeType ?? input.primary.runtimeType)
        : input.primary.runtimeType;
  } else if (input.isReuse && input.existing?.runtimeType) {
    effectiveRuntime = input.existing.runtimeType;
  } else {
    effectiveRuntime = input.primary.runtimeType;
  }

  let switchedFromUnavailable = false;
  const targetUnavailable = input.unavailableRuntimes?.[effectiveRuntime];
  if (targetUnavailable) {
    const isUsable = (rt: InteractiveRuntimeType) =>
      !input.unavailableRuntimes?.[rt] &&
      input.availableRuntimes.some((r) => r.type === rt && r.available);
    const hasAllowedModel = (rt: InteractiveRuntimeType): boolean => {
      if (!routing.restrictToAllowedModels) return true;
      const models = findRuntimeModels(input.availableRuntimes, rt);
      const allowed = (id: string) => isModelExplicitlyAllowed(routing, rt, id, input.primary).allowed;
      if (models.some((m) => allowed(m.id) && getGovernance(routing, rt, m.id)?.recommended)) {
        return true;
      }
      return rt === input.primary.runtimeType && Boolean(input.primary.model) && allowed(input.primary.model!);
    };
    const candidates = input.availableRuntimes
      .map((r) => r.type as InteractiveRuntimeType)
      .filter((rt) => isUsable(rt));
    const orderedCandidates = isUsable(input.primary.runtimeType)
      ? [input.primary.runtimeType, ...candidates.filter((rt) => rt !== input.primary.runtimeType)]
      : candidates;
    const fallbackRuntime =
      orderedCandidates.find((rt) => hasAllowedModel(rt)) ?? orderedCandidates[0];
    if (!fallbackRuntime) {
      throw new Error(
        `引擎 "${effectiveRuntime}" 暂时不可用（${targetUnavailable.reason}），且当前没有其他可用引擎可自动切换。请勿反复重试 "${effectiveRuntime}"，请先检查网络/VPN 或等待冷却结束。`
      );
    }
    const skippedRuntime = effectiveRuntime;
    effectiveRuntime = fallbackRuntime;
    switchedFromUnavailable = true;
    notes.push(
      `引擎 "${skippedRuntime}" 暂时不可用（${targetUnavailable.reason}，冷却中，避免反复重试触发风控），已自动改派给 "${fallbackRuntime}"`
    );
  }

  const runtimeModels = findRuntimeModels(input.availableRuntimes, effectiveRuntime);
  const onHost = (id: string) => !input.remote || runtimeModels.some(m => m.id === id);
  const freshnessMap = annotateFamilyFreshness(runtimeModels, routing, effectiveRuntime);
  const runtimeChangedOnReuse =
    Boolean(input.isReuse) &&
    Boolean(input.existing?.runtimeType) &&
    input.existing?.runtimeType !== effectiveRuntime;

  // 2. Resolve model with cross-Agent validation & governance guardrails
  let resolvedModel: string | undefined;
  let interceptedSuccessor: string | undefined;
  const requestedModel = switchedFromUnavailable ? undefined : input.model?.trim() || undefined;

  if (requestedModel) {
    // Cross-Agent sanity check: if the target runtime has a discovered model catalog, verify membership.
    if (input.remote || runtimeModels.length > 0) {
      const exactMatch = runtimeModels.find((m) => m.id === requestedModel);
      const ciMatch =
        exactMatch ??
        runtimeModels.find((m) => m.id.toLowerCase() === requestedModel.toLowerCase());
      const isKnownConfigured =
        !input.remote && requestedModel === input.primary.model && effectiveRuntime === input.primary.runtimeType;

      if (!ciMatch && !isKnownConfigured) {
        // Check whether this model actually belongs to a different available runtime!
        const ownerRuntime = input.availableRuntimes.find(
          (r) =>
            r.type !== effectiveRuntime &&
            (r.models ?? []).some((m) => m.id.toLowerCase() === requestedModel.toLowerCase())
        );
        if (ownerRuntime) {
          throw new Error(
            `模型 "${requestedModel}" 属于引擎 "${ownerRuntime.type}"，不属于目标引擎 "${effectiveRuntime}"。请将 runtime_type 改为 "${ownerRuntime.type}"，或先调用 list_available_models(runtime_type="${effectiveRuntime}") 选择 "${effectiveRuntime}" 下的可用模型。`
          );
        }
        throw new Error(
          `目标引擎 "${effectiveRuntime}" 下未找到模型 "${requestedModel}"。请先调用 list_available_models(runtime_type="${effectiveRuntime}") 查看该引擎实时可用的模型列表后再派发。`
        );
      }
    }

    const canonicalModelId =
      runtimeModels.find((m) => m.id.toLowerCase() === requestedModel.toLowerCase())?.id ??
      requestedModel;

    const check = isModelExplicitlyAllowed(routing, effectiveRuntime, canonicalModelId, input.primary);
    if (check.allowed) {
      resolvedModel = canonicalModelId;
    } else {
      interceptedSuccessor = freshnessMap.get(canonicalModelId)?.supersededBy;
      notes.push(
        check.reason === "hidden"
          ? `已拦截隐藏旧模型 ${canonicalModelId}`
          : `已拦截未授权模型 ${canonicalModelId}`
      );
    }
  }

  if (!resolvedModel) {
    const presetModelMatchesRuntime =
      preset?.model && onHost(preset.model) && (!preset.runtimeType || preset.runtimeType === effectiveRuntime);
    if (presetModelMatchesRuntime && !isModelHidden(routing, effectiveRuntime, preset.model)) {
      resolvedModel = preset.model;
    }
  }

  if (!resolvedModel) {
    if (interceptedSuccessor && !isModelHidden(routing, effectiveRuntime, interceptedSuccessor)) {
      resolvedModel = interceptedSuccessor;
    } else if (
      input.isReuse &&
      !runtimeChangedOnReuse &&
      input.existing?.model && onHost(input.existing.model) &&
      !isModelHidden(routing, effectiveRuntime, input.existing.model)
    ) {
      resolvedModel = input.existing.model;
    } else if (
      (profile === "inherit" || routing.inheritPrimaryModel) &&
      effectiveRuntime === input.primary.runtimeType
    ) {
      if (input.primary.model && onHost(input.primary.model) && !isModelHidden(routing, effectiveRuntime, input.primary.model)) {
        resolvedModel = input.primary.model;
      } else if (
        input.bot.runtimeType === effectiveRuntime &&
        input.bot.model && onHost(input.bot.model) &&
        !isModelHidden(routing, effectiveRuntime, input.bot.model)
      ) {
        resolvedModel = input.bot.model;
      } else {
        resolvedModel = pickFallbackModel(runtimeModels, routing, effectiveRuntime);
      }
    } else {
      resolvedModel = pickFallbackModel(runtimeModels, routing, effectiveRuntime);
    }
  }

  // Defaults, automatic successors and reused sessions must pass the same guard as explicit choices.
  if (routing.restrictToAllowedModels) {
    const allowed = (id: string) => onHost(id) && isModelExplicitlyAllowed(routing, effectiveRuntime, id, input.primary).allowed;
    if (!resolvedModel || !allowed(resolvedModel)) {
      const primary = effectiveRuntime === input.primary.runtimeType ? input.primary.model : undefined;
      const fallback = runtimeModels.find(m => allowed(m.id) && getGovernance(routing, effectiveRuntime, m.id)?.recommended)?.id
        ?? (primary && allowed(primary) ? primary : undefined);
      if (!fallback) {
        throw new CodedError("core.routingNoAllowlistedModel", { runtime: effectiveRuntime }, 400);
      }
      if (!notes.length) notes.push(`按白名单改用 ${fallback}`);
      resolvedModel = fallback;
    }
  }

  if (requestedModel && resolvedModel && resolvedModel !== requestedModel && notes.length > 0) {
    notes[0] = `${notes[0]}，改用 ${resolvedModel}`;
  } else if (requestedModel && !resolvedModel && notes.length > 0) {
    notes[0] = `${notes[0]}，改用引擎默认模型`;
  }

  // 3. Resolve reasoningEffort with profile default, ceiling clamp, and model alignment
  let candidateEffort: ReasoningEffort | undefined;
  if (input.reasoningEffort) {
    candidateEffort = input.reasoningEffort;
  } else if (preset?.reasoningEffort) {
    candidateEffort = preset.reasoningEffort;
  } else if (presetKey) {
    candidateEffort = SUBSESSION_PROFILE_DEFAULT_EFFORTS[presetKey];
  } else if (input.isReuse && !runtimeChangedOnReuse && input.existing?.reasoningEffort) {
    candidateEffort = input.existing.reasoningEffort;
  } else if (
    (profile === "inherit" || routing.inheritPrimaryModel) &&
    effectiveRuntime === input.primary.runtimeType
  ) {
    candidateEffort =
      input.primary.reasoningEffort ??
      (input.bot.runtimeType === effectiveRuntime ? input.bot.reasoningEffort : undefined);
  }

  const modelObj = resolvedModel
    ? runtimeModels.find((m) => m.id === resolvedModel)
    : runtimeModels.find((m) => m.isDefault);
  const ceiling = routing.maxReasoningEffort;
  if (!candidateEffort && ceiling && modelObj) {
    const implicit = modelObj.defaultReasoningEffort;
    if (implicit && clampReasoningEffort(implicit, ceiling) !== implicit) {
      candidateEffort = implicit;
    } else if (!implicit && modelObj.reasoningEfforts?.some(e => clampReasoningEffort(e, ceiling) !== e)) {
      candidateEffort = ceiling;
    }
  }
  if (candidateEffort && routing.maxReasoningEffort) {
    const clamped = clampReasoningEffort(candidateEffort, routing.maxReasoningEffort);
    if (clamped !== candidateEffort) {
      notes.push(`思考强度按上限 ${candidateEffort}→${clamped}`);
      candidateEffort = clamped;
    }
  }

  if (candidateEffort && modelObj?.reasoningEfforts !== undefined) {
    if (modelObj.reasoningEfforts.length === 0) {
      notes.push(`模型 "${modelObj.id}" 不支持调节思考模式，已忽略 ${candidateEffort}`);
      candidateEffort = undefined;
    } else {
      const aligned = alignReasoningEffort(candidateEffort, modelObj.reasoningEfforts);
      if (clampReasoningEffort(aligned, routing.maxReasoningEffort) !== aligned) {
        throw new CodedError("core.routingNoMatchingEffort", { model: modelObj.id, effort: routing.maxReasoningEffort ?? "" }, 400);
      }
      if (aligned !== candidateEffort) {
        notes.push(`按模型支持档位 ${candidateEffort}→${aligned}`);
        candidateEffort = aligned;
      }
    }
  }

  const cleanReason = input.selectionReason?.trim().slice(0, 300) || undefined;

  return {
    runtimeType: effectiveRuntime,
    model: resolvedModel,
    reasoningEffort: candidateEffort,
    profile,
    selectionReason: cleanReason,
    routingNote: notes.length > 0 ? notes.join("；") : undefined,
  };
}

function formatContextWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}m`;
  }
  return `${Math.round(tokens / 1000)}k`;
}

function providerLabelOf(m: RuntimeModelOption): string {
  return (m.providerLabel || m.providerId || "").trim();
}

function formatCompactModelLine(
  item: EnrichedRuntimeModel,
  locale: "zh-CN" | "en-US" = "zh-CN"
): string {
  const isEn = locale === "en-US";
  const m = item.model;
  const tags: string[] = [];
  const provider = providerLabelOf(m);
  if (provider) tags.push(provider);
  if (item.recommended) tags.push(isEn ? "recommended" : "推荐");
  if (m.isDefault) tags.push(isEn ? "default" : "默认");
  if (item.isPrimary) tags.push(isEn ? "primary" : "当前主会话");
  if (item.hidden) tags.push(isEn ? "hidden" : "已隐藏");
  if (item.freshness === "latest") tags.push(isEn ? "latest" : "同系最新");
  else if (item.freshness === "superseded" && item.supersededBy) {
    tags.push(isEn ? `superseded by:${item.supersededBy}` : `已有更新:${item.supersededBy}`);
  }
  if (m.isFree) tags.push(isEn ? "free" : "免费");
  else if (m.costLabel) tags.push(m.costLabel);
  const ctx = formatContextWindow(m.contextWindow);
  if (ctx) tags.push(ctx);

  const labelPart =
    m.label && m.label.trim().toLowerCase() !== m.id.trim().toLowerCase()
      ? ` (${m.label.trim()})`
      : "";
  const tagPart = tags.length > 0 ? ` [${tags.join(" | ")}]` : "";
  const effPart =
    m.reasoningEfforts === undefined
      ? ""
      : m.reasoningEfforts.length > 0
        ? ` efforts:${m.reasoningEfforts.join("/")}`
        : isEn
          ? " efforts:fixed"
          : " efforts:不支持调节";
  const rawNote = item.note || (m.description && m.description !== m.id && m.description !== m.label ? m.description : "");
  const cleanNote = rawNote.replace(/\s+/g, " ").trim();
  const notePart = cleanNote
    ? ` — ${cleanNote.length > 48 ? `${cleanNote.slice(0, 48)}…` : cleanNote}`
    : "";

  return `- \`${m.id}\`${labelPart}${tagPart}${effPart}${notePart}`;
}

/**
 * Formats live available Agents & models for the `list_available_models` MCP tool.
 * Uses compact single-line text + two-level discovery + explicit pagination so output
 * stays well under CLI truncation thresholds and NEVER silently drops models.
 */
export function formatAvailableModelsToolOutput(params: {
  remote?: boolean;
  locale?: "zh-CN" | "en-US";
  cachedRuntimes: RuntimeHealthInfo[];
  routing: SubsessionRoutingPreferences;
  primary?: { runtimeType: InteractiveRuntimeType; model?: string; reasoningEffort?: ReasoningEffort };
  unavailableRuntimes?: Partial<Record<InteractiveRuntimeType, RuntimeUnavailableInfo>>;
  query: ListAvailableModelsParams;
}): string {
  const { cachedRuntimes, routing, primary, unavailableRuntimes, query } = params;
  const locale = params.locale ?? "zh-CN";
  const isEn = locale === "en-US";

  if (cachedRuntimes.length === 0) {
    if (isEn) {
      return params.remote
        ? "No available interactive agent runtimes were detected on the remote host."
        : "No available interactive agent runtimes were detected locally.";
    }
    return params.remote ? "当前远端未探测到可用的交互式智能体引擎。" : "当前本机未探测到可用的交互式智能体引擎。";
  }

  // Mode A: Overview across all available Agents (compact, always < 2 KB)
  if (!query.runtimeType) {
    const lines: string[] = [];
    if (primary) {
      lines.push(
        isEn
          ? `Current primary session: \`${primary.runtimeType}\` / \`${primary.model || "default model"}\` / \`${primary.reasoningEffort || "default effort"}\``
          : `当前主会话：\`${primary.runtimeType}\` / \`${primary.model || "默认模型"}\` / \`${primary.reasoningEffort || "默认强度"}\``
      );
    }
    if (routing.routingGuidance) {
      lines.push(isEn ? `User routing preference: ${routing.routingGuidance}` : `用户选型偏好：${routing.routingGuidance}`);
    }
    const guardrails: string[] = [];
    if (routing.maxReasoningEffort) {
      guardrails.push(
        isEn ? `max reasoning effort=${routing.maxReasoningEffort}` : `思考强度上限=${routing.maxReasoningEffort}`
      );
    }
    if (routing.restrictToAllowedModels) {
      guardrails.push(isEn ? "allowlist enabled (recommended/primary only)" : "已开启推荐/主会话模型白名单");
    }
    if (guardrails.length > 0) {
      lines.push(isEn ? `Guardrails: ${guardrails.join(", ")}` : `护栏：${guardrails.join("，")}`);
    }

    lines.push("");
    lines.push(
      isEn
        ? params.remote
          ? "## Remote Available Agents & Model Pool Overview"
          : "## Local Available Agents & Model Pool Overview"
        : params.remote ? "## 远端可用 Agent 与上游模型池总览" : "## 本机可用 Agent 与上游模型池总览"
    );

    for (const r of cachedRuntimes) {
      const rt = r.type as InteractiveRuntimeType;
      const allModels = r.models ?? [];
      const visible = enrichAndRankModelsForRuntime(r, routing, primary, {
        includeHidden: query.includeHidden,
      });
      const hiddenCount = allModels.length - visible.length;

      // Summarize upstream providers / groups
      const providerCounts = new Map<string, number>();
      let freeCount = 0;
      for (const item of visible) {
        const prov = providerLabelOf(item.model) || (isEn ? "default" : "默认");
        providerCounts.set(prov, (providerCounts.get(prov) ?? 0) + 1);
        if (item.model.isFree) freeCount++;
      }
      const sortedProviders = [...providerCounts.entries()].sort((a, b) => b[1] - a[1]);
      const provSummary = sortedProviders
        .slice(0, 12)
        .map(([p, c]) => `${p}(${c})`)
        .join(", ");
      const provOverflow =
        sortedProviders.length > 12
          ? isEn
            ? ` (${sortedProviders.length} groups total)`
            : ` 等共 ${sortedProviders.length} 个分组`
          : "";

      const defaultItem = visible.find((v) => v.model.isDefault);
      const recommendedItems = visible.filter((v) => v.recommended);

      const unavail = unavailableRuntimes?.[rt];
      lines.push(
        isEn
          ? `### \`${rt}\` (${RUNTIME_DISPLAY_NAMES[rt] ?? rt})${unavail ? " [unavailable/cooling down]" : ""} — ${visible.length} models${hiddenCount > 0 ? ` (${hiddenCount} hidden)` : ""}${freeCount > 0 ? `, ${freeCount} free` : ""}`
          : `### \`${rt}\` (${RUNTIME_DISPLAY_NAMES[rt] ?? rt})${unavail ? " [暂不可用/冷却中]" : ""} — 可用 ${visible.length} 个模型${hiddenCount > 0 ? `（已隐藏 ${hiddenCount} 个旧模型）` : ""}${freeCount > 0 ? `，含 ${freeCount} 个免费模型` : ""}`
      );
      if (unavail) {
        lines.push(
          isEn
            ? `- ⚠️ Unavailable: ${unavail.reason} (cooling down; dispatches auto-reroute to another engine—do not retry repeatedly)`
            : `- ⚠️ 暂不可用：${unavail.reason}（冷却中，派发时会自动改派给其他可用引擎，请勿反复重试）`
        );
      }
      if (defaultItem) {
        lines.push(isEn ? `- Default model: \`${defaultItem.model.id}\`` : `- 默认模型：\`${defaultItem.model.id}\``);
      }
      if (provSummary) {
        lines.push(
          isEn ? `- Upstream providers/groups: ${provSummary}${provOverflow}` : `- 上游供应商/分组：${provSummary}${provOverflow}`
        );
      }
      if (recommendedItems.length > 0) {
        lines.push(
          isEn
            ? `- User recommended: ${recommendedItems
                .slice(0, 6)
                .map((i) => `\`${i.model.id}\`${i.note ? `(${i.note})` : ""}`)
                .join(", ")}`
            : `- 用户推荐：${recommendedItems
                .slice(0, 6)
                .map((i) => `\`${i.model.id}\`${i.note ? `(${i.note})` : ""}`)
                .join(", ")}`
        );
      }
      if (visible.length > 0) {
        const topPreview = visible
          .filter((v) => v.freshness !== "superseded")
          .slice(0, 5)
          .map((v) => `\`${v.model.id}\``)
          .join(", ");
        if (topPreview) {
          lines.push(isEn ? `- Active representative models: ${topPreview}` : `- 活跃代表型号：${topPreview}`);
        }
      } else {
        lines.push(
          isEn
            ? `- Model catalog: uses CLI default model (no list returned)`
            : `- 模型清单：使用该 CLI 默认模型（未返回列表）`
        );
      }
    }

    lines.push("");
    lines.push(
      isEn
        ? `Next step: pick the best Agent for the task, then call \`list_available_models(runtime_type="<engine>")\` for its full paginated catalog (supports \`provider\` / \`query\` / \`latest_only\` / \`page\`; never silently truncated).`
        : `下一步：先根据任务选择合适的 Agent，再调用 \`list_available_models(runtime_type="<引擎>")\` 查看该 Agent 下的完整模型清单（支持 \`provider\` / \`query\` / \`latest_only\` / \`page\` 筛选，绝不静默截断）。`
    );
    return lines.join("\n");
  }

  // Mode B: Detailed paginated listing for one specific Agent
  const targetRuntime = cachedRuntimes.find((r) => r.type === query.runtimeType);
  if (!targetRuntime) {
    const avail = cachedRuntimes.map((r) => `\`${r.type}\``).join(", ");
    return isEn
      ? `Runtime \`${query.runtimeType}\` is currently unavailable. Available ${params.remote ? "remote" : "local"} runtimes: ${avail}.`
      : `引擎 \`${query.runtimeType}\` 当前不可用。${params.remote ? "远端" : "本机"}可用引擎：${avail}。`;
  }

  const allEnriched = enrichAndRankModelsForRuntime(targetRuntime, routing, primary, {
    includeHidden: query.includeHidden,
  });

  // Collect provider summary before filtering so the LLM can always narrow down.
  const providerCounts = new Map<string, number>();
  for (const item of allEnriched) {
    const prov = providerLabelOf(item.model);
    if (prov) providerCounts.set(prov, (providerCounts.get(prov) ?? 0) + 1);
  }

  let filtered = allEnriched;
  let foldedOlderCount = 0;
  if (query.latestOnly) {
    const before = filtered.length;
    filtered = filtered.filter((item) => item.freshness !== "superseded");
    foldedOlderCount = before - filtered.length;
  }
  if (query.provider?.trim()) {
    const pq = query.provider.trim().toLowerCase();
    filtered = filtered.filter((item) => {
      const pid = (item.model.providerId ?? "").toLowerCase();
      const plabel = (item.model.providerLabel ?? "").toLowerCase();
      return pid.includes(pq) || plabel.includes(pq);
    });
  }
  if (query.query?.trim()) {
    const kw = query.query.trim().toLowerCase();
    filtered = filtered.filter(
      (item) =>
        item.model.id.toLowerCase().includes(kw) ||
        item.model.label.toLowerCase().includes(kw) ||
        providerLabelOf(item.model).toLowerCase().includes(kw) ||
        (item.note ?? "").toLowerCase().includes(kw) ||
        (item.model.description ?? "").toLowerCase().includes(kw)
    );
  }

  const pageSize = Math.max(10, Math.min(150, Math.floor(query.pageSize ?? 80)));
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.max(1, Math.min(totalPages, Math.floor(query.page ?? 1)));
  const startIdx = (page - 1) * pageSize;
  const pageItems = filtered.slice(startIdx, startIdx + pageSize);

  const lines: string[] = [];
  const rt = targetRuntime.type as InteractiveRuntimeType;
  const filterTags: string[] = [];
  if (query.provider?.trim()) filterTags.push(`provider=${query.provider.trim()}`);
  if (query.query?.trim()) filterTags.push(`query=${query.query.trim()}`);
  if (query.latestOnly) {
    filterTags.push(
      isEn
        ? `latest_only=true (${foldedOlderCount} older folded)`
        : `latest_only=true(已折叠 ${foldedOlderCount} 个同系旧版)`
    );
  }

  lines.push(
    isEn
      ? `## \`${rt}\` (${RUNTIME_DISPLAY_NAMES[rt] ?? rt}) Available Models (page ${page}/${totalPages}, showing ${total === 0 ? 0 : startIdx + 1}-${startIdx + pageItems.length} / ${total}; no silent truncation)`
      : `## \`${rt}\` (${RUNTIME_DISPLAY_NAMES[rt] ?? rt}) 可用模型（第 ${page}/${totalPages} 页，展示 ${total === 0 ? 0 : startIdx + 1}-${startIdx + pageItems.length} / 共 ${total} 个；无静默截断）`
  );
  const detailUnavail = unavailableRuntimes?.[rt];
  if (detailUnavail) {
    lines.push(
      isEn
        ? `> ⚠️ Unavailable/cooling down: ${detailUnavail.reason} (dispatches to \`${rt}\` auto-reroute to another available engine; do not retry repeatedly)`
        : `> ⚠️ 暂不可用/冷却中：${detailUnavail.reason}（派发给 \`${rt}\` 时会自动改派给其他可用引擎，请勿反复重试）`
    );
  }
  if (filterTags.length > 0) {
    lines.push(isEn ? `Active filters: ${filterTags.join(", ")}` : `当前筛选：${filterTags.join("，")}`);
  }
  if (providerCounts.size > 1) {
    const provList = [...providerCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([p, c]) => `${p}(${c})`)
      .join(", ");
    lines.push(isEn ? `Provider groups in this runtime: ${provList}` : `该引擎包含的供应商分组：${provList}`);
  }
  if (routing.maxReasoningEffort) {
    lines.push(
      isEn
        ? `Max reasoning effort: \`${routing.maxReasoningEffort}\``
        : `思考强度上限：\`${routing.maxReasoningEffort}\``
    );
  }
  if (routing.routingGuidance) {
    lines.push(isEn ? `User routing preference: ${routing.routingGuidance}` : `用户选型偏好：${routing.routingGuidance}`);
  }
  lines.push("");

  if (pageItems.length === 0) {
    lines.push(
      allEnriched.length === 0
        ? isEn
          ? "This runtime did not return a model list; omitting model will use its CLI default."
          : "该引擎未返回具体模型清单，派发时省略 model 将使用其 CLI 默认模型。"
        : isEn
          ? "No models matched the current filters. Relax provider / query and try again."
          : "当前筛选条件下无匹配模型，请放宽 provider / query 条件重试。"
    );
  } else {
    for (const item of pageItems) {
      lines.push(formatCompactModelLine(item, locale));
    }
  }

  if (page < totalPages) {
    lines.push("");
    lines.push(
      isEn
        ? `${total - (startIdx + pageItems.length)} more models not shown: call \`list_available_models(runtime_type="${rt}", page=${page + 1})\` or filter with \`provider\` / \`query\` / \`latest_only=true\`.`
        : `还有 ${total - (startIdx + pageItems.length)} 个模型未展示：请调用 \`list_available_models(runtime_type="${rt}", page=${page + 1})\` 翻页，或传 \`provider\` / \`query\` / \`latest_only=true\` 精准筛选。`
    );
  }

  return lines.join("\n");
}

/**
 * Ultra-lean prompt section injected into primary sessions (NO raw model lists!).
 * Tells the coordinator which Agents are online and teaches the dynamic 3-step selection flow.
 */
export function buildLeanSubsessionPromptContext(params: {
  remote?: boolean;
  locale?: "zh-CN" | "en-US";
  cachedRuntimes: RuntimeHealthInfo[];
  routing: SubsessionRoutingPreferences;
  primary: { runtimeType: InteractiveRuntimeType; model?: string; reasoningEffort?: ReasoningEffort };
}): string {
  const { cachedRuntimes, routing, primary } = params;
  const isEn = params.locale === "en-US";
  const lines: string[] = [];

  const primaryModelLabel = primary.model || (isEn ? "runtime default" : "引擎默认模型");
  const primaryEffortLabel = primary.reasoningEffort || (isEn ? "runtime default" : "引擎默认强度");
  lines.push(
    isEn
      ? `Current primary session: runtime \`${primary.runtimeType}\`, model \`${primaryModelLabel}\`, reasoning effort \`${primaryEffortLabel}\`.`
      : `当前主会话：引擎 \`${primary.runtimeType}\`，模型 \`${primaryModelLabel}\`，思考强度 \`${primaryEffortLabel}\`。`
  );

  if (cachedRuntimes.length > 0) {
    const agentSummary = cachedRuntimes
      .map((r) => {
        const visibleCount = enrichAndRankModelsForRuntime(r, routing, primary).length;
        return isEn
          ? `\`${r.type}\`(${visibleCount > 0 ? `${visibleCount} models` : "CLI default"})`
          : `\`${r.type}\`(${visibleCount > 0 ? `${visibleCount} 模型` : "CLI 默认"})`;
      })
      .join(isEn ? ", " : "、");
    lines.push(
      isEn
        ? `${params.remote ? "Remote" : "Local"} online runtimes: ${agentSummary} (model catalogs are not preloaded; call \`list_available_models\` before dispatching).`
        : `${params.remote ? "远端" : "本机"}在线引擎：${agentSummary}（模型池不常驻提示词，派发前请按需用 \`list_available_models\` 查询）。`
    );
  }

  if (routing.routingGuidance) {
    lines.push(
      isEn
        ? `User subsession routing preference:\n${routing.routingGuidance}`
        : `用户分会话选型偏好：\n${routing.routingGuidance}`
    );
  }

  const policyNotes: string[] = [];
  if (routing.maxReasoningEffort) {
    policyNotes.push(
      isEn ? `max reasoning effort \`${routing.maxReasoningEffort}\`` : `思考强度上限 \`${routing.maxReasoningEffort}\``
    );
  }
  if (routing.restrictToAllowedModels) {
    policyNotes.push(isEn ? "allowlist only (recommended/primary)" : "仅允许推荐/主会话模型");
  }
  if (routing.inheritPrimaryModel) {
    policyNotes.push(isEn ? "inherit primary model when omitted" : "未指定 model 时同引擎沿用主会话模型");
  }
  if (policyNotes.length > 0) {
    lines.push(
      isEn ? `Active guardrails: ${policyNotes.join("; ")}.` : `生效护栏：${policyNotes.join("；")}。`
    );
  }

  return `\n${lines.join("\n")}\n`;
}

export function buildAvailableRuntimesSummaryForListSubsessions(params: {
  cachedRuntimes: RuntimeHealthInfo[];
  routing: SubsessionRoutingPreferences;
  locale?: "zh-CN" | "en-US";
  unavailableRuntimes?: Partial<Record<InteractiveRuntimeType, RuntimeUnavailableInfo>>;
}) {
  const isEn = params.locale === "en-US";
  return params.cachedRuntimes.map((r) => {
    const visible = enrichAndRankModelsForRuntime(r, params.routing);
    const defaultItem = visible.find((v) => v.model.isDefault);
    const unavail = params.unavailableRuntimes?.[r.type as InteractiveRuntimeType];
    return {
      runtime_type: r.type,
      model_count: visible.length,
      default_model: defaultItem?.model.id ?? null,
      ...(unavail ? { unavailable: true, unavailable_reason: unavail.reason } : {}),
      hint: unavail
        ? isEn
          ? `Unavailable/cooling down (${unavail.reason}); dispatches auto-reroute—do not retry repeatedly`
          : `暂不可用/冷却中（${unavail.reason}），派发时会自动改派给其他可用引擎，请勿反复重试`
        : isEn
          ? "Call list_available_models to inspect the full paginated model list"
          : "调用 list_available_models 查看完整分页模型列表",
    };
  });
}
