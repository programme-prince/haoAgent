import type { MessageRecord, MessageStatus, ToolCallSnapshot } from "@haoagent/shared";

export type NormalizedPlanStepStatus = "done" | "in_progress" | "pending" | "skipped" | "failed";

export interface RawPlanStep {
  title: string;
  status: string;
}

export interface NormalizedPlanStep {
  title: string;
  status: NormalizedPlanStepStatus;
  rawStatus: string;
}

export interface ActiveChannelPlan {
  messageId: string;
  messageStatus: MessageStatus;
  steps: NormalizedPlanStep[];
  totalCount: number;
  doneCount: number;
  skippedCount: number;
  failedCount: number;
  inProgressStep: NormalizedPlanStep | null;
  pendingStep: NormalizedPlanStep | null;
  failedStep: NormalizedPlanStep | null;
  allCompleted: boolean;
}

export const PLAN_TOOL_NAME_RE = /^(todowrite|todo_write|update_plan|write_todos|update_steps)$/i;
export const FOCUS_TOOL_NAME_RE = /^update_focus$/i;

export function normalizePlanStepStatus(raw: string): NormalizedPlanStepStatus {
  const s = String(raw || "").trim().toLowerCase().replaceAll("_", "").replaceAll("-", "").replaceAll(" ", "");
  if (s === "done" || s === "completed" || s === "complete" || s === "finished" || s === "success") {
    return "done";
  }
  if (s === "inprogress" || s === "running" || s === "active" || s === "working") {
    return "in_progress";
  }
  if (s === "failed" || s === "error" || s === "errored" || s === "blocked") {
    return "failed";
  }
  if (s === "skipped" || s === "cancelled" || s === "canceled") {
    return "skipped";
  }
  return "pending";
}

export function extractPlanStepsFromArgs(args: Record<string, unknown> | undefined): RawPlanStep[] | undefined {
  if (!args) return undefined;
  const raw = Array.isArray(args.steps)
    ? args.steps
    : Array.isArray(args.todos)
      ? args.todos
      : Array.isArray(args.plan)
        ? args.plan
        : null;
  if (!raw) return undefined;
  if (raw.length === 0) return [];
  const steps: RawPlanStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = String(obj.title || obj.content || obj.step || obj.subject || "").trim();
    if (!title) continue;
    steps.push({ title, status: String(obj.status ?? "pending") });
  }
  return steps.length > 0 ? steps : undefined;
}

export function extractPlanStepsFromToolCalls(calls: ToolCallSnapshot[] | undefined): RawPlanStep[] {
  if (!calls || calls.length === 0) return [];
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i];
    if (call.status === "error") continue;
    const shortName = (call.toolName || "").trim().replace(/^mcp__[^_]+__/, "").replace(/^mcp__.*__/, "");
    if (!PLAN_TOOL_NAME_RE.test(shortName)) continue;
    const extracted = extractPlanStepsFromArgs(call.args);
    if (extracted) return extracted;
  }
  return [];
}

export function extractMessagePlanSteps(
  msg: Pick<MessageRecord, "blocks" | "toolCalls">
): RawPlanStep[] {
  const planBlock = msg.blocks?.find((block) => block.type === "plan");
  if (planBlock && planBlock.type === "plan") {
    return planBlock.steps;
  }
  return extractPlanStepsFromToolCalls(msg.toolCalls);
}

function buildActivePlan(msg: MessageRecord, rawSteps: RawPlanStep[]): ActiveChannelPlan {
  const steps: NormalizedPlanStep[] = rawSteps.map((step) => ({
    title: step.title,
    status: normalizePlanStepStatus(step.status),
    rawStatus: step.status,
  }));
  let doneCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let inProgressStep: NormalizedPlanStep | null = null;
  let pendingStep: NormalizedPlanStep | null = null;
  let failedStep: NormalizedPlanStep | null = null;
  for (const step of steps) {
    if (step.status === "done") doneCount++;
    else if (step.status === "skipped") skippedCount++;
    else if (step.status === "failed") {
      failedCount++;
      if (!failedStep) failedStep = step;
    } else if (step.status === "in_progress") {
      if (!inProgressStep) inProgressStep = step;
    } else if (!pendingStep) {
      pendingStep = step;
    }
  }
  const totalCount = steps.length;
  const allCompleted =
    totalCount > 0 && doneCount + skippedCount === totalCount && failedCount === 0;
  return {
    messageId: msg.id,
    messageStatus: msg.status,
    steps,
    totalCount,
    doneCount,
    skippedCount,
    failedCount,
    inProgressStep,
    pendingStep,
    failedStep,
    allCompleted,
  };
}

/**
 * Resolves the latest relevant execution plan for the current channel:
 * - While a bot turn with a plan is streaming, always surface that live plan.
 * - Otherwise, if the most recent non-system message is a bot message with a plan,
 *   keep it visible until dismissed or until the user starts the next turn.
 */
export function resolveActiveChannelPlan(messages: MessageRecord[]): ActiveChannelPlan | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.senderType === "bot" && msg.status === "streaming") {
      const steps = extractMessagePlanSteps(msg);
      if (steps.length > 0) return buildActivePlan(msg, steps);
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.senderType === "system") continue;
    if (msg.senderType !== "bot") return null;
    const steps = extractMessagePlanSteps(msg);
    return steps.length > 0 ? buildActivePlan(msg, steps) : null;
  }
  return null;
}
