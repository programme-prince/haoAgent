import { dtCurrent } from "./desktop-locale.js";
import { registerSessionWindows } from "./session-windows.js";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, safeStorage, shell, webContents } from "electron";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  cloneDefaultStartupAnimationPreferences,
  formatMessage,
  getDataDir,
  isDesktopControlRequest,
  isDesktopMetricsRequest,
  normalizeStartupAnimationPreferences,
  type DesktopBootInitPayload,
  type DesktopBootStagePayload,
  type SshDesktopAccess,
  type StartupAnimationPreferences,
} from "@haoagent/shared";
import { configureAboutPanel, getDesktopLocale, getEditContextMenuLabels, registerApplicationMenu } from "./application-menu.js";
import {
  createDesktopControlHandler,
  notifyDaemonRestartExecuting,
  sendDaemonRestartCancelled,
} from "./desktop-control.js";
import { collectDesktopMetrics } from "./desktop-metrics.js";
import type { registerTerminalBridge } from "./terminal-bridge.js";
import { registerBrowserBridge } from "./browser-bridge.js";
import { HeadlessFallbackBridge, disposeAllHeadlessGuests } from "./browser/headless-guest-pool.js";
import { updateSecurityGuardConfig } from "./browser/security-guard.js";
import { registerWorkspaceFileIpc, resolveExternalEditorCommand } from "./workspace-ipc.js";
import { registerDownloadFileIpc } from "./download-ipc.js";
import { registerNotificationBridge } from "./notifications.js";
import {
  acquireSingleInstanceLock,
  focusExistingWindow,
  isHealthyHaoAgentDaemon,
  isOwnedDaemonRunning,
  parseExplicitDaemonPort,
  resolveDaemonPort,
  resolveDesktopRuntimeFallbackEnv,
} from "./desktop-lifecycle.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_HOST = process.env.HAOAGENT_HOST || DEFAULT_DAEMON_HOST;
const explicitDaemonPort = parseExplicitDaemonPort(process.env);
let activeDaemonPort = explicitDaemonPort ?? DEFAULT_DAEMON_PORT;
let activeDaemonUrl = `http://${DAEMON_HOST}:${activeDaemonPort}`;
let daemonPortResolved = false;
const headlessFallbackBridge = new HeadlessFallbackBridge();

const runtimeFallbackEnv = resolveDesktopRuntimeFallbackEnv({
  env: process.env,
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  dataDir: getDataDir(),
});
if (runtimeFallbackEnv.bundledNodeDir && !process.env.HAOAGENT_BUNDLED_NODE_DIR) {
  process.env.HAOAGENT_BUNDLED_NODE_DIR = runtimeFallbackEnv.bundledNodeDir;
}
if (runtimeFallbackEnv.managedNpmPrefix && !process.env.HAOAGENT_RUNTIME_NPM_DIR) {
  process.env.HAOAGENT_RUNTIME_NPM_DIR = runtimeFallbackEnv.managedNpmPrefix;
}

function setActiveDaemonPort(port: number): void {
  activeDaemonPort = port;
  activeDaemonUrl = `http://${DAEMON_HOST}:${port}`;
  process.env.HAOAGENT_PORT = String(port);
  updateSecurityGuardConfig({ daemonPort: port });
}

async function ensureDaemonPortResolved(): Promise<void> {
  if (daemonPortResolved) return;
  const resolution = await resolveDaemonPort({
    host: DAEMON_HOST,
    defaultPort: DEFAULT_DAEMON_PORT,
    env: explicitDaemonPort !== undefined
      ? { ...process.env, HAOAGENT_PORT: String(explicitDaemonPort) }
      : { ...process.env, HAOAGENT_PORT: undefined },
  });
  setActiveDaemonPort(resolution.port);
  headlessFallbackBridge.start(activeDaemonUrl);
  daemonPortResolved = true;
  if (resolution.explicit) {
    console.log(`[haoAgent Desktop] Using explicit daemon port ${resolution.port} (${activeDaemonUrl}).`);
  } else if (resolution.reusedHealthy) {
    console.log(`[haoAgent Desktop] Reusing healthy haoAgent daemon at ${activeDaemonUrl}.`);
  } else if (resolution.fallbackFrom !== undefined) {
    console.warn(
      `[haoAgent Desktop] Default daemon port ${resolution.fallbackFrom} is busy or unhealthy; falling back to ${activeDaemonUrl}.`
    );
  } else {
    console.log(`[haoAgent Desktop] Using daemon port ${resolution.port} (${activeDaemonUrl}).`);
  }
}

