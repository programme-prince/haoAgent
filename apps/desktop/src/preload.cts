/// <reference lib="dom" />

import { contextBridge, ipcRenderer, webUtils } from "electron";

const daemonUrlArg = process.argv.find((arg) => arg.startsWith("--hao-daemon-url="));
const daemonUrlFromArg = (() => {
  if (!daemonUrlArg) return undefined;
  const raw = daemonUrlArg.slice("--hao-daemon-url=".length).trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
      return undefined;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
})();
const port = process.env.HAOAGENT_PORT || "18790";
const host = process.env.HAOAGENT_HOST || "127.0.0.1";
const apiBase = daemonUrlFromArg || `http://${host}:${port}`;

const isZh = () => (navigator.language || "zh-CN").toLowerCase().startsWith("zh");

contextBridge.exposeInMainWorld("__HAOAGENT_API__", apiBase);
contextBridge.exposeInMainWorld("__HAOAGENT_CHOOSE_PROJECT__", () => ipcRenderer.invoke("haoagent:choose-project"));
contextBridge.exposeInMainWorld("__HAOAGENT_REVEAL_FILE__", async (filePath: string) => {
  if (!navigator.userActivation.isActive) {
    throw new Error(isZh() ? "请点击文件名定位文件" : "Click a filename to reveal it");
  }
  return ipcRenderer.invoke("haoagent:reveal-file", filePath);
});
contextBridge.exposeInMainWorld("__HAOAGENT_OPEN_WORKSPACE__", async (dirPath: string) => {
  if (!navigator.userActivation.isActive) {
    throw new Error(isZh() ? "请通过点击按钮打开工作目录" : "Click a button to open the workspace folder");
  }
  return ipcRenderer.invoke("haoagent:open-workspace", dirPath);
});
contextBridge.exposeInMainWorld("__HAOAGENT_TRASH_FILE__", async (filePath: string) => {
  if (!navigator.userActivation.isActive) {
    throw new Error(isZh() ? "请通过点击按钮移入回收站" : "Click a button to move items to trash");
  }
  return ipcRenderer.invoke("haoagent:trash-file", filePath);
});
contextBridge.exposeInMainWorld("__HAOAGENT_OPEN_IN_EDITOR__", async (targetPath: string) => {
  if (!navigator.userActivation.isActive) {
    throw new Error(isZh() ? "请通过点击按钮在外部编辑器打开" : "Click a button to open in an external editor");
  }
  return ipcRenderer.invoke("haoagent:open-in-editor", targetPath);
});
// Streams a remote-host file to a user-chosen local path via the main process.
// The daemon capability token stays in the main process; the renderer only
// passes the download URL and the suggested file name.
contextBridge.exposeInMainWorld("__HAOAGENT_DOWNLOAD_REMOTE_FILE__", async (request: {
  url: string;
  defaultName: string;
}) => {
  if (!navigator.userActivation.isActive) {
    throw new Error(isZh() ? "请通过右键菜单下载远程文件" : "Use the context menu to download remote files");
  }
  return ipcRenderer.invoke("haoagent:download-remote-file", request);
});

// A presentation flag only. Window operations stay in the native overlay.
if (process.platform === "win32") {
  contextBridge.exposeInMainWorld("__HAOAGENT_WINDOWS_TITLEBAR__", true);
}

contextBridge.exposeInMainWorld("__HAOAGENT_RUN_MENU_COMMAND__", async (command: string) => {
  if (navigator.userActivation.isActive) await ipcRenderer.invoke("haoagent:menu-command", command);
});

contextBridge.exposeInMainWorld("__HAOAGENT_SET_LOCALE__", async (locale: "system" | "zh-CN" | "en-US") => {
  return ipcRenderer.invoke("haoagent:set-locale", locale);
});

contextBridge.exposeInMainWorld("__HAOAGENT_NOTIFY__", (payload: {
  title: string;
  body: string;
  channelId?: string;
  approvalId?: string;
  silent?: boolean;
}) => ipcRenderer.invoke("haoagent:notify", payload));

