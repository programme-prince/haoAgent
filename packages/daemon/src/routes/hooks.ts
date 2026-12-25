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
      trustedWorkspaces: ctx.userHooksRunner.listTrustedWorkspaces(),
      workspaceTrusted,
    });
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
