import { CodedError, HOOK_EVENTS, HookScopeSchema, UserHookRuleSchema } from "@haoagent/shared";
import path from "node:path";
import { isRegisteredHookWorkspace, listRegisteredHookWorkspaces, normalizeWorkspaceKey } from "../core/user-hooks.js";
import type { AlmaRouteContext, AlmaRouteHandler } from "./types.js";

function registeredWorkspace(ctx: AlmaRouteContext, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !isRegisteredHookWorkspace(ctx.db, value.trim())) {
    throw new CodedError("hooks.workspaceNotRegistered", undefined, 400);
  }
  return path.resolve(value.trim());
}

function revisionFrom(header: string | undefined, body: unknown): number | undefined {
  const match = header === undefined ? undefined : /^(?:"(\d+)"|(\d+))$/.exec(header.trim());
  const revision = match ? Number(match[1] ?? match[2]) : body;
  if ((header !== undefined && !match) ||
      (revision !== undefined && (!Number.isSafeInteger(revision) || Number(revision) < 1)) ||
      (match && body !== undefined && body !== revision)) {
    throw new CodedError("hooks.invalidRule", undefined, 400);
  }
  return revision as number | undefined;
}

export const handleHooksRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (!/^\/api\/v1\/hooks(?:\/|$)/.test(pathname)) return false;
  const validateOnly = pathname === "/api/v1/hooks/validate" && req.method === "POST";
  if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || (!validateOnly && !ctx.isSshAuthorized(req))) {
    throw new CodedError("hooks.desktopOnly", undefined, 403);
  }
  const { userHooksRunner: runner } = ctx;
  const actor = "user:rest";
  const send = (status: number, body: unknown) => ctx.sendJson(res, status, body);
  const read = async () => {
    const body = await ctx.readJsonBody(req);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new CodedError("hooks.invalidRule", undefined, 400);
    return body as Record<string, unknown>;
  };

  if (pathname === "/api/v1/hooks" && req.method === "GET") {
    const roots = listRegisteredHookWorkspaces(ctx.db);
    const requested = url.searchParams.get("workspaceRoot")?.trim();
    const workspaceRoot = requested && path.isAbsolute(requested) &&
      roots.some((root) => normalizeWorkspaceKey(root) === normalizeWorkspaceKey(requested))
      ? path.resolve(requested)
      : undefined;
    send(200, {
      events: HOOK_EVENTS,
      rules: runner.listRulesWithSource(workspaceRoot),
      hooks: runner.listStoredHooks(workspaceRoot),
      trustedWorkspaces: runner.listTrustedWorkspaces(),
      workspaces: roots.map((root) => ({ root, trusted: runner.isWorkspaceTrusted(root) })),
      workspaceTrusted: workspaceRoot ? runner.isWorkspaceTrusted(workspaceRoot) : false,
    });
    return true;
  }
  if (pathname === "/api/v1/hooks/validate" && req.method === "POST") {
    const result = runner.validateHook((await read()).rule);
    if (!result.ok) throw new CodedError("hooks.invalidRule", undefined, 400);
    send(200, result);
    return true;
  }
  if (pathname === "/api/v1/hooks" && req.method === "POST") {
    const body = await read();
    const scope = HookScopeSchema.safeParse(body.scope);
    if (!scope.success) throw new CodedError("hooks.invalidRule", undefined, 400);
    const workspaceRoot = registeredWorkspace(ctx, body.workspaceRoot);
    if ((scope.data === "workspace") !== Boolean(workspaceRoot)) throw new CodedError("hooks.workspaceNotRegistered", undefined, 400);
    send(201, { created: true, hook: runner.createHook({ scope: scope.data, workspaceRoot, rule: body.rule, actor }) });
    return true;
  }
  if (pathname === "/api/v1/hooks/global" && req.method === "PUT") {
    send(200, { rules: runner.saveGlobalRules((await read()).hooks) });
    return true;
  }
  if (pathname === "/api/v1/hooks/reload" && req.method === "POST") {
    send(200, { count: runner.reload() });
    return true;
  }
  if (pathname === "/api/v1/hooks/trust-workspace" && req.method === "POST") {
    const body = await read();
    const workspaceRoot = typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
    if (!path.isAbsolute(workspaceRoot) || workspaceRoot.includes("\0")) {
      throw new CodedError("hooks.workspaceNotRegistered", undefined, 400);
    }
    if (body.trusted !== undefined && typeof body.trusted !== "boolean") throw new CodedError("hooks.invalidRule", undefined, 400);
    const trusted = body.trusted !== false;
    const persist = (trustedWorkspaces: string[]) => {
      ctx.settingsStore.updateSettings({ hooks: { trustedWorkspaces } });
    };
    if (trusted) {
      if (!isRegisteredHookWorkspace(ctx.db, workspaceRoot)) {
        throw new CodedError("hooks.workspaceNotRegistered", undefined, 400);
      }
      runner.trustWorkspace(workspaceRoot, persist);
    } else if (!runner.untrustWorkspace(workspaceRoot, persist) && !isRegisteredHookWorkspace(ctx.db, workspaceRoot)) {
      throw new CodedError("hooks.workspaceNotInTrustList", undefined, 400);
    }
    send(200, { ok: true, trusted });
    return true;
  }
  if (pathname === "/api/v1/hooks/log" && req.method === "GET") {
    send(200, { entries: runner.getLog(50) });
    return true;
  }
  if (pathname === "/api/v1/hooks/audit" && req.method === "GET") {
    send(200, { entries: runner.getAudit(Number(url.searchParams.get("limit") ?? 100)) });
    return true;
  }
  const restore = /^\/api\/v1\/hooks\/audit\/([^/]+)\/restore$/.exec(pathname);
  if (restore && req.method === "POST") {
    const entry = runner.getAudit(500).find((row) => row.id === decodeURIComponent(restore[1]));
    if (!entry) throw new CodedError("hooks.notFound", undefined, 404);
    registeredWorkspace(ctx, entry.workspaceRoot);
    send(200, { hook: runner.restoreHook(entry, actor) });
    return true;
  }
  const match = /^\/api\/v1\/hooks\/([^/]+)(?:\/(enable|disable))?$/.exec(pathname);
  if (!match || (match[2] ? req.method !== "POST" : req.method !== "PATCH" && req.method !== "DELETE")) return false;
  const body = await read();
  const workspaceRoot = registeredWorkspace(ctx, body.workspaceRoot ?? url.searchParams.get("workspaceRoot") ?? undefined);
  const revision = revisionFrom(req.headers["if-match"], body.expectedRevision);
  const id = decodeURIComponent(match[1]);
  if (req.method === "DELETE") {
    runner.deleteHook(id, revision, actor, workspaceRoot);
    send(200, { deleted: true, id });
  } else {
    let hook;
    if (match[2]) {
      hook = runner.setHookEnabled(id, match[2] === "enable", revision, actor, workspaceRoot);
    } else {
      const patch = UserHookRuleSchema.partial().strict().safeParse(body.patch);
      if (!patch.success || Object.keys(patch.data).length === 0) throw new CodedError("hooks.invalidRule", undefined, 400);
      hook = runner.updateHook(id, patch.data, revision, actor, workspaceRoot);
    }
    send(200, { updated: true, hook });
  }
  return true;
};
