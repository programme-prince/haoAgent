import type { DatabaseSync } from "node:sqlite";
import {
  isAntigravityOrchestrator,
  isTurnAggregatedUsageRuntime,
  type ChannelSessionStats,
  type CostSource,
  type ModelCostBreakdown,
} from "@haoagent/shared";
import { isRoutingGroupModel, type ModelPricingService } from "./model-pricing.js";
import type { MagpieUsageResolver } from "./magpie-usage.js";
import type { AntigravityTranscriptUsageResolver } from "./antigravity-usage.js";
import { historicalGeneration } from "./generation-history.js";

export interface ActiveTurnLiveMetrics {
  ttftSumMs: number;
  ttftCount: number;
  genMs: number;
  genOutputTokens: number;
}

export interface ActiveTurnTimerState {
  startedAtMs: number;
  pausedAtMs: number | null;
  pausedTotalMs: number;
  getLiveMetrics?: () => ActiveTurnLiveMetrics;
}

interface TokenUsageDbRow {
  bot_id: string;
  runtime: string;
  model: string;
  input: number;
  output: number;
  cached: number | null;
  cache_write: number | null;
  reported_cost_usd: number | null;
  aggregated: number | null;
  event_key: string;
  at: string;
}

interface TurnMetricsAggRow {
  legacyCount: number;
  totalDurationMs: number;
  approvalWaitMs: number;
  ttftSumMs: number;
  ttftCount: number;
  genMs: number;
  genOutputTokens: number;
}

const SOURCE_PRIORITY: Record<CostSource, number> = {
  reported: 3,
  catalog: 2,
  builtin: 1,
  unknown: 0,
};

export function mergeCostSource(a: CostSource, b: CostSource): CostSource {
  return SOURCE_PRIORITY[b] > SOURCE_PRIORITY[a] ? b : a;
}

export function isUsageRecordAggregated(
  runtime: string,
  aggregated: number | null,
  eventKey?: string
): boolean {
  if (eventKey?.startsWith("magpie:") || eventKey?.startsWith("agy:")) return false;
  return aggregated === null ? isTurnAggregatedUsageRuntime(runtime) : Boolean(aggregated);
}

