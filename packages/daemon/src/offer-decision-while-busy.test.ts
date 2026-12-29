import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_METADATA, type RuntimeEvent, type RuntimeHealthInfo } from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "@haoagent/runtime";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { TelegramGatewayAdapter } from "./gateways/telegram-adapter.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 6_000, intervalMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

function registerControlledAdapter(
  daemon: DaemonInstance,
  options: {
    supportsSteer: boolean;
    onFirstTurnStarted?: (botId: string) => void;
    releaseFirstTurn: Promise<void>;
    onSteer?: (prompt: string) => Promise<void>;
    receivedPrompts: string[];
    cancelledCount?: { value: number };
    steeredPrompts?: string[];
  }
): void {
  const adapter: AgentRuntimeAdapter = {
    type: "pi",
    capabilities: RUNTIME_METADATA.pi.capabilities,
    async checkHealth(): Promise<RuntimeHealthInfo> {
      return { type: "pi", displayName: "Controlled Test", available: true };
    },
    async createSession(startOpts: StartSessionOptions): Promise<RuntimeSession> {
      let turnIndex = 0;
      const session: RuntimeSession = {
        id: `ctrl_${startOpts.channelId}_${Date.now()}`,
        externalSessionId: `ext_${startOpts.channelId}`,
        async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
          turnIndex += 1;
          options.receivedPrompts.push(prompt);
          yield { type: "session_ready", externalSessionId: `ext_${startOpts.channelId}` };
          if (prompt.includes("FIRST_HOLD_TURN")) {
            yield { type: "text_delta", text: `First turn started (${turnIndex})` };
            options.onFirstTurnStarted?.(startOpts.channelId);
            await options.releaseFirstTurn;
            yield { type: "text_delta", text: " - completed" };
            yield {
              type: "turn_complete",
              stopReason: "end_turn",
              finalText: `First turn started (${turnIndex}) - completed`,
            };
            return;
          }
          const offerIdMatch = prompt.match(/ofr_[a-z0-9_]+/g)?.join(",") ?? "";
          const reply = `Follow-up reply: ${offerIdMatch || prompt.slice(0, 120)}`;
          yield { type: "text_delta", text: reply };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: reply };
        },
        async resolveApproval(): Promise<void> {},
        async cancelTurn(): Promise<void> {
          if (options.cancelledCount) options.cancelledCount.value += 1;
        },
        async close(): Promise<void> {},
      };
      if (options.supportsSteer) {
        session.steerTurn = async (prompt: string) => {
          if (options.onSteer) await options.onSteer(prompt);
          options.steeredPrompts?.push(prompt);
        };
      }
      return session;
    },
  };
  daemon.runtimeManager.register(adapter);
}

