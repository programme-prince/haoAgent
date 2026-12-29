import { BrowserWindow, session } from "electron";
import type { BrowserAgentOpPayload, BrowserAgentOpResult } from "@haoagent/shared";
import { executeBrowserAgentOp } from "./action-executor.js";
import { disposeCdpSession } from "./cdp-session.js";
import { attachDownloadManager, markGuestAgentActive, registerGuestChannelForDownloads } from "./download-manager.js";
import { applyProxyToSession } from "./proxy-manager.js";
import { attachSecurityGuard } from "./security-guard.js";

const HEADLESS_IDLE_TTL_MS = 5 * 60_000;

interface HeadlessGuestEntry {
  win: BrowserWindow;
  channelId: string;
  partition: string;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
}

const pool = new Map<string, HeadlessGuestEntry>();

function keyFor(channelId: string, partition: string): string {
  return `${channelId}::${partition}`;
}

function scheduleEviction(entry: HeadlessGuestEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    disposeHeadlessGuest(entry.channelId, entry.partition);
  }, HEADLESS_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
}

export function disposeHeadlessGuest(channelId: string, partition: string): void {
  const key = keyFor(channelId, partition);
  const entry = pool.get(key);
  if (!entry) return;
  pool.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  try {
    if (!entry.win.isDestroyed()) {
      disposeCdpSession(entry.win.webContents.id);
      entry.win.destroy();
    }
  } catch {
    // ignore shutdown error
  }
}

export function disposeAllHeadlessGuests(): void {
  for (const entry of Array.from(pool.values())) {
    disposeHeadlessGuest(entry.channelId, entry.partition);
  }
}

export async function getOrCreateHeadlessGuest(
  channelId: string,
  partition: string
): Promise<BrowserWindow> {
  const key = keyFor(channelId, partition);
  const existing = pool.get(key);
  if (existing && !existing.win.isDestroyed()) {
    existing.lastUsedAt = Date.now();
    scheduleEviction(existing);
    return existing.win;
  }
  if (existing) pool.delete(key);

  const ses = session.fromPartition(partition);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  attachSecurityGuard(ses, partition, {
    isAgentGuest: (wcId) => Boolean(wcId),
  });
  attachDownloadManager(ses, partition);
  await applyProxyToSession(ses, partition).catch(() => {});

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 800,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  registerGuestChannelForDownloads(win.webContents.id, channelId);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.once("closed", () => {
    const current = pool.get(key);
    if (current?.win === win) {
      if (current.idleTimer) clearTimeout(current.idleTimer);
      disposeCdpSession(win.webContents.id);
      pool.delete(key);
    }
  });

  const entry: HeadlessGuestEntry = {
    win,
    channelId,
    partition,
    idleTimer: null,
    lastUsedAt: Date.now(),
  };
  pool.set(key, entry);
  scheduleEviction(entry);
  return win;
}

/**
 * Execute a browser agent operation on an offscreen hidden BrowserWindow
 * sharing the exact same Electron session partition as visible <webview> tabs.
 * Used as fallback when no desktop window claims a `browser.op_requested` within 800ms.
 */
export async function executeHeadlessBrowserOp(params: {
  channelId: string;
  partition: string;
  op: BrowserAgentOpPayload;
}): Promise<BrowserAgentOpResult> {
  const win = await getOrCreateHeadlessGuest(params.channelId, params.partition);
  const wc = win.webContents;
  markGuestAgentActive(wc.id);
  return executeBrowserAgentOp(wc, {
    ...params.op,
    channelId: params.op.channelId || params.channelId,
  });
}
