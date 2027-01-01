import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRefreshCoordinator,
  settleOptionalCoreRequest,
} from "./core-refresh.js";
import { BoundedStreamChunkBuffer } from "../stream-chunks.js";
import {
  addFinishedChannel,
  pruneDispatchProgressMap,
  pruneFinishedChannels,
  syncActiveDispatchProgressState,
  type TrackedDispatchProgressEntry,
} from "../state-bounds.js";

describe("CoreRefreshCoordinator (startup deadlock & storm protection)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates 100 overlapping refreshCore calls into a single flight", async () => {
    const coordinator = new CoreRefreshCoordinator(5_000);
    let resolveTask!: (val: boolean) => void;
    const task = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveTask = resolve;
        })
    );

    const calls = Array.from({ length: 100 }, () => coordinator.run(task));
    expect(task).toHaveBeenCalledTimes(1);
    expect(coordinator.getMetrics().coalescedCount).toBe(99);

    resolveTask(true);
    const results = await Promise.all(calls);
    expect(results.every(Boolean)).toBe(true);
    expect(coordinator.inFlight).toBe(false);
    expect(coordinator.getMetrics().count).toBe(1);
  });

  it("times out at deadline even if one of the 8 core requests never resolves", async () => {
    vi.useFakeTimers();
    const coordinator = new CoreRefreshCoordinator(12_000);
    let capturedSignal!: AbortSignal;

    const promise = coordinator.run(async ({ signal }) => {
      capturedSignal = signal;
      // Simulate 7 fast requests + 1 hung fetch that ignores AbortSignal.
      await Promise.all([
        Promise.resolve("bots"),
        Promise.resolve("channels"),
        Promise.resolve("archived"),
        Promise.resolve("systemInfo"),
        Promise.resolve("mcpServers"),
        new Promise(() => {
          // Intentionally never settles.
        }),
      ]);
      return true;
    });

    const settled = promise.then(
      () => ({ ok: true as const, error: null }),
      (error: unknown) => ({ ok: false as const, error })
    );

    await vi.advanceTimersByTimeAsync(11_999);
    expect(coordinator.inFlight).toBe(true);
    expect(capturedSignal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    expect((outcome.error as Error).name).toBe("TimeoutError");
    expect(capturedSignal.aborted).toBe(true);
    expect(coordinator.inFlight).toBe(false);
    expect(coordinator.getMetrics().timeoutCount).toBe(1);
  });

  it("aborts the previous round when manualRetry requests abortPrevious", async () => {
    const coordinator = new CoreRefreshCoordinator(5_000);
    const signals: AbortSignal[] = [];

    const first = coordinator.run(
      ({ signal }) => {
        signals.push(signal);
        return new Promise<boolean>((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      }
    );

    const second = coordinator.run(
      async ({ signal }) => {
        signals.push(signal);
        return true;
      },
      { abortPrevious: true }
    );

    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(await second).toBe(true);
    expect(await first).toBe(false);
    expect(coordinator.getMetrics().abortedCount).toBe(1);
  });

  it("settles an aborted round immediately when its task ignores AbortSignal", async () => {
    const coordinator = new CoreRefreshCoordinator(60_000);
    const first = coordinator.run(async () => {
      await new Promise<void>(() => {
        // Simulate a third-party request that ignores AbortSignal forever.
      });
      return true;
    });

    coordinator.abort();

    await expect(first).resolves.toBe(false);
    expect(coordinator.inFlight).toBe(false);
  });

  it("debounces bursty schedule triggers into a single call", async () => {
    vi.useFakeTimers();
    const coordinator = new CoreRefreshCoordinator(5_000);
    const trigger = vi.fn();

    for (let i = 0; i < 10; i += 1) {
      coordinator.schedule(trigger, 150);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(trigger).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(150);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it("isolates non-critical core requests so failures never reject the boot gate", async () => {
    const onError = vi.fn();
    const ok = await settleOptionalCoreRequest(async () => {
      throw new Error("notifications unavailable");
    }, onError);
    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("BoundedStreamChunkBuffer", () => {
  it("caps chunk count and bytes while reporting droppedChannelIds", () => {
    const buf = new BoundedStreamChunkBuffer({ maxChunks: 3, maxBytes: 512 });

    expect(buf.push({ channelId: "ch1", messageId: "m1", kind: "delta", delta: "a" })).toBe(true);
    expect(buf.push({ channelId: "ch1", messageId: "m1", kind: "delta", delta: "b" })).toBe(true); // coalesced
    expect(buf.push({ channelId: "ch1", messageId: "m2", kind: "delta", delta: "c" })).toBe(true);
    expect(buf.push({ channelId: "ch2", messageId: "m3", kind: "delta", delta: "d" })).toBe(true);
    expect(buf.length).toBe(3);

    // 4th distinct chunk exceeds maxChunks
    expect(buf.push({ channelId: "ch3", messageId: "m4", kind: "delta", delta: "e" })).toBe(false);
    // Oversized delta exceeds maxBytes
    expect(buf.push({ channelId: "ch2", messageId: "m3", kind: "delta", delta: "x".repeat(400) })).toBe(false);

    const metrics = buf.getMetrics();
    expect(metrics.droppedCount).toBe(2);
    expect(metrics.bytes).toBeLessThanOrEqual(512);

    const drained = buf.drain();
    expect(drained.chunks).toHaveLength(3);
    expect(drained.chunks[0].delta).toBe("ab");
    expect(drained.droppedChannelIds.sort()).toEqual(["ch2", "ch3"]);
    expect(buf.length).toBe(0);
    expect(buf.bufferedBytes).toBe(0);
  });
});

describe("frontend state bounds (dispatchProgress & finishedChannels)", () => {
  it("prunes expired terminal dispatch entries and enforces LRU capacity while keeping active IDs", () => {
    const now = 1_000_000;
    const map = new Map<string, TrackedDispatchProgressEntry>();
    map.set("d_old_done", {
      entry: { status: "completed" },
      updatedAt: now - 40 * 60_000,
      lastAccessedAt: now - 40 * 60_000,
    });
    map.set("d_active_old", {
      entry: { status: "completed" },
      updatedAt: now - 40 * 60_000,
      lastAccessedAt: now - 40 * 60_000,
    });
    map.set("d_recent_1", {
      entry: { status: "completed" },
      updatedAt: now - 1_000,
      lastAccessedAt: now - 5_000,
    });
    map.set("d_recent_2", {
      entry: { status: "completed" },
      updatedAt: now - 1_000,
      lastAccessedAt: now - 1_000,
    });
    map.set("d_running", {
      entry: { status: "running" },
      updatedAt: now - 1_000,
      lastAccessedAt: now - 2_000,
    });

    const active = new Set(["d_active_old"]);
    pruneDispatchProgressMap(map, active, { now, maxEntries: 3, ttlMs: 30 * 60_000 });

    expect(map.has("d_old_done")).toBe(false);
    expect(map.has("d_active_old")).toBe(true);
    expect(map.has("d_running")).toBe(true);
    expect(map.has("d_recent_2")).toBe(true);
    expect(map.size).toBe(3);

    const state = syncActiveDispatchProgressState(
      new Map([["d_stale_in_state", { status: "completed" }]]),
      map,
      active,
      now
    );
    expect(state.has("d_stale_in_state")).toBe(false);
    expect(state.has("d_active_old")).toBe(true);
    expect(state.size).toBe(1);
  });

  it("keeps every active dispatch entry when active work exceeds the LRU cap", () => {
    const now = 1_000_000;
    const map = new Map<string, TrackedDispatchProgressEntry>();
    for (let i = 0; i < 3; i += 1) {
      map.set(`d_active_${i}`, {
        entry: { status: "running" },
        updatedAt: now,
        lastAccessedAt: now + i,
      });
    }
    map.set("d_done", {
      entry: { status: "completed" },
      updatedAt: now,
      lastAccessedAt: now - 1,
    });

    pruneDispatchProgressMap(map, new Set(["d_active_0", "d_active_1", "d_active_2"]), {
      now,
      maxEntries: 2,
      ttlMs: 60_000,
    });

    expect([...map.keys()]).toEqual(["d_active_0", "d_active_1", "d_active_2"]);
  });

  it("filters finishedChannels by valid IDs, TTL, and capacity cap", () => {
    const timestamps = new Map<string, number>();
    let set: ReadonlySet<string> = new Set();
    set = addFinishedChannel(set, timestamps, "ch_1", { now: 1_000, maxEntries: 2, ttlMs: 10_000 });
    set = addFinishedChannel(set, timestamps, "ch_2", { now: 2_000, maxEntries: 2, ttlMs: 10_000 });
    set = addFinishedChannel(set, timestamps, "ch_3", { now: 3_000, maxEntries: 2, ttlMs: 10_000 });

    expect([...set]).toEqual(["ch_2", "ch_3"]);

    set = pruneFinishedChannels(set, timestamps, {
      validChannelIds: new Set(["ch_3"]),
      now: 4_000,
      maxEntries: 2,
      ttlMs: 10_000,
    });
    expect([...set]).toEqual(["ch_3"]);

    set = pruneFinishedChannels(set, timestamps, {
      now: 20_000,
      maxEntries: 2,
      ttlMs: 10_000,
    });
    expect(set.size).toBe(0);
    expect(timestamps.size).toBe(0);
  });
});
