import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FeishuGatewayAdapter,
  isFeishuBitmapImage,
  resolveFeishuFileType,
  type FeishuMessageEvent,
  type FeishuWsClientLike,
} from "./feishu-adapter.js";
import type { ImApprovalCardPayload, ImApprovalDecisionEvent, ImInboundMessageEvent } from "./types.js";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

it("passes the dispatch idempotency key in the Feishu message request", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => String(url).includes("tenant_access_token")
    ? jsonResponse({ code: 0, tenant_access_token: "test-token", expire: 7200 })
    : jsonResponse({ code: 0, data: { message_id: "om_1" } }));
  const adapter = new FeishuGatewayAdapter({ appId: "cli_test", appSecret: "secret", fetchImpl });

  await expect(adapter.sendMessage("oc_1", "Result", { idempotencyKey: "dispatch-key" })).resolves.toEqual({ messageId: "om_1" });
  expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({
    receive_id: "oc_1",
    msg_type: "text",
    content: JSON.stringify({ text: "Result" }),
    uuid: "dispatch-key",
  });
});

function imageEvent(messageId = "om_image", imageKey = "img_/1"): FeishuMessageEvent {
  return {
    sender: { sender_type: "user" },
    message: {
      message_id: messageId,
      chat_id: "oc_image",
      chat_type: "p2p",
      message_type: "image",
      content: JSON.stringify({ image_key: imageKey }),
    },
  };
}

function fileEvent(content: Record<string, unknown>, messageId = "om_file/1", type: "file" | "media" | "audio" = "file"): FeishuMessageEvent {
  return {
    sender: { sender_type: "user" },
    message: {
      message_id: messageId,
      chat_id: "oc_file",
      chat_type: "p2p",
      message_type: type,
      content: JSON.stringify(content),
    },
  };
}

const questionCard: ImApprovalCardPayload = {
  approvalId: "apr_questions",
  summary: "Please choose",
  questions: [
    { question: "Where?", header: "Destination", multiSelect: false, options: [{ label: "Home", description: "Closest" }] },
    { question: "What to bring?", multiSelect: true, options: [{ label: "Water" }, { label: "Food" }, { label: "Book" }] },
  ],
};

function cardButton(card: Record<string, unknown> | undefined, label: string): unknown {
  const elements = card?.elements as Array<{ actions?: Array<{ text: { content: string }; value: unknown }> }> | undefined;
  const button = elements?.flatMap((element) => element.actions ?? []).find((action) => action.text.content === label);
  if (!button) throw new Error(`Missing card button: ${label}`);
  return button.value;
}

