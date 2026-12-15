import type { ToolOutputSnapshot, ToolOutputStatus } from "@haoagent/shared";

export interface ToolOutputStoreOptions {
  maxCharsPerEntry?: number;
  maxEntries?: number;
  flushIntervalMs?: number;
  flushThresholdChars?: number;
  finishedTtlMs?: number;
  onFlush?: (snapshot: ToolOutputSnapshot, delta: string) => void;
}

export interface ToolOutputCallMeta {
  channelId: string;
  messageId: string;
  traceId: string;
  botId: string;
  callId: string;
  toolName?: string;
  command?: string;
  cwd?: string;
  status?: ToolOutputStatus;
  exitCode?: number | null;
  live?: boolean;
}

interface InternalEntry extends ToolOutputSnapshot {
  pendingDelta: string;
  flushTimer: NodeJS.Timeout | null;
  lastAccessMs: number;
  finishedAtMs?: number;
}

const DEFAULT_MAX_CHARS_PER_ENTRY = 256 * 1024;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_FLUSH_INTERVAL_MS = 40;
const DEFAULT_FLUSH_THRESHOLD_CHARS = 16 * 1024;
const DEFAULT_FINISHED_TTL_MS = 30 * 60 * 1000;

function makeKey(messageId: string, callId: string): string {
  return `${messageId}\0${callId}`;
}

/**
 * Volatile, bounded in-memory ring buffer for live AI command output.
 * Intentionally never persisted to SQLite, MEMORY.md, or telemetry.
 */
export class ToolOutputStore {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly maxCharsPerEntry: number;
  private readonly maxEntries: number;
  private readonly flushIntervalMs: number;
  private readonly flushThresholdChars: number;
  private readonly finishedTtlMs: number;
  private readonly onFlush?: (snapshot: ToolOutputSnapshot, delta: string) => void;

  constructor(options: ToolOutputStoreOptions = {}) {
    this.maxCharsPerEntry = Math.max(1024, options.maxCharsPerEntry ?? DEFAULT_MAX_CHARS_PER_ENTRY);
    this.maxEntries = Math.max(4, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.flushIntervalMs = Math.max(0, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.flushThresholdChars = Math.max(256, options.flushThresholdChars ?? DEFAULT_FLUSH_THRESHOLD_CHARS);
    this.finishedTtlMs = Math.max(1000, options.finishedTtlMs ?? DEFAULT_FINISHED_TTL_MS);
    this.onFlush = options.onFlush;
  }

  private toSnapshot(entry: InternalEntry, includeOutput = true): ToolOutputSnapshot {
    return {
      channelId: entry.channelId,
      messageId: entry.messageId,
      traceId: entry.traceId,
      botId: entry.botId,
      callId: entry.callId,
      toolName: entry.toolName,
      command: entry.command,
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      status: entry.status,
      ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
      output: includeOutput ? entry.output : "",
      droppedChars: entry.droppedChars,
      totalChars: entry.totalChars,
      seq: entry.seq,
      live: entry.live,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      ...(entry.finishedAt !== undefined ? { finishedAt: entry.finishedAt } : {}),
    };
  }

  private ensureEntry(meta: ToolOutputCallMeta): InternalEntry {
    const key = makeKey(meta.messageId, meta.callId);
    const now = Date.now();
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastAccessMs = now;
      if (meta.toolName && (!existing.toolName || existing.toolName === "commandExecution")) {
        existing.toolName = meta.toolName;
      }
      if (meta.command && !existing.command) existing.command = meta.command;
      if (meta.cwd && !existing.cwd) existing.cwd = meta.cwd;
      if (meta.live) existing.live = true;
      if (meta.exitCode !== undefined) existing.exitCode = meta.exitCode;
      return existing;
    }

    const iso = new Date(now).toISOString();
    const created: InternalEntry = {
      channelId: meta.channelId,
      messageId: meta.messageId,
      traceId: meta.traceId,
      botId: meta.botId,
      callId: meta.callId,
      toolName: meta.toolName || "commandExecution",
      command: meta.command || "",
      ...(meta.cwd !== undefined ? { cwd: meta.cwd } : {}),
      status: meta.status ?? "running",
      ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
      output: "",
      droppedChars: 0,
      totalChars: 0,
      seq: 0,
      live: Boolean(meta.live),
      startedAt: iso,
      updatedAt: iso,
      pendingDelta: "",
      flushTimer: null,
      lastAccessMs: now,
    };
    this.entries.set(key, created);
    this.prune(now);
    return created;
  }

  registerCall(meta: ToolOutputCallMeta): ToolOutputSnapshot {
    const entry = this.ensureEntry(meta);
    if (meta.toolName) entry.toolName = meta.toolName;
    if (meta.command) entry.command = meta.command;
    if (meta.cwd !== undefined) entry.cwd = meta.cwd;
    if (meta.exitCode !== undefined) entry.exitCode = meta.exitCode;
    if (meta.live) entry.live = true;
    if (meta.status && meta.status !== "running") {
      this.commitPending(entry);
      entry.status = meta.status;
      const now = Date.now();
      entry.updatedAt = new Date(now).toISOString();
      if (!entry.finishedAt) {
        entry.finishedAt = entry.updatedAt;
        entry.finishedAtMs = now;
      }
      this.prune(now);
    } else if (meta.status === "running") {
      entry.status = "running";
    }
    return this.toSnapshot(entry);
  }

  appendDelta(
    meta: Pick<ToolOutputCallMeta, "channelId" | "messageId" | "traceId" | "botId" | "callId">,
    delta: string,
    extra?: { toolName?: string; command?: string; cwd?: string }
  ): void {
    if (!delta) return;
    const entry = this.ensureEntry({
      ...meta,
      toolName: extra?.toolName,
      command: extra?.command,
      cwd: extra?.cwd,
      live: true,
    });
    entry.live = true;
    entry.pendingDelta += delta;
    entry.lastAccessMs = Date.now();
    if (this.flushIntervalMs === 0 || entry.pendingDelta.length >= this.flushThresholdChars) {
      this.commitPending(entry);
    } else if (!entry.flushTimer) {
      entry.flushTimer = setTimeout(() => {
        entry.flushTimer = null;
        this.commitPending(entry);
      }, this.flushIntervalMs);
      entry.flushTimer.unref?.();
    }
  }

  flushCall(messageId: string, callId: string): ToolOutputSnapshot | null {
    const entry = this.entries.get(makeKey(messageId, callId));
    if (!entry) return null;
    this.commitPending(entry);
    return this.toSnapshot(entry);
  }

  flushMessage(messageId: string): void {
    const prefix = `${messageId}\0`;
    for (const [key, entry] of this.entries) {
      if (key.startsWith(prefix)) {
        this.commitPending(entry);
      }
    }
  }

  settleMessageCalls(messageId: string, finalStatus: Exclude<ToolOutputStatus, "running">): void {
    const prefix = `${messageId}\0`;
    const now = Date.now();
    const iso = new Date(now).toISOString();
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.commitPending(entry);
      if (entry.status === "running") {
        entry.status = finalStatus;
        entry.updatedAt = iso;
        entry.finishedAt = iso;
        entry.finishedAtMs = now;
      }
    }
    this.prune(now);
  }

