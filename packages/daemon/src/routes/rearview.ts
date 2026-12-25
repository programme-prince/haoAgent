import type { RearviewOutcome } from "@haoagent/shared";
import type { AlmaRouteHandler } from "./types.js";

export const handleRearviewRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (!pathname.startsWith("/api/v1/rearview")) return false;
  if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
    ctx.sendJson(res, 403, { error: "Forbidden" });
    return true;
  }

  if (pathname === "/api/v1/rearview/recent" && req.method === "GET") {
    const rawLimit = Number(url.searchParams.get("limit") || 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 20;
    const month = url.searchParams.get("month")?.trim() || undefined;
    const outcomeParam = url.searchParams.get("outcome")?.trim();
    const outcome: RearviewOutcome | undefined =
      outcomeParam === "?" || outcomeParam === "✓" || outcomeParam === "!"
        ? outcomeParam
        : undefined;
    const waypoint = url.searchParams.get("waypoint")?.trim() || undefined;
    try {
      if (month || outcome || waypoint) {
        const entries = ctx.rearviewLedger.exportRecentEntries({ limit, month, outcome, waypoint });
        const lines = entries.map((e) => {
          const chain = e.waypoints.map((w) => (w.failed ? `${w.name}!` : w.name)).join(">");
          return `${e.atMinute}  ${e.runId}  ${chain || "turn"} ${e.outcome}`;
        });
        ctx.sendJson(res, 200, { lines });
      } else {
        ctx.sendJson(res, 200, { lines: ctx.rearviewLedger.exportRecentPublicLines(limit) });
      }
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid query" });
    }
    return true;
  }

  if (pathname === "/api/v1/rearview/months" && req.method === "GET") {
    ctx.sendJson(res, 200, { months: ctx.rearviewLedger.listAvailableMonths() });
    return true;
  }

  if (pathname === "/api/v1/rearview/entries" && req.method === "GET") {
    const rawLimit = Number(url.searchParams.get("limit") || 50);
    const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 50;
    const month = url.searchParams.get("month")?.trim() || undefined;
    const outcomeParam = url.searchParams.get("outcome")?.trim();
    const outcome: RearviewOutcome | undefined =
      outcomeParam === "?" || outcomeParam === "✓" || outcomeParam === "!"
        ? outcomeParam
        : undefined;
    const waypoint = url.searchParams.get("waypoint")?.trim() || undefined;
    try {
      const entries = ctx.rearviewLedger.exportRecentEntries({ limit, month, outcome, waypoint });
      ctx.sendJson(res, 200, { entries });
    } catch (err) {
      ctx.sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid query" });
    }
    return true;
  }

  return false;
};
