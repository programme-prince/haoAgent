import type { ReactNode } from "react";
import type { BotConfig, GroupReplyInput, MessageRecord } from "@haoagent/shared";
import { BotAvatar } from "./BotAvatar.js";
import { IconArrowDown, IconArrowUp } from "../icons.js";

export function GroupReplyList({ messages, grouped, bots, renderMessage }: {
  messages: MessageRecord[];
  grouped: boolean;
  bots: ReadonlyMap<string, BotConfig>;
  renderMessage: (message: MessageRecord, index: number, waitingFor?: string) => ReactNode;
}) {
  if (!grouped) return messages.map((message, index) => renderMessage(message, index));

  const userIds = new Set(messages.filter((message) => message.senderType === "user").map((message) => message.id));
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
        <section className="group-replies" aria-label="本轮 Bot 回复">
          <div className="group-replies-head">
            <span>{sequential ? "依次接力" : "并行回答"}</span>
            <span>{replies.length - pending}/{replies.length} 已结束</span>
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
}

export function GroupReplyComposer({ mode, order, bots, onModeChange, onMove }: {
  mode: GroupReplyInput["mode"];
  order: string[];
  bots: ReadonlyMap<string, BotConfig>;
  onModeChange: (mode: GroupReplyInput["mode"]) => void;
  onMove: (index: number, direction: -1 | 1) => void;
}) {
  return (
    <div className="composer-group-replies">
      <label className="composer-group-replies-label">
        回复方式
        <select value={mode} onChange={(event) => onModeChange(event.target.value as GroupReplyInput["mode"])}>
          <option value="parallel">并行回答</option>
          <option value="sequential">依次接力</option>
        </select>
      </label>
      {mode === "sequential" ? (
        <ol className="composer-reply-order" aria-label="接力顺序">
          {order.map((id, index) => {
            const bot = bots.get(id);
            const name = bot?.name ?? id;
            return (
              <li key={id}>
                <span className="composer-reply-order-number" aria-hidden="true">{index + 1}</span>
                <BotAvatar value={bot?.avatar} size="xs" />
                <span className="composer-reply-order-name" title={name}>{name}</span>
                <button type="button" className="icon-btn" aria-label={`提前 ${name}`} title={`提前 ${name}`}
                  disabled={index === 0} onClick={() => onMove(index, -1)}>
                  <IconArrowUp size={12} />
                </button>
                <button type="button" className="icon-btn" aria-label={`推后 ${name}`} title={`推后 ${name}`}
                  disabled={index === order.length - 1} onClick={() => onMove(index, 1)}>
                  <IconArrowDown size={12} />
                </button>
              </li>
            );
          })}
        </ol>
      ) : <span>{order.length} 位 Bot</span>}
    </div>
  );
}
