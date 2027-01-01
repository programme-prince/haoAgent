export interface BufferedStreamChunk {
  channelId: string;
  messageId: string;
  kind: "delta" | "thought";
  delta: string;
}

export const DEFAULT_MAX_STREAM_CHUNKS = 2_000;
export const DEFAULT_MAX_STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

export interface StreamChunkBufferLimits {
  maxChunks?: number;
  maxBytes?: number;
}

export interface StreamChunkBufferMetrics {
  count: number;
  bytes: number;
  maxChunks: number;
  maxBytes: number;
  droppedCount: number;
  peakCount: number;
  peakBytes: number;
}

function estimateStringBytes(text: string): number {
  return text.length * 2;
}

function estimateChunkOverheadBytes(): number {
  return 96;
}

export function appendStreamChunk(buffer: BufferedStreamChunk[], chunk: BufferedStreamChunk): void {
  const last = buffer[buffer.length - 1];
  // Only adjacent chunks can be joined. Merging by kind across a thought/text
  // boundary changes the order of the timeline blocks when the buffer flushes.
  if (last && last.channelId === chunk.channelId && last.messageId === chunk.messageId && last.kind === chunk.kind) {
    last.delta += chunk.delta;
  } else {
    buffer.push(chunk);
  }
}

/**
 * Bounded stream chunk buffer for renderer-side 48ms batching.
 * Prevents unbounded growth when the renderer main thread is busy with layout
 * or Markdown parsing while high-frequency WS deltas keep arriving.
 */
export class BoundedStreamChunkBuffer {
  private buffer: BufferedStreamChunk[] = [];
  private bytes = 0;
  private droppedCount = 0;
  private droppedChannelIds = new Set<string>();
  private peakCount = 0;
  private peakBytes = 0;
  private readonly maxChunks: number;
  private readonly maxBytes: number;

  constructor(limits: StreamChunkBufferLimits = {}) {
    this.maxChunks = Math.max(1, limits.maxChunks ?? DEFAULT_MAX_STREAM_CHUNKS);
    this.maxBytes = Math.max(128, limits.maxBytes ?? DEFAULT_MAX_STREAM_CHUNK_BYTES);
  }

  get length(): number {
    return this.buffer.length;
  }

  get bufferedBytes(): number {
    return this.bytes;
  }

  push(chunk: BufferedStreamChunk): boolean {
    const deltaBytes = estimateStringBytes(chunk.delta);
    const last = this.buffer[this.buffer.length - 1];

    if (
      last &&
      last.channelId === chunk.channelId &&
      last.messageId === chunk.messageId &&
      last.kind === chunk.kind
    ) {
      if (this.bytes + deltaBytes > this.maxBytes) {
        this.droppedCount += 1;
        this.droppedChannelIds.add(chunk.channelId);
        return false;
      }
      last.delta += chunk.delta;
      this.bytes += deltaBytes;
      if (this.bytes > this.peakBytes) this.peakBytes = this.bytes;
      return true;
    }

    const entryBytes = deltaBytes + estimateChunkOverheadBytes();
    if (this.buffer.length >= this.maxChunks || this.bytes + entryBytes > this.maxBytes) {
      this.droppedCount += 1;
      this.droppedChannelIds.add(chunk.channelId);
      return false;
    }

    this.buffer.push(chunk);
    this.bytes += entryBytes;
    if (this.buffer.length > this.peakCount) this.peakCount = this.buffer.length;
    if (this.bytes > this.peakBytes) this.peakBytes = this.bytes;
    return true;
  }

  drain(): { chunks: BufferedStreamChunk[]; droppedChannelIds: string[] } {
    const chunks = this.buffer;
    const droppedChannelIds = this.droppedChannelIds.size > 0 ? Array.from(this.droppedChannelIds) : [];
    this.buffer = [];
    this.bytes = 0;
    this.droppedChannelIds.clear();
    return { chunks, droppedChannelIds };
  }

  clear(): void {
    this.buffer = [];
    this.bytes = 0;
    this.droppedChannelIds.clear();
  }

  getMetrics(): StreamChunkBufferMetrics {
    return {
      count: this.buffer.length,
      bytes: this.bytes,
      maxChunks: this.maxChunks,
      maxBytes: this.maxBytes,
      droppedCount: this.droppedCount,
      peakCount: this.peakCount,
      peakBytes: this.peakBytes,
    };
  }
}
