import { expect, it } from "vitest";
import { claudeUsage, tokenUsage } from "./usage.js";

it("does not double count cached input, reasoning or Claude's roll-up", () => {
  expect(tokenUsage("codex", { inputTokens: 90, cachedInputTokens: 50, outputTokens: 10, reasoningOutputTokens: 7 }))
    .toMatchObject({ input: 90, cached: 50, output: 10 });
  expect(claudeUsage({ modelUsage: { "claude-sonnet-4-6": { inputTokens: 30, cacheReadInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 10, costUSD: 0.012 } },
    usage: { input_tokens: 90, output_tokens: 10 } })).toEqual([{ type: "usage", key: "claude-sonnet-4-6", usage: { model: "claude-sonnet-4-6", input: 90, cached: 50, cacheWrite: 10, costUsd: 0.012, output: 10 } }]);
  expect(claudeUsage({ modelUsage: { "deepseek/deepseek-flash[1m]": { inputTokens: 30, cacheReadInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 10, costUSD: 0.112 } } }))
    .toEqual([{ type: "usage", key: "deepseek/deepseek-flash[1m]", usage: { model: "deepseek/deepseek-flash[1m]", input: 90, cached: 50, cacheWrite: 10, output: 10 } }]);
  expect(claudeUsage({ usage: { input_tokens: 100, output_tokens: 20 }, model: "claude-sonnet-4-6", total_cost_usd: 0.005 }))
    .toEqual([{ type: "usage", usage: { model: "claude-sonnet-4-6", input: 100, cached: null, costUsd: 0.005, output: 20 } }]);
  expect(tokenUsage("opencode", { input: 30, cache: { read: 50, write: 10 }, output: 10 }, "deepseek/deepseek-chat", 0.001))
    .toMatchObject({ input: 90, cached: 50, cacheWrite: 10, costUsd: 0.001 });
  expect(tokenUsage("pi", { input: 10, cacheRead: 30, output: 10 })).toMatchObject({ input: 40, cached: 30 });
  expect(tokenUsage("generic", { inputTokens: -1, outputTokens: 4 })).toBeUndefined();
  expect(tokenUsage("generic", {})).toBeUndefined();
});

it("counts OpenCode reasoning and ACP cache tokens", () => {
  expect(tokenUsage("opencode", { input: 7942, output: 3, reasoning: 9, total: 7954 }))
    .toMatchObject({ input: 7942, output: 12 });
  expect(tokenUsage("acp", { inputTokens: 2, outputTokens: 4, cachedReadTokens: 15320, cachedWriteTokens: 17081 }))
    .toMatchObject({ input: 32403, cached: 15320, cacheWrite: 17081, output: 4 });
});
