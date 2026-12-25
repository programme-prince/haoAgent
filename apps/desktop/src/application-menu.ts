import { app, MenuItem, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { resolveUiLocale, type ResolvedUiLocale, type UiLocalePref } from "@haoagent/shared";
import { dt, setActiveDesktopLocale } from "./desktop-locale.js";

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
  if (!currentLocale) {
    currentLocale = resolveSystemLocale();
    setActiveDesktopLocale(currentLocale);
  }
  return currentLocale;
}

export function setDesktopLocale(prefOrLocale: UiLocalePref | string): ResolvedUiLocale {
  const next =
    prefOrLocale === "zh-CN" || prefOrLocale === "en-US"
      ? prefOrLocale
      : resolveSystemLocale();
  currentLocale = next;
  setActiveDesktopLocale(next);
  const maximizeItem = commands.get("toggleMaximize");
  if (maximizeItem) {
    maximizeItem.label = dt(next, "menu.toggleMaximize");
  }
  return next;
}

export function getEditContextMenuLabels(locale: ResolvedUiLocale = getDesktopLocale()) {
  return {
    cut: dt(locale, "menu.edit.cut"),
    copy: dt(locale, "menu.edit.copy"),
    paste: dt(locale, "menu.edit.paste"),
    selectAll: dt(locale, "menu.edit.selectAll"),
  };
}

const roles: NonNullable<MenuItemConstructorOptions["role"]>[] = [
  "quit", "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll",
  "reload", "forceReload", "toggleDevTools", "resetZoom", "zoomIn", "zoomOut",
  "togglefullscreen", "minimize", "close", "about",
];
const commands = new Map<string, MenuItem>(roles.map((role) => [role, new MenuItem({ role })]));
commands.set("toggleMaximize", new MenuItem({
  label: dt(getDesktopLocale(), "menu.toggleMaximize"),
  click: (_item, window) => {
    if (window?.isMaximized()) window.unmaximize();
    else window?.maximize();
  },
}));
export function registerApplicationMenu(window: BrowserWindow, entryUrl: string, requestRelaunch: () => void): void {
  const maximizeItem = commands.get("toggleMaximize");
  if (maximizeItem) {
    maximizeItem.label = dt(getDesktopLocale(), "menu.toggleMaximize");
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
