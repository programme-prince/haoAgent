import type { AlmaRouteHandler } from "./types.js";

export const handleReferencesRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (pathname === "/api/v1/references/resolve" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const uri = url.searchParams.get("uri") || "";
    const full = url.searchParams.get("full") === "1";
    ctx.sendJson(res, 200, { card: ctx.referenceService.resolveReference(uri, full) });
    return true;
  }

  if (pathname === "/api/v1/references/resolve-batch" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { uris?: string[]; full?: boolean } | null;
    if (!Array.isArray(body?.uris)) {
      ctx.sendJson(res, 400, { error: "uris array is required" });
      return true;
    }
    const full = Boolean(body.full);
    const cards = body.uris
      .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
      .slice(0, 50)
      .map((uri) => ctx.referenceService.resolveReference(uri, full));
    ctx.sendJson(res, 200, { cards });
    return true;
  }

  if (pathname === "/api/v1/references/backlinks" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const uri = url.searchParams.get("uri") || "";
    ctx.sendJson(res, 200, { backlinks: ctx.referenceService.listBacklinks(uri) });
    return true;
  }

  if (pathname === "/api/v1/references/outlinks" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const uri = url.searchParams.get("uri") || "";
    ctx.sendJson(res, 200, { outlinks: ctx.referenceService.listOutlinks(uri) });
    return true;
  }

  const pinnedRefsMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/pinned-refs$/);
  if (pinnedRefsMatch) {
    const projectId = decodeURIComponent(pinnedRefsMatch[1]);
    if (req.method === "GET") {
      if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
        ctx.sendJson(res, 403, { error: "Forbidden" });
        return true;
      }
      ctx.sendJson(res, 200, { refs: ctx.referenceService.listPinnedReferences(projectId) });
      return true;
    }
    if (req.method === "POST") {
      if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
        ctx.sendJson(res, 403, { error: "Forbidden" });
        return true;
      }
      const body = (await ctx.readJsonBody(req)) as { uri?: string; label?: string; sortOrder?: number } | null;
      if (!body?.uri || !body.uri.startsWith("hao://")) {
        ctx.sendJson(res, 400, { error: "Valid hao:// uri is required" });
        return true;
      }
      const ref = ctx.referenceService.pinReference(projectId, body.uri, body.label, body.sortOrder);
      ctx.sendJson(res, 200, { ref });
      return true;
    }
    if (req.method === "DELETE") {
      if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
        ctx.sendJson(res, 403, { error: "Forbidden" });
        return true;
      }
      const uri = url.searchParams.get("uri") || "";
      ctx.sendJson(res, 200, { ok: ctx.referenceService.unpinReference(projectId, uri) });
      return true;
    }
  }

  return false;
};
