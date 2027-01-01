import { computeTodaySpendUsd, evaluateBudgetBreaker, FORMATION_TEMPLATES } from "../core/swarm-guard.js";
import { ModelPricingService } from "../core/model-pricing.js";
import { isUsageRecordAggregated } from "../core/session-stats.js";
import { FormationStore } from "../core/formation-store.js";
import type { AlmaRouteContext, AlmaRouteHandler } from "./types.js";

export { computeTodaySpendUsd } from "../core/swarm-guard.js";

interface TokenUsageAggRow {
  channel_id: string;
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

interface UsageBucket {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  unpricedCount: number;
}

function emptyBucket(): UsageBucket {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, costUsd: 0, unpricedCount: 0 };
}

function roundUsd(n: number): number {
  return Math.round(n * 10000) / 10000;
}

const fallbackPricingCache = new Map<string, ModelPricingService>();

function pricingFor(ctx: AlmaRouteContext): ModelPricingService {
  if (ctx.pricingService) return ctx.pricingService;
  const key = ctx.dataDir || "";
  let p = fallbackPricingCache.get(key);
  if (!p) {
    p = new ModelPricingService({ dataDir: key, disableNetworkSync: true });
    fallbackPricingCache.set(key, p);
  }
  return p;
}

/**
 * Aggregates token usage across a formation's member target_channel_id values.
 * Cost per row uses ModelPricingService.resolveUsageCost (same source as session-stats).
 */
function aggregateFormationUsage(ctx: AlmaRouteContext, channelIds: string[]): {
  totals: UsageBucket;
  today: UsageBucket;
  byChannel: Map<string, UsageBucket>;
  unpricedModels: Set<string>;
} {
  const totals = emptyBucket();
  const today = emptyBucket();
  const byChannel = new Map<string, UsageBucket>();
  const unpricedModels = new Set<string>();
  if (channelIds.length === 0) return { totals, today, byChannel, unpricedModels };

  const pricing = pricingFor(ctx);
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const todayIso = dayStart.toISOString();

  const placeholders = channelIds.map(() => "?").join(", ");
  const rows = ctx.db
    .prepare(
      `SELECT channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, event_key, at
       FROM token_usage WHERE channel_id IN (${placeholders})`
    )
    .all(...channelIds) as unknown as TokenUsageAggRow[];

  for (const row of rows) {
    const ch = row.channel_id;
    let cb = byChannel.get(ch);
    if (!cb) {
      cb = emptyBucket();
      byChannel.set(ch, cb);
    }
    const input = Number(row.input) || 0;
    const output = Number(row.output) || 0;
    const cached = row.cached === null || row.cached === undefined ? null : Number(row.cached);
    const cacheWrite = row.cache_write === null || row.cache_write === undefined ? null : Number(row.cache_write);
    const reported = row.reported_cost_usd === null || row.reported_cost_usd === undefined ? null : Number(row.reported_cost_usd);
    const resolved = pricing.resolveUsageCost({
      model: row.model || "",
      runtime: row.runtime || "",
      input,
      output,
      cached,
      cacheWrite,
      reportedCostUsd: reported,
      aggregated: isUsageRecordAggregated(row.runtime || "", row.aggregated, row.event_key),
    });
    const cost = resolved.costUsd ?? 0;
    const isToday = row.at >= todayIso;

    for (const b of [totals, cb, ...(isToday ? [today] : [])]) {
      b.inputTokens += input;
      b.outputTokens += output;
      b.cachedTokens += cached ?? 0;
      b.cacheWriteTokens += cacheWrite ?? 0;
      b.costUsd += cost;
      if (resolved.costUsd === null) b.unpricedCount += 1;
    }
    if (resolved.costUsd === null && row.model) unpricedModels.add(row.model);
  }

  for (const b of [totals, today, ...byChannel.values()]) b.costUsd = roundUsd(b.costUsd);
  return { totals, today, byChannel, unpricedModels };
}

export const handleSwarmRoute: AlmaRouteHandler = async (ctx, req, res, _url, pathname) => {
  if (!pathname.startsWith("/api/v1/swarm")) return false;
  if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
    ctx.sendJson(res, 403, { error: "Forbidden" });
    return true;
  }

  if (pathname === "/api/v1/swarm/formations" && req.method === "GET") {
    ctx.sendJson(res, 200, { formations: Object.values(FORMATION_TEMPLATES) });
    return true;
  }

  if (pathname === "/api/v1/swarm/usage-summary" && req.method === "GET") {
    const swarm = ctx.settingsStore.getSettings().swarm;
    const spentUsd = computeTodaySpendUsd(ctx.db);
    const limitUsd = swarm?.budgetEnabled ? swarm.budgetLimitUsd : undefined;
    const breaker = evaluateBudgetBreaker(spentUsd, limitUsd);
    ctx.sendJson(res, 200, {
      period: "today",
      spentUsd,
      limitUsd: limitUsd ?? null,
      tripped: breaker.tripped,
      ratio: breaker.ratio,
    });
    return true;
  }

  const usageMatch = /^\/api\/v1\/swarm\/formations\/([^/]+)\/usage$/.exec(pathname);
  if (usageMatch) {
    if (req.method !== "GET") {
      ctx.sendJson(res, 405, { error: "Method Not Allowed" });
      return true;
    }
    let formationId = "";
    try {
      formationId = decodeURIComponent(usageMatch[1]!);
    } catch {
      ctx.sendJson(res, 400, { error: "Invalid formation id encoding" });
      return true;
    }
    const store = new FormationStore(ctx.db);
    const formation = store.getFormation(formationId);
    if (!formation) {
      ctx.sendJson(res, 404, { error: "Formation not found", code: "collab.formationNotFound" });
      return true;
    }

    const members = store.listMembers(formation.id);
    const channelIds = [...new Set(members.map((m) => m.targetChannelId).filter((v): v is string => Boolean(v)))];
    const { totals, today, byChannel, unpricedModels } = aggregateFormationUsage(ctx, channelIds);

    // Budget section uses the exact same source functions & inputs as /api/v1/swarm/usage-summary.
    const swarm = ctx.settingsStore.getSettings().swarm;
    const spentUsd = computeTodaySpendUsd(ctx.db);
    const limitUsd = swarm?.budgetEnabled ? swarm.budgetLimitUsd : undefined;
    const breaker = evaluateBudgetBreaker(spentUsd, limitUsd);

    ctx.sendJson(res, 200, {
      formation_id: formation.id,
      channel_id: formation.channelId,
      template: formation.template,
      status: formation.status,
      period: "all",
      totals,
      today: { ...today, period: "today" },
      budget: {
        period: "today",
        spentUsd,
        limitUsd: limitUsd ?? null,
        tripped: breaker.tripped,
        ratio: breaker.ratio,
      },
      member_count: members.length,
      attributed_channel_count: channelIds.length,
      unpriced_models: [...unpricedModels].sort(),
      by_member: members.map((m) => ({
        member_id: m.id,
        bot_id: m.botId,
        role: m.role,
        step: m.step,
        status: m.status,
        round: m.round,
        target_channel_id: m.targetChannelId || null,
        worktree_branch: m.worktreeBranch || null,
        usage: m.targetChannelId
          ? byChannel.get(m.targetChannelId) ?? emptyBucket()
          : emptyBucket(),
      })),
    });
    return true;
  }

  return false;
};
