import { describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { ModelPricingService } from "./model-pricing.js";
import { computeChannelSessionStats } from "./session-stats.js";

describe("session-stats", () => {
  it("aggregates duration, TTFT, TPS, cache hit rate, and multi-model official cost", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch1', 'dm', 'Test', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('m1', 'ch1', 'tr1', 'bot', 'ok', 'done', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('m2', 'ch1', 'tr2', 'bot', 'ok', 'done', ?, ?)`
      ).run(now, now);

      // Turn 1: Claude Sonnet 4.6 with reported cost
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
         VALUES ('m1', 'id:a', 'ch1', 'bot1', 'claude-sdk', 'claude-sonnet-4-6', 100000, 1000, 90000, 5000, 0.08, ?)`
      ).run(now);
      // Turn 2: GPT-5.3-codex without reported cost (resolved from builtin official pricing)
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
         VALUES ('m2', 'id:b', 'ch1', 'bot1', 'codex-app', 'gpt-5.3-codex', 100000, 2000, 95000, NULL, NULL, ?)`
      ).run(now);

      db.prepare(
        `INSERT INTO turn_metrics (message_id, channel_id, bot_id, runtime, duration_ms, approval_wait_ms, ttft_sum_ms, ttft_count, gen_ms, gen_output_tokens, created_at, request_timed)
         VALUES ('m1', 'ch1', 'bot1', 'claude-sdk', 12000, 5000, 3000, 1, 5000, 1000, ?, 1)`
      ).run(now);
      db.prepare(
        `INSERT INTO turn_metrics (message_id, channel_id, bot_id, runtime, duration_ms, approval_wait_ms, ttft_sum_ms, ttft_count, gen_ms, gen_output_tokens, created_at, request_timed)
         VALUES ('m2', 'ch1', 'bot1', 'codex-app', 28000, 0, 9000, 2, 10000, 2000, ?, 1)`
      ).run(now);

      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "", fallbackUsdToCny: 7.2 });
      const stats = computeChannelSessionStats(db, pricing, "ch1");

      expect(stats.totalDurationMs).toBe(40_000);
      expect(stats.avgTtftMs).toBe(4_000); // (3000 + 9000) / (1 + 2)
      expect(stats.outputTps).toBe(200); // (1000 + 2000) / (15s)
      expect(stats.totalInputTokens).toBe(200_000);
      expect(stats.totalOutputTokens).toBe(3_000);
      expect(stats.totalCachedTokens).toBe(185_000);
      expect(stats.cacheHitRate).toBeCloseTo(0.925, 5);
      // Turn 2 builtin cost: (5000*1.75 + 95000*0.175 + 2000*14) / 1e6 = (8750 + 16625 + 28000)/1e6 = 0.053375
      expect(stats.totalCostUsd).toBeCloseTo(0.08 + 0.053375, 6);
      expect(stats.hasUnpricedModels).toBe(false);
      expect(stats.usdToCnyRate).toBe(7.2);
      expect(stats.byModel).toHaveLength(2);
      // Legacy whole-turn ratios must never dilute paired samples. Keep cost and wall time.
      db.exec("UPDATE turn_metrics SET request_timed=0,gen_ms=100 WHERE message_id='m2'");
      expect(computeChannelSessionStats(db, pricing, "ch1")).toMatchObject({
        totalDurationMs: 40000, totalOutputTokens: 3000, outputTps: 200,
      });
      db.exec("UPDATE turn_metrics SET request_timed=0");
      expect(computeChannelSessionStats(db, pricing, "ch1").outputTps).toBeNull();
    } finally {
      db.close();
    }
  });

  it("handles paused active turn timers without counting approval wait time", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const stats = computeChannelSessionStats(db, pricing, "ch_empty", {
        startedAtMs: 1_000,
        pausedAtMs: 6_000,
        pausedTotalMs: 1_000,
      });
      expect(stats.totalDurationMs).toBe(4_000);
      expect(stats.activeTurnStartedAtMs).toBeNull();
      expect(stats.activeTurnPaused).toBe(true);
    } finally {
      db.close();
    }
  });
});