  rebindMessage(oldMessageId: string, newMessageId: string): void {
    if (!oldMessageId || !newMessageId || oldMessageId === newMessageId) return;
    const prefix = `${oldMessageId}\0`;
    const moved: Array<[string, InternalEntry]> = [];
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.commitPending(entry);
      moved.push([key, entry]);
    }
    for (const [oldKey, entry] of moved) {
      this.entries.delete(oldKey);
      entry.messageId = newMessageId;
      this.entries.set(makeKey(newMessageId, entry.callId), entry);
    }
  }

  hasCall(messageId: string, callId: string): boolean {
    return this.entries.has(makeKey(messageId, callId));
  }

  getSnapshot(channelId: string, messageId: string, callId: string): ToolOutputSnapshot | null {
    const now = Date.now();
    this.prune(now);
    const entry = this.entries.get(makeKey(messageId, callId));
    if (!entry || entry.channelId !== channelId) return null;
    this.commitPending(entry);
    entry.lastAccessMs = now;
    return this.toSnapshot(entry, true);
  }

  listChannelSnapshots(channelId: string, includeOutput = true): ToolOutputSnapshot[] {
    const now = Date.now();
    this.prune(now);
    const result: ToolOutputSnapshot[] = [];
    for (const entry of this.entries.values()) {
      if (entry.channelId !== channelId) continue;
      this.commitPending(entry);
      entry.lastAccessMs = now;
      result.push(this.toSnapshot(entry, includeOutput));
    }
    result.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    return result;
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = null;
      }
    }
    this.entries.clear();
  }

  private commitPending(entry: InternalEntry): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (!entry.pendingDelta) return;
    const delta = entry.pendingDelta;
    entry.pendingDelta = "";
    entry.totalChars += delta.length;
    const combined = entry.output + delta;
    if (combined.length > this.maxCharsPerEntry) {
      const overflow = combined.length - this.maxCharsPerEntry;
      entry.droppedChars += overflow;
      entry.output = combined.slice(overflow);
    } else {
      entry.output = combined;
    }
    entry.seq += 1;
    entry.updatedAt = new Date().toISOString();
    if (this.onFlush) {
      const snapshot = this.toSnapshot(entry, false);
      try {
        this.onFlush(snapshot, delta);
      } catch {
        // never break runtime turn on listener error
      }
    }
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.status !== "running" && entry.finishedAtMs && now - entry.finishedAtMs > this.finishedTtlMs) {
        if (entry.flushTimer) clearTimeout(entry.flushTimer);
        this.entries.delete(key);
      }
    }
    if (this.entries.size <= this.maxEntries) return;
    const finished = Array.from(this.entries.entries())
      .filter(([, e]) => e.status !== "running")
      .sort((a, b) => a[1].lastAccessMs - b[1].lastAccessMs);
    for (const [key, entry] of finished) {
      if (this.entries.size <= this.maxEntries) break;
      if (entry.flushTimer) clearTimeout(entry.flushTimer);
      this.entries.delete(key);
    }
    const hardCap = this.maxEntries * 2;
    if (this.entries.size > hardCap) {
      const oldest = Array.from(this.entries.entries()).sort((a, b) => a[1].lastAccessMs - b[1].lastAccessMs);
      for (const [key, entry] of oldest) {
        if (this.entries.size <= hardCap) break;
        if (entry.flushTimer) clearTimeout(entry.flushTimer);
        this.entries.delete(key);
      }
    }
  }
}
