import { evaluateBudgetBreaker, FORMATION_TEMPLATES } from "../core/swarm-guard.js";
import type { AlmaRouteHandler } from "./types.js";

export function computeTodaySpendUsd(db: import("node:sqlite").DatabaseSync): number {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const iso = dayStart.toISOString();
  try {
    const row = db
      .prepare("SELECT COALESCE(SUM(reported_cost_usd), 0) AS total FROM token_usage WHERE at >= ?")
      .get(iso) as { total?: number } | undefined;
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? Math.round(total * 10000) / 10000 : 0;
  } catch {
    return 0;
  }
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

  return false;
};
