import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { AntigravityTranscriptUsageResolver } from "./antigravity-usage.js";
import { MagpieUsageResolver } from "./magpie-usage.js";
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
      expect(stats.genMs).toBe(15_000);
      expect(stats.toolMs).toBe(25_000);
      expect(stats.approvalWaitMs).toBe(5_000);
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

  it("includes in-progress active approval wait in approvalWaitMs without inflating total duration", () => {
    const db = openDaemonDatabase(":memory:");
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    try {
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const stats = computeChannelSessionStats(db, pricing, "ch_empty", {
        startedAtMs: 90_000,
        pausedAtMs: 97_000,
        pausedTotalMs: 1_500,
      });
      expect(stats.approvalWaitMs).toBe(4_500);
      expect(stats.totalDurationMs).toBe(5_500);
      expect(stats.activeTurnPaused).toBe(true);
    } finally {
      vi.useRealTimers();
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

  it("keeps remote-prefixed group rows unresolved by the local Magpie log", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      const sid = "11111111-2222-4333-8444-555555555555";
      db.prepare(
        `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
         VALUES ('bot1', 'bot', 'coder', '/p', '/m', 'claude-sdk', ?, ?)`
      ).run(now, now);
      db.prepare(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_remote', 'dm', 'remote', ?, ?)`).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('m_remote', 'ch_remote', 'tr_remote', 'bot', 'ok', 'done', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, created_at, last_active_at)
         VALUES ('rs_remote', 'bot1', 'ch_remote', 'claude-sdk', ?, '/srv/app', 'active', ?, ?)`
      ).run(sid, now, now);
      const insert = (key: string) => db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
         VALUES ('m_remote', ?, 'ch_remote', 'bot1', 'claude-sdk', 'group/native', 100, 10, 0, 0, NULL, ?)`
      ).run(key, now);
      insert("live:remote:seq:0");
      insert("remote:seq:1");
      const magpie = MagpieUsageResolver.fromSnapshot(JSON.stringify({
        native_session: sid, t: now, status: 200, req: "group/native", served: "actual-model",
        in: 100, out: 10, cache_read: 0, response_id: "r1", ms: 600, ttft_ms: 100,
      }) + "\n");
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const stats = computeChannelSessionStats(db, pricing, "ch_remote", null, magpie);
      expect(stats.byModel.map(m => m.model)).toEqual(["group/native"]);
      expect(stats.totalInputTokens).toBe(200);
    } finally {
      db.close();
    }
  });

  // DSH never reports billing usage over ACP (session/prompt returns only stopReason, verified
  // live 2026-12-25 against DeepSeek Harness 0.3.0-rc.5), so no token_usage row can exist yet.
  // The persistence contract this test locks in: when a future DSH runtime does surface usage,
  // the collab engine writes the tokenUsage("dsh", …) output — cache-inclusive input with the
  // cache read split into `cached` — and session-stats keeps reporting cache hit rate from it.
  it("aggregates a persisted DSH usage row with cache-inclusive input and split cache reads", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const now = new Date().toISOString();
      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      db.prepare(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_dsh', 'dm', 'dsh', ?, ?)`).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('m_dsh', 'ch_dsh', 'tr_dsh', 'bot', 'ok', 'done', ?, ?)`
      ).run(now, now);
      // Shape produced by tokenUsage("dsh", { inputTokens: 3238, outputTokens: 140,
      // totalTokens: 34482, cacheReadTokens: 31104 }) — the format captured from a live
      // DSH durable transcript. DeepSeek official pricing: 49970 uncached-inclusive input
      // (34342 input + 31104 cache read), 140 output.
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
         VALUES ('m_dsh', 'id:prompt', 'ch_dsh', 'bot1', 'dsh', 'deepseek-v4.1-flash', 34342, 140, 31104, NULL, NULL, 1, ?)`
      ).run(now);
      const stats = computeChannelSessionStats(db, pricing, "ch_dsh");
      expect(stats.totalInputTokens).toBe(34_342);
      expect(stats.totalOutputTokens).toBe(140);
      expect(stats.totalCachedTokens).toBe(31_104);
      // (31104 / 34342) cached share of the reported input.
      expect(stats.cacheHitRate).toBeCloseTo(31104 / 34342, 5);
      expect(stats.byModel[0]?.model).toBe("deepseek-v4.1-flash");
      expect(stats.byModel[0]?.runtime).toBe("dsh");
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

  it("resolves Antigravity Orchestrator rows to concrete planner/executor models for pricing", () => {
    const db = openDaemonDatabase(":memory:");
    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-stats-agy-"));
    try {
      const now = new Date().toISOString();
      const sid = "b8948d6c-0149-4402-9e02-daffe2fe785d";
      const logsDir = path.join(brainDir, sid, ".system_generated", "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 85,
            created_at: now,
            model: "gemini-4-neon-high",
            input_tokens: 2134,
            cache_read_tokens: 130238,
            output_tokens: 2842,
          }),
          JSON.stringify({
            step_index: 88,
            created_at: now,
            model: "gemini-helium-high",
            input_tokens: 114139,
            cache_read_tokens: 0,
            output_tokens: 265,
          }),
        ].join("\n") + "\n",
        "utf8"
      );

      db.prepare(
        `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
         VALUES ('haohao', 'haohao', 'coder', '/p', '/m', 'antigravity', ?, ?)`
      ).run(now, now);
      db.prepare(`INSERT INTO channels (id, type, name, created_at, updated_at) VALUES ('ch_orch', 'dm', 'Orch', ?, ?)`).run(now, now);
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('m_orch', 'ch_orch', 'tr_orch', 'bot', 'done', 'done', ?, ?)`
      ).run(now, now);
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, created_at, last_active_at)
         VALUES ('rs1', 'haohao', 'ch_orch', 'antigravity', ?, '/repo', 'active', ?, ?)`
      ).run(sid, now, now);
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
         VALUES ('m_orch', 'id:step:85', 'ch_orch', 'haohao', 'antigravity', 'gemini-pro-orchestrator-neon', 132372, 2842, 130238, NULL, NULL, 0, ?)`
      ).run(now);
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
         VALUES ('m_orch', 'id:step:88', 'ch_orch', 'haohao', 'antigravity', 'gemini-pro-orchestrator-neon', 114139, 265, 0, NULL, NULL, 0, ?)`
      ).run(now);

      const pricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
      const agyUsage = new AntigravityTranscriptUsageResolver(brainDir);
      const stats = computeChannelSessionStats(db, pricing, "ch_orch", null, null, agyUsage);

      // Step 85 (Neon): (2134*3 + 130238*0.15 + 2842*15) / 1e6 = 0.0685677
      // Step 88 (Helium): (114139*1.5 + 265*7.5) / 1e6 = 0.173196
      expect(stats.hasUnpricedModels).toBe(false);
      expect(stats.totalCostUsd).toBeCloseTo(0.0685677 + 0.173196, 6);
      expect(stats.byModel).toHaveLength(2);
      expect(stats.byModel.map((m) => m.model).sort()).toEqual([
        "gemini-4-neon-high",
        "gemini-helium-high",
      ]);
    } finally {
      db.close();
      fs.rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
