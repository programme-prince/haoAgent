import type { MessageRecord } from "@haoagent/shared";
import { expect, it } from "vitest";
import { orderTaskNotices } from "./task-notice-order.js";
import { thoughtChunks } from "./components/ThoughtTranslation.js";

it("repairs legacy inverted notices by task ID, keeping unrelated and already ordered rows in place", () => {
  const row = (kind: string, taskId: string) => ({
    senderType: ["dispatched", "reused"].includes(kind) ? "bot" : "system",
    blocks: [{ type: "subsession", sessionId: "same-child", kind, taskId }],
  } as MessageRecord);
  const old = row("dispatched", "1"), prev = row("report", "1"), blocker = row("blocker", "2");
  const report = row("report", "2"), next = row("reused", "2"), orphan = row("blocker", "other");
  const expected = [old, prev, orphan, next, blocker, report];
  expect(orderTaskNotices([old, prev, orphan, blocker, report, next])).toEqual(expected);
  expect(orderTaskNotices(expected)).toEqual(expected);
});

it("preserves paragraph breaks and Unicode across bounded streaming translation chunks", () => {
  const text = "x".repeat(599) + "🌟" + "a".repeat(4000) + "\n\n测试";
  for (const live of [true, false]) {
    const chunks = thoughtChunks(text, live);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every(chunk => chunk.length <= 3000 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
  }
});
