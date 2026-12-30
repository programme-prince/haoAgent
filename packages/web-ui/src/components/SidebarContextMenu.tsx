import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, ChannelRecord, InteractiveRuntimeType, ReorderDirection } from "@haoagent/shared";
import {
  IconArrowDown,
  IconArrowUp,
  IconBell,
  IconBellOff,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconFolder,
  IconGitFork,
  IconPause,
  IconPin,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrash,
  IconXCircle,
  RuntimeBrandIcon,
} from "../icons.js";

export type SidebarContextTarget =
  | {
      kind: "bot";
      bot: BotConfig;
      primary?: ChannelRecord;
      sessionsCount: number;
      collapsed: boolean;
    }
  | {
      kind: "session";
      channel: ChannelRecord;
      bot?: BotConfig;
    }
  | {
      kind: "group";
      channel: ChannelRecord;
    };

export interface SidebarContextMenuState {
  x: number;
  y: number;
  target: SidebarContextTarget;
}

interface MenuEntry {
  key: string;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

interface RuntimeChoice { type: InteractiveRuntimeType; label: string }
interface SessionAction {
  type: "session";
  key: string;
  label: string;
  create: (runtime: InteractiveRuntimeType) => void;
  disabled?: boolean;
}

type MenuRow = MenuEntry | SessionAction | { type: "divider"; key: string };

export function SidebarContextMenu(props: {
  menu: SidebarContextMenuState | null;
  onClose: () => void;
  onRenameBot: (bot: BotConfig) => void;
  onCreateChild: (botId: string, parentId: string, runtime: InteractiveRuntimeType) => void;
  onCreateSession: (bot: BotConfig, runtime: InteractiveRuntimeType) => void;
  onWorktree: (bot: BotConfig) => void;
  sessionRuntimes: RuntimeChoice[];
  childRuntimes?: RuntimeChoice[];
  childRuntimeHint?: string;
  creatingSession: boolean;
  onOpenBotSettings: (bot: BotConfig) => void;
  onToggleBotEnabled: (bot: BotConfig) => void;
  onToggleBotCollapsed: (bot: BotConfig) => void;
  onReorderBot?: (bot: BotConfig, direction: ReorderDirection) => void;
  canReorderBot?: (bot: BotConfig, direction: ReorderDirection) => boolean;
  onCopyBotPath: (bot: BotConfig) => void;
  onResetChannel: (channelId: string, label: string) => void;
  onDeleteBot: (bot: BotConfig) => void;
  onRenameChannel: (channel: ChannelRecord) => void;
  onCopyChannelPath: (channel: ChannelRecord) => void;
  onCopyChannelId?: (channel: ChannelRecord) => void;
  onDeleteChannel: (channel: ChannelRecord) => void;
  onArchiveChannel: (channel: ChannelRecord) => void;
  onRestoreChannel: (channel: ChannelRecord) => void;
  mutedChannelIds?: string[];
  onToggleMuteChannel?: (channelId: string) => void;
  onTogglePinChannel?: (channel: ChannelRecord) => void;
  onCloseSessionView?: (channelId: string) => void;
}) {
  const { menu, onClose } = props;
  const { t } = useTranslation("common");
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  const [sub, setSub] = useState<{ key: string; left: number; top: number } | null>(null);
  const choicesRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  const choices = (key: string) => key === "child" && props.childRuntimes ? props.childRuntimes : props.sessionRuntimes;
  function openChoices(key: string, button: HTMLButtonElement, focus = false) {
    const box = button.getBoundingClientRect();
    const width = Math.min(168, window.innerWidth - 16);
    const height = Math.max(choices(key).length, 1) * 33 + 12;
    const left = box.right + width <= window.innerWidth - 8 ? box.right : Math.max(8, box.left - width);
    trigger.current = button;
    setSub({ key, left, top: Math.max(8, Math.min(box.top, window.innerHeight - height - 8)) });
    if (focus) requestAnimationFrame(() => choicesRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
  }

  useLayoutEffect(() => {
    setSub(null);
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 196;
    const height = el?.offsetHeight ?? 240;
    const margin = 8;
    const left = Math.max(margin, Math.min(menu.x, window.innerWidth - width - margin));
    const top = Math.max(margin, Math.min(menu.y, window.innerHeight - height - margin));
    setPos({ left, top });
    el?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const handleDismiss = () => onClose();

    document.addEventListener("mousedown", handleMouseDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("resize", handleDismiss);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("resize", handleDismiss);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const rows: MenuRow[] = [];
  const target = menu.target;
  const addChildActions = (botId: string, parentId: string) => {
    rows.push({ type: "session", key: "child", label: t("sidebar.newChildSession"),
      disabled: target.kind !== "group" && target.bot?.enabled === false,
      create: rt => props.onCreateChild(botId, parentId, rt) });
  };
  if (target.kind === "bot") {
    const { bot, sessionsCount, collapsed } = target;
    rows.push(
      {
        key: "rename",
        label: t("actions.rename"),
        icon: <IconEdit size={14} />,
        onClick: () => props.onRenameBot(bot),
      },
      {
        key: "new-session",
        type: "session",
        label: t("sidebar.newMainSession"),
        disabled: !bot.enabled,
        create: rt => props.onCreateSession(bot, rt),
      },
      ...(bot.enabled ? [{ key: "worktree", label: t("sidebar.newWorktreeSession"), icon: <IconGitFork size={14} />,
        onClick: () => props.onWorktree(bot) }] : []),
      {
        key: "settings",
        label: t("sidebar.botSettings"),
        icon: <IconSettings size={14} />,
        onClick: () => props.onOpenBotSettings(bot),
      },
      {
        key: "toggle-enabled",
        label: bot.enabled ? t("sidebar.pauseBot") : t("sidebar.resumeBot"),
        icon: bot.enabled ? <IconPause size={14} /> : <IconPlay size={14} />,
        onClick: () => props.onToggleBotEnabled(bot),
      },
      ...(!bot.isMaster && props.onReorderBot
        ? [
            {
              key: "move-bot-up",
              label: t("actions.moveUp"),
              icon: <IconArrowUp size={14} />,
              disabled: !(props.canReorderBot ? props.canReorderBot(bot, "up") : true),
              onClick: () => props.onReorderBot?.(bot, "up"),
            },
            {
              key: "move-bot-down",
              label: t("actions.moveDown"),
              icon: <IconArrowDown size={14} />,
              disabled: !(props.canReorderBot ? props.canReorderBot(bot, "down") : true),
              onClick: () => props.onReorderBot?.(bot, "down"),
            },
          ]
        : []),
      { type: "divider", key: "div-1" }
    );

    const primary = target.primary;
    if (primary) addChildActions(bot.id, primary.id);
    if (sessionsCount > 0) {
      rows.push({
        key: "toggle-sessions",
        label: collapsed
          ? t("sidebar.expandSessions", { count: sessionsCount })
          : t("sidebar.collapseSessions"),
        icon: collapsed ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />,
        onClick: () => props.onToggleBotCollapsed(bot),
      });
    }

    rows.push(
      {
        key: "copy-path",
        label: t("sidebar.copyPath"),
        icon: <IconCopy size={14} />,
        onClick: () => props.onCopyBotPath(bot),
      }
    );
    if (primary) {
      rows.push({
        key: "reset-main",
        label: t("sidebar.resetMainContext"),
        icon: <IconRefresh size={14} />,
        onClick: () => props.onResetChannel(primary.id, primary.name),
      });
      if (primary.id === `ch_dm_${bot.id}`) rows.push({
        key: "delete-home", label: t("sidebar.deleteDefaultMain"), icon: <IconTrash size={14} />, danger: true,
        onClick: () => props.onDeleteChannel(primary),
      });
    }
    rows.push(
      { type: "divider", key: "div-2" },
      {
        key: "delete-bot",
        label: t("sidebar.deleteBot"),
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => props.onDeleteBot(bot),
      }
    );
  } else if (target.kind === "session") {
    const { channel } = target;
    const isHomeSession = channel.id === `ch_dm_${channel.memberBotIds[0]}`;
    if (!channel.archived && props.onCloseSessionView) {
      rows.push({
        key: "close-session-view",
        label: t("sidebar.closeSessionView"),
        icon: <IconXCircle size={14} />,
        onClick: () => props.onCloseSessionView?.(channel.id),
      });
    }
    if (!channel.archived && (channel.session?.primary || isHomeSession)) {
      addChildActions(channel.memberBotIds[0], channel.id);
    }
    if (!channel.archived && props.onTogglePinChannel) {
      rows.push({
        key: "toggle-pin-session",
        label: channel.pinnedAt ? t("sidebar.unpin") : t("sidebar.pinSession"),
        icon: <IconPin size={14} />,
        onClick: () => props.onTogglePinChannel?.(channel),
      });
    }
    if (!isHomeSession && !channel.archived) {
      rows.push({
        key: "rename-session",
        label: t("sidebar.renameSession"),
        icon: <IconEdit size={14} />,
        onClick: () => props.onRenameChannel(channel),
      });
    }
    if (props.onCopyChannelId) {
      rows.push({
        key: "copy-session-id",
        label: t("sidebar.copySessionId"),
        icon: <IconCopy size={14} />,
        onClick: () => props.onCopyChannelId?.(channel),
      });
    }
    if (!channel.archived) rows.push({
      key: "reset-session",
      label: isHomeSession ? t("sidebar.resetDefaultMainContext") : t("sidebar.resetSessionContext"),
      icon: <IconRefresh size={14} />,
      onClick: () =>
        props.onResetChannel(
          channel.id,
          isHomeSession ? target.bot?.name || channel.name : channel.name
        ),
    });
    if (!channel.archived && props.onToggleMuteChannel) {
      const isMuted = props.mutedChannelIds?.includes(channel.id) ?? false;
      rows.push({
        key: "toggle-mute-session",
        label: isMuted ? t("sidebar.unmuteNotifications") : t("sidebar.muteNotifications"),
        icon: isMuted ? <IconBell size={14} /> : <IconBellOff size={14} />,
        onClick: () => props.onToggleMuteChannel?.(channel.id),
      });
    }
    if (!isHomeSession) {
      rows.push({
        key: channel.archived ? "restore-session" : "archive-session",
        label: channel.archived ? t("sidebar.restoreSession") : t("sidebar.archiveSession"),
        icon: <IconFolder size={14} />,
        onClick: () => channel.archived
          ? props.onRestoreChannel(channel)
          : props.onArchiveChannel(channel),
      });
    }
    rows.push(
      { type: "divider", key: "div-1" },
      {
        key: "delete-session",
        label: isHomeSession ? t("sidebar.deleteDefaultMain") : t("sidebar.deleteSession"),
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => props.onDeleteChannel(channel),
      }
    );
  } else {
    const { channel } = target;
    rows.push(
      ...(!channel.archived && props.onTogglePinChannel
        ? [
            {
              key: "toggle-pin-group",
              label: channel.pinnedAt ? t("sidebar.unpin") : t("sidebar.pinGroup"),
              icon: <IconPin size={14} />,
              onClick: () => props.onTogglePinChannel?.(channel),
            },
          ]
        : []),
      ...(!channel.archived
        ? [
            {
              key: "rename-group",
              label: t("sidebar.renameGroup"),
              icon: <IconEdit size={14} />,
              onClick: () => props.onRenameChannel(channel),
            },
            {
              key: "copy-group-path",
              label: t("sidebar.copyPath"),
              icon: <IconCopy size={14} />,
              onClick: () => props.onCopyChannelPath(channel),
            },
            ...(props.onCopyChannelId
              ? [
                  {
                    key: "copy-group-id",
                    label: t("sidebar.copySessionId"),
                    icon: <IconCopy size={14} />,
                    onClick: () => props.onCopyChannelId?.(channel),
                  },
                ]
              : []),
            {
              key: "reset-group",
              label: t("sidebar.resetGroupContext"),
              icon: <IconRefresh size={14} />,
              onClick: () => props.onResetChannel(channel.id, channel.name),
            },
            ...(props.onToggleMuteChannel
              ? [
                  {
                    key: "toggle-mute-group",
                    label: props.mutedChannelIds?.includes(channel.id) ? t("sidebar.unmuteNotifications") : t("sidebar.muteNotifications"),
                    icon: props.mutedChannelIds?.includes(channel.id) ? (
                      <IconBell size={14} />
                    ) : (
                      <IconBellOff size={14} />
                    ),
                    onClick: () => props.onToggleMuteChannel?.(channel.id),
                  },
                ]
              : []),
          ]
        : []),
      ...(channel.archived && props.onCopyChannelId
        ? [
            {
              key: "copy-group-id",
              label: t("sidebar.copySessionId"),
              icon: <IconCopy size={14} />,
              onClick: () => props.onCopyChannelId?.(channel),
            },
          ]
        : []),
      {
        key: channel.archived ? "restore-group" : "archive-group",
        label: channel.archived ? t("sidebar.restoreGroup") : t("sidebar.archiveGroup"),
        icon: <IconFolder size={14} />,
        onClick: () =>
          channel.archived
            ? props.onRestoreChannel(channel)
            : props.onArchiveChannel(channel),
      },
      { type: "divider", key: "div-1" },
      {
        key: "delete-group",
        label: t("sidebar.deleteGroup"),
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => props.onDeleteChannel(channel),
      }
    );
  }

  return (
    <div
      ref={menuRef}
      role="menu"
      className="sidebar-context-menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={e => {
        if (sub && (e.key === "Escape" || e.key === "ArrowLeft")) {
          e.stopPropagation();
          e.preventDefault();
          setSub(null);
          trigger.current?.focus();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const current = e.target as HTMLElement;
          const group = current.closest('[role="menu"]');
          const items = Array.from(group?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
            .filter(item => item.closest('[role="menu"]') === group);
          const next = items.indexOf(current as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
          items[(next + items.length) % items.length]?.focus();
        }
      }}
    >
      {rows.map((row) =>
        "type" in row && row.type === "session" ? (
          <div key={row.key}
            onMouseLeave={() => setSub(null)}
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setSub(null); }}>
            <button type="button" role="menuitem" className="sidebar-context-item"
              aria-haspopup="menu" aria-expanded={sub?.key === row.key}
              disabled={props.creatingSession || row.disabled}
              onMouseEnter={e => openChoices(row.key, e.currentTarget)}
              onClick={e => openChoices(row.key, e.currentTarget, true)}
              onKeyDown={e => {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  openChoices(row.key, e.currentTarget, true);
                }
              }}>
              <span className="sidebar-context-icon"><IconPlus size={14} /></span>
              <span className="sidebar-context-label">{row.label}</span>
              <IconChevronRight size={12} />
            </button>
            {sub?.key === row.key && <div className="sidebar-context-menu session-runtime-menu"
              role="menu" aria-label={row.label} ref={choicesRef} style={{ left: sub.left, top: sub.top }}>
              {choices(row.key).length ? choices(row.key).map(rt =>
                <button type="button" role="menuitem" className="sidebar-context-item" key={rt.type}
                  onClick={() => { onClose(); row.create(rt.type); }}>
                  <RuntimeBrandIcon type={rt.type} size={16} />{rt.label}
                </button>
              ) : <span className="session-runtime-empty">{row.key === "child" && props.childRuntimes ? props.childRuntimeHint : t("sidebar.noAvailableAgent")}</span>}
            </div>}
          </div>
        ) : "type" in row ? (
          <div key={row.key} className="sidebar-context-divider" />
        ) : (
          <button
            key={row.key}
            type="button"
            role="menuitem"
            disabled={row.disabled}
            className={`sidebar-context-item ${row.danger ? "danger" : ""}`}
            onClick={() => {
              if (row.disabled) return;
              onClose();
              row.onClick();
            }}
          >
            <span className="sidebar-context-icon">{row.icon}</span>
            <span className="sidebar-context-label">{row.label}</span>
          </button>
        )
      )}
    </div>
  );
}