contextBridge.exposeInMainWorld("__HAOAGENT_SET_BADGE__", (count: number) =>
  ipcRenderer.invoke("haoagent:set-badge", count)
);

contextBridge.exposeInMainWorld("__HAOAGENT_BROWSER__", {
  supported: true,
  openExternal: async (url: string) => {
    if (!navigator.userActivation.isActive) {
      throw new Error(isZh() ? "请通过点击按钮打开外部链接" : "Click a button to open an external link");
    }
    return ipcRenderer.invoke("haoagent:browser-open-external", url);
  },
  openDevTools: (guestId: number) => ipcRenderer.invoke("haoagent:browser-open-devtools", guestId),
  recordingFrame: (guestId: number, url: string) =>
    ipcRenderer.invoke("haoagent:browser-recording-frame", guestId, url),
  capturePage: (guestId: number, rect?: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke("haoagent:browser-capture-page", { guestId, rect }),
  onShortcut: (cb: (data: { guestId: number; action: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { guestId: number; action: string }) => {
      cb(data);
    };
    ipcRenderer.on("haoagent:browser-shortcut", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-shortcut", handler);
    };
  },
  onNewTabRequest: (cb: (data: { guestId: number; url: string; background?: boolean }) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      data: { guestId: number; url: string; background?: boolean }
    ) => {
      cb(data);
    };
    ipcRenderer.on("haoagent:browser-new-tab", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-new-tab", handler);
    };
  },
  execAgentOp: (guestId: number, op: import("@haoagent/shared").BrowserAgentOpPayload) =>
    ipcRenderer.invoke("haoagent:browser-agent-op", { guestId, op }),
  detectImportProfiles: () => ipcRenderer.invoke("haoagent:browser-import-detect"),
  listImportCookieSites: (params: {
    browserId: import("@haoagent/shared").BrowserImportSourceId;
    profileDir: string;
  }) => ipcRenderer.invoke("haoagent:browser-import-list-sites", params),
  runBrowserImport: (req: import("@haoagent/shared").BrowserImportRunRequest) =>
    ipcRenderer.invoke("haoagent:browser-import-run", req),
  importCookieFile: (partition: string) =>
    ipcRenderer.invoke("haoagent:browser-import-cookie-file", partition),
  importPasswordCsv: () => ipcRenderer.invoke("haoagent:browser-import-password-csv"),
  listBrowserHistory: () => ipcRenderer.invoke("haoagent:browser-history-list"),
  saveBrowserHistory: (entries: import("@haoagent/shared").BrowserHistoryEntry[]) =>
    ipcRenderer.invoke("haoagent:browser-history-save", entries),
  listSavedPasswords: () => ipcRenderer.invoke("haoagent:browser-passwords-list"),
  deleteSavedPassword: (id: string) => ipcRenderer.invoke("haoagent:browser-passwords-delete", id),
  fillSavedPassword: (guestId: number, entryId: string) =>
    ipcRenderer.invoke("haoagent:browser-passwords-fill", { guestId, entryId }),
  onAutofillPrompt: (cb: (match: import("@haoagent/shared").BrowserAutofillMatch | null) => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      match: import("@haoagent/shared").BrowserAutofillMatch | null
    ) => cb(match);
    ipcRenderer.on("haoagent:browser-autofill-prompt", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-autofill-prompt", handler);
    };
  },
  updateShortcuts: (bindings: Record<string, string | null>) =>
    ipcRenderer.invoke("haoagent:browser-update-shortcuts", bindings),
  setIdentityMode: (mode: "clean" | "native") =>
    ipcRenderer.invoke("haoagent:browser-set-identity-mode", mode),
  setRequireBiometric: (enabled: boolean) =>
    ipcRenderer.invoke("haoagent:browser-set-require-biometric", enabled),
  setExtensionsEnabled: (enabled: boolean) =>
    ipcRenderer.invoke("haoagent:browser-set-extensions-enabled", enabled),
  clearCookies: (partition: string, scope: "all" | "google") =>
    ipcRenderer.invoke("haoagent:browser-clear-cookies", { partition, scope }),
  getBiometricStatus: () => ipcRenderer.invoke("haoagent:browser-biometric-status"),
  addSavedPassword: (entry: { origin: string; username: string; password: string }) =>
    ipcRenderer.invoke("haoagent:browser-passwords-add", entry),
  clearAllSavedPasswords: () => ipcRenderer.invoke("haoagent:browser-passwords-clear-all"),
  setSitePermissions: (
    rules: Array<{ partition: string; origin: string; permission: string; decision: "allow" | "deny" }>
  ) => ipcRenderer.invoke("haoagent:browser-set-site-permissions", rules),
  listExtensions: (partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-extensions-list", partition),
  loadUnpackedExtension: (partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-extensions-load-unpacked", partition),
  removeExtension: (extensionId: string, partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-extensions-remove", { extensionId, partition }),
  // Module B: Native Proxy Manager
  syncProxyConfig: (config: {
    global: import("@haoagent/shared").BrowserProxyRuleConfig;
    overrides: Record<string, import("@haoagent/shared").BrowserProxyRuleConfig>;
    remoteSocksPorts?: Record<string, number>;
  }) => ipcRenderer.invoke("haoagent:browser-proxy-sync", config),
  setProxyPassword: (partition: string, password: string) =>
    ipcRenderer.invoke("haoagent:browser-proxy-set-password", { partition, password }),
  clearProxyPassword: (partition: string) =>
    ipcRenderer.invoke("haoagent:browser-proxy-clear-password", partition),
  getProxySecretStatus: (partitions: string[]) =>
    ipcRenderer.invoke("haoagent:browser-proxy-secret-status", partitions),
  testProxy: (payload: {
    config: import("@haoagent/shared").BrowserProxyRuleConfig;
    partition?: string;
    passwordOverride?: string;
    testUrl?: string;
  }) => ipcRenderer.invoke("haoagent:browser-proxy-test", payload),
  onProxyAuthFailed: (cb: (event: import("@haoagent/shared").BrowserProxyAuthFailedEvent) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: import("@haoagent/shared").BrowserProxyAuthFailedEvent) => cb(data);
    ipcRenderer.on("haoagent:browser-proxy-auth-failed", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-proxy-auth-failed", handler);
    };
  },
  // Module E: Security Access Guard
  syncSecurityConfig: (config: {
    guard: import("@haoagent/shared").BrowserSecurityGuardConfig;
    protectedPorts?: number[];
    daemonPort?: number;
    relayPort?: number;
  }) => ipcRenderer.invoke("haoagent:browser-security-sync", config),
  listSecurityBlocks: (partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-security-blocks-list", partition),
  clearSecurityBlocks: (partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-security-blocks-clear", partition),
  allowSessionOrigin: (partition: string, origin: string) =>
    ipcRenderer.invoke("haoagent:browser-security-allow-origin", { partition, origin }),
  onSecurityBlock: (cb: (event: import("@haoagent/shared").BrowserSecurityBlockEvent) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: import("@haoagent/shared").BrowserSecurityBlockEvent) => cb(data);
    ipcRenderer.on("haoagent:browser-security-block", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-security-block", handler);
    };
  },
  // Module D: Native Download Manager
  syncDownloadPrefs: (prefs: import("@haoagent/shared").BrowserDownloadPreferences) =>
    ipcRenderer.invoke("haoagent:browser-downloads-sync-prefs", prefs),
  registerGuestChannel: (guestId: number, channelId: string, partition?: string) =>
    ipcRenderer.invoke("haoagent:browser-register-guest-channel", { guestId, channelId, partition }),
  listDownloads: () => ipcRenderer.invoke("haoagent:browser-downloads-list"),
  pauseDownload: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-pause", id),
  resumeDownload: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-resume", id),
  cancelDownload: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-cancel", id),
  approveDownload: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-approve", id),
  denyDownload: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-deny", id),
  clearCompletedDownloads: () => ipcRenderer.invoke("haoagent:browser-downloads-clear"),
  showDownloadInFolder: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-reveal", id),
  openDownloadedFile: (id: string) => ipcRenderer.invoke("haoagent:browser-downloads-open", id),
  chooseDownloadDir: () => ipcRenderer.invoke("haoagent:browser-downloads-choose-dir"),
  onDownloadUpdated: (cb: (record: import("@haoagent/shared").BrowserDownloadRecord) => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, data: import("@haoagent/shared").BrowserDownloadRecord) => cb(data);
    ipcRenderer.on("haoagent:browser-download-updated", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:browser-download-updated", handler);
    };
  },
  // Module A: Headless guest fallback
  execHeadlessOp: (payload: {
    channelId: string;
    spaceId?: string;
    partition?: string;
    op: import("@haoagent/shared").BrowserAgentOpPayload;
  }) => ipcRenderer.invoke("haoagent:browser-headless-op", payload),
});

contextBridge.exposeInMainWorld(
  "__HAOAGENT_ON_NOTIFICATION_CLICK__",
  (cb: (data: { channelId?: string; approvalId?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: { channelId?: string; approvalId?: string }) => {
      cb(data ?? {});
    };
    ipcRenderer.on("haoagent:notification-click", handler);
    return () => {
      ipcRenderer.removeListener("haoagent:notification-click", handler);
    };
  }
);

// Expose synchronous boot context on trusted main frames (packaged file:// or local dev http://).
// Detached session child windows never expose boot context and MUST NOT call sendSync here:
// they have no "haoagent:boot-init" handler on their webContents, so a sync IPC would block the
// preload forever and leave the window blank.
const isChildWindow = process.argv.includes("--hao-child-window");
if (
  process.isMainFrame &&
  !isChildWindow &&
  (location.protocol === "file:" ||
    ((location.protocol === "http:" || location.protocol === "https:") &&
      (location.hostname === "127.0.0.1" || location.hostname === "localhost")))
) {
  const bootInit = ipcRenderer.sendSync("haoagent:boot-init") as
    | import("@haoagent/shared").DesktopBootInitPayload
    | null;
  if (bootInit) {
    contextBridge.exposeInMainWorld("__HAOAGENT_BOOT__", {
      ...bootInit,
      isChildWindow,
      getDaemonStage: () => ipcRenderer.invoke("haoagent:boot-get-stage"),
      onDaemonStage: (cb: (payload: import("@haoagent/shared").DesktopBootStagePayload) => void) => {
        const handler = (
          _event: Electron.IpcRendererEvent,
          payload: import("@haoagent/shared").DesktopBootStagePayload
        ) => cb(payload);
        ipcRenderer.on("haoagent:boot-stage", handler);
        return () => {
          ipcRenderer.removeListener("haoagent:boot-stage", handler);
        };
      },
      retryDaemon: () => ipcRenderer.invoke("haoagent:boot-retry-daemon"),
      syncPrefs: (prefs: import("@haoagent/shared").StartupAnimationPreferences) =>
        ipcRenderer.invoke("haoagent:boot-sync-prefs", prefs),
      markShown: () => ipcRenderer.send("haoagent:boot-mark-shown"),
      setTitleBarOverlay: (style: {
        mode: "match" | "restore";
        backgroundColor?: string;
        symbolColor?: string;
      }) => ipcRenderer.invoke("haoagent:boot-set-titlebar-overlay", style),
    } satisfies import("@haoagent/shared").DesktopBootContext);
  }
}

// Only the packaged/local desktop document gets a Shell bridge. A custom web
// URL may point at a remote server and must not inherit local terminal access.
if (process.isMainFrame && location.protocol === "file:") {
  if (process.argv.includes("--hao-session-host")) {
    const state = ipcRenderer.sendSync("haoagent:window-init");
    if (state) {
      const { id } = state;
      contextBridge.exposeInMainWorld("__HAOAGENT_WINDOW__", {
        ...state,
        listen(callback) {
          const handler = (_: Electron.IpcRendererEvent, message: import("@haoagent/shared").WindowEvent) => callback(message);
          ipcRenderer.on("haoagent:window-event", handler);
          return () => { ipcRenderer.removeListener("haoagent:window-event", handler); };
        },
        report: (rows, probe) => ipcRenderer.send("haoagent:window-report", id, rows, probe),
        backup: data => ipcRenderer.send("haoagent:window-backup", id, data),
        open: data => ipcRenderer.invoke("haoagent:window-open", id, data),
        focus: channel => ipcRenderer.send("haoagent:window-focus", id, channel),
        recall: channel => ipcRenderer.send("haoagent:window-recall", id, channel),
        release: data => ipcRenderer.invoke("haoagent:window-release", id, data),
      } satisfies import("@haoagent/shared").DesktopSessionWindow);
    }
  }
  contextBridge.exposeInMainWorld("__HAOAGENT_TERMINAL__", {
    windows: process.platform === "win32",
    sshControl: () => ipcRenderer.invoke("haoagent:ssh-control"),
    chooseIdentityFile: async () => {
      if (!navigator.userActivation.isActive) {
        throw new Error(isZh() ? "请点击按钮选择私钥文件" : "Click the button to choose a private key file");
      }
      return ipcRenderer.invoke("haoagent:ssh-identity-file");
    },
    shells: () => ipcRenderer.invoke("haoagent:terminal-shells"),
    agents: overrides => ipcRenderer.invoke("haoagent:terminal-agents", overrides),
    listSessions: () => ipcRenderer.invoke("haoagent:terminal-list"),
    attach: (id, cols, rows, channelId) => ipcRenderer.invoke("haoagent:terminal-attach", id, cols, rows, channelId),
    clearHistory: id => ipcRenderer.invoke("haoagent:terminal-clear-history", id),
    filePath: file => webUtils.getPathForFile(file as File),
    saveClipboardImage: dataUrl => ipcRenderer.invoke("haoagent:terminal-save-clipboard-image", dataUrl),
    home: () => ipcRenderer.invoke("haoagent:terminal-home"),
    shortcutFree: key => ipcRenderer.invoke("haoagent:terminal-shortcut", key),
    resolveWslAutomountRoot: distro => ipcRenderer.invoke("haoagent:wsl-automount-root", distro),
    getSystemInfo: () => ipcRenderer.invoke("haoagent:terminal-system-info"),
    setRuntimeConfig: config => ipcRenderer.invoke("haoagent:terminal-set-config", config),
    stopSession: id => ipcRenderer.invoke("haoagent:terminal-stop-session", id),
    stopAllSessions: () => ipcRenderer.invoke("haoagent:terminal-stop-all"),
    getBindings: () => ipcRenderer.invoke("haoagent:terminal-bindings"),
    killSessions: request => ipcRenderer.invoke("haoagent:terminal-kill", request),
    reportOpenTabs: ids => ipcRenderer.send("haoagent:terminal-report-open-tabs", ids),
    restartDaemon: () => ipcRenderer.invoke("haoagent:terminal-restart-daemon"),
    relaunchAsAdmin: () => ipcRenderer.invoke("haoagent:terminal-relaunch-admin"),
    start: options => ipcRenderer.invoke("haoagent:terminal-start", options),
    send: (id, action) => ipcRenderer.send("haoagent:terminal-action", id, action),
    listen(callback) {
      const handler = (_: Electron.IpcRendererEvent, id: string, event: import("@haoagent/shared").TerminalEvent) => callback(id, event);
      ipcRenderer.on("haoagent:terminal-event", handler);
      return () => { ipcRenderer.removeListener("haoagent:terminal-event", handler); };
    },
  } satisfies import("@haoagent/shared").DesktopTerminal);
}
