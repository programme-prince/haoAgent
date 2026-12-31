import { afterEach, describe, expect, it, vi } from "vitest";
import type { WsServerEnvelope } from "@haoagent/shared";
import {
  DEFAULT_WS_MAX_BUFFERED_BYTES,
  WsBroadcastHub,
  matchesGlobalEventPattern,
  type WsSendableSocket,
} from "./ws-broadcast.js";

class FakeWsSocket implements WsSendableSocket {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  terminated = false;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }

  clear(): void {
    this.sent = [];
  }
}

let seqCounter = 0;
function makeEnv(
  channelId: string,
  event: WsServerEnvelope["event"],
  seq = ++seqCounter
): WsServerEnvelope {
  return {
    seq,
    timestamp: "2026-12-31T08:00:00.000Z",
    channelId,
    traceId: `tr_${seq}`,
    event,
  };
}

describe("WsBroadcastHub (P0-1)", () => {
  afterEach(() => {
    vi.useRealTimers();
    seqCounter = 0;
  });

  it("matches exact and trailing prefix wildcard globalEvent patterns", () => {
    const patterns = new Set(["bot.status", "approval.*", "notification.*"]);
    expect(matchesGlobalEventPattern(patterns, "bot.status")).toBe(true);
    expect(matchesGlobalEventPattern(patterns, "bot.updated")).toBe(false);
    expect(matchesGlobalEventPattern(patterns, "approval.requested")).toBe(true);
    expect(matchesGlobalEventPattern(patterns, "approval.resolved")).toBe(true);
    expect(matchesGlobalEventPattern(patterns, "notification.created")).toBe(true);
    expect(matchesGlobalEventPattern(patterns, "message.delta")).toBe(false);
  });

  it("keeps legacy '*' subscription backwards-compatible", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 0 });
    const legacy = new FakeWsSocket();
    hub.register(legacy);

    hub.publish(
      makeEnv("ch_bg", { type: "message.delta", messageId: "m1", botId: "b1", delta: "hi" })
    );
    hub.publish(
      makeEnv("ch_bg", {
        type: "message.tool_output",
        messageId: "m1",
        botId: "b1",
        callId: "c1",
        delta: "out",
        seq: 1,
        totalChars: 3,
        droppedChars: 0,
      })
    );
    hub.publish(makeEnv("ch_bg", { type: "bot.status", botId: "b1", status: "busy" }));

    expect(legacy.sent.map((m) => (m.event as { type: string }).type)).toEqual([
      "message.delta",
      "message.tool_output",
      "bot.status",
    ]);
    hub.close();
  });

  it("filters background high-frequency events and switches active channel immediately", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 0 });
    const renderer = new FakeWsSocket();
    hub.register(renderer);
    const globalEvents = [
      "bot.status",
      "session.busy",
      "approval.*",
      "notification.*",
      "channel.updated",
      "message.done",
    ];
    hub.subscribe(renderer, ["ch_active"], globalEvents);

    // Background channel high-frequency events must NOT be sent
    hub.publish(
      makeEnv("ch_bg", { type: "message.delta", messageId: "m_bg", botId: "b2", delta: "secret" })
    );
    hub.publish(
      makeEnv("ch_bg", { type: "message.thought", messageId: "m_bg", botId: "b2", delta: "think" })
    );
    hub.publish(
      makeEnv("ch_bg", {
        type: "message.tool_output",
        messageId: "m_bg",
        botId: "b2",
        callId: "c1",
        delta: "big output",
        seq: 1,
        totalChars: 10,
        droppedChars: 0,
      })
    );
    hub.publish(
      makeEnv("ch_bg", {
        type: "channel.stats_updated",
        stats: {
          channelId: "ch_bg",
          turnCount: 1,
          promptTokens: 10,
          completionTokens: 20,
          totalTokens: 30,
          cachedTokens: 0,
          reasoningTokens: 0,
          estimatedCostUsd: 0,
        } as unknown as Extract<WsServerEnvelope["event"], { type: "channel.stats_updated" }>["stats"],
      })
    );
    expect(renderer.sent).toHaveLength(0);

    // Global metadata from background channel MUST still arrive
    hub.publish(makeEnv("ch_bg", { type: "bot.status", botId: "b2", status: "busy" }));
    hub.publish(makeEnv("ch_bg", { type: "session.busy", busy: true }));
    hub.publish(
      makeEnv("ch_bg", {
        type: "approval.requested",
        approval: { id: "apr_1", channelId: "ch_bg" } as unknown as Extract<
          WsServerEnvelope["event"],
          { type: "approval.requested" }
        >["approval"],
      })
    );
    expect(renderer.sent).toHaveLength(3);

    // Background message.done is delivered as lightweight summary without finalContent/blocks
    hub.publish(
      makeEnv("ch_bg", {
        type: "message.done",
        messageId: "m_bg",
        status: "done",
        finalContent: "HUGE FINAL CONTENT",
        blocks: [{ type: "text", text: "HUGE BLOCK" }],
      })
    );
    const bgDone = renderer.sent.at(-1)?.event as Record<string, unknown>;
    expect(bgDone.type).toBe("message.done");
    expect(bgDone.status).toBe("done");
    expect(bgDone.finalContent).toBeUndefined();
    expect(bgDone.blocks).toBeUndefined();

    // Active channel gets full events including delta and full message.done
    renderer.clear();
    hub.publish(
      makeEnv("ch_active", { type: "message.delta", messageId: "m_a", botId: "b1", delta: "hello" })
    );
    hub.publish(
      makeEnv("ch_active", {
        type: "message.done",
        messageId: "m_a",
        status: "done",
        finalContent: "FULL CONTENT",
        blocks: [{ type: "text", text: "FULL BLOCK" }],
      })
    );
    expect(renderer.sent).toHaveLength(2);
    expect((renderer.sent[1].event as Record<string, unknown>).finalContent).toBe("FULL CONTENT");

    // Switching active channel takes effect immediately
    renderer.clear();
    hub.subscribe(renderer, ["ch_bg"], globalEvents);
    hub.publish(
      makeEnv("ch_active", { type: "message.delta", messageId: "m_a", botId: "b1", delta: "ignored" })
    );
    hub.publish(
      makeEnv("ch_bg", { type: "message.delta", messageId: "m_bg", botId: "b2", delta: "now visible" })
    );
    expect(renderer.sent).toHaveLength(1);
    expect(renderer.sent[0].channelId).toBe("ch_bg");
    expect((renderer.sent[0].event as { delta: string }).delta).toBe("now visible");
    hub.close();
  });

  it("delivers only browser.op_fallback_requested to HeadlessFallbackBridge subscriber", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 0 });
    const bridge = new FakeWsSocket();
    hub.register(bridge);
    hub.subscribe(bridge, [], ["browser.op_fallback_requested"]);

    hub.publish(
      makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "nope" })
    );
    hub.publish(makeEnv("ch_1", { type: "bot.status", botId: "b1", status: "busy" }));
    hub.publish(
      makeEnv("ch_1", {
        type: "browser.op_requested",
        op: { opId: "op1" } as unknown as Extract<
          WsServerEnvelope["event"],
          { type: "browser.op_requested" }
        >["op"],
      })
    );
    hub.publish(
      makeEnv("ch_1", {
        type: "browser.op_fallback_requested",
        op: { opId: "op2" } as unknown as Extract<
          WsServerEnvelope["event"],
          { type: "browser.op_fallback_requested" }
        >["op"],
      })
    );

    expect(bridge.sent).toHaveLength(1);
    expect((bridge.sent[0].event as { type: string; op: { opId: string } }).type).toBe(
      "browser.op_fallback_requested"
    );
    expect((bridge.sent[0].event as { op: { opId: string } }).op.opId).toBe("op2");
    hub.close();
  });

  it("coalesces rapid message.delta/thought/stats and preserves strict ordering on structural events", () => {
    vi.useFakeTimers();
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 40 });
    const ws = new FakeWsSocket();
    hub.register(ws);
    hub.subscribe(ws, ["ch_1"]);

    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "He" }));
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "llo" }));
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "!" }));
    expect(ws.sent).toHaveLength(0);

    // Flipping to thought flushes pending text delta first
    hub.publish(makeEnv("ch_1", { type: "message.thought", messageId: "m1", botId: "b1", delta: "T1" }));
    hub.publish(makeEnv("ch_1", { type: "message.thought", messageId: "m1", botId: "b1", delta: "T2" }));
    expect(ws.sent).toHaveLength(1);
    expect(ws.sent[0].event).toEqual({
      type: "message.delta",
      messageId: "m1",
      botId: "b1",
      delta: "Hello!",
    });

    // Structural message.done flushes pending thought before emitting done
    hub.publish(makeEnv("ch_1", { type: "message.done", messageId: "m1", status: "done" }));
    expect(ws.sent.map((m) => (m.event as { type: string }).type)).toEqual([
      "message.delta",
      "message.thought",
      "message.done",
    ]);
    expect((ws.sent[1].event as { delta: string }).delta).toBe("T1T2");

    // Stats coalescing keeps latest snapshot only
    ws.clear();
    const makeStats = (tokens: number) =>
      ({
        channelId: "ch_1",
        totalTokens: tokens,
      }) as unknown as Extract<WsServerEnvelope["event"], { type: "channel.stats_updated" }>["stats"];
    hub.publish(makeEnv("ch_1", { type: "channel.stats_updated", stats: makeStats(10) }));
    hub.publish(makeEnv("ch_1", { type: "channel.stats_updated", stats: makeStats(25) }));
    expect(ws.sent).toHaveLength(0);
    vi.advanceTimersByTime(40);
    expect(ws.sent).toHaveLength(1);
    expect(((ws.sent[0].event as { stats: { totalTokens: number } }).stats).totalTokens).toBe(25);
    hub.close();
  });

  it("applies backpressure protection by dropping deltas while preserving critical events and emitting resync_required", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({
      coalesceMs: 0,
      maxBufferedBytes: DEFAULT_WS_MAX_BUFFERED_BYTES,
    });
    const slow = new FakeWsSocket();
    hub.register(slow);
    hub.subscribe(slow, ["ch_1"]);

    slow.bufferedAmount = DEFAULT_WS_MAX_BUFFERED_BYTES + 1024;
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "drop-me" }));
    expect(slow.sent).toHaveLength(0);
    expect(hub.getSubscription(slow)?.droppedCount).toBe(1);

    // Critical events are NEVER dropped even under backpressure
    hub.publish(makeEnv("ch_1", { type: "bot.status", botId: "b1", status: "busy" }));
    expect(slow.sent).toHaveLength(1);
    expect((slow.sent[0].event as { type: string }).type).toBe("bot.status");

    // When buffer drains below half threshold, resync_required is emitted once
    slow.clear();
    slow.bufferedAmount = 0;
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "resume" }));
    expect(slow.sent[0]).toEqual({ type: "resync_required", channelId: "ch_1" });
    expect((slow.sent[1].event as { delta: string }).delta).toBe("resume");
    hub.close();
  });

  it("emits resync_required on message.done even while backpressured, isolates throwing sockets, and prunes droppedChannels on unsubscribe", () => {
    const hub = new WsBroadcastHub<FakeWsSocket>({
      coalesceMs: 0,
      maxBufferedBytes: DEFAULT_WS_MAX_BUFFERED_BYTES,
    });
    const slow = new FakeWsSocket();
    const healthy = new FakeWsSocket();
    const broken = new FakeWsSocket();
    broken.send = () => {
      throw new Error("socket closing");
    };
    hub.register(broken);
    hub.register(slow);
    hub.register(healthy);
    hub.subscribe(broken, ["ch_1"]);
    hub.subscribe(slow, ["ch_1"]);
    hub.subscribe(healthy, ["ch_1"]);

    // Throwing socket must NOT block healthy recipients
    hub.publish(makeEnv("ch_1", { type: "bot.status", botId: "b1", status: "busy" }));
    expect(slow.sent).toHaveLength(1);
    expect(healthy.sent).toHaveLength(1);

    // High backpressure drops delta, then message.done still forces resync_required before done
    slow.clear();
    slow.bufferedAmount = DEFAULT_WS_MAX_BUFFERED_BYTES + 1;
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "x" }));
    expect(slow.sent).toHaveLength(0);
    hub.publish(makeEnv("ch_1", { type: "message.done", messageId: "m1", status: "done" }));
    expect(slow.sent.map((m) => m.type ?? (m.event as { type: string }).type)).toEqual([
      "resync_required",
      "message.done",
    ]);

    // Unsubscribing from a channel drops stale droppedChannels entries for that channel
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m2", botId: "b1", delta: "y" }));
    expect(hub.getSubscription(slow)?.droppedChannels.has("ch_1")).toBe(true);
    hub.subscribe(slow, ["ch_2"]);
    expect(hub.getSubscription(slow)?.droppedChannels.has("ch_1")).toBe(false);
    hub.close();
  });

  it("isolates coalescing buffers across concurrent channels and messages", () => {
    vi.useFakeTimers();
    const hub = new WsBroadcastHub<FakeWsSocket>({ coalesceMs: 40 });
    const ws = new FakeWsSocket();
    hub.register(ws);
    hub.subscribe(ws, ["ch_1", "ch_2"]);

    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "A1" }));
    hub.publish(makeEnv("ch_2", { type: "message.delta", messageId: "m2", botId: "b2", delta: "B1" }));
    hub.publish(makeEnv("ch_1", { type: "message.delta", messageId: "m1", botId: "b1", delta: "A2" }));
    hub.publish(makeEnv("ch_2", { type: "message.delta", messageId: "m2", botId: "b2", delta: "B2" }));

    vi.advanceTimersByTime(40);
    expect(ws.sent).toHaveLength(2);
    expect(ws.sent[0]).toMatchObject({
      channelId: "ch_1",
      event: { type: "message.delta", messageId: "m1", delta: "A1A2" },
    });
    expect(ws.sent[1]).toMatchObject({
      channelId: "ch_2",
      event: { type: "message.delta", messageId: "m2", delta: "B1B2" },
    });
    hub.close();
  });
});
