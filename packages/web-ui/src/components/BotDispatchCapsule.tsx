import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ApprovalRecord,
  BotConfig,
  BotDispatchStatus,
  BotDispatchTimelineBlock,
  ChannelRecord,
} from "@haoagent/shared";
import { IconChevronDown, IconChevronRight } from "../icons.js";
import { BotAvatar } from "./BotAvatar.js";
import { MarkdownContent } from "./MarkdownContent.js";

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return "";
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function resolveStatusMeta(
  status: BotDispatchStatus | undefined,
  needsHumanInput: boolean | undefined,
  t: (key: string) => string
): {
  label: string;
  tone: "running" | "waiting" | "ok" | "err" | "muted";
} {
  switch (status) {
    case "running":
      return { label: t("dispatch.status.running"), tone: "running" };
    case "waiting_approval":
      return {
        label: needsHumanInput ? t("dispatch.status.waitingInput") : t("dispatch.status.waitingApproval"),
        tone: "waiting",
      };
    case "completed":
      return { label: t("dispatch.status.completed"), tone: "ok" };
    case "error":
      return { label: t("dispatch.status.error"), tone: "err" };
    case "timeout":
      return { label: t("dispatch.status.timeout"), tone: "err" };
    case "cancelled":
      return { label: t("dispatch.status.cancelled"), tone: "muted" };
    default:
      return { label: t("dispatch.status.dispatched"), tone: "muted" };
  }
}

export interface BotDispatchCapsuleProps {
  block: BotDispatchTimelineBlock;
  targetBot?: BotConfig;
  targetChannel?: ChannelRecord;
  liveProgress?: {
    status: BotDispatchStatus;
    activity?: string;
    pendingApprovals?: number;
    needsHumanInput?: boolean;
  };
  pendingApprovals?: ApprovalRecord[];
  mentionTokens?: string[];
  defaultExpanded?: boolean;
  onJumpToSession?: (channelId: string, messageId?: string) => void;
  onCancelDispatch?: (dispatchId: string) => void | Promise<void>;
  onDecideApproval?: (
    approvalId: string,
    decision: "allow" | "deny",
    note?: string
  ) => void | Promise<void>;
  onRework?: (block: BotDispatchTimelineBlock) => void;
}

