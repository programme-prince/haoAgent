import { dtCurrent } from "./desktop-locale.js";
import { registerSessionWindows } from "./session-windows.js";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, Menu, nativeImage, safeStorage, shell } from "electron";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, formatMessage, getDataDir, isDesktopControlRequest, type SshDesktopAccess } from "@haoagent/shared";
import { configureAboutPanel, getDesktopLocale, getEditContextMenuLabels, registerApplicationMenu } from "./application-menu.js";
import {
  createDesktopControlHandler,
  notifyDaemonRestartExecuting,
  sendDaemonRestartCancelled,
} from "./desktop-control.js";
import type { registerTerminalBridge } from "./terminal-bridge.js";
import { registerBrowserBridge } from "./browser-bridge.js";
import { registerWorkspaceFileIpc } from "./workspace-ipc.js";
import { registerNotificationBridge } from "./notifications.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_HOST = process.env.HAOAGENT_HOST || DEFAULT_DAEMON_HOST;
const DAEMON_PORT = Number(process.env.HAOAGENT_PORT || DEFAULT_DAEMON_PORT);
const DAEMON_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;

const APP_ICON = app.isPackaged
  ? path.join(process.resourcesPath, "haoagent.ico")
  : path.resolve(__dirname, "../assets/haoagent.ico");

// Windows can keep the Electron taskbar icon registered under the old dev ID.
const LEGACY_DEV_APP_USER_MODEL_ID = "com.haoagent.desktop.dev";
const APP_USER_MODEL_ID = app.isPackaged ? "com.haoagent.desktop" : "com.haoagent.desktop.development";

let daemonProc: ChildProcess | null = null;
const sshAccess = new WeakMap<ChildProcess, SshDesktopAccess>();
let mainWindow: BrowserWindow | null = null;
let terminals: ReturnType<typeof registerTerminalBridge> | undefined;
let sessionWindows: ReturnType<typeof registerSessionWindows> | undefined;
let checkingClose = false;
let closeApproved = false;
let remoteRestartInProgress = false;
let daemonShutdownPromise: Promise<void> | null = null;

