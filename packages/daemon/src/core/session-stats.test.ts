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

  it("treats Antigravity and ACP turn-aggregated rows like Claude so >200K tiers are not misapplied", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const insertChannel = (id: string) => {
        db.prepare(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES (?, 'dm', ?, ?, ?)`).run(id, id, now, now);
        db.prepare(`INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
          VALUES (?, ?, 'tr', 'bot', 'ok', 'done', ?, ?)`).run(`m_${id}`, id, now, now);
      };
      insertChannel("ch_claude");
      insertChannel("ch_agy");
      insertChannel("ch_acp");
      insertChannel("ch_codex");
      // 300k input on claude-sonnet-4-6 would double if treated as a single >200K request,
      // but turn-aggregated engines must be priced at base tier.
      const insertUsage = (ch: string, runtime: string, aggregated: number | null, eventKey = "id:turn") => {
        db.prepare(
          `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
           VALUES (?, ?, ?, 'bot1', ?, 'claude-sonnet-4-6', 300000, 1000, 0, 0, NULL, ?, ?)`
        ).run(`m_${ch}`, eventKey, ch, runtime, aggregated, now);
      };
      insertUsage("ch_claude", "claude-sdk", 1);
      insertUsage("ch_agy", "antigravity", null);
      insertUsage("ch_acp", "acp", 1);
      insertUsage("ch_codex", "codex-app", 1);

      const claudeStats = computeChannelSessionStats(db, pricing, "ch_claude");
      const agyStats = computeChannelSessionStats(db, pricing, "ch_agy");
      const acpStats = computeChannelSessionStats(db, pricing, "ch_acp");

      expect(claudeStats.totalCostUsd).toBeCloseTo(0.915, 6);
      expect(agyStats.totalCostUsd).toBeCloseTo(0.915, 6);
      expect(acpStats.totalCostUsd).toBeCloseTo(0.915, 6);
      expect(computeChannelSessionStats(db, pricing, "ch_codex").totalCostUsd).toBeCloseTo(0.915, 6);

      insertUsage("ch_agy", "antigravity", null, "magpie:legacy-request");
      insertUsage("ch_acp", "acp", null, "magpie:legacy-request");
      insertUsage("ch_claude", "claude-sdk", 0, "id:request");
      for (const channel of ["ch_claude", "ch_agy", "ch_acp"]) {
        expect(computeChannelSessionStats(db, pricing, channel).totalCostUsd)
          .toBeCloseTo(0.915 + 1.8225, 6);
      }
    } finally {
      db.close();
    }
  });

  it("includes live in-progress TTFT and TPS from activeTurn.getLiveMetrics before turn_metrics is persisted", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      db.prepare(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_live', 'dm', 'live', ?, ?)`).run(now, now);
      const stats = computeChannelSessionStats(db, pricing, "ch_live", {
        startedAtMs: Date.now() - 5000,
        pausedAtMs: null,
        pausedTotalMs: 0,
        getLiveMetrics: () => ({
          ttftSumMs: 920,
          ttftCount: 1,
          genMs: 4000,
          genOutputTokens: 320,
        }),
      });
      expect(stats.avgTtftMs).toBe(920);
      expect(stats.outputTps).toBe(80);
    } finally {
      db.close();
    }
  });
});
