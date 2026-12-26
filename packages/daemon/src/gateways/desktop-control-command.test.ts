import { describe, expect, it, vi } from "vitest";
import { parseDesktopControlCommand } from "./desktop-control-command.js";
import { FeishuGatewayAdapter, type FeishuMessageEvent } from "./feishu-adapter.js";
import type { ImInboundMessageEvent } from "./types.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textEvent(text: string, overrides?: Partial<FeishuMessageEvent["message"]> & { senderType?: string }): FeishuMessageEvent {
  const { senderType = "user", ...messageOverrides } = overrides ?? {};
  return {
    sender: { sender_type: senderType },
    message: {
      message_id: `om_${Math.random().toString(36).slice(2, 10)}`,
      chat_id: "oc_mapped",
      chat_type: "group",
      message_type: "text",
      content: JSON.stringify({ text }),
      ...messageOverrides,
    },
  };
}

describe("parseDesktopControlCommand", () => {
  it("parses reload aliases case- and whitespace-insensitively", () => {
    expect(parseDesktopControlCommand("/\u5237\u65b0")).toEqual({ action: "reload-ui", force: false });
    expect(parseDesktopControlCommand("  /reload  ")).toEqual({ action: "reload-ui", force: false });
    expect(parseDesktopControlCommand("/RELOAD-UI")).toEqual({ action: "reload-ui", force: false });
    expect(parseDesktopControlCommand("/Refresh")).toEqual({ action: "reload-ui", force: false });
  });

  it("parses restart aliases with optional force flags", () => {
    expect(parseDesktopControlCommand("/\u91cd\u542f")).toEqual({ action: "restart", force: false });
    expect(parseDesktopControlCommand("/restart")).toEqual({ action: "restart", force: false });
    expect(parseDesktopControlCommand("/RESTART-APP")).toEqual({ action: "restart", force: false });
    expect(parseDesktopControlCommand("/\u91cd\u542f   FORCE")).toEqual({ action: "restart", force: true });
    expect(parseDesktopControlCommand("/restart --force")).toEqual({ action: "restart", force: true });
    expect(parseDesktopControlCommand("/restart -f")).toEqual({ action: "restart", force: true });
    expect(parseDesktopControlCommand("/restart \u5f3a\u5236")).toEqual({ action: "restart", force: true });
  });

  it("parses status aliases and rejects unexpected arguments", () => {
    expect(parseDesktopControlCommand("/\u72b6\u6001")).toEqual({ action: "status", force: false });
    expect(parseDesktopControlCommand("  /status  ")).toEqual({ action: "status", force: false });
    expect(parseDesktopControlCommand("/STATUS")).toEqual({ action: "status", force: false });
    expect(parseDesktopControlCommand("/status now")).toBeNull();
    expect(parseDesktopControlCommand("check /status")).toBeNull();
  });

  it("rejects ordinary messages and commands with extra unexpected args", () => {
    expect(parseDesktopControlCommand("hello /reload")).toBeNull();
    expect(parseDesktopControlCommand("/reload now")).toBeNull();
    expect(parseDesktopControlCommand("/restart later")).toBeNull();
    expect(parseDesktopControlCommand("/restart force extra")).toBeNull();
    expect(parseDesktopControlCommand("/unknown")).toBeNull();
    expect(parseDesktopControlCommand("please restart the app")).toBeNull();
    expect(parseDesktopControlCommand("")).toBeNull();
  });
});

