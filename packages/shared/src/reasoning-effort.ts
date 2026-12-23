import { z } from "zod";
import { getRuntimeMetadata } from "./runtime-capabilities.js";
import type { RuntimeModelOption, RuntimeReasoningEffortOption } from "./types/events.js";

/**
 * Permissive native effort/mode identifier accepted across runtimes
 * (e.g. `none`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`,
 * or any future model-defined thinking mode).
 */
export const REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

export const ReasoningEffortSchema = z
  .string()
  .trim()
  .min(1, "思考模式不能为空")
  .max(40, "思考模式标识过长")
  .regex(REASONING_EFFORT_PATTERN, "思考模式格式无效");

export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

/**
 * Relative intensity order for commonly known reasoning modes.
 * Used ONLY for ranking/fallback matching across models — never as a whitelist to drop native modes.
 */
export const KNOWN_REASONING_EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  default: 3,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  persistent: 8,
};

export type ReasoningEffortTier = "off" | "low" | "medium" | "high" | "max";

export interface ReasoningEffortDisplayMeta {
  id: ReasoningEffort;
  label: string;
  desc: string;
  nativeDescription?: string;
  tier: ReasoningEffortTier;
  power: number;
}

const KNOWN_EFFORT_DISPLAY: Readonly<
  Record<string, Omit<ReasoningEffortDisplayMeta, "id" | "nativeDescription">>
> = {
  none: { label: "None", desc: "关闭思考", tier: "off", power: 0.65 },
  off: { label: "Off", desc: "关闭思考", tier: "off", power: 0.65 },
  minimal: { label: "Minimal", desc: "极简推理", tier: "low", power: 0.72 },
  low: { label: "Low", desc: "快速响应", tier: "low", power: 0.78 },
  default: { label: "Default", desc: "默认模式", tier: "medium", power: 0.9 },
  medium: { label: "Medium", desc: "均衡推理", tier: "medium", power: 0.92 },
  high: { label: "High", desc: "深度思考", tier: "high", power: 1.08 },
  xhigh: { label: "Extra High", desc: "极深推理", tier: "max", power: 1.2 },
  max: { label: "Max", desc: "满血推理", tier: "max", power: 1.28 },
  ultra: { label: "Ultra", desc: "超强推理", tier: "max", power: 1.32 },
  persistent: { label: "Persistent", desc: "持续深度推理", tier: "max", power: 1.35 },
};

/**
 * Validates and trims a raw effort identifier without restricting to a hardcoded enum.
 * Optionally canonicalizes well-known alias spellings (e.g. `extra_high` -> `xhigh`).
 */
export function normalizeReasoningEffort(
  raw: unknown,
  options?: { canonicalizeAliases?: boolean }
): ReasoningEffort | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !REASONING_EFFORT_PATTERN.test(trimmed)) return undefined;
  const lower = trimmed.toLowerCase();
  if (options?.canonicalizeAliases) {
    if (lower === "extra_high" || lower === "extra-high") return "xhigh";
  }
  if (lower in KNOWN_REASONING_EFFORT_RANK) return lower;
  return trimmed;
}

export function getReasoningEffortRank(effort: string): number | undefined {
  return KNOWN_REASONING_EFFORT_RANK[effort.trim().toLowerCase()];
}

export function humanizeReasoningEffort(id: string): string {
  return id
    .trim()
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function getReasoningEffortMeta(
  effort: ReasoningEffort,
  option?: RuntimeReasoningEffortOption,
  position?: { index: number; total: number }
): ReasoningEffortDisplayMeta {
  const key = effort.trim().toLowerCase();
  const known = KNOWN_EFFORT_DISPLAY[key];
  const nativeDescription = option?.description?.trim() || undefined;
  if (known) {
    return {
      id: effort,
      label: option?.label?.trim() || known.label,
      desc: known.desc,
      nativeDescription,
      tier: known.tier,
      power: known.power,
    };
  }
  let tier: ReasoningEffortTier = "medium";
  let power = 1;
  if (position && position.total > 1) {
    const ratio = position.index / (position.total - 1);
    if (ratio >= 0.78) {
      tier = "max";
      power = 1.24;
    } else if (ratio >= 0.5) {
      tier = "high";
      power = 1.08;
    } else if (ratio <= 0.2) {
      tier = "low";
      power = 0.78;
    }
  }
  return {
    id: effort,
    label: option?.label?.trim() || humanizeReasoningEffort(effort) || effort,
    desc: nativeDescription || "模型原生模式",
    nativeDescription,
    tier,
    power,
  };
}

/**
 * Sorts unordered effort lists (e.g. object keys) using known intensity rank while
 * preserving any unknown/custom efforts in their original relative order at the end.
 */
export function sortReasoningEfforts(efforts: readonly ReasoningEffort[]): ReasoningEffort[] {
  const deduped: ReasoningEffort[] = [];
  for (const e of efforts) {
    if (!deduped.includes(e)) deduped.push(e);
  }
  return deduped
    .map((value, idx) => ({ value, idx, rank: getReasoningEffortRank(value) }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) {
        return a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx;
      }
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.idx - b.idx;
    })
    .map((entry) => entry.value);
}

