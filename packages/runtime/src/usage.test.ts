import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeTurnUsage, readClaudeBaseline } from "./claude-turn-usage.js";
import { claudeStreamUsage, claudeUsage, tokenUsage, type ClaudeLiveUsageState } from "./usage.js";

it("pairs tool JSON and reasoning with their own stream and keeps untimed output out of TPS", () => {
  const turn = new ClaudeTurnUsage();
  const frame = (event: object, now: number, parent?: string) =>
    turn.observe({ type: "stream_event", parent_tool_use_id: parent, event }, now);
  const start = (id: string) => ({ type: "message_start", message: { id, model: "m", usage: {
    input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 1,
  } } });
  const delta = (type: string) => ({ type: "content_block_delta", delta: { type } });
  const end = (n: number) => ({ type: "message_delta", usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: n } });
  frame(start("a"), 0);
  frame(delta("thinking_delta"), 100);
  frame(start("b"), 200, "tool");
  frame(delta("text_delta"), 300, "tool");
  frame(delta("input_json_delta"), 900);
  expect(frame(end(200), 1100)).toMatchObject({ key: "a", usage: { input: 60, output: 200 } });
  frame(end(20), 1200, "tool");
  const [result] = turn.finish({}, true);
  expect(result.usage).toMatchObject({ input: 120, output: 220, cached: 100 });
  expect(result.requests?.map(r => r.genMs)).toEqual([1000, undefined]);
});

it("does not import old models or charges from a resume without request counters", () => {
  const turn = new ClaudeTurnUsage();
  const modelUsage = { old: { inputTokens: 100, outputTokens: 100 } };
  expect(turn.finish({ modelUsage }, true)).toEqual([]);
  expect(turn.finish({ modelUsage, usage: { input_tokens: 30, output_tokens: 5 } }, true))
    .toMatchObject([{ usage: { input: 30, output: 5 } }]);
});

it("keeps a stream that never reported a message id, without merging two of them", () => {
  const turn = new ClaudeTurnUsage();
  const stream = (output: number, at: number, id?: string) => {
    turn.observe({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start",
      message: { ...(id ? { id } : {}), model: "m", usage: { input_tokens: 10, output_tokens: 1 } } } }, at);
    turn.observe({ type: "stream_event", parent_tool_use_id: null,
      event: { type: "content_block_delta", delta: { type: "text_delta" } } }, at + 50);
    return turn.observe({ type: "stream_event", parent_tool_use_id: null,
      event: { type: "message_delta", usage: { output_tokens: output } } }, at + 500);
  };
  turn.observe({ type: "assistant", message: { id: "A", model: "m", stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 20 } } });
  stream(180, 0);
  // A second id-less stream must not overwrite the first under the same seq key.
  stream(7, 600);
  // An id-less stream cannot be checked against the roll-up, so the unverified
  // session total stays out and the request counters carry the bill.
  const [bill] = turn.finish({ usage: { input_tokens: 40, output_tokens: 207 }, model: "m" }, true);
  expect(bill.usage).toMatchObject({ input: 30, output: 207 });
  expect(bill.requests?.map(r => [r.id, r.usage.output, r.genMs])).toEqual([
    ["A", 20, undefined], ["seq:0", 180, undefined], ["seq:1", 7, undefined],
  ]);
});

