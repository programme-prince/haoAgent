import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_BROWSER_DOWNLOAD_PREFERENCES,
  type BrowserDownloadPreferences,
  type BrowserDownloadRecord,
} from "@haoagent/shared";

const MAX_DOWNLOAD_RECORDS = 100;
const AGENT_ACTIVE_WINDOW_MS = 15_000;

export const DANGEROUS_DOWNLOAD_EXTENSIONS = new Set([
  ".exe",
  ".msi",
  ".msix",
  ".bat",
  ".cmd",
  ".ps1",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".scr",
  ".hta",
  ".cpl",
  ".jar",
  ".dmg",
  ".pkg",
  ".command",
  ".appimage",
  ".sh",
  ".deb",
  ".rpm",
]);

const DANGEROUS_MIME_TYPES = new Set([
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/x-msi",
  "application/x-executable",
  "application/x-mach-binary",
  "application/x-apple-diskimage",
  "application/x-sh",
  "application/java-archive",
]);

export function sanitizeDownloadFilename(raw: string): string {
  const base = path.basename(raw || "download")
    .replace(/[\0-\x1f<>:"/\\|?*]/g, "_")
    .replace(/\.+$/g, "")
    .trim();
  if (!base || base === "." || base === "..") return "download";
  // Avoid Windows reserved device names
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(base)) {
    return `_${base}`;
  }
  return base.slice(0, 180);
}

export function avoidClobberPath(dir: string, filename: string, exists: (p: string) => boolean = fs.existsSync): string {
  const safeName = sanitizeDownloadFilename(filename);
  const candidate = path.join(dir, safeName);
  if (!exists(candidate)) return candidate;
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i < 1000; i += 1) {
    const next = path.join(dir, `${stem} (${i})${ext}`);
    if (!exists(next)) return next;
  }
  return path.join(dir, `${stem}-${crypto.randomBytes(3).toString("hex")}${ext}`);
}

export function evaluateDownloadDanger(params: {
  filename: string;
  mimeType: string;
  totalBytes: number;
  maxFileSizeMb: number;
}): { dangerous: boolean; reason?: string } {
  const ext = path.extname(params.filename || "").toLowerCase();
  if (ext && DANGEROUS_DOWNLOAD_EXTENSIONS.has(ext)) {
    return {
      dangerous: true,
      reason: `Executable or script file type (${ext}) requires confirmation before downloading`,
    };
  }
  const mime = (params.mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime && DANGEROUS_MIME_TYPES.has(mime)) {
    return {
      dangerous: true,
      reason: `Potentially dangerous MIME type (${mime}) requires confirmation before downloading`,
    };
  }
  const maxBytes = Math.max(1, params.maxFileSizeMb || 500) * 1024 * 1024;
  if (params.totalBytes > 0 && params.totalBytes > maxBytes) {
    return {
      dangerous: true,
      reason: `File exceeds configured size limit (${Math.round(params.totalBytes / (1024 * 1024))} MB > ${params.maxFileSizeMb} MB)`,
    };
  }
  return { dangerous: false };
}

