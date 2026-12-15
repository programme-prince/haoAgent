import React, { useEffect, useState } from "react";
import type { ChannelRecord } from "@haoagent/shared";
import { IconMoreHorizontal, RuntimeBrandIcon } from "../icons.js";

export function SubsessionLogoStrip(props: {
  sessions: readonly ChannelRecord[];
  activeId?: string | null;
  attention?: ReadonlySet<string>;
  onOpen: (id: string) => void;
  onMenu?: (e: React.MouseEvent, channel: ChannelRecord) => void;
  className?: string;
  maxVisible?: number;
}) {
  const {
    sessions,
    activeId,
    attention,
    onOpen,
    onMenu,
    className = "",
    maxVisible = 4,
  } = props;
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (sessions.length <= maxVisible) setExpanded(false);
  }, [sessions.length, maxVisible]);

  if (!sessions.length) return null;

  const overflow = sessions.length > maxVisible;
  const shown = expanded ? sessions : sessions.slice(0, maxVisible);
  const hiddenCount = sessions.length - maxVisible;

  return (
    <div
      className={`subsession-logo-strip ${className}`.trim()}
      role="group"
      aria-label={`${sessions.length} 个分会话`}
    >
      {shown.map((session) => {
        const busy = Boolean(session.session?.busy);
        const needsAttention = attention?.has(session.id) ?? false;
        const status = busy ? "运行中" : needsAttention ? "等待处理" : "";
        const title = [session.name, status, session.worktreeBranch].filter(Boolean).join(" · ");
        const isActive = session.id === activeId;
        return (
          <button
            key={session.id}
            type="button"
            className={`subsession-logo-btn ${isActive ? "active" : ""}`}
            title={title}
            aria-label={`打开分会话 ${session.name}${status ? `（${status}）` : ""}`}
            aria-current={isActive ? "true" : undefined}
            onClick={() => onOpen(session.id)}
            onContextMenu={onMenu ? (e) => onMenu(e, session) : undefined}
          >
            <RuntimeBrandIcon type={session.session?.runtimeType} size={11} />
            {busy ? (
              <span className="subsession-logo-status activity-spinner" title="运行中" />
            ) : needsAttention ? (
              <span className="subsession-logo-status session-unread-dot" title="等待处理" />
            ) : null}
          </button>
        );
      })}
      {overflow && (
        <button
          type="button"
          className={`subsession-logo-more ${expanded ? "is-expanded" : ""}`}
          aria-expanded={expanded}
          aria-label={expanded ? "收起分会话" : `展开其余 ${hiddenCount} 个分会话`}
          title={expanded ? "收起分会话" : `展开其余 ${hiddenCount} 个分会话`}
          onClick={() => setExpanded((v) => !v)}
        >
          <IconMoreHorizontal size={12} />
        </button>
      )}
    </div>
  );
}