async function fetchDaemonHealth(timeoutMs = 1500): Promise<{ activeWork?: boolean } | null> {
  try {
    const res = await fetch(`${DAEMON_URL}/api/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { activeWork?: unknown };
    return typeof body?.activeWork === "boolean" ? { activeWork: body.activeWork } : {};
  } catch {
    return null;
  }
}

async function performRemoteRestart(): Promise<void> {
  if (remoteRestartInProgress) return;
  remoteRestartInProgress = true;
  closeApproved = true;
  let hidMainWindow = false;
  let executingProc: ChildProcess | null = null;
  let executingAck: { requestId: string; markerId?: string; acked: boolean } | null = null;
  try {
    await terminals?.shutdown();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
      hidMainWindow = true;
    }
    executingProc = daemonProc;
    if (executingProc) {
      executingAck = await notifyDaemonRestartExecuting(executingProc);
    }
    await shutdownDaemonGracefully();
    app.relaunch();
    app.quit();
  } catch (err) {
    if (executingProc && executingAck) {
      sendDaemonRestartCancelled(executingProc, {
        requestId: executingAck.requestId,
        markerId: executingAck.markerId,
      });
    }
    remoteRestartInProgress = false;
    closeApproved = false;
    if (hidMainWindow && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
    throw err;
  }
}

const desktopControl = createDesktopControlHandler({
  hasMainWindow: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  reloadMainWindow: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reloadIgnoringCache();
    }
  },
  checkHealth: () => fetchDaemonHealth(1500),
  getTerminalCounts: () => ({
    count: terminals?.count ?? 0,
    remoteCount: terminals?.remoteCount ?? 0,
  }),
  performRestart: () => performRemoteRestart(),
  getLocale: () => getDesktopLocale(),
});

function forceKillDaemon(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === "win32" && proc.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
      return;
    } catch {
      // fall through to proc.kill()
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // ignore already-exited child
  }
}

function shutdownDaemonGracefully(timeoutMs = 6000): Promise<void> {
  if (daemonShutdownPromise) return daemonShutdownPromise;
  const proc = daemonProc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    if (daemonProc === proc) daemonProc = null;
    return Promise.resolve();
  }

  daemonShutdownPromise = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off("exit", finish);
      proc.off("error", finish);
      if (daemonProc === proc) daemonProc = null;
      daemonShutdownPromise = null;
      resolve();
    };

    const timer = setTimeout(() => {
      forceKillDaemon(proc);
      finish();
    }, timeoutMs);

    proc.once("exit", finish);
    proc.once("error", finish);

    if (proc.connected) {
      try {
        proc.send({ type: "shutdown" });
        return;
      } catch {
        // fall through to signal/kill
      }
    }
    if (process.platform !== "win32") {
      try {
        proc.kill("SIGTERM");
        return;
      } catch {
        // fall through to forceKillDaemon
      }
    }
    forceKillDaemon(proc);
  });

  return daemonShutdownPromise;
}

async function requestClose(win: BrowserWindow, action: "close" | "quit" | "relaunch"): Promise<void> {
  if (remoteRestartInProgress || checkingClose || win.isDestroyed()) return;
  checkingClose = true;
  try {
    if (sessionWindows?.hasChildren()) {
      sessionWindows.recallAll();
      return;
    }
    let activeWork: boolean | undefined;
    try {
      const res = await fetch(`${DAEMON_URL}/api/v1/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) activeWork = (await res.json()).activeWork;
    } catch { /* An unreachable daemon cannot confirm that its tasks are idle. */ }
    if (win.isDestroyed()) return;
    const count = terminals?.count ?? 0;
    let keepTerminalsAlive = false;
    if (activeWork !== false || count) {
      if (count > 0) {
        const remoteCount = terminals?.remoteCount ?? 0;
        const canKeepLocal = count > remoteCount;
        const operation = dtCurrent(action === "relaunch" ? "dialog.op.restart" : "dialog.op.close");
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          message: dtCurrent("dialog.exit.terminalsRunning", { count }),
          detail: [
            remoteCount > 0 && dtCurrent("dialog.exit.remoteDisconnect", { count: remoteCount, op: operation }),
            canKeepLocal && dtCurrent("dialog.exit.localKeep"),
            activeWork !== false && dtCurrent("dialog.exit.activeWorkWarning"),
          ].filter(Boolean).join("\n"),
          buttons: [
            dtCurrent("dialog.exit.keepRunning"),
            ...(canKeepLocal ? [dtCurrent(remoteCount ? "dialog.exit.keepLocalTerminals" : "dialog.exit.keepTerminals", { op: operation })] : []),
            dtCurrent("dialog.exit.killTerminals", { op: operation }),
          ],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response === 0 || win.isDestroyed()) return;
        keepTerminalsAlive = canKeepLocal && response === 1;
      } else {
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          message: dtCurrent(activeWork ? "dialog.exit.tasksRunning" : "dialog.exit.tasksUnknown"),
          detail: dtCurrent("dialog.exit.activeWorkWarning"),
          buttons: [dtCurrent("dialog.exit.keepRunning"), dtCurrent(action === "relaunch" ? "dialog.exit.restartAnyway" : "dialog.exit.closeAnyway")],
          defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1 || win.isDestroyed()) return;
      }
    }
    if (keepTerminalsAlive) {
      await terminals?.detachAndKeepAlive();
    } else {
      await terminals?.shutdown();
    }
    closeApproved = true;
    const willQuitApp = action !== "close" || process.platform !== "darwin";
    if (willQuitApp) {
      desktopControl.cancelPendingRestart();
      if (!win.isDestroyed()) win.hide();
      await shutdownDaemonGracefully();
    }
    if (action === "relaunch") app.relaunch();
    if (action === "close") {
      if (!win.isDestroyed()) win.close();
    } else {
      app.quit();
    }
  } finally {
    checkingClose = false;
    if (!remoteRestartInProgress) {
      closeApproved = false;
    }
  }
}

