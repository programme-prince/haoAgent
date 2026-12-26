import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { normalizeImGatewayPreferences } from "@haoagent/shared";
import { FeishuGatewayAdapter } from "../gateways/feishu-adapter.js";
import { ImGatewayManager } from "../gateways/gateway-manager.js";
import { handleImGatewaysRoute } from "./im-gateways.js";
import type { AlmaRouteContext } from "./types.js";

function makeCtx(overrides: Partial<AlmaRouteContext> = {}) {
  let status = 0;
  let body: unknown;
  const ctx = {
    localRequest: () => true,
    isTrustedLocalOrigin: () => true,
    isSshAuthorized: () => true,
    sendJson: (_res: http.ServerResponse, statusCode: number, data: unknown) => {
      status = statusCode;
      body = data;
    },
    readJsonBody: async () => null,
    imGatewayManager: {
      getAdapter: () => undefined,
      getStatus: () => [],
      listAllMappings: () => [],
    },
    settingsStore: {
      getSettings: () => ({}),
    },
    ...overrides,
  } as unknown as AlmaRouteContext;

  return {
    ctx,
    getResponse: () => ({ status, body }),
  };
}

function makeReq(method = "GET"): http.IncomingMessage {
  return { method, headers: {} } as http.IncomingMessage;
}

function createMultiAppTestContext() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE im_channel_mappings (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      external_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (platform, account_id, external_id)
    );
  `);
  const manager = new ImGatewayManager(db);
  const imGateways = normalizeImGatewayPreferences({
    feishuApps: [
      { id: "fapp_a", name: "Alpha", enabled: true, appId: "cli_a", appSecret: "sec_a" },
      { id: "fapp_b", name: "Beta", enabled: false, appId: "cli_b", appSecret: "sec_b" },
    ],
  });

  const adapterA = new FeishuGatewayAdapter({
    accountId: "fapp_a",
    appId: "cli_a",
    appSecret: "sec_a",
    enableWs: false,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes("tenant_access_token")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tt_a", expire: 3600 }));
      }
      if (u.includes("/im/v1/chats")) {
        return new Response(
          JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_alpha", name: "Alpha Group" }] } })
        );
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: "om_alpha_1" } }));
    },
  });
  manager.registerAdapter(adapterA);

  let statusCode = 0;
  let body: unknown = null;
  let reqBody: unknown = {};

  const ctx = {
    imGatewayManager: manager,
    settingsStore: { getSettings: () => ({ imGateways }) },
    collabEngine: { getChannel: (id: string) => (id === "ch_1" ? { id } : null) },
    botRegistry: { getBot: (id: string) => (id === "bot_1" ? { id } : null) },
    localRequest: () => true,
    isTrustedLocalOrigin: () => true,
    isSshAuthorized: () => true,
    readJsonBody: async () => reqBody,
    sendJson: (_res: http.ServerResponse, code: number, data: unknown) => {
      statusCode = code;
      body = data;
    },
  } as unknown as AlmaRouteContext;

  const call = async (method: string, pathWithQuery: string, json?: unknown) => {
    statusCode = 0;
    body = null;
    reqBody = json ?? {};
    const url = new URL(`http://127.0.0.1:18790${pathWithQuery}`);
    const req = { method, headers: {} } as http.IncomingMessage;
    const res = {} as http.ServerResponse;
    const handled = await handleImGatewaysRoute(ctx, req, res, url, url.pathname);
    return { handled, statusCode, body };
  };

  return { db, manager, adapterA, call };
}

