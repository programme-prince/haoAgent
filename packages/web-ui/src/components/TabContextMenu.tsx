import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconArrowLeft,
  IconArrowRight,
  IconClose,
  IconCopy,
  IconPin,
  IconRotateCcw,
  IconXCircle,
} from "../icons.js";

export type TabContextTarget =
  | { kind: "terminal"; tabKey: string; tabId: string; pinned: boolean; index: number }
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
  onCopyFilePath: (relPath: string) => void;
}) {
  const { t } = useTranslation("inspector");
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
        label: t("tabContextMenu.reopen"),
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
            ? t("tabContextMenu.closeOthersCount", { count: props.closableOtherCount })
            : t("tabContextMenu.closeOthers"),
        icon: <IconXCircle size={14} />,
        disabled: props.closableOtherCount === 0,
        onClick: () => props.onCloseOtherTabs(),
      },
      {
        key: "close-all",
        label:
          props.closableAllCount > 0
            ? t("tabContextMenu.closeAllCount", { count: props.closableAllCount })
            : t("tabContextMenu.closeAll"),
        icon: <IconClose size={14} />,
        danger: props.closableAllCount > 0,
        disabled: props.closableAllCount === 0,
        onClick: props.onCloseAllTabs,
      }
    );
  } else {
    rows.push({
      key: "toggle-pin",
      label: target.pinned ? t("tabContextMenu.unpin") : t("tabContextMenu.pin"),
      icon: <IconPin size={14} />,
      onClick: () => props.onTogglePinTab(target.tabKey),
    });

    if (target.kind === "file" && target.isPreview) {
      rows.push({
        key: "keep-preview",
        label: t("tabContextMenu.keepPreview"),
        icon: <IconPin size={14} />,
        onClick: () => props.onKeepPreviewFileTab(target.tabId),
      });
    }

    rows.push(
      { type: "divider", key: "div-close-1" },
      {
        key: "close-self",
        label: t("tabContextMenu.closeTab"),
        shortcut: t("tabContextMenu.middleClick"),
        icon: <IconClose size={14} />,
        onClick: () => props.onCloseTab(target),
      },
      {
        key: "close-others",
        label:
          props.closableOtherCount > 0
            ? t("tabContextMenu.closeOthersCount", { count: props.closableOtherCount })
            : t("tabContextMenu.closeOthers"),
        icon: <IconXCircle size={14} />,
        disabled: props.closableOtherCount === 0,
        onClick: () => props.onCloseOtherTabs(target.tabKey),
      },
      {
        key: "close-left",
        label:
          props.closableLeftCount > 0
            ? t("tabContextMenu.closeLeftCount", { count: props.closableLeftCount })
            : t("tabContextMenu.closeLeft"),
        icon: <IconArrowLeft size={14} />,
        disabled: props.closableLeftCount === 0,
        onClick: () => props.onCloseLeftTabs(target.tabKey),
      },
      {
        key: "close-right",
        label:
          props.closableRightCount > 0
            ? t("tabContextMenu.closeRightCount", { count: props.closableRightCount })
            : t("tabContextMenu.closeRight"),
        icon: <IconArrowRight size={14} />,
        disabled: props.closableRightCount === 0,
        onClick: () => props.onCloseRightTabs(target.tabKey),
      },
      {
        key: "close-all",
        label:
          props.closableAllCount > 0
            ? t("tabContextMenu.closeAllCount", { count: props.closableAllCount })
            : t("tabContextMenu.closeAll"),
        icon: <IconClose size={14} />,
        danger: props.closableAllCount > 0,
        disabled: props.closableAllCount === 0,
        onClick: props.onCloseAllTabs,
      },
      { type: "divider", key: "div-history" },
      {
        key: "reopen",
        label: t("tabContextMenu.reopen"),
        shortcut: "Ctrl+Shift+T",
        icon: <IconRotateCcw size={14} />,
        disabled: !props.hasClosedHistory,
        onClick: props.onReopenClosedTab,
      }
    );

    if (target.kind === "file") {
      rows.push(
        { type: "divider", key: "div-file-util" },
        {
          key: "copy-file-path",
          label: t("tabContextMenu.copyFilePath"),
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
      aria-label={t("tabContextMenu.menuAria")}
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
