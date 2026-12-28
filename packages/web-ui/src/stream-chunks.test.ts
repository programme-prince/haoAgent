import { describe, expect, it } from "vitest";
import { appendStreamChunk, type BufferedStreamChunk } from "./stream-chunks.js";

describe("stream chunk buffering", () => {
  it("preserves alternating thought and text around concurrent channel updates", () => {
    const buffer: BufferedStreamChunk[] = [];
    const chunks: BufferedStreamChunk[] = [
      { channelId: "main", messageId: "reply", kind: "thought", delta: "reason one" },
      { channelId: "other", messageId: "reply", kind: "delta", delta: "background" },
      { channelId: "main", messageId: "reply", kind: "delta", delta: "answer one" },
      { channelId: "main", messageId: "reply", kind: "thought", delta: "reason two" },
      { channelId: "main", messageId: "reply", kind: "delta", delta: "answer two" },
    ];
    for (const chunk of chunks) appendStreamChunk(buffer, { ...chunk });
    expect(buffer).toEqual(chunks);
    expect(buffer.filter(chunk => chunk.channelId === "main").map(chunk => chunk.kind))
      .toEqual(["thought", "delta", "thought", "delta"]);
  });

  it("coalesces adjacent chunks only within the same channel, message and kind", () => {
    const buffer: BufferedStreamChunk[] = [];
    const add = (channelId: string, messageId: string, delta: string) =>
      appendStreamChunk(buffer, { channelId, messageId, kind: "delta", delta });
    add("main", "one", "a");
    add("main", "one", "b");
    add("main", "two", "c");
    add("other", "two", "d");
    add("main", "one", "e");
    expect(buffer.map(chunk => chunk.delta)).toEqual(["ab", "c", "d", "e"]);
  });
});