const APP_ICON = app.isPackaged
  ? path.join(process.resourcesPath, "haoagent.ico")
  : path.resolve(__dirname, "../assets/haoagent.ico");

// Windows can keep the Electron taskbar icon registered under the old dev ID.
const LEGACY_DEV_APP_USER_MODEL_ID = "com.haoagent.desktop.dev";
const APP_USER_MODEL_ID = app.isPackaged ? "com.haoagent.desktop" : "com.haoagent.desktop.development";

const DEFAULT_WINDOW_BG = "#f8f8f6";
const DEFAULT_TITLEBAR_COLOR = "#f4f3ef";
const DEFAULT_TITLEBAR_SYMBOL = "#14262b";
const TITLEBAR_HEIGHT = 44;
const DAEMON_START_DEADLINE_MS = 30_000;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEV_LOAD_RETRY_MS = 500;
const DEV_LOAD_MAX_RETRIES = 20;

let daemonProc: ChildProcess | null = null;
const sshAccess = new WeakMap<ChildProcess, SshDesktopAccess>();
let mainWindow: BrowserWindow | null = null;
let terminals: ReturnType<typeof registerTerminalBridge> | undefined;
let sessionWindows: ReturnType<typeof registerSessionWindows> | undefined;
let checkingClose = false;
let closeApproved = false;
let remoteRestartInProgress = false;
let daemonShutdownPromise: Promise<void> | null = null;

// Process-level singleton boot tracker so macOS activate / Ctrl+R stay consistent.
const bootNonce = crypto.randomUUID();
let bootShownInProcess = false;
let startupStateLoaded = false;
let startupPrefs: StartupAnimationPreferences = cloneDefaultStartupAnimationPreferences();
let startupState: { lastShownDay?: string } = {};
let bootStage: DesktopBootStagePayload = { stage: "daemon_spawning", startedAt: Date.now() };
let daemonRetryPromise: Promise<DesktopBootStagePayload> | null = null;
let pendingFocusAfterWindowReady = false;

function getLocalDayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getStartupPrefsPath(): string {
  return path.join(app.getPath("userData"), "startup-prefs.json");
}

function getStartupStatePath(): string {
  return path.join(app.getPath("userData"), "startup-state.json");
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const serialized = JSON.stringify(data, null, 2);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch (err) {
    console.warn(`[haoAgent Desktop] Failed to create dir for ${filePath}:`, err);
    return;
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, "utf8");
    let renamed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EBUSY") throw err;
      }
    }
    if (!renamed) {
      fs.writeFileSync(filePath, serialized, "utf8");
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    console.warn(`[haoAgent Desktop] Failed to write ${path.basename(filePath)}:`, err);
  }
}

function ensureStartupStateLoaded(): void {
  if (startupStateLoaded) return;
  startupStateLoaded = true;
  try {
    const raw = fs.readFileSync(getStartupPrefsPath(), "utf8");
    startupPrefs = normalizeStartupAnimationPreferences(JSON.parse(raw));
  } catch {
    startupPrefs = cloneDefaultStartupAnimationPreferences();
  }
  try {
    const raw = fs.readFileSync(getStartupStatePath(), "utf8");
    const parsed = JSON.parse(raw) as { lastShownDay?: unknown };
    startupState =
      typeof parsed?.lastShownDay === "string" ? { lastShownDay: parsed.lastShownDay } : {};
  } catch {
    startupState = {};
  }
}

