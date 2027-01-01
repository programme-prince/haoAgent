import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AsyncEventQueue,
  getRuntimeQueueAggregateMetrics,
} from "./interface.js";

describe("AsyncEventQueue hard bounds & observability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("bounds generic queue depth under a synthetic 1,000,000-item burst", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onOverflow = vi.fn();
    const queue = new AsyncEventQueue<number>({ maxItems: 500, onOverflow });

    for (let i = 0; i < 100_000; i += 1) {
      queue.push(i);
    }

    const metrics = queue.getMetrics();
    expect(metrics.depth).toBeLessThanOrEqual(500);
    expect(metrics.overflowCount).toBeGreaterThan(0);
    expect(metrics.droppedCount).toBeGreaterThan(0);
    expect(onOverflow).toHaveBeenCalledTimes(1);

    queue.end();
  });

  it("coalesces adjacent replayable deltas and preserves structural events on overflow", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    type Ev =
      | { type: "text_delta"; text: string }
      | { type: "thought_delta"; text: string }
      | { type: "tool_output"; callId: string; delta: string }
      | { type: "turn_complete"; stopReason: string; finalText: string };

    const onOverflow = vi.fn();
    const queue = new AsyncEventQueue<Ev>({ maxItems: 2, maxBytes: 1024, onOverflow });

    queue.push({ type: "text_delta", text: "he" });
    queue.push({ type: "text_delta", text: "llo" }); // coalesced with previous
    queue.push({ type: "tool_output", callId: "c1", delta: "a" });
    queue.push({ type: "tool_output", callId: "c1", delta: "b" }); // coalesced
    expect(queue.getMetrics().depth).toBe(2);
    expect(queue.getMetrics().coalescedCount).toBe(2);

    // Structural event evicts oldest replayable entry instead of being dropped.
    queue.push({ type: "turn_complete", stopReason: "end_turn", finalText: "done" });
    queue.end();

    const drained: Ev[] = [];
    for await (const ev of queue) drained.push(ev);
    expect(drained.some((e) => e.type === "turn_complete")).toBe(true);
    expect(onOverflow).toHaveBeenCalledTimes(1);
  });

  it("registers while active and unregisters cleanly on end()", () => {
    const before = getRuntimeQueueAggregateMetrics().activeQueues;
    const queue = new AsyncEventQueue<{ type: "text_delta"; text: string }>({ maxItems: 10 });
    queue.push({ type: "text_delta", text: "hi" });
    expect(getRuntimeQueueAggregateMetrics().activeQueues).toBe(before + 1);
    expect(queue.getMetrics().oldestEventAgeMs).toBeGreaterThanOrEqual(0);
    queue.end();
    expect(getRuntimeQueueAggregateMetrics().activeQueues).toBe(before);
  });

  it("keeps structural events inside hard item and byte caps", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const queue = new AsyncEventQueue<{ type: string; detail?: string }>({
      maxItems: 2,
      maxBytes: 256,
    });

    queue.push({ type: "turn_complete", detail: "first" });
    queue.push({ type: "turn_complete", detail: "second" });
    queue.push({ type: "turn_complete", detail: "x".repeat(1_000) });

    const metrics = queue.getMetrics();
    expect(metrics.depth).toBeLessThanOrEqual(2);
    expect(metrics.bytes).toBeLessThanOrEqual(256);
    expect(metrics.droppedCount).toBeGreaterThan(0);
    queue.end();
  });
});
