import { expect, it } from "vitest";
import { claudeStreamUsage, claudeUsage, tokenUsage, type ClaudeLiveUsageState } from "./usage.js";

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

it("keys streamed usage by message id so each request upserts its own provisional row", () => {
  const state: ClaudeLiveUsageState = { seq: 0 };
  const start = claudeStreamUsage({
    type: "message_start",
    message: { id: "msg_a", model: "group/wb-deepseek-v4.1-flash",
      usage: { input_tokens: 19309, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  }, state);
  expect(start).toEqual({
    type: "usage", key: "msg_a", live: true,
    usage: { model: "group/wb-deepseek-v4.1-flash", input: 19309, output: 0, cached: 0, cacheWrite: 0 },
  });

  // message_delta repeats the request's cumulative counters and carries no model of its own.
  const delta = claudeStreamUsage({
    type: "message_delta",
    usage: { input_tokens: 18526, output_tokens: 18, cache_read_input_tokens: 512, cache_creation_input_tokens: 0 },
  }, state);
  expect(delta).toEqual({
    type: "usage", key: "msg_a", live: true,
    usage: { model: "group/wb-deepseek-v4.1-flash", input: 19038, output: 18, cached: 512, cacheWrite: 0 },
  });

  // The next request in the same turn must not overwrite the previous request's row.
  claudeStreamUsage({ type: "message_start", message: { id: "msg_b", model: "m", usage: { input_tokens: 5, output_tokens: 0 } } }, state);
  expect(claudeStreamUsage({ type: "message_delta", usage: { input_tokens: 5, output_tokens: 2 } }, state))
    .toMatchObject({ key: "msg_b", usage: { input: 5, output: 2 } });
});

it("ignores frames without a usable request id or usage", () => {
  const state: ClaudeLiveUsageState = { seq: 0 };
  expect(claudeStreamUsage({ type: "message_delta", usage: { input_tokens: 5, output_tokens: 2 } }, state)).toBeUndefined();
  expect(claudeStreamUsage({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } }, state)).toBeUndefined();
  expect(claudeStreamUsage(undefined, state)).toBeUndefined();
  // A start frame without an id still gets a unique key instead of colliding on an empty one.
  expect(claudeStreamUsage({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 0 } } }, state))
    .toMatchObject({ key: "seq:0", live: true });
});