async function isDaemonHealthy(timeoutMs = 350): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/api/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function ensureDesktopPrivacyKey(): { keyBase64: string; mode: "safeStorage" } | null {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      return null;
    }
    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const encPath = path.join(dataDir, "privacy.key.enc");
    const devPath = path.join(dataDir, "privacy.key");

    if (fs.existsSync(encPath)) {
      const encrypted = fs.readFileSync(encPath);
      const keyBase64 = safeStorage.decryptString(encrypted).trim();
      if (Buffer.from(keyBase64, "base64").length === 32) {
        return { keyBase64, mode: "safeStorage" };
      }
    }

    // Migrate existing dev key if present so previously encrypted dev records remain readable
    let keyBase64 = "";
    if (fs.existsSync(devPath)) {
      const candidate = fs.readFileSync(devPath, "utf8").trim();
      if (Buffer.from(candidate, "base64").length === 32) {
        keyBase64 = candidate;
      }
    }
    if (!keyBase64) {
      keyBase64 = crypto.randomBytes(32).toString("base64");
    }

    const encrypted = safeStorage.encryptString(keyBase64);
    fs.writeFileSync(encPath, encrypted, { mode: 0o600 });
    if (fs.existsSync(devPath)) {
      try {
        fs.unlinkSync(devPath);
      } catch {
        // ignore cleanup errors
      }
    }
    return { keyBase64, mode: "safeStorage" };
  } catch (err) {
    console.warn("[haoAgent Desktop] Failed to prepare safeStorage privacy key:", err);
    return null;
  }
}

async function startDaemonIfNeeded(): Promise<{ ready: Promise<void> }> {
  if (await isDaemonHealthy()) return { ready: Promise.resolve() };

  const daemonEntry = app.isPackaged ? path.join(process.resourcesPath, "daemon", "dist", "index.js")
    : path.resolve(__dirname, "../../../packages/daemon/dist/index.js");
  if (!fs.existsSync(daemonEntry)) {
    console.warn(`[haoAgent Desktop] Daemon build not found at ${daemonEntry}; run pnpm build first.`);
    return { ready: Promise.resolve() };
  }

  const desktopKey = ensureDesktopPrivacyKey();
  const proc = spawn(process.execPath, [daemonEntry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      HAOAGENT_RUN_DAEMON: "1",
      HAOAGENT_HOST: DAEMON_HOST,
      HAOAGENT_PORT: String(DAEMON_PORT),
      ...(app.isPackaged && !process.env.HAOAGENT_BUNDLED_NODE_DIR
        ? { HAOAGENT_BUNDLED_NODE_DIR: path.join(process.resourcesPath, "node-runtime") }
        : {}),
      ...(desktopKey ? { HAOAGENT_EXPECT_IPC_PRIVACY_KEY: "1" } : {}),
    },
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });
  daemonProc = proc;
  const onControlMessage = (msg: unknown) => {
    if (!isDesktopControlRequest(msg)) return;
    void desktopControl.handleRequest(msg).then((response) => {
      if (proc.connected && typeof proc.send === "function") {
        try {
          proc.send(response);
        } catch {
          // ignore if IPC channel already closed
        }
      }
    });
  };
  proc.on("message", onControlMessage);
  if (desktopKey && proc.connected) {
    try {
      proc.send({
        type: "privacy_vault_key",
        keyBase64: desktopKey.keyBase64,
        mode: desktopKey.mode,
      });
    } catch {
      // ignore if IPC channel already closed
    }
  }
  proc.once("exit", () => {
    proc.off("message", onControlMessage);
    if (daemonProc === proc) daemonProc = null;
  });

  // Wait for either the daemon's immediate IPC ready signal or a fast 50ms health poll.
  const ready = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      proc.off("exit", done);
      resolve();
    };
    const onMessage = (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const { type, port, sshDesktop } = msg as { type?: string; port?: number; sshDesktop?: SshDesktopAccess };
      if (type !== "daemon_ready") return;
      // A successful health probe may beat IPC. Keep listening until this child
      // supplies its own capability; never obtain one from an external daemon.
      proc.off("message", onMessage);
      if (daemonProc === proc && port === DAEMON_PORT && sshDesktop &&
          /^[0-9a-f]{64}$/.test(sshDesktop.control) && /^[0-9a-f]{64}$/.test(sshDesktop.pty)) {
        sshAccess.set(proc, sshDesktop);
      }
      done();
    };
    proc.on("message", onMessage);
    proc.once("exit", done);
    void (async () => {
      for (let i = 0; i < 120 && !settled; i++) {
        if (await isDaemonHealthy()) {
          if (!settled) setTimeout(done, 300).unref();
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      done();
    })();
  });
  return { ready };
}

function loadAppIcon(): Electron.NativeImage | undefined {
  if (!fs.existsSync(APP_ICON)) return undefined;
  const img = nativeImage.createFromPath(APP_ICON);
  return img.isEmpty() ? undefined : img;
}

