import { BrowserWindow, session } from "electron";
import type { BrowserAgentOpPayload, BrowserAgentOpRequest, BrowserAgentOpResult } from "@haoagent/shared";
import { executeBrowserAgentOp } from "./action-executor.js";
import { disposeCdpSession } from "./cdp-session.js";
import { attachDownloadManager, markGuestAgentActive, registerGuestChannelForDownloads } from "./download-manager.js";
import { applyProxyToSession } from "./proxy-manager.js";
import { attachSecurityGuard } from "./security-guard.js";

const HEADLESS_IDLE_TTL_MS = 5 * 60_000;
const FALLBACK_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_HEADLESS_PARTITION = "persist:haoagent-browser-default";

interface HeadlessGuestEntry {
  win: BrowserWindow;
  channelId: string;
  spaceId: string;
  partition: string;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
}

const pool = new Map<string, HeadlessGuestEntry>();
const pendingCreations = new Map<string, Promise<BrowserWindow>>();
let poolGeneration = 0;

function keyFor(channelId: string, spaceId: string, partition: string): string {
  return `${channelId}::${spaceId || "default"}::${partition}`;
}

function scheduleEviction(entry: HeadlessGuestEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    disposeHeadlessGuest(entry.channelId, entry.partition, entry.spaceId);
  }, HEADLESS_IDLE_TTL_MS);
  entry.idleTimer.unref?.();
}

export function disposeHeadlessGuest(channelId: string, partition: string, spaceId = "default"): void {
  const key = keyFor(channelId, spaceId, partition);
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

export function disposeHeadlessGuestsForSpace(channelId: string, spaceId = "default"): void {
  const normalizedSpace = spaceId.trim() || "default";
  const prefix = `${channelId}::${normalizedSpace}::`;
  for (const [key, entry] of Array.from(pool.entries())) {
    if (key.startsWith(prefix)) {
      disposeHeadlessGuest(entry.channelId, entry.partition, entry.spaceId);
    }
  }
}

export function disposeAllHeadlessGuests(): void {
  poolGeneration += 1;
  for (const entry of Array.from(pool.values())) {
    disposeHeadlessGuest(entry.channelId, entry.partition, entry.spaceId);
  }
}

export async function getOrCreateHeadlessGuest(
  channelId: string,
  partition: string,
  spaceId = "default"
): Promise<BrowserWindow> {
  const normalizedSpace = spaceId.trim() || "default";
  const key = keyFor(channelId, normalizedSpace, partition);
  const existing = pool.get(key);
  if (existing && !existing.win.isDestroyed()) {
    existing.lastUsedAt = Date.now();
    scheduleEviction(existing);
    return existing.win;
  }
  if (existing) pool.delete(key);

  const inFlight = pendingCreations.get(key);
  if (inFlight) return inFlight;

  const myGen = poolGeneration;
  const creation = (async (): Promise<BrowserWindow> => {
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

    if (myGen !== poolGeneration) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // ignore shutdown error
      }
      throw new Error("Headless guest pool was disposed during creation");
    }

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
      spaceId: normalizedSpace,
      partition,
      idleTimer: null,
      lastUsedAt: Date.now(),
    };
    pool.set(key, entry);
    scheduleEviction(entry);
    return win;
  })();

  pendingCreations.set(key, creation);
  try {
    return await creation;
  } finally {
    if (pendingCreations.get(key) === creation) {
      pendingCreations.delete(key);
    }
  }
}

/**
 * Execute a browser agent operation on an offscreen hidden BrowserWindow
 * sharing the exact same Electron session partition as visible <webview> tabs.
 * Isolated by `(channelId, spaceId, partition)`.
 * Used as fallback when no desktop window claims a `browser.op_requested` within 800ms.
 */
export async function executeHeadlessBrowserOp(params: {
  channelId: string;
  spaceId?: string;
  partition: string;
  op: BrowserAgentOpPayload;
}): Promise<BrowserAgentOpResult> {
  const spaceId = params.spaceId?.trim() || params.op.spaceId?.trim() || "default";
  const win = await getOrCreateHeadlessGuest(params.channelId, params.partition, spaceId);
  const wc = win.webContents;
  markGuestAgentActive(wc.id);
  return executeBrowserAgentOp(wc, {
    ...params.op,
    channelId: params.op.channelId || params.channelId,
    spaceId,
  });
}

