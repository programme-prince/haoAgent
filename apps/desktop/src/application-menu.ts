import { app, MenuItem, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { resolveUiLocale, type ResolvedUiLocale, type UiLocalePref } from "@haoagent/shared";

let currentLocale: ResolvedUiLocale | null = null;

/** app.getLocale() is only reliable after Electron's `ready` event; resolve lazily. */
function resolveSystemLocale(): ResolvedUiLocale {
  try {
    return resolveUiLocale("system", app.getLocale());
  } catch {
    return resolveUiLocale("system", "");
  }
}

export function getDesktopLocale(): ResolvedUiLocale {
  if (!currentLocale) currentLocale = resolveSystemLocale();
  return currentLocale;
}

export function setDesktopLocale(prefOrLocale: UiLocalePref | string): ResolvedUiLocale {
  const next =
    prefOrLocale === "zh-CN" || prefOrLocale === "en-US"
      ? prefOrLocale
      : resolveSystemLocale();
  currentLocale = next;
  const maximizeItem = commands.get("toggleMaximize");
  if (maximizeItem) {
    maximizeItem.label = next === "en-US" ? "Maximize / Restore" : "最大化 / 还原";
  }
  return next;
}

export function getEditContextMenuLabels(locale: ResolvedUiLocale = getDesktopLocale()) {
  if (locale === "en-US") {
    return {
      cut: "Cut",
      copy: "Copy",
      paste: "Paste",
      selectAll: "Select All",
    };
  }
  return {
    cut: "剪切",
    copy: "复制",
    paste: "粘贴",
    selectAll: "全选",
  };
}

const roles: NonNullable<MenuItemConstructorOptions["role"]>[] = [
  "quit", "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll",
  "reload", "forceReload", "toggleDevTools", "resetZoom", "zoomIn", "zoomOut",
  "togglefullscreen", "minimize", "close", "about",
];
const commands = new Map<string, MenuItem>(roles.map((role) => [role, new MenuItem({ role })]));
commands.set("toggleMaximize", new MenuItem({
  label: "最大化 / 还原",
  click: (_item, window) => {
    if (window?.isMaximized()) window.unmaximize();
    else window?.maximize();
  },
}));
export function registerApplicationMenu(window: BrowserWindow, entryUrl: string, requestRelaunch: () => void): void {
  const maximizeItem = commands.get("toggleMaximize");
  if (maximizeItem) {
    maximizeItem.label = getDesktopLocale() === "en-US" ? "Maximize / Restore" : "最大化 / 还原";
  }
  window.webContents.ipc.handle("haoagent:menu-command", (event, command: unknown) => {
    // Only the configured app's main frame can dispatch these fixed menu commands.
    if (event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== entryUrl) return;
    if (typeof command !== "string") return;
    if (command === "relaunch") return requestRelaunch();
    const entry = commands.get(command);
    if (entry?.enabled) entry.click({}, window, window.webContents);
  });
  window.webContents.ipc.handle("haoagent:set-locale", (event, locale: unknown) => {
    if (event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== entryUrl) return getDesktopLocale();
    if (locale !== "system" && locale !== "zh-CN" && locale !== "en-US") return getDesktopLocale();
    return setDesktopLocale(locale);
  });
}

export function configureAboutPanel(): void {
  app.setAboutPanelOptions({ applicationName: "haoAgent", applicationVersion: app.getVersion() });
}
