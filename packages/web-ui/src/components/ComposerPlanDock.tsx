import React, { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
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

function resolveHeadline(
  plan: ActiveChannelPlan,
  t: TFunction<"activity">
): {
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
      return { text: t("planDock.headline.allDoneClosing"), tone: "done" };
    }
    if (plan.failedStep) {
      return { text: t("planDock.headline.stepFailed", { title: plan.failedStep.title }), tone: "error" };
    }
    return { text: t("planDock.headline.inProgress"), tone: "running" };
  }

  if (plan.failedStep) {
    return { text: t("planDock.headline.stepFailed", { title: plan.failedStep.title }), tone: "error" };
  }
  if (plan.allCompleted) {
    return { text: t("planDock.headline.allDone"), tone: "done" };
  }
  if (isInterrupted) {
    const active = plan.inProgressStep ?? plan.pendingStep;
    return {
      text: active
        ? t("planDock.headline.interruptedWithTitle", { title: active.title })
        : t("planDock.headline.interrupted"),
      tone: "warn",
    };
  }
  const remaining = plan.inProgressStep ?? plan.pendingStep;
  return {
    text: remaining
      ? t("planDock.headline.turnEndedWithTitle", { title: remaining.title })
      : t("planDock.headline.default"),
    tone: "idle",
    hint: remaining ? t("planDock.unclosedHint") : undefined,
  };
}

export function resolveStepBadge(
  step: NormalizedPlanStep,
  isStreaming: boolean,
  isInterrupted: boolean
): { label: string; cls: string; title?: string } | null {
  if (step.status === "done") return null;
  if (step.status === "failed") return { label: i18n.t("activity:planDock.badges.failed"), cls: "is-error" };
  if (step.status === "skipped") return { label: i18n.t("activity:planDock.badges.skipped"), cls: "is-muted" };
  if (isInterrupted) return { label: i18n.t("activity:planDock.badges.interrupted"), cls: "is-warn" };
  if (step.status === "in_progress") {
    return isStreaming
      ? { label: i18n.t("activity:planDock.badges.inProgress"), cls: "is-running" }
      : {
          label: i18n.t("activity:planDock.badges.unfinished"),
          cls: "is-muted",
          title: i18n.t("activity:planDock.unclosedHint"),
        };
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
  const { t } = useTranslation("activity");
  const [expanded, setExpanded] = useState(false);
  const isStreaming = plan.messageStatus === "streaming";
  const isInterrupted = plan.messageStatus === "cancelled" || plan.messageStatus === "error";
  const { text, tone, hint } = resolveHeadline(plan, t);
  const completedTotal = plan.doneCount + plan.skippedCount;
  const pct = plan.totalCount > 0 ? Math.min(100, Math.round((completedTotal / plan.totalCount) * 100)) : 0;

  return (
    <div
      className={`composer-plan-dock tone-${tone}${expanded ? " is-expanded" : ""}`}
      role="region"
      aria-label={t("planDock.aria")}
    >
      <div className="composer-plan-head">
        <button
          type="button"
          className="composer-plan-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={
            expanded
              ? t("planDock.collapseTitle")
              : hint
                ? t("planDock.expandTitleWithHint", { hint })
                : t("planDock.expandTitle")
          }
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
            aria-label={t("planDock.dismiss")}
            title={t("planDock.dismiss")}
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
