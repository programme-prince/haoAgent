import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter, readClaudeReviewSettings } from "./claude-sdk.js";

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

it("injects Claude settings env and default model into isolated review sessions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-review-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    const settingsPath = path.join(dir, "settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({
      model: "group/test-model",
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", ANTHROPIC_AUTH_TOKEN: "test-token" },
    }));
    expect(readClaudeReviewSettings(settingsPath)).toEqual({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999", ANTHROPIC_AUTH_TOKEN: "test-token" },
      model: "group/test-model",
    });

    process.env.CLAUDE_CONFIG_DIR = dir;
    vi.mocked(query).mockClear();
    vi.mocked(query).mockReturnValue({
      async *[Symbol.asyncIterator]() { yield { type: "result", is_error: false, result: "ok" }; },
      close() {},
    } as unknown as Query);
    const session = await new ClaudeSdkAdapter().createSession({
      botId: "review", botName: "review", channelId: "ch", cwd: process.cwd(), systemPrompt: "review only",
      mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all", reviewOnly: true,
    });
    for await (const _event of session.sendTurn("selected")) { /* drain */ }
    expect(query).toHaveBeenCalledWith({ prompt: "selected", options: expect.objectContaining({
      model: "group/test-model",
      env: expect.objectContaining({
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9999",
        ANTHROPIC_AUTH_TOKEN: "test-token",
      }),
    }) });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