async function createMainWindow(daemonReady: Promise<void> = Promise.resolve()): Promise<void> {
  const winIcon = process.platform === "win32" ? loadAppIcon() : undefined;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    show: false,
    title: "haoAgent",
    ...(process.platform === "win32" && { icon: APP_ICON }),
    backgroundColor: "#f8f8f6",
    ...(process.platform === "win32" && {
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#f4f3ef", symbolColor: "#14262b", height: 44 },
    }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: ["--hao-session-host"],
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  // Bind taskbar icon & identity explicitly on Windows so unpackaged dev builds
  // display haoagent.ico instead of electron.exe's embedded default atom icon.
  if (process.platform === "win32") {
    mainWindow.setMenuBarVisibility(false);
    if (fs.existsSync(APP_ICON)) {
      const appEntryDir = path.resolve(__dirname, "..");
      mainWindow.setAppDetails({
        appId: APP_USER_MODEL_ID,
        appIconPath: APP_ICON,
        appIconIndex: 0,
        relaunchCommand: app.isPackaged
          ? `"${process.execPath}"`
          : `"${process.execPath}" "${appEntryDir}"`,
        relaunchDisplayName: "haoAgent",
      });
    }
  }

  mainWindow.once("ready-to-show", () => {
    console.log("[haoAgent Desktop] Window ready-to-show");
    if (process.platform === "win32" && winIcon && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setIcon(winIcon);
    }
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.webContents.on("did-fail-load", (_ev, code, desc, url) => {
    console.error(`[haoAgent Desktop] did-fail-load (${code}): ${desc} @ ${url}`);
  });
  mainWindow.webContents.on("console-message", (_ev, level, message) => {
    if (level >= 2) console.error(`[haoAgent Renderer] ${message}`);
  });
  mainWindow.on("unresponsive", () => {
    console.warn("[haoAgent Desktop] Main window became unresponsive");
  });
  mainWindow.on("responsive", () => {
    console.log("[haoAgent Desktop] Main window recovered responsiveness");
  });

  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.log("[haoAgent Desktop] Fallback show window");
      mainWindow.show();
      mainWindow.focus();
    }
  }, 2500);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const builtIndex = app.isPackaged ? path.join(process.resourcesPath, "web-ui", "index.html")
    : path.resolve(__dirname, "../../../packages/web-ui/dist/index.html");
  const entryUrl = new URL(process.env.HAOAGENT_WEB_URL || (
    fs.existsSync(builtIndex) ? pathToFileURL(builtIndex).href : "http://127.0.0.1:5173/"
  ));
  const win = mainWindow;
  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (targetUrl === entryUrl.href) return;
    console.warn(`[haoAgent Desktop] Blocked unexpected main-frame navigation to ${targetUrl}`);
    event.preventDefault();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      `[haoAgent Desktop] render-process-gone: reason=${details.reason} exitCode=${details.exitCode}`
    );
    if (details.reason === "clean-exit" || win.isDestroyed()) return;
    void dialog
      .showMessageBox(win, {
        type: "error",
        message: dtCurrent("dialog.crash.message"),
        detail: dtCurrent("dialog.crash.detail", { reason: details.reason, code: details.exitCode }),
        buttons: [dtCurrent("dialog.crash.reload"), dtCurrent("dialog.crash.ignore")],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      .then(({ response }) => {
        if (response === 0 && !win.isDestroyed()) {
          void win.loadURL(entryUrl.href);
        }
      })
      .catch(() => {
        // ignore dialog errors during shutdown
      });
  });
  win.webContents.ipc.handle("haoagent:choose-project", async (event) => {
    if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== entryUrl.href) {
      throw new Error(dtCurrent("dialog.chooseProjectFailed"));
    }
    const result = await dialog.showOpenDialog(win, { title: dtCurrent("dialog.addProjectTitle"), properties: ["openDirectory"] });
    return result.filePaths[0] ?? null;
  });
  registerWorkspaceFileIpc(win.webContents.ipc, {
    mainFrame: win.webContents.mainFrame,
    entryUrl: entryUrl.href,
    getLocale: getDesktopLocale,
    showItemInFolder: (fullPath) => shell.showItemInFolder(fullPath),
    openPath: (fullPath) => shell.openPath(fullPath),
  });
  win.on("close", event => {
    if (closeApproved) return;
    event.preventDefault();
    void requestClose(win, "close");
  });
  win.on("closed", () => { mainWindow = null; });
  win.webContents.on("context-menu", (_event, { isEditable, editFlags }) => {
    if (!isEditable) return;
    const labels = getEditContextMenuLabels();
    Menu.buildFromTemplate([
      { label: labels.cut, role: "cut", enabled: editFlags.canCut },
      { label: labels.copy, role: "copy", enabled: editFlags.canCopy },
      { label: labels.paste, role: "paste", enabled: editFlags.canPaste },
      { type: "separator" },
      { label: labels.selectAll, role: "selectAll", enabled: editFlags.canSelectAll },
    ]).popup({ window: win });
  });
  registerApplicationMenu(win, entryUrl.href, () => void requestClose(win, "relaunch"));
  // The Node-mode host, independent PTY daemon, and ConPTY workers need real files outside the asar.
  const terminalHost = app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "dist", "terminal-host.js") : undefined;
  const terminalDaemon = app.isPackaged
    ? path.join(process.resourcesPath, "app.asar.unpacked", "dist", "terminal-daemon.js") : undefined;
  sessionWindows = entryUrl.href === pathToFileURL(builtIndex).href
    ? registerSessionWindows(win, entryUrl.href, {
        daemon: daemonProc, baseUrl: DAEMON_URL, icon: APP_ICON, terminalHost,
        sshDesktop: () => daemonProc?.connected ? sshAccess.get(daemonProc) : undefined,
        persistence: { stateDir: app.getPath("userData"), daemonPath: terminalDaemon },
      })
    : undefined;
  terminals = sessionWindows?.terminals;
  registerBrowserBridge(win, entryUrl.href);
  registerNotificationBridge(mainWindow, entryUrl.href, APP_ICON);
  // Overlap BrowserWindow/bridge setup with daemon boot, then load once daemon is ready so the UI boots cleanly.
  await daemonReady;
  if (!mainWindow.isDestroyed()) {
    await mainWindow.loadURL(entryUrl.href);
  }
}

