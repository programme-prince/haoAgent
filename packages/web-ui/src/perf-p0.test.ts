import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolCallSnapshot, ToolOutputSnapshot, WsServerEnvelope } from "@haoagent/shared";
import {
  CLIENT_OPEN_OUTPUT_MAX_CHARS,
  CLIENT_OUTPUT_MAX_CHARS,
  CLIENT_TOOL_OUTPUT_LRU_LIMIT,
  clearInlineOutputPreviewCache,
  getCachedInlineOutputPreview,
  makeToolOutputKey,
} from "./tool-outputs.js";
import { TOOL_OUTPUT_BATCH_MS, ToolOutputExternalStore } from "./use-tool-outputs.js";
import {
  DEFAULT_LIVE_LIST_MAX_ATTEMPTS,
  DEFAULT_LIVE_LIST_RETRY_DELAY_MS,
  loadLiveListWithRetry,
} from "./use-live-list.js";
import { areChatMessageRowPropsEqual, computeMentionBotSignature } from "./chat-row-memo.js";
import { computeBotDmChannelSignature } from "./components/Inspector.js";

function env(
  channelId: string,
  event: WsServerEnvelope["event"],
  seq = 1
): WsServerEnvelope {
  return {
    seq,
    timestamp: "2026-12-31T08:00:00.000Z",
    channelId,
    traceId: `tr_${seq}`,
    event,
  };
}

function makeToolCall(callId: string, status: ToolCallSnapshot["status"] = "running"): ToolCallSnapshot {
  return {
    callId,
    toolName: "commandExecution",
    args: { command: `echo ${callId}` },
    status,
    supportsLiveOutput: true,
  };
}

function makeSnap(
  channelId: string,
  messageId: string,
  callId: string,
  output: string,
  seq = 1
): ToolOutputSnapshot {
  return {
    channelId,
    messageId,
    traceId: "tr_1",
    botId: "b1",
    callId,
    toolName: "commandExecution",
    command: `echo ${callId}`,
    status: "completed",
    output,
    droppedChars: 0,
    totalChars: output.length,
    seq,
    live: true,
    startedAt: "2026-12-31T08:00:00.000Z",
    updatedAt: "2026-12-31T08:00:01.000Z",
  };
}

