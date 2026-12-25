import { z } from "zod";

export const FormationTemplateSchema = z.enum(["relay", "pincer", "race", "cover"]);
export type FormationTemplate = z.infer<typeof FormationTemplateSchema>;

export interface FormationSpec {
  id: FormationTemplate;
  description: string;
  requiresHeterogeneousReview: boolean;
  usesMultipleWorktrees: boolean;
}

export interface SwarmPreferences {
  stallEnabled: boolean;
  stallThresholdMinutes: number;
  cooldownMinutes: number;
  maxWakes: number;
  budgetEnabled: boolean;
  budgetLimitUsd?: number;
}

export const DEFAULT_SWARM_PREFERENCES: SwarmPreferences = {
  stallEnabled: true,
  stallThresholdMinutes: 3,
  cooldownMinutes: 10,
  maxWakes: 3,
  budgetEnabled: false,
};

export function cloneDefaultSwarmPreferences(): SwarmPreferences {
  return { ...DEFAULT_SWARM_PREFERENCES };
}

export const SwarmPreferencesPatchSchema = z.object({
  stallEnabled: z.boolean().optional(),
  stallThresholdMinutes: z.number().int().min(1).max(60).optional(),
  cooldownMinutes: z.number().int().min(1).max(120).optional(),
  maxWakes: z.number().int().min(1).max(20).optional(),
  budgetEnabled: z.boolean().optional(),
  budgetLimitUsd: z.number().min(0).max(100_000).nullable().optional(),
});
export type SwarmPreferencesPatch = z.infer<typeof SwarmPreferencesPatchSchema>;

export function normalizeSwarmPreferences(raw: unknown): SwarmPreferences {
  const d = cloneDefaultSwarmPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.min(max, Math.max(min, Math.round(v)))
      : fallback;
  const limit =
    typeof o.budgetLimitUsd === "number" && Number.isFinite(o.budgetLimitUsd) && o.budgetLimitUsd > 0
      ? Math.min(100_000, Math.round(o.budgetLimitUsd * 100) / 100)
      : undefined;
  return {
    stallEnabled: typeof o.stallEnabled === "boolean" ? o.stallEnabled : d.stallEnabled,
    stallThresholdMinutes: clampInt(o.stallThresholdMinutes, 1, 60, d.stallThresholdMinutes),
    cooldownMinutes: clampInt(o.cooldownMinutes, 1, 120, d.cooldownMinutes),
    maxWakes: clampInt(o.maxWakes, 1, 20, d.maxWakes),
    budgetEnabled: typeof o.budgetEnabled === "boolean" ? o.budgetEnabled : d.budgetEnabled,
    ...(limit !== undefined ? { budgetLimitUsd: limit } : {}),
  };
}

export function mergeSwarmPreferences(
  base: SwarmPreferences,
  patch: SwarmPreferencesPatch
): SwarmPreferences {
  const nextLimit =
    patch.budgetLimitUsd === null
      ? undefined
      : patch.budgetLimitUsd !== undefined
        ? patch.budgetLimitUsd
        : base.budgetLimitUsd;
  return normalizeSwarmPreferences({
    ...base,
    ...patch,
    budgetLimitUsd: nextLimit,
  });
}