it("refuses to subtract a cost state whose model counters are incomplete", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-usage-partial-"));
  const sid = "00000000-1234-5678-90ab-000000000001";
  try {
    fs.mkdirSync(path.join(dir, "projects", "cwd"), { recursive: true });
    // Model B lost its output counter: differencing would bill its whole history.
    fs.writeFileSync(path.join(dir, "projects", "cwd", sid + ".jsonl"),
      JSON.stringify({ type: "cost-state", sessionId: sid, modelUsage: {
        A: { inputTokens: 100, outputTokens: 100, costUSD: 1 },
        B: { inputTokens: 50, costUSD: 3 },
      } }) + "\n");
    expect(await readClaudeBaseline(sid, "cwd", dir)).toBeUndefined();
    const turn = new ClaudeTurnUsage();
    turn.observe({ type: "assistant", message: { id: "A", model: "A", stop_reason: "tool_use",
      usage: { input_tokens: 100, output_tokens: 5 } } });
    expect(turn.finish({ modelUsage: {
      A: { inputTokens: 100, outputTokens: 105, costUSD: 1.1 },
      B: { inputTokens: 50, outputTokens: 300, costUSD: 3.5 },
    } }, true)).toMatchObject([{ key: "A", usage: { output: 5 } }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
it("subtracts the pre-query cost state including cache and fees, without billing old models", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-usage-"));
  const sid = "00000000-1234-5678-90ab-000000000000";
  const model = "claude-test";
  const old = { inputTokens: 1600420, cacheReadInputTokens: 53641773, cacheCreationInputTokens: 10,
    outputTokens: 1627361, costUSD: 40 };
  const modelUsage = { [model]: old, other: { inputTokens: 842, outputTokens: 215 } };
  try {
    fs.mkdirSync(path.join(dir, "projects", "cwd"), { recursive: true });
    fs.writeFileSync(path.join(dir, "projects", "cwd", sid + ".jsonl"),
      JSON.stringify({ type: "cost-state", sessionId: sid, modelUsage }) + "\n");
    const baseline = await readClaudeBaseline(sid, "cwd", dir);
    const turn = new ClaudeTurnUsage();
    turn.observe({ type: "assistant", message: { id: "partial", model, stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 1 } } });
    const current = { ...old, inputTokens: 1989937, cacheReadInputTokens: 54682925,
      cacheCreationInputTokens: 20, outputTokens: 1631220, costUSD: 41.5 };
    expect(turn.finish({ modelUsage: { ...modelUsage, [model]: current } }, true, baseline)).toEqual([
      { type: "usage", key: model, aggregated: true, requests: [], usage: { model, input: 1430679, output: 3859,
        cached: 1041152, cacheWrite: 10, costUsd: 1.5 } },
    ]);
    expect(turn.finish({ modelUsage }, true, baseline)).toEqual([]);
    expect(turn.finish({ modelUsage: { ...modelUsage, [model]: { ...old, outputTokens: 5 } },
      usage: { input_tokens: 18, output_tokens: 5 } }, true, baseline)).toMatchObject([{ usage: { output: 5 } }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("does not double count cached input, reasoning or Claude's roll-up", () => {
  expect(tokenUsage("codex", { inputTokens: 90, cachedInputTokens: 50, outputTokens: 10, reasoningOutputTokens: 7 }))
    .toMatchObject({ input: 90, cached: 50, output: 10 });
  expect(claudeUsage({ modelUsage: { "claude-sonnet-4-6": { inputTokens: 30, cacheReadInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 10, costUSD: 0.012 } },
    usage: { input_tokens: 90, output_tokens: 10 } })).toEqual([{ type: "usage", key: "claude-sonnet-4-6", aggregated: true, usage: { model: "claude-sonnet-4-6", input: 90, cached: 50, cacheWrite: 10, costUsd: 0.012, output: 10 } }]);
  expect(claudeUsage({ modelUsage: { "deepseek/deepseek-flash[1m]": { inputTokens: 30, cacheReadInputTokens: 50, cacheCreationInputTokens: 10, outputTokens: 10, costUSD: 0.112 } } }))
    .toEqual([{ type: "usage", key: "deepseek/deepseek-flash[1m]", aggregated: true, usage: { model: "deepseek/deepseek-flash[1m]", input: 90, cached: 50, cacheWrite: 10, output: 10 } }]);
  expect(claudeUsage({ usage: { input_tokens: 100, output_tokens: 20 }, model: "claude-sonnet-4-6", total_cost_usd: 0.005 }))
    .toEqual([{ type: "usage", aggregated: true, usage: { model: "claude-sonnet-4-6", input: 100, cached: null, costUsd: 0.005, output: 20 } }]);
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

it("normalizes DeepSeek usage without double-counting cache hits", () => {
  expect(tokenUsage("dsh", {
    prompt_tokens: 100,
    prompt_cache_hit_tokens: 70,
    prompt_cache_miss_tokens: 30,
    completion_tokens: 12,
  })).toEqual({ input: 100, output: 12, cached: 70, model: undefined });
  expect(tokenUsage("dsh", {
    prompt_cache_hit_tokens: 70,
    prompt_cache_miss_tokens: 30,
    completion_tokens: 12,
  })).toEqual({ input: 100, output: 12, cached: 70, model: undefined });
  expect(tokenUsage("dsh", { inputTokens: 30, cachedReadTokens: 0, outputTokens: 12 }))
    .toEqual({ input: 30, output: 12, cached: 0, model: undefined });
  expect(tokenUsage("dsh", { inputTokens: 30, cachedReadTokens: 70, cachedWriteTokens: 5, outputTokens: 12 }))
    .toEqual({ input: 105, output: 12, cached: 70, cacheWrite: 5, model: undefined });
  expect(tokenUsage("dsh", { prompt_cache_miss_tokens: 30, completion_tokens: 12 })).toBeUndefined();
});

// Real DSH durable-transcript usage shape, captured from a live session
// (`~/.dsh/sessions/**/session.v4.jsonl.zstd`, `assistant/message.data.usage`):
// `{ inputTokens, outputTokens, totalTokens, cacheReadTokens }` with
// `totalTokens === inputTokens + outputTokens + cacheReadTokens`, i.e.
// `inputTokens` counts only uncached input and cache reads are reported separately.
it("normalizes the real DSH transcript usage shape (cache-exclusive input + cacheReadTokens)", () => {
  expect(tokenUsage("dsh", {
    inputTokens: 3238, outputTokens: 140, totalTokens: 34482, cacheReadTokens: 31104,
  })).toEqual({ input: 34342, output: 140, cached: 31104, model: undefined });
  expect(tokenUsage("dsh", {
    inputTokens: 15666, outputTokens: 363, totalTokens: 50333, cacheReadTokens: 34304,
  }, "deepseek-v4.1-flash")).toEqual({
    input: 49970, output: 363, cached: 34304, model: "deepseek-v4.1-flash",
  });
  // First request before any assistant message reports all-zero usage; haoAgent
  // keeps the empty state instead of persisting a zero row.
  expect(tokenUsage("dsh", { inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeUndefined();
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
