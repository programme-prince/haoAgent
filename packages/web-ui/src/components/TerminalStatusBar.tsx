import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TerminalActivitySnapshot } from "@haoagent/shared";
import {
  activitySourceLabel,
  formatActivityBadge,
  formatActivityTooltip,
  summarizeActivities,
} from "../terminal-status.js";
import { IconClose, IconTerminal } from "../icons.js";
import "./terminal.css";

export interface BackgroundTaskStatusItem {
  id: string;
  kind: "terminal" | "floating" | "ai-output";
  channelId: string;
  workspaceLabel: string;
  title: string;
  activity: TerminalActivitySnapshot;
  onActivate: () => void;
}

export function TerminalStatusBar({ items }: { items: BackgroundTaskStatusItem[] }) {
  const { t } = useTranslation("terminal");
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (items.length === 0) return null;

  const summary = summarizeActivities(items.map((item) => item.activity));
  const parts: string[] = [];
  if (summary.running > 0) parts.push(t("statusBar.counts.running", { count: summary.running }));
  if (summary.waitingInput > 0) parts.push(t("statusBar.counts.waiting", { count: summary.waitingInput }));
  if (summary.error > 0) parts.push(t("statusBar.counts.error", { count: summary.error }));
  if (summary.unread > 0) parts.push(t("statusBar.counts.unread", { count: summary.unread }));
  if (parts.length === 0) {
    if (summary.starting > 0) parts.push(t("statusBar.counts.starting", { count: summary.starting }));
    else if (summary.completed > 0) parts.push(t("statusBar.counts.completed", { count: summary.completed }));
    else parts.push(t("statusBar.counts.total", { count: summary.total }));
  }

  const primaryTone =
    summary.error > 0
      ? "error"
      : summary.waitingInput > 0
        ? "waiting_input"
        : summary.unread > 0
          ? "unread"
          : summary.running > 0
            ? "running"
            : "unknown";

  return (
    <div className="term-bg-status" ref={rootRef}>
      <button
        type="button"
        className="term-bg-trigger"
        data-terminal-status-summary="true"
        data-unread={summary.unread}
        data-running={summary.running}
        data-waiting={summary.waitingInput}
        data-error={summary.error}
        aria-expanded={open}
        aria-label={t("statusBar.triggerAria", { summary: parts.join(t("shared.listSeparator")) })}
        title={t("statusBar.triggerTitle")}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`term-status-dot ${primaryTone}`} aria-hidden="true" />
        <IconTerminal size={12} />
        <span>{parts.join(" · ")}</span>
      </button>

      {open && (
        <div
          className="term-bg-popover"
          role="dialog"
          aria-label={t("statusBar.popoverAria")}
        >
          <header className="term-bg-head">
            <strong>{t("statusBar.title", { count: items.length })}</strong>
            <button
              type="button"
              className="icon-btn"
              title={t("actions.close")}
              aria-label={t("actions.close")}
              onClick={() => setOpen(false)}
            >
              <IconClose size={12} />
            </button>
          </header>
          <div className="term-bg-list">
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`term-bg-row${item.activity.unread ? " unread" : ""}`}
                data-state={item.activity.state}
                data-source={item.activity.source}
                title={formatActivityTooltip(item.activity)}
                onClick={() => {
                  setOpen(false);
                  item.onActivate();
                }}
              >
                <span className={`term-status-dot ${item.activity.state}`} aria-hidden="true" />
                <div className="term-bg-row-main">
                  <div className="term-bg-row-top">
                    <span className="term-bg-row-title">{item.title}</span>
                    <span className="term-bg-row-ws">{item.workspaceLabel}</span>
                  </div>
                  <div className="term-bg-row-meta">
                    <span className={`term-status-pill ${item.activity.state}`}>
                      {formatActivityBadge(item.activity)}
                    </span>
                    <span className={`term-source-tag ${item.activity.source}`}>
                      {activitySourceLabel(item.activity.source)}
                    </span>
                    {item.activity.unread && <span className="term-unread-tag">{t("status.unread")}</span>}
                  </div>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
