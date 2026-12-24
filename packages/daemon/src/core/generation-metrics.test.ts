import { expect, it } from "vitest";
import {
  RuntimeTypeSchema,
  supportsRuntimePerRequestTps,
  type RuntimeEvent,
  type RuntimeType,
} from "@haoagent/shared";
import { RuntimeManager } from "@haoagent/runtime";
import { TurnGenerationMetrics } from "./generation-metrics.js";

const usage = (output: number) => ({ input: 40, cached: 10, output });
const sample = (id: string, output: number, genMs?: number) => ({ id, usage: usage(output), genMs });
type Bill = Extract<RuntimeEvent, { type: "usage" }>;

// Keep coverage exhaustive even for disabled or unavailable adapters. These
// fixtures exercise the normalized contract, not external CLI availability.
const fixtures = {
  "claude-sdk": [{ type: "usage", usage: usage(1100), requests: [sample("child", 200, 1000), sample("main", 400, 2000), sample("aux", 500)] }],
  "codex-app": [{ type: "usage", usage: usage(200), requests: [sample("101", 200, 1000)] },
    { type: "usage", usage: usage(9900), requests: [sample("202", 9900)] }],
  opencode: [{ type: "usage", usage: usage(500), requests: [sample("msg_1", 500, 2500)] },
    { type: "usage", key: "compaction:1", usage: usage(800) }],
  pi: [{ type: "usage", usage: usage(100), requests: [sample("message:1", 100, 500)] }],
  acp: [{ type: "usage", key: "prompt", usage: usage(900) }],
  dsh: [{ type: "usage", key: "prompt", usage: usage(400) }],
  antigravity: [{ type: "usage", key: "step:2", usage: usage(400), requests: [sample("step:2", 400, 2000)] }],
  pty: [],
  mock: [],
} satisfies Record<RuntimeType, Bill[]>;

it.each(RuntimeTypeSchema.options)("uses only paired requests for %s", runtime => {
  expect(new RuntimeManager().getAdapter(runtime).type).toBe(runtime);
  const metrics = new TurnGenerationMetrics(runtime);
  const events: Bill[] = fixtures[runtime];
  events.forEach((e, i) => metrics.record(e.key ?? String(i), e));
  const totals = metrics.totals();
  if (supportsRuntimePerRequestTps(runtime)) {
    expect(totals.genOutputTokens / (totals.genMs / 1000)).toBe(200);
  } else {
    expect(totals).toEqual({ genMs: 0, genOutputTokens: 0 });
  }
});

it.each(RuntimeTypeSchema.options)("enforces supportsPerRequestTps contract in TurnGenerationMetrics for %s", runtime => {
  const metrics = new TurnGenerationMetrics(runtime);
  metrics.record(
    "synthetic",
    { type: "usage", usage: usage(200), requests: [sample("req-1", 200, 1000)] },
    [{ routeId: "r1", responseId: "req-1", req: "group/test", actualModel: "m", tMs: 1000, genMs: 500, inputFull: 40, output: 200, cached: 10, cacheWrite: null }]
  );
  if (supportsRuntimePerRequestTps(runtime)) {
    expect(metrics.totals()).toEqual({ genMs: 500, genOutputTokens: 200 });
  } else {
    expect(metrics.totals()).toEqual({ genMs: 0, genOutputTokens: 0 });
  }
});

it("replaces updated bills, deduplicates requests and ignores provisional or invalid samples", () => {
  const metrics = new TurnGenerationMetrics();
  const record = (key: string, id: string, ms: number, live = false) => metrics.record(key, {
    type: "usage", live, usage: usage(100), requests: [sample(id, 100, ms)],
  });
  record("model", "discarded", 400);
  record("model", "a", 1000);
  record("model", "a", NaN);
  expect(metrics.totals()).toEqual({ genMs: 1000, genOutputTokens: 100 });
  record("model", "a", 3000, true);
  record("alias", "a", 1000);
  record("invalid", "b", -1);
  record("missing", "c", NaN);
  expect(metrics.totals()).toEqual({ genMs: 1000, genOutputTokens: 100 });
  expect(new TurnGenerationMetrics().totals()).toEqual({ genMs: 0, genOutputTokens: 0 });
});