describe("GET /api/v1/im-gateways/feishu/chats", () => {
  it("rejects non-local or untrusted origin requests with 403", async () => {
    const { ctx, getResponse } = makeCtx({
      localRequest: () => false,
    });
    const handled = await handleImGatewaysRoute(
      ctx,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    expect(handled).toBe(true);
    expect(getResponse()).toEqual({ status: 403, body: { error: "Forbidden" } });

    const { ctx: ctx2, getResponse: getResponse2 } = makeCtx({
      isTrustedLocalOrigin: () => false,
    });
    await handleImGatewaysRoute(
      ctx2,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    expect(getResponse2()).toEqual({ status: 403, body: { error: "Forbidden" } });
  });

  it("returns empty chats with error when Feishu adapter is missing or stopped", async () => {
    const { ctx, getResponse } = makeCtx();
    await handleImGatewaysRoute(
      ctx,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    expect(getResponse()).toEqual({
      status: 200,
      body: { chats: [], error: "Feishu adapter is not running" },
    });

    const stopped = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_stopped",
      enableWs: false,
    });
    const { ctx: ctx2, getResponse: getResponse2 } = makeCtx({
      imGatewayManager: { getAdapter: () => stopped } as unknown as AlmaRouteContext["imGatewayManager"],
    });
    await handleImGatewaysRoute(
      ctx2,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    expect(getResponse2()).toEqual({
      status: 200,
      body: { chats: [], error: "Feishu adapter is not running" },
    });
  });

  it("returns merged chats when adapter is running and redacts errors on failure", async () => {
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "super_secret_route_key",
      enableWs: false,
      fetchImpl: async (url) => {
        if (String(url).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "tt_route", expire: 3600 }));
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [{ chat_id: "oc_group_a", name: "Team A" }],
              has_more: false,
            },
          })
        );
      },
    });
    await adapter.start();
    await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_dm_r",
        chat_id: "oc_dm_r",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
    });

    const { ctx, getResponse } = makeCtx({
      imGatewayManager: { getAdapter: () => adapter } as unknown as AlmaRouteContext["imGatewayManager"],
    });
    await handleImGatewaysRoute(
      ctx,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    const res = getResponse() as { status: number; body: { chats: Array<{ chatId: string; kind: string }> } };
    expect(res.status).toBe(200);
    expect(res.body.chats.some((c) => c.chatId === "oc_group_a" && c.kind === "group")).toBe(true);
    expect(res.body.chats.some((c) => c.chatId === "oc_dm_r" && c.kind === "p2p")).toBe(true);

    // Failure case redacts secret
    const failing = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "super_secret_route_key",
      enableWs: false,
      fetchImpl: vi.fn(async () => {
        throw new Error("boom super_secret_route_key");
      }),
    });
    await failing.start();
    const { ctx: ctx2, getResponse: getResponse2 } = makeCtx({
      imGatewayManager: { getAdapter: () => failing } as unknown as AlmaRouteContext["imGatewayManager"],
    });
    await handleImGatewaysRoute(
      ctx2,
      makeReq(),
      {} as http.ServerResponse,
      new URL("http://127.0.0.1/api/v1/im-gateways/feishu/chats"),
      "/api/v1/im-gateways/feishu/chats"
    );
    const failRes = getResponse2() as { status: number; body: { chats: unknown[]; error?: string } };
    expect(failRes.status).toBe(200);
    expect(failRes.body.chats).toEqual([]);
    expect(failRes.body.error).toContain("[REDACTED]");
    expect(failRes.body.error).not.toContain("super_secret_route_key");
  });
});

