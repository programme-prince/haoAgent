import { formatMessage, type DesktopControlAction } from "@haoagent/shared";
import { formatDesktopControlResult, formatDesktopControlStatus } from "../core/desktop-control.js";
import type { AlmaRouteHandler } from "./types.js";

function parseAction(raw: unknown): DesktopControlAction | "status" | null {
  if (raw === "reload-ui" || raw === "reload_ui") return "reload-ui";
  if (raw === "restart" || raw === "restart_app") return "restart";
  if (raw === "status") return "status";
  return null;
}

export const handleDesktopControlRoute: AlmaRouteHandler = async (ctx, req, res, _url, pathname) => {
  if (!pathname.startsWith("/api/v1/desktop/control")) return false;

  if (pathname === "/api/v1/desktop/control/status" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const locale = ctx.resolveLocale(req);
    const status = ctx.desktopControl.getStatus();
    ctx.sendJson(res, 200, {
      status,
      message: formatDesktopControlStatus(status, locale),
    });
    return true;
  }

  if (pathname === "/api/v1/desktop/control" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const locale = ctx.resolveLocale(req);
    const rawBody = (await ctx.readJsonBody(req)) as Record<string, unknown> | null;
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      ctx.sendJson(res, 400, { error: formatMessage("desktopControl.invalidRequest", locale) });
      return true;
    }
    const action = parseAction(rawBody.action);
    if (!action) {
      ctx.sendJson(res, 400, { error: formatMessage("desktopControl.invalidRequest", locale) });
      return true;
    }
    if (action === "status") {
      const status = ctx.desktopControl.getStatus();
      ctx.sendJson(res, 200, {
        ok: true,
        status,
        message: formatDesktopControlStatus(status, locale),
      });
      return true;
    }

    const rawDelay = rawBody.delayMs !== undefined ? rawBody.delayMs : rawBody.delay_ms;
    if (rawDelay !== undefined && (typeof rawDelay !== "number" || !Number.isFinite(rawDelay))) {
      ctx.sendJson(res, 400, { error: formatMessage("desktopControl.invalidRequest", locale) });
      return true;
    }
    if (rawBody.force !== undefined && typeof rawBody.force !== "boolean") {
      ctx.sendJson(res, 400, { error: formatMessage("desktopControl.invalidRequest", locale) });
      return true;
    }

    const result = await ctx.desktopControl.request(action, {
      delayMs: rawDelay as number | undefined,
      force: rawBody.force === true,
    });
    const message = formatDesktopControlResult(result, locale);
    const statusCode = result.ok
      ? 200
      : result.busy || result.errorCode === "desktop_busy" || result.errorCode === "desktop_not_managed"
        ? 409
        : result.errorCode === "desktop_window_unavailable"
          ? 503
          : result.errorCode === "desktop_timeout"
            ? 504
            : result.errorCode === "invalid_request"
              ? 400
              : 502;
    ctx.sendJson(res, statusCode, {
      ...result,
      message,
      ...(result.ok ? {} : { error: message }),
    });
    return true;
  }

  return false;
};