function ensureDevStartMenuShortcut(): void {
  if (process.platform !== "win32" || app.isPackaged || !fs.existsSync(APP_ICON)) return;
  try {
    const programsDir = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs");
    const appEntryDir = path.resolve(__dirname, "..");
    const devShortcutPath = path.join(programsDir, "haoAgent (Dev).lnk");
    const wroteShortcut = shell.writeShortcutLink(devShortcutPath, "create", {
      target: process.execPath,
      args: `"${appEntryDir}"`,
      cwd: appEntryDir,
      description: "haoAgent",
      icon: APP_ICON,
      iconIndex: 0,
      appUserModelId: APP_USER_MODEL_ID,
    });
    if (!wroteShortcut) throw new Error(`Could not write ${devShortcutPath}`);

    const legacyShortcutPath = path.join(programsDir, "Electron.lnk");
    if (!fs.existsSync(legacyShortcutPath)) return;
    const legacy = shell.readShortcutLink(legacyShortcutPath);
    const isHaoAgentShortcut = legacy.appUserModelId === LEGACY_DEV_APP_USER_MODEL_ID ||
      legacy.appUserModelId === APP_USER_MODEL_ID;
    if (!isHaoAgentShortcut || !legacy.target || !fs.existsSync(legacy.target)) return;

    // The pnpm package link and process.execPath may point at the same executable.
    const legacyTarget = fs.realpathSync.native(legacy.target).toLowerCase();
    const currentTarget = fs.realpathSync.native(process.execPath).toLowerCase();
    if (legacyTarget === currentTarget) fs.unlinkSync(legacyShortcutPath);
  } catch (err) {
    console.warn("[haoAgent Desktop] Failed to update dev Start Menu shortcut:", err);
  }
}

app.whenReady().then(async () => {
  app.setName("haoAgent");
  if (process.platform === "win32") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
    ensureDevStartMenuShortcut();
  }
  configureAboutPanel();
  const { ready: daemonReady } = await startDaemonIfNeeded();
  await createMainWindow(daemonReady);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", event => {
  if (!remoteRestartInProgress) {
    desktopControl.cancelPendingRestart();
  }
  if (mainWindow && !mainWindow.isDestroyed() && !closeApproved) {
    event.preventDefault();
    void requestClose(mainWindow, "quit");
    return;
  }
  if (daemonProc && daemonProc.exitCode === null && daemonProc.signalCode === null) {
    event.preventDefault();
    void shutdownDaemonGracefully().finally(() => app.quit());
  }
});

app.on("will-quit", () => {
  if (daemonProc && daemonProc.exitCode === null && daemonProc.signalCode === null && !daemonProc.killed) {
    forceKillDaemon(daemonProc);
  }
});
