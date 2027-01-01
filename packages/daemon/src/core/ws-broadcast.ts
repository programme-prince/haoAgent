import type { WsServerEnvelope, WsServerEvent } from "@haoagent/shared";

export interface WsSendableSocket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  terminate?(): void;
}

export interface WsClientSubscription {
  channelIds: Set<string>;
  /**
   * Optional event-type filter for cross-channel metadata events.
   * When `null`, the client is in legacy mode and receives all events for `channelIds`.
   */
  globalEvents: Set<string> | null;
  droppedChannels: Set<string>;
  droppedCount: number;
  backpressureSinceMs: number | null;
  consecutiveDrops: number;
}

export interface WsBroadcastHubOptions {
  /** Coalescing window for `message.delta`, `message.thought`, and `channel.stats_updated`. */
  coalesceMs?: number;
  /** Backpressure threshold in bytes for `ws.bufferedAmount`. */
  maxBufferedBytes?: number;
  /** Hard cap on entries buffered in `pendingChunks` before dropping low-priority deltas. */
  maxPendingChunks?: number;
  /** Hard cap on estimated bytes buffered in `pendingChunks`. */
  maxPendingChunkBytes?: number;
  /** Terminate a socket after sustained high-watermark backpressure (ms). 0 disables termination. */
  maxSustainedBackpressureMs?: number;
  /** Terminate a socket after this many consecutive dropped events under high watermark. 0 disables. */
  maxSustainedDrops?: number;
  /** Optional transform applied before JSON serialization (e.g. redacting sensitive payloads). */
  transformEnvelope?: (envelope: WsServerEnvelope) => WsServerEnvelope;
}

export interface WsBroadcastMetrics {
  clientCount: number;
  pendingChunks: number;
  pendingChunkBytes: number;
  maxPendingChunks: number;
  maxPendingChunkBytes: number;
  peakPendingChunks: number;
  peakPendingChunkBytes: number;
  pendingStats: number;
  pendingGlobalEvents: number;
  droppedChunksTotal: number;
  droppedOnCapTotal: number;
  droppedOnBackpressureTotal: number;
  resyncEmittedTotal: number;
  slowSocketsTerminatedTotal: number;
  coalescedGlobalEventsTotal: number;
}

export const DEFAULT_WS_COALESCE_MS = 40;
export const DEFAULT_WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WS_MAX_PENDING_CHUNKS = 2_000;
export const DEFAULT_WS_MAX_PENDING_CHUNK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WS_MAX_BACKPRESSURE_MS = 30_000;
export const DEFAULT_WS_MAX_SUSTAINED_DROPS = 5_000;
const WS_PERF_WARN_INTERVAL_MS = 10_000;
const WS_MIN_DROPS_FOR_TIME_TERMINATE = 100;

interface PendingStreamChunk {
  channelId: string;
  messageId: string;
  botId: string;
  type: "message.delta" | "message.thought";
  delta: string;
  bytes: number;
  seq: number;
  timestamp: string;
  traceId: string;
}

function estimateChunkBytes(delta: string): number {
  return delta.length * 2 + 128;
}

function isDroppableOnBackpressure(type: WsServerEvent["type"]): boolean {
  return type === "message.delta" || type === "message.thought" || type === "channel.stats_updated";
}

/**
 * Checks whether an event type matches a client's `globalEvents` subscription set.
 * Supports exact matches (e.g. `"bot.status"`) and trailing prefix wildcards (e.g. `"approval.*"`).
 */