describe("FeishuGatewayAdapter", () => {
  it("keeps long plain text intact and resumes only the unsent Feishu segments", async () => {
    const calls: Array<{ text: string; uuid: string }> = [];
    const receipts = new Map<number, string>();
    let rejectSecond = true;
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "test-secret", enableWs: false,
      fetchImpl: async (input, init) => {
        if (String(input).includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "fake_token" });
        }
        const body = JSON.parse(String(init?.body));
        calls.push({ text: JSON.parse(body.content).text, uuid: body.uuid });
        if (calls.length === 2 && rejectSecond) return jsonResponse({ code: 999 }, 503);
        return jsonResponse({ code: 0, data: { message_id: String(calls.length) } });
      },
    });
    const body = "opening line\n" + "x".repeat(3999) + "🚀" + "组".repeat(3100) + "\nclosing line";
    const options = {
      idempotencyKey: "test-receipt",
      getSegmentReceipt: (index: number) => receipts.get(index),
      saveSegmentReceipt: (index: number, id: string) => { receipts.set(index, id); },
    };
    await expect(adapter.sendMessage("oc_test", body, options)).rejects.toThrow();
    rejectSecond = false;
    await adapter.sendMessage("oc_test", body, options);
    expect(calls[1]).toEqual(calls[2]);
    expect(calls.filter((_, index) => index !== 1).map(({ text }) => text).join("")).toBe(body);
    expect(calls.every(({ text }) => Buffer.byteLength(text, "utf8") <= 4000 && !text.includes("\uFFFD"))).toBe(true);
    expect(new Set(calls.map(({ uuid }) => uuid)).size).toBe(calls.length - 1);
  });

  it("parses inbound text messages, strips mentions, ignores bots/non-text, deduplicates, and truncates", async () => {
    const received: ImInboundMessageEvent[] = [];
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "sec_test",
      enableWs: false,
      onInboundMessage: (ev) => {
        received.push(ev);
      },
      fetchImpl: async () => jsonResponse({ code: 0, tenant_access_token: "tt_1", expire: 3600 }),
    });

    // Normal group message with mention placeholder
    const ok1 = await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "@_user_1  hello world  " }),
        mentions: [{ key: "@_user_1", name: "haoAgent" }],
      },
    });
    expect(ok1).toBe(true);

    // Duplicate message_id ignored
    const dup = await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_1",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hello again" }),
      },
    });
    expect(dup).toBe(false);

    // Bot/app message ignored to prevent echo loop
    const botMsg = await adapter.processMessageEvent({
      sender: { sender_type: "app" },
      message: {
        message_id: "om_2",
        chat_id: "oc_group_1",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "bot reply" }),
      },
    });
    expect(botMsg).toBe(false);

    // Non-text p2p message ignored, but still discovers the p2p chat
    const unsupported = await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_3",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "sticker",
        content: JSON.stringify({ file_key: "sticker_1" }),
      },
    });
    expect(unsupported).toBe(false);

    // Malformed JSON ignored
    const badJson = await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_4",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: "{not-json",
      },
    });
    expect(badJson).toBe(false);

    // Overlong message truncated to 8000 chars
    const longText = "a".repeat(8500);
    const okLong = await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_5",
        chat_id: "oc_p2p_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: `@_user_2 ${longText}` }),
      },
    });
    expect(okLong).toBe(true);

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      platform: "feishu",
      accountId: "feishu_default",
      externalId: "oc_group_1",
      externalMessageId: "om_1",
      text: "hello world",
    });
    expect(received[1].externalId).toBe("oc_p2p_1");
    expect(received[1].text).toHaveLength(8000);
    expect(received[1].text).toBe("a".repeat(8000));
  });

  it("downloads encoded image resources with the tenant token, recognizes binary images, and deduplicates", async () => {
    const png = Uint8Array.from(Buffer.from("89504e470d0a1a0a00000000", "hex"));
    const inbound = vi.fn();
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => String(url).includes("tenant_access_token")
      ? jsonResponse({ code: 0, tenant_access_token: "tt_image" })
      : new Response(png, { headers: { "content-type": "application/octet-stream" } }));
    const adapter = new FeishuGatewayAdapter({ appId: "cli_test", appSecret: "secret", fetchImpl, onInboundMessage: inbound });
    const event = imageEvent("om_image/1");
    expect(await Promise.all([adapter.processMessageEvent(event), adapter.processMessageEvent(event)])).toEqual([true, false]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_image%2F1/resources/img_%2F1?type=image",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer tt_image" } })
    );
    expect(inbound).toHaveBeenCalledExactlyOnceWith({
      platform: "feishu", accountId: "feishu_default", externalId: "oc_image", externalMessageId: "om_image/1", text: "",
      attachments: [{ name: "feishu-om_image_1.png", mimeType: "image/png", bytes: Buffer.from(png) }],
    });
  });

  it("ignores malformed image events and avoids downloading images from unbound chats", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const inbound = vi.fn();
    const acceptsInboundAttachment = vi.fn(() => false);
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", fetchImpl, onInboundMessage: inbound, acceptsInboundAttachment,
    });
    expect(await adapter.processMessageEvent(imageEvent("om_malformed", ""))).toBe(false);
    expect(acceptsInboundAttachment).not.toHaveBeenCalled();
    expect(await adapter.processMessageEvent(imageEvent())).toBe(false);
    expect(acceptsInboundAttachment).toHaveBeenCalledWith("oc_image");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(inbound).not.toHaveBeenCalled();
  });

  it("bounds image downloads by declared and actual size and retries a failed delivery", async () => {
    const inbound = vi.fn();
    const cancel = vi.fn();
    const resource = vi.fn<() => Response>()
      .mockImplementationOnce(() => new Response("too big", { headers: { "content-length": "27000000" } }))
      .mockImplementationOnce(() => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let index = 0; index < 26; index++) controller.enqueue(chunk);
        },
        cancel,
      })))
      .mockImplementationOnce(() => jsonResponse({ code: 1 }, 403))
      .mockImplementationOnce(() => jsonResponse({ code: 1 }))
      .mockImplementationOnce(() => new Response("GIF89a"));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", onInboundMessage: inbound,
      fetchImpl: async (url) => String(url).includes("tenant_access_token")
        ? jsonResponse({ code: 0, tenant_access_token: "tt_image" }) : resource(),
    });
    const event = imageEvent();
    for (const error of [/25 MB/, /25 MB/, /HTTP 403/, /Unsupported Feishu image/]) {
      expect(await adapter.processMessageEvent(event)).toBe(false);
      expect(adapter.getLastError()).toMatch(error);
      expect(inbound).not.toHaveBeenCalled();
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(await adapter.processMessageEvent(event)).toBe(true);
    expect(inbound).toHaveBeenCalledOnce();
    expect(adapter.getLastError()).toBeUndefined();
  });

  it("downloads a bound file with the tenant token and delivers its original bytes and name once", async () => {
    const bytes = Uint8Array.of(0, 1, 128, 255);
    const inbound = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: 0, tenant_access_token: "tt_file" }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": "Application/PDF" } }));
    const adapter = new FeishuGatewayAdapter({
      accountId: "fapp_file", appId: "cli_test", appSecret: "secret", fetchImpl,
      onInboundMessage: inbound, acceptsInboundAttachment: () => true,
    });
    const event = fileEvent({ file_key: "file_/1", file_name: "报告.PDF", file_size: bytes.length });
    expect(await Promise.all([adapter.processMessageEvent(event), adapter.processMessageEvent(event)])).toEqual([true, false]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_file%2F1/resources/file_%2F1?type=file",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer tt_file" }, signal: expect.any(AbortSignal) })
    );
    expect(inbound).toHaveBeenCalledExactlyOnceWith({
      platform: "feishu", accountId: "fapp_file", externalId: "oc_file", externalMessageId: "om_file/1", text: "",
      attachments: [{ name: "报告.PDF", mimeType: "application/pdf", bytes: Buffer.from(bytes) }],
    });
  });

  it.each(["file", "media", "audio"] as const)("acknowledges the WebSocket %s event before the download completes", async (type) => {
    const resource = Promise.withResolvers<Response>();
    const delivered = Promise.withResolvers<ImInboundMessageEvent>();
    const start = vi.fn<FeishuWsClientLike["start"]>().mockResolvedValue();
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", acceptsInboundAttachment: () => true,
      onInboundMessage: delivered.resolve,
      createWsClient: () => ({ start, close: () => {} }),
      fetchImpl: async (url) => String(url).includes("tenant_access_token")
        ? jsonResponse({ code: 0, tenant_access_token: "tt_file" }) : resource.promise,
    });
    await adapter.start();
    try {
      const { eventDispatcher } = start.mock.calls[0][0];
      const result = await eventDispatcher.invoke({
        schema: "2.0", header: { event_type: "im.message.receive_v1" },
        event: fileEvent({ file_key: "file_1", file_name: "test.mp4" }, "om_ws", type),
      }, { needCheck: false });
      expect(result).toBeUndefined();
      resource.resolve(new Response("ok"));
      expect(await delivered.promise).toMatchObject({
        attachments: [{ name: type === "audio" ? "feishu-om_ws.opus" : "test.mp4" }],
      });
    } finally {
      resource.resolve(new Response("ok"));
      await adapter.stop();
    }
  });

  it.each([
    ["media", "C:\\Temp\\..\\NUL.mp4", "Video/MP4", "_NUL.mp4", "video/mp4"],
    ["media", `${"影".repeat(100)}?`, undefined, `${"影".repeat(38)}.mp4`, "video/mp4"],
    ["media", "../../..", undefined, "feishu-om_clip_1.mp4", "video/mp4"],
    ["media", undefined, "video/webm; codecs=vp9", "feishu-om_clip_1.webm", "video/webm"],
    ["media", "clip", "video/quicktime", "clip.mov", "video/quicktime"],
    ["media", "clip.mov", "Video/QuickTime", "clip.mov", "video/quicktime"],
    ["audio", undefined, undefined, "feishu-om_clip_1.opus", "audio/ogg"],
    ["audio", "ignored.exe", "Audio/AMR; charset=binary", "feishu-om_clip_1.amr", "audio/amr"],
    ["audio", undefined, "application/ogg", "feishu-om_clip_1.ogg", "audio/ogg"],
  ] as const)("delivers a %s resource with safe file name %j and Content-Type %j", async (type, name, contentType, safeName, mimeType) => {
    const bytes = Uint8Array.of(0, 1, 128, 255);
    const inbound = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: 0, tenant_access_token: "tt_resources" }))
      .mockResolvedValueOnce(new Response(bytes, { headers: contentType ? { "content-type": contentType } : {} }));
    const adapter = new FeishuGatewayAdapter({
      accountId: "fapp_resources", appId: "cli_test", appSecret: "secret", fetchImpl,
      onInboundMessage: inbound, acceptsInboundAttachment: () => true,
    });
    const event = fileEvent({ file_key: "file_/1", image_key: "img_cover", file_name: name, duration: 1000 }, "om_clip/1", type);
    expect(await Promise.all([adapter.processMessageEvent(event), adapter.processMessageEvent(event)])).toEqual([true, false]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenLastCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_clip%2F1/resources/file_%2F1?type=file",
      expect.objectContaining({ method: "GET", headers: { Authorization: "Bearer tt_resources" }, signal: expect.any(AbortSignal) })
    );
    expect(inbound).toHaveBeenCalledExactlyOnceWith({
      platform: "feishu", accountId: "fapp_resources", externalId: "oc_file", externalMessageId: "om_clip/1", text: "",
      attachments: [{ name: safeName, mimeType, bytes: Buffer.from(bytes) }],
    });
  });

  it.each([
    ["/../../folder\\..\\bad<>:\"|?*\x00\n.txt. ", "bad_________.txt"],
    ["C:\\Temp\\NUL.pdf", "_NUL.pdf"],
    [`CON${" ".repeat(140)}X`, "_CON"],
    ["../../..", "feishu-om_file_1"],
    [" ", "feishu-om_file_1"],
    [undefined, "feishu-om_file_1"],
    [`${"📄".repeat(100)}.xlsx`, `${"📄".repeat(28)}.xlsx`],
  ])("sanitizes file name %j for portable upload storage", async (fileName, safeName) => {
    const inbound = vi.fn();
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", acceptsInboundAttachment: () => true, onInboundMessage: inbound,
      fetchImpl: async (url) => String(url).includes("tenant_access_token")
        ? jsonResponse({ code: 0, tenant_access_token: "tt_file" }) : new Response(Uint8Array.of(42)),
    });
    expect(await adapter.processMessageEvent(fileEvent({ file_key: "file_1", file_name: fileName }))).toBe(true);
    expect(inbound).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      attachments: [{ name: safeName, mimeType: "application/octet-stream", bytes: Buffer.from([42]) }],
    }));
  });

  it.each(["file", "media", "audio"] as const)("skips %s downloads without a resource key or an accepting binding", async (type) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const inbound = vi.fn();
    const acceptsInboundAttachment = vi.fn(() => false);
    const options = { appId: "cli_test", appSecret: "secret", fetchImpl, onInboundMessage: inbound };
    const adapter = new FeishuGatewayAdapter({ ...options, acceptsInboundAttachment });
    expect(await adapter.processMessageEvent(fileEvent({ image_key: "img_cover" }, "om_no_key", type))).toBe(false);
    expect(await adapter.processMessageEvent(fileEvent({ file_key: "  " }, "om_blank_key", type))).toBe(false);
    expect(acceptsInboundAttachment).not.toHaveBeenCalled();
    const event = fileEvent({ file_key: "file_1" }, "om_unbound", type);
    expect(await adapter.processMessageEvent(event)).toBe(false);
    expect(acceptsInboundAttachment).toHaveBeenCalledExactlyOnceWith("oc_file");
    expect(await new FeishuGatewayAdapter(options).processMessageEvent(event)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(inbound).not.toHaveBeenCalled();
  });

  it.each(["file", "media", "audio"] as const)("enforces the %s limit on event metadata, HTTP header, and streamed bytes", async (type) => {
    const inbound = vi.fn();
    const cancel = vi.fn();
    const limit = 25 * 1024 * 1024;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: 0, tenant_access_token: "tt_file" }))
      .mockResolvedValueOnce(new Response("too big", { headers: { "content-length": String(limit + 1) } }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let index = 0; index < 26; index++) controller.enqueue(chunk);
        },
        cancel,
      }), { headers: { "content-length": "1" } }));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", fetchImpl, acceptsInboundAttachment: () => true,
      onInboundMessage: inbound, getLocale: () => "en-US",
    });
    expect(await adapter.processMessageEvent(fileEvent({ file_key: "file_1", file_size: String(limit + 1) }, "om_oversized", type))).toBe(false);
    expect(adapter.getLastError()).toBe("Feishu file exceeds 25 MiB");
    expect(fetchImpl).not.toHaveBeenCalled();
    const event = fileEvent({ file_key: "file_1", file_size: 1 }, "om_stream", type);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await adapter.processMessageEvent(event)).toBe(false);
      expect(adapter.getLastError()).toBe("Feishu file exceeds 25 MiB");
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(inbound).not.toHaveBeenCalled();
  });

  it.each(["file", "media", "audio"] as const)("reports %s HTTP, empty-body, network, and timeout failures and accepts redelivery", async (type) => {
    const inbound = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: 0, tenant_access_token: "tt_file" }))
      .mockResolvedValueOnce(jsonResponse({ code: 1 }, 403))
      .mockResolvedValueOnce(new Response(""))
      .mockRejectedValueOnce(new Error("connection closed with secret and tt_file"))
      .mockRejectedValueOnce(new DOMException("expired", "TimeoutError"))
      .mockResolvedValueOnce(new Response("ok"));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", fetchImpl, acceptsInboundAttachment: () => true,
      onInboundMessage: inbound, getLocale: () => "zh-CN",
    });
    const event = fileEvent({ file_key: "file_1", file_name: "test.mp4" }, "om_retry", type);
    for (const error of [/下载失败.*HTTP 403/, /内容为空/, /下载失败.*connection closed/, /下载超时/]) {
      expect(await adapter.processMessageEvent(event)).toBe(false);
      expect(adapter.getLastError()).toMatch(error);
      expect(adapter.getLastError()).not.toMatch(/secret|tt_file/);
      expect(inbound).not.toHaveBeenCalled();
    }
    expect(await adapter.processMessageEvent(event)).toBe(true);
    expect(inbound).toHaveBeenCalledOnce();
    expect(adapter.getLastError()).toBeUndefined();
  });

  it.each(["media", "audio"] as const)("rejects an HTTP 200 API error body for %s", async (type) => {
    const inbound = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ code: 0, tenant_access_token: "tt_file" }))
      .mockResolvedValueOnce(jsonResponse({ code: 234043, msg: "internal details" }));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", fetchImpl, onInboundMessage: inbound,
      acceptsInboundAttachment: () => true, getLocale: () => "en-US",
    });
    expect(await adapter.processMessageEvent(fileEvent({ file_key: "file_1" }, "om_api_error", type))).toBe(false);
    expect(adapter.getLastError()).toBe("Feishu returned an invalid video or audio resource response");
    expect(inbound).not.toHaveBeenCalled();
  });

  it("renders and advances a question card with single and multiple choices", async () => {
    const decide = vi.fn(async (_event: ImApprovalDecisionEvent) => ({ ok: true }));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", onApprovalDecision: decide,
      redactQuestionText: (text) => text.replace("Closest", "[REDACTED]"),
      fetchImpl: async () => jsonResponse({ code: 0, tenant_access_token: "tt_1", data: { message_id: "om_questions" } }),
    });
    const first = adapter.buildApprovalCardPayload(questionCard);
    expect(first.header).toMatchObject({ title: { content: "haoAgent 提问 / Question" } });
    expect(first.elements).toContainEqual({ tag: "div", text: { tag: "plain_text", content: "1 / 2  Destination\nWhere?" } });
    expect(JSON.stringify(first)).toContain("[REDACTED]");
    expect(JSON.stringify(first)).not.toContain("Closest");

    await adapter.sendApprovalCard("oc_questions", questionCard);
    const click = (value: unknown, chatId = "oc_questions") => adapter.processCardActionEvent({
      context: { open_chat_id: chatId, open_message_id: "om_questions" }, action: { value },
    });

    const home = cardButton(first, "Home");
    expect((await click(home, "oc_other")).toast?.type).toBe("warning");
    expect((await click({ ...(home as object), optionIndex: 8 })).toast?.type).toBe("error");
    const second = (await click(home)).card?.data;
    expect(JSON.stringify(second)).toContain("What to bring?");
    expect(JSON.stringify(second)).toContain("✓ Destination");
    const water = cardButton(second, "☐ Water");
    const selected = (await click(water)).card?.data;
    expect((await click(water)).card?.data).toEqual(selected);
    const two = (await click(cardButton(selected, "☐ Food"))).card?.data;
    const three = (await click(cardButton(two, "☐ Book"))).card?.data;
    const finalDraft = (await click(cardButton(three, "☑ Book"))).card?.data;
    expect(decide).not.toHaveBeenCalled();

    const completed = await click(cardButton(finalDraft, "确认选择 / Confirm selection"));
    expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      approvalId: questionCard.approvalId, decision: "allow", answers: { "Where?": "Home", "What to bring?": "Water, Food" },
    }));
    expect(completed.toast?.i18n?.zh_cn).toBe("已提交答案");
    expect(completed.card?.data.elements).not.toContainEqual(expect.objectContaining({ tag: "action" }));
  });

  it("can skip a question that requires a typed answer", async () => {
    const decide = vi.fn(async (_event: ImApprovalDecisionEvent) => ({ ok: true }));
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test", appSecret: "secret", onApprovalDecision: decide,
      fetchImpl: async () => jsonResponse({ code: 0, tenant_access_token: "tt_1", data: { message_id: "om_skip" } }),
    });
    const request = { ...questionCard, questions: [{ question: "What name?", multiSelect: false, options: [] }] };
    const initial = adapter.buildApprovalCardPayload(request);
    expect(JSON.stringify(initial)).toContain("Enter your answer in haoAgent");
    await adapter.sendApprovalCard("oc_questions", request);
    const response = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_questions", open_message_id: "om_skip" },
      action: { value: cardButton(initial, "跳过 / Skip") },
    });
    expect(decide).toHaveBeenCalledExactlyOnceWith({
      platform: "feishu", accountId: "feishu_default", externalId: "oc_questions", approvalId: request.approvalId,
      decision: "deny", messageId: "om_skip",
    });
    expect(response.toast?.i18n?.en_us).toBe("Question skipped");
  });

  it("sends interactive approval cards and updates cards via PATCH preserving summary", async () => {
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "sec_test",
      enableWs: false,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "tt_1", expire: 3600 });
        }
        calls.push({
          url: u,
          method: init?.method ?? "GET",
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return jsonResponse({ code: 0, data: { message_id: "om_card_1" } });
      },
    });

    const sent = await adapter.sendApprovalCard("oc_1", {
      approvalId: "apr_42",
      summary: "Run rm -rf build/",
      danger: true,
    });
    expect(sent).toEqual({ messageId: "om_card_1" });
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body.msg_type).toBe("interactive");
    expect(calls[0].body.receive_id).toBe("oc_1");

    const card = JSON.parse(String(calls[0].body.content)) as {
      config: { update_multi: boolean };
      header: { template: string; title: { content: string } };
      elements: Array<{ tag: string; content?: string; actions?: Array<{ value: unknown }> }>;
    };
    expect(card.config.update_multi).toBe(true);
    expect(card.header.template).toBe("red");
    expect(card.elements[0].content).toContain("Run rm -rf build/");
    expect(card.elements[1].tag).toBe("action");
    expect(card.elements[1].actions?.map((a) => a.value)).toEqual([
      { approvalId: "apr_42", decision: "allow" },
      { approvalId: "apr_42", decision: "deny" },
    ]);

    await adapter.editMessage("oc_1", "om_card_1", "[Approval allowed]");
    expect(calls[1].method).toBe("PATCH");
    expect(calls[1].url).toContain("/om_card_1");
    const updatedCard = JSON.parse(String(calls[1].body.content)) as {
      config: { update_multi: boolean };
      header: { template: string };
      elements: Array<{ tag: string; content?: string; elements?: Array<{ content: string }> }>;
    };
    expect(updatedCard.config.update_multi).toBe(true);
    expect(updatedCard.header.template).toBe("green");
    expect(updatedCard.elements[0].content).toBe("Run rm -rf build/");
    expect(updatedCard.elements[1].tag).toBe("note");
    expect(updatedCard.elements[1].elements?.[0].content).toContain("Approved");
  });

  it("handles card.action.trigger callbacks for object/string payloads, resolved, and invalid cases", async () => {
    const decisions: ImApprovalDecisionEvent[] = [];
    let nextOutcome: { ok: boolean; message?: string } = { ok: true, message: "Approved" };

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "super-secret-value",
      enableWs: false,
      onApprovalDecision: async (ev) => {
        decisions.push(ev);
        return nextOutcome;
      },
    });

    // Invalid payload
    const invalidRes = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_1", open_message_id: "om_1" },
      action: { value: { approvalId: "apr_1", decision: "maybe" } },
    });
    expect(invalidRes.toast?.type).toBe("error");
    expect(invalidRes.card).toBeUndefined();
    expect(decisions).toHaveLength(0);

    // Valid object payload
    const okRes = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_1", open_message_id: "om_1" },
      operator: { open_id: "ou_1", name: "Alice" },
      action: { value: { approvalId: "apr_1", decision: "allow" } },
    });
    expect(okRes.toast?.type).toBe("success");
    expect(okRes.card?.type).toBe("raw");
    expect(decisions[0]).toEqual({
      platform: "feishu",
      accountId: "feishu_default",
      externalId: "oc_1",
      approvalId: "apr_1",
      decision: "allow",
      messageId: "om_1",
      senderId: "ou_1",
      senderName: "Alice",
    });

    // Valid JSON string payload + already resolved
    nextOutcome = { ok: false, message: "Already resolved" };
    const resolvedRes = await adapter.processCardActionEvent({
      open_chat_id: "oc_1",
      open_message_id: "om_2",
      action: { value: JSON.stringify({ approvalId: "apr_2", decision: "deny" }) },
    });
    expect(resolvedRes.toast?.type).toBe("warning");
    expect(resolvedRes.card?.type).toBe("raw");

    // Unmapped chat leaves card untouched
    nextOutcome = { ok: false, message: "Unmapped chat" };
    const unmappedRes = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_999" },
      action: { value: { approvalId: "apr_3", decision: "allow" } },
    });
    expect(unmappedRes.toast?.type).toBe("warning");
    expect(unmappedRes.card).toBeUndefined();

    // Thrown error is redacted
    const throwingAdapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "super-secret-value",
      enableWs: false,
      onApprovalDecision: async () => {
        throw new Error("boom with super-secret-value");
      },
    });
    const errRes = await throwingAdapter.processCardActionEvent({
      context: { open_chat_id: "oc_1" },
      action: { value: { approvalId: "apr_4", decision: "allow" } },
    });
    expect(errRes.toast?.type).toBe("error");
    expect(errRes.toast?.content).not.toContain("super-secret-value");
    expect(errRes.toast?.content).toContain("[REDACTED]");
    expect(throwingAdapter.getLastError()).toBeUndefined();
  });

  it("paginates listChats (capped at 5 pages) and merges discovered p2p chats", async () => {
    let chatApiCalls = 0;
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "sec_test",
      enableWs: false,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "tt_1", expire: 3600 });
        }
        chatApiCalls++;
        return jsonResponse({
          code: 0,
          data: {
            items: [{ chat_id: `oc_g${chatApiCalls}`, name: `Group ${chatApiCalls}` }],
            has_more: true,
            page_token: `tok_${chatApiCalls}`,
          },
        });
      },
    });

    await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_p2p",
        chat_id: "oc_p2p_dm",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hi" }),
      },
    });

    const chats = await adapter.listChats();
    expect(chatApiCalls).toBe(5);
    expect(chats.some((c) => c.chatId === "oc_p2p_dm" && c.kind === "p2p" && c.discovered)).toBe(true);
    expect(chats.some((c) => c.chatId === "oc_g1" && c.kind === "group" && c.name === "Group 1")).toBe(true);
    expect(chats.some((c) => c.chatId === "oc_g5" && c.kind === "group")).toBe(true);
  });

  it("returns discovered chats when listChats API fails and redacts secrets in lastError", async () => {
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "my_secret_xyz",
      enableWs: false,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "my_token_999", expire: 3600 });
        }
        throw new Error("network failed my_secret_xyz my_token_999");
      },
    });

    // Without discovered chats, error is thrown and redacted
    await expect(adapter.listChats()).rejects.toThrow(/\[REDACTED\]/);
    expect(adapter.getLastError()).not.toContain("my_secret_xyz");
    expect(adapter.getLastError()).not.toContain("my_token_999");

    // With discovered chat, still returns it
    await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_dm",
        chat_id: "oc_dm_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "ping" }),
      },
    });
    const chats = await adapter.listChats();
    expect(chats).toHaveLength(1);
    expect(chats[0].chatId).toBe("oc_dm_1");
    expect(chats[0].kind).toBe("p2p");
    expect(adapter.getLastError()).not.toContain("my_secret_xyz");
    expect(adapter.getLastError()).not.toContain("my_token_999");
  });

  it("manages WSClient start/stop lifecycle and redacts WS errors", async () => {
    let capturedOnError: ((err: unknown) => void) | undefined;
    let capturedOnReady: (() => void) | undefined;
    const fakeWs: FeishuWsClientLike = {
      start: vi.fn(async () => {}),
      close: vi.fn(() => {}),
    };

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_test",
      appSecret: "secret_ws_123",
      createWsClient: ({ onError, onReady }) => {
        capturedOnError = onError;
        capturedOnReady = onReady;
        return fakeWs;
      },
    });

    expect(adapter.mode).toBe("bidirectional");
    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    expect(fakeWs.start).toHaveBeenCalledTimes(1);

    capturedOnError?.(new Error("ws dropped secret_ws_123"));
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getLastError()).toContain("[REDACTED]");
    expect(adapter.getLastError()).not.toContain("secret_ws_123");

    // Reconnecting starts a fresh client and clears lastError onReady
    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    capturedOnReady?.();
    expect(adapter.getLastError()).toBeUndefined();

    await adapter.stop();
    expect(adapter.isRunning()).toBe(false);
    expect(fakeWs.close).toHaveBeenCalledWith({ force: true });
  });

  it("propagates custom accountId into inbound and approval decision events", async () => {
    const inbound: ImInboundMessageEvent[] = [];
    const decisions: ImApprovalDecisionEvent[] = [];
    const adapter = new FeishuGatewayAdapter({
      accountId: "fapp_custom_42",
      appId: "cli_custom",
      appSecret: "sec_custom",
      enableWs: false,
      onInboundMessage: (ev) => {
        inbound.push(ev);
      },
      onApprovalDecision: async (ev) => {
        decisions.push(ev);
        return { ok: true, message: "Approved" };
      },
    });
    expect(adapter.accountId).toBe("fapp_custom_42");
    await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_c1",
        chat_id: "oc_shared",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hi bot" }),
      },
    });
    await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_shared", open_message_id: "om_card" },
      action: { value: { approvalId: "apr_c1", decision: "deny" } },
    });
    expect(inbound[0]?.accountId).toBe("fapp_custom_42");
    expect(decisions[0]?.accountId).toBe("fapp_custom_42");
  });

  it("rejects invalid App ID format loudly instead of reporting running=true", async () => {
    const adapter = new FeishuGatewayAdapter({
      appId: "bad_app_id",
      appSecret: "secret_123",
    });

    await expect(adapter.start()).rejects.toThrow(/Invalid Feishu App ID/i);
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getLastError()).toMatch(/Invalid Feishu App ID/i);
  });

  it("marks running=false on terminal WS error, allows reconnect, and ignores stale client callbacks", async () => {
    const callbacks: Array<{ onError: (err: unknown) => void; onReady: () => void; close: ReturnType<typeof vi.fn> }> = [];
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "secret_reconnect_1",
      createWsClient: ({ onError, onReady }) => {
        const close = vi.fn(() => {});
        callbacks.push({ onError, onReady, close });
        return { start: vi.fn(async () => {}), close };
      },
    });

    await adapter.start();
    expect(adapter.isRunning()).toBe(true);

    // Terminal error stops client and marks running=false
    callbacks[0].onError(new Error("fatal secret_reconnect_1"));
    expect(adapter.isRunning()).toBe(false);
    expect(adapter.getLastError()).toContain("[REDACTED]");
    expect(adapter.getLastError()).not.toContain("secret_reconnect_1");
    expect(callbacks[0].close).toHaveBeenCalledWith({ force: true });

    // Reconnect creates a new client
    await adapter.start();
    expect(adapter.isRunning()).toBe(true);
    expect(callbacks).toHaveLength(2);
    expect(adapter.getLastError()).toBeUndefined();

    // Stale callback from first client must not affect second client
    callbacks[0].onError(new Error("stale error"));
    expect(adapter.isRunning()).toBe(true);
    expect(adapter.getLastError()).toBeUndefined();

    // REST token fetch must not clear an active WS error
    const restAdapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_rest_1",
      createWsClient: ({ onError }) => {
        callbacks.push({ onError, onReady: () => {}, close: vi.fn(() => {}) });
        return { start: vi.fn(async () => {}), close: vi.fn(() => {}) };
      },
      fetchImpl: async () => jsonResponse({ code: 0, tenant_access_token: "tt_1", expire: 3600, data: { message_id: "om_1" } }),
    });
    await restAdapter.start();
    callbacks[callbacks.length - 1].onError(new Error("ws fatal"));
    expect(restAdapter.getLastError()).toBe("ws fatal");
    await restAdapter.sendMessage("oc_1", "hi");
    expect(restAdapter.getLastError()).toBe("ws fatal");

    await adapter.stop();
  });

  it("does not pollute lastError on card handler throws or silent chat name lookup failures", async () => {
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "secret_quiet_9",
      enableWs: false,
      onApprovalDecision: async () => {
        throw new Error("AskUserQuestion needs answers secret_quiet_9");
      },
      fetchImpl: async () => {
        throw new Error("token lookup failed secret_quiet_9");
      },
    });

    await adapter.processMessageEvent({
      sender: { sender_type: "user" },
      message: {
        message_id: "om_g_quiet",
        chat_id: "oc_g_quiet",
        chat_type: "group",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.getLastError()).toBeUndefined();

    const cardRes = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_g_quiet" },
      action: { value: { approvalId: "apr_q", decision: "allow" } },
    });
    expect(cardRes.toast?.type).toBe("error");
    expect(cardRes.toast?.content).not.toContain("secret_quiet_9");
    expect(cardRes.toast?.content).toContain("[REDACTED]");
    expect(adapter.getLastError()).toBeUndefined();
  });

  it("renders distinct zh_cn toast for expired approvals", async () => {
    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_test",
      enableWs: false,
      onApprovalDecision: async () => ({ ok: false, message: "Expired" }),
    });

    const res = await adapter.processCardActionEvent({
      context: { open_chat_id: "oc_1", open_message_id: "om_exp" },
      action: { value: { approvalId: "apr_exp", decision: "allow" } },
    });
    expect(res.toast?.type).toBe("warning");
    expect(res.toast?.i18n?.zh_cn).toBe("该审批已过期");
    expect(res.card?.type).toBe("raw");
  });

  it("maps file extensions to Feishu file_type and identifies raster bitmap images only", () => {
    expect(resolveFeishuFileType("voice.opus")).toBe("opus");
    expect(resolveFeishuFileType("clip.MP4")).toBe("mp4");
    expect(resolveFeishuFileType("report.pdf")).toBe("pdf");
    expect(resolveFeishuFileType("a.doc")).toBe("doc");
    expect(resolveFeishuFileType("b.docx")).toBe("doc");
    expect(resolveFeishuFileType("c.xls")).toBe("xls");
    expect(resolveFeishuFileType("d.xlsx")).toBe("xls");
    expect(resolveFeishuFileType("e.ppt")).toBe("ppt");
    expect(resolveFeishuFileType("f.pptx")).toBe("ppt");
    expect(resolveFeishuFileType("notes.txt")).toBe("stream");
    expect(resolveFeishuFileType("archive.tar.gz")).toBe("stream");
    expect(resolveFeishuFileType("noext")).toBe("stream");

    expect(isFeishuBitmapImage("shot.png", "image/png")).toBe(true);
    expect(isFeishuBitmapImage("photo.JPG")).toBe(true);
    expect(isFeishuBitmapImage("photo.jpeg")).toBe(true);
    expect(isFeishuBitmapImage("anim.gif")).toBe(true);
    expect(isFeishuBitmapImage("pic.webp")).toBe(true);
    expect(isFeishuBitmapImage("raw.bmp")).toBe(true);
    expect(isFeishuBitmapImage("blob", "image/png")).toBe(true);
    expect(isFeishuBitmapImage("diagram.svg", "image/svg+xml")).toBe(false);
    expect(isFeishuBitmapImage("diagram.svg", "image/png")).toBe(false);
    expect(isFeishuBitmapImage("doc.pdf", "application/pdf")).toBe(false);
  });

  it("uploads files and images with multipart FormData and sends file/image messages", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const urlStr = String(url);
      calls.push({ url: urlStr, init });
      if (urlStr.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_outbound_1", expire: 7200 });
      }
      if (urlStr.endsWith("/open-apis/im/v1/files")) {
        return jsonResponse({ code: 0, data: { file_key: "file_v3_abc" } });
      }
      if (urlStr.endsWith("/open-apis/im/v1/images")) {
        return jsonResponse({ code: 0, data: { image_key: "img_v3_xyz" } });
      }
      return jsonResponse({ code: 0, data: { message_id: `om_${calls.length}` } });
    });

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_outbound_1",
      fetchImpl,
      enableWs: false,
    });

    const fileRes = await adapter.sendAttachment(
      "oc_chat_1",
      {
        name: "summary.pdf",
        mimeType: "application/pdf",
        bytes: Buffer.from("%PDF-1.4 hello"),
        kind: "file",
      },
      { idempotencyKey: "idem_file_1" }
    );
    expect(fileRes).toEqual({
      messageId: "om_3",
      msgType: "file",
      fileKey: "file_v3_abc",
    });

    const fileUploadCall = calls[1];
    expect(fileUploadCall.url).toBe("https://open.feishu.cn/open-apis/im/v1/files");
    expect((fileUploadCall.init?.headers as Record<string, string>).Authorization).toBe("Bearer tok_outbound_1");
    expect(fileUploadCall.init?.body).toBeInstanceOf(FormData);
    const fileForm = fileUploadCall.init?.body as FormData;
    expect(fileForm.get("file_type")).toBe("pdf");
    expect(fileForm.get("file_name")).toBe("summary.pdf");
    const uploadedFile = fileForm.get("file") as File;
    expect(await uploadedFile.text()).toBe("%PDF-1.4 hello");

    expect(JSON.parse(String(calls[2].init?.body))).toEqual({
      receive_id: "oc_chat_1",
      msg_type: "file",
      content: JSON.stringify({ file_key: "file_v3_abc" }),
      uuid: "idem_file_1",
    });

    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imgRes = await adapter.sendAttachment(
      "oc_chat_1",
      {
        name: "chart.png",
        mimeType: "image/png",
        bytes: imgBytes,
        kind: "image",
      },
      { idempotencyKey: "idem_img_1" }
    );
    expect(imgRes).toEqual({
      messageId: "om_5",
      msgType: "image",
      imageKey: "img_v3_xyz",
    });

    const imgUploadCall = calls[3];
    expect(imgUploadCall.url).toBe("https://open.feishu.cn/open-apis/im/v1/images");
    expect((imgUploadCall.init?.headers as Record<string, string>).Authorization).toBe("Bearer tok_outbound_1");
    const imgForm = imgUploadCall.init?.body as FormData;
    expect(imgForm.get("image_type")).toBe("message");
    expect((imgForm.get("image") as File).size).toBe(imgBytes.byteLength);

    expect(JSON.parse(String(calls[4].init?.body))).toEqual({
      receive_id: "oc_chat_1",
      msg_type: "image",
      content: JSON.stringify({ image_key: "img_v3_xyz" }),
      uuid: "idem_img_1",
    });
  });

  it("sends SVG images as file messages and reads local files read-only", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-feishu-out-"));
    const svgPath = path.join(tmpDir, "arch.svg");
    fs.writeFileSync(svgPath, "<svg xmlns='http://www.w3.org/2000/svg'></svg>");

    try {
      const urls: string[] = [];
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
        const u = String(url);
        urls.push(u);
        if (u.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "tok_svg", expire: 7200 });
        }
        if (u.endsWith("/open-apis/im/v1/files")) {
          const form = init?.body as FormData;
          expect(form.get("file_type")).toBe("stream");
          expect(form.get("file_name")).toBe("arch.svg");
          return jsonResponse({ code: 0, data: { file_key: "file_svg_1" } });
        }
        return jsonResponse({ code: 0, data: { message_id: "om_svg_1" } });
      });

      const adapter = new FeishuGatewayAdapter({
        appId: "cli_0123456789abcdef",
        appSecret: "sec_svg",
        fetchImpl,
        enableWs: false,
      });

      const res = await adapter.sendAttachment("oc_svg", {
        name: "arch.svg",
        mimeType: "image/svg+xml",
        filePath: svgPath,
        kind: "image",
      });
      expect(res).toEqual({
        messageId: "om_svg_1",
        msgType: "file",
        fileKey: "file_svg_1",
      });
      expect(urls.some((u) => u.endsWith("/im/v1/images"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces outbound size limits, downgrades oversized images within file limit, and rejects empty files", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_lim", expire: 7200 });
      }
      if (u.endsWith("/open-apis/im/v1/files")) {
        return jsonResponse({ code: 0, data: { file_key: "file_big_img" } });
      }
      return jsonResponse({ code: 0, data: { message_id: "om_lim" } });
    });

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_lim",
      fetchImpl,
      enableWs: false,
      maxOutboundImageBytes: 10,
      maxOutboundFileBytes: 25,
    });

    await expect(
      adapter.uploadImage({ fileName: "big.png", bytes: Buffer.alloc(11, 1), mimeType: "image/png" })
    ).rejects.toThrow();
    await expect(
      adapter.uploadFile({ fileName: "empty.txt", bytes: Buffer.alloc(0), mimeType: "text/plain" })
    ).rejects.toThrow();
    await expect(
      adapter.sendAttachment("oc_lim", { name: "huge.bin", bytes: Buffer.alloc(30, 1) })
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();

    // Image above image limit (10) but within file limit (25) degrades to file upload.
    const degraded = await adapter.sendAttachment("oc_lim", {
      name: "mid.png",
      mimeType: "image/png",
      bytes: Buffer.alloc(15, 2),
      kind: "image",
    });
    expect(degraded).toEqual({
      messageId: "om_lim",
      msgType: "file",
      fileKey: "file_big_img",
    });
  });

  it("redacts secrets in upload failure errors and honors AbortSignal", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes("tenant_access_token")) {
        return jsonResponse({ code: 0, tenant_access_token: "tok_secret_999", expire: 7200 });
      }
      return jsonResponse(
        { code: 99991672, msg: "no permission sec_upload_777 tok_secret_999" },
        403
      );
    });

    const adapter = new FeishuGatewayAdapter({
      appId: "cli_0123456789abcdef",
      appSecret: "sec_upload_777",
      fetchImpl,
      enableWs: false,
    });

    let caught = "";
    try {
      await adapter.uploadFile({ fileName: "a.txt", bytes: Buffer.from("hi") });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("99991672");
    expect(caught).not.toContain("sec_upload_777");
    expect(caught).not.toContain("tok_secret_999");
    expect(adapter.getLastError()).toContain("[REDACTED]");

    const ac = new AbortController();
    ac.abort(new Error("user cancelled"));
    await expect(
      adapter.sendAttachment("oc_abort", { name: "a.txt", bytes: Buffer.from("hi") }, { signal: ac.signal })
    ).rejects.toThrow("user cancelled");
  });

  it("hides host paths on local read errors and handles non-JSON upload responses", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-feishu-err-"));
    const missingPath = path.join(tmpDir, "private-dir", "secret.pdf");
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return jsonResponse({ code: 0, tenant_access_token: "tok_nonjson", expire: 7200 });
        }
        return new Response("<html>gateway error</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      });

      const adapter = new FeishuGatewayAdapter({
        appId: "cli_0123456789abcdef",
        appSecret: "sec_nonjson",
        fetchImpl,
        enableWs: false,
        getLocale: () => "en-US",
      });

      let readErr = "";
      try {
        await adapter.sendAttachment("oc_missing", { name: "secret.pdf", filePath: missingPath });
      } catch (err) {
        readErr = err instanceof Error ? err.message : String(err);
      }
      expect(readErr).toContain("ENOENT");
      expect(readErr).not.toContain(tmpDir);
      expect(readErr).not.toContain("private-dir");

      await expect(
        adapter.uploadFile({ fileName: "a.txt", bytes: Buffer.from("hi") })
      ).rejects.toThrow("invalid JSON response");
      expect(adapter.getLastError()).toContain("invalid JSON response");

      await expect(
        adapter.uploadImage({ fileName: "a.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) })
      ).rejects.toThrow("invalid JSON response");
      expect(adapter.getLastError()).toContain("invalid JSON response");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