export interface DownloadItemLike {
  getURL: () => string;
  getFilename: () => string;
  getMimeType: () => string;
  getTotalBytes: () => number;
  getReceivedBytes: () => number;
  getSavePath: () => string;
  setSavePath: (savePath: string) => void;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  isPaused: () => boolean;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface DownloadSessionLike {
  on: (event: "will-download", listener: (event: any, item: any, webContents?: any) => void) => unknown;
}

interface ManagedDownloadEntry {
  record: BrowserDownloadRecord;
  item: DownloadItemLike;
  lastBytes: number;
  lastAt: number;
}

let activePrefs: BrowserDownloadPreferences = { ...DEFAULT_BROWSER_DOWNLOAD_PREFERENCES };
let defaultUserDownloadsDir = "";
let defaultAppDataDir = "";
const MAX_TRACKED_GUEST_DOWNLOAD_STATE = 256;
const configuredDownloadSessions = new WeakSet<object>();
const entriesById = new Map<string, ManagedDownloadEntry>();
const guestChannelMap = new Map<number, string>();
const guestAgentOpAtMap = new Map<number, number>();

function setBoundedGuestEntry<V>(map: Map<number, V>, key: number, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_GUEST_DOWNLOAD_STATE) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
let downloadUpdateListener: ((record: BrowserDownloadRecord) => void) | null = null;
let dangerGuardListener: ((record: BrowserDownloadRecord) => void) | null = null;
let showSaveDialogHook: ((opts: { defaultPath: string; filename: string }) => Promise<string | null>) | null = null;

export function configureDownloadManagerPaths(opts: {
  userDownloadsDir: string;
  appDataDir: string;
  showSaveDialog?: (opts: { defaultPath: string; filename: string }) => Promise<string | null>;
}): void {
  defaultUserDownloadsDir = opts.userDownloadsDir;
  defaultAppDataDir = opts.appDataDir;
  if (opts.showSaveDialog) {
    showSaveDialogHook = opts.showSaveDialog;
  }
}

export function setDownloadPreferences(prefs: Partial<BrowserDownloadPreferences>): void {
  activePrefs = {
    customDir: typeof prefs.customDir === "string" ? prefs.customDir.trim() : activePrefs.customDir,
    saveBotDownloadsInAppData:
      typeof prefs.saveBotDownloadsInAppData === "boolean"
        ? prefs.saveBotDownloadsInAppData
        : activePrefs.saveBotDownloadsInAppData,
    maxFileSizeMb:
      typeof prefs.maxFileSizeMb === "number" && Number.isFinite(prefs.maxFileSizeMb)
        ? Math.max(1, Math.min(10240, Math.round(prefs.maxFileSizeMb)))
        : activePrefs.maxFileSizeMb,
    askEachTimeForManual:
      typeof prefs.askEachTimeForManual === "boolean"
        ? prefs.askEachTimeForManual
        : activePrefs.askEachTimeForManual,
  };
}

export function getDownloadPreferences(): BrowserDownloadPreferences {
  return { ...activePrefs };
}

export function setDownloadUpdateListener(listener: ((record: BrowserDownloadRecord) => void) | null): void {
  downloadUpdateListener = listener;
}

export function setDownloadDangerGuardListener(listener: ((record: BrowserDownloadRecord) => void) | null): void {
  dangerGuardListener = listener;
}

export function registerGuestChannelForDownloads(guestId: number, channelId: string): void {
  if (Number.isInteger(guestId) && guestId > 0 && channelId) {
    setBoundedGuestEntry(guestChannelMap, guestId, channelId);
  }
}

export function markGuestAgentActive(guestId: number): void {
  if (Number.isInteger(guestId) && guestId > 0) {
    setBoundedGuestEntry(guestAgentOpAtMap, guestId, Date.now());
  }
}

export function releaseGuestDownloadState(guestId: number): void {
  if (Number.isInteger(guestId) && guestId > 0) {
    guestChannelMap.delete(guestId);
    guestAgentOpAtMap.delete(guestId);
  }
}

export function getGuestDownloadStateCounts(): { channels: number; agentOps: number } {
  return { channels: guestChannelMap.size, agentOps: guestAgentOpAtMap.size };
}

export function isGuestAgentActive(guestId?: number, now = Date.now()): boolean {
  if (!guestId) return false;
  const last = guestAgentOpAtMap.get(guestId);
  return typeof last === "number" && now - last <= AGENT_ACTIVE_WINDOW_MS;
}

export function resolveControlledDownloadDir(params: {
  triggeredBy: "agent" | "user";
  channelId?: string;
}): string {
  if (params.triggeredBy === "agent" && activePrefs.saveBotDownloadsInAppData && defaultAppDataDir) {
    const safeChannel = (params.channelId || "general").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    return path.join(defaultAppDataDir, "browser-downloads", safeChannel);
  }
  if (activePrefs.customDir) {
    return activePrefs.customDir;
  }
  if (defaultUserDownloadsDir) {
    return path.join(defaultUserDownloadsDir, "haoAgent");
  }
  return path.join(defaultAppDataDir || process.cwd(), "browser-downloads");
}

function pruneRecords(): void {
  if (entriesById.size <= MAX_DOWNLOAD_RECORDS) return;
  const sorted = Array.from(entriesById.values()).sort((a, b) => a.record.startedAt - b.record.startedAt);
  for (const entry of sorted) {
    if (entriesById.size <= MAX_DOWNLOAD_RECORDS) break;
    if (
      entry.record.state === "completed" ||
      entry.record.state === "cancelled" ||
      entry.record.state === "interrupted" ||
      entry.record.state === "blocked"
    ) {
      entriesById.delete(entry.record.id);
    }
  }
}

function emitUpdate(record: BrowserDownloadRecord): void {
  downloadUpdateListener?.({ ...record });
}

export function attachDownloadManager(ses: DownloadSessionLike, partition: string): void {
  if (configuredDownloadSessions.has(ses as object)) return;
  configuredDownloadSessions.add(ses as object);

  ses.on("will-download", (_event, rawItem, rawWebContents) => {
    const item = rawItem as DownloadItemLike;
    const webContents = rawWebContents as { id?: number } | undefined;
    const guestId = webContents?.id;
    const channelId = guestId ? guestChannelMap.get(guestId) : undefined;
    const triggeredBy: "agent" | "user" = isGuestAgentActive(guestId) ? "agent" : "user";
    const filename = sanitizeDownloadFilename(item.getFilename());
    const url = item.getURL();
    const mimeType = item.getMimeType() || "";
    const totalBytes = item.getTotalBytes() || 0;

    const targetDir = resolveControlledDownloadDir({ triggeredBy, channelId });
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch {
      // Fallback handled by Chromium if directory cannot be created
    }

    const defaultSavePath = avoidClobberPath(targetDir, filename);
    // CRITICAL: Always call setSavePath synchronously during Bot-driven downloads so
    // Chromium NEVER opens a native Save As dialog that hangs the main thread!
    item.setSavePath(defaultSavePath);

    const danger = evaluateDownloadDanger({
      filename,
      mimeType,
      totalBytes,
      maxFileSizeMb: activePrefs.maxFileSizeMb,
    });

    const id = `bdl_${crypto.randomBytes(6).toString("hex")}`;
    const record: BrowserDownloadRecord = {
      id,
      guestId,
      channelId,
      partition,
      url,
      filename,
      savePath: defaultSavePath,
      mimeType,
      totalBytes,
      receivedBytes: item.getReceivedBytes() || 0,
      speedBytesPerSec: 0,
      state: danger.dangerous ? "pending_approval" : "progressing",
      triggeredBy,
      ...(danger.reason ? { dangerReason: danger.reason } : {}),
      startedAt: Date.now(),
    };

    const entry: ManagedDownloadEntry = {
      record,
      item,
      lastBytes: record.receivedBytes,
      lastAt: Date.now(),
    };
    entriesById.set(id, entry);
    pruneRecords();

    if (danger.dangerous) {
      try {
        item.pause();
      } catch {
        // ignore
      }
      emitUpdate(record);
      dangerGuardListener?.({ ...record });
    } else if (triggeredBy === "user" && activePrefs.askEachTimeForManual && showSaveDialogHook) {
      try {
        item.pause();
      } catch {
        // ignore
      }
      emitUpdate(record);
      void showSaveDialogHook({ defaultPath: defaultSavePath, filename })
        .then((chosen) => {
          if (!chosen) {
            record.state = "cancelled";
            try {
              item.cancel();
            } catch {
              // ignore
            }
            emitUpdate(record);
            return;
          }
          record.savePath = chosen;
          try {
            item.setSavePath(chosen);
            item.resume();
          } catch {
            // ignore
          }
          record.state = "progressing";
          emitUpdate(record);
        })
        .catch(() => {
          try {
            item.resume();
          } catch {
            // ignore
          }
        });
    } else {
      emitUpdate(record);
    }

    item.on("updated", (_ev, state) => {
      const now = Date.now();
      const received = item.getReceivedBytes() || 0;
      const total = item.getTotalBytes() || record.totalBytes;
      const dtSec = Math.max(0.1, (now - entry.lastAt) / 1000);
      const speed = Math.max(0, Math.round((received - entry.lastBytes) / dtSec));
      entry.lastBytes = received;
      entry.lastAt = now;
      record.receivedBytes = received;
      record.totalBytes = total;
      record.speedBytesPerSec = state === "progressing" ? speed : 0;
      const saved = item.getSavePath();
      if (saved) record.savePath = saved;
      if (record.state !== "pending_approval") {
        if (state === "interrupted") record.state = "interrupted";
        else if (item.isPaused()) record.state = "paused";
        else record.state = "progressing";
      }
      emitUpdate(record);
    });

    item.on("done", (_ev, state) => {
      record.receivedBytes = item.getReceivedBytes() || record.receivedBytes;
      record.totalBytes = item.getTotalBytes() || record.totalBytes;
      record.speedBytesPerSec = 0;
      record.completedAt = Date.now();
      const saved = item.getSavePath();
      if (saved) record.savePath = saved;
      if (record.state === "blocked") {
        // Keep blocked state and attempt cleanup
        try {
          if (record.savePath && fs.existsSync(record.savePath)) {
            fs.unlinkSync(record.savePath);
          }
        } catch {
          // ignore cleanup failure
        }
      } else if (state === "completed") {
        record.state = "completed";
      } else if (state === "cancelled") {
        record.state = "cancelled";
      } else {
        record.state = "interrupted";
        record.error = String(state);
      }
      emitUpdate(record);
      pruneRecords();
    });
  });
}

export function listDownloads(): BrowserDownloadRecord[] {
  return Array.from(entriesById.values())
    .map((e) => ({ ...e.record }))
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function getRecentDownloadsForGuest(guestId: number, sinceMs: number): BrowserDownloadRecord[] {
  return Array.from(entriesById.values())
    .filter((e) => e.record.guestId === guestId && e.record.startedAt >= sinceMs)
    .map((e) => ({ ...e.record }))
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function getDownloadRecord(id: string): BrowserDownloadRecord | undefined {
  const entry = entriesById.get(id);
  return entry ? { ...entry.record } : undefined;
}

export function pauseDownload(id: string): boolean {
  const entry = entriesById.get(id);
  if (!entry || entry.record.state !== "progressing") return false;
  try {
    entry.item.pause();
    entry.record.state = "paused";
    entry.record.speedBytesPerSec = 0;
    emitUpdate(entry.record);
    return true;
  } catch {
    return false;
  }
}

export function resumeDownload(id: string): boolean {
  const entry = entriesById.get(id);
  if (!entry || entry.record.state !== "paused") return false;
  try {
    entry.item.resume();
    entry.record.state = "progressing";
    emitUpdate(entry.record);
    return true;
  } catch {
    return false;
  }
}

export function approveDownload(id: string): boolean {
  const entry = entriesById.get(id);
  if (!entry || entry.record.state !== "pending_approval") return false;
  try {
    entry.record.state = "progressing";
    entry.item.resume();
    emitUpdate(entry.record);
    return true;
  } catch {
    return false;
  }
}

export function denyDownload(id: string): boolean {
  const entry = entriesById.get(id);
  if (!entry) return false;
  if (entry.record.state !== "pending_approval" && entry.record.state !== "progressing" && entry.record.state !== "paused") {
    return false;
  }
  try {
    entry.record.state = "blocked";
    entry.record.speedBytesPerSec = 0;
    entry.item.cancel();
    if (entry.record.savePath && fs.existsSync(entry.record.savePath)) {
      fs.unlinkSync(entry.record.savePath);
    }
    emitUpdate(entry.record);
    return true;
  } catch {
    return false;
  }
}

export function cancelDownload(id: string): boolean {
  const entry = entriesById.get(id);
  if (!entry) return false;
  if (entry.record.state === "completed" || entry.record.state === "cancelled" || entry.record.state === "blocked") {
    return false;
  }
  try {
    entry.record.state = "cancelled";
    entry.record.speedBytesPerSec = 0;
    entry.item.cancel();
    emitUpdate(entry.record);
    return true;
  } catch {
    return false;
  }
}

export function clearCompletedDownloads(): number {
  let removed = 0;
  for (const [id, entry] of entriesById.entries()) {
    if (
      entry.record.state === "completed" ||
      entry.record.state === "cancelled" ||
      entry.record.state === "interrupted" ||
      entry.record.state === "blocked"
    ) {
      entriesById.delete(id);
      removed += 1;
    }
  }
  return removed;
}
