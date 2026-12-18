import { expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

function sessionWith(messages: unknown[]) {
  vi.mocked(query).mockReturnValue({
    async *[Symbol.asyncIterator]() { for (const message of messages) yield message; },
    close() {},
  } as unknown as Query);
  return new ClaudeSdkAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
    mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all",
  });
}

const noop = { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", stop_reason: "stop_sequence" };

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
