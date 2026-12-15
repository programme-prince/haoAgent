import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolOutputStore } from "./tool-output-store.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("ToolOutputStore", () => {
  it("coalesces rapid deltas and flushes immediately on threshold or completion", () => {
    vi.useFakeTimers();
    const flushed: Array<{ callId: string; delta: string; seq: number; totalChars: number }> = [];
    const store = new ToolOutputStore({
      flushIntervalMs: 40,
      flushThresholdChars: 2048,
      onFlush: (snap, delta) => {
        flushed.push({ callId: snap.callId, delta, seq: snap.seq, totalChars: snap.totalChars });
      },
    });

    const meta = { channelId: "ch_1", messageId: "msg_1", traceId: "tr_1", botId: "bot_1", callId: "cmd_1" };
    store.registerCall({ ...meta, toolName: "commandExecution", command: "npm test", live: true });
    store.appendDelta(meta, "line 1\n");
    store.appendDelta(meta, "line 2\n");
    expect(flushed).toHaveLength(0);

    vi.advanceTimersByTime(40);
    expect(flushed).toEqual([
      { callId: "cmd_1", delta: "line 1\nline 2\n", seq: 1, totalChars: 14 },
    ]);

    // Rapid delta before completion must flush before status transitions to completed.
    store.appendDelta(meta, "done\n");
    const completed = store.registerCall({ ...meta, status: "completed", exitCode: 0 });
    expect(flushed).toHaveLength(2);
    expect(flushed[1]).toEqual({ callId: "cmd_1", delta: "done\n", seq: 2, totalChars: 19 });
    expect(completed.status).toBe("completed");
    expect(completed.exitCode).toBe(0);
    expect(completed.output).toBe("line 1\nline 2\ndone\n");
    store.dispose();
  });

  it("enforces bounded tail buffer and tracks droppedChars accurately", () => {
    const store = new ToolOutputStore({
      maxCharsPerEntry: 1024,
      flushIntervalMs: 0,
    });
    const meta = { channelId: "ch_1", messageId: "msg_1", traceId: "tr_1", botId: "bot_1", callId: "cmd_big" };
    store.appendDelta(meta, "A".repeat(700));
    store.appendDelta(meta, "B".repeat(700));
    const snap = store.getSnapshot("ch_1", "msg_1", "cmd_big");
    expect(snap).not.toBeNull();
    expect(snap!.output.length).toBe(1024);
    expect(snap!.droppedChars).toBe(376);
    expect(snap!.totalChars).toBe(1400);
    expect(snap!.output.endsWith("B".repeat(700))).toBe(true);
    expect(snap!.output.startsWith("A".repeat(324))).toBe(true);
    store.dispose();
  });

  it("isolates channels, supports concurrent calls, and rebinds repositioned messages", () => {
    const store = new ToolOutputStore({ flushIntervalMs: 0 });
    store.appendDelta(
      { channelId: "ch_a", messageId: "msg_a", traceId: "tr_a", botId: "bot_a", callId: "c1" },
      "alpha-1\n"
    );
    store.appendDelta(
      { channelId: "ch_a", messageId: "msg_a", traceId: "tr_a", botId: "bot_a", callId: "c2" },
      "alpha-2\n"
    );
    store.appendDelta(
      { channelId: "ch_b", messageId: "msg_b", traceId: "tr_b", botId: "bot_b", callId: "c1" },
      "beta-1\n"
    );

    expect(store.getSnapshot("ch_b", "msg_a", "c1")).toBeNull();
    expect(store.listChannelSnapshots("ch_a").map((s) => s.callId)).toEqual(["c1", "c2"]);
    expect(store.listChannelSnapshots("ch_b").map((s) => s.output)).toEqual(["beta-1\n"]);

    store.rebindMessage("msg_a", "msg_a_moved");
    expect(store.getSnapshot("ch_a", "msg_a", "c1")).toBeNull();
    expect(store.getSnapshot("ch_a", "msg_a_moved", "c1")?.output).toBe("alpha-1\n");
    expect(store.getSnapshot("ch_a", "msg_a_moved", "c2")?.output).toBe("alpha-2\n");

    store.settleMessageCalls("msg_a_moved", "cancelled");
    expect(store.getSnapshot("ch_a", "msg_a_moved", "c1")?.status).toBe("cancelled");
    store.dispose();
  });

  it("evicts oldest finished entries when exceeding maxEntries while keeping running calls", () => {
    const store = new ToolOutputStore({ maxEntries: 4, flushIntervalMs: 0 });
    for (let i = 1; i <= 5; i++) {
      const meta = { channelId: "ch_1", messageId: `msg_${i}`, traceId: `tr_${i}`, botId: "bot_1", callId: `c_${i}` };
      store.appendDelta(meta, `out-${i}`);
      if (i <= 4) {
        store.registerCall({ ...meta, status: "completed" });
      }
    }
    const list = store.listChannelSnapshots("ch_1");
    expect(list.length).toBeLessThanOrEqual(4);
    // Running call c_5 must remain
    expect(list.some((s) => s.callId === "c_5")).toBe(true);
    store.dispose();
  });
});
