export interface BufferedStreamChunk {
  channelId: string;
  messageId: string;
  kind: "delta" | "thought";
  delta: string;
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
