import { discoverOAuthMetadata, registerDynamicOAuthClient } from "../core/mcp-oauth-discovery.js";
import type { AlmaRouteHandler } from "./types.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderCallbackHtml(locale: "zh-CN" | "en-US", status: "success" | "error", message: string): string {
  const isZh = locale === "zh-CN";
  const heading =
    status === "success"
      ? isZh ? "授权成功" : "Connected"
      : isZh ? "OAuth 授权失败" : "OAuth Error";
  const hint =
    status === "success"
      ? isZh ? "您可以关闭此标签页并返回 haoAgent。" : "You may close this tab and return to haoAgent."
      : isZh ? "请返回 haoAgent 检查配置后重试。" : "Please return to haoAgent, check your configuration, and try again.";
  return `<!doctype html><html lang="${isZh ? "zh-CN" : "en"}"><head><meta charset="utf-8"/><title>${escapeHtml(heading)}</title></head><body style="font-family:system-ui,sans-serif;padding:40px;max-width:520px;margin:0 auto;color:#1f2937"><h2>${escapeHtml(heading)}</h2><p>${escapeHtml(message)}</p><p style="color:#6b7280;font-size:14px">${escapeHtml(hint)}</p></body></html>`;
}

export const handleMcpOAuthRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (pathname === "/api/v1/mcp/oauth/servers" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    ctx.sendJson(res, 200, { servers: ctx.mcpOAuthManager.listServers() });
    return true;
  }

  if (pathname === "/api/v1/mcp/oauth/status" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const mcpServers = ctx.settingsStore
      .listMcpServers()
      .filter((s) => s.transport === "http");
    const statuses = mcpServers.map((s) => {
      const st = ctx.mcpOAuthManager.getStatus(s.name);
      return {
        ...st,
        id: s.id,
        oauthEnabled: Boolean(s.oauth?.enabled),
      };
    });
    ctx.sendJson(res, 200, { statuses });
    return true;
  }

  if (pathname === "/api/v1/mcp/oauth/start" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      serverName?: string;
      mcpId?: string;
      clientId?: string;
    } | null;
    const key = body?.mcpId?.trim() || body?.serverName?.trim();
    if (!key) {
      ctx.sendJson(res, 400, { error: "serverName or mcpId is required" });
      return true;
    }
    const server = ctx.settingsStore.getMcpServerWithSecrets(key);
    if (!server || server.transport !== "http" || !server.url) {
      ctx.sendJson(res, 404, { error: "HTTP MCP server not found" });
      return true;
    }

    const oauth = server.rawOAuth ?? {};
    const redirectUri = oauth.redirectUri?.trim() || `${ctx.getDaemonBaseUrl()}/api/v1/mcp/oauth/callback`;
    let authorizationEndpoint = oauth.authorizationEndpoint?.trim() || "";
    let tokenEndpoint = oauth.tokenEndpoint?.trim() || "";
    let issuerUrl = oauth.issuerUrl?.trim() || "";
    let registrationEndpoint: string | undefined;

    if (!authorizationEndpoint || !tokenEndpoint) {
      try {
        const discovered = await discoverOAuthMetadata(server.url, { issuerUrl: issuerUrl || undefined });
        authorizationEndpoint = authorizationEndpoint || discovered.authorizationEndpoint;
        tokenEndpoint = tokenEndpoint || discovered.tokenEndpoint;
        issuerUrl = issuerUrl || discovered.issuer;
        registrationEndpoint = discovered.registrationEndpoint;
      } catch (err) {
        ctx.sendJson(res, 400, {
          error: err instanceof Error ? err.message : "OAuth metadata discovery failed",
        });
        return true;
      }
    }

    const requestedClientId = body?.clientId?.trim();
    let clientId = requestedClientId || oauth.clientId?.trim() || "";
    let clientSecret =
      !requestedClientId || requestedClientId === oauth.clientId?.trim()
        ? oauth.clientSecret?.trim() || undefined
        : undefined;
    if (!clientId) {
      if (registrationEndpoint) {
        try {
          const registered = await registerDynamicOAuthClient(registrationEndpoint, redirectUri);
          clientId = registered.clientId;
          clientSecret = registered.clientSecret ?? clientSecret;
        } catch (err) {
          ctx.sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Dynamic client registration failed",
          });
          return true;
        }
      } else {
        ctx.sendJson(res, 400, {
          error: "OAuth clientId is required because the server does not advertise dynamic registration",
        });
        return true;
      }
    }

    const pending = ctx.mcpOAuthManager.beginAuthorization({
      serverName: server.name,
      authorizationEndpoint,
      tokenEndpoint,
      issuerUrl: issuerUrl || undefined,
      clientId,
      clientSecret,
      redirectUri,
      scope: oauth.scopes?.length ? oauth.scopes.join(" ") : undefined,
      resource: server.url,
    });
    ctx.sendJson(res, 200, {
      authUrl: pending.authUrl,
      state: pending.state,
      expiresAt: pending.expiresAt,
      serverName: pending.serverName,
    });
    return true;
  }

  if (pathname === "/api/v1/mcp/oauth/callback" && req.method === "GET") {
    const locale = ctx.resolveLocale(req);
    const isZh = locale === "zh-CN";
    const state = url.searchParams.get("state") || "";
    const code = url.searchParams.get("code") || "";
    const oauthError = url.searchParams.get("error");

    const { pending, page } = ctx.mcpOAuthManager.consumeCallback(state, {
      status: oauthError || !code ? "error" : "success",
      message: oauthError
        ? isZh ? `授权被拒绝或失败：${oauthError}` : `Authorization failed: ${oauthError}`
        : !code
          ? isZh ? "回调缺少授权码（code）。" : "Callback is missing authorization code."
          : isZh ? "已收到授权信息。" : "Authorization received.",
    });

    let finalStatus = page.status;
    let finalMessage = page.message;
    if (pending && !oauthError && code) {
      const exchanged = await ctx.mcpOAuthManager.completeAuthorization(pending, code);
      if (!exchanged.ok) {
        finalStatus = "error";
        finalMessage = isZh ? `令牌换取失败：${exchanged.error}` : exchanged.error;
      } else {
        finalMessage = isZh
          ? `已连接 ${pending.serverName}。`
          : `Connected to ${pending.serverName}.`;
      }
      ctx.mcpOAuthManager.updateCompletedPage(state, { status: finalStatus, message: finalMessage });
    }

    res.writeHead(finalStatus === "success" ? 200 : 400, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    res.end(renderCallbackHtml(locale, finalStatus, finalMessage));
    return true;
  }

  if (pathname === "/api/v1/mcp/oauth/refresh" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { serverName?: string } | null;
    const serverName = body?.serverName?.trim();
    if (!serverName) {
      ctx.sendJson(res, 400, { error: "serverName is required" });
      return true;
    }
    const server = ctx.settingsStore.getMcpServerWithSecrets(serverName);
    let tokenEndpoint = server?.rawOAuth?.tokenEndpoint;
    if (!tokenEndpoint && server?.url) {
      try {
        const meta = await discoverOAuthMetadata(server.url, { issuerUrl: server.rawOAuth?.issuerUrl });
        tokenEndpoint = meta.tokenEndpoint;
      } catch {
        // Let refreshToken report missing token endpoint if not cached.
      }
    }
    const refreshed = await ctx.mcpOAuthManager.refreshToken(serverName, {
      tokenEndpoint,
      clientId: server?.rawOAuth?.clientId,
      clientSecret: server?.rawOAuth?.clientSecret,
    });
    if (!refreshed.ok) {
      ctx.sendJson(res, 400, {
        ok: false,
        error: refreshed.error,
        status: ctx.mcpOAuthManager.getStatus(serverName),
      });
      return true;
    }
    ctx.sendJson(res, 200, {
      ok: true,
      status: ctx.mcpOAuthManager.getStatus(serverName),
    });
    return true;
  }

  const tokenDeleteMatch = pathname.match(/^\/api\/v1\/mcp\/oauth\/tokens\/([^/]+)$/);
  if (tokenDeleteMatch && req.method === "DELETE") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const serverName = decodeURIComponent(tokenDeleteMatch[1]);
    const deleted = ctx.mcpOAuthManager.deleteToken(serverName);
    ctx.sendJson(res, 200, { ok: deleted });
    return true;
  }

  return false;
};
