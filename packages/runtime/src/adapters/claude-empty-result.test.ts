import { expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

function sessionWith(messages: unknown[], resumeExternalSessionId?: string) {
  vi.mocked(query).mockReturnValue({
    async *[Symbol.asyncIterator]() { for (const message of messages) yield message; },
    close() {},
  } as unknown as Query);
  return new ClaudeSdkAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
    mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all", resumeExternalSessionId,
  });
}

const noop = { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", stop_reason: "stop_sequence" };

it("counts only this query's API messages once on resume, including concurrent subagents", async () => {
  const modelUsage = { "claude-test": { inputTokens: 56672862, outputTokens: 1631220, costUSD: 50 },
    "old-model": { inputTokens: 842, outputTokens: 215 } };
  const assistant = (id: string, output: number, parent?: string) => ({
    type: "assistant", parent_tool_use_id: parent,
    message: { id, model: "claude-test", usage: { input_tokens: 120, output_tokens: output },
      content: [{ type: "text", text: parent ? "private child text" : "reply" }] },
  });
  const session = await sessionWith([
    { ...noop, modelUsage },
    assistant("main", 1), assistant("child", 859, "agent"), assistant("main", 3000),
    assistant("child", 859, "agent"),
    { type: "result", subtype: "success", num_turns: 2, modelUsage },
  ], "previous");
  const events = [];
  for await (const event of session.sendTurn("continue")) events.push(event);
  const final = events.filter(e => e.type === "usage" && !e.live);
  expect(final).toHaveLength(1);
  expect(final[0]).toMatchObject({ usage: { input: 240, output: 3859 }, requests: [{ id: "main" }, { id: "child" }] });
  expect(final[0].usage.costUsd).toBeUndefined();
  expect(events.at(-1)).toMatchObject({ finalText: "reply" });
});

it("skips the zero-turn result of a queued task notice and keeps the real reply", async () => {
  const session = await sessionWith([
    noop,
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "居中已修好" } } },
    { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "居中已修好", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("居中")) events.push(event);
  expect(events.filter((event) => event.type === "turn_complete")).toEqual([
    expect.objectContaining({ stopReason: "end_turn", finalText: "居中已修好", nativeTurns: 2 }),
  ]);
  expect(events.some((event) => event.type === "error")).toBe(false);
});

it("keeps completed requests but not partial blocks on a missing result", async () => {
  const session = await sessionWith([
    { type: "assistant", message: { id: "completed", model: "m", stop_reason: "tool_use",
      usage: { input_tokens: 50, output_tokens: 10 } } },
    { type: "assistant", message: { id: "pending", model: "m", stop_reason: null,
      usage: { input_tokens: 80, output_tokens: 1 } } },
  ], "resumed");
  const events = [];
  for await (const event of session.sendTurn("continue")) events.push(event);
  expect(events.filter(e => e.type === "usage")).toMatchObject([{ usage: { input: 50, output: 10 } }]);
  expect(events.at(-1)).toMatchObject({ stopReason: "error" });
});

it("reports one clean empty turn when only queued notices were answered", async () => {
  const session = await sessionWith([noop]);
  const events = [];
  for await (const event of session.sendTurn("你好")) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn", nativeTurns: 0, finalText: "" });
  expect(events.some((event) => event.type === "error")).toBe(false);
});

it("never surfaces the no-response placeholder as the turn text", async () => {
  const session = await sessionWith([
    { type: "assistant", message: { content: [{ type: "text", text: "No response requested." }] } },
    { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "No response requested.", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("你好")) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", finalText: "" });
});
