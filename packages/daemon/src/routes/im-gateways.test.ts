import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { FeishuGatewayAdapter } from "../gateways/feishu-adapter.js";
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