function computeBootPlan(): "play" | "skip" {
  ensureStartupStateLoaded();
  if (!startupPrefs.enabled) return "skip";
  if (startupPrefs.frequency === "every-load") return "play";
  if (startupPrefs.frequency === "daily") {
    return startupState.lastShownDay === getLocalDayKey() ? "skip" : "play";
  }
  return bootShownInProcess ? "skip" : "play";
}

function resolveStartupBackdrop(prefs: StartupAnimationPreferences): {
  theme: "light" | "dark";
  backgroundColor: string;
  symbolColor: string;
} {
  const dark =
    prefs.theme === "dark" || (prefs.theme === "system" && nativeTheme.shouldUseDarkColors);
  return dark
    ? { theme: "dark", backgroundColor: "#141413", symbolColor: "#faf9f5" }
    : { theme: "light", backgroundColor: "#faf9f5", symbolColor: "#161616" };
}

function setBootStage(next: DesktopBootStagePayload): void {
  bootStage = next;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send("haoagent:boot-stage", next);
    } catch {
      // ignore closed webContents
    }
  }
}

function restoreTitleBarOverlay(win: BrowserWindow): void {
  if (process.platform !== "win32" || win.isDestroyed()) return;
  try {
    win.setTitleBarOverlay({
      color: DEFAULT_TITLEBAR_COLOR,
      symbolColor: DEFAULT_TITLEBAR_SYMBOL,
      height: TITLEBAR_HEIGHT,
    });
  } catch {
    // ignore unsupported overlay error
  }
}

