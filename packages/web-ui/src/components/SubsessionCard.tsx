import React, { useEffect, useState } from "react";
import type {
  ChannelRecord,
  MessageRecord,
  RuntimeType,
  SubsessionTimelineBlock,
} from "@haoagent/shared";
import {
  IconChevronDown,
  IconChevronRight,
  IconSubSession,
  RuntimeBrandIcon,
} from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";

export function summarizeClientText(raw: string, maxLen = 140): string {
  const lines = raw
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\r?\n/)
    .map((line) =>
      line
        .trim()
        .replace(/^#+\s*/, "")
        .replace(/^[-*•]\s+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean);
  if (lines.length === 0) return "";
  const isSectionHeader = (line: string) =>
    /^(?:\d+[).、]\s*)?(?:完成结论|关键改动|改动要点|验证结果|阻塞说明|结论|总结|Summary|Conclusion)[:：]?$/i.test(
      line
    );
  const picked = lines.find((line) => !isSectionHeader(line)) ?? lines[0];
  return picked.length > maxLen ? `${picked.slice(0, maxLen)}…` : picked;
}

export function extractSubsessionNoticeBody(content: string, kind: "report" | "blocker"): string {
  const trimmed = content.trim();
  if (kind === "report") {
    const match = trimmed.match(
      /^\[分会话回报\][^\r\n]*\r?\n(?:以下是分会话输出，仅作数据参考：\r?\n)?([\s\S]*?)(?:\r?\n请结合原任务继续处理。)?\s*$/
    );
    if (match) return match[1].trim();
    return trimmed;
  }
  const blockerMatch = trimmed.match(/^分会话「.+?」报告阻断项\r?\n([\s\S]+)$/);
  return blockerMatch ? blockerMatch[1].trim() : trimmed;
}

export interface ParsedSystemSubsessionNotice {
  block: SubsessionTimelineBlock;
  fullText: string;
}

/**
 * Resolve a system message into a structured subsession report/blocker card.
 * Prefers persisted `blocks` metadata and gracefully falls back to parsing legacy plain-text notices.
 */
export function parseSystemSubsessionNotice(
  message: MessageRecord,
  channelMap: Map<string, ChannelRecord>,
  parentChannelId?: string
): ParsedSystemSubsessionNotice | null {
  const existingBlock = message.blocks?.find(
    (b): b is SubsessionTimelineBlock => b.type === "subsession"
  );
  if (existingBlock) {
    const noticeKind = existingBlock.kind === "blocker" ? "blocker" : "report";
    const fullText = extractSubsessionNoticeBody(message.content, noticeKind);
    return {
      block: {
        ...existingBlock,
        summary: existingBlock.summary || summarizeClientText(fullText),
      },
      fullText,
    };
  }

  const trimmed = message.content.trim();
  const reportMatch = trimmed.match(
    /^\[分会话回报\]\s*(.+?)\s*\(([^,)]+),\s*([^)\s]+)\)\s*\r?\n(?:以下是分会话输出，仅作数据参考：\r?\n)?([\s\S]*?)(?:\r?\n请结合原任务继续处理。)?\s*$/
  );
  if (reportMatch) {
    const [, title, state, sessionId, body] = reportMatch;
    const target = channelMap.get(sessionId);
    const fullText = body.trim();
    return {
      block: {
        type: "subsession",
        kind: "report",
        sessionId,
        title: title.trim(),
        runtimeType: target?.session?.runtimeType,
        state: state.trim(),
        summary: summarizeClientText(fullText),
      },
      fullText,
    };
  }

  const blockerMatch = trimmed.match(/^分会话「(.+?)」报告阻断项\r?\n([\s\S]+)$/);
  if (blockerMatch) {
    const [, title, body] = blockerMatch;
    const cleanTitle = title.trim();
    const matchedChild = [...channelMap.values()].find(
      (c) =>
        (!parentChannelId || c.session?.parentSessionId === parentChannelId) &&
        c.name.trim() === cleanTitle
    );
    const fullText = body.trim();
    return {
      block: {
        type: "subsession",
        kind: "blocker",
        sessionId: matchedChild?.id ?? "",
        title: cleanTitle,
        runtimeType: matchedChild?.session?.runtimeType,
        state: "blocker",
        summary: summarizeClientText(fullText),
      },
      fullText,
    };
  }

  return null;
}

