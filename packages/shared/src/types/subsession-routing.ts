import { z } from "zod";
import {
  getReasoningEffortRank,
  KNOWN_REASONING_EFFORT_RANK,
  sortReasoningEfforts,
} from "../reasoning-effort.js";
import {
  InteractiveRuntimeTypeSchema,
  ReasoningEffortSchema,
  type InteractiveRuntimeType,
  type ReasoningEffort,
} from "./bot.js";

export const SubsessionProfileSchema = z.enum(["inherit", "fast", "coding", "deep"]);
export type SubsessionProfile = z.infer<typeof SubsessionProfileSchema>;

export const SubsessionPresetKeySchema = z.enum(["fast", "coding", "deep"]);
export type SubsessionPresetKey = z.infer<typeof SubsessionPresetKeySchema>;

export const SUBSESSION_PRESET_KEYS: readonly SubsessionPresetKey[] = ["fast", "coding", "deep"];

export const SUBSESSION_PROFILE_DEFAULT_EFFORTS: Record<SubsessionPresetKey, ReasoningEffort> = {
  fast: "low",
  coding: "medium",
  deep: "high",
};

export const EFFORT_RANK: Readonly<Record<string, number>> = KNOWN_REASONING_EFFORT_RANK;

/** Ceiling schema only accepts rankable reasoning efforts so clamping is well-defined. */
export const MaxReasoningEffortSchema = ReasoningEffortSchema.refine(
  (v) => getReasoningEffortRank(v) !== undefined,
  "无效的思考强度上限"
);

export const SubsessionRouteTargetSchema = z.object({
  runtimeType: InteractiveRuntimeTypeSchema.optional(),
  model: z.string().trim().max(120).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
});
export type SubsessionRouteTarget = z.infer<typeof SubsessionRouteTargetSchema>;

export const SubsessionRoutingPresetsSchema = z.object({
  fast: SubsessionRouteTargetSchema.optional(),
  coding: SubsessionRouteTargetSchema.optional(),
  deep: SubsessionRouteTargetSchema.optional(),
});
export type SubsessionRoutingPresets = z.infer<typeof SubsessionRoutingPresetsSchema>;

export const ModelGovernanceEntrySchema = z.object({
  hidden: z.boolean().optional(),
  recommended: z.boolean().optional(),
  note: z.string().trim().max(120).optional(),
});
export type ModelGovernanceEntry = z.infer<typeof ModelGovernanceEntrySchema>;

export interface SubsessionRoutingPreferences {
  /** Optional natural-language routing preferences injected into primary sessions to guide dynamic Agent & model selection. */
  routingGuidance: string;
  /** When true, same-engine subsessions without an explicit model inherit the primary session's model (default: false). */
  inheritPrimaryModel: boolean;
  /** When true, only non-hidden recommended or primary models may be dispatched, including via presets. */
  restrictToAllowedModels: boolean;
  /** Optional ceiling on reasoning effort for dispatched subsessions; null means unlimited. */
  maxReasoningEffort: ReasoningEffort | null;
  /** Optional static role/tier presets (empty by default so the coordinator chooses dynamically). */
  presets: SubsessionRoutingPresets;
  /** Per-model visibility, recommendation flag, and short cost/role note keyed by `${runtimeType}:${modelId}`. */
  modelGovernance: Record<string, ModelGovernanceEntry>;
}

export const SubsessionRoutingPreferencesPatchSchema = z.object({
  routingGuidance: z.string().max(2000).optional(),
  inheritPrimaryModel: z.boolean().optional(),
  restrictToAllowedModels: z.boolean().optional(),
  maxReasoningEffort: MaxReasoningEffortSchema.nullable().optional(),
  presets: z
    .object({
      fast: SubsessionRouteTargetSchema.nullable().optional(),
      coding: SubsessionRouteTargetSchema.nullable().optional(),
      deep: SubsessionRouteTargetSchema.nullable().optional(),
    })
    .optional(),
  modelGovernance: z.record(z.string(), ModelGovernanceEntrySchema.nullable()).optional(),
});
export type SubsessionRoutingPreferencesPatch = z.infer<typeof SubsessionRoutingPreferencesPatchSchema>;

export function modelGovernanceKey(runtimeType: string, modelId: string): string {
  return `${runtimeType.trim()}:${modelId.trim()}`;
}

export function clampReasoningEffort(
  effort: ReasoningEffort,
  ceiling: ReasoningEffort | null | undefined
): ReasoningEffort {
  if (!ceiling) return effort;
  const effortRank = getReasoningEffortRank(effort);
  const ceilingRank = getReasoningEffortRank(ceiling);
  if (effortRank === undefined || ceilingRank === undefined) return effort;
  return effortRank > ceilingRank ? ceiling : effort;
}

export function alignReasoningEffort(
  effort: ReasoningEffort,
  supportedEfforts?: readonly ReasoningEffort[]
): ReasoningEffort {
  if (!supportedEfforts || supportedEfforts.length === 0) return effort;
  if (supportedEfforts.includes(effort)) return effort;
  const targetRank = getReasoningEffortRank(effort);
  const sorted = sortReasoningEfforts(supportedEfforts);
  if (targetRank === undefined) return sorted[0];
  // Prefer the closest lower supported effort; if none is lower, pick the lowest available.
  let lowerMatch: ReasoningEffort | undefined;
  for (const candidate of sorted) {
    const rank = getReasoningEffortRank(candidate);
    if (rank !== undefined && rank <= targetRank) lowerMatch = candidate;
  }
  return lowerMatch ?? sorted[0];
}

