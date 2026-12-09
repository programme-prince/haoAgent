import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, nativeImage, shell } from "electron";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "@haoagent/shared";
import { configureAboutPanel, registerApplicationMenu } from "./application-menu.js";
import { registerNotificationBridge } from "./notifications.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_HOST = process.env.HAOAGENT_HOST || DEFAULT_DAEMON_HOST;
const DAEMON_PORT = Number(process.env.HAOAGENT_PORT || DEFAULT_DAEMON_PORT);
const DAEMON_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;

const APP_ICON = app.isPackaged
  ? path.join(process.resourcesPath, "haoagent.ico")
  : path.resolve(__dirname, "../assets/haoagent.ico");

const APP_USER_MODEL_ID = app.isPackaged ? "com.haoagent.desktop" : "com.haoagent.desktop.dev";

let daemonProc: ChildProcess | null = null;
let mainWindow: BrowserWindow | null = null;

async function isDaemonHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/api/v1/health`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureDaemonRunning(): Promise<void> {
  if (await isDaemonHealthy()) return;

  const daemonEntry = app.isPackaged ? path.join(process.resourcesPath, "daemon", "dist", "index.js")
    : path.resolve(__dirname, "../../../packages/daemon/dist/index.js");
  if (!fs.existsSync(daemonEntry)) {
    console.warn(`[haoAgent Desktop] Daemon build not found at ${daemonEntry}; run pnpm build first.`);
    return;
  }

  daemonProc = spawn(process.execPath, [daemonEntry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      HAOAGENT_RUN_DAEMON: "1",
      HAOAGENT_HOST: DAEMON_HOST,
      HAOAGENT_PORT: String(DAEMON_PORT),
    },
    stdio: "inherit",
  });

  for (let i = 0; i < 30; i++) {
    if (await isDaemonHealthy()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function loadAppIcon(): Electron.NativeImage | undefined {
  if (!fs.existsSync(APP_ICON)) return undefined;
  const img = nativeImage.createFromPath(APP_ICON);
  return img.isEmpty() ? undefined : img;
}

async function createMainWindow(): Promise<void> {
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
      contextIsolation: true,
      nodeIntegration: false,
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
  registerApplicationMenu(mainWindow, entryUrl.href);
  registerNotificationBridge(mainWindow, entryUrl.href, APP_ICON);
  await mainWindow.loadURL(entryUrl.href);
}

function ensureDevStartMenuShortcut(): void {
  if (process.platform !== "win32" || app.isPackaged || !fs.existsSync(APP_ICON)) return;
  try {
    const programsDir = path.join(app.getPath("appData"), "Microsoft", "Windows", "Start Menu", "Programs");
    const rogueElectronLnk = path.join(programsDir, "Electron.lnk");
    if (fs.existsSync(rogueElectronLnk)) {
      try {
        const info = shell.readShortcutLink(rogueElectronLnk);
        if (info.target?.toLowerCase() === process.execPath.toLowerCase()) {
          fs.unlinkSync(rogueElectronLnk);
        }
      } catch {
        // Ignore unreadable shortcut
      }
    }
    const appEntryDir = path.resolve(__dirname, "..");
    const devShortcutPath = path.join(programsDir, "haoAgent (Dev).lnk");
    shell.writeShortcutLink(devShortcutPath, "replace", {
      target: process.execPath,
      args: `"${appEntryDir}"`,
      cwd: appEntryDir,
      description: "haoAgent",
      icon: APP_ICON,
      iconIndex: 0,
      appUserModelId: APP_USER_MODEL_ID,
    });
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
  await ensureDaemonRunning();
  await createMainWindow();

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

app.on("before-quit", () => {
  if (daemonProc && !daemonProc.killed) {
    daemonProc.kill();
  }
});
