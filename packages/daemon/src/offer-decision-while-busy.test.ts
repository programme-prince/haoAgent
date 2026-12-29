import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_METADATA, type RuntimeEvent, type RuntimeHealthInfo } from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "@haoagent/runtime";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { TelegramGatewayAdapter } from "./gateways/telegram-adapter.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 6_000,
  intervalMs = 15,
  label?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(label ? `Timed out waiting for condition: ${label()}` : "Timed out waiting for condition");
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
    expect(steeringBlocks[0].content).not.toContain("NO_REPLY");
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

  it("delivers multiple queued offer decisions in FIFO order strictly once", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    registerControlledAdapter(daemon, {
      supportsSteer: false,
      releaseFirstTurn: release.promise,
      receivedPrompts,
    });

    const bot = daemon.botRegistry.createBot({
      id: "offer-fifo-bot",
      name: "OfferFifoBot",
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

    const first = daemon.offerHub.createOffer({ channelId, botId: bot.id, kind: "human_decision", title: "First", payload: {} });
    const second = daemon.offerHub.createOffer({ channelId, botId: bot.id, kind: "human_decision", title: "Second", payload: {} });
    engine.decideOffer(first.id, { decision: "accept" }, "desktop");
    engine.decideOffer(second.id, { decision: "reject", note: "nope" }, "desktop");

    release.resolve();

    await waitUntil(() =>
      receivedPrompts.some((p) => p.includes(first.id)) &&
      receivedPrompts.some((p) => p.includes(second.id)) &&
      engine.listMessages(channelId).filter((m) => m.senderType === "bot").length === 3 &&
      engine.listMessages(channelId).filter((m) => m.senderType === "bot").every((m) => m.status === "done")
    );

    const followUps = receivedPrompts.slice(1);
    expect(followUps).toHaveLength(2);
    expect(followUps[0]).toContain(first.id);
    expect(followUps[1]).toContain(second.id);
  });

  it("does not double-deliver when post-steerTurn UI bookkeeping throws", async () => {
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
        // Complete turn shortly after steer succeeds to catch any bogus fallback enqueue.
        setTimeout(() => release.resolve(), 10);
      },
    });

    const bot = daemon.botRegistry.createBot({
      id: "offer-post-steer-err",
      name: "OfferPostSteerErr",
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

    const origEmit = daemon.eventBus.emit.bind(daemon.eventBus);
    vi.spyOn(daemon.eventBus, "emit").mockImplementation((ch, tr, ev) => {
      if (ev.type === "message.block") {
        throw new Error("simulated eventBus failure after steerTurn");
      }
      return origEmit(ch, tr, ev);
    });

    const offer = daemon.offerHub.createOffer({ channelId, botId: bot.id, kind: "human_decision", title: "Post steer", payload: {} });
    engine.decideOffer(offer.id, { decision: "accept" }, "desktop");

    await waitUntil(() =>
      steeredPrompts.length === 1 &&
      engine.listMessages(channelId).filter((m) => m.senderType === "bot").every((m) => m.status === "done")
    );
    await new Promise((r) => setTimeout(r, 60));

    expect(steeredPrompts).toHaveLength(1);
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[steer] post-steer bookkeeping failed"),
      expect.objectContaining({ channelId })
    );
  });

  it("keeps another bot's turn completion from dropping a busy bot's queued group offer decision", async () => {
    const releaseA = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];

    const adapter: AgentRuntimeAdapter = {
      type: "pi",
      capabilities: RUNTIME_METADATA.pi.capabilities,
      async checkHealth(): Promise<RuntimeHealthInfo> {
        return { type: "pi", displayName: "Per-Bot Controlled", available: true };
      },
      async createSession(startOpts: StartSessionOptions): Promise<RuntimeSession> {
        return {
          id: `pb_${startOpts.channelId}_${Math.random()}`,
          externalSessionId: `ext_${startOpts.channelId}`,
          async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
            receivedPrompts.push(prompt);
            yield { type: "session_ready", externalSessionId: `ext_${startOpts.channelId}` };
            if (startOpts.botId === "grp-ind-a" && prompt.includes("HOLD_A") && !prompt.includes("ofr_")) {
              yield { type: "text_delta", text: "A running" };
              await releaseA.promise;
              yield { type: "turn_complete", stopReason: "end_turn", finalText: "A done" };
              return;
            }
            if (startOpts.botId === "grp-ind-b" && prompt.includes("HOLD_B") && !prompt.includes("ofr_")) {
              yield { type: "text_delta", text: "B running" };
              await releaseB.promise;
              yield { type: "turn_complete", stopReason: "end_turn", finalText: "B done" };
              return;
            }
            yield { type: "text_delta", text: `ok ${prompt}` };
            yield { type: "turn_complete", stopReason: "end_turn", finalText: `ok ${prompt}` };
          },
          async resolveApproval(): Promise<void> {},
          async cancelTurn(): Promise<void> {},
          async close(): Promise<void> {},
        };
      },
    };
    daemon.runtimeManager.register(adapter);

    const botA = daemon.botRegistry.createBot({ id: "grp-ind-a", name: "IndA", role: "Lead", persona: "Lead", avatar: "", runtimeType: "pi", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const botB = daemon.botRegistry.createBot({ id: "grp-ind-b", name: "IndB", role: "Helper", persona: "Helper", avatar: "", runtimeType: "pi", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const group = daemon.collabEngine.createChannel({ type: "group", name: "Ind Group", masterBotId: botA.id, memberBotIds: [botA.id, botB.id], workspaceRoot: tmpDir, maxHops: 4 });
    const engine = daemon.collabEngine;

    // Launch two independent single-bot turns in the same group.
    await engine.handleUserMessage(group.id, { content: "HOLD_A @IndA", mentions: [botA.id], attachments: [], sourceGateway: "desktop", mode: "normal" });
    await waitUntil(() => engine.listMessages(group.id).some((m) => m.senderBotId === botA.id && m.status === "streaming"));
    await engine.handleUserMessage(group.id, { content: "HOLD_B @IndB", mentions: [botB.id], attachments: [], sourceGateway: "desktop", mode: "normal" });
    await waitUntil(() => engine.listMessages(group.id).some((m) => m.senderBotId === botB.id && m.status === "streaming"));

    const offerA = daemon.offerHub.createOffer({ channelId: group.id, botId: botA.id, kind: "human_decision", title: "For A", payload: {} });
    engine.decideOffer(offerA.id, { decision: "accept" }, "desktop");

    // Bot B finishes while Bot A is still busy; offerA must NOT fire yet or be dropped.
    releaseB.resolve();
    await waitUntil(() => engine.listMessages(group.id).some((m) => m.senderBotId === botB.id && m.status === "done"));
    await new Promise((r) => setTimeout(r, 40));
    expect(receivedPrompts.filter((p) => p.includes(offerA.id))).toHaveLength(0);

    // Once Bot A finishes, offerA must drain exactly once to Bot A.
    releaseA.resolve();
    await waitUntil(() =>
      receivedPrompts.filter((p) => p.includes(offerA.id)).length === 1 &&
      engine.listMessages(group.id).filter((m) => m.senderType === "bot").every((m) => m.status === "done")
    );
    expect(receivedPrompts.filter((p) => p.includes(offerA.id))).toHaveLength(1);
    const followUp = engine.listMessages(group.id).find((m) => m.senderType === "bot" && m.content.includes(offerA.id));
    expect(followUp?.senderBotId).toBe(botA.id);
  });

  it("drains queued offer decisions after channel cancellation and clears them on deleteChannel", async () => {
    const release = Promise.withResolvers<void>();
    const receivedPrompts: string[] = [];
    const adapter: AgentRuntimeAdapter = {
      type: "pi",
      capabilities: RUNTIME_METADATA.pi.capabilities,
      async checkHealth(): Promise<RuntimeHealthInfo> {
        return { type: "pi", displayName: "Cancel Controlled", available: true };
      },
      async createSession(startOpts: StartSessionOptions): Promise<RuntimeSession> {
        return {
          id: `cxl_${startOpts.channelId}`,
          externalSessionId: `ext_${startOpts.channelId}`,
          async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
            receivedPrompts.push(prompt);
            yield { type: "session_ready", externalSessionId: `ext_${startOpts.channelId}` };
            if (prompt.includes("FIRST_HOLD_TURN") && !prompt.includes("ofr_")) {
              yield { type: "text_delta", text: "holding" };
              await release.promise;
              yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
              return;
            }
            yield { type: "text_delta", text: `after-cancel ${prompt}` };
            yield { type: "turn_complete", stopReason: "end_turn", finalText: `after-cancel ${prompt}` };
          },
          async resolveApproval(): Promise<void> {},
          async cancelTurn(): Promise<void> {
            release.resolve();
          },
          async close(): Promise<void> {},
        };
      },
    };
    daemon.runtimeManager.register(adapter);

    const bot = daemon.botRegistry.createBot({ id: "offer-cancel-bot", name: "OfferCancelBot", role: "Test", persona: "Test", avatar: "", runtimeType: "pi", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, { content: "FIRST_HOLD_TURN", attachments: [], sourceGateway: "desktop", mode: "normal" });
    await waitUntil(() => engine.listMessages(channelId).some((m) => m.senderType === "bot" && m.status === "streaming"));

    const offer = daemon.offerHub.createOffer({ channelId, botId: bot.id, kind: "human_decision", title: "After cancel", payload: {} });
    engine.decideOffer(offer.id, { decision: "accept" }, "desktop");

    await engine.cancelChannel(channelId);

    await waitUntil(
      () =>
        receivedPrompts.filter((p) => p.includes(offer.id)).length === 1 &&
        engine.listMessages(channelId).filter((m) => m.senderType === "bot").every((m) => m.status !== "streaming"),
      6_000,
      15,
      () =>
        JSON.stringify({
          prompts: receivedPrompts,
          msgs: engine.listMessages(channelId).map((m) => ({ sender: m.senderType, status: m.status, content: m.content.slice(0, 80) })),
        })
    );
    expect(receivedPrompts.filter((p) => p.includes(offer.id))).toHaveLength(1);
    const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
    expect(botMsgs.some((m) => m.status === "cancelled")).toBe(true);
    expect(botMsgs.some((m) => m.status === "done" && m.content.includes(offer.id))).toBe(true);

    // Deleting a channel with a queued offer decision must clear pending state so hasActiveWork() resets.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tempChannel = engine.createChannel({ type: "dm", name: "Temp", masterBotId: bot.id, memberBotIds: [bot.id], workspaceRoot: tmpDir, maxHops: 2 });
    const offer2 = daemon.offerHub.createOffer({ channelId: tempChannel.id, botId: bot.id, kind: "human_decision", title: "Dropped on delete", payload: {} });
    const resolved2 = daemon.offerHub.resolveOffer(offer2.id, { status: "accepted", decisionNote: "ok", result: {} });
    const internal = engine as unknown as {
      pendingOfferDecisions: Map<string, Array<{ offer: typeof resolved2; channelId: string; botId: string; prompt: string; traceId: string; source: "desktop" }>>;
      activeOfferDecisionIds: Set<string>;
    };
    internal.pendingOfferDecisions.set(tempChannel.id, [{ offer: resolved2, channelId: tempChannel.id, botId: bot.id, prompt: "p", traceId: "trc_del", source: "desktop" }]);
    internal.activeOfferDecisionIds.add(offer2.id);
    expect(engine.hasActiveWork()).toBe(true);
    expect(engine.deleteChannel(tempChannel.id)).toBe(true);
    expect(internal.pendingOfferDecisions.has(tempChannel.id)).toBe(false);
    expect(internal.activeOfferDecisionIds.has(offer2.id)).toBe(false);
    expect(engine.hasActiveWork()).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[offer] dropping queued offer decisions (channel deleted)"),
      expect.objectContaining({ channelId: tempChannel.id, count: 1 })
    );
  });

  it("drains offer decisions queued during waitingForInitialization once releaseInitialization runs", async () => {
    const bot = daemon.botRegistry.createBot({ id: "offer-init-bot", name: "OfferInitBot", role: "Test", persona: "Test", avatar: "", runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const runSpy = vi.spyOn(engine, "runBotTurn");
    const initWaitSpy = vi.spyOn(
      engine as unknown as { waitingForInitialization: (id: string) => boolean },
      "waitingForInitialization"
    ).mockReturnValue(true);

    const offer = daemon.offerHub.createOffer({ channelId, botId: bot.id, kind: "human_decision", title: "Wait init", payload: {} });
    engine.decideOffer(offer.id, { decision: "accept" }, "desktop");

    await new Promise((r) => setTimeout(r, 30));
    expect(runSpy).not.toHaveBeenCalled();

    initWaitSpy.mockReturnValue(false);
    engine.releaseInitialization(tmpDir);

    await waitUntil(() => runSpy.mock.calls.length === 1);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy.mock.calls[0][0].prompt).toContain(offer.id);
  });
});
