import { ImPlatformSchema } from "@haoagent/shared";
import { FeishuGatewayAdapter } from "../gateways/feishu-adapter.js";
import type { AlmaRouteHandler } from "./types.js";

export const handleImGatewaysRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (!pathname.startsWith("/api/v1/im-gateways")) return false;

  if (pathname === "/api/v1/im-gateways/status" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const prefs = ctx.settingsStore.getSettings().imGateways;
    ctx.sendJson(res, 200, {
      platforms: ctx.imGatewayManager.getStatus({
        telegram: {
          enabled: Boolean(prefs?.telegram.enabled),
          configured: Boolean(prefs?.telegram.botToken),
        },
        feishu: {
          enabled: Boolean(prefs?.feishu.enabled),
          configured: Boolean(prefs?.feishu.appId && prefs?.feishu.appSecret),
        },
      }),
    });
    return true;
  }

  if (pathname === "/api/v1/im-gateways/feishu/chats" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const adapter = ctx.imGatewayManager.getAdapter("feishu");
    if (!adapter || !(adapter instanceof FeishuGatewayAdapter) || !adapter.isRunning()) {
      ctx.sendJson(res, 200, {
        chats: [],
        error: adapter?.getLastError() || "Feishu adapter is not running",
      });
      return true;
    }
    try {
      const chats = await adapter.listChats();
      ctx.sendJson(res, 200, { chats });
    } catch (err) {
      ctx.sendJson(res, 200, {
        chats: [],
        error: err instanceof Error ? err.message : "Failed to load Feishu chats",
      });
    }
    return true;
  }

  if (pathname === "/api/v1/im-gateways/mappings" && req.method === "GET") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const channelId = url.searchParams.get("channelId")?.trim() || undefined;
    ctx.sendJson(res, 200, { mappings: ctx.imGatewayManager.listAllMappings(channelId) });
    return true;
  }

  if (pathname === "/api/v1/im-gateways/mappings" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as {
      platform?: string;
      externalId?: string;
      botId?: string;
      channelId?: string;
    } | null;
    const platformParsed = ImPlatformSchema.safeParse(body?.platform);
    if (!platformParsed.success) {
      ctx.sendJson(res, 400, { error: "Invalid platform (telegram or feishu)" });
      return true;
    }
    const externalId = body?.externalId?.trim() || "";
    const botId = body?.botId?.trim() || "";
    const channelId = body?.channelId?.trim() || "";
    if (!externalId || !botId || !channelId) {
      ctx.sendJson(res, 400, { error: "externalId, botId, and channelId are required" });
      return true;
    }
    if (!ctx.collabEngine.getChannel(channelId)) {
      ctx.sendJson(res, 404, { error: "Channel not found" });
      return true;
    }
    if (!ctx.botRegistry.getBot(botId)) {
      ctx.sendJson(res, 404, { error: "Bot not found" });
      return true;
    }
    const mapping = ctx.imGatewayManager.bindChannel(platformParsed.data, externalId, botId, channelId);
    ctx.sendJson(res, 201, { mapping });
    return true;
  }

  const delMatch = pathname.match(/^\/api\/v1\/im-gateways\/mappings\/([^/]+)$/);
  if (delMatch && req.method === "DELETE") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const ok = ctx.imGatewayManager.deleteMapping(decodeURIComponent(delMatch[1]));
    ctx.sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: "Mapping not found" });
    return true;
  }

  if (pathname === "/api/v1/im-gateways/test" && req.method === "POST") {
    if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req) || !ctx.isSshAuthorized(req)) {
      ctx.sendJson(res, 403, { error: "Forbidden" });
      return true;
    }
    const body = (await ctx.readJsonBody(req)) as { platform?: string; externalId?: string } | null;
    const platformParsed = ImPlatformSchema.safeParse(body?.platform);
    const externalId = body?.externalId?.trim() || "";
    if (!platformParsed.success || !externalId) {
      ctx.sendJson(res, 400, { error: "platform and externalId are required" });
      return true;
    }
    const adapter = ctx.imGatewayManager.getAdapter(platformParsed.data);
    if (!adapter || !adapter.isRunning()) {
      ctx.sendJson(res, 409, { error: `Adapter for ${platformParsed.data} is not running` });
      return true;
    }
    try {
      const sent = await adapter.sendMessage(externalId, "haoAgent test message — connection OK.");
      ctx.sendJson(res, 200, { ok: true, messageId: sent.messageId });
    } catch (err) {
      ctx.sendJson(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to send test message",
      });
    }
    return true;
  }

  return false;
};
