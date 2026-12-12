import { expect, it } from "vitest";
import { claudeUsage, tokenUsage } from "./usage.js";

it("does not double count cached input, reasoning or Claude's roll-up", () => {
  expect(tokenUsage("codex", { inputTokens: 90, cachedInputTokens: 50, outputTokens: 10, reasoningOutputTokens: 7 }))
    .toMatchObject({ input: 90, cached: 50, output: 10 });
  expect(claudeUsage({ modelUsage: { test: { inputTokens: 30, cacheReadInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 10 } },
    usage: { input_tokens: 90, output_tokens: 10 } })).toEqual([{ type: "usage", key: "test", usage: { model: "test", input: 90, cached: 50, output: 10 } }]);
  expect(tokenUsage("opencode", { input: 30, cache: { read: 50, write: 10 }, output: 10 })).toMatchObject({ input: 90, cached: 50 });
  expect(tokenUsage("pi", { input: 10, cacheRead: 30, output: 10 })).toMatchObject({ input: 40, cached: 30 });
  expect(tokenUsage("generic", { inputTokens: -1, outputTokens: 4 })).toBeUndefined();
  expect(tokenUsage("generic", {})).toBeUndefined();
});

it("counts OpenCode reasoning and ACP cache tokens", () => {
  expect(tokenUsage("opencode", { input: 7942, output: 3, reasoning: 9, total: 7954 }))
    .toMatchObject({ input: 7942, output: 12 });
  expect(tokenUsage("acp", { inputTokens: 2, outputTokens: 4, cachedReadTokens: 15320, cachedWriteTokens: 17081 }))
    .toMatchObject({ input: 32403, cached: 15320, output: 4 });
});