describe("ToolOutputExternalStore (P0-2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearInlineOutputPreviewCache();
  });

  it("ignores background channel outputs, keeps stable getEntry, and emits 0 meta updates for non-open entries", () => {
    vi.useFakeTimers();
    const store = new ToolOutputExternalStore();
    store.setActiveChannel("ch_active");

    const metaListener = vi.fn();
    const entryListener = vi.fn();
    store.subscribe(metaListener);
    store.subscribeEntry("m_active", "c_1", entryListener);

    const getEntryRefBefore = store.getEntry;
    const subscribeEntryRefBefore = store.subscribeEntry;

    // Background channel output must be completely ignored
    store.onEnvelope(
      env("ch_bg", {
        type: "message.tool_output",
        messageId: "m_bg",
        botId: "b2",
        callId: "c_bg",
        delta: "noise",
        seq: 1,
        totalChars: 5,
        droppedChars: 0,
      })
    );
    vi.advanceTimersByTime(TOOL_OUTPUT_BATCH_MS * 2);
    expect(store.entryCount).toBe(0);
    expect(metaListener).toHaveBeenCalledTimes(0);

    // Active channel non-open output batches over 50ms, notifies ONLY per-entry listener (0 meta re-renders)
    store.onEnvelope(
      env("ch_active", {
        type: "message.tool_output",
        messageId: "m_active",
        botId: "b1",
        callId: "c_1",
        delta: "chunk1-",
        seq: 1,
        totalChars: 7,
        droppedChars: 0,
      })
    );
    store.onEnvelope(
      env("ch_active", {
        type: "message.tool_output",
        messageId: "m_active",
        botId: "b1",
        callId: "c_1",
        delta: "chunk2",
        seq: 2,
        totalChars: 13,
        droppedChars: 0,
      })
    );
    expect(entryListener).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(TOOL_OUTPUT_BATCH_MS);
    expect(entryListener).toHaveBeenCalledTimes(1);
    expect(metaListener).toHaveBeenCalledTimes(0);
    expect(store.getEntry("m_active", "c_1")?.output).toBe("chunk1-chunk2");

    // References remain permanently stable across updates
    expect(store.getEntry).toBe(getEntryRefBefore);
    expect(store.subscribeEntry).toBe(subscribeEntryRefBefore);
    store.dispose();
  });

  it("enforces strict LRU limit of 32 entries, protects open tabs, and drops inactive channel entries on switch", () => {
    const store = new ToolOutputExternalStore({ batchIntervalMs: 0 });
    store.setActiveChannel("ch_1");

    // Pin one open tab on ch_1
    const pinnedKey = store.openEntry({
      channelId: "ch_1",
      messageId: "m_pin",
      traceId: "tr_pin",
      botId: "b1",
      toolCall: makeToolCall("c_pin", "running"),
    });

    // Push 45 non-open entries into ch_1 (exceeds LRU limit 32)
    for (let i = 0; i < 45; i++) {
      store.onEnvelope(
        env("ch_1", {
          type: "message.tool",
          messageId: `m_${i}`,
          botId: "b1",
          toolCall: makeToolCall(`c_${i}`, "completed"),
        })
      );
    }

    expect(store.entryCount).toBe(CLIENT_TOOL_OUTPUT_LRU_LIMIT);
    expect(store.getEntry("m_pin", "c_pin")).toBeDefined();
    expect(store.getEntry("m_0", "c_0")).toBeUndefined();
    expect(store.getEntry("m_44", "c_44")).toBeDefined();

    // Switching channel drops all non-open ch_1 entries while retaining the pinned open tab
    store.setActiveChannel("ch_2");
    expect(store.entryCount).toBe(1);
    expect(store.getEntry("m_pin", "c_pin")).toBeDefined();

    // Open tab from ch_1 continues receiving live outputs and unread badge on completion
    store.onEnvelope(
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_pin",
        botId: "b1",
        callId: "c_pin",
        delta: "bg live output",
        seq: 1,
        totalChars: 14,
        droppedChars: 0,
      })
    );
    expect(store.getEntry("m_pin", "c_pin")?.output).toBe("bg live output");
    store.setActiveKey("");
    store.onEnvelope(env("ch_1", { type: "message.done", messageId: "m_pin", status: "done" }));
    expect(store.getSnapshot().unreadKeys[pinnedKey]).toBe(true);

    // Closing the pinned tab clears unread and drops it because it belongs to inactive ch_1
    store.closeOutput(pinnedKey);
    expect(store.entryCount).toBe(0);
    expect(store.getSnapshot().unreadKeys[pinnedKey]).toBeUndefined();
    store.dispose();
  });

  it("caps synced non-open entries to 64KB while preserving full unclipped output for opened tabs", () => {
    const store = new ToolOutputExternalStore({ batchIntervalMs: 0 });
    store.setActiveChannel("ch_1");
    const huge = "A".repeat(CLIENT_OUTPUT_MAX_CHARS + 5000);

    // Channel sync clamps non-open entries to CLIENT_OUTPUT_MAX_CHARS (64KB)
    store.mergeSnapshots([makeSnap("ch_1", "m_sync", "c_1", huge, 1)], {
      maxChars: CLIENT_OUTPUT_MAX_CHARS,
    });
    const synced = store.getEntry("m_sync", "c_1");
    expect(synced?.output.length).toBe(CLIENT_OUTPUT_MAX_CHARS);
    expect(synced?.droppedChars).toBe(5000);

    // Explicit open + getToolOutput hydration restores the full server output
    store.openEntry({
      channelId: "ch_1",
      messageId: "m_sync",
      traceId: "tr_1",
      botId: "b1",
      toolCall: makeToolCall("c_1", "completed"),
    });
    store.mergeSnapshots([makeSnap("ch_1", "m_sync", "c_1", huge, 1)], {
      maxChars: CLIENT_OPEN_OUTPUT_MAX_CHARS,
    });
    expect(store.getEntry("m_sync", "c_1")?.output.length).toBe(huge.length);

    // Subsequent live WS deltas on an open tab MUST NOT clip it back down to 64KB
    store.onEnvelope(
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_sync",
        botId: "b1",
        callId: "c_1",
        delta: "!",
        seq: 2,
        totalChars: huge.length + 1,
        droppedChars: 0,
      })
    );
    expect(store.getEntry("m_sync", "c_1")?.output.length).toBe(huge.length + 1);

    // Closing the tab trims active-channel output back to the 64KB client cap
    store.closeOutput(makeToolOutputKey("m_sync", "c_1"));
    expect(store.getEntry("m_sync", "c_1")?.output.length).toBe(CLIENT_OUTPUT_MAX_CHARS);
    expect(store.getEntry("m_sync", "c_1")?.droppedChars).toBe(5001);
    store.dispose();
  });

  it("adds client overflow to server droppedChars when clamping synced snapshots", () => {
    const store = new ToolOutputExternalStore({ batchIntervalMs: 0 });
    store.setActiveChannel("ch_1");
    const big = "B".repeat(CLIENT_OUTPUT_MAX_CHARS + 3000);
    const snap = { ...makeSnap("ch_1", "m_drop", "c_1", big, 1), droppedChars: 10000 };
    store.mergeSnapshots([snap], { maxChars: CLIENT_OUTPUT_MAX_CHARS });
    const entry = store.getEntry("m_drop", "c_1");
    expect(entry?.output.length).toBe(CLIENT_OUTPUT_MAX_CHARS);
    expect(entry?.droppedChars).toBe(13000);
    store.dispose();
  });

  it("flushes batched tool outputs before structural message.tool updates", () => {
    vi.useFakeTimers();
    const store = new ToolOutputExternalStore();
    store.setActiveChannel("ch_1");
    store.onEnvelope(
      env("ch_1", {
        type: "message.tool_output",
        messageId: "m_ord",
        botId: "b1",
        callId: "c_1",
        delta: "final line",
        seq: 1,
        totalChars: 10,
        droppedChars: 0,
      })
    );
    expect(store.getEntry("m_ord", "c_1")).toBeUndefined();
    store.onEnvelope(
      env("ch_1", {
        type: "message.tool",
        messageId: "m_ord",
        botId: "b1",
        toolCall: makeToolCall("c_1", "completed"),
      })
    );
    const entry = store.getEntry("m_ord", "c_1");
    expect(entry?.output).toBe("final line");
    expect(entry?.status).toBe("completed");
    store.dispose();
  });

  it("memoizes inline output preview by (output.length, seq, output)", () => {
    const key = makeToolOutputKey("m1", "c1");
    const first = getCachedInlineOutputPreview({
      key,
      output: "\x1b[32mhello\x1b[0m",
      seq: 1,
    });
    const second = getCachedInlineOutputPreview({
      key,
      output: "\x1b[32mhello\x1b[0m",
      seq: 1,
    });
    expect(second).toBe(first);
    expect(first.text).toBe("hello");

    const updated = getCachedInlineOutputPreview({
      key,
      output: "\x1b[32mhello world\x1b[0m",
      seq: 2,
    });
    expect(updated).not.toBe(first);
    expect(updated.text).toBe("hello world");
  });

  it("bounds useLiveList retries to 3 attempts with 200ms backoff under continuous churn", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_LIVE_LIST_MAX_ATTEMPTS).toBe(3);
    expect(DEFAULT_LIVE_LIST_RETRY_DELAY_MS).toBe(200);

    let rev = 0;
    const commits: string[][] = [];
    const timestamps: number[] = [];
    const load = vi.fn(async () => {
      timestamps.push(Date.now());
      rev += 1; // Simulate concurrent WS mutation arriving mid-flight every time
      return [`snap-${rev}`];
    });

    const promise = loadLiveListWithRetry({
      load,
      getRevision: () => rev,
      isCurrent: () => true,
      onCommit: (snap) => commits.push(snap),
    });

    await vi.runAllTimersAsync();
    const attempts = await promise;

    expect(attempts).toBe(3);
    expect(load).toHaveBeenCalledTimes(3);
    expect(commits).toHaveLength(0);
    expect(timestamps[1] - timestamps[0]).toBe(200);
    expect(timestamps[2] - timestamps[1]).toBe(200);

    // When no mutation happens mid-flight, commits on first try
    let stableRev = 5;
    const stableLoad = vi.fn(async () => ["ok"]);
    const stableCommits: string[][] = [];
    const stableAttempts = await loadLiveListWithRetry({
      load: stableLoad,
      getRevision: () => stableRev,
      isCurrent: () => true,
      onCommit: (snap) => stableCommits.push(snap),
    });
    expect(stableAttempts).toBe(1);
    expect(stableLoad).toHaveBeenCalledTimes(1);
    expect(stableCommits).toEqual([["ok"]]);
  });

  it("keeps ChatMessageRow memo intact on bot.status, session.busy, and background tool_output (0 re-renders)", () => {
    const store = new ToolOutputExternalStore();
    store.setActiveChannel("ch_active");
    const botBefore = { id: "b1", name: "maomao", avatar: "cat", status: "idle" as const };
    const botAfterStatus = { id: "b1", name: "maomao", avatar: "cat", status: "busy" as const };

    // mentionTokens signature does not change on bot.status toggle
    expect(computeMentionBotSignature([botBefore])).toBe(
      computeMentionBotSignature([botAfterStatus])
    );
    // Changing bot name DOES invalidate signature
    expect(computeMentionBotSignature([botBefore])).not.toBe(
      computeMentionBotSignature([{ ...botBefore, name: "maomao2" }])
    );

    const stableRender = () => null;
    const stableMsg = { id: "m1" };
    const prevProps = {
      render: stableRender,
      message: stableMsg,
      remoteChannel: false,
      highlighted: false,
      copied: false,
      forking: false,
      displayStatus: "done",
      sender: botBefore,
      target: undefined,
      getToolOutput: store.getEntry,
      subscribeToolOutput: store.subscribeEntry,
      revisionBusy: false,
    };

    // Simulate bot.status change + background message.tool_output arrival
    store.onEnvelope(
      env("ch_bg", {
        type: "message.tool_output",
        messageId: "m_bg",
        botId: "b2",
        callId: "c1",
        delta: "bg chunk",
        seq: 1,
        totalChars: 8,
        droppedChars: 0,
      })
    );
    const nextProps = {
      ...prevProps,
      sender: botAfterStatus,
      getToolOutput: store.getEntry,
      subscribeToolOutput: store.subscribeEntry,
    };

    expect(areChatMessageRowPropsEqual(prevProps, nextProps)).toBe(true);

    // Changing actual sender name, message object, displayStatus, revisionBusy, or loadToolOutput DOES trigger re-render
    expect(
      areChatMessageRowPropsEqual(prevProps, { ...prevProps, sender: { ...botBefore, name: "renamed" } })
    ).toBe(false);
    expect(
      areChatMessageRowPropsEqual(prevProps, { ...prevProps, message: { id: "m1" } })
    ).toBe(false);
    expect(
      areChatMessageRowPropsEqual(prevProps, { ...prevProps, displayStatus: "streaming" })
    ).toBe(false);
    expect(
      areChatMessageRowPropsEqual(prevProps, { ...prevProps, revisionBusy: true })
    ).toBe(false);
    expect(
      areChatMessageRowPropsEqual(prevProps, { ...prevProps, loadToolOutput: () => {} })
    ).toBe(false);
    store.dispose();
  });

  it("keeps Inspector DM channel signature stable across session.busy and updatedAt churn", () => {
    const ch1 = { id: "ch_dm_1", type: "dm" as const, memberBotIds: ["b1"], session: { busy: false } };
    const ch2 = { id: "ch_dm_2", type: "dm" as const, memberBotIds: ["b2"], session: { busy: false } };
    const sig1 = computeBotDmChannelSignature([ch1, ch2], "b1", false);
    // session.busy flip on any channel produces identical signature -> no api.listItems refetch
    const flippedCh1 = { ...ch1, session: { busy: true } };
    const flippedCh2 = { ...ch2, session: { busy: true } };
    const sig2 = computeBotDmChannelSignature([flippedCh1, flippedCh2], "b1", false);
    expect(sig2).toBe(sig1);

    // Adding a new DM channel for b1 changes signature -> triggers refetch
    const sig3 = computeBotDmChannelSignature(
      [ch1, ch2, { id: "ch_dm_3", type: "dm" as const, memberBotIds: ["b1"] }],
      "b1",
      false
    );
    expect(sig3).not.toBe(sig1);
  });
});
