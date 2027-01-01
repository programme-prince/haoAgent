import { computeTodaySpendUsd, evaluateBudgetBreaker, FORMATION_TEMPLATES } from "../core/swarm-guard.js";
import type { AlmaRouteHandler } from "./types.js";

export { computeTodaySpendUsd } from "../core/swarm-guard.js";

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
