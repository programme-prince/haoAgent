import { HOOK_EVENTS } from "@haoagent/shared";
import { validateHookRules } from "../core/user-hooks.js";
import { isKnownWorkspace, type AlmaRouteHandler } from "./types.js";

export const handleHooksRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (pathname === "/api/v1/hooks" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const workspaceRoot = url.searchParams.get("workspaceRoot")?.trim() || undefined;
    const workspaceTrusted = workspaceRoot ? ctx.userHooksRunner.isWorkspaceTrusted(workspaceRoot) : false;
    ctx.sendJson(res, 200, {
      events: HOOK_EVENTS,
      rules: ctx.userHooksRunner.listRulesWithSource(workspaceRoot),
      hooks: ctx.userHooksRunner.listStoredHooks(workspaceRoot),
      trustedWorkspaces: ctx.userHooksRunner.listTrustedWorkspaces(),
      workspaceTrusted,
    });
    return true;
  }

  if (pathname === "/api/v1/hooks/validate" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { rule?: unknown } | null;
    const result = ctx.userHooksRunner.validateHook(body?.rule);
    if (!result.ok) {
      ctx.sendJson(res, 400, { error: "invalid_rule", detail: result.error });
      return true;
    }
    ctx.sendJson(res, 200, result);
    return true;
  }

  if (pathname === "/api/v1/hooks" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { scope?: unknown; workspaceRoot?: unknown; rule?: unknown } | null;
    const scope = body?.scope === "workspace" ? "workspace" : body?.scope === "global" ? "global" : "";
    const workspaceRoot = typeof body?.workspaceRoot === "string" ? body.workspaceRoot.trim() : undefined;
    if (!scope || (scope === "workspace" && (!workspaceRoot || !isKnownWorkspace(ctx, workspaceRoot)))) {
      ctx.sendJson(res, 400, { error: scope === "workspace" ? "workspace_not_registered" : "invalid_rule" });
      return true;
    }
    try {
      const hook = ctx.userHooksRunner.createHook({ scope, workspaceRoot, rule: body?.rule, actor: "user:rest" });
      ctx.sendJson(res, 201, { created: true, hook });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.sendJson(res, message === "workspace_not_trusted" ? 403 : 400, { error: message });
    }
    return true;
  }

  const match = pathname.match(/^\/api\/v1\/hooks\/([^/]+)$/);
  if (match && req.method === "PATCH") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { patch?: unknown; expectedRevision?: unknown; workspaceRoot?: unknown } | null;
    try {
      const hook = ctx.userHooksRunner.updateHook(match[1], body?.patch && typeof body.patch === "object" ? body.patch as Record<string, unknown> : {}, typeof body?.expectedRevision === "number" ? body.expectedRevision : undefined, "user:rest", typeof body?.workspaceRoot === "string" ? body.workspaceRoot : undefined);
      ctx.sendJson(res, 200, { updated: true, hook });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.sendJson(res, message === "conflict" ? 409 : message === "not_found" ? 404 : 400, { error: message });
    }
    return true;
  }

  if (match && req.method === "DELETE") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { expectedRevision?: unknown; workspaceRoot?: unknown } | null;
    try {
      ctx.userHooksRunner.deleteHook(match[1], typeof body?.expectedRevision === "number" ? body.expectedRevision : undefined, "user:rest", typeof body?.workspaceRoot === "string" ? body.workspaceRoot : undefined);
      ctx.sendJson(res, 200, { deleted: true, id: match[1] });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.sendJson(res, message === "conflict" ? 409 : message === "not_found" ? 404 : 400, { error: message });
    }
    return true;
  }

  const enabledMatch = pathname.match(/^\/api\/v1\/hooks\/([^/]+)\/(enable|disable)$/);
  if (enabledMatch && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { expectedRevision?: unknown; workspaceRoot?: unknown } | null;
    try {
      const hook = ctx.userHooksRunner.setHookEnabled(enabledMatch[1], enabledMatch[2] === "enable", typeof body?.expectedRevision === "number" ? body.expectedRevision : undefined, "user:rest", typeof body?.workspaceRoot === "string" ? body.workspaceRoot : undefined);
      ctx.sendJson(res, 200, { updated: true, hook });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.sendJson(res, message === "conflict" ? 409 : message === "not_found" ? 404 : 400, { error: message });
    }
    return true;
  }

  if (pathname === "/api/v1/hooks/audit" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "permission_denied" });
      return true;
    }
    const limit = Number(url.searchParams.get("limit") || 100);
    ctx.sendJson(res, 200, { entries: ctx.userHooksRunner.getAudit(limit) });
    return true;
  }

  if (pathname === "/api/v1/hooks/global" && req.method === "PUT") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { hooks?: unknown } | null;
    const validation = validateHookRules(body?.hooks);
    if (!validation.ok) {
      ctx.sendJson(res, 400, { error: validation.error });
      return true;
    }
    const rules = ctx.userHooksRunner.saveGlobalRules(validation.rules);
    ctx.sendJson(res, 200, { rules });
    return true;
  }

  if (pathname === "/api/v1/hooks/reload" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    ctx.sendJson(res, 200, { count: ctx.userHooksRunner.reload() });
    return true;
  }

  if (pathname === "/api/v1/hooks/trust-workspace" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { workspaceRoot?: string; trusted?: boolean } | null;
    const ws = body?.workspaceRoot?.trim();
    if (!ws) {
      ctx.sendJson(res, 400, { error: "workspaceRoot is required" });
      return true;
    }
    if (!isKnownWorkspace(ctx, ws)) {
      ctx.sendJson(res, 403, { error: "Workspace not registered" });
      return true;
    }
    const trusted = body?.trusted !== false;
    if (trusted) {
      ctx.userHooksRunner.trustWorkspace(ws);
    } else {
      ctx.userHooksRunner.untrustWorkspace(ws);
    }
    ctx.settingsStore.updateSettings({
      hooks: { trustedWorkspaces: ctx.userHooksRunner.listTrustedWorkspaces() },
    });
    ctx.sendJson(res, 200, { ok: true, trusted });
    return true;
  }

  if (pathname === "/api/v1/hooks/log" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    ctx.sendJson(res, 200, { entries: ctx.userHooksRunner.getLog(50) });
    return true;
  }

  return false;
};
