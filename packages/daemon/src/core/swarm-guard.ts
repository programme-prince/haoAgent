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
      error: `Formation "${formation}" requires a reviewer on a different runtime or model family than the implementer`,
    };
  }
  return { ok: true, spec };
}

export interface FormationInstructionContext {
  locale?: "zh-CN" | "en-US";
  formationId?: string;
  memberNumber?: number;
  role?: "implementer" | "reviewer";
  step?: number;
  workspaceRoot?: string;
  worktreeBranch?: string;
  expectedWrite?: boolean;
  implementerSummaries?: Array<{ botId: string; branch?: string; workspaceRoot?: string; summary?: string }>;
}

export function buildFormationInstructions(formation: FormationTemplate, context?: FormationInstructionContext): string {
  const spec = FORMATION_TEMPLATES[formation];
  const en = context?.locale !== "zh-CN";
  if (!context || Object.values(context).every((v) => v === undefined)) {
    return [
      `[Formation: ${spec.id}] ${spec.description}`,
      ...(spec.usesMultipleWorktrees
        ? ["- Create isolated Git worktrees via `create_worktree` for parallel write tasks."]
        : []),
      ...(spec.requiresHeterogeneousReview
        ? ["- Assign final review to a Bot using a different runtime/model family than the implementer."]
        : []),
    ].join("\n");
  }

  const zhSummary: Record<FormationTemplate, string> = {
    relay: "串行接力：后一步基于前一步成果继续。",
    pincer: "钳形：并行分模块实现，最后统一异构审查。",
    race: "竞速：多个独立 Worktree 并行尝试同一目标，异构审查者择优。",
    cover: "掩护：按里程碑成对「实现→异构审查」锁步推进。",
  };
  const lines = [
    en
      ? `[Formation: ${spec.id}] ${spec.description}`
      : `[Formation: ${spec.id}] ${zhSummary[spec.id]}`,
    ...(spec.usesMultipleWorktrees
      ? [en
          ? "- Parallel write tasks run in isolated Git worktrees created via `create_worktree`."
          : "- 并行写入任务在通过 `create_worktree` 创建的独立 Git Worktree 中执行。"]
      : []),
    ...(spec.requiresHeterogeneousReview
      ? [en
          ? "- Review is assigned to a reviewer on a different runtime or model family than the implementer(s)."
          : "- 审查由与实现者引擎或模型族不同的审查者执行。"]
      : []),
  ];

  if (context.role) {
    const roleLabel = context.role === "implementer" ? (en ? "implementer" : "实现者") : (en ? "reviewer" : "审查者");
    const header = en
      ? `[Formation role] You are member #${context.memberNumber ?? 1} (${context.role}, step ${context.step ?? 1}) of formation ${context.formationId ?? "(new)"} (${roleLabel}).`
      : `[编队角色] 你是编队 ${context.formationId ?? "(待创建)"} 的成员 #${context.memberNumber ?? 1}（角色：${roleLabel}，步骤：${context.step ?? 1}）。`;
    lines.push(header);
    if (context.role === "implementer") {
      if (context.workspaceRoot) {
        lines.push(en
          ? `- Work only inside your assigned directory: ${context.workspaceRoot}${context.worktreeBranch ? ` (branch: ${context.worktreeBranch})` : ""}.`
          : `- 只在分配给你的工作目录内改动：${context.workspaceRoot}${context.worktreeBranch ? `（分支：${context.worktreeBranch}）` : ""}。`);
      }
      lines.push(en
        ? "- Do not merge to main or push to remote main branches; commit only to your own branch if required and report branch, changed files, and verification."
        : "- 不要合并到 main，也不要推送远端主分支；如需要只在本人分支提交，并在最终回复中说明分支、改动文件和验证结果。");
    } else {
      lines.push(en
        ? "- Perform a read-only review (expected_write=false): do not modify files or commit changes. Inspect each implementer's diff/branch."
        : "- 执行只读审查（expected_write=false）：不要修改文件或提交改动，逐一检查各实现者的 diff/分支。");
      if (context.implementerSummaries?.length) {
        lines.push(en ? "- Implementer deliverables to review:" : "- 待审查的实现者产出：");
        for (const item of context.implementerSummaries) {
          lines.push(`  - bot=${item.botId}${item.branch ? ` branch=${item.branch}` : ""}${item.workspaceRoot ? ` dir=${item.workspaceRoot}` : ""}${item.summary ? ` summary=${item.summary.slice(0, 300)}` : ""}`);
        }
      }
      lines.push(en
        ? '- In your final reply include a clear conclusion (`passed` or `needs_changes`, or for race `winner: <member_id>` plus rationale) and concrete findings.'
        : '- 请在最终回复开头明确给出审查结论（`passed` 或 `needs_changes`；race 模板给出 `winner: <成员ID>` 及理由）与具体问题清单。');
    }
    lines.push(en
      ? "- If blocked, call report_subsession_blocker (subsessions) or stop and report the blocker clearly."
      : "- 若遇到阻断，分会话调用 report_subsession_blocker，或直接停止并清晰报告阻断原因。");
  }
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

export function computeTodaySpendUsd(db: import("node:sqlite").DatabaseSync): number {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const iso = dayStart.toISOString();
  try {
    const row = db
      .prepare("SELECT COALESCE(SUM(reported_cost_usd), 0) AS total FROM token_usage WHERE at >= ?")
      .get(iso) as { total?: number } | undefined;
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? Math.round(total * 10000) / 10000 : 0;
  } catch {
    return 0;
  }
}
