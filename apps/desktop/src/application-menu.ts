import { app, MenuItem, type BrowserWindow, type MenuItemConstructorOptions } from "electron";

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
commands.set("relaunch", new MenuItem({
  label: "重启 haoAgent",
  click: () => {
    app.relaunch();
    app.quit();
  },
}));

export function registerApplicationMenu(window: BrowserWindow, entryUrl: string): void {
  window.webContents.ipc.handle("haoagent:menu-command", (event, command: unknown) => {
    // Only the configured app's main frame can dispatch these fixed menu commands.
    if (event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== entryUrl) return;
    if (typeof command !== "string") return;
    const entry = commands.get(command);
    if (entry?.enabled) entry.click({}, window, window.webContents);
  });
}

export function configureAboutPanel(): void {
  app.setAboutPanelOptions({ applicationName: "haoAgent", applicationVersion: app.getVersion() });
}
