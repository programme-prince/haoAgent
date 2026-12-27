import { describe, expect, it } from "vitest";
import { ChannelStateLedger, reconcileChannelSnapshot, type MessageRecord } from "@haoagent/shared";
import {
  extendMessageHistoryRange,
  isHiddenNoReplyMessage,
  prependMessageHistory,
  readLatestMessageHistory,
  shouldKeepLocalOnlyMessage,
} from "./message-sync.js";

function makeMessage(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id: "msg_1",
    channelId: "ch_1",
    traceId: "trc_1",
    parentMessageId: null,
    senderType: "bot",
    senderBotId: "bot_a",
    targetBotId: null,
    hopDepth: 0,
    content: "NO_REPLY",
    thought: "",
    toolCalls: [],
    blocks: [{ type: "text", text: "NO_REPLY" }],
    attachments: [],
    status: "done",
    sourceGateway: "api",
    createdAt: "2026-12-23T03:34:00.000Z",
    updatedAt: "2026-12-23T03:34:01.000Z",
    ...overrides,
  };
}

describe("isHiddenNoReplyMessage", () => {
  it("hides done bot messages whose content is exactly NO_REPLY", () => {
    expect(isHiddenNoReplyMessage(makeMessage())).toBe(true);
    expect(isHiddenNoReplyMessage(makeMessage({ content: "  NO_REPLY\n" }))).toBe(true);
  });

  it("hides streaming NO_REPLY bubbles to avoid the transient flash", () => {
    expect(isHiddenNoReplyMessage(makeMessage({ status: "streaming" }))).toBe(true);
  });

  it("keeps messages that carry collaboration blocks, tool calls or attachments", () => {
    expect(isHiddenNoReplyMessage(makeMessage({
      blocks: [{ type: "subsession", kind: "report", sessionId: "s1", taskId: "t1", title: "x", state: "done" }],
    }))).toBe(false);
    expect(isHiddenNoReplyMessage(makeMessage({
      toolCalls: [{
        callId: "call_1",
        toolName: "bash",
        status: "completed",
        args: {},
      }],
    }))).toBe(false);
    expect(isHiddenNoReplyMessage(makeMessage({
      attachments: [{ type: "file", path: "a.txt" }],
    }))).toBe(false);
  });

  it("ignores user/system messages, errors and body text ending with NO_REPLY", () => {
    expect(isHiddenNoReplyMessage(makeMessage({ senderType: "user" }))).toBe(false);
    expect(isHiddenNoReplyMessage(makeMessage({ senderType: "system" }))).toBe(false);
    expect(isHiddenNoReplyMessage(makeMessage({ status: "error" }))).toBe(false);
    expect(isHiddenNoReplyMessage(makeMessage({ content: "汇报正文\n\nNO_REPLY" }))).toBe(false);
  });
});

describe("shouldKeepLocalOnlyMessage", () => {
  it("keeps messages that arrived while the sync request was in flight", () => {
    expect(shouldKeepLocalOnlyMessage(makeMessage({ status: "streaming" }), false)).toBe(true);
    expect(shouldKeepLocalOnlyMessage(makeMessage(), false)).toBe(true);
  });

  it("keeps pre-existing user messages and unfinished bot messages", () => {
    expect(shouldKeepLocalOnlyMessage(makeMessage({ senderType: "user" }), true)).toBe(true);
    expect(shouldKeepLocalOnlyMessage(makeMessage({ status: "streaming" }), true)).toBe(true);
    expect(shouldKeepLocalOnlyMessage(makeMessage({ status: "queued" }), true)).toBe(true);
  });

  it("drops pre-existing done bot messages that vanished from the server snapshot", () => {
    expect(shouldKeepLocalOnlyMessage(makeMessage(), true)).toBe(false);
    expect(shouldKeepLocalOnlyMessage(makeMessage(), true, "msg_0")).toBe(false);
  });

  it("keeps done bot messages older than the snapshot window (truncated, not deleted)", () => {
    expect(shouldKeepLocalOnlyMessage(makeMessage(), true, "msg_2")).toBe(true);
  });
});

describe("message history", () => {
  const page = (ids: string[], hasMore: boolean) => ({
    messages: ids.map((id) => makeMessage({ id })), hasMore,
  });

  it("prepends older messages once, keeps live versions, and excludes suppressed rows", () => {
    const current = [makeMessage({ id: "msg_4", content: "live update" }), makeMessage({ id: "msg_5" })];
    const { messages } = page(["msg_1", "msg_2", "msg_2", "msg_4"], false);
    expect(prependMessageHistory(current, messages, (id) => id === "msg_1"))
      .toEqual([messages[1], ...current]);
  });

  it("keeps the earlier cursor and its exhaustion status when refreshing the latest snapshot", () => {
    const latest = page(["msg_3", "msg_4"], true);
    const earlier = page(["msg_1", "msg_2"], false);
    const range = extendMessageHistoryRange(extendMessageHistoryRange(undefined, latest), earlier, "msg_3");
    const refreshed = page(["msg_4", "msg_5"], true);
    expect(extendMessageHistoryRange(range, refreshed))
      .toEqual({ oldestId: "msg_1", newestId: "msg_5", hasMore: false });

    const previous = [...earlier.messages, ...latest.messages];
    const merged = reconcileChannelSnapshot(previous, refreshed.messages, {
      channelId: "ch_1",
      requestedAt: 0,
      ledger: new ChannelStateLedger(),
      existedBeforeSync: new Set(previous.map(({ id }) => id)),
      snapshotOldestId: refreshed.messages[0].id,
      shouldKeepLocalOnly: shouldKeepLocalOnlyMessage,
    });
    expect(merged.map(({ id }) => id)).toEqual(["msg_1", "msg_2", "msg_3", "msg_4", "msg_5"]);
  });

  it("stops after an empty cursor page and uses the new snapshot when switching sessions", () => {
    const initial = extendMessageHistoryRange(undefined, page(["msg_3", "msg_4"], true));
    expect(extendMessageHistoryRange(initial, page([], false), "msg_3"))
      .toEqual({ oldestId: "msg_3", newestId: "msg_4", hasMore: false });
    expect(extendMessageHistoryRange(undefined, page(["msg_other"], false)))
      .toEqual({ oldestId: "msg_other", newestId: "msg_other", hasMore: false });
  });

  it("bridges reconnect gaps to the prior snapshot and stops when the request is stale", async () => {
    const cursors: Array<string | undefined> = [];
    const result = await readLatestMessageHistory(async (before) => {
      cursors.push(before);
      return before ? page(["msg_2", "msg_3"], true) : page(["msg_4", "msg_5"], true);
    }, "msg_2", () => true);
    expect(cursors).toEqual([undefined, "msg_4"]);
    expect(result).toEqual(page(["msg_2", "msg_3", "msg_4", "msg_5"], true));

    const staleCursors: Array<string | undefined> = [];
    const stale = await readLatestMessageHistory(async (before) => {
      staleCursors.push(before);
      return page(["msg_4", "msg_5"], true);
    }, "msg_2", () => false);
    expect(staleCursors).toEqual([undefined]);
    expect(stale).toBeUndefined();
  });
});