describe("FeishuGatewayAdapter desktop control command interception", () => {
  it("intercepts mapped commands, replies via same app, and does not trigger Bot inbound handler", async () => {
    const fetchCalls: Array<{ url: string; body?: unknown }> = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      fetchCalls.push({ url: urlStr, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (urlStr.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_1", expire: 7200 });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_reply_1" } });
    });
    const inbound: ImInboundMessageEvent[] = [];
    const onDesktopControlCommand = vi.fn().mockResolvedValue({
      handled: true,
      message: "Desktop app is busy. Send /restart force to force restart.",
    });

    const adapter = new FeishuGatewayAdapter({
      accountId: "acc_main",
      appId: "cli_1",
      appSecret: "sec_1",
      enableWs: false,
      fetchImpl,
      onInboundMessage: (ev) => {
        inbound.push(ev);
      },
      onDesktopControlCommand,
    });

    const handled = await adapter.processMessageEvent(
      textEvent("@_user_1  /restart  ", {
        message_id: "om_cmd_1",
        mentions: [{ key: "@_user_1", name: "haoAgent" }],
      })
    );

    expect(handled).toBe(true);
    expect(inbound).toHaveLength(0);
    expect(onDesktopControlCommand).toHaveBeenCalledWith({
      platform: "feishu",
      accountId: "acc_main",
      externalId: "oc_mapped",
      externalMessageId: "om_cmd_1",
      action: "restart",
      force: false,
    });
    const sendCall = fetchCalls.find((c) => c.url.includes("/im/v1/messages"));
    expect(sendCall?.body).toMatchObject({
      receive_id: "oc_mapped",
      msg_type: "text",
      content: JSON.stringify({ text: "Desktop app is busy. Send /restart force to force restart." }),
    });

    // Duplicate message_id should be ignored
    const duplicate = await adapter.processMessageEvent(
      textEvent("/restart", { message_id: "om_cmd_1" })
    );
    expect(duplicate).toBe(false);
    expect(onDesktopControlCommand).toHaveBeenCalledTimes(1);

    // Bot/app self message should be ignored
    const selfMsg = await adapter.processMessageEvent(
      textEvent("/reload", { message_id: "om_cmd_bot", senderType: "app" })
    );
    expect(selfMsg).toBe(false);
    expect(onDesktopControlCommand).toHaveBeenCalledTimes(1);
  });

  it("ignores commands in unmapped chats without replying or triggering Bot", async () => {
    const fetchCalls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const urlStr = String(url);
      fetchCalls.push(urlStr);
      if (urlStr.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_1", expire: 7200 });
      }
      return jsonResponse({ code: 0, data: {} });
    });
    const inbound: ImInboundMessageEvent[] = [];
    const onDesktopControlCommand = vi.fn().mockResolvedValue({ handled: false });

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_1",
      appSecret: "sec_1",
      enableWs: false,
      fetchImpl,
      onInboundMessage: (ev) => {
        inbound.push(ev);
      },
      onDesktopControlCommand,
    });

    const handled = await adapter.processMessageEvent(
      textEvent("/reload-ui", { chat_id: "oc_unmapped", message_id: "om_unmapped_1" })
    );
    expect(handled).toBe(false);
    expect(inbound).toHaveLength(0);
    // Group chat discovery may silently fetch chat metadata; ensure no message reply is sent.
    expect(fetchCalls.some((url) => url.includes("/im/v1/messages"))).toBe(false);
  });

  it("keeps ordinary messages and attachment flows untouched", async () => {
    const inbound: ImInboundMessageEvent[] = [];
    const onDesktopControlCommand = vi.fn();

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_1",
      appSecret: "sec_1",
      enableWs: false,
      fetchImpl: vi.fn<typeof fetch>(),
      onInboundMessage: (ev) => {
        inbound.push(ev);
      },
      onDesktopControlCommand,
    });

    const handled = await adapter.processMessageEvent(
      textEvent("please help /reload later", { message_id: "om_normal_1" })
    );
    expect(handled).toBe(true);
    expect(onDesktopControlCommand).not.toHaveBeenCalled();
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.text).toBe("please help /reload later");
  });

  it("intercepts /status in mapped chats and ignores unmapped chats", async () => {
    const fetchCalls: Array<{ url: string; body?: unknown }> = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      fetchCalls.push({ url: urlStr, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (urlStr.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_1", expire: 7200 });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_status_reply" } });
    });
    const inbound: ImInboundMessageEvent[] = [];
    const onDesktopControlCommand = vi.fn().mockImplementation(async (ev: { externalId: string }) => {
      if (ev.externalId === "oc_mapped") {
        return { handled: true, message: "haoAgent is online" };
      }
      return { handled: false };
    });

    const adapter = new FeishuGatewayAdapter({
      accountId: "acc_status",
      appId: "cli_1",
      appSecret: "sec_1",
      enableWs: false,
      fetchImpl,
      onInboundMessage: (ev) => {
        inbound.push(ev);
      },
      onDesktopControlCommand,
    });

    const handled = await adapter.processMessageEvent(
      textEvent("/\u72b6\u6001", { chat_id: "oc_mapped", message_id: "om_status_1" })
    );
    expect(handled).toBe(true);
    expect(inbound).toHaveLength(0);
    expect(onDesktopControlCommand).toHaveBeenCalledWith({
      platform: "feishu",
      accountId: "acc_status",
      externalId: "oc_mapped",
      externalMessageId: "om_status_1",
      action: "status",
      force: false,
    });
    const sendCall = fetchCalls.find((c) => c.url.includes("/im/v1/messages"));
    expect(sendCall?.body).toMatchObject({
      receive_id: "oc_mapped",
      msg_type: "text",
      content: JSON.stringify({ text: "haoAgent is online" }),
    });

    fetchCalls.length = 0;
    const unmappedHandled = await adapter.processMessageEvent(
      textEvent("/status", { chat_id: "oc_unmapped", message_id: "om_status_2" })
    );
    expect(unmappedHandled).toBe(false);
    expect(inbound).toHaveLength(0);
    expect(fetchCalls.some((c) => c.url.includes("/im/v1/messages"))).toBe(false);
  });
});
