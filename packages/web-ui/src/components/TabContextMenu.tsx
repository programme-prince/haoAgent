import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChannelRecord } from "@haoagent/shared";
import {
  IconArrowLeft,
  IconArrowRight,
  IconClose,
  IconCopy,
  IconCrosshair,
  IconPin,
  IconRefresh,
  IconRotateCcw,
  IconXCircle,
} from "../icons.js";

export type TabContextTarget =
  | { kind: "terminal"; tabKey: string; tabId: string; pinned: boolean; index: number }
  | {
      kind: "channel";
      tabKey: string;
      channel: ChannelRecord;
      title: string;
      pinned: boolean;
      index: number;
    }
  | {
      kind: "file";
      tabKey: string;
      tabId: string;
      fileName: string;
      relPath: string;
      isPreview: boolean;
      pinned: boolean;
      index: number;
    }
  | {
      kind: "strip";
    };

export interface TabContextMenuState {
  x: number;
  y: number;
  target: TabContextTarget;
}

interface MenuEntry {
  key: string;
  label: string;
  shortcut?: string;
  icon: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
}

type MenuRow = MenuEntry | { type: "divider"; key: string };

export function TabContextMenu(props: {
  menu: TabContextMenuState | null;
  closableOtherCount: number;
  closableLeftCount: number;
  closableRightCount: number;
  closableAllCount: number;
  hasClosedHistory: boolean;
  onClose: () => void;
  onTogglePinTab: (tabKey: string) => void;
  onKeepPreviewFileTab: (tabId: string) => void;
  onCloseTab: (target: Exclude<TabContextTarget, { kind: "strip" }>) => void;
  onCloseOtherTabs: (keepKey?: string) => void;
  onCloseLeftTabs: (targetKey: string) => void;
  onCloseRightTabs: (targetKey: string) => void;
  onCloseAllTabs: () => void;
  onReopenClosedTab: () => void;
  onRevealChannelInSidebar: (channel: ChannelRecord) => void;
  onCopyChannelPath: (channel: ChannelRecord) => void;
  onResetChannel: (channel: ChannelRecord, title: string) => void;
  onCopyFilePath: (relPath: string) => void;
}) {
  const { menu, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 224;
    const height = el?.offsetHeight ?? 300;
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
  const { target } = menu;

  if (target.kind === "strip") {
    rows.push(
      {
        key: "reopen",
        label: "重新打开关闭的标签页",
        shortcut: "Ctrl+Shift+T",
        icon: <IconRotateCcw size={14} />,
        disabled: !props.hasClosedHistory,
        onClick: props.onReopenClosedTab,
      },
      { type: "divider", key: "div-strip-1" },
      {
        key: "close-others-active",
        label:
          props.closableOtherCount > 0
            ? `关闭其他标签页 (${props.closableOtherCount})`
            : "关闭其他标签页",
        icon: <IconXCircle size={14} />,
        disabled: props.closableOtherCount === 0,
        onClick: () => props.onCloseOtherTabs(),
      },
      {
        key: "close-all",
        label:
          props.closableAllCount > 0
            ? `关闭全部标签页 (${props.closableAllCount})`
            : "关闭全部标签页",
        icon: <IconClose size={14} />,
        danger: props.closableAllCount > 0,
        disabled: props.closableAllCount === 0,
        onClick: props.onCloseAllTabs,
      }
    );
  } else {
    rows.push({
      key: "toggle-pin",
      label: target.pinned ? "取消固定标签页" : "固定标签页",
      icon: <IconPin size={14} />,
      onClick: () => props.onTogglePinTab(target.tabKey),
    });

    if (target.kind === "file" && target.isPreview) {
      rows.push({
        key: "keep-preview",
        label: "保持打开（退出预览）",
        icon: <IconPin size={14} />,
        onClick: () => props.onKeepPreviewFileTab(target.tabId),
      });
    }

    rows.push(
      { type: "divider", key: "div-close-1" },
      {
        key: "close-self",
        label: "关闭标签页",
        shortcut: "中键",
        icon: <IconClose size={14} />,
        onClick: () => props.onCloseTab(target),
      },
      {
        key: "close-others",
        label:
          props.closableOtherCount > 0
            ? `关闭其他标签页 (${props.closableOtherCount})`
            : "关闭其他标签页",
        icon: <IconXCircle size={14} />,
        disabled: props.closableOtherCount === 0,
        onClick: () => props.onCloseOtherTabs(target.tabKey),
      },
      {
        key: "close-left",
        label:
          props.closableLeftCount > 0
            ? `关闭左侧标签页 (${props.closableLeftCount})`
            : "关闭左侧标签页",
        icon: <IconArrowLeft size={14} />,
        disabled: props.closableLeftCount === 0,
        onClick: () => props.onCloseLeftTabs(target.tabKey),
      },
      {
        key: "close-right",
        label:
          props.closableRightCount > 0
            ? `关闭右侧标签页 (${props.closableRightCount})`
            : "关闭右侧标签页",
        icon: <IconArrowRight size={14} />,
        disabled: props.closableRightCount === 0,
        onClick: () => props.onCloseRightTabs(target.tabKey),
      },
      {
        key: "close-all",
        label:
          props.closableAllCount > 0
            ? `关闭全部标签页 (${props.closableAllCount})`
            : "关闭全部标签页",
        icon: <IconClose size={14} />,
        danger: props.closableAllCount > 0,
        disabled: props.closableAllCount === 0,
        onClick: props.onCloseAllTabs,
      },
      { type: "divider", key: "div-history" },
      {
        key: "reopen",
        label: "重新打开关闭的标签页",
        shortcut: "Ctrl+Shift+T",
        icon: <IconRotateCcw size={14} />,
        disabled: !props.hasClosedHistory,
        onClick: props.onReopenClosedTab,
      }
    );

    if (target.kind === "channel") {
      rows.push(
        { type: "divider", key: "div-channel-util" },
        {
          key: "reveal-sidebar",
          label: "在侧边栏中定位",
          icon: <IconCrosshair size={14} />,
          onClick: () => props.onRevealChannelInSidebar(target.channel),
        },
        {
          key: "copy-path",
          label: "复制工作区路径",
          icon: <IconCopy size={14} />,
          onClick: () => props.onCopyChannelPath(target.channel),
        },
        {
          key: "reset-context",
          label: "重置会话上下文",
          icon: <IconRefresh size={14} />,
          onClick: () => props.onResetChannel(target.channel, target.title),
        }
      );
    } else if (target.kind === "file") {
      rows.push(
        { type: "divider", key: "div-file-util" },
        {
          key: "copy-file-path",
          label: "复制文件路径",
          icon: <IconCopy size={14} />,
          onClick: () => props.onCopyFilePath(target.relPath),
        }
      );
    }
  }

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="标签页菜单"
      className="sidebar-context-menu tab-context-menu"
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
            {row.shortcut && <span className="tab-context-shortcut">{row.shortcut}</span>}
          </button>
        )
      )}
    </div>
  );
}
