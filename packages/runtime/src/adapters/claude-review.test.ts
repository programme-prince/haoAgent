import { expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

it("limits a review to one isolated tool-free SDK call", async () => {
  vi.mocked(query).mockReturnValue({
    async *[Symbol.asyncIterator]() { yield { type: "result", is_error: false, result: "[]" }; },
    close() {},
  } as unknown as Query);
  const session = await new ClaudeSdkAdapter().createSession({
    botId: "review", botName: "review", channelId: "ch", cwd: process.cwd(), systemPrompt: "review only",
    mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all", reviewOnly: true,
  });
  const events = [];
  for await (const event of session.sendTurn("selected")) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", finalText: "[]" });
  expect(query).toHaveBeenCalledWith({ prompt: "selected", options: expect.objectContaining({
    tools: [], strictMcpConfig: true, mcpServers: {}, systemPrompt: "review only", settingSources: [],
    maxTurns: 1, maxBudgetUsd: 0.25, persistSession: false, settings: { disableAllHooks: true },
  }) });
});
