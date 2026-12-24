import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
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
    runtimeType === "pi" ||
    runtimeType === "dsh"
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
  const { t } = useTranslation("activity");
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

  let actionLabel = t("subsession.action.default");
  let toneClass = "neutral";
  if (block.kind === "dispatched") {
    actionLabel = t("subsession.action.dispatched");
    toneClass = "dispatch";
  } else if (block.kind === "reused") {
    actionLabel = t("subsession.action.reused");
    toneClass = "dispatch";
  } else if (isBlocker) {
    actionLabel = t("subsession.action.blocker");
    toneClass = "blocker";
  } else if (isError) {
    actionLabel = t("subsession.action.error");
    toneClass = "error";
  } else if (isCancelled) {
    actionLabel = t("subsession.action.cancelled");
    toneClass = "warn";
  } else {
    actionLabel = t("subsession.action.report");
    toneClass = "report";
  }

  let liveBadgeText = "";
  let liveBadgeTone = "";
  if (liveBusy) {
    liveBadgeText = isBlocker
      ? t("subsession.live.stillRunning")
      : liveProgress?.activity
        ? t("subsession.live.runningWithActivity", { activity: liveProgress.activity })
        : t("subsession.live.running");
    liveBadgeTone = "busy";
  } else if (isDispatch && liveProgress) {
    if (liveProgress.state === "done") {
      liveBadgeText = t("subsession.live.done");
      liveBadgeTone = "done";
    } else if (liveProgress.state === "error") {
      liveBadgeText = t("subsession.live.error");
      liveBadgeTone = "err";
    } else if (liveProgress.state === "cancelled") {
      liveBadgeText = t("subsession.live.cancelled");
      liveBadgeTone = "muted";
    }
  }

  const handleJump = () => {
    if (canJump && block.sessionId && onJumpToSession) {
      onJumpToSession(block.sessionId);
    }
  };

  const tooltip = canJump
    ? t("subsession.tooltipJump", {
        title: displayTitle,
        suffix: liveProgress?.activity ? ` · ${liveProgress.activity}` : "",
      })
    : block.sessionId
      ? t("subsession.tooltipMissing", { title: displayTitle })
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
              profileLabel ? t("subsession.pill.profile", { value: profileLabel }) : "",
              effectiveModel ? t("subsession.pill.model", { value: effectiveModel }) : "",
              effectiveEffort ? t("subsession.pill.effort", { value: effectiveEffort }) : "",
              selectionReason ? t("subsession.pill.reason", { value: selectionReason }) : "",
              routingNote ? t("subsession.pill.routingNote", { value: routingNote }) : "",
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
            {t("subsession.routingAdjusted")}
          </span>
        )}

        {(selectionReason || block.summary) && (
          <span
            className="subsession-card-summary"
            title={selectionReason ? t("subsession.pill.reason", { value: selectionReason }) : block.summary}
          >
            {isDispatch && selectionReason
              ? t("subsession.reasonPrefix", { reason: selectionReason })
              : block.summary}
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
              title={expanded ? t("subsession.collapseReport") : t("subsession.expandReport")}
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((prev) => !prev);
              }}
            >
              <span>{expanded ? t("subsession.collapse") : t("subsession.expandFull")}</span>
              {expanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
            </button>
          )}
          {canJump ? (
            <span className="subsession-jump-chevron" aria-hidden="true">
              <IconChevronRight size={14} />
            </span>
          ) : (
            <span className="subsession-missing-tag">{t("subsession.archived")}</span>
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
                <span>{t("subsession.footJump")}</span>
                <IconChevronRight size={12} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
