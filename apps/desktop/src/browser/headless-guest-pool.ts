import { BrowserWindow, session } from "electron";
import type { BrowserAgentOpPayload, BrowserAgentOpRequest, BrowserAgentOpResult } from "@haoagent/shared";
import { executeBrowserAgentOp } from "./action-executor.js";
import { disposeCdpSession } from "./cdp-session.js";
import {
  attachDownloadManager,
  markGuestAgentActive,
  registerGuestChannelForDownloads,
  releaseGuestDownloadState,
} from "./download-manager.js";
import { applyProxyToSession } from "./proxy-manager.js";
import { attachSecurityGuard } from "./security-guard.js";

export const DEFAULT_MAX_HEADLESS_GUESTS = 6;
export const DEFAULT_HEADLESS_IDLE_TTL_MS = 90_000;
const FALLBACK_RECONNECT_DELAY_MS = 3_000;
const DEFAULT_HEADLESS_PARTITION = "persist:haoagent-browser-default";

let maxHeadlessGuests = DEFAULT_MAX_HEADLESS_GUESTS;
let headlessIdleTtlMs = DEFAULT_HEADLESS_IDLE_TTL_MS;

export function configureHeadlessGuestPool(options: {
  maxGuests?: number;
  idleTtlMs?: number;
}): void {
  const prevMax = maxHeadlessGuests;
  if (typeof options.maxGuests === "number" && Number.isFinite(options.maxGuests) && options.maxGuests >= 1) {
    maxHeadlessGuests = Math.floor(options.maxGuests);
  }
  if (typeof options.idleTtlMs === "number" && Number.isFinite(options.idleTtlMs) && options.idleTtlMs >= 0) {
    headlessIdleTtlMs = Math.floor(options.idleTtlMs);
  }
  if (maxHeadlessGuests > prevMax) {
    wakeAllSlotWaiters();
  }
}

export function getHeadlessGuestPoolStats(): {
  total: number;
  active: number;
  pending: number;
  waiting: number;
  maxGuests: number;
  idleTtlMs: number;
} {
  let active = 0;
  for (const entry of pool.values()) {
    if (entry.activeOps > 0) active += 1;
  }
  return {
    total: pool.size,
    active,
    pending: pendingCreations.size,
    waiting: slotWaiters.length,
    maxGuests: maxHeadlessGuests,
    idleTtlMs: headlessIdleTtlMs,
  };
}

interface HeadlessGuestEntry {
  win: BrowserWindow;
  channelId: string;
  spaceId: string;
  partition: string;
  idleTimer: NodeJS.Timeout | null;
  lastUsedAt: number;
  activeOps: number;
}

const pool = new Map<string, HeadlessGuestEntry>();
const pendingCreations = new Map<string, Promise<BrowserWindow>>();
const cancelledCreations = new WeakSet<Promise<BrowserWindow>>();
const slotWaiters: Array<() => void> = [];
let poolGeneration = 0;

function keyFor(channelId: string, spaceId: string, partition: string): string {
  return `${channelId}::${spaceId || "default"}::${partition}`;
}

function wakeSlotWaiter(): void {
  const next = slotWaiters.shift();
  if (next) next();
}

function wakeAllSlotWaiters(): void {
  while (slotWaiters.length > 0) {
    const next = slotWaiters.shift();
    if (next) next();
  }
}

function waitForPoolSlot(): Promise<void> {
  return new Promise<void>((resolve) => {
    slotWaiters.push(resolve);
  });
}

function evictOneIdleGuest(): boolean {
  for (const [k, entry] of Array.from(pool.entries())) {
    if (entry.win.isDestroyed()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      pool.delete(k);
      return true;
    }
  }
  let lru: HeadlessGuestEntry | null = null;
  for (const entry of pool.values()) {
    if (entry.activeOps > 0) continue;
    if (!lru || entry.lastUsedAt < lru.lastUsedAt) {
      lru = entry;
    }
  }
  if (!lru) return false;
  disposeHeadlessGuest(lru.channelId, lru.partition, lru.spaceId);
  return true;
}

function scheduleEviction(entry: HeadlessGuestEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (entry.activeOps > 0) return;
  entry.idleTimer = setTimeout(() => {
    if (entry.activeOps > 0) return;
    disposeHeadlessGuest(entry.channelId, entry.partition, entry.spaceId);
  }, headlessIdleTtlMs);
  entry.idleTimer.unref?.();
}

export function disposeHeadlessGuest(channelId: string, partition: string, spaceId = "default"): void {
  const key = keyFor(channelId, spaceId, partition);
  const inFlight = pendingCreations.get(key);
  if (inFlight) {
    cancelledCreations.add(inFlight);
  }
  const entry = pool.get(key);
  if (!entry) return;
  pool.delete(key);
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  try {
    if (!entry.win.isDestroyed()) {
      const wcId = entry.win.webContents.id;
      disposeCdpSession(wcId);
      releaseGuestDownloadState(wcId);
      entry.win.destroy();
    }
  } catch {
    // ignore shutdown error
  }
  wakeSlotWaiter();
}

