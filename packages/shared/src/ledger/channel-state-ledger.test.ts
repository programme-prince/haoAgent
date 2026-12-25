import { describe, expect, it } from "vitest";
import {
  ChannelStateLedger,
  getMessageSendKey,
  reconcileChannelSnapshot,
  type LedgerMessageLike,
} from "./channel-state-ledger.js";

function makeMsg(overrides: Partial<LedgerMessageLike> = {}): LedgerMessageLike {
  return {
    id: "msg_1",
    channelId: "ch_1",
    senderType: "bot",
    status: "done",
    content: "hello",
    thought: "",
    toolCalls: [],
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides,
  };
}

describe("ChannelStateLedger", () => {
  it("keeps optimistic sendKey stable across server persistence", () => {
    expect(getMessageSendKey({ id: "temp_1", optimisticId: "opt_1" })).toBe("opt_1");
    expect(getMessageSendKey({ id: "msg_99", optimisticId: "opt_1" })).toBe("opt_1");
    expect(getMessageSendKey({ id: "msg_99" })).toBe("msg_99");
  });

  it("never resurrects tombstoned messages from late snapshots", () => {
    const ledger = new ChannelStateLedger();
    ledger.addTombstone("msg_suppressed", 200);

    const next = reconcileChannelSnapshot(
      [makeMsg({ id: "msg_keep" })],
      [makeMsg({ id: "msg_suppressed", content: "NO_REPLY" }), makeMsg({ id: "msg_keep" })],
      {
        channelId: "ch_1",
        requestedAt: 100,
        ledger,
        existedBeforeSync: new Set(["msg_keep"]),
        shouldKeepLocalOnly: () => false,
      }
    );

    expect(next.map((m) => m.id)).toEqual(["msg_keep"]);
  });

  it("prevents stale snapshots from regressing a newly finished message back to streaming", () => {
    const ledger = new ChannelStateLedger();
    ledger.markLiveWrite("msg_1", 250);

    const next = reconcileChannelSnapshot(
      [makeMsg({ id: "msg_1", status: "done", content: "final answer" })],
      [makeMsg({ id: "msg_1", status: "streaming", content: "part" })],
      {
        channelId: "ch_1",
        requestedAt: 100,
        ledger,
        existedBeforeSync: new Set(["msg_1"]),
        shouldKeepLocalOnly: () => false,
      }
    );

    expect(next).toHaveLength(1);
    expect(next[0].status).toBe("done");
    expect(next[0].content).toBe("final answer");
  });

  it("keeps live-written local-only messages absent from a stale snapshot", () => {
    const ledger = new ChannelStateLedger();
    ledger.markLiveWrite("msg_new", 300);

    const next = reconcileChannelSnapshot(
      [makeMsg({ id: "msg_new", status: "done", content: "fresh" })],
      [makeMsg({ id: "msg_old", status: "done", content: "old" })],
      {
        channelId: "ch_1",
        requestedAt: 150,
        ledger,
        existedBeforeSync: new Set(["msg_new"]),
        shouldKeepLocalOnly: () => false,
      }
    );

    expect(next.map((m) => m.id)).toEqual(["msg_new", "msg_old"]);
  });

  it("merges streaming content, thought, and tool calls monotonically", () => {
    const ledger = new ChannelStateLedger();
    ledger.markLiveWrite("msg_s", 220);

    const next = reconcileChannelSnapshot(
      [
        makeMsg({
          id: "msg_s",
          status: "streaming",
          content: "hello world",
          thought: "thinking deeply",
          toolCalls: [
            {
              callId: "c1",
              toolName: "read_file",
              args: { path: "a.ts" },
              status: "completed",
              resultPreview: "ok",
            },
          ],
          blocks: [{ type: "text", text: "hello world" }],
        }),
      ],
      [
        makeMsg({
          id: "msg_s",
          status: "streaming",
          content: "hello",
          thought: "think",
          toolCalls: [
            {
              callId: "c1",
              toolName: "read_file",
              args: {},
              status: "running",
            },
          ],
          blocks: [{ type: "text", text: "hello" }],
        }),
      ],
      {
        channelId: "ch_1",
        requestedAt: 100,
        ledger,
        existedBeforeSync: new Set(["msg_s"]),
        shouldKeepLocalOnly: () => false,
      }
    );

    expect(next[0].content).toBe("hello world");
    expect(next[0].thought).toBe("thinking deeply");
    expect(next[0].toolCalls[0].status).toBe("completed");
    expect(next[0].toolCalls[0].resultPreview).toBe("ok");
  });
});
