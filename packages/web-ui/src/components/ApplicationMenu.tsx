import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronRight, IconMoreHorizontal } from "../icons.js";

declare global {
  interface Window {
    readonly __HAOAGENT_RUN_MENU_COMMAND__?: (command: string) => Promise<void>;
  }
}

type Action = { key: string; label: string; command: string; edit?: boolean } | { key: string; label: string; run: () => void };

export function ApplicationMenu({ onCommands, onCreateBot, onCreateGroup, onToggleSidebar, onToggleInspector, onOpenOnboarding }: {
  onCommands: () => void;
  onCreateBot: () => void;
  onCreateGroup: () => void;
  onToggleSidebar: () => void;
  onToggleInspector?: () => void;
  onOpenOnboarding?: () => void;
}) {
  const { t } = useTranslation("menu");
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

  const groups: { key: string; label: string; actions: Action[] }[] = [
    { key: "file", label: t("appMenu.groups.file"), actions: [
      { key: "newBot", label: t("appMenu.actions.newBot"), run: onCreateBot },
      { key: "newGroup", label: t("appMenu.actions.newGroup"), run: onCreateGroup },
      { key: "quit", label: t("appMenu.actions.quit"), command: "quit" },
    ] },
    { key: "edit", label: t("appMenu.groups.edit"), actions: [
      { key: "undo", label: t("appMenu.actions.undo"), command: "undo", edit: true },
      { key: "redo", label: t("appMenu.actions.redo"), command: "redo", edit: true },
      { key: "cut", label: t("appMenu.actions.cut"), command: "cut", edit: true },
      { key: "copy", label: t("appMenu.actions.copy"), command: "copy", edit: true },
      { key: "paste", label: t("appMenu.actions.paste"), command: "paste", edit: true },
      { key: "pasteAndMatchStyle", label: t("appMenu.actions.pasteAndMatchStyle"), command: "pasteAndMatchStyle", edit: true },
      { key: "selectAll", label: t("appMenu.actions.selectAll"), command: "selectAll", edit: true },
    ] },
    { key: "view", label: t("appMenu.groups.view"), actions: [
      { key: "commandPalette", label: t("appMenu.actions.commandPalette"), run: onCommands },
      { key: "toggleSidebar", label: t("appMenu.actions.toggleSidebar"), run: onToggleSidebar },
      ...(onToggleInspector ? [{ key: "toggleInspector", label: t("appMenu.actions.toggleInspector"), run: onToggleInspector }] : []),
      { key: "reload", label: t("appMenu.actions.reload"), command: "reload" },
      { key: "forceReload", label: t("appMenu.actions.forceReload"), command: "forceReload" },
      { key: "resetZoom", label: t("appMenu.actions.resetZoom"), command: "resetZoom" },
      { key: "zoomIn", label: t("appMenu.actions.zoomIn"), command: "zoomIn" },
      { key: "zoomOut", label: t("appMenu.actions.zoomOut"), command: "zoomOut" },
      { key: "toggleFullscreen", label: t("appMenu.actions.toggleFullscreen"), command: "togglefullscreen" },
      { key: "toggleDevTools", label: t("appMenu.actions.toggleDevTools"), command: "toggleDevTools" },
    ] },
    { key: "window", label: t("appMenu.groups.window"), actions: [
      { key: "minimize", label: t("appMenu.actions.minimize"), command: "minimize" },
      { key: "toggleMaximize", label: t("appMenu.actions.toggleMaximize"), command: "toggleMaximize" },
      { key: "closeWindow", label: t("appMenu.actions.closeWindow"), command: "close" },
    ] },
    { key: "help", label: t("appMenu.groups.help"), actions: [
      ...(onOpenOnboarding ? [{ key: "onboarding", label: t("appMenu.actions.onboarding"), run: onOpenOnboarding }] : []),
      { key: "about", label: t("appMenu.actions.about"), command: "about" },
    ] },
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
      <button className="chrome-button" popoverTarget="app-menu" aria-label={t("appMenu.ariaLabel")} title={t("appMenu.ariaLabel")}>
        <IconMoreHorizontal size={16} />
      </button>
      <div
        ref={popover}
        className="app-menu"
        id="app-menu"
        popover="auto"
        role="group"
        aria-label={t("appMenu.ariaLabel")}
        onToggle={(event) => { if (!event.currentTarget.matches(":popover-open")) setOpenGroup(""); }}
      >
        {groups.map(({ key, label, actions }, index) => {
          const available = actions.filter((action) => "run" in action || runNativeCommand);
          if (!available.length) return null;
          const id = "app-submenu-" + index;
          const open = openGroup === key;
          return (
            <div className="app-menu-group" key={key} onPointerEnter={() => setOpenGroup(key)}>
              <button
                aria-expanded={open}
                aria-controls={id}
                onClick={() => setOpenGroup(key)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowRight") return;
                  event.preventDefault();
                  setOpenGroup(key);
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
                  <button key={action.key} onClick={() => activate(action)}>{action.label}</button>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
