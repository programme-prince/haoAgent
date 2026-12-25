import {
  CHROME_RELAY_ALLOWED_CDP_METHOD_SET,
  ChromeRelayCommandRequestSchema,
} from "@haoagent/shared";
import type { AlmaRouteHandler } from "./types.js";

function isAllowedTabUrl(raw: unknown): boolean {
  if (raw === undefined || raw === "" || raw === "about:blank") return true;
  if (typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const handleChromeRelayRoute: AlmaRouteHandler = async (ctx, req, res, _url, pathname) => {
  if (pathname === "/api/v1/chrome-relay/status" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const status = ctx.chromeRelayHub.getStatus({ wsUrl: ctx.getChromeRelayWsUrl() });
    const exposeToken = ctx.isSshAuthorized(req) && req.headers.origin !== "null";
    const allowOrigin =
      req.headers.origin === "file://" ||
      (req.headers.origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.origin))
        ? req.headers.origin
        : undefined;
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(allowOrigin ? { "Access-Control-Allow-Origin": allowOrigin } : {}),
    });
    res.end(
      JSON.stringify(exposeToken ? { status, token: ctx.chromeRelayHub.getToken() } : { status })
    );
    return true;
  }

  if (pathname === "/api/v1/chrome-relay/rotate-token" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const token = ctx.rotateChromeRelayToken();
    ctx.sendJson(res, 200, {
      ok: true,
      token,
      status: ctx.chromeRelayHub.getStatus({ wsUrl: ctx.getChromeRelayWsUrl() }),
    });
    return true;
  }

  if (pathname === "/api/v1/chrome-relay/command" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const rawBody = await ctx.readJsonBody(req);
    const parsed = ChromeRelayCommandRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      ctx.sendJson(res, 400, { error: parsed.error.issues[0]?.message || "Invalid relay command" });
      return true;
    }
    const { method, params, timeoutMs } = parsed.data;
    const channelId = typeof params.channelId === "string" ? params.channelId : undefined;
    if (method === "tabs.open" && !isAllowedTabUrl(params.url)) {
      ctx.sendJson(res, 400, { error: "Disallowed tab URL scheme (http, https, or about:blank only)" });
      return true;
    }
    if (method === "tabs.close" && typeof params.tabId !== "number") {
      ctx.sendJson(res, 400, { error: "tabId (number) is required for tabs.close" });
      return true;
    }
    if (method === "cdp.send") {
      if (typeof params.tabId !== "number" || typeof params.cdpMethod !== "string") {
        ctx.sendJson(res, 400, { error: "tabId (number) and cdpMethod (string) are required" });
        return true;
      }
      if (!CHROME_RELAY_ALLOWED_CDP_METHOD_SET.has(params.cdpMethod)) {
        ctx.sendJson(res, 403, { error: `Disallowed CDP method: ${params.cdpMethod}` });
        return true;
      }
      if (params.cdpMethod === "Page.navigate") {
        const navUrl = (params.cdpParams as { url?: unknown } | undefined)?.url;
        if (!isAllowedTabUrl(navUrl)) {
          ctx.sendJson(res, 400, { error: "Disallowed navigation URL scheme (http, https, or about:blank only)" });
          return true;
        }
      }
    }
    if (!ctx.chromeRelayHub.isConnected()) {
      ctx.sendJson(res, 409, { error: "Chrome extension relay is not connected" });
      return true;
    }
    try {
      const result = await ctx.chromeRelayHub.sendCommand(method, params, timeoutMs);
      ctx.recordRearviewWaypoint(channelId, "relay", false);
      ctx.recordRearviewWaypoint(channelId, "browser", false);
      ctx.sendJson(res, 200, { ok: true, result });
    } catch (err) {
      ctx.recordRearviewWaypoint(channelId, "relay", true);
      ctx.sendJson(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : "Chrome relay command failed",
      });
    }
    return true;
  }

  return false;
};
