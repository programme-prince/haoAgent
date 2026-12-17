import { ownsSession } from "../session-window.js";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BotConfig, NotificationKind, NotificationRecord, OfferRecord } from "@haoagent/shared";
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

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日`;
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
  offers: OfferRecord[];
  bots: BotConfig[];
  mutedChannelIds: string[];
  onClose: () => void;
  onOpenNotification: (notification: NotificationRecord) => void;
  onOpenSettings: () => void;
  onRefresh?: () => Promise<void>;
  showToast: (msg: string) => void;
}) {
  const { open, onClose, anchorRef, notifications, offers } = props;
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 56, top: 80 });
  const [tab, setTab] = useState<"actionable" | "all">("all");
  const [busyId, setBusyId] = useState<string>("");

  const actionableList = useMemo(() => pendingActionable(notifications), [notifications]);
  const mutedSet = useMemo(() => new Set(props.mutedChannelIds), [props.mutedChannelIds]);
  const offerMap = useMemo(() => new Map(offers.map((o) => [o.id, o])), [offers]);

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

  const handleApprovalDecision = async (
    n: NotificationRecord,
    decision: "allow" | "deny"
  ) => {
    setBusyId(n.id);
    try {
      await api.decideApproval(n.refId, decision);
      props.showToast(decision === "allow" ? "已允许该操作" : "已拒绝该操作");
    } catch (err) {
      props.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const handleOfferDecision = async (
    n: NotificationRecord,
    decision: "accept" | "reject"
  ) => {
    setBusyId(n.id);
    try {
      await api.decideOffer(n.refId, decision);
      if (decision === "accept") {
        await props.onRefresh?.();
        props.showToast("已接受并执行提议");
      } else {
        props.showToast("已拒绝该提议");
      }
    } catch (err) {
      props.showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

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
      aria-label="通知中心"
      style={{ left: pos.left, top: pos.top }}
    >
      <div className="notif-header">
        <div className="notif-header-title">
          <IconBell size={15} />
          <span>通知</span>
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
            <span>全部已读</span>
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
            <span>清空已读</span>
          </button>
          <button
            type="button"
            className="icon-btn notif-settings-btn"
            title="通知设置"
            aria-label="通知设置"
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
          <span>待处理</span>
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
          <span>全部</span>
          {notifications.length > 0 && (
            <span className="notif-tab-count">{notifications.length}</span>
          )}
        </button>
      </div>

      <div className="notif-list">
        {visibleItems.length === 0 ? (
          <div className="notif-empty">
            <IconBell size={22} />
            <span>{tab === "actionable" ? "暂无待处理事项" : "暂无通知"}</span>
          </div>
        ) : (
          visibleItems.map((n) => {
            const { icon, toneClass } = renderKindIcon(n.kind);
            const isActionable = n.actionable && !n.resolvedAt;
            const isBusy = busyId === n.id;
            const matchedOffer = n.kind === "offer_requested" ? offerMap.get(n.refId) : undefined;
            const offerNeedsOption =
              n.kind === "offer_requested" &&
              (matchedOffer
                ? matchedOffer.kind === "draft_issue" ||
                  (matchedOffer.kind === "human_decision" &&
                    Array.isArray(matchedOffer.payload.options) &&
                    matchedOffer.payload.options.length > 0)
                : n.meta?.offerKind === "draft_issue" || n.meta?.offerKind === "human_decision");

            return (
              <div
                key={n.id}
                className={`notif-item ${!n.readAt ? "unread" : ""} ${isActionable ? "actionable" : ""}`}
              >
                <div className={`notif-item-icon ${toneClass}`}>{icon}</div>
                <div className="notif-item-content">
                  <button
                    type="button"
                    className="notif-item-main"
                    onClick={() => openItem(n)}
                  >
                    <div className="notif-item-top">
                      <span className="notif-item-title">{n.title}</span>
                      <span className="notif-item-meta">
                        {n.channelId && mutedSet.has(n.channelId) && (
                          <span title="该会话已静音" className="notif-muted-flag">
                            <IconBellOff size={11} />
                          </span>
                        )}
                        <span className="notif-item-time">{formatRelativeTime(n.createdAt)}</span>
                        {!n.readAt && <span className="notif-unread-dot" aria-label="未读" />}
                      </span>
                    </div>
                    {n.body && <div className="notif-item-body">{n.body}</div>}
                  </button>

                  {isActionable && n.kind === "approval_requested" && (!ownsSession(n.channelId) || n.meta.question === true || n.body === "AskUserQuestion" ? (
                    <div className="notif-item-actions"><button type="button" className="btn xs" onClick={() => openItem(n)}>去回答</button></div>
                  ) : (
                    <div className="notif-item-actions">
                      <button
                        type="button"
                        className="btn primary xs"
                        disabled={isBusy}
                        onClick={() => void handleApprovalDecision(n, "allow")}
                      >
                        允许
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={isBusy}
                        onClick={() => void handleApprovalDecision(n, "deny")}
                      >
                        拒绝
                      </button>
                    </div>
                  ))}

                  {isActionable && n.kind === "offer_requested" && (
                    <div className="notif-item-actions">
                      {offerNeedsOption ? (
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => openItem(n)}
                        >
                          查看
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn primary xs"
                            disabled={isBusy}
                            onClick={() => void handleOfferDecision(n, "accept")}
                          >
                            接受
                          </button>
                          <button
                            type="button"
                            className="btn xs"
                            disabled={isBusy}
                            onClick={() => void handleOfferDecision(n, "reject")}
                          >
                            拒绝
                          </button>
                        </>
                      )}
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
