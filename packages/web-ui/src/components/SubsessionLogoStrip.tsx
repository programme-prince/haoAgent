import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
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
  const { t } = useTranslation("activity");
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
      aria-label={t("subsession.strip.groupAria", { count: sessions.length })}
    >
      {shown.map((session) => {
        const busy = Boolean(session.session?.busy);
        const needsAttention = attention?.has(session.id) ?? false;
        const status = busy
          ? t("subsession.strip.running")
          : needsAttention
            ? t("subsession.strip.needsAttention")
            : "";
        const title = [session.name, status, session.worktreeBranch].filter(Boolean).join(" · ");
        const isActive = session.id === activeId;
        return (
          <button
            key={session.id}
            type="button"
            className={`subsession-logo-btn ${isActive ? "active" : ""} ${busy ? "is-busy" : ""}`}
            title={title}
            aria-label={t("subsession.strip.openAria", {
              name: session.name,
              suffix: status ? t("subsession.strip.openAriaStatus", { status }) : "",
            })}
            aria-current={isActive ? "true" : undefined}
            onClick={() => onOpen(session.id)}
            onContextMenu={onMenu ? (e) => onMenu(e, session) : undefined}
          >
            <RuntimeBrandIcon type={session.session?.runtimeType} size={11} />
            {!busy && needsAttention ? (
              <span className="subsession-logo-status session-unread-dot" title={t("subsession.strip.needsAttention")} />
            ) : null}
          </button>
        );
      })}
      {overflow && (
        <button
          type="button"
          className={`subsession-logo-more ${expanded ? "is-expanded" : ""}`}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t("subsession.strip.collapse")
              : t("subsession.strip.expandMore", { count: hiddenCount })
          }
          title={
            expanded
              ? t("subsession.strip.collapse")
              : t("subsession.strip.expandMore", { count: hiddenCount })
          }
          onClick={() => setExpanded((v) => !v)}
        >
          <IconMoreHorizontal size={12} />
        </button>
      )}
    </div>
  );
}