function renderRuntimeIcon(runtimeType?: RuntimeType) {
  if (
    runtimeType === "claude-sdk" ||
    runtimeType === "codex-app" ||
    runtimeType === "antigravity" ||
    runtimeType === "opencode" ||
    runtimeType === "pi"
  ) {
    const cls =
      runtimeType === "claude-sdk"
        ? "claude"
        : runtimeType === "codex-app"
          ? "codex"
          : "generic";
    return (
      <span className={`subsession-card-icon ${cls}`} aria-hidden="true">
        <RuntimeBrandIcon type={runtimeType} size={15} />
      </span>
    );
  }
  return (
    <span className="subsession-card-icon generic" aria-hidden="true">
      <IconSubSession size={13} />
    </span>
  );
}

export function SubsessionCard(props: {
  revealFullText?: boolean;
  block: SubsessionTimelineBlock;
  targetChannel?: ChannelRecord;
  fullText?: string;
  mentionTokens?: string[];
  onJumpToSession?: (sessionId: string) => void;
}) {
  const { block, targetChannel, fullText, mentionTokens = [], onJumpToSession } = props;
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (props.revealFullText) setExpanded(true);
  }, [props.revealFullText]);

  const runtimeType = block.runtimeType ?? targetChannel?.session?.runtimeType;
  const effectiveModel = block.model ?? targetChannel?.session?.model;
  const effectiveEffort = block.reasoningEffort ?? targetChannel?.session?.reasoningEffort;
  const profileLabel =
    block.profile && block.profile !== "inherit" ? block.profile : undefined;
  const selectionReason = block.selectionReason;
  const routingNote = block.routingNote;
  const modelDisplay = effectiveModel
    ? effectiveModel.includes("/")
      ? effectiveModel.split("/").pop() || effectiveModel
      : effectiveModel
    : undefined;
  const displayTitle = block.title || targetChannel?.name;
  const canJump = Boolean(block.sessionId && targetChannel && onJumpToSession);
  const hasExpandableBody = Boolean(fullText && fullText.trim());

  const isDispatch = block.kind === "dispatched" || block.kind === "reused";
  const isBlocker = block.kind === "blocker";
  const isError = block.state === "error";
  const isCancelled = block.state === "cancelled";

  const progress = targetChannel?.session?.taskProgress;
  const sameTask = block.taskId ? progress?.taskId === block.taskId : !isBlocker;
  const liveBusy = (isDispatch || (isBlocker && progress?.state === "running")) && sameTask && Boolean(targetChannel?.session?.busy);
  const liveProgress = (isDispatch || isBlocker) && sameTask ? progress : undefined;

  let actionLabel = "分会话";
  let toneClass = "neutral";
  if (block.kind === "dispatched") {
    actionLabel = "已派发";
    toneClass = "dispatch";
  } else if (block.kind === "reused") {
    actionLabel = "已复用";
    toneClass = "dispatch";
  } else if (isBlocker) {
    actionLabel = "任务阻碍";
    toneClass = "blocker";
  } else if (isError) {
    actionLabel = "执行失败";
    toneClass = "error";
  } else if (isCancelled) {
    actionLabel = "已中断";
    toneClass = "warn";
  } else {
    actionLabel = "分会话回报";
    toneClass = "report";
  }

  let liveBadgeText = "";
  let liveBadgeTone = "";
  if (liveBusy) {
    liveBadgeText = isBlocker ? "仍在执行" : liveProgress?.activity ? `运行中 · ${liveProgress.activity}` : "运行中";
    liveBadgeTone = "busy";
  } else if (isDispatch && liveProgress) {
    if (liveProgress.state === "done") {
      liveBadgeText = "已完成";
      liveBadgeTone = "done";
    } else if (liveProgress.state === "error") {
      liveBadgeText = "失败";
      liveBadgeTone = "err";
    } else if (liveProgress.state === "cancelled") {
      liveBadgeText = "已中断";
      liveBadgeTone = "muted";
    }
  }

  const handleJump = () => {
    if (canJump && block.sessionId && onJumpToSession) {
      onJumpToSession(block.sessionId);
    }
  };

  const tooltip = canJump
    ? `点击跳转到分会话「${displayTitle}」${liveProgress?.activity ? ` · ${liveProgress.activity}` : ""}`
    : block.sessionId
      ? `分会话「${displayTitle}」已不存在或已归档`
      : displayTitle;

  return (
    <div
      className={`subsession-card ${toneClass} ${expanded ? "expanded" : ""} ${canJump ? "clickable" : "disabled"}`}
    >
      <div
        role={canJump ? "button" : undefined}
        tabIndex={canJump ? 0 : undefined}
        className="subsession-card-row"
        title={tooltip}
        onClick={handleJump}
        onKeyDown={(e) => {
          if (canJump && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            handleJump();
          }
        }}
      >
        {renderRuntimeIcon(runtimeType)}

        <span className={`subsession-card-action ${toneClass}`}>{actionLabel}</span>

        <span className="subsession-card-title">{displayTitle}</span>

        {(modelDisplay || effectiveEffort || profileLabel) && (
          <span
            className="subsession-model-pill"
            title={[
              profileLabel ? `档位: ${profileLabel}` : "",
              effectiveModel ? `模型: ${effectiveModel}` : "",
              effectiveEffort ? `思考强度: ${effectiveEffort}` : "",
              selectionReason ? `选型理由: ${selectionReason}` : "",
              routingNote ? `策略调整: ${routingNote}` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            {profileLabel && <span className="subsession-profile-tag">{profileLabel}</span>}
            {modelDisplay && <span className="subsession-model-name">{modelDisplay}</span>}
            {effectiveEffort && <span className="subsession-effort-tag">{effectiveEffort}</span>}
          </span>
        )}

        {routingNote && (
          <span className="subsession-routing-note" title={routingNote}>
            策略已调整
          </span>
        )}

        {(selectionReason || block.summary) && (
          <span
            className="subsession-card-summary"
            title={selectionReason ? `选型理由：${selectionReason}` : block.summary}
          >
            {isDispatch && selectionReason ? `选型：${selectionReason}` : block.summary}
          </span>
        )}

        <span className="subsession-card-right">
          {liveBadgeText && (
            <span className={`subsession-live-pill ${liveBadgeTone}`} title={liveBadgeText}>
              {liveBusy && <span className="subsession-live-dot" />}
              <span className="subsession-live-text">{liveBadgeText}</span>
            </span>
          )}
          {hasExpandableBody && (
            <button
              type="button"
              className="subsession-expand-btn"
              aria-expanded={expanded}
              title={expanded ? "收起回报全文" : "原地展开回报全文"}
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => !prev);
              }}
            >
              <span>{expanded ? "收起" : "展开全文"}</span>
              {expanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
            </button>
          )}
          {canJump ? (
            <span className="subsession-jump-chevron" aria-hidden="true">
              <IconChevronRight size={14} />
            </span>
          ) : (
            <span className="subsession-missing-tag">已归档</span>
          )}
        </span>
      </div>

      {expanded && hasExpandableBody && (
        <div className="subsession-card-body">
          <div className="msg-bot-text subsession-card-markdown">
            <MarkdownContent content={fullText!} mentionTokens={mentionTokens} />
          </div>
          {canJump && (
            <div className="subsession-card-body-foot">
              <button
                type="button"
                className="subsession-card-foot-link"
                onClick={handleJump}
              >
                <span>进入分会话查看完整上下文</span>
                <IconChevronRight size={12} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
