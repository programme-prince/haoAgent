import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotConfig,
  FormationStatus,
  FormationTimelineBlock,
} from "@haoagent/shared";
import { IconChevronDown, IconChevronRight } from "../icons.js";
import { api } from "../api.js";
import { BotAvatar } from "./BotAvatar.js";

type StatusTone = "running" | "waiting" | "ok" | "err" | "muted";

function resolveFormationTone(status: FormationStatus): StatusTone {
  switch (status) {
    case "active":
    case "merging":
      return "running";
    case "reviewing":
    case "needs_you":
      return "waiting";
    case "completed":
      return "ok";
    case "failed":
      return "err";
    default:
      return "muted";
  }
}

function resolveMemberTone(status: string): StatusTone {
  switch (status) {
    case "running":
      return "running";
    case "rework":
      return "waiting";
    case "completed":
      return "ok";
    case "failed":
      return "err";
    default:
      return "muted";
  }
}

export interface FormationCapsuleProps {
  block: FormationTimelineBlock;
  botMap?: Map<string, BotConfig>;
  defaultExpanded?: boolean;
  onJumpToSession?: (channelId: string, messageId?: string) => void;
  /** Jump to the linked work item detail (Tasks -> Items). */
  onJumpToItem?: (itemId: string) => void;
}

