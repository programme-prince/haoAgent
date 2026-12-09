import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotConfig, ChannelRecord } from "@haoagent/shared";
import {
  IconBell,
  IconBellOff,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconEdit,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrash,
} from "../icons.js";

export type SidebarContextTarget =
  | {
      kind: "bot";
      bot: BotConfig;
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
  onClick: () => void;
}

type MenuRow = MenuEntry | { type: "divider"; key: string };

export function SidebarContextMenu(props: {
  menu: SidebarContextMenuState | null;
  onClose: () => void;
  onRenameBot: (bot: BotConfig) => void;
  onCreateChild: (botId: string, parentId: string, runtime: "codex-app" | "claude-sdk") => void;
  onCreateSession: (bot: BotConfig) => void;
  onOpenBotSettings: (bot: BotConfig) => void;
  onToggleBotEnabled: (bot: BotConfig) => void;
  onToggleBotCollapsed: (bot: BotConfig) => void;
  onCopyBotPath: (bot: BotConfig) => void;
  onResetChannel: (channelId: string, label: string) => void;
  onDeleteBot: (bot: BotConfig) => void;
  onRenameChannel: (channel: ChannelRecord) => void;
  onCopyChannelPath: (channel: ChannelRecord) => void;
  onDeleteChannel: (channel: ChannelRecord) => void;
  mutedChannelIds?: string[];
  onToggleMuteChannel?: (channelId: string) => void;
}) {
  const { menu, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 196;
    const height = el?.offsetHeight ?? 240;
    const margin = 8;
    const left = Math.max(margin, Math.min(menu.x, window.innerWidth - width - margin));
    const top = Math.max(margin, Math.min(menu.y, window.innerHeight - height - margin));
    setPos({ left, top });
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
    for (const runtime of ["codex-app", "claude-sdk"] as const) {
      rows.push({ key: `child-${runtime}`, label: `新建${runtime === "codex-app" ? " Codex" : " Claude Code"} 分会话`,
        icon: <IconPlus size={14} />, onClick: () => props.onCreateChild(botId, parentId, runtime) });
    }
  };
  if (target.kind === "bot") {
    const { bot, sessionsCount, collapsed } = target;
    rows.push(
      {
        key: "rename",
        label: "重命名",
        icon: <IconEdit size={14} />,
        onClick: () => props.onRenameBot(bot),
      },
      {
        key: "new-session",
        label: "新建会话",
        icon: <IconPlus size={14} />,
        onClick: () => props.onCreateSession(bot),
      },
      {
        key: "settings",
        label: "Bot 设置...",
        icon: <IconSettings size={14} />,
        onClick: () => props.onOpenBotSettings(bot),
      },
      {
        key: "toggle-enabled",
        label: bot.enabled ? "暂停 Bot" : "恢复 Bot",
        icon: bot.enabled ? <IconPause size={14} /> : <IconPlay size={14} />,
        onClick: () => props.onToggleBotEnabled(bot),
      },
      { type: "divider", key: "div-1" }
    );

    addChildActions(bot.id, `ch_dm_${bot.id}`);
    if (sessionsCount > 0) {
      rows.push({
        key: "toggle-sessions",
        label: collapsed ? `展开会话 (${sessionsCount})` : "收起会话",
        icon: collapsed ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />,
        onClick: () => props.onToggleBotCollapsed(bot),
      });
    }

    rows.push(
      {
        key: "copy-path",
        label: "复制路径",
        icon: <IconCopy size={14} />,
        onClick: () => props.onCopyBotPath(bot),
      },
      {
        key: "reset-main",
        label: "重置主会话上下文",
        icon: <IconRefresh size={14} />,
        onClick: () => props.onResetChannel(`ch_dm_${bot.id}`, bot.name),
      },
      { type: "divider", key: "div-2" },
      {
        key: "delete-bot",
        label: "删除 Bot",
        icon: <IconTrash size={14} />,
        danger: true,
        onClick: () => props.onDeleteBot(bot),
      }
    );
  } else if (target.kind === "session") {
    const { channel } = target;
    const isHomeSession = channel.id === `ch_dm_${channel.memberBotIds[0]}`;
    if (channel.session?.primary || isHomeSession) {
      addChildActions(channel.memberBotIds[0], channel.id);
    }
    if (!isHomeSession) {
      rows.push({
        key: "rename-session",
        label: "重命名会话",
        icon: <IconEdit size={14} />,
        onClick: () => props.onRenameChannel(channel),
      });
    }
    rows.push({
      key: "reset-session",
      label: isHomeSession ? "重置默认主会话上下文" : "重置会话上下文",
      icon: <IconRefresh size={14} />,
      onClick: () =>
        props.onResetChannel(
          channel.id,
          isHomeSession ? target.bot?.name || channel.name : channel.name
        ),
    });
    if (props.onToggleMuteChannel) {
      const isMuted = props.mutedChannelIds?.includes(channel.id) ?? false;
      rows.push({
        key: "toggle-mute-session",
        label: isMuted ? "取消静音通知" : "静音通知",
        icon: isMuted ? <IconBell size={14} /> : <IconBellOff size={14} />,
        onClick: () => props.onToggleMuteChannel?.(channel.id),
      });
    }
    if (!isHomeSession) {
      rows.push(
        { type: "divider", key: "div-1" },
        {
          key: "delete-session",
          label: "删除会话",
          icon: <IconTrash size={14} />,
          danger: true,
          onClick: () => props.onDeleteChannel(channel),
        }
      );
    }
  } else {
    const { channel } = target;
    rows.push(
      {
        key: "rename-group",
        label: "重命名群聊",
        icon: <IconEdit size={14} />,
        onClick: () => props.onRenameChannel(channel),
      },
      {
        key: "copy-group-path",
        label: "复制路径",
        icon: <IconCopy size={14} />,
        onClick: () => props.onCopyChannelPath(channel),
      },
      {
        key: "reset-group",
        label: "重置群聊上下文",
        icon: <IconRefresh size={14} />,
        onClick: () => props.onResetChannel(channel.id, channel.name),
      },
      ...(props.onToggleMuteChannel
        ? [
            {
              key: "toggle-mute-group",
              label: props.mutedChannelIds?.includes(channel.id) ? "取消静音通知" : "静音通知",
              icon: props.mutedChannelIds?.includes(channel.id) ? (
                <IconBell size={14} />
              ) : (
                <IconBellOff size={14} />
              ),
              onClick: () => props.onToggleMuteChannel?.(channel.id),
            },
          ]
        : []),
      { type: "divider", key: "div-1" },
      {
        key: "delete-group",
        label: "删除群聊",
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
    >
      {rows.map((row) =>
        "type" in row ? (
          <div key={row.key} className="sidebar-context-divider" />
        ) : (
          <button
            key={row.key}
            type="button"
            role="menuitem"
            className={`sidebar-context-item ${row.danger ? "danger" : ""}`}
            onClick={() => {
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