export function BotDispatchCapsule(props: BotDispatchCapsuleProps) {
  const { t } = useTranslation("activity");
  const { block, targetBot, targetChannel, liveProgress } = props;
  const effectivePending = props.pendingApprovals ?? [];
  const hasPending = effectivePending.length > 0;
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded || hasPending));
  const [cancelling, setCancelling] = useState(false);

  const rawStatus: BotDispatchStatus =
    block.status === "completed" ||
    block.status === "error" ||
    block.status === "timeout" ||
    block.status === "cancelled"
      ? block.status
      : hasPending
        ? "waiting_approval"
        : liveProgress?.status ?? block.status ?? "dispatched";

  const needsHumanInput =
    liveProgress?.needsHumanInput ??
    block.needsHumanInput ??
    effectivePending.some(
      (a) => a.actionType === "human_input" || a.detail?.toolName === "AskUserQuestion"
    );

  const meta = resolveStatusMeta(rawStatus, needsHumanInput, (key) => t(key as never));
  const title = block.title || block.targetChannelName || targetChannel?.name || block.summary || t("dispatch.defaultTitle");
  const isReused = block.sessionMode === "reused_project_session";
  const isProjectMode = block.sessionMode !== "inline" && Boolean(block.targetChannelId);
  const activityText =
    rawStatus === "running" || rawStatus === "waiting_approval"
      ? liveProgress?.activity || block.activity || ""
      : "";
  const isRunning = rawStatus === "running" || rawStatus === "waiting_approval" || rawStatus === "dispatched";
  const durationLabel = formatDuration(block.durationMs);
  const promptText = block.promptPreview || block.summary || "";
  const resultText = block.resultSummary || "";
  const approvalBadgeCount = effectivePending.length || liveProgress?.pendingApprovals || block.pendingApprovals || 0;

  return (
    <div className={`dispatch-capsule tone-${meta.tone} ${expanded ? "is-expanded" : ""}`}>
      <div className="dispatch-capsule-row">
        <button
          type="button"
          className="dispatch-capsule-main"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="dispatch-capsule-avatar">
            <BotAvatar value={targetBot?.avatar} size="xs" />
          </span>
          <span className="dispatch-capsule-title" title={title}>
            {title}
          </span>
          {isReused && <span className="dispatch-capsule-tag">{t("dispatch.reusedSession")}</span>}
          {block.worktreeBranch && (
            <span className="dispatch-capsule-tag mono" title={block.workspaceRoot}>
              {block.worktreeBranch}
            </span>
          )}
          <span className={`dispatch-capsule-status tone-${meta.tone}`}>
            {meta.tone === "running" && <span className="activity-spinner" aria-hidden="true" />}
            <span>
              {meta.tone === "waiting" && approvalBadgeCount > 0 && !needsHumanInput
                ? `${meta.label} (${approvalBadgeCount})`
                : meta.label}
            </span>
          </span>
          {activityText && (
            <span className="dispatch-capsule-activity" title={activityText}>
              {activityText}
            </span>
          )}
          {rawStatus === "completed" && durationLabel && (
            <span className="dispatch-capsule-meta mono">{durationLabel}</span>
          )}
          {block.gitSummary && block.gitSummary.filesChanged > 0 && (
            <span
              className="dispatch-capsule-git mono"
              title={t("dispatch.gitFilesChanged", { count: block.gitSummary.filesChanged })}
            >
              <span className="add">+{block.gitSummary.additions}</span>{" "}
              <span className="del">-{block.gitSummary.deletions}</span>
            </span>
          )}
        </button>

        <div className="dispatch-capsule-actions">
          <button
            type="button"
            className="dispatch-capsule-btn"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span>{expanded ? t("dispatch.collapse") : t("dispatch.expand")}</span>
          </button>
          {isProjectMode && props.onJumpToSession && block.targetChannelId && (
            <button
              type="button"
              className="dispatch-capsule-btn primary"
              onClick={() => props.onJumpToSession?.(block.targetChannelId!, block.targetMessageId)}
            >
              <span>{t("dispatch.enterMainSession")}</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="dispatch-capsule-body">
          {promptText && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">{t("dispatch.promptLabel")}</div>
              <div className="dispatch-capsule-prompt">
                <MarkdownContent content={promptText} mentionTokens={props.mentionTokens} />
              </div>
            </div>
          )}

          {hasPending && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label warning">
                {t("dispatch.pendingApprovalsLabel", { count: effectivePending.length })}
              </div>
              <div className="dispatch-capsule-approvals">
                {effectivePending.map((apr) => (
                  <div key={apr.id} className="dispatch-approval-item">
                    <div className="dispatch-approval-summary">{apr.summary}</div>
                    {props.onDecideApproval && (
                      <div className="dispatch-approval-actions">
                        <button
                          type="button"
                          className="btn xs primary"
                          onClick={() => void props.onDecideApproval?.(apr.id, "allow")}
                        >
                          {t("dispatch.allow")}
                        </button>
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => void props.onDecideApproval?.(apr.id, "deny")}
                        >
                          {t("dispatch.deny")}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {resultText && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">{t("dispatch.resultLabel")}</div>
              <div className="dispatch-capsule-result">
                <MarkdownContent content={resultText} mentionTokens={props.mentionTokens} />
              </div>
            </div>
          )}

          {block.error && rawStatus !== "completed" && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label err">{t("dispatch.errorLabel")}</div>
              <div className="dispatch-capsule-error">{block.error}</div>
            </div>
          )}

          <div className="dispatch-capsule-foot">
            {isProjectMode && props.onJumpToSession && block.targetChannelId && (
              <button
                type="button"
                className="btn xs"
                onClick={() => props.onJumpToSession?.(block.targetChannelId!, block.targetMessageId)}
              >
                {t("dispatch.openFullMainSession")}
              </button>
            )}
            {isProjectMode && !isRunning && props.onRework && (
              <button
                type="button"
                className="btn xs"
                onClick={() => props.onRework?.(block)}
              >
                {t("dispatch.rework")}
              </button>
            )}
            {isRunning && props.onCancelDispatch && (
              <button
                type="button"
                className="btn xs"
                disabled={cancelling}
                onClick={async () => {
                  setCancelling(true);
                  try {
                    await props.onCancelDispatch?.(block.dispatchId);
                  } finally {
                    setCancelling(false);
                  }
                }}
              >
                {cancelling ? t("dispatch.cancelling") : t("dispatch.cancel")}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