export function matchesGlobalEventPattern(patterns: Set<string>, eventType: string): boolean {
  if (patterns.size === 0) return false;
  if (patterns.has("*") || patterns.has(eventType)) return true;
  for (const pattern of patterns) {
    if (pattern.endsWith(".*")) {
      const prefix = pattern.slice(0, -1);
      if (eventType.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * Strips heavy content/blocks from `message.done` when delivered globally for a background channel
 * so clients still receive completion status for unread badges/milestones without full payload bloat.
 */
function summarizeBackgroundMessageDone(envelope: WsServerEnvelope): WsServerEnvelope {
  const ev = envelope.event;
  if (ev.type !== "message.done") return envelope;
  return {
    ...envelope,
    event: {
      type: "message.done",
      messageId: ev.messageId,
      ...(ev.finishedAt !== undefined ? { finishedAt: ev.finishedAt } : {}),
      status: ev.status,
      ...(ev.error !== undefined ? { error: ev.error } : {}),
      ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
      ...(ev.dispatchId !== undefined ? { dispatchId: ev.dispatchId } : {}),
    },
  };
}

function chunkBufferKey(channelId: string, messageId: string, type: "message.delta" | "message.thought"): string {
  return `${channelId}\0${messageId}\0${type}`;
}

export class WsBroadcastHub<TSocket extends WsSendableSocket = WsSendableSocket> {
  private readonly subs = new Map<TSocket, WsClientSubscription>();
  private readonly pendingChunks = new Map<string, PendingStreamChunk>();
  private pendingChunkBytes = 0;
  private readonly pendingStats = new Map<string, WsServerEnvelope>();
  private readonly pendingGlobalStatus = new Map<string, WsServerEnvelope>();
  private readonly pendingGlobalBusy = new Map<string, WsServerEnvelope>();
  private readonly coalesceMs: number;
  private readonly maxBufferedBytes: number;
  private readonly maxPendingChunks: number;
  private readonly maxPendingChunkBytes: number;
  private readonly maxSustainedBackpressureMs: number;
  private readonly maxSustainedDrops: number;
  private readonly transformEnvelope?: (envelope: WsServerEnvelope) => WsServerEnvelope;
  private flushTimer: NodeJS.Timeout | null = null;
  private droppedOnCapTotal = 0;
  private droppedOnBackpressureTotal = 0;
  private resyncEmittedTotal = 0;
  private slowSocketsTerminatedTotal = 0;
  private coalescedGlobalEventsTotal = 0;
  private peakPendingChunks = 0;
  private peakPendingChunkBytes = 0;
  private lastWarnAtMs = 0;

  constructor(options: WsBroadcastHubOptions = {}) {
    this.coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_WS_COALESCE_MS);
    this.maxBufferedBytes = Math.max(1024, options.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES);
    this.maxPendingChunks = Math.max(1, options.maxPendingChunks ?? DEFAULT_WS_MAX_PENDING_CHUNKS);
    this.maxPendingChunkBytes = Math.max(
      256,
      options.maxPendingChunkBytes ?? DEFAULT_WS_MAX_PENDING_CHUNK_BYTES
    );
    this.maxSustainedBackpressureMs = Math.max(
      0,
      options.maxSustainedBackpressureMs ?? DEFAULT_WS_MAX_BACKPRESSURE_MS
    );
    this.maxSustainedDrops = Math.max(
      0,
      options.maxSustainedDrops ?? DEFAULT_WS_MAX_SUSTAINED_DROPS
    );
    this.transformEnvelope = options.transformEnvelope;
  }

  register(socket: TSocket): void {
    this.subs.set(socket, {
      channelIds: new Set(["*"]),
      globalEvents: null,
      droppedChannels: new Set(),
      droppedCount: 0,
      backpressureSinceMs: null,
      consecutiveDrops: 0,
    });
  }

  subscribe(socket: TSocket, channelIds: string[], globalEvents?: string[]): void {
    const existing = this.subs.get(socket);
    const nextChannelIds = new Set(channelIds);
    const retainedDropped = new Set<string>();
    if (existing?.droppedChannels.size) {
      const wildcard = nextChannelIds.has("*");
      for (const chId of existing.droppedChannels) {
        if (wildcard || nextChannelIds.has(chId)) {
          retainedDropped.add(chId);
        }
      }
    }
    const next: WsClientSubscription = {
      channelIds: nextChannelIds,
      globalEvents: Array.isArray(globalEvents) ? new Set(globalEvents) : null,
      droppedChannels: retainedDropped,
      droppedCount: existing?.droppedCount ?? 0,
      backpressureSinceMs: existing?.backpressureSinceMs ?? null,
      consecutiveDrops: existing?.consecutiveDrops ?? 0,
    };
    this.subs.set(socket, next);
  }

  unregister(socket: TSocket): void {
    this.subs.delete(socket);
  }

  getSubscription(socket: TSocket): WsClientSubscription | undefined {
    return this.subs.get(socket);
  }

  sockets(): IterableIterator<TSocket> {
    return this.subs.keys();
  }

  get clientCount(): number {
    return this.subs.size;
  }

  publish(envelope: WsServerEnvelope): void {
    if (this.subs.size === 0) return;
    const ev = envelope.event;

    if (this.coalesceMs > 0 && (ev.type === "message.delta" || ev.type === "message.thought")) {
      // Preserve strict ordering if the same message flips between text delta and thought delta.
      this.flushPendingForMessage(
        envelope.channelId,
        ev.messageId,
        ev.type === "message.delta" ? "message.thought" : "message.delta"
      );
      const key = chunkBufferKey(envelope.channelId, ev.messageId, ev.type);
      const deltaBytes = ev.delta.length * 2;
      const existing = this.pendingChunks.get(key);
      if (existing) {
        if (this.pendingChunkBytes + deltaBytes > this.maxPendingChunkBytes) {
          this.markChannelDroppedForCap(envelope.channelId);
          return;
        }
        existing.delta += ev.delta;
        existing.bytes += deltaBytes;
        existing.seq = envelope.seq;
        existing.timestamp = envelope.timestamp;
        existing.traceId = envelope.traceId;
        existing.botId = ev.botId;
        this.pendingChunkBytes += deltaBytes;
      } else {
        const entryBytes = estimateChunkBytes(ev.delta);
        if (
          this.pendingChunks.size >= this.maxPendingChunks ||
          this.pendingChunkBytes + entryBytes > this.maxPendingChunkBytes
        ) {
          this.markChannelDroppedForCap(envelope.channelId);
          return;
        }
        this.pendingChunks.set(key, {
          channelId: envelope.channelId,
          messageId: ev.messageId,
          botId: ev.botId,
          type: ev.type,
          delta: ev.delta,
          bytes: entryBytes,
          seq: envelope.seq,
          timestamp: envelope.timestamp,
          traceId: envelope.traceId,
        });
        this.pendingChunkBytes += entryBytes;
      }
      if (this.pendingChunks.size > this.peakPendingChunks) {
        this.peakPendingChunks = this.pendingChunks.size;
      }
      if (this.pendingChunkBytes > this.peakPendingChunkBytes) {
        this.peakPendingChunkBytes = this.pendingChunkBytes;
      }
      this.scheduleFlush();
      return;
    }

    if (this.coalesceMs > 0 && ev.type === "channel.stats_updated") {
      this.pendingStats.set(envelope.channelId, envelope);
      this.scheduleFlush();
      return;
    }

    // Coalesce bursty global metadata events so only the latest state per bot/channel is sent.
    if (this.coalesceMs > 0 && ev.type === "bot.status") {
      if (this.pendingGlobalStatus.has(ev.botId)) {
        this.coalescedGlobalEventsTotal += 1;
      }
      this.pendingGlobalStatus.set(ev.botId, envelope);
      this.scheduleFlush();
      return;
    }

    if (this.coalesceMs > 0 && ev.type === "session.busy") {
      if (this.pendingGlobalBusy.has(envelope.channelId)) {
        this.coalescedGlobalEventsTotal += 1;
      }
      this.pendingGlobalBusy.set(envelope.channelId, envelope);
      this.scheduleFlush();
      return;
    }

    // Flush buffered deltas/thoughts for this channel before delivering any structural event
    // so client-side ordering between text, thoughts, tools, and completion stays exact.
    if (this.pendingChunks.size > 0 && envelope.channelId) {
      this.flushPendingForChannel(envelope.channelId);
    }
    if (ev.type === "message.done" && envelope.channelId) {
      const pendingBusy = this.pendingGlobalBusy.get(envelope.channelId);
      if (pendingBusy) {
        this.pendingGlobalBusy.delete(envelope.channelId);
        this.dispatch(pendingBusy);
      }
    }

    this.dispatch(envelope);
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingChunks.size > 0) {
      const chunks = Array.from(this.pendingChunks.values());
      this.pendingChunks.clear();
      this.pendingChunkBytes = 0;
      for (const chunk of chunks) {
        this.dispatch(this.chunkToEnvelope(chunk));
      }
    }
    if (this.pendingGlobalBusy.size > 0) {
      const busies = Array.from(this.pendingGlobalBusy.values());
      this.pendingGlobalBusy.clear();
      for (const envelope of busies) {
        this.dispatch(envelope);
      }
    }
    if (this.pendingGlobalStatus.size > 0) {
      const statuses = Array.from(this.pendingGlobalStatus.values());
      this.pendingGlobalStatus.clear();
      for (const envelope of statuses) {
        this.dispatch(envelope);
      }
    }
    if (this.pendingStats.size > 0) {
      const stats = Array.from(this.pendingStats.values());
      this.pendingStats.clear();
      for (const envelope of stats) {
        this.dispatch(envelope);
      }
    }
    this.flushResyncNotifications();
  }

  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingChunks.clear();
    this.pendingChunkBytes = 0;
    this.pendingStats.clear();
    this.pendingGlobalStatus.clear();
    this.pendingGlobalBusy.clear();
    for (const socket of this.subs.keys()) {
      socket.terminate?.();
    }
    this.subs.clear();
  }

  getMetrics(): WsBroadcastMetrics {
    return {
      clientCount: this.subs.size,
      pendingChunks: this.pendingChunks.size,
      pendingChunkBytes: this.pendingChunkBytes,
      maxPendingChunks: this.maxPendingChunks,
      maxPendingChunkBytes: this.maxPendingChunkBytes,
      peakPendingChunks: this.peakPendingChunks,
      peakPendingChunkBytes: this.peakPendingChunkBytes,
      pendingStats: this.pendingStats.size,
      pendingGlobalEvents: this.pendingGlobalStatus.size + this.pendingGlobalBusy.size,
      droppedChunksTotal: this.droppedOnCapTotal + this.droppedOnBackpressureTotal,
      droppedOnCapTotal: this.droppedOnCapTotal,
      droppedOnBackpressureTotal: this.droppedOnBackpressureTotal,
      resyncEmittedTotal: this.resyncEmittedTotal,
      slowSocketsTerminatedTotal: this.slowSocketsTerminatedTotal,
      coalescedGlobalEventsTotal: this.coalescedGlobalEventsTotal,
    };
  }

  private markChannelDroppedForCap(channelId: string): void {
    this.droppedOnCapTotal += 1;
    this.warnRateLimited("pendingChunks cap hit; dropping delta and marking resync_required", channelId);
    for (const sub of this.subs.values()) {
      if (sub.channelIds.has("*") || sub.channelIds.has(channelId)) {
        sub.droppedCount += 1;
        if (channelId) sub.droppedChannels.add(channelId);
      }
    }
    this.scheduleFlush();
  }

  private flushResyncNotifications(): void {
    for (const [ws, sub] of this.subs) {
      if (ws.readyState !== ws.OPEN || sub.droppedChannels.size === 0) continue;
      const buffered = ws.bufferedAmount ?? 0;
      if (buffered > this.maxBufferedBytes / 2) continue;
      for (const droppedChannelId of sub.droppedChannels) {
        if (this.safeSend(ws, JSON.stringify({ type: "resync_required", channelId: droppedChannelId }))) {
          this.resyncEmittedTotal += 1;
          sub.droppedChannels.delete(droppedChannelId);
        }
      }
    }
  }

  private warnRateLimited(message: string, channelId: string): void {
    const now = Date.now();
    if (now - this.lastWarnAtMs < WS_PERF_WARN_INTERVAL_MS) return;
    this.lastWarnAtMs = now;
    console.warn(`[perf][ws-broadcast] ${message}`, {
      channelId,
      pendingChunks: this.pendingChunks.size,
      pendingChunkBytes: this.pendingChunkBytes,
      droppedOnCapTotal: this.droppedOnCapTotal,
      droppedOnBackpressureTotal: this.droppedOnBackpressureTotal,
      slowSocketsTerminatedTotal: this.slowSocketsTerminatedTotal,
    });
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.coalesceMs);
    this.flushTimer.unref?.();
  }

  private flushPendingForMessage(
    channelId: string,
    messageId: string,
    type: "message.delta" | "message.thought"
  ): void {
    const key = chunkBufferKey(channelId, messageId, type);
    const pending = this.pendingChunks.get(key);
    if (!pending) return;
    this.pendingChunks.delete(key);
    this.pendingChunkBytes = Math.max(0, this.pendingChunkBytes - pending.bytes);
    this.dispatch(this.chunkToEnvelope(pending));
  }

  private flushPendingForChannel(channelId: string): void {
    const toFlush: PendingStreamChunk[] = [];
    for (const [key, chunk] of this.pendingChunks) {
      if (chunk.channelId === channelId) {
        toFlush.push(chunk);
        this.pendingChunks.delete(key);
        this.pendingChunkBytes = Math.max(0, this.pendingChunkBytes - chunk.bytes);
      }
    }
    for (const chunk of toFlush) {
      this.dispatch(this.chunkToEnvelope(chunk));
    }
  }

  private chunkToEnvelope(chunk: PendingStreamChunk): WsServerEnvelope {
    return {
      seq: chunk.seq,
      timestamp: chunk.timestamp,
      channelId: chunk.channelId,
      traceId: chunk.traceId,
      event: {
        type: chunk.type,
        messageId: chunk.messageId,
        botId: chunk.botId,
        delta: chunk.delta,
      },
    };
  }

  private dispatch(rawEnvelope: WsServerEnvelope): void {
    if (this.subs.size === 0) return;
    const eventType = rawEnvelope.event.type;
    const channelId = rawEnvelope.channelId;
    const droppable = isDroppableOnBackpressure(eventType);

    let fullPayload: string | null = null;
    let summaryPayload: string | null = null;

    for (const [ws, sub] of this.subs) {
      if (ws.readyState !== ws.OPEN) continue;

      const channelMatch = sub.channelIds.has("*") || sub.channelIds.has(channelId);
      const globalMatch =
        !channelMatch &&
        sub.globalEvents !== null &&
        matchesGlobalEventPattern(sub.globalEvents, eventType);

      if (!channelMatch && !globalMatch) continue;

      const buffered = ws.bufferedAmount ?? 0;
      const now = Date.now();
      if (droppable && buffered > this.maxBufferedBytes) {
        sub.droppedCount += 1;
        sub.consecutiveDrops += 1;
        this.droppedOnBackpressureTotal += 1;
        if (sub.backpressureSinceMs === null) {
          sub.backpressureSinceMs = now;
        }
        if (channelId) sub.droppedChannels.add(channelId);
        const sustainedTooLong =
          this.maxSustainedBackpressureMs > 0 &&
          sub.consecutiveDrops >= WS_MIN_DROPS_FOR_TIME_TERMINATE &&
          now - sub.backpressureSinceMs >= this.maxSustainedBackpressureMs;
        const tooManyDrops =
          this.maxSustainedDrops > 0 && sub.consecutiveDrops >= this.maxSustainedDrops;
        if (sustainedTooLong || tooManyDrops) {
          this.slowSocketsTerminatedTotal += 1;
          this.warnRateLimited("terminating sustained slow socket", channelId);
          this.subs.delete(ws);
          try {
            ws.terminate?.();
          } catch {
            // ignore terminate errors
          }
        }
        continue;
      }

      if (buffered <= this.maxBufferedBytes / 2) {
        sub.backpressureSinceMs = null;
        sub.consecutiveDrops = 0;
      }

      if (sub.droppedChannels.size > 0 && buffered <= this.maxBufferedBytes / 2) {
        let sendFailed = false;
        for (const droppedChannelId of sub.droppedChannels) {
          if (!this.safeSend(ws, JSON.stringify({ type: "resync_required", channelId: droppedChannelId }))) {
            sendFailed = true;
            break;
          }
          sub.droppedChannels.delete(droppedChannelId);
          this.resyncEmittedTotal += 1;
        }
        if (sendFailed) continue;
      } else if (
        sub.droppedChannels.has(channelId) &&
        eventType === "message.done"
      ) {
        if (!this.safeSend(ws, JSON.stringify({ type: "resync_required", channelId }))) {
          continue;
        }
        sub.droppedChannels.delete(channelId);
        this.resyncEmittedTotal += 1;
      }

      if (globalMatch && eventType === "message.done") {
        if (summaryPayload === null) {
          const transformed = this.transformEnvelope
            ? this.transformEnvelope(rawEnvelope)
            : rawEnvelope;
          summaryPayload = JSON.stringify(summarizeBackgroundMessageDone(transformed));
        }
        this.safeSend(ws, summaryPayload);
        continue;
      }

      if (fullPayload === null) {
        const transformed = this.transformEnvelope
          ? this.transformEnvelope(rawEnvelope)
          : rawEnvelope;
        fullPayload = JSON.stringify(transformed);
      }
      this.safeSend(ws, fullPayload);
    }
  }

  private safeSend(ws: TSocket, data: string): boolean {
    try {
      ws.send(data);
      return true;
    } catch {
      return false;
    }
  }
}