describe("Offer decision delivery while bot is busy", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-offer-busy-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: ":memory:",
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("steers offer decisions into an active native-steerable DM turn without cancelling it", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "offer-steer-bot",
      name: "OfferSteerBot",
      role: "Test",
      persona: "Test",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "[SLOW_TURN] 长任务运行中",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine.listMessages(channelId).some((m) => m.senderType === "bot" && m.status === "streaming" && m.content.length > 0)
    );

    const offer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "human_decision",
      title: "部署确认",
      summary: "是否立即发布？",
      payload: { options: ["发布", "延后"] },
    });

    const resolved = engine.decideOffer(offer.id, { decision: "accept", selectedOption: "发布", note: "go ahead" }, "desktop");
    expect(resolved.status).toBe("accepted");

    await waitUntil(() => {
      const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
      return botMsgs.length >= 1 && botMsgs.every((m) => m.status === "done");
    });

    const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
    expect(botMsgs).toHaveLength(1);
    expect(botMsgs[0].status).toBe("done");
    const steeringBlocks = (botMsgs[0].blocks ?? []).filter((b) => b.type === "steering" && b.content.includes(offer.id));
    expect(steeringBlocks).toHaveLength(1);
    expect(botMsgs[0].content).toContain("【插话响应】");
  });

  it("queues reject decision in DM when runtime lacks steerTurn and delivers exactly once after current turn", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    const cancelledCount = { value: 0 };
    registerControlledAdapter(daemon, {
      supportsSteer: false,
      releaseFirstTurn: release.promise,
      receivedPrompts,
      cancelledCount,
    });

    const bot = daemon.botRegistry.createBot({
      id: "offer-no-steer",
      name: "OfferNoSteer",
      role: "Test",
      persona: "Test",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "FIRST_HOLD_TURN",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine.listMessages(channelId).some((m) => m.senderType === "bot" && m.status === "streaming" && m.content.includes("First turn"))
    );

    const offer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "hook_change",
      title: "变更 Hook",
      summary: "添加测试 Hook",
      payload: {},
    });

    const resolved = engine.decideOffer(offer.id, { decision: "reject", note: "先不加" }, "desktop");
    expect(resolved.status).toBe("rejected");
    // While first turn is still running, it must not be cancelled or duplicated.
    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(0);

    release.resolve();

    await waitUntil(() => {
      const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
      return botMsgs.length === 2 && botMsgs.every((m) => m.status === "done");
    });

    const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
    expect(botMsgs[0].status).toBe("done");
    expect(botMsgs[1].status).toBe("done");
    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(1);
    expect(botMsgs[1].content).toContain(offer.id);
    // Offer decision must not leak into user-facing channelQueues.
    expect(engine.listChannelQueue(channelId)).toHaveLength(0);
  });

  it("falls back to queued delivery exactly once when steerTurn throws, even if turn ends during fallback", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    const steeredPrompts: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    registerControlledAdapter(daemon, {
      supportsSteer: true,
      releaseFirstTurn: release.promise,
      receivedPrompts,
      steeredPrompts,
      onSteer: async () => {
        // Release the turn as steer fails to exercise the race between turn end and fallback enqueue.
        release.resolve();
        throw new Error("steer rejected by runtime");
      },
    });

    const bot = daemon.botRegistry.createBot({
      id: "offer-steer-fail",
      name: "OfferSteerFail",
      role: "Test",
      persona: "Test",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "FIRST_HOLD_TURN",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine.listMessages(channelId).some((m) => m.senderType === "bot" && m.status === "streaming" && m.content.includes("First turn"))
    );

    const offer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "create_bot",
      title: "创建新助手",
      summary: "创建审查助手",
      payload: { name: "Reviewer", role: "Review", persona: "Review", runtimeType: "mock" },
    });

    engine.decideOffer(offer.id, { decision: "accept" }, "desktop");

    await waitUntil(() => receivedPrompts.filter((p) => p.includes(offer.id)).length === 1);
    await waitUntil(() => {
      const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
      return botMsgs.length === 2 && botMsgs.every((m) => m.status === "done");
    });

    expect(steeredPrompts).toHaveLength(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("queues offer decision in group chat during reserveGroupReplies without cancelling", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    const cancelledCount = { value: 0 };
    registerControlledAdapter(daemon, {
      supportsSteer: true,
      releaseFirstTurn: release.promise,
      receivedPrompts,
      cancelledCount,
    });

    const botA = daemon.botRegistry.createBot({
      id: "grp-offer-a",
      name: "BotA",
      role: "Lead",
      persona: "Lead",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: true,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const botB = daemon.botRegistry.createBot({
      id: "grp-offer-b",
      name: "BotB",
      role: "Helper",
      persona: "Helper",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "Offer Group",
      masterBotId: botA.id,
      memberBotIds: [botA.id, botB.id],
      workspaceRoot: tmpDir,
      maxHops: 4,
    });
    const engine = daemon.collabEngine;

    // Trigger parallel group reply (reserveGroupReplies)
    await engine.handleUserMessage(group.id, {
      content: "FIRST_HOLD_TURN @BotA @BotB",
      mentions: [botA.id, botB.id],
      groupReply: { mode: "parallel" },
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine.listMessages(group.id).filter((m) => m.senderType === "bot" && m.status === "streaming").length === 2
    );

    const offer = daemon.offerHub.createOffer({
      channelId: group.id,
      botId: botA.id,
      kind: "human_decision",
      title: "群方案决策",
      summary: "选方案",
      payload: { options: ["A", "B"] },
    });

    // Also queue a normal user message while group is busy to verify both drain cleanly.
    const queuedUser = await engine.handleUserMessage(group.id, {
      content: "排队的用户追问 @BotA",
      mentions: [botA.id],
      attachments: [],
      sourceGateway: "desktop",
      mode: "queue",
    });
    expect(queuedUser.queued).toBe(true);

    engine.decideOffer(offer.id, { decision: "accept", selectedOption: "A" }, "desktop");
    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(0);

    release.resolve();

    await waitUntil(() =>
      receivedPrompts.some((p) => p.includes(offer.id)) &&
      receivedPrompts.some((p) => p.includes("排队的用户追问")) &&
      engine.listMessages(group.id).filter((m) => m.senderType === "bot").every((m) => m.status === "done")
    );

    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(1);
    expect(receivedPrompts.filter((p) => p.includes("排队的用户追问"))).toHaveLength(1);
    const offerFollowUp = engine.listMessages(group.id).find((m) => m.senderType === "bot" && m.content.includes(offer.id));
    expect(offerFollowUp?.senderBotId).toBe(botA.id);
    expect(offerFollowUp?.status).toBe("done");
    expect(engine.listChannelQueue(group.id)).toHaveLength(0);
  });

  it("queues offer decision in group chat during a single-bot active turn without cancelling", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    const cancelledCount = { value: 0 };
    registerControlledAdapter(daemon, {
      supportsSteer: true,
      releaseFirstTurn: release.promise,
      receivedPrompts,
      cancelledCount,
    });

    const botA = daemon.botRegistry.createBot({
      id: "grp-single-a",
      name: "BotSingleA",
      role: "Lead",
      persona: "Lead",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: true,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const botB = daemon.botRegistry.createBot({
      id: "grp-single-b",
      name: "BotSingleB",
      role: "Helper",
      persona: "Helper",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "Single Turn Group",
      masterBotId: botA.id,
      memberBotIds: [botA.id, botB.id],
      workspaceRoot: tmpDir,
      maxHops: 4,
    });
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(group.id, {
      content: "FIRST_HOLD_TURN @BotSingleA",
      mentions: [botA.id],
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine.listMessages(group.id).some((m) => m.senderType === "bot" && m.senderBotId === botA.id && m.status === "streaming")
    );

    const offer = daemon.offerHub.createOffer({
      channelId: group.id,
      botId: botA.id,
      kind: "human_decision",
      title: "单 Bot 群决策",
      payload: {},
    });

    engine.decideOffer(offer.id, { decision: "reject", note: "稍后再说" }, "desktop");
    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(0);

    release.resolve();

    await waitUntil(() =>
      receivedPrompts.some((p) => p.includes(offer.id)) &&
      engine.listMessages(group.id).filter((m) => m.senderType === "bot").every((m) => m.status === "done")
    );

    expect(cancelledCount.value).toBe(0);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(1);
    const offerFollowUp = engine.listMessages(group.id).find((m) => m.senderType === "bot" && m.content.includes(offer.id));
    expect(offerFollowUp?.senderBotId).toBe(botA.id);
    expect(offerFollowUp?.status).toBe("done");
    expect(engine.listChannelQueue(group.id)).toHaveLength(0);
  });

  it("delivers offer decisions triggered from Feishu and Telegram while bot is busy", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    registerControlledAdapter(daemon, {
      supportsSteer: false,
      releaseFirstTurn: release.promise,
      receivedPrompts,
    });

    vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockResolvedValue();
    vi.spyOn(TelegramGatewayAdapter.prototype, "start").mockResolvedValue();
    const feishuSends: Array<{ id: string; action: string }> = [];
    const telegramSends: Array<{ id: number; action: string }> = [];
    const fetchLocal = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "open.feishu.cn") {
        if (url.pathname.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "test-token" });
        if (init?.method === "PATCH") return Response.json({ code: 0 });
        const body = JSON.parse(String(init?.body));
        const id = `om_busy_${feishuSends.length + 1}`;
        if (body.msg_type === "interactive") {
          const card = JSON.parse(body.content);
          const acceptAction = card.elements.flatMap((el: { actions?: Array<{ value: { offerAction: string } }> }) => el.actions ?? [])[0].value.offerAction;
          feishuSends.push({ id, action: acceptAction });
        }
        return Response.json({ code: 0, data: { message_id: id } });
      }
      if (url.hostname === "api.telegram.org") {
        if (url.pathname.endsWith("/sendMessage")) {
          const body = JSON.parse(String(init?.body));
          const id = 200 + telegramSends.length;
          if (body.reply_markup?.inline_keyboard) {
            const rejectAction = body.reply_markup.inline_keyboard.flat()[1].callback_data;
            telegramSends.push({ id, action: rejectAction });
          }
          return Response.json({ ok: true, result: { message_id: id } });
        }
        return Response.json({ ok: true });
      }
      return fetchLocal(input, init);
    });

    const bot = daemon.botRegistry.createBot({
      id: "im-busy-bot",
      name: "ImBusyBot",
      role: "Test",
      persona: "Test",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${daemon.sshDesktop.control}` },
      body: JSON.stringify({
        imGateways: {
          feishuApps: { upsert: [{ id: "fapp_busy", enabled: true, appId: "cli_0123456789abcdef", appSecret: "fake-secret" }] },
          telegram: { enabled: true, botToken: "fake-tg-token" },
          notifyOnBotReply: false,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    await vi.waitFor(() => expect(daemon.imGatewayManager.getAdapter("feishu", "fapp_busy")).toBeInstanceOf(FeishuGatewayAdapter));
    daemon.imGatewayManager.bindChannel("feishu", "oc_busy_chat", bot.id, channelId, "fapp_busy");
    daemon.imGatewayManager.bindChannel("telegram", "-100123456:1", bot.id, channelId);

    const feishuOffer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "human_decision",
      title: "Feishu decision",
      payload: {},
    });
    const tgOffer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "human_decision",
      title: "Telegram decision",
      payload: {},
    });
    await vi.waitFor(() => {
      expect(feishuSends).toHaveLength(2);
      expect(telegramSends).toHaveLength(2);
    });

    await daemon.collabEngine.handleUserMessage(channelId, {
      content: "FIRST_HOLD_TURN",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });
    await waitUntil(() =>
      daemon.collabEngine.listMessages(channelId).some((m) => m.senderType === "bot" && m.status === "streaming" && m.content.includes("First turn"))
    );

    const feishu = daemon.imGatewayManager.getAdapter("feishu", "fapp_busy") as FeishuGatewayAdapter;
    const feishuReply = await feishu.processCardActionEvent({
      context: { open_chat_id: "oc_busy_chat", open_message_id: feishuSends[0].id },
      action: { value: { offerAction: feishuSends[0].action } },
      operator: { open_id: "ou_test" },
    });
    expect(feishuReply.toast?.type).toBe("success");

    const telegram = daemon.imGatewayManager.getAdapter("telegram") as TelegramGatewayAdapter;
    await telegram.processUpdate({
      update_id: 1,
      callback_query: {
        id: "cb_busy_1",
        data: telegramSends[1].action,
        from: { id: 42 },
        message: { message_id: telegramSends[1].id, chat: { id: -100123456 }, message_thread_id: 1 },
      },
    });

    expect(daemon.offerHub.getOffer(feishuOffer.id)?.status).toBe("accepted");
    expect(daemon.offerHub.getOffer(tgOffer.id)?.status).toBe("rejected");

    release.resolve();

    await waitUntil(() =>
      receivedPrompts.filter((p) => p.includes(feishuOffer.id)).length === 1 &&
      receivedPrompts.filter((p) => p.includes(tgOffer.id)).length === 1
    );
    expect(receivedPrompts.filter((p) => p.includes(feishuOffer.id))).toHaveLength(1);
    expect(receivedPrompts.filter((p) => p.includes(tgOffer.id))).toHaveLength(1);
  });

  it("deduplicates repeated wakeBotForOfferDecision calls and logs unexpected runBotTurn errors", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "offer-dedup-bot",
      name: "OfferDedupBot",
      role: "Test",
      persona: "Test",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const runSpy = vi.spyOn(engine, "runBotTurn").mockRejectedValueOnce(new Error("boom wake failed"));

    const offer = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "human_decision",
      title: "Error log test",
      payload: {},
    });

    engine.decideOffer(offer.id, { decision: "accept" }, "desktop");
    await waitUntil(() => errorSpy.mock.calls.length > 0);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("[offer]"),
      expect.objectContaining({ offerId: offer.id })
    );

    // Calling wakeBotForOfferDecision twice on a fresh offer delivers strictly once.
    const offer2 = daemon.offerHub.createOffer({
      channelId,
      botId: bot.id,
      kind: "human_decision",
      title: "Dedup test",
      payload: {},
    });
    const resolved2 = daemon.offerHub.resolveOffer(offer2.id, { status: "accepted", decisionNote: "ok", result: {} });
    runSpy.mockClear();
    runSpy.mockResolvedValue({
      message: {
        id: "m1",
        channelId,
        traceId: "t1",
        parentMessageId: null,
        senderType: "bot",
        senderBotId: bot.id,
        targetBotId: null,
        hopDepth: 0,
        content: "NO_REPLY",
        thought: "",
        toolCalls: [],
        attachments: [],
        status: "done",
        sourceGateway: "api",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      finalText: "NO_REPLY",
      suppressed: true,
    });
    (engine as unknown as { wakeBotForOfferDecision: (o: typeof resolved2, s?: string) => void }).wakeBotForOfferDecision(resolved2, "desktop");
    (engine as unknown as { wakeBotForOfferDecision: (o: typeof resolved2, s?: string) => void }).wakeBotForOfferDecision(resolved2, "desktop");
    await new Promise((r) => setTimeout(r, 30));
    expect(runSpy).toHaveBeenCalledTimes(1);
  });
});