async function fetchDaemonHealth(timeoutMs = 1500): Promise<{ activeWork?: boolean } | null> {
  try {
    const res = await fetch(`${activeDaemonUrl}/api/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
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
  if (!isOwnedDaemonRunning(proc) || !proc) {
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
      if (daemonProc === proc) {
        daemonProc = null;
        sessionWindows?.rebindDaemon();
      }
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
      const res = await fetch(`${activeDaemonUrl}/api/v1/health`, { signal: AbortSignal.timeout(1500) });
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
  return isHealthyHaoAgentDaemon(DAEMON_HOST, activeDaemonPort, { timeoutMs });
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
  const startedAt = Date.now();
  setBootStage({ stage: "daemon_spawning", startedAt });

  await ensureDaemonPortResolved();

  if (await isDaemonHealthy()) {
    console.log(`[haoAgent Desktop] Connected to existing haoAgent daemon at ${activeDaemonUrl}.`);
    setBootStage({
      stage: "daemon_ready",
      port: activeDaemonPort,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    });
    return { ready: Promise.resolve() };
  }

  const daemonEntry = app.isPackaged ? path.join(process.resourcesPath, "daemon", "dist", "index.js")
    : path.resolve(__dirname, "../../../packages/daemon/dist/index.js");
  if (!fs.existsSync(daemonEntry)) {
    console.warn(`[haoAgent Desktop] Daemon build not found at ${daemonEntry}; run pnpm build first.`);
    setBootStage({
      stage: "daemon_error",
      code: "missing_build",
      message: dtCurrent("boot.daemonMissingBuild"),
    });
    return { ready: Promise.resolve() };
  }

  const desktopKey = ensureDesktopPrivacyKey();
  let proc: ChildProcess;
  try {
    proc = spawn(process.execPath, [daemonEntry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        HAOAGENT_RUN_DAEMON: "1",
        HAOAGENT_HOST: DAEMON_HOST,
        HAOAGENT_PORT: String(activeDaemonPort),
        ...(runtimeFallbackEnv.bundledNodeDir
          ? { HAOAGENT_BUNDLED_NODE_DIR: runtimeFallbackEnv.bundledNodeDir }
          : {}),
        ...(runtimeFallbackEnv.managedNpmPrefix
          ? { HAOAGENT_RUNTIME_NPM_DIR: runtimeFallbackEnv.managedNpmPrefix }
          : {}),
        ...(desktopKey ? { HAOAGENT_EXPECT_IPC_PRIVACY_KEY: "1" } : {}),
      },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
  } catch (err) {
    const detail = err instanceof Error ? err.name || "Error" : "spawn_error";
    setBootStage({
      stage: "daemon_error",
      code: "spawn_failed",
      detail,
      message: dtCurrent("boot.daemonSpawnFailed", { detail }),
    });
    return { ready: Promise.resolve() };
  }

  daemonProc = proc;
  sessionWindows?.rebindDaemon();
  const onControlMessage = (msg: unknown) => {
    if (isDesktopMetricsRequest(msg)) {
      void collectDesktopMetrics({
        getAppMetrics: () => app.getAppMetrics(),
        getAllWebContents: () => webContents.getAllWebContents(),
        listTerminals: () => terminals?.listRunningSessions() ?? Promise.resolve([]),
        mainPid: process.pid,
      })
        .then((metrics) => {
          if (proc.connected && typeof proc.send === "function") {
            try {
              proc.send({
                type: "desktop_metrics_response",
                requestId: msg.requestId,
                ok: true,
                metrics,
              });
            } catch {
              // ignore if IPC channel already closed
            }
          }
        })
        .catch(() => {
          if (proc.connected && typeof proc.send === "function") {
            try {
              proc.send({
                type: "desktop_metrics_response",
                requestId: msg.requestId,
                ok: false,
                error: "Failed to collect desktop metrics",
              });
            } catch {
              // ignore if IPC channel already closed
            }
          }
        });
      return;
    }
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
    if (daemonProc === proc) {
      daemonProc = null;
      sessionWindows?.rebindDaemon();
    }
  });

  // Wait for daemon IPC ready, HTTP health poll, premature exit, spawn error, or fixed 30s deadline.
  const ready = new Promise<void>((resolve) => {
    let settled = false;
    let healthyDetected = false;
    let healthyGraceTimer: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      clearTimeout(deadlineTimer);
      if (healthyGraceTimer) {
        clearTimeout(healthyGraceTimer);
        healthyGraceTimer = undefined;
      }
    };
    const finishReady = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      proc.off("exit", onEarlyExit);
      proc.off("error", onSpawnError);
      setBootStage({
        stage: "daemon_ready",
        port: activeDaemonPort,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
      resolve();
    };
    const deadlineTimer = setTimeout(() => {
      if (settled || daemonProc !== proc) return;
      if (healthyDetected) {
        finishReady();
        return;
      }
      settled = true;
      clearTimers();
      proc.off("message", onMessage);
      proc.off("exit", onEarlyExit);
      proc.off("error", onSpawnError);
      setBootStage({
        stage: "daemon_error",
        code: "timeout",
        message: dtCurrent("boot.daemonTimeout"),
      });
      resolve();
    }, DAEMON_START_DEADLINE_MS);
    deadlineTimer.unref?.();

    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      proc.off("message", onMessage);
      proc.off("error", onSpawnError);
      const detail = signal ? `signal=${signal}` : `code=${code ?? "unknown"}`;
      console.warn(
        `[haoAgent Desktop] Daemon exited early (${detail}) while starting on ${activeDaemonUrl}` +
          (explicitDaemonPort !== undefined ? " (explicit HAOAGENT_PORT)." : ".")
      );
      setBootStage({
        stage: "daemon_error",
        code: "exited",
        detail,
        message: dtCurrent("boot.daemonExited", { detail }),
      });
      resolve();
    };
    const onSpawnError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      proc.off("message", onMessage);
      proc.off("exit", onEarlyExit);
      const detail = err.name || "spawn_error";
      setBootStage({
        stage: "daemon_error",
        code: "spawn_failed",
        detail,
        message: dtCurrent("boot.daemonSpawnFailed", { detail }),
      });
      resolve();
    };
    const onMessage = (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const { type, port, sshDesktop } = msg as { type?: string; port?: number; sshDesktop?: SshDesktopAccess };
      if (type !== "daemon_ready") return;
      // A successful health probe may beat IPC. Keep listening until this child
      // supplies its own capability; never obtain one from an external daemon.
      proc.off("message", onMessage);
      if (daemonProc === proc && port === activeDaemonPort && sshDesktop &&
          /^[0-9a-f]{64}$/.test(sshDesktop.control) && /^[0-9a-f]{64}$/.test(sshDesktop.pty)) {
        sshAccess.set(proc, sshDesktop);
      }
      finishReady();
    };
    proc.on("message", onMessage);
    proc.once("exit", onEarlyExit);
    proc.once("error", onSpawnError);
    void (async () => {
      while (!settled && Date.now() - startedAt < DAEMON_START_DEADLINE_MS) {
        if (await isDaemonHealthy()) {
          healthyDetected = true;
          if (!settled) {
            healthyGraceTimer = setTimeout(finishReady, 300);
            healthyGraceTimer.unref?.();
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
  });
  return { ready };
}

function retryDaemon(): Promise<DesktopBootStagePayload> {
  if (daemonRetryPromise) return daemonRetryPromise;
  daemonRetryPromise = (async () => {
    setBootStage({ stage: "daemon_spawning", startedAt: Date.now() });
    if (isOwnedDaemonRunning(daemonProc)) {
      await shutdownDaemonGracefully(4000);
    }
    const { ready } = await startDaemonIfNeeded();
    await ready;
    return bootStage;
  })().finally(() => {
    daemonRetryPromise = null;
  });
  return daemonRetryPromise;
}

function loadAppIcon(): Electron.NativeImage | undefined {
  if (!fs.existsSync(APP_ICON)) return undefined;
  const img = nativeImage.createFromPath(APP_ICON);
  return img.isEmpty() ? undefined : img;
}

async function createMainWindow(
  daemonReady: Promise<void> = Promise.resolve(),
  parallelBoot = false
): Promise<void> {
  ensureStartupStateLoaded();
  const winIcon = process.platform === "win32" ? loadAppIcon() : undefined;
  const shouldUseStartupBackdrop = parallelBoot || computeBootPlan() === "play";
  const backdrop = shouldUseStartupBackdrop ? resolveStartupBackdrop(startupPrefs) : null;
  const windowBackground = backdrop ? backdrop.backgroundColor : DEFAULT_WINDOW_BG;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 920,
    minHeight: 620,
    show: false,
    title: "haoAgent",
    ...(process.platform === "win32" && { icon: APP_ICON }),
    backgroundColor: windowBackground,
    ...(process.platform === "win32" && {
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: backdrop ? backdrop.backgroundColor : DEFAULT_TITLEBAR_COLOR,
        symbolColor: backdrop ? backdrop.symbolColor : DEFAULT_TITLEBAR_SYMBOL,
        height: TITLEBAR_HEIGHT,
      },
    }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      additionalArguments: ["--hao-session-host", `--hao-daemon-url=${activeDaemonUrl}`],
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
  const isHttpEntry = entryUrl.protocol === "http:" || entryUrl.protocol === "https:";
  let devLoadRetries = 0;
  let devLoadRetryTimer: NodeJS.Timeout | undefined;
  const clearDevLoadRetry = () => {
    if (devLoadRetryTimer) {
      clearTimeout(devLoadRetryTimer);
      devLoadRetryTimer = undefined;
    }
  };
  const isTrustedBootSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame &&
    event.senderFrame.url === entryUrl.href;

  win.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      restoreTitleBarOverlay(win);
    }
  });
  win.webContents.on("did-finish-load", () => {
    devLoadRetries = 0;
    clearDevLoadRetry();
  });
  win.webContents.on("did-fail-load", (_ev, code, desc, url, isMainFrame) => {
    console.error(`[haoAgent Desktop] did-fail-load (${code}): ${desc} @ ${url}`);
    if (!isMainFrame) return;
    restoreTitleBarOverlay(win);
    if (isHttpEntry && code !== -3 && devLoadRetries < DEV_LOAD_MAX_RETRIES && !win.isDestroyed()) {
      devLoadRetries += 1;
      clearDevLoadRetry();
      devLoadRetryTimer = setTimeout(() => {
        devLoadRetryTimer = undefined;
        if (!win.isDestroyed()) {
          void win.loadURL(entryUrl.href).catch(() => {});
        }
      }, DEV_LOAD_RETRY_MS);
    }
  });
  win.webContents.ipc.on("haoagent:boot-init", (event) => {
    if (!isTrustedBootSender(event)) {
      event.returnValue = null;
      return;
    }
    const payload: DesktopBootInitPayload = {
      bootNonce,
      plan: computeBootPlan(),
      initialPrefs: { ...startupPrefs },
      initialStage: bootStage,
      windowBackground,
    };
    event.returnValue = payload;
  });
  win.webContents.ipc.handle("haoagent:boot-get-stage", (event) => {
    if (!isTrustedBootSender(event)) throw new Error("Forbidden");
    return bootStage;
  });
  win.webContents.ipc.handle("haoagent:boot-retry-daemon", (event) => {
    if (!isTrustedBootSender(event)) throw new Error("Forbidden");
    return retryDaemon();
  });
  win.webContents.ipc.handle("haoagent:boot-sync-prefs", (event, rawPrefs: unknown) => {
    if (!isTrustedBootSender(event)) throw new Error("Forbidden");
    startupPrefs = normalizeStartupAnimationPreferences(rawPrefs);
    writeJsonAtomic(getStartupPrefsPath(), startupPrefs);
  });
  win.webContents.ipc.on("haoagent:boot-mark-shown", (event) => {
    if (!isTrustedBootSender(event)) return;
    bootShownInProcess = true;
    startupState = { lastShownDay: getLocalDayKey() };
    writeJsonAtomic(getStartupStatePath(), startupState);
  });
  win.webContents.ipc.handle("haoagent:boot-set-titlebar-overlay", (event, style: unknown) => {
    if (!isTrustedBootSender(event)) throw new Error("Forbidden");
    if (process.platform !== "win32" || win.isDestroyed() || !style || typeof style !== "object") return;
    const { mode, backgroundColor, symbolColor } = style as {
      mode?: string;
      backgroundColor?: string;
      symbolColor?: string;
    };
    if (mode === "restore") {
      restoreTitleBarOverlay(win);
      return;
    }
    if (
      mode === "match" &&
      typeof backgroundColor === "string" &&
      HEX_COLOR_RE.test(backgroundColor) &&
      typeof symbolColor === "string" &&
      HEX_COLOR_RE.test(symbolColor)
    ) {
      win.setTitleBarOverlay({
        color: backgroundColor,
        symbolColor,
        height: TITLEBAR_HEIGHT,
      });
    }
  });
  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (targetUrl === entryUrl.href) return;
    console.warn(`[haoAgent Desktop] Blocked unexpected main-frame navigation to ${targetUrl}`);
    event.preventDefault();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      `[haoAgent Desktop] render-process-gone: reason=${details.reason} exitCode=${details.exitCode}`
    );
    restoreTitleBarOverlay(win);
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
    trashItem: (fullPath) => shell.trashItem(fullPath),
    openInEditor: async (fullPath) => {
      // Cross-platform lookup for popular editors on PATH (cursor / code) with shell: false;
      // Windows .cmd shims are unwrapped directly to avoid cmd.exe argument injection.
      const resolved = resolveExternalEditorCommand(fullPath, ["cursor", "code"]);
      if (resolved) {
        const { spawn } = await import("node:child_process");
        try {
          await new Promise<void>((resolve, reject) => {
            const child = spawn(resolved.file, resolved.args, {
              detached: true,
              stdio: "ignore",
              shell: false,
              env: resolved.env,
            });
            child.once("error", reject);
            child.once("spawn", () => {
              child.unref();
              resolve();
            });
          });
          return "";
        } catch {
          // Fall through to OS default app below.
        }
      }
      return shell.openPath(fullPath);
    },
  });
  registerDownloadFileIpc(win.webContents.ipc, {
    isTrustedFrame: (frame) => frame === win.webContents.mainFrame && frame?.url === entryUrl.href,
    getLocale: getDesktopLocale,
    saveDialogTitle: dtCurrent("dialog.saveRemoteFileTitle"),
    showSaveDialog: async (options) => {
      const result = await dialog.showSaveDialog(win, {
        title: options.title,
        defaultPath: options.defaultPath,
      });
      return result.canceled || !result.filePath ? null : result.filePath;
    },
    fetch: (url, token) => fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
    }),
    getCapability: () => {
      if (!daemonProc?.connected) return null;
      return sshAccess.get(daemonProc)?.control ?? null;
    },
    daemonBaseUrl: activeDaemonUrl,
  });
  win.on("close", event => {
    if (closeApproved) return;
    event.preventDefault();
    void requestClose(win, "close");
  });
  win.on("closed", () => {
    clearDevLoadRetry();
    mainWindow = null;
  });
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
        getDaemon: () => daemonProc, baseUrl: activeDaemonUrl, icon: APP_ICON, terminalHost,
        runtimeEnv: runtimeFallbackEnv,
        sshDesktop: () => daemonProc?.connected ? sshAccess.get(daemonProc) : undefined,
        registerChildDownloads: (child, childEntry, childChannelId) => registerDownloadFileIpc(child.webContents.ipc, {
          isTrustedFrame: (frame) => frame === child.webContents.mainFrame && frame?.url === childEntry,
          getLocale: getDesktopLocale,
          saveDialogTitle: dtCurrent("dialog.saveRemoteFileTitle"),
          showSaveDialog: async (options) => {
            const result = await dialog.showSaveDialog(child, {
              title: options.title,
              defaultPath: options.defaultPath,
            });
            return result.canceled || !result.filePath ? null : result.filePath;
          },
          fetch: (url, token) => fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            redirect: "error",
          }),
          getCapability: () => {
            if (!daemonProc?.connected) return null;
            return sshAccess.get(daemonProc)?.control ?? null;
          },
          daemonBaseUrl: activeDaemonUrl,
          allowedChannelId: childChannelId,
        }),
        persistence: { stateDir: app.getPath("userData"), daemonPath: terminalDaemon },
      })
    : undefined;
  terminals = sessionWindows?.terminals;
  updateSecurityGuardConfig({ daemonPort: activeDaemonPort });
  registerBrowserBridge(win, entryUrl.href);
  registerNotificationBridge(mainWindow, entryUrl.href, APP_ICON);
  if (pendingFocusAfterWindowReady) {
    pendingFocusAfterWindowReady = false;
    focusExistingWindow(mainWindow);
  }
  if (parallelBoot) {
    if (!mainWindow.isDestroyed()) {
      await mainWindow.loadURL(entryUrl.href).catch(() => {
        // http(s) dev entries retry via did-fail-load
      });
    }
  } else {
    // Overlap BrowserWindow/bridge setup with daemon boot, then load once daemon is ready so the UI boots cleanly.
    await daemonReady;
    if (!mainWindow.isDestroyed()) {
      await mainWindow.loadURL(entryUrl.href);
    }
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

const isPrimaryInstance = acquireSingleInstanceLock(
  app,
  () => mainWindow,
  () => {
    pendingFocusAfterWindowReady = true;
  },
);

if (isPrimaryInstance) {
  app.whenReady().then(async () => {
    app.setName("haoAgent");
    if (process.platform === "win32") {
      app.setAppUserModelId(APP_USER_MODEL_ID);
      ensureDevStartMenuShortcut();
    }
    configureAboutPanel();
    ensureStartupStateLoaded();
    await ensureDaemonPortResolved();
    const plan = computeBootPlan();
    if (plan === "play") {
      // Parallel boot: show window immediately while daemon probes/spawns in background.
      void startDaemonIfNeeded();
      await createMainWindow(undefined, true);
    } else {
      const { ready: daemonReady } = await startDaemonIfNeeded();
      await createMainWindow(daemonReady, false);
    }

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
    if (isOwnedDaemonRunning(daemonProc)) {
      event.preventDefault();
      void shutdownDaemonGracefully().finally(() => app.quit());
    }
  });

  app.on("will-quit", () => {
    headlessFallbackBridge.stop();
    disposeAllHeadlessGuests();
    if (isOwnedDaemonRunning(daemonProc) && daemonProc && !daemonProc.killed) {
      forceKillDaemon(daemonProc);
    }
  });
}