describe("handleImGatewaysRoute (multi-app Feishu)", () => {
  it("reports per-account status, selects account for chats/mappings/test, and validates missing/disabled accounts", async () => {
    const { db, adapterA, call } = createMultiAppTestContext();
    await adapterA.start();

    const statusRes = await call("GET", "/api/v1/im-gateways/status");
    expect(statusRes.statusCode).toBe(200);
    const platforms = (statusRes.body as { platforms: Array<{ platform: string; accounts?: unknown[] }> }).platforms;
    const feishu = platforms.find((p) => p.platform === "feishu")!;
    expect(feishu.accounts).toHaveLength(2);

    // Chats require accountId when multiple apps exist
    const missingAcctChats = await call("GET", "/api/v1/im-gateways/feishu/chats");
    expect(missingAcctChats.statusCode).toBe(400);

    const unknownAcctChats = await call("GET", "/api/v1/im-gateways/feishu/chats?accountId=fapp_nope");
    expect(unknownAcctChats.statusCode).toBe(404);

    const okChats = await call("GET", "/api/v1/im-gateways/feishu/chats?accountId=fapp_a");
    expect(okChats.statusCode).toBe(200);
    expect((okChats.body as { chats: Array<{ chatId: string }> }).chats[0]?.chatId).toBe("oc_alpha");

    // Disabled account reports not running
    const disabledChats = await call("GET", "/api/v1/im-gateways/feishu/chats?accountId=fapp_b");
    expect(disabledChats.statusCode).toBe(200);
    expect((disabledChats.body as { error?: string }).error).toMatch(/not running/i);

    // Mapping validation & creation
    const missingAcctMap = await call("POST", "/api/v1/im-gateways/mappings", {
      platform: "feishu",
      externalId: "oc_alpha",
      botId: "bot_1",
      channelId: "ch_1",
    });
    expect(missingAcctMap.statusCode).toBe(400);

    const disabledAcctMap = await call("POST", "/api/v1/im-gateways/mappings", {
      platform: "feishu",
      accountId: "fapp_b",
      externalId: "oc_alpha",
      botId: "bot_1",
      channelId: "ch_1",
    });
    expect(disabledAcctMap.statusCode).toBe(400);

    const okMap = await call("POST", "/api/v1/im-gateways/mappings", {
      platform: "feishu",
      accountId: "fapp_a",
      externalId: "oc_alpha",
      botId: "bot_1",
      channelId: "ch_1",
    });
    expect(okMap.statusCode).toBe(201);
    expect((okMap.body as { mapping: { accountId: string } }).mapping.accountId).toBe("fapp_a");

    const mappingsRes = await call("GET", "/api/v1/im-gateways/mappings");
    expect(mappingsRes.statusCode).toBe(200);
    expect((mappingsRes.body as { mappings: Array<{ accountId: string; externalId: string }> }).mappings).toEqual([
      expect.objectContaining({ accountId: "fapp_a", externalId: "oc_alpha" }),
    ]);

    // Test endpoint requires accountId when multiple apps exist
    const missingTest = await call("POST", "/api/v1/im-gateways/test", {
      platform: "feishu",
      externalId: "oc_alpha",
    });
    expect(missingTest.statusCode).toBe(400);

    const okTest = await call("POST", "/api/v1/im-gateways/test", {
      platform: "feishu",
      accountId: "fapp_a",
      externalId: "oc_alpha",
    });
    expect(okTest.statusCode).toBe(200);
    expect((okTest.body as { ok: boolean; messageId: string }).messageId).toBe("om_alpha_1");

    await adapterA.stop();
    db.close();
  });

  it("defaults single-app (legacy migrated) configs to the sole account for chats, mappings, and test", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE im_channel_mappings (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT '',
        external_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (platform, account_id, external_id)
      );
    `);
    const manager = new ImGatewayManager(db);
    // Legacy single-object config normalized to feishu_default.
    const imGateways = normalizeImGatewayPreferences({
      feishu: { enabled: true, appId: "cli_legacy", appSecret: "sec_legacy" },
    });
    // Adapter constructed without accountId also falls back to feishu_default.
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_legacy",
      appSecret: "sec_legacy",
      enableWs: false,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "tt_l", expire: 3600 }));
        }
        if (u.includes("/im/v1/chats")) {
          return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_legacy", name: "Legacy" }] } }));
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_legacy_1" } }));
      },
    });
    await adapter.start();
    manager.registerAdapter(adapter);

    let statusCode = 0;
    let body: unknown = null;
    let reqBody: unknown = {};
    const ctx = {
      imGatewayManager: manager,
      settingsStore: { getSettings: () => ({ imGateways }) },
      collabEngine: { getChannel: (id: string) => (id === "ch_1" ? { id } : null) },
      botRegistry: { getBot: (id: string) => (id === "bot_1" ? { id } : null) },
      localRequest: () => true,
      isTrustedLocalOrigin: () => true,
      isSshAuthorized: () => true,
      readJsonBody: async () => reqBody,
      sendJson: (_res: http.ServerResponse, code: number, data: unknown) => {
        statusCode = code;
        body = data;
      },
    } as unknown as AlmaRouteContext;
    const call = async (method: string, pathWithQuery: string, json?: unknown) => {
      statusCode = 0;
      body = null;
      reqBody = json ?? {};
      const url = new URL(`http://127.0.0.1:18790${pathWithQuery}`);
      const req = { method, headers: {} } as http.IncomingMessage;
      const res = {} as http.ServerResponse;
      const handled = await handleImGatewaysRoute(ctx, req, res, url, url.pathname);
      return { handled, statusCode, body };
    };

    const chats = await call("GET", "/api/v1/im-gateways/feishu/chats");
    expect(chats.statusCode).toBe(200);
    expect((chats.body as { chats: Array<{ chatId: string }> }).chats[0]?.chatId).toBe("oc_legacy");

    const map = await call("POST", "/api/v1/im-gateways/mappings", {
      platform: "feishu",
      externalId: "oc_legacy",
      botId: "bot_1",
      channelId: "ch_1",
    });
    expect(map.statusCode).toBe(201);
    expect((map.body as { mapping: { accountId: string } }).mapping.accountId).toBe("feishu_default");

    const testRes = await call("POST", "/api/v1/im-gateways/test", { platform: "feishu", externalId: "oc_legacy" });
    expect(testRes.statusCode).toBe(200);

    await adapter.stop();
    db.close();
  });
});