function profileToPartition(profile?: BrowserAgentOpPayload["profile"]): string {
  if (profile === "work") return "persist:haoagent-browser-work";
  if (profile === "isolated") return "haoagent-browser-isolated";
  return DEFAULT_HEADLESS_PARTITION;
}

/**
 * Main-process fallback bridge connecting to the daemon WebSocket bus.
 * When no renderer window claims a `browser.op_requested` within 800ms, the daemon
 * emits `browser.op_fallback_requested`, which this bridge executes inside the
 * isolated hidden `BrowserWindow` pool and posts back to `/api/v1/browser/ops/:opId/result`.
 */
export class HeadlessFallbackBridge {
  private daemonUrl = "";
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;

  start(daemonUrl: string): void {
    const clean = daemonUrl.trim().replace(/\/+$/, "");
    if (!clean) return;
    if (!this.stopped && this.daemonUrl === clean) return;
    this.stop();
    this.daemonUrl = clean;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.stopped || !this.daemonUrl) return;
    const WsCtor = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (typeof WsCtor !== "function") return;
    const wsUrl = `${this.daemonUrl.replace(/^http/i, "ws")}/ws`;
    let socket: WebSocket;
    try {
      socket = new WsCtor(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    socket.addEventListener("open", () => {
      if (this.ws !== socket) return;
      try {
        socket.send(
          JSON.stringify({
            type: "subscribe",
            channelIds: [],
            globalEvents: ["browser.op_fallback_requested"],
          })
        );
      } catch {
        // ignore subscribe send errors; close/reconnect handles recovery
      }
    });
    socket.addEventListener("message", (event) => {
      try {
        const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
        if (!raw.includes('"browser.op_fallback_requested"')) return;
        const envelope = JSON.parse(raw) as {
          event?: { type?: string; op?: BrowserAgentOpRequest };
        };
        if (envelope?.event?.type === "browser.op_fallback_requested" && envelope.event.op) {
          void this.handleFallbackOp(envelope.event.op);
        }
      } catch {
        // ignore malformed WS frames
      }
    });
    socket.addEventListener("close", () => {
      if (this.ws === socket) this.ws = null;
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => {
      // close listener handles reconnect
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, FALLBACK_RECONNECT_DELAY_MS);
    this.reconnectTimer.unref?.();
  }

  private async handleFallbackOp(op: BrowserAgentOpRequest): Promise<void> {
    const spaceId = op.payload.spaceId?.trim() || op.botId || "default";
    const partition = profileToPartition(op.payload.profile);
    let result: BrowserAgentOpResult;
    try {
      if (op.payload.action === "close_tab") {
        if (op.payload.profile) {
          disposeHeadlessGuest(op.channelId, partition, spaceId);
        } else {
          disposeHeadlessGuestsForSpace(op.channelId, spaceId);
        }
        result = { ok: true, data: { closed: op.tabId ?? spaceId, headless: true } };
      } else if (op.payload.action === "open_tab") {
        const url = (op.payload.url || "").trim();
        if (url) {
          const navRes = await executeHeadlessBrowserOp({
            channelId: op.channelId,
            spaceId,
            partition,
            op: { action: "navigate", navAction: "goto", url, spaceId },
          });
          result = navRes.ok
            ? { ok: true, data: { headless: true, spaceId, url: (navRes.data as { url?: string } | undefined)?.url || url }, effects: navRes.effects }
            : navRes;
        } else {
          await getOrCreateHeadlessGuest(op.channelId, partition, spaceId);
          result = { ok: true, data: { headless: true, spaceId, url: "" } };
        }
      } else {
        result = await executeHeadlessBrowserOp({
          channelId: op.channelId,
          spaceId,
          partition,
          op: op.payload,
        });
      }
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      await fetch(`${this.daemonUrl}/api/v1/browser/ops/${encodeURIComponent(op.opId)}/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(result),
      });
    } catch {
      // daemon may be shutting down
    }
  }
}
