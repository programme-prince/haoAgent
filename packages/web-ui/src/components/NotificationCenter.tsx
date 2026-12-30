import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { BotConfig, NotificationKind, NotificationRecord } from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconAlertCircle,
  IconBell,
  IconBellOff,
  IconChat,
  IconCheck,
  IconCheckCircle,
  IconSettings,
  IconShieldAsk,
  IconSparkles,
  IconTrash,
  IconZap,
} from "../icons.js";
import { pendingActionable } from "../notifications.js";
import { localizeNotification } from "../i18n/localize-notification.js";

function formatRelativeTime(iso: string, t: TFunction<"projects">): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("notifications.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("notifications.minutesAgo", { count: diffMin });
  const d = new Date(ts);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return t("notifications.monthDay", { month: d.getMonth() + 1, day: d.getDate() });
}

function renderKindIcon(kind: NotificationKind): { icon: React.ReactNode; toneClass: string } {
  switch (kind) {
    case "approval_requested":
      return { icon: <IconShieldAsk size={15} />, toneClass: "is-warn" };
    case "offer_requested":
      return { icon: <IconSparkles size={15} />, toneClass: "is-accent" };
    case "turn_completed":
      return { icon: <IconCheckCircle size={15} />, toneClass: "is-ok" };
    case "turn_failed":
    case "automation_failed":
      return { icon: <IconAlertCircle size={15} />, toneClass: "is-err" };
    case "automation_completed":
      return { icon: <IconZap size={15} />, toneClass: "is-ok" };
    case "github_pull":
    case "item_commented":
      return { icon: <IconChat size={15} />, toneClass: "is-muted" };
  }
}

