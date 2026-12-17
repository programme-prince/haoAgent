import { useEffect, useRef, useState } from "react";
import { IconChevronRight, IconMoreHorizontal } from "../icons.js";

declare global {
  interface Window {
    readonly __HAOAGENT_RUN_MENU_COMMAND__?: (command: string) => Promise<void>;
  }
}

type Action = { label: string; command: string; edit?: boolean } | { label: string; run: () => void };

export function ApplicationMenu({ onCommands, onCreateBot, onCreateGroup, onToggleSidebar, onToggleInspector }: {
  onCommands: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onToggleSidebar: () => void;
  onToggleInspector?: () => void;
}) {
  const popover = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLElement | null>(null);
  const [openGroup, setOpenGroup] = useState("");
  const runNativeCommand = window.__HAOAGENT_RUN_MENU_COMMAND__;

  useEffect(() => {
    const rememberEditor = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches("input, textarea, [contenteditable=true]")) {
        editor.current = event.target;
      }
    };
    document.addEventListener("focusin", rememberEditor);
    return () => document.removeEventListener("focusin", rememberEditor);
  }, []);

  const groups: { label: string; actions: Action[] }[] = [
    { label: "文件", actions: [
      { label: "新建 Bot", run: onCreateBot },
      { label: "新建协作群聊", run: onCreateGroup },
      { label: "退出 haoAgent", command: "quit" },
    ] },
    { label: "编辑", actions: [
      { label: "撤销", command: "undo", edit: true },
      { label: "重做", command: "redo", edit: true },
      { label: "剪切", command: "cut", edit: true },
      { label: "复制", command: "copy", edit: true },
      { label: "粘贴", command: "paste", edit: true },
      { label: "粘贴并匹配样式", command: "pasteAndMatchStyle", edit: true },
      { label: "全选", command: "selectAll", edit: true },
    ] },
    { label: "查看", actions: [
      { label: "命令面板", run: onCommands },
      { label: "切换左侧栏", run: onToggleSidebar },
      ...(onToggleInspector ? [{ label: "切换右侧检查器", run: onToggleInspector }] : []),
      { label: "刷新", command: "reload" },
      { label: "强制刷新", command: "forceReload" },
      { label: "实际大小", command: "resetZoom" },
      { label: "放大", command: "zoomIn" },
      { label: "缩小", command: "zoomOut" },
      { label: "切换全屏", command: "togglefullscreen" },
      { label: "开发者工具", command: "toggleDevTools" },
    ] },
    { label: "窗口", actions: [
      { label: "最小化", command: "minimize" },
      { label: "最大化 / 还原", command: "toggleMaximize" },
      { label: "关闭窗口", command: "close" },
    ] },
    { label: "帮助", actions: [{ label: "关于 haoAgent", command: "about" }] },
  ];

  const activate = (action: Action) => {
    popover.current?.hidePopover();
    if ("run" in action) {
      action.run();
    } else {
      if (action.edit && editor.current?.isConnected) editor.current.focus({ preventScroll: true });
      void runNativeCommand?.(action.command);
    }
  };

  return (
    <>
      <button className="chrome-button" popoverTarget="app-menu" aria-label="应用菜单" title="应用菜单">
        <IconMoreHorizontal size={16} />
      </button>
      <div
        ref={popover}
        className="app-menu"
        id="app-menu"
        popover="auto"
        role="group"
        aria-label="应用菜单"
        onToggle={(event) => { if (!event.currentTarget.matches(":popover-open")) setOpenGroup(""); }}
      >
        {groups.map(({ label, actions }, index) => {
          const available = actions.filter((action) => "run" in action || runNativeCommand);
          if (!available.length) return null;
          const id = "app-submenu-" + index;
          const open = openGroup === label;
          return (
            <div className="app-menu-group" key={label} onPointerEnter={() => setOpenGroup(label)}>
              <button
                aria-expanded={open}
                aria-controls={id}
                onClick={() => setOpenGroup(label)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowRight") return;
                  event.preventDefault();
                  setOpenGroup(label);
                  requestAnimationFrame(() => document.getElementById(id)?.querySelector("button")?.focus());
                }}
              >
                {label} <IconChevronRight size={14} />
              </button>
              <div
                className="app-submenu"
                id={id}
                role="group"
                aria-label={label}
                hidden={!open}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft") return;
                  event.preventDefault();
                  const groupButton = event.currentTarget.previousElementSibling;
                  if (groupButton instanceof HTMLButtonElement) groupButton.focus();
                  setOpenGroup("");
                }}
              >
                {available.map((action) => (
                  <button key={action.label} onClick={() => activate(action)}>{action.label}</button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
