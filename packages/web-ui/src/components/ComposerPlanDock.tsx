import React, { useState } from "react";
import {
  IconCheckCircle,
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconClose,
  IconListTree,
  IconMinus,
  IconXCircle,
} from "../icons.js";
import type { ActiveChannelPlan, NormalizedPlanStep } from "../plan-steps.js";

const UNCLOSED_STEP_HINT = "本轮已正常结束，Agent 未回写此步骤状态（不代表执行失败或需要你确认）";

function resolveHeadline(plan: ActiveChannelPlan): {
  text: string;
  tone: "running" | "done" | "warn" | "error" | "idle";
  hint?: string;
} {
  const isStreaming = plan.messageStatus === "streaming";
  const isInterrupted = plan.messageStatus === "cancelled" || plan.messageStatus === "error";

  if (isStreaming) {
    if (plan.inProgressStep) {
      return { text: plan.inProgressStep.title, tone: "running" };
    }
    if (plan.pendingStep) {
      return { text: plan.pendingStep.title, tone: "running" };
    }
    if (plan.allCompleted) {
      return { text: "全部步骤已完成，正在收尾…", tone: "done" };
    }
    if (plan.failedStep) {
      return { text: `步骤失败 · ${plan.failedStep.title}`, tone: "error" };
    }
    return { text: "执行计划进行中", tone: "running" };
  }

  if (plan.failedStep) {
    return { text: `步骤失败 · ${plan.failedStep.title}`, tone: "error" };
  }
  if (plan.allCompleted) {
    return { text: "已完成全部步骤", tone: "done" };
  }
  if (isInterrupted) {
    const active = plan.inProgressStep ?? plan.pendingStep;
    return { text: active ? `已中断 · ${active.title}` : "执行计划已中断", tone: "warn" };
  }
  const remaining = plan.inProgressStep ?? plan.pendingStep;
  return {
    text: remaining ? `回合已结束 · ${remaining.title}` : "执行计划",
    tone: "idle",
    hint: remaining ? UNCLOSED_STEP_HINT : undefined,
  };
}

export function resolveStepBadge(
  step: NormalizedPlanStep,
  isStreaming: boolean,
  isInterrupted: boolean
): { label: string; cls: string; title?: string } | null {
  if (step.status === "done") return null;
  if (step.status === "failed") return { label: "失败", cls: "is-error" };
  if (step.status === "skipped") return { label: "已跳过", cls: "is-muted" };
  if (isInterrupted) return { label: "已中断", cls: "is-warn" };
  if (step.status === "in_progress") {
    return isStreaming
      ? { label: "进行中", cls: "is-running" }
      : { label: "未收尾", cls: "is-muted", title: UNCLOSED_STEP_HINT };
  }
  return null;
}

export function ComposerPlanDock({
  plan,
  onDismiss,
}: {
  plan: ActiveChannelPlan;
  onDismiss?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const isStreaming = plan.messageStatus === "streaming";
  const isInterrupted = plan.messageStatus === "cancelled" || plan.messageStatus === "error";
  const { text, tone, hint } = resolveHeadline(plan);
  const completedTotal = plan.doneCount + plan.skippedCount;
  const pct = plan.totalCount > 0 ? Math.min(100, Math.round((completedTotal / plan.totalCount) * 100)) : 0;

  return (
    <div
      className={`composer-plan-dock tone-${tone}${expanded ? " is-expanded" : ""}`}
      role="region"
      aria-label="当前执行步骤"
    >
      <div className="composer-plan-head">
        <button
          type="button"
          className="composer-plan-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? "收起执行步骤" : hint ? `${hint}（点击展开）` : "展开查看全部步骤"}
        >
          <span className={`composer-plan-status-icon tone-${tone}`} aria-hidden="true">
            {tone === "running" ? (
              <span className="activity-spinner" />
            ) : tone === "done" ? (
              <IconCheckCircle size={13} />
            ) : tone === "error" ? (
              <IconXCircle size={13} />
            ) : tone === "warn" ? (
              <IconClock size={13} />
            ) : (
              <IconListTree size={13} />
            )}
          </span>
          <span className="composer-plan-count">
            {plan.doneCount}/{plan.totalCount}
          </span>
          <span className="composer-plan-title" title={hint ? `${text}\n${hint}` : text}>
            {text}
          </span>
          <span className="composer-plan-chevron" aria-hidden="true">
            {expanded ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
          </span>
        </button>
        {!isStreaming && onDismiss && (
          <button
            type="button"
            className="composer-plan-dismiss"
            aria-label="隐藏步骤栏"
            title="隐藏步骤栏"
            onClick={onDismiss}
          >
            <IconClose size={12} />
          </button>
        )}
      </div>

      <div className="composer-plan-progress" aria-hidden="true">
        <div
          className={`composer-plan-progress-fill tone-${tone}`}
          style={{ width: `${pct}%` }}
        />
      </div>

      {expanded && (
        <ol className="composer-plan-list">
          {plan.steps.map((step, idx) => {
            const effectiveInterrupted =
              isInterrupted && step.status !== "done" && step.status !== "skipped" && step.status !== "failed";
            const badge = resolveStepBadge(step, isStreaming, effectiveInterrupted);
            const itemState =
              step.status === "in_progress" && !isStreaming
                ? effectiveInterrupted
                  ? "interrupted"
                  : "unfinished"
                : effectiveInterrupted
                  ? "interrupted"
                  : step.status;

            return (
              <li key={`${idx}-${step.title}`} className={`composer-plan-step is-${itemState}`}>
                <span className="composer-plan-step-icon" aria-hidden="true">
                  {step.status === "done" ? (
                    <IconCheckCircle size={13} />
                  ) : step.status === "failed" ? (
                    <IconXCircle size={13} />
                  ) : step.status === "skipped" ? (
                    <IconMinus size={12} />
                  ) : step.status === "in_progress" && isStreaming ? (
                    <span className="activity-spinner" />
                  ) : step.status === "in_progress" || effectiveInterrupted ? (
                    <IconClock size={12} />
                  ) : (
                    <span className="composer-plan-step-dot" />
                  )}
                </span>
                <span className="composer-plan-step-text">{step.title}</span>
                {badge && (
                  <span
                    className={`composer-plan-step-badge ${badge.cls}`}
                    title={badge.title}
                  >
                    {badge.label}
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
