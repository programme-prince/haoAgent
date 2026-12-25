import type { FormationSpec, FormationTemplate } from "@haoagent/shared";

export type { FormationTemplate, FormationSpec };

export const FORMATION_TEMPLATES: Record<FormationTemplate, FormationSpec> = {
  relay: {
    id: "relay",
    description: "Sequential handoff chain where each Bot builds on the prior step.",
    requiresHeterogeneousReview: false,
    usesMultipleWorktrees: false,
  },
  pincer: {
    id: "pincer",
    description: "Parallel module implementation followed by a unified review pass.",
    requiresHeterogeneousReview: true,
    usesMultipleWorktrees: true,
  },
  race: {
    id: "race",
    description: "Parallel isolated worktrees attempting the same goal; reviewer picks the winner.",
    requiresHeterogeneousReview: true,
    usesMultipleWorktrees: true,
  },
  cover: {
    id: "cover",
    description: "Tight implement-and-review lockstep pairs per milestone.",
    requiresHeterogeneousReview: true,
    usesMultipleWorktrees: false,
  },
};

export function validateFormationChoice(
  formation: string,
  options: { hasHeterogeneousReviewer: boolean }
): { ok: true; spec: FormationSpec } | { ok: false; error: string } {
  if (!Object.hasOwn(FORMATION_TEMPLATES, formation)) {
    return { ok: false, error: `Unknown formation template: ${formation}` };
  }
  const spec = FORMATION_TEMPLATES[formation as FormationTemplate];
  if (spec.requiresHeterogeneousReview && !options.hasHeterogeneousReviewer) {
    return {
      ok: false,
      error: `Formation "${formation}" requires a reviewer on a different runtime than the implementer`,
    };
  }
  return { ok: true, spec };
}

export function buildFormationInstructions(formation: FormationTemplate): string {
  const spec = FORMATION_TEMPLATES[formation];
  const lines = [
    `[Formation: ${spec.id}] ${spec.description}`,
    ...(spec.usesMultipleWorktrees
      ? ["- Create isolated Git worktrees via `create_worktree` for parallel write tasks."]
      : []),
    ...(spec.requiresHeterogeneousReview
      ? ["- Assign final review to a Bot using a different runtime/model family than the implementer."]
      : []),
  ];
  return lines.join("\n");
}

export interface StallSentinelOptions {
  stallThresholdMs?: number;
  cooldownMs?: number;
  maxWakes?: number;
}

interface ChannelStallState {
  idleSinceMs: number | null;
  lastWakeMs: number;
  wakeCount: number;
}

/**
 * Multi-Bot stall sentinel & budget circuit breaker.
 *
 * Stall sentinel wakes the coordinator when all members stay idle with zero
 * pending deliveries for the configured threshold (default 3 min, 10 min cooldown, max 3 wakes).
 */
export class SwarmStallSentinel {
  private readonly states = new Map<string, ChannelStallState>();
  private stallThresholdMs: number;
  private cooldownMs: number;
  private maxWakes: number;

  constructor(options: StallSentinelOptions = {}) {
    this.stallThresholdMs = options.stallThresholdMs ?? 3 * 60 * 1000;
    this.cooldownMs = options.cooldownMs ?? 10 * 60 * 1000;
    this.maxWakes = options.maxWakes ?? 3;
  }

  setOptions(options: StallSentinelOptions): void {
    if (options.stallThresholdMs !== undefined && Number.isFinite(options.stallThresholdMs) && options.stallThresholdMs >= 0) {
      this.stallThresholdMs = options.stallThresholdMs;
    }
    if (options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0) {
      this.cooldownMs = options.cooldownMs;
    }
    if (options.maxWakes !== undefined && Number.isFinite(options.maxWakes) && options.maxWakes >= 0) {
      this.maxWakes = Math.floor(options.maxWakes);
    }
  }

  evaluate(
    channelId: string,
    status: { anyBusy: boolean; pendingDeliveries: number; hasOpenWork: boolean },
    nowMs = Date.now()
  ): { shouldWake: boolean; wakeCount: number } {
    let state = this.states.get(channelId);
    if (!state) {
      state = { idleSinceMs: null, lastWakeMs: 0, wakeCount: 0 };
      this.states.set(channelId, state);
    }

    if (status.anyBusy || status.pendingDeliveries > 0 || !status.hasOpenWork) {
      state.idleSinceMs = null;
      return { shouldWake: false, wakeCount: state.wakeCount };
    }

    if (state.idleSinceMs === null) {
      state.idleSinceMs = nowMs;
      return { shouldWake: false, wakeCount: state.wakeCount };
    }

    if (state.wakeCount >= this.maxWakes) {
      return { shouldWake: false, wakeCount: state.wakeCount };
    }

    if (nowMs - state.idleSinceMs < this.stallThresholdMs) {
      return { shouldWake: false, wakeCount: state.wakeCount };
    }

    if (state.lastWakeMs > 0 && nowMs - state.lastWakeMs < this.cooldownMs) {
      return { shouldWake: false, wakeCount: state.wakeCount };
    }

    state.lastWakeMs = nowMs;
    state.wakeCount += 1;
    state.idleSinceMs = null;
    return { shouldWake: true, wakeCount: state.wakeCount };
  }

  reset(channelId: string): void {
    this.states.delete(channelId);
  }
}

export function evaluateBudgetBreaker(spentUsd: number, limitUsd?: number): {
  tripped: boolean;
  ratio: number;
} {
  if (!limitUsd || limitUsd <= 0) return { tripped: false, ratio: 0 };
  const ratio = spentUsd / limitUsd;
  return { tripped: spentUsd >= limitUsd, ratio };
}
