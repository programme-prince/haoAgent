import { describe, expect, it } from "vitest";
import type { MessageRecord } from "@haoagent/shared";
import { isHiddenNoReplyMessage, shouldKeepLocalOnlyMessage } from "./message-sync.js";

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
