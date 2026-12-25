import { z } from "zod";

export interface SkillCandidateRecord {
  id: string;
  channelId: string;
  botId?: string;
  name: string;
  description: string;
  markdown: string;
  toolCallCount: number;
  status: "pending" | "accepted" | "dismissed";
  createdAt: string;
  resolvedAt?: string;
  skillPath?: string;
}

export interface ThreadBriefRecord {
  channelId: string;
  summary: string;
  updatedAt: string;
}

export interface AfterTurnPreferences {
  enabled: boolean;
  toolCallThreshold: number;
}

export const DEFAULT_AFTER_TURN_PREFERENCES: AfterTurnPreferences = {
  enabled: false,
  toolCallThreshold: 8,
};

export function cloneDefaultAfterTurnPreferences(): AfterTurnPreferences {
  return { ...DEFAULT_AFTER_TURN_PREFERENCES };
}

export const AfterTurnPreferencesPatchSchema = z.object({
  enabled: z.boolean().optional(),
  toolCallThreshold: z.number().int().min(1).max(100).optional(),
});
export type AfterTurnPreferencesPatch = z.infer<typeof AfterTurnPreferencesPatchSchema>;

export function normalizeAfterTurnPreferences(raw: unknown): AfterTurnPreferences {
  const d = cloneDefaultAfterTurnPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const threshold =
    typeof o.toolCallThreshold === "number" && Number.isFinite(o.toolCallThreshold)
      ? Math.min(100, Math.max(1, Math.round(o.toolCallThreshold)))
      : d.toolCallThreshold;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled,
    toolCallThreshold: threshold,
  };
}

export function mergeAfterTurnPreferences(
  base: AfterTurnPreferences,
  patch: AfterTurnPreferencesPatch
): AfterTurnPreferences {
  return normalizeAfterTurnPreferences({
    ...base,
    ...patch,
  });
}
