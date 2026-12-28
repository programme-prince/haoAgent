import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, GroupReplyInput, MessageRecord } from "@haoagent/shared";
import { BotAvatar } from "./BotAvatar.js";
import { IconChevronDown, IconChevronUp, IconGroup } from "../icons.js";

export const GroupReplyList = memo(function GroupReplyList({ messages, grouped, bots, renderMessage }: {
  messages: MessageRecord[];
  grouped: boolean;
  bots: ReadonlyMap<string, BotConfig>;
  renderMessage: (message: MessageRecord, index: number, waitingFor?: string) => ReactNode;
}) {
  const { t } = useTranslation("projects");
  if (!grouped || !messages.some((message) => message.groupReplyMode && message.parentMessageId)) {
    return messages.map((message, index) => renderMessage(message, index));
  }

  const userIds = new Set<string>();
  for (const message of messages) {
    if (message.senderType === "user") userIds.add(message.id);
  }
  const groups = new Map<string, Array<{ message: MessageRecord; index: number }>>();
  messages.forEach((message, index) => {
    const parent = message.parentMessageId;
    if (!message.groupReplyMode || !parent || !userIds.has(parent)) return;
    const list = groups.get(parent) ?? [];
    list.push({ message, index });
    groups.set(parent, list);
  });
  return messages.map((message, index) => {
    if (message.groupReplyMode && message.parentMessageId && groups.has(message.parentMessageId)) return null;
    const replies = groups.get(message.id);
    if (!replies) return renderMessage(message, index);
    replies.sort((a, b) => a.message.id.localeCompare(b.message.id));
    const sequential = replies[0].message.groupReplyMode === "sequential";
    const pending = replies.filter(({ message: reply }) => reply.status === "queued" || reply.status === "streaming").length;
    return (
      <div key={message.id} className="group-reply-round">
        {renderMessage(message, index)}
        <section className="group-replies" aria-label={t("groupReplies.roundAria")}>
          <div className="group-replies-head">
            <span>{sequential ? t("groupReplies.sequentialLabel") : t("groupReplies.parallelLabel")}</span>
            <span>{t("groupReplies.finishedCount", { done: replies.length - pending, total: replies.length })}</span>
          </div>
          {replies.map(({ message: reply, index: replyIndex }, position) => {
            const previous = replies[position - 1]?.message.senderBotId;
            const waitingFor = sequential && previous ? bots.get(previous)?.name ?? previous : undefined;
            return renderMessage(reply, replyIndex, waitingFor);
          })}
        </section>
      </div>
    );
  });
});

/**
 * Compact reply-mode strip that sits at the top of the group composer.
 * Parallel mode only needs a switch and a participant count; sequential mode
 * adds an ordered relay track with per-Bot reorder controls.
 */
export function GroupReplyComposer({ mode, order, bots, onModeChange, onMove }: {
  mode: GroupReplyInput["mode"];
  order: string[];
  bots: ReadonlyMap<string, BotConfig>;
  onModeChange: (mode: GroupReplyInput["mode"]) => void;
  onMove: (index: number, direction: -1 | 1) => void;
}) {
  const { t } = useTranslation("projects");
  const sequential = mode === "sequential";
  return (
    <section className="composer-reply-mode" aria-label={t("groupReplies.composerAria")}>
      <div className="composer-reply-mode-head">
        <span className="composer-reply-mode-title">
          <IconGroup size={12} />
          {t("groupReplies.modeTitle")}
        </span>
        <div className="composer-reply-mode-switch" role="radiogroup" aria-label={t("groupReplies.modeTitle")}>
          <button
            type="button"
            role="radio"
            aria-checked={!sequential}
            className={`composer-reply-mode-option ${!sequential ? "active" : ""}`}
            onClick={() => onModeChange("parallel")}
          >
            {t("groupReplies.parallel")}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={sequential}
            className={`composer-reply-mode-option ${sequential ? "active" : ""}`}
            onClick={() => onModeChange("sequential")}
          >
            {t("groupReplies.sequential")}
          </button>
        </div>
        <span className="composer-reply-mode-meta">
          {!sequential && (
            <span className="composer-reply-faces" aria-hidden="true">
              {order.map((id) => (
                <BotAvatar key={id} value={bots.get(id)?.avatar} size="xs" />
              ))}
            </span>
          )}
          <span>{sequential ? t("groupReplies.sequentialDesc") : t("groupReplies.parallelDesc")}</span>
          <span className="composer-reply-mode-count">{t("groupReplies.botCount", { count: order.length })}</span>
        </span>
      </div>
      {sequential && (
        <ol className="composer-relay" aria-label={t("groupReplies.relayOrderAria")}>
          {order.map((id, index) => {
            const bot = bots.get(id);
            const name = bot?.name ?? id;
            return (
              <li key={id} className="composer-relay-item">
                <span className="composer-relay-step" aria-hidden="true">{index + 1}</span>
                <BotAvatar value={bot?.avatar} size="xs" />
                <span className="composer-relay-name" title={name}>{name}</span>
                <span className="composer-relay-move">
                  <button
                    type="button"
                    aria-label={t("groupReplies.moveUp", { name })}
                    title={t("groupReplies.moveUp", { name })}
                    disabled={index === 0}
                    onClick={() => onMove(index, -1)}
                  >
                    <IconChevronUp size={11} />
                  </button>
                  <button
                    type="button"
                    aria-label={t("groupReplies.moveDown", { name })}
                    title={t("groupReplies.moveDown", { name })}
                    disabled={index === order.length - 1}
                    onClick={() => onMove(index, 1)}
                  >
                    <IconChevronDown size={11} />
                  </button>
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
