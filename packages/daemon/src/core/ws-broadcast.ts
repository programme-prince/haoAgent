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
}

export interface WsBroadcastHubOptions {
  /** Coalescing window for `message.delta`, `message.thought`, and `channel.stats_updated`. */
  coalesceMs?: number;
  /** Backpressure threshold in bytes for `ws.bufferedAmount`. */
  maxBufferedBytes?: number;
  /** Optional transform applied before JSON serialization (e.g. redacting sensitive payloads). */
  transformEnvelope?: (envelope: WsServerEnvelope) => WsServerEnvelope;
}

export const DEFAULT_WS_COALESCE_MS = 40;
export const DEFAULT_WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

interface PendingStreamChunk {
  channelId: string;
  messageId: string;
  botId: string;
  type: "message.delta" | "message.thought";
  delta: string;
  seq: number;
  timestamp: string;
  traceId: string;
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
  private readonly pendingStats = new Map<string, WsServerEnvelope>();
  private readonly coalesceMs: number;
  private readonly maxBufferedBytes: number;
  private readonly transformEnvelope?: (envelope: WsServerEnvelope) => WsServerEnvelope;
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(options: WsBroadcastHubOptions = {}) {
    this.coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_WS_COALESCE_MS);
    this.maxBufferedBytes = Math.max(1024, options.maxBufferedBytes ?? DEFAULT_WS_MAX_BUFFERED_BYTES);
    this.transformEnvelope = options.transformEnvelope;
  }

  register(socket: TSocket): void {
    this.subs.set(socket, {
      channelIds: new Set(["*"]),
      globalEvents: null,
      droppedChannels: new Set(),
      droppedCount: 0,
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
      const existing = this.pendingChunks.get(key);
      if (existing) {
        existing.delta += ev.delta;
        existing.seq = envelope.seq;
        existing.timestamp = envelope.timestamp;
        existing.traceId = envelope.traceId;
        existing.botId = ev.botId;
      } else {
        this.pendingChunks.set(key, {
          channelId: envelope.channelId,
          messageId: ev.messageId,
          botId: ev.botId,
          type: ev.type,
          delta: ev.delta,
          seq: envelope.seq,
          timestamp: envelope.timestamp,
          traceId: envelope.traceId,
        });
      }
      this.scheduleFlush();
      return;
    }

    if (this.coalesceMs > 0 && ev.type === "channel.stats_updated") {
      this.pendingStats.set(envelope.channelId, envelope);
      this.scheduleFlush();
      return;
    }

    // Flush buffered deltas/thoughts for this channel before delivering any structural event
    // so client-side ordering between text, thoughts, tools, and completion stays exact.
    if (this.pendingChunks.size > 0 && envelope.channelId) {
      this.flushPendingForChannel(envelope.channelId);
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
      for (const chunk of chunks) {
        this.dispatch(this.chunkToEnvelope(chunk));
      }
    }
    if (this.pendingStats.size > 0) {
      const stats = Array.from(this.pendingStats.values());
      this.pendingStats.clear();
      for (const envelope of stats) {
        this.dispatch(envelope);
      }
    }
  }

  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingChunks.clear();
    this.pendingStats.clear();
    for (const socket of this.subs.keys()) {
      socket.terminate?.();
    }
    this.subs.clear();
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
    this.dispatch(this.chunkToEnvelope(pending));
  }

  private flushPendingForChannel(channelId: string): void {
    const toFlush: PendingStreamChunk[] = [];
    for (const [key, chunk] of this.pendingChunks) {
      if (chunk.channelId === channelId) {
        toFlush.push(chunk);
        this.pendingChunks.delete(key);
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
      if (droppable && buffered > this.maxBufferedBytes) {
        sub.droppedCount += 1;
        if (channelId) sub.droppedChannels.add(channelId);
        continue;
      }

      if (sub.droppedChannels.size > 0 && buffered <= this.maxBufferedBytes / 2) {
        let sendFailed = false;
        for (const droppedChannelId of sub.droppedChannels) {
          if (!this.safeSend(ws, JSON.stringify({ type: "resync_required", channelId: droppedChannelId }))) {
            sendFailed = true;
            break;
          }
        }
        sub.droppedChannels.clear();
        if (sendFailed) continue;
      } else if (
        sub.droppedChannels.has(channelId) &&
        eventType === "message.done"
      ) {
        sub.droppedChannels.delete(channelId);
        if (!this.safeSend(ws, JSON.stringify({ type: "resync_required", channelId }))) {
          continue;
        }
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