function normalizeRouteTarget(raw: unknown): SubsessionRouteTarget | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = SubsessionRouteTargetSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const out: SubsessionRouteTarget = {};
  if (parsed.data.runtimeType) out.runtimeType = parsed.data.runtimeType;
  if (parsed.data.model && parsed.data.model.trim()) out.model = parsed.data.model.trim();
  if (parsed.data.reasoningEffort) out.reasoningEffort = parsed.data.reasoningEffort;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeGovernanceEntry(raw: unknown): ModelGovernanceEntry | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const parsed = ModelGovernanceEntrySchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const out: ModelGovernanceEntry = {};
  if (parsed.data.hidden) out.hidden = true;
  if (parsed.data.recommended && !out.hidden) out.recommended = true;
  if (parsed.data.note && parsed.data.note.trim()) out.note = parsed.data.note.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

export function cloneDefaultSubsessionRouting(): SubsessionRoutingPreferences {
  return {
    routingGuidance: "",
    inheritPrimaryModel: false,
    restrictToAllowedModels: false,
    maxReasoningEffort: null,
    presets: {},
    modelGovernance: {},
  };
}

export function normalizeSubsessionRouting(raw: unknown): SubsessionRoutingPreferences {
  const defaults = cloneDefaultSubsessionRouting();
  if (!raw || typeof raw !== "object") return defaults;
  const obj = raw as Record<string, unknown>;

  const routingGuidance =
    typeof obj.routingGuidance === "string"
      ? obj.routingGuidance.trim().slice(0, 2000)
      : defaults.routingGuidance;
  const inheritPrimaryModel =
    typeof obj.inheritPrimaryModel === "boolean"
      ? obj.inheritPrimaryModel
      : defaults.inheritPrimaryModel;
  const restrictToAllowedModels =
    typeof obj.restrictToAllowedModels === "boolean"
      ? obj.restrictToAllowedModels
      : defaults.restrictToAllowedModels;
  const maxEffParsed =
    obj.maxReasoningEffort === null || obj.maxReasoningEffort === undefined
      ? null
      : MaxReasoningEffortSchema.safeParse(obj.maxReasoningEffort).success
        ? (obj.maxReasoningEffort as ReasoningEffort)
        : null;

  const presets: SubsessionRoutingPresets = {};
  if (obj.presets && typeof obj.presets === "object") {
    const rawPresets = obj.presets as Record<string, unknown>;
    for (const key of SUBSESSION_PRESET_KEYS) {
      const target = normalizeRouteTarget(rawPresets[key]);
      if (target) presets[key] = target;
    }
  }

  const modelGovernance: Record<string, ModelGovernanceEntry> = {};
  if (obj.modelGovernance && typeof obj.modelGovernance === "object") {
    for (const [k, v] of Object.entries(obj.modelGovernance as Record<string, unknown>)) {
      const trimmedKey = k.trim();
      if (!trimmedKey || !trimmedKey.includes(":")) continue;
      const normalized = normalizeGovernanceEntry(v);
      if (normalized) modelGovernance[trimmedKey] = normalized;
    }
  }

  return {
    routingGuidance,
    inheritPrimaryModel,
    restrictToAllowedModels,
    maxReasoningEffort: maxEffParsed,
    presets,
    modelGovernance,
  };
}

export function mergeSubsessionRouting(
  base: SubsessionRoutingPreferences,
  patch: SubsessionRoutingPreferencesPatch
): SubsessionRoutingPreferences {
  const nextPresets: SubsessionRoutingPresets = { ...base.presets };
  if (patch.presets) {
    for (const key of SUBSESSION_PRESET_KEYS) {
      if (!(key in patch.presets)) continue;
      const val = patch.presets[key];
      if (val === null) {
        delete nextPresets[key];
      } else {
        const normalized = normalizeRouteTarget(val);
        if (normalized) nextPresets[key] = normalized;
        else delete nextPresets[key];
      }
    }
  }

  const nextGovernance: Record<string, ModelGovernanceEntry> = { ...base.modelGovernance };
  if (patch.modelGovernance) {
    for (const [key, val] of Object.entries(patch.modelGovernance)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || !trimmedKey.includes(":")) continue;
      if (val === null) {
        delete nextGovernance[trimmedKey];
      } else {
        const normalized = normalizeGovernanceEntry(val);
        if (normalized) nextGovernance[trimmedKey] = normalized;
        else delete nextGovernance[trimmedKey];
      }
    }
  }

  return {
    routingGuidance:
      patch.routingGuidance !== undefined
        ? patch.routingGuidance.trim().slice(0, 2000)
        : base.routingGuidance,
    inheritPrimaryModel: patch.inheritPrimaryModel ?? base.inheritPrimaryModel,
    restrictToAllowedModels: patch.restrictToAllowedModels ?? base.restrictToAllowedModels,
    maxReasoningEffort:
      patch.maxReasoningEffort !== undefined ? patch.maxReasoningEffort : base.maxReasoningEffort,
    presets: nextPresets,
    modelGovernance: nextGovernance,
  };
}

export function isInteractiveRuntimeType(value: unknown): value is InteractiveRuntimeType {
  return InteractiveRuntimeTypeSchema.safeParse(value).success;
}
