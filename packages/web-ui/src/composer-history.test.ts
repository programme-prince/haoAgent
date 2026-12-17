import type { MessageRecord } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import {
  collectComposerHistory,
  navigateComposerHistory,
  type HistoryNavigationState,
} from "./composer-history.js";

function makeMessage(overrides: Partial<MessageRecord> & { id: string }): MessageRecord {
  const now = "2026-12-08T10:00:00.000Z";
  return {
    channelId: "ch_1",
    traceId: "trace_1",
    senderType: "user",
    content: "",
    thought: "",
    toolCalls: [],
    blocks: [],
    attachments: [],
    status: "done",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as MessageRecord;
}

describe("composer history", () => {
  it("collects user messages in chronological order and ignores bots/empty", () => {
    const history = collectComposerHistory([
      makeMessage({ id: "m1", content: "第一条" }),
      makeMessage({ id: "m2", senderType: "bot", content: "回复" }),
      makeMessage({ id: "m3", content: "   " }),
      makeMessage({ id: "m4", content: "第二条\n多行" }),
      makeMessage({ id: "m5", content: "第二条\n多行" }),
      makeMessage({ id: "m6", content: "第三条" }),
    ]);
    expect(history).toEqual(["第一条", "第二条\n多行", "第三条"]);
  });

  it("navigates older, stops at oldest, then returns to the stashed draft", () => {
    const history = ["a", "b", "c"];
    let state: HistoryNavigationState = { index: -1, draft: "" };

    let res = navigateComposerHistory({ history, state, direction: -1, currentText: "草稿" });
    expect(res).toEqual({ handled: true, nextIndex: 2, nextText: "c", stashDraft: "草稿" });
    state = { index: 2, draft: "草稿" };

    res = navigateComposerHistory({ history, state, direction: -1, currentText: "c" });
    expect(res).toMatchObject({ handled: true, nextIndex: 1, nextText: "b" });
    state = { index: 1, draft: "草稿" };

    res = navigateComposerHistory({ history, state, direction: -1, currentText: "b" });
    expect(res).toMatchObject({ handled: true, nextIndex: 0, nextText: "a" });
    state = { index: 0, draft: "草稿" };

    res = navigateComposerHistory({ history, state, direction: -1, currentText: "a" });
    expect(res).toEqual({ handled: true, nextIndex: 0, nextText: null });

    res = navigateComposerHistory({ history, state, direction: 1, currentText: "a" });
    expect(res).toMatchObject({ handled: true, nextIndex: 1, nextText: "b" });
    state = { index: 1, draft: "草稿" };

    res = navigateComposerHistory({ history, state, direction: 1, currentText: "b" });
    expect(res).toMatchObject({ handled: true, nextIndex: 2, nextText: "c" });
    state = { index: 2, draft: "草稿" };

    res = navigateComposerHistory({ history, state, direction: 1, currentText: "c" });
    expect(res).toEqual({ handled: true, nextIndex: -1, nextText: "草稿" });
  });

  it("ignores ArrowDown when not browsing and ArrowUp with empty history", () => {
    expect(
      navigateComposerHistory({ history: ["a"], state: { index: -1, draft: "" }, direction: 1, currentText: "x" })
    ).toEqual({ handled: false });
    expect(
      navigateComposerHistory({ history: [], state: { index: -1, draft: "" }, direction: -1, currentText: "" })
    ).toEqual({ handled: false });
  });
});