export function computeChannelSessionStats(
  db: DatabaseSync,
  pricing: ModelPricingService,
  channelId: string,
  activeTurn?: ActiveTurnTimerState | ActiveTurnTimerState[] | null,
  magpieUsage?: MagpieUsageResolver | null,
  antigravityUsage?: AntigravityTranscriptUsageResolver | null
): ChannelSessionStats {
  const usageRows = db
    .prepare(
      `SELECT bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, event_key, at
       FROM token_usage
       WHERE channel_id = ?`
    )
    .all(channelId) as unknown as TokenUsageDbRow[];

  // Load linked external session IDs for this channel only if any row uses a virtual routing model
  // (`group/*` via Magpie or `gemini-pro-orchestrator-*` via Antigravity CLI).
  let channelSessionIdsByBot: Map<string, string[]> | null = null;
  let allChannelSessionIds: string[] = [];
  const needsMagpieSessions = Boolean(magpieUsage && usageRows.some((r) => isRoutingGroupModel(r.model)));
  const needsAntigravitySessions = Boolean(
    antigravityUsage &&
      usageRows.some((r) => r.runtime === "antigravity" && isAntigravityOrchestrator(r.model))
  );
  if (needsMagpieSessions || needsAntigravitySessions) {
    channelSessionIdsByBot = new Map();
    const sessRows = db
      .prepare(
        `SELECT bot_id, external_session_id FROM runtime_sessions WHERE channel_id = ?`
      )
      .all(channelId) as Array<{ bot_id: string; external_session_id: string }>;
    for (const s of sessRows) {
      if (!s.external_session_id) continue;
      allChannelSessionIds.push(s.external_session_id);
      const list = channelSessionIdsByBot.get(s.bot_id) ?? [];
      list.push(s.external_session_id);
      channelSessionIdsByBot.set(s.bot_id, list);
    }
  }

  const metricsRow = db
    .prepare(
      `SELECT COALESCE(SUM(duration_ms), 0) AS totalDurationMs,
              COALESCE(SUM(approval_wait_ms), 0) AS approvalWaitMs,
              COALESCE(SUM(ttft_sum_ms), 0) AS ttftSumMs,
              COALESCE(SUM(ttft_count), 0) AS ttftCount,
              count(*) FILTER (WHERE request_timed=0) AS legacyCount,
              COALESCE(SUM(gen_ms) FILTER (WHERE request_timed=1), 0) AS genMs,
              COALESCE(SUM(gen_output_tokens) FILTER (WHERE request_timed=1), 0) AS genOutputTokens
       FROM turn_metrics
       WHERE channel_id = ?`
    )
    .get(channelId) as unknown as TurnMetricsAggRow | undefined;

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let cacheKnownInput = 0;
  let hasAnyCache = false;

  let totalCostUsd = 0;
  let hasAnyPriced = false;
  const unpricedSet = new Set<string>();

  const modelMap = new Map<
    string,
    {
      model: string;
      runtime: string;
      input: number;
      output: number;
      cached: number | null;
      cacheWrite: number | null;
      costUsd: number;
      hasPriced: boolean;
      costSource: CostSource;
    }
  >();

  for (const row of usageRows) {
    const rawInput = Number(row.input) || 0;
    const rawOutput = Number(row.output) || 0;
    const rawCached = row.cached === null || row.cached === undefined ? null : Number(row.cached);
    const rawCacheWrite =
      row.cache_write === null || row.cache_write === undefined ? null : Number(row.cache_write);
    const rawReported =
      row.reported_cost_usd === null || row.reported_cost_usd === undefined
        ? null
        : Number(row.reported_cost_usd);

    // Expand virtual routing models (`group/*` via Magpie or Antigravity Orchestrator via local transcript)
    const sessionIds = channelSessionIdsByBot?.get(row.bot_id) ?? allChannelSessionIds;
    const expandedSegments =
      magpieUsage && !/^(live:)?remote:/.test(row.event_key ?? "") && isRoutingGroupModel(row.model)
        ? magpieUsage.resolveGroupUsage({
            sessionIds,
            reqModel: row.model,
            atMs: Date.parse(row.at),
            input: rawInput,
            output: rawOutput,
            cached: rawCached,
            cacheWrite: rawCacheWrite,
          })
        : antigravityUsage && row.runtime === "antigravity" && isAntigravityOrchestrator(row.model)
          ? antigravityUsage.resolveOrchestratorUsage({
              sessionIds,
              reqModel: row.model,
              eventKey: row.event_key,
              atMs: Date.parse(row.at),
              input: rawInput,
              output: rawOutput,
              cached: rawCached,
              cacheWrite: rawCacheWrite,
            })
          : null;

    const segments = expandedSegments
      ? expandedSegments.map((seg) => ({
          model: seg.actualModel,
          input: seg.input,
          output: seg.output,
          cached: seg.cached,
          cacheWrite: seg.cacheWrite,
          reported: null as number | null,
        }))
      : [
          {
            model: row.model,
            input: rawInput,
            output: rawOutput,
            cached: rawCached,
            cacheWrite: rawCacheWrite,
            reported: rawReported,
          },
        ];

    const aggregated =
      !expandedSegments && isUsageRecordAggregated(row.runtime, row.aggregated, row.event_key);
    for (const seg of segments) {
      const { model, input, output, cached, cacheWrite, reported } = seg;

      totalInputTokens += input;
      totalOutputTokens += output;
      if (cached !== null && Number.isFinite(cached)) {
        hasAnyCache = true;
        totalCachedTokens += cached;
        cacheKnownInput += input;
      }

      const resolved = pricing.resolveUsageCost({
        model,
        runtime: row.runtime,
        input,
        output,
        cached,
        cacheWrite,
        reportedCostUsd: reported,
        aggregated,
      });

      if (resolved.costUsd !== null) {
        totalCostUsd += resolved.costUsd;
        hasAnyPriced = true;
      } else if (model && model !== "未上报模型") {
        unpricedSet.add(model);
      }

      const bucketKey = `${row.runtime}\0${model}`;
      let bucket = modelMap.get(bucketKey);
      if (!bucket) {
        bucket = {
          model,
          runtime: row.runtime,
          input: 0,
          output: 0,
          cached: null,
          cacheWrite: null,
          costUsd: 0,
          hasPriced: false,
          costSource: "unknown",
        };
        modelMap.set(bucketKey, bucket);
      }
      bucket.input += input;
      bucket.output += output;
      if (cached !== null && Number.isFinite(cached)) {
        bucket.cached = (bucket.cached ?? 0) + cached;
      }
      if (cacheWrite !== null && Number.isFinite(cacheWrite)) {
        bucket.cacheWrite = (bucket.cacheWrite ?? 0) + cacheWrite;
      }
      if (resolved.costUsd !== null) {
        bucket.costUsd += resolved.costUsd;
        bucket.hasPriced = true;
        bucket.costSource = mergeCostSource(bucket.costSource, resolved.source);
      }
    }
  }

  let totalDurationMs = Math.max(0, Number(metricsRow?.totalDurationMs) || 0);
  let activeTurnStartedAtMs: number | null = null;
  let activeTurnPaused = false;

  let liveTtftSumMs = 0;
  let liveTtftCount = 0;
  let liveGenMs = 0;
  let liveGenOutputTokens = 0;
  let liveApprovalWaitMs = 0;

  const activeTimers = activeTurn
    ? Array.isArray(activeTurn)
      ? activeTurn
      : [activeTurn]
    : [];
  if (activeTimers.length > 0) {
    const now = Date.now();
    let tickingElapsedMs = 0;
    let hasTicking = false;
    let hasPaused = false;
    for (const timer of activeTimers) {
      const live = timer.getLiveMetrics?.();
      if (live) {
        liveTtftSumMs += Math.max(0, live.ttftSumMs || 0);
        liveTtftCount += Math.max(0, live.ttftCount || 0);
        liveGenMs += Math.max(0, live.genMs || 0);
        liveGenOutputTokens += Math.max(0, live.genOutputTokens || 0);
      }
      liveApprovalWaitMs +=
        Math.max(0, timer.pausedTotalMs || 0) +
        (timer.pausedAtMs !== null ? Math.max(0, now - timer.pausedAtMs) : 0);
      if (timer.pausedAtMs !== null) {
        const elapsedBeforePause = Math.max(
          0,
          timer.pausedAtMs - timer.startedAtMs - timer.pausedTotalMs
        );
        totalDurationMs += elapsedBeforePause;
        hasPaused = true;
      } else {
        tickingElapsedMs += Math.max(0, now - timer.startedAtMs - timer.pausedTotalMs);
        hasTicking = true;
      }
    }
    if (hasTicking) {
      activeTurnStartedAtMs = now - tickingElapsedMs;
      activeTurnPaused = false;
    } else if (hasPaused) {
      activeTurnPaused = true;
    }
  }

  const ttftSumMs = Math.max(0, Number(metricsRow?.ttftSumMs) || 0) + liveTtftSumMs;
  const ttftCount = Math.max(0, Number(metricsRow?.ttftCount) || 0) + liveTtftCount;
  const avgTtftMs = ttftCount > 0 ? Math.round(ttftSumMs / ttftCount) : null;

  const history = metricsRow?.legacyCount && magpieUsage
    ? historicalGeneration(db, channelId, magpieUsage) : null;
  const genMs = Math.max(0, Number(metricsRow?.genMs) || 0) + (history?.genMs ?? 0) + liveGenMs;
  const genOutputTokens =
    Math.max(0, Number(metricsRow?.genOutputTokens) || 0) +
    (history?.genOutputTokens ?? 0) +
    liveGenOutputTokens;
  const outputTps =
    genMs >= 100 && genOutputTokens > 0
      ? Math.round((genOutputTokens / (genMs / 1000)) * 10) / 10
      : null;

  const approvalWaitMs =
    Math.max(0, Number(metricsRow?.approvalWaitMs) || 0) + liveApprovalWaitMs;
  const cacheHitRate =
    hasAnyCache && cacheKnownInput > 0
      ? Math.max(0, Math.min(1, totalCachedTokens / cacheKnownInput))
      : null;

  const byModel: ModelCostBreakdown[] = [...modelMap.values()]
    .map((b) => ({
      model: b.model,
      runtime: b.runtime,
      input: b.input,
      output: b.output,
      cached: b.cached,
      cacheWrite: b.cacheWrite,
      costUsd: b.hasPriced ? b.costUsd : null,
      costSource: b.hasPriced ? b.costSource : ("unknown" as CostSource),
    }))
    .sort(
      (a, b) =>
        (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.input + b.output - (a.input + a.output)
    );

  return {
    channelId,
    totalDurationMs,
    activeTurnStartedAtMs,
    activeTurnPaused,
    avgTtftMs,
    outputTps,
    genMs,
    toolMs: Math.max(0, totalDurationMs - genMs),
    approvalWaitMs,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens: hasAnyCache ? totalCachedTokens : null,
    cacheHitRate,
    totalCostUsd: hasAnyPriced ? totalCostUsd : null,
    hasUnpricedModels: unpricedSet.size > 0,
    unpricedModels: [...unpricedSet],
    usdToCnyRate: pricing.getUsdToCnyRate(),
    byModel,
    usageRecords: usageRows.length,
  };
}