export function FormationCapsule(props: FormationCapsuleProps) {
  const { t, i18n } = useTranslation("activity");
  const { block, botMap, onJumpToSession, onJumpToItem } = props;
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded));
  const [openDetails, setOpenDetails] = useState<Set<string>>(() => new Set());
  const [usage, setUsage] = useState<{ id: string; result: Awaited<ReturnType<typeof api.getFormationUsage>> | "loading" | "error" }>();
  const usageResult = usage?.id === block.formationId ? usage.result : undefined;
  const loadUsage = async () => {
    const id = block.formationId;
    setUsage({ id, result: "loading" });
    try {
      const result = await api.getFormationUsage(id);
      setUsage((current) => current?.id === id ? { id, result } : current);
    } catch {
      setUsage((current) => current?.id === id ? { id, result: "error" } : current);
    }
  };
  const formatCost = (value: number) => new Intl.NumberFormat(i18n.resolvedLanguage, {
    style: "currency", currency: "USD", maximumFractionDigits: 4,
  }).format(value);
  const tone = resolveFormationTone(block.status);
  const templateLabel = t(`formation.template.${block.template}` as never);
  const statusLabel = t(`formation.status.${block.status}` as never);
  const title = block.title || t("formation.title", { template: templateLabel });
  const winnerMember = block.winnerMemberId
    ? block.members.find((m) => m.memberId === block.winnerMemberId)
    : undefined;
  const winnerBot = winnerMember ? botMap?.get(winnerMember.botId) : undefined;

  const toggleMemberDetail = (memberId: string) => {
    setOpenDetails((prev) => {
      const next = new Set(prev);
      if (next.has(memberId)) next.delete(memberId);
      else next.add(memberId);
      return next;
    });
  };

  return (
    <div
      className={`dispatch-capsule formation-capsule tone-${tone} ${expanded ? "is-expanded" : ""}`}
      data-formation-id={block.formationId}
    >
      <div className="dispatch-capsule-row">
        <button
          type="button"
          className="dispatch-capsule-main"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="dispatch-capsule-avatar">
            <BotAvatar value={winnerBot?.avatar} size="xs" />
          </span>
          <span className="dispatch-capsule-title" title={title}>
            {title}
          </span>
          <span className="dispatch-capsule-tag">{templateLabel}</span>
          {winnerMember && (
            <span className="dispatch-capsule-tag">
              {t("formation.winner", { bot: winnerBot?.name || winnerMember.botId })}
            </span>
          )}
          <span className={`dispatch-capsule-status tone-${tone}`}>
            {tone === "running" && <span className="activity-spinner" aria-hidden="true" />}
            <span>{statusLabel}</span>
          </span>
        </button>

        <div className="dispatch-capsule-actions">
          <button
            type="button"
            className="dispatch-capsule-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            <span>{expanded ? t("dispatch.collapse") : t("dispatch.expand")}</span>
          </button>
          {block.itemId && onJumpToItem && (
            <button
              type="button"
              className="dispatch-capsule-btn primary formation-capsule-item-btn"
              onClick={() => onJumpToItem(block.itemId!)}
            >
              <span>{t("formation.openItem" as never)}</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="dispatch-capsule-body">
          {block.blockedBy === "budget" && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label warning">
                {t("formation.budgetBlocked")}
              </div>
            </div>
          )}
          {block.goal && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">{t("formation.goalLabel")}</div>
              <div className="dispatch-capsule-result formation-capsule-wrap">{block.goal}</div>
            </div>
          )}
          {block.mergeRef && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">{t("formation.mergeRefLabel")}</div>
              <div className="dispatch-capsule-result mono formation-capsule-wrap">{block.mergeRef}</div>
            </div>
          )}
          {block.members.some((member) => member.targetChannelId) && (
            <div className="dispatch-capsule-section">
              <button type="button" className="dispatch-capsule-btn" disabled={usageResult === "loading"} onClick={() => void loadUsage()}>
                {t(usageResult === "loading" ? "formation.usageLoading" : "formation.usageLoad")}
              </button>
              <div className="dispatch-capsule-meta formation-capsule-wrap" role="status">
                {usageResult === "error" && t("formation.usageError")}
                {usageResult && typeof usageResult === "object" && (
                  <>
                    <div>{t("formation.usageTotals", {
                      tokens: new Intl.NumberFormat(i18n.resolvedLanguage).format(usageResult.totals.inputTokens + usageResult.totals.outputTokens),
                      cost: formatCost(usageResult.totals.costUsd),
                    })}</div>
                    {usageResult.totals.unpricedCount > 0 && <div>{t("formation.usageUnpriced")}</div>}
                    {usageResult.budget.limitUsd !== null && <div>{t("formation.usageBudget", {
                      spent: formatCost(usageResult.budget.spentUsd), limit: formatCost(usageResult.budget.limitUsd),
                    })}</div>}
                  </>
                )}
              </div>
            </div>
          )}

          <div className="formation-capsule-members">
            {block.members.map((member) => {
              const bot = botMap?.get(member.botId);
              const memberTone = resolveMemberTone(member.status);
              const verdictLabel = member.verdict
                ? t(`formation.verdict.${member.verdict}` as never)
                : "";
              const detailOpen = openDetails.has(member.memberId);
              const modelLabel = member.model
                ? member.runtimeType ? `${member.runtimeType} / ${member.model}` : member.model
                : member.runtimeType || "";
              return (
                <div
                  key={member.memberId}
                  className={`formation-capsule-member tone-${memberTone}`}
                  data-member-id={member.memberId}
                >
                  <div className="formation-capsule-member-head">
                    <BotAvatar value={bot?.avatar} size="xs" />
                    <span className="formation-capsule-member-name">
                      {bot?.name || member.botId}
                    </span>
                    <span className="dispatch-capsule-tag">
                      {t(`formation.role.${member.role}` as never)}
                    </span>
                    <span className="dispatch-capsule-tag">
                      {t("formation.step", { step: member.step })}
                    </span>
                    {(member.round ?? 0) > 0 && (
                      <span className="dispatch-capsule-tag">
                        {t("formation.round", { round: (member.round ?? 0) + 1 })}
                      </span>
                    )}
                    <span className={`dispatch-capsule-status tone-${memberTone}`}>
                      {t(`formation.memberStatus.${member.status}` as never)}
                    </span>
                    {verdictLabel && (
                      <span className="dispatch-capsule-tag">{verdictLabel}</span>
                    )}
                    <button
                      type="button"
                      className="dispatch-capsule-btn formation-detail-toggle"
                      aria-expanded={detailOpen}
                      onClick={() => toggleMemberDetail(member.memberId)}
                    >
                      {detailOpen ? t("formation.hideDetails" as never) : t("formation.details" as never)}
                    </button>
                    {member.targetChannelId && onJumpToSession && (
                      <button
                        type="button"
                        className="dispatch-capsule-btn primary formation-session-jump"
                        onClick={() => onJumpToSession(member.targetChannelId!)}
                      >
                        {t("formation.openSession")}
                      </button>
                    )}
                  </div>
                  {member.worktreeBranch && (
                    <div className="dispatch-capsule-meta mono formation-capsule-wrap" title={member.workspaceRoot}>
                      {t("formation.worktree", { branch: member.worktreeBranch })}
                    </div>
                  )}
                  {detailOpen && (
                    <div className="formation-capsule-detail">
                      <div>{t("formation.memberIdLabel" as never)}: <span className="mono">{member.memberId}</span></div>
                      {modelLabel && (
                        <div>{t("formation.modelLabel" as never)}: <span className="mono">{modelLabel}</span></div>
                      )}
                      {member.workspaceRoot && (
                        <div>{t("formation.dirLabel" as never)}: <span className="mono">{member.workspaceRoot}</span></div>
                      )}
                      {member.targetChannelId && (
                        <div>{t("formation.sessionLabel" as never)}: <span className="mono">{member.targetChannelId}</span></div>
                      )}
                    </div>
                  )}
                  {member.summary && (
                    <div className="formation-capsule-member-summary formation-capsule-wrap">{member.summary}</div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
