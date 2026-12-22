import React, { useState } from "react";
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

function resolveStatusMeta(status: BotDispatchStatus | undefined, needsHumanInput?: boolean): {
  label: string;
  tone: "running" | "waiting" | "ok" | "err" | "muted";
} {
  switch (status) {
    case "running":
      return { label: "执行中", tone: "running" };
    case "waiting_approval":
      return { label: needsHumanInput ? "等待回答" : "等待审批", tone: "waiting" };
    case "completed":
      return { label: "已完成", tone: "ok" };
    case "error":
      return { label: "失败", tone: "err" };
    case "timeout":
      return { label: "超时", tone: "err" };
    case "cancelled":
      return { label: "已取消", tone: "muted" };
    default:
      return { label: "已派发", tone: "muted" };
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

  const meta = resolveStatusMeta(rawStatus, needsHumanInput);
  const title = block.title || block.targetChannelName || targetChannel?.name || block.summary || "协作任务";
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
          {isReused && <span className="dispatch-capsule-tag">复用会话</span>}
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
              title={`${block.gitSummary.filesChanged} 个文件变更`}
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
            <span>{expanded ? "收起" : "展开"}</span>
          </button>
          {isProjectMode && props.onJumpToSession && block.targetChannelId && (
            <button
              type="button"
              className="dispatch-capsule-btn primary"
              onClick={() => props.onJumpToSession?.(block.targetChannelId!, block.targetMessageId)}
            >
              <span>进入主会话 ↗</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="dispatch-capsule-body">
          {promptText && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">主 Bot 派发指令</div>
              <div className="dispatch-capsule-prompt">
                <MarkdownContent content={promptText} mentionTokens={props.mentionTokens} />
              </div>
            </div>
          )}

          {hasPending && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label warning">
                待处理审批 / 提问（{effectivePending.length}）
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
                          允许
                        </button>
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => void props.onDecideApproval?.(apr.id, "deny")}
                        >
                          拒绝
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
              <div className="dispatch-capsule-section-label">交付摘要</div>
              <div className="dispatch-capsule-result">
                <MarkdownContent content={resultText} mentionTokens={props.mentionTokens} />
              </div>
            </div>
          )}

          {block.error && rawStatus !== "completed" && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label err">错误信息</div>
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
                打开项目主会话查看完整执行过程 ↗
              </button>
            )}
            {isProjectMode && !isRunning && props.onRework && (
              <button
                type="button"
                className="btn xs"
                onClick={() => props.onRework?.(block)}
              >
                打回返工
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
                {cancelling ? "中止中…" : "中止运行"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