/**
 * Returns fallback efforts ONLY when a runtime has not reported per-model capabilities at all.
 * Models that explicitly report `reasoningEfforts: []` (or runtimes with no effort flag) return `[]`.
 */
export function getRuntimeFallbackEfforts(runtimeType?: string): ReasoningEffort[] {
  return [...(getRuntimeMetadata(runtimeType)?.fallbackReasoningEfforts ?? [])];
}

/**
 * Resolves the exact list of native reasoning modes supported by the given model.
 * - Explicit `model.reasoningEffortOptions` / `model.reasoningEfforts` (including `[]`) ALWAYS win.
 * - Only when the model metadata is absent (`undefined`) does it fall back to runtime defaults.
 */
export function getModelReasoningEffortOptions(
  model: RuntimeModelOption | undefined,
  runtimeType?: string
): RuntimeReasoningEffortOption[] {
  if (model && Array.isArray(model.reasoningEffortOptions)) {
    const out: RuntimeReasoningEffortOption[] = [];
    const seen = new Set<string>();
    for (const opt of model.reasoningEffortOptions) {
      const id = normalizeReasoningEffort(opt?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        ...(opt.label?.trim() ? { label: opt.label.trim() } : {}),
        ...(opt.description?.trim() ? { description: opt.description.trim() } : {}),
      });
    }
    return out;
  }

  if (model && Array.isArray(model.reasoningEfforts)) {
    const out: RuntimeReasoningEffortOption[] = [];
    const seen = new Set<string>();
    for (const raw of model.reasoningEfforts) {
      const id = normalizeReasoningEffort(raw);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
    }
    return out;
  }

  const fallback = getRuntimeFallbackEfforts(runtimeType);
  // A probed runtime default (e.g. remote codex `model_reasoning_effort = "minimal"`)
  // must stay selectable even when it is outside the generic fallback list.
  const declaredDefault = normalizeReasoningEffort(model?.defaultReasoningEffort);
  if (declaredDefault && !fallback.includes(declaredDefault)) {
    return sortReasoningEfforts([...fallback, declaredDefault]).map((id) => ({ id }));
  }
  return fallback.map((id) => ({ id }));
}

export function getModelReasoningEfforts(
  model: RuntimeModelOption | undefined,
  runtimeType?: string
): ReasoningEffort[] {
  return getModelReasoningEffortOptions(model, runtimeType).map((opt) => opt.id);
}

/**
 * Resolves the effective effort for a specific model:
 * - Returns `undefined` when the model does not support configurable reasoning effort.
 * - Preserves `preferred` verbatim if supported by the model.
 * - Otherwise picks the closest known rank (breaking ties toward the model default),
 *   or falls back to the model's declared default / first available mode.
 */
export function resolveReasoningEffortForModel(
  model: RuntimeModelOption | undefined,
  runtimeType: string | undefined,
  preferred?: ReasoningEffort
): ReasoningEffort | undefined {
  const efforts = getModelReasoningEfforts(model, runtimeType);
  if (efforts.length === 0) return undefined;
  if (preferred && efforts.includes(preferred)) return preferred;

  if (preferred) {
    const preferredRank = getReasoningEffortRank(preferred);
    if (preferredRank !== undefined) {
      const modelDefault = model?.defaultReasoningEffort;
      let best: ReasoningEffort | undefined;
      let bestDist = Number.POSITIVE_INFINITY;
      let bestRank = -1;
      for (const candidate of efforts) {
        const rank = getReasoningEffortRank(candidate);
        if (rank === undefined) continue;
        const dist = Math.abs(rank - preferredRank);
        if (
          dist < bestDist ||
          (dist === bestDist &&
            (candidate === modelDefault || (best !== modelDefault && rank > bestRank)))
        ) {
          best = candidate;
          bestDist = dist;
          bestRank = rank;
        }
      }
      if (best) return best;
    }
  }

  if (model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort)) {
    return model.defaultReasoningEffort;
  }
  if (efforts.includes("medium")) return "medium";
  if (efforts.includes("high")) return "high";
  return efforts[0];
}