export function NotificationCenter(props: {
  open: boolean;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  notifications: NotificationRecord[];
  bots: BotConfig[];
  mutedChannelIds: string[];
  onClose: () => void;
  onOpenNotification: (notification: NotificationRecord) => void;
  onOpenSettings: () => void;
  showToast: (msg: string) => void;
  /** Raised above the onboarding tour scrim when a tour step focuses inside this panel. */
  elevated?: boolean;
}) {
  const { open, onClose, anchorRef, notifications } = props;
  const { t } = useTranslation("projects");
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 56, top: 80 });
  const [tab, setTab] = useState<"actionable" | "all">("all");

  const actionableList = useMemo(() => pendingActionable(notifications), [notifications]);
  const mutedSet = useMemo(() => new Set(props.mutedChannelIds), [props.mutedChannelIds]);

  useEffect(() => {
    if (open) {
      setTab(actionableList.length > 0 ? "actionable" : "all");
    }
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const anchorRect = anchorRef.current?.getBoundingClientRect();
    const panelW = panelRef.current?.offsetWidth ?? 372;
    const panelH = panelRef.current?.offsetHeight ?? 480;
    const margin = 10;
    const left = anchorRect
      ? Math.min(anchorRect.right + 8, Math.max(margin, window.innerWidth - panelW - margin))
      : 56;
    const desiredTop = anchorRect ? anchorRect.top - 12 : 80;
    const top = Math.max(margin, Math.min(desiredTop, window.innerHeight - panelH - margin));
    setPos({ left, top });
  }, [open, anchorRef, notifications.length, tab]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  const visibleItems = tab === "actionable" ? actionableList : notifications;
  const hasUnread = notifications.some((n) => !n.readAt);
  const hasClearable = notifications.some((n) => Boolean(n.readAt) && !n.actionable);

  const openItem = (n: NotificationRecord) => {
    if (!n.readAt) {
      void api.markNotificationRead(n.id).catch(() => {});
    }
    props.onOpenNotification(n);
    onClose();
  };

  return (
    <div
      ref={panelRef}
      className="notif-popover"
      role="dialog"
      aria-label={t("notifications.dialogAria")}
      data-onboarding-anchor="notification-center"
      style={{ left: pos.left, top: pos.top, ...(props.elevated ? { zIndex: 1310 } : {}) }}
    >
      <div className="notif-header">
        <div className="notif-header-title">
          <IconBell size={15} />
          <span>{t("notifications.title")}</span>
        </div>
        <div className="notif-header-actions">
          <button
            type="button"
            className="btn-link notif-header-btn"
            disabled={!hasUnread}
            onClick={() => {
              void api.markAllNotificationsRead().catch((err) => {
                props.showToast(err instanceof Error ? err.message : String(err));
              });
            }}
          >
            <IconCheck size={12} />
            <span>{t("notifications.markAllRead")}</span>
          </button>
          <button
            type="button"
            className="btn-link notif-header-btn"
            disabled={!hasClearable}
            onClick={() => {
              void api.clearReadNotifications().catch((err) => {
                props.showToast(err instanceof Error ? err.message : String(err));
              });
            }}
          >
            <IconTrash size={12} />
            <span>{t("notifications.clearRead")}</span>
          </button>
          <button
            type="button"
            className="icon-btn notif-settings-btn"
            title={t("notifications.settingsTitle")}
            aria-label={t("notifications.settingsTitle")}
            onClick={() => {
              onClose();
              props.onOpenSettings();
            }}
          >
            <IconSettings size={14} />
          </button>
        </div>
      </div>

      <div className="notif-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "actionable"}
          className={`notif-tab ${tab === "actionable" ? "active" : ""}`}
          onClick={() => setTab("actionable")}
        >
          <span>{t("notifications.tabActionable")}</span>
          {actionableList.length > 0 && (
            <span className="notif-tab-count">{actionableList.length}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "all"}
          className={`notif-tab ${tab === "all" ? "active" : ""}`}
          onClick={() => setTab("all")}
        >
          <span>{t("notifications.tabAll")}</span>
          {notifications.length > 0 && (
            <span className="notif-tab-count">{notifications.length}</span>
          )}
        </button>
      </div>

      <div className="notif-list" data-onboarding-anchor="notification-list">
        {visibleItems.length === 0 ? (
          <div className="notif-empty">
            <IconBell size={22} />
            <span>{tab === "actionable" ? t("notifications.emptyActionable") : t("notifications.emptyAll")}</span>
          </div>
        ) : (
          visibleItems.map((n) => {
            const { icon, toneClass } = renderKindIcon(n.kind);
            const isActionable = n.actionable && !n.resolvedAt;
            return (
              <div
                key={n.id}
                className={`notif-item ${!n.readAt ? "unread" : ""} ${isActionable ? "actionable" : ""}`}
              >
                <div className={`notif-item-icon ${toneClass}`}>{icon}</div>
                <div className="notif-item-content">
                  {(() => {
                    const localized = localizeNotification(n);
                    return (
                  <button
                    type="button"
                    className="notif-item-main"
                    onClick={() => openItem(n)}
                  >
                    <div className="notif-item-top">
                      <span className="notif-item-title">{localized.title}</span>
                      <span className="notif-item-meta">
                        {n.channelId && mutedSet.has(n.channelId) && (
                          <span title={t("notifications.mutedFlagTitle")} className="notif-muted-flag">
                            <IconBellOff size={11} />
                          </span>
                        )}
                        <span className="notif-item-time">{formatRelativeTime(n.createdAt, t)}</span>
                        {!n.readAt && <span className="notif-unread-dot" aria-label={t("notifications.unreadAria")} />}
                      </span>
                    </div>
                    {localized.body && <div className="notif-item-body">{localized.body}</div>}
                  </button>
                    );
                  })()}

                  {isActionable && (n.kind === "approval_requested" || n.kind === "offer_requested") && (
                    <div className="notif-item-actions">
                      <button type="button" className="btn xs" onClick={() => openItem(n)}>
                        {t(n.kind === "approval_requested" ? "notifications.goAnswer" : "notifications.view")}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