export function disposeHeadlessGuestsForSpace(channelId: string, spaceId = "default"): void {
  const normalizedSpace = spaceId.trim() || "default";
  const prefix = `${channelId}::${normalizedSpace}::`;
  for (const [key, inFlight] of Array.from(pendingCreations.entries())) {
    if (key.startsWith(prefix)) {
      cancelledCreations.add(inFlight);
    }
  }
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
  wakeAllSlotWaiters();
}

async function acquireOrCreateHeadlessGuest(
  channelId: string,
  partition: string,
  spaceId: string,
  acquireLease: boolean
): Promise<{ win: BrowserWindow; entry?: HeadlessGuestEntry }> {
  const normalizedSpace = spaceId.trim() || "default";
  const key = keyFor(channelId, normalizedSpace, partition);
  const myGen = poolGeneration;

  while (true) {
    if (myGen !== poolGeneration) {
      throw new Error("Headless guest pool was disposed during creation");
    }
    const existing = pool.get(key);
    if (existing && !existing.win.isDestroyed()) {
      existing.lastUsedAt = Date.now();
      pool.delete(key);
      pool.set(key, existing);
      if (acquireLease) {
        existing.activeOps += 1;
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer);
          existing.idleTimer = null;
        }
      } else {
        scheduleEviction(existing);
      }
      return { win: existing.win, entry: existing };
    }
    if (existing) {
      if (existing.idleTimer) clearTimeout(existing.idleTimer);
      pool.delete(key);
    }

    const inFlight = pendingCreations.get(key);
    if (inFlight) {
      const win = await inFlight;
      if (win.isDestroyed()) continue;
      const entry = pool.get(key);
      if (entry?.win === win) {
        entry.lastUsedAt = Date.now();
        pool.delete(key);
        pool.set(key, entry);
        if (acquireLease) {
          entry.activeOps += 1;
          if (entry.idleTimer) {
            clearTimeout(entry.idleTimer);
            entry.idleTimer = null;
          }
        } else {
          scheduleEviction(entry);
        }
        return { win, entry };
      }
      continue;
    }

    if (pool.size + pendingCreations.size < maxHeadlessGuests) {
      break;
    }
    if (evictOneIdleGuest()) {
      continue;
    }
    await waitForPoolSlot();
  }

  let creation!: Promise<BrowserWindow>;
  creation = (async (): Promise<BrowserWindow> => {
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

    if (myGen !== poolGeneration || cancelledCreations.has(creation)) {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        // ignore shutdown error
      }
      throw new Error("Headless guest pool was disposed during creation");
    }

    const wcId = win.webContents.id;
    registerGuestChannelForDownloads(wcId, channelId);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.once("closed", () => {
      releaseGuestDownloadState(wcId);
      const current = pool.get(key);
      if (current?.win === win) {
        if (current.idleTimer) clearTimeout(current.idleTimer);
        disposeCdpSession(wcId);
        pool.delete(key);
        wakeSlotWaiter();
      }
    });

    const entry: HeadlessGuestEntry = {
      win,
      channelId,
      spaceId: normalizedSpace,
      partition,
      idleTimer: null,
      lastUsedAt: Date.now(),
      activeOps: acquireLease ? 1 : 0,
    };
    pool.set(key, entry);
    if (!acquireLease) {
      scheduleEviction(entry);
    }
    return win;
  })();

  pendingCreations.set(key, creation);
  try {
    const win = await creation;
    return { win, entry: pool.get(key) };
  } finally {
    if (pendingCreations.get(key) === creation) {
      pendingCreations.delete(key);
      wakeSlotWaiter();
    }
  }
}

export async function getOrCreateHeadlessGuest(
  channelId: string,
  partition: string,
  spaceId = "default"
): Promise<BrowserWindow> {
  const { win } = await acquireOrCreateHeadlessGuest(channelId, partition, spaceId, false);
  return win;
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
  const key = keyFor(params.channelId, spaceId, params.partition);
  const { win, entry } = await acquireOrCreateHeadlessGuest(params.channelId, params.partition, spaceId, true);
  try {
    const wc = win.webContents;
    markGuestAgentActive(wc.id);
    return await executeBrowserAgentOp(wc, {
      ...params.op,
      channelId: params.op.channelId || params.channelId,
      spaceId,
    });
  } finally {
    if (entry && entry.win === win && pool.get(key) === entry) {
      entry.activeOps = Math.max(0, entry.activeOps - 1);
      entry.lastUsedAt = Date.now();
      scheduleEviction(entry);
      if (entry.activeOps === 0) wakeSlotWaiter();
    }
  }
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
