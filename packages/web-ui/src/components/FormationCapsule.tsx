import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotConfig,
  FormationStatus,
  FormationTimelineBlock,
} from "@haoagent/shared";
import { IconChevronDown, IconChevronRight } from "../icons.js";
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
}

export function FormationCapsule(props: FormationCapsuleProps) {
  const { t } = useTranslation("activity");
  const { block, botMap, onJumpToSession } = props;
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded));
  const tone = resolveFormationTone(block.status);
  const templateLabel = t(`formation.template.${block.template}` as never);
  const statusLabel = t(`formation.status.${block.status}` as never);
  const title = block.title || t("formation.title", { template: templateLabel });
  const winnerMember = block.winnerMemberId
    ? block.members.find((m) => m.memberId === block.winnerMemberId)
    : undefined;
  const winnerBot = winnerMember ? botMap?.get(winnerMember.botId) : undefined;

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
              <div className="dispatch-capsule-result">{block.goal}</div>
            </div>
          )}
          {block.mergeRef && (
            <div className="dispatch-capsule-section">
              <div className="dispatch-capsule-section-label">{t("formation.mergeRefLabel")}</div>
              <div className="dispatch-capsule-result mono">{block.mergeRef}</div>
            </div>
          )}

          <div className="formation-capsule-members">
            {block.members.map((member) => {
              const bot = botMap?.get(member.botId);
              const memberTone = resolveMemberTone(member.status);
              const verdictLabel = member.verdict
                ? t(`formation.verdict.${member.verdict}` as never)
                : "";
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
                    {member.targetChannelId && onJumpToSession && (
                      <button
                        type="button"
                        className="dispatch-capsule-btn primary"
                        onClick={() => onJumpToSession(member.targetChannelId!)}
                      >
                        {t("formation.openSession")}
                      </button>
                    )}
                  </div>
                  {member.worktreeBranch && (
                    <div className="dispatch-capsule-meta mono" title={member.workspaceRoot}>
                      {t("formation.worktree", { branch: member.worktreeBranch })}
                    </div>
                  )}
                  {member.summary && (
                    <div className="formation-capsule-member-summary">{member.summary}</div>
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
