import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateBotInputSchema, formatMessage, type ImGatewayPreferencesPatch, type OfferKind } from "@haoagent/shared";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { parseImOfferAction, renderImOfferCard } from "./gateways/im-offer-card.js";
import { TelegramGatewayAdapter } from "./gateways/telegram-adapter.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

const ACCOUNT = "fapp_offers";
const FEISHU_CHAT = "oc_offers";
const TG_CHAT = -100987654321;
const TG_TOPIC = 7;

interface FeishuCard {
  header: { title: { content: string } };
  elements: Array<{ tag: string; actions?: Array<{ text: { content: string }; value: { offerAction: string } }> }>;
}

interface TelegramCard {
  chat_id: string;
  message_thread_id: number;
  text: string;
  reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
}

describe("IM proposal cards through the daemon", () => {
  let daemon: DaemonInstance;
  let temp: string;
  let channelId: string;
  let otherChannelId: string;
  let feishuSends: Array<{ chat: string; id: string; card: FeishuCard }>;
  let telegramSends: Array<{ id: number; card: TelegramCard }>;
  let feishuEdits: Array<{ messageId: string; card: FeishuCard }>;
  let telegramEdits: Array<{ message_id: number; text: string; reply_markup: TelegramCard["reply_markup"] }>;
  let callbackAnswers: Array<{ text: string; show_alert: boolean }>;
  let beforeFeishuSend: (() => Promise<void>) | undefined;
  let rejectFeishuEdits: boolean;

  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-im-offer-"));
    feishuSends = [];
    telegramSends = [];
    feishuEdits = [];
    telegramEdits = [];
    callbackAnswers = [];
    rejectFeishuEdits = false;
    beforeFeishuSend = undefined;
    vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockResolvedValue();
    vi.spyOn(TelegramGatewayAdapter.prototype, "start").mockResolvedValue();
    const fetchLocal = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "open.feishu.cn") {
        if (url.pathname.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "test-token" });
        const body = JSON.parse(String(init?.body));
        const card: FeishuCard = JSON.parse(body.content);
        if (init?.method === "PATCH") {
          if (rejectFeishuEdits) return Response.json({ code: 999 }, { status: 503 });
          feishuEdits.push({ messageId: url.pathname.split("/").at(-1)!, card });
          return Response.json({ code: 0 });
        }
        const id = `om_offer_${feishuSends.length + 1}`;
        feishuSends.push({ chat: body.receive_id, id, card });
        await beforeFeishuSend?.();
        return Response.json({ code: 0, data: { message_id: id } });
      }
      if (url.hostname === "api.telegram.org") {
        const body = JSON.parse(String(init?.body));
        if (url.pathname.endsWith("/sendMessage")) {
          const id = 100 + telegramSends.length;
          telegramSends.push({ id, card: body });
          return Response.json({ ok: true, result: { message_id: id } });
        }
        if (url.pathname.endsWith("/editMessageText")) telegramEdits.push(body);
        if (url.pathname.endsWith("/answerCallbackQuery")) callbackAnswers.push(body);
        return Response.json({ ok: true });
      }
      return fetchLocal(input, init);
    });
    daemon = await startDaemonServer({
      port: 0, dataDir: temp, dbPath: ":memory:", seedDefaults: false,
      watchMemoryFiles: false, startAutomationScheduler: false, warmupRuntimes: false,
    });
    for (const id of ["offer_owner", "other_bot"]) {
      daemon.botRegistry.createBot(CreateBotInputSchema.parse({ id, name: id, role: "Test", persona: "Test", runtimeType: "mock" }));
    }
    channelId = "ch_dm_offer_owner";
    otherChannelId = "ch_dm_other_bot";
    await configure({
      feishuApps: { upsert: [{ id: ACCOUNT, enabled: true, appId: "cli_0123456789abcdef", appSecret: "fake-feishu-secret" }] },
      telegram: { enabled: true, botToken: "fake-telegram-token" },
      notifyOnBotReply: false,
    });
    daemon.imGatewayManager.bindChannel("feishu", FEISHU_CHAT, "offer_owner", channelId, ACCOUNT);
    daemon.imGatewayManager.bindChannel("telegram", `${TG_CHAT}:${TG_TOPIC}`, "offer_owner", channelId);
  });

  afterEach(async () => {
    await daemon?.close();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function configure(imGateways: ImGatewayPreferencesPatch) {
    const previous = daemon.imGatewayManager.getAdapter("feishu", ACCOUNT);
    const response = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${daemon.sshDesktop.control}` },
      body: JSON.stringify({ imGateways, uiLocale: "en-US" }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(daemon.imGatewayManager.getAdapter("feishu", ACCOUNT)).toBeInstanceOf(FeishuGatewayAdapter));
    expect(daemon.imGatewayManager.getAdapter("feishu", ACCOUNT)).not.toBe(previous);
  }

  function offer(kind: OfferKind, payload: Record<string, unknown> = {}, channel = channelId) {
    return daemon.offerHub.createOffer({ channelId: channel, botId: "offer_owner", kind, title: "Test proposal", summary: "Test summary", payload });
  }

  async function waitForCopies(id: string, count = 2) {
    await vi.waitFor(() => expect(daemon.imGatewayManager.listSentMessagesForRef("offer", id)).toHaveLength(count));
  }

  function feishuButtons(index = 0) {
    return feishuSends[index].card.elements.flatMap(({ actions }) => actions ?? []);
  }

  function telegramButtons(index = 0) {
    return telegramSends[index].card.reply_markup.inline_keyboard.flat();
  }

  function clickFeishu(data: string, messageId = feishuSends[0].id, chatId = FEISHU_CHAT, accountId = ACCOUNT) {
    const feishu = daemon.imGatewayManager.getAdapter("feishu", accountId) as FeishuGatewayAdapter;
    return feishu.processCardActionEvent({
      context: { open_chat_id: chatId, open_message_id: messageId },
      action: { value: { offerAction: data } }, operator: { open_id: "ou_tester" },
    });
  }

  async function clickTelegram(data: string, messageId = telegramSends[0].id, thread = TG_TOPIC) {
    const telegram = daemon.imGatewayManager.getAdapter("telegram") as TelegramGatewayAdapter;
    await telegram.processUpdate({ update_id: 1, callback_query: {
      id: "cb_test", data, from: { id: 123 }, message: { message_id: messageId, chat: { id: TG_CHAT }, message_thread_id: thread },
    } });
    return callbackAnswers.at(-1);
  }

  function decideOnDesktop(id: string, decision: "accept" | "reject") {
    return fetch(`${daemon.baseUrl}/api/v1/offers/${id}/decide`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision }),
    });
  }

  it("fans out by channel and account, skips unmapped channels and respects the notification toggle", async () => {
    daemon.imGatewayManager.bindChannel("feishu", "oc_offers_copy", "offer_owner", channelId, ACCOUNT);
    offer("create_group", {}, otherChannelId);
    const proposal = offer("create_automation");
    await waitForCopies(proposal.id, 3);
    expect(feishuSends.map(({ chat }) => chat)).toEqual([FEISHU_CHAT, "oc_offers_copy"]);
    expect(feishuSends[0].card.header.title.content).toContain("Create automation");
    expect(telegramSends[0].card).toMatchObject({ chat_id: String(TG_CHAT), message_thread_id: TG_TOPIC, text: expect.stringContaining("Test summary") });
    await configure({ notifyOnApproval: false });
    offer("create_bot");
    await setImmediate();
    expect(feishuSends).toHaveLength(4);
    expect(telegramSends).toHaveLength(2);
    expect((await decideOnDesktop(proposal.id, "reject")).ok).toBe(true);
    await vi.waitFor(() => expect(feishuEdits).toHaveLength(2));
    expect(telegramEdits).toHaveLength(1);
  });

  it.each(["feishu", "telegram"] as const)("runs accept and reject through CollabEngine from %s and updates both copies", async (platform) => {
    const accepted = offer("create_bot", { id: "created_via_im", name: "IM result", runtimeType: "mock" });
    const rejected = offer("create_bot", { id: "rejected_via_im", name: "No creation", runtimeType: "mock" });
    await waitForCopies(accepted.id);
    await waitForCopies(rejected.id);
    if (platform === "feishu") {
      const accept = feishuButtons()[0].value.offerAction;
      const reply = await clickFeishu(accept);
      expect(reply.toast).toMatchObject({ type: "success", i18n: { en_us: "Proposal confirmed.", zh_cn: "提议已确认。" } });
      expect((await clickFeishu(accept)).toast?.content).toBe("This proposal has already been handled.");
      expect((await clickFeishu(feishuButtons(1)[1].value.offerAction, feishuSends[1].id)).toast?.type).toBe("success");
    } else {
      const accept = telegramButtons()[0].callback_data;
      expect(await clickTelegram(accept)).toMatchObject({ text: "Proposal confirmed.", show_alert: false });
      expect(await clickTelegram(accept)).toMatchObject({ text: "This proposal has already been handled.", show_alert: true });
      expect(await clickTelegram(telegramButtons(1)[1].callback_data, telegramSends[1].id)).toMatchObject({ text: "Proposal rejected." });
    }
    expect(daemon.botRegistry.getBot("created_via_im")?.name).toBe("IM result");
    expect(daemon.botRegistry.getBot("rejected_via_im")).toBeNull();
    expect(daemon.offerHub.getOffer(rejected.id)?.status).toBe("rejected");
    await vi.waitFor(() => {
      expect(feishuEdits).toHaveLength(2);
      expect(telegramEdits).toHaveLength(2);
    });
    expect(feishuEdits.every(({ card }) => card.elements.every(({ tag }) => tag !== "action"))).toBe(true);
    expect(telegramEdits.every(({ reply_markup }) => reply_markup.inline_keyboard.length === 0)).toBe(true);
  });

  it("rejects copied, cross-account, cross-topic, rebound and expired buttons", async () => {
    await configure({ feishuApps: { upsert: [{ id: "fapp_other", enabled: true, appId: "cli_ff23456789abcdef", appSecret: "fake-other-secret" }] } });
    const proposal = offer("create_bot");
    await waitForCopies(proposal.id);
    const fsAction = feishuButtons()[0].value.offerAction;
    const tgAction = telegramButtons()[0].callback_data;
    daemon.imGatewayManager.bindChannel("feishu", FEISHU_CHAT, "offer_owner", channelId, "fapp_other");
    const wrongChat = "This proposal card is not available in this chat.";
    expect((await clickFeishu(fsAction, "om_copied")).toast?.content).toBe(wrongChat);
    expect((await clickFeishu(fsAction, feishuSends[0].id, FEISHU_CHAT, "fapp_other")).toast?.content).toBe(wrongChat);
    expect(await clickTelegram(tgAction, telegramSends[0].id, TG_TOPIC + 1)).toMatchObject({ text: wrongChat });
    daemon.imGatewayManager.bindChannel("feishu", FEISHU_CHAT, "other_bot", otherChannelId, ACCOUNT);
    expect((await clickFeishu(fsAction)).toast?.content).toBe(wrongChat);
    daemon.imGatewayManager.bindChannel("feishu", FEISHU_CHAT, "offer_owner", channelId, ACCOUNT);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(proposal.createdAt) + 8 * 24 * 60 * 60_000);
    try {
      const expired = formatMessage("imOffer.feedback.expired", "en-US");
      expect((await clickFeishu(fsAction)).toast?.content).toBe(expired);
      expect(await clickTelegram(tgAction)).toMatchObject({ text: expired });
    } finally {
      now.mockRestore();
    }
    expect(daemon.offerHub.getOffer(proposal.id)?.status).toBe("pending");
  });

  it("submits an original human-decision option and never exposes MCP credentials", async () => {
    const decision = offer("human_decision", { options: ["Ship now", "Wait until tomorrow"] });
    await waitForCopies(decision.id);
    expect(feishuButtons().map(({ text }) => text.content)).toEqual(["Ship now", "Wait until tomorrow", "Reject"]);
    const choice = telegramButtons()[1];
    expect(choice.text).toBe("Wait until tomorrow");
    expect(Buffer.byteLength(choice.callback_data)).toBeLessThanOrEqual(64);
    const forged = choice.callback_data.replace(/:1$/, ":300");
    expect(await clickTelegram(forged)).toMatchObject({ text: formatMessage("imOffer.feedback.invalidChoice", "en-US") });
    await clickTelegram(choice.callback_data);
    expect(daemon.offerHub.getOffer(decision.id)).toMatchObject({ status: "accepted", result: { selectedOption: "Wait until tomorrow" } });

    const proposal = await daemon.collabEngine.proposeAction({ botId: "offer_owner", channelId, traceId: "test", hopDepth: 0, issuedAt: Date.now() }, {
      kind: "add_mcp_server", title: "Configure MCP (private-test-value)", summary: "Auth fake-telegram-token private-test-value",
      payload: { transport: "http", name: "test_mcp", url: "https://example.invalid?key=query-token", headers: { Authorization: "Bearer private-test-value" } },
    });
    await waitForCopies(proposal.id);
    const outbound = JSON.stringify([feishuSends[1], telegramSends[1]]);
    expect(outbound).toContain("Configure MCP");
    expect(outbound).toContain("[REDACTED_SECRET]");
    for (const secret of ["private-test-value", "fake-telegram-token", "query-token", "Authorization"]) {
      expect(outbound).not.toContain(secret);
    }
  });

  it("writes a hook only when a hook_change offer is accepted", async () => {
    const bot = daemon.botRegistry.createBot(CreateBotInputSchema.parse({
      id: "hook_master", name: "Hook master", role: "Test", persona: "Test", runtimeType: "mock", isMaster: true,
    }));
    const group = daemon.collabEngine.createChannel({
      type: "group", name: "Hooks", masterBotId: bot.id, memberBotIds: [bot.id, "offer_owner"], workspaceRoot: "", maxHops: 4,
    });
    const rule = { event: "board.card_moved", command: "node", args: ["notify.js"], timeoutMs: 5000, enabled: true };
    async function call(botId: string, channelId: string, name: string, args: Record<string, unknown>) {
      const token = daemon.tokenRegistry.issue({ channelId, botId, traceId: "hooks", hopDepth: 0 });
      const response = await fetch(`${daemon.baseUrl}/mcp`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const rpc = await response.json();
      return JSON.parse(rpc.result.content[0].text);
    }
    const forbidden = await call("offer_owner", group.id, "create_hook", { scope: "global", rule, bot_id: bot.id, channel_id: group.id });
    expect(forbidden.code).toBe("hooks.permissionDenied");
    expect((await call(bot.id, group.id, "propose_action", {
      kind: "hook_change", title: "Hook", payload: { action: "create", scope: "workspace", workspaceRoot: path.join(temp, "unregistered"), rule },
    })).code).toBe("hooks.workspaceNotRegistered");
    const proposed = await call(bot.id, group.id, "create_hook", { scope: "global", rule });
    expect(proposed).toMatchObject({ pending_confirmation: true, applied: false });
    expect(daemon.userHooksRunner.listStoredHooks()).toHaveLength(0);
    const decide = (id: string, decision: "accept" | "reject", authorization?: string, origin?: string) =>
      fetch(`${daemon.baseUrl}/api/v1/offers/${id}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authorization ? { authorization } : {}), ...(origin ? { origin } : {}) },
        body: JSON.stringify({ decision }),
      });
    const desktop = `Bearer ${daemon.sshDesktop.control}`;
    expect((await decide(proposed.offer_id, "accept")).status).toBe(403);
    expect((await decide(proposed.offer_id, "accept", desktop, "https://untrusted.example")).status).toBe(403);
    expect((await decide(proposed.offer_id, "accept", desktop)).status).toBe(200);
    expect((await decide(proposed.offer_id, "accept", desktop)).status).toBe(409);
    expect(JSON.parse(fs.readFileSync(path.join(temp, "hooks.json"), "utf8"))).toMatchObject({ version: 2, hooks: [{ createdBy: bot.id }] });
    expect(daemon.userHooksRunner.listStoredHooks()).toMatchObject([
      { event: "board.card_moved", command: "node", args: ["notify.js"], revision: 1, enabled: true },
    ]);
    expect(daemon.userHooksRunner.getAudit()).toMatchObject([{ action: "create", scope: "global", offerId: proposed.offer_id, proposedBy: bot.id }]);
    const id = daemon.userHooksRunner.listStoredHooks()[0].id;
    const groupLead = daemon.collabEngine.createChannel({
      type: "group", name: "Group lead", masterBotId: "offer_owner", memberBotIds: ["offer_owner"], workspaceRoot: "", maxHops: 4,
    });
    const stale = await call("offer_owner", groupLead.id, "update_hook", { id, patch: { command: "python" } });
    expect(daemon.offerHub.getOffer(stale.offer_id)?.payload).toMatchObject({ expectedRevision: 1, rule: { command: "python", args: ["notify.js"] } });
    const rejected = await call(bot.id, group.id, "delete_hook", { id, expected_revision: 1 });
    expect((await decide(rejected.offer_id, "reject", desktop)).status).toBe(200);
    expect((await decide(rejected.offer_id, "accept", desktop)).status).toBe(409);
    const response = await fetch(`${daemon.baseUrl}/api/v1/hooks/${id}/disable`, {
      method: "POST", headers: { authorization: desktop, "if-match": '"1"' },
    });
    expect(response.status).toBe(200);
    expect((await decide(stale.offer_id, "accept", desktop)).status).toBe(409);
    expect((await call(bot.id, group.id, "delete_hook", { id, expected_revision: 1 })).code).toBe("hooks.conflict");
    const expired = await call(bot.id, group.id, "delete_hook", { id });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 24 * 60 * 60_000);
    expect(await (await decide(expired.offer_id, "accept", desktop)).json()).toMatchObject({ code: "hooks.offerExpired" });
    vi.mocked(Date.now).mockRestore();
    expect(daemon.userHooksRunner.listStoredHooks()).toMatchObject([{ id, enabled: false, command: "node", revision: 2 }]);

    const workspaceRoot = fs.realpathSync(temp);
    const workspaceChannel = daemon.collabEngine.createChannel({
      type: "group", name: "Workspace hooks", masterBotId: "offer_owner", memberBotIds: ["offer_owner", bot.id], workspaceRoot, maxHops: 4,
    });
    const workspaceArgs = { scope: "workspace", workspace_root: workspaceRoot, rule };
    expect((await call("offer_owner", workspaceChannel.id, "create_hook", workspaceArgs)).code).toBe("hooks.workspaceNotTrusted");
    expect((await call("offer_owner", groupLead.id, "create_hook", workspaceArgs)).code).toBe("hooks.permissionDenied");
    const trust = (trusted: boolean, auth?: string) => fetch(`${daemon.baseUrl}/api/v1/hooks/trust-workspace`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ workspaceRoot, trusted }),
    });
    expect((await trust(true)).status).toBe(403);
    expect((await trust(true, desktop)).status).toBe(200);
    const workspaceOffer = await call("offer_owner", workspaceChannel.id, "create_hook", workspaceArgs);
    expect(workspaceOffer.pending_confirmation).toBe(true);
    expect((await trust(false, desktop)).status).toBe(200);
    expect(await (await decide(workspaceOffer.offer_id, "accept", desktop)).json()).toMatchObject({ code: "hooks.workspaceNotTrusted" });
    expect(fs.existsSync(path.join(workspaceRoot, ".haoagent", "hooks.json"))).toBe(false);

    const disabled = daemon.userHooksRunner.getAudit()[0];
    const restore = await fetch(`${daemon.baseUrl}/api/v1/hooks/audit/${disabled.id}/restore`, {
      method: "POST", headers: { authorization: desktop },
    });
    expect(restore.status).toBe(200);
    expect(await restore.json()).toMatchObject({ hook: { id, enabled: true, revision: 3 } });
    const concurrent = await Promise.all(["enable", "disable"].map((action) =>
      fetch(`${daemon.baseUrl}/api/v1/hooks/${id}/${action}`, {
        method: "POST", headers: { authorization: desktop, "if-match": '"3"' },
      })));
    expect(concurrent.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(daemon.userHooksRunner.listStoredHooks()).toMatchObject([{ id, revision: 4 }]);
    expect(feishuSends).toHaveLength(0);
    expect(telegramSends).toHaveLength(0);
  });

  it("backfills a pending hook on binding, accepts its private card and rejects group actions", async () => {
    daemon.botRegistry.updateBot("offer_owner", { isMaster: true });
    const privateChat = "oc_private_hooks";
    const feishu = daemon.imGatewayManager.getAdapter("feishu", ACCOUNT) as FeishuGatewayAdapter;
    await feishu.processMessageEvent({
      sender: { sender_type: "user" },
      message: { chat_id: privateChat, chat_type: "p2p", message_id: "om_known_private", message_type: "unsupported" },
    });
    const hook = offer("hook_change", {
      action: "create", scope: "global", riskLevel: "medium",
      rule: { event: "turn.completed", command: "node", args: ["notify.js", "--api-key", "private-test-value"] },
    });
    await waitForCopies(hook.id);
    expect(feishuButtons()).toEqual([]);
    expect(telegramButtons()).toEqual([]);
    const group = daemon.imGatewayManager.getMapping("feishu", FEISHU_CHAT, ACCOUNT)!;
    const groupAction = `ofr:${hook.id}:${group.id}:a`;
    expect((await clickFeishu(groupAction)).toast?.content).toBe("This proposal card is not available in this chat.");
    expect(daemon.userHooksRunner.listStoredHooks()).toHaveLength(0);
    expect(JSON.stringify(feishuSends[0].card)).not.toContain("private-test-value");

    const bind = () => fetch(`${daemon.baseUrl}/api/v1/im-gateways/mappings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${daemon.sshDesktop.control}` },
      body: JSON.stringify({ platform: "feishu", accountId: ACCOUNT, externalId: privateChat, botId: "offer_owner", channelId }),
    });
    expect((await bind()).status).toBe(201);
    await waitForCopies(hook.id, 3);
    const sentToPrivate = feishuSends.findIndex(({ chat }) => chat === privateChat);
    const actions = feishuButtons(sentToPrivate);
    expect(actions).toHaveLength(2);
    expect((await bind()).status).toBe(201);
    expect((await clickFeishu(actions[0].value.offerAction, feishuSends[sentToPrivate].id, privateChat)).toast?.type).toBe("success");
    expect(daemon.offerHub.getOffer(hook.id)?.status).toBe("accepted");
    expect(daemon.userHooksRunner.listStoredHooks()).toHaveLength(1);
    expect(daemon.userHooksRunner.getAudit()[0]).toMatchObject({ actor: "user:feishu", offerId: hook.id });
    await vi.waitFor(() => {
      expect(feishuEdits).toHaveLength(2);
      expect(telegramEdits).toHaveLength(1);
    });
    expect(feishuSends.filter(({ chat }) => chat === privateChat)).toHaveLength(1);
    expect(feishuEdits.every(({ card }) => card.elements.every(({ actions }) => !actions?.length))).toBe(true);
  });

  it("restores a pending Feishu question on gateway reconfiguration without sending it again", async () => {
    const applied = vi.fn(async () => {});
    const pending = daemon.approvalHub.requestApproval({
      traceId: "question", channelId, botId: "offer_owner", actionType: "human_input", summary: "Choose",
      detail: { toolName: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "One" }] }] } },
      applyDecision: applied,
    });
    try {
      await vi.waitFor(() => expect(daemon.imGatewayManager.listSentMessagesForRef("approval", pending.record.id)).toHaveLength(2));
      await configure({ notifyOnApproval: false });
      await setImmediate();
      const adapter = daemon.imGatewayManager.getAdapter("feishu", ACCOUNT) as FeishuGatewayAdapter;
      const card = feishuSends[0];
      const action = card.card.elements.find(({ actions }) => actions?.length)?.actions?.[0].value;
      expect(action).toBeDefined();
      const response = await adapter.processCardActionEvent({
        context: { open_chat_id: FEISHU_CHAT, open_message_id: card.id }, action: { value: action },
      });
      expect(response.toast?.type).toBe("success");
      expect(await pending.promise).toMatchObject({ status: "allowed", answers: { "Which?": "One" } });
      expect(applied).toHaveBeenCalledTimes(1);
      expect(feishuSends).toHaveLength(1);
    } finally {
      await daemon.approvalHub.decide(pending.record.id, "deny", "test", "");
    }
  });

  it("reconciles a late send with a desktop decision and retries a failed edit after gateway reconfiguration", async () => {
    let release!: () => void;
    beforeFeishuSend = () => new Promise<void>((resolve) => { release = resolve; });
    const proposal = offer("draft_issue", { body: "Private draft text" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await waitForCopies(proposal.id, 1);
    expect(feishuButtons()[0].text.content).toBe("Confirm draft");
    expect(JSON.stringify(feishuSends[0])).not.toContain("Private draft text");
    expect((await decideOnDesktop(proposal.id, "accept")).ok).toBe(true);
    rejectFeishuEdits = true;
    release();
    await vi.waitFor(() => expect(telegramEdits).toHaveLength(1));
    await vi.waitFor(() => expect(daemon.imGatewayManager.getAdapter("feishu", ACCOUNT)).toBeDefined());
    rejectFeishuEdits = false;
    await configure({ notifyOnApproval: false });
    await vi.waitFor(() => expect(feishuEdits).toHaveLength(1));
    expect(feishuEdits[0].card.elements.some(({ tag }) => tag === "action")).toBe(false);
    expect(["This proposal has already been handled.", "This proposal card is not available in this chat."]).toContain(
      (await clickFeishu(feishuButtons()[0].value.offerAction)).toast?.content,
    );
    expect(daemon.offerHub.getOffer(proposal.id)?.result).toEqual({ submissionStatus: "unverified" });
  });

  it("redacts create_bot runtimeConfig secrets, decoded URL credentials, path segments, bearer tokens, and relay token", async () => {
    const relayToken = daemon.settingsStore.getSettings().browser?.chromeRelayToken;
    expect(relayToken).toBeTruthy();

    const botWithSummary = daemon.offerHub.createOffer({
      channelId, botId: "offer_owner", kind: "create_bot",
      title: `Create -y bot env_secret_value ${relayToken}`,
      summary: "Args cli_secret_value Bearer opaque_bearer_value_99999",
      payload: {
        id: "secret_bot_2", name: "Secret Bot 2", runtimeType: "mock",
        runtimeConfig: { args: ["-y", "--api-key=cli_secret_value"], env: { API_TOKEN: "env_secret_value" } },
      },
    });
    await waitForCopies(botWithSummary.id);
    const botOutbound = JSON.stringify([feishuSends[0], telegramSends[0]]);
    expect(botOutbound).toContain("Create -y bot");
    expect(botOutbound).not.toContain(relayToken!);
    expect(botOutbound).not.toContain("env_secret_value");
    expect(botOutbound).not.toContain("cli_secret_value");
    expect(botOutbound).not.toContain("opaque_bearer_value_99999");

    const urlProposal = daemon.offerHub.createOffer({
      channelId, botId: "offer_owner", kind: "add_mcp_server",
      title: "MCP p@ss path_secret_token_99",
      summary: "Using p%40ss and https://example.invalid/v1/path_secret_token_99",
      payload: {
        transport: "http", name: "url_secret_mcp",
        url: "https://user:p%40ss@example.invalid/v1/path_secret_token_99",
      },
    });
    await waitForCopies(urlProposal.id);
    const urlOutbound = JSON.stringify([feishuSends[1], telegramSends[1]]);
    for (const secret of ["p@ss", "p%40ss", "path_secret_token_99"]) {
      expect(urlOutbound).not.toContain(secret);
    }

    const malformed = offer("add_mcp_server", {});
    await setImmediate();
    expect(daemon.imGatewayManager.listSentMessagesForRef("offer", malformed.id)).toHaveLength(0);
    expect(feishuSends).toHaveLength(2);
    expect(telegramSends).toHaveLength(2);
  });

  it("rejects leading-zero option indexes and preserves emoji at truncation boundaries", () => {
    expect(parseImOfferAction("ofr:ofr_abc123_deadbeef:im_0123456789ab:01")).toBeNull();
    expect(parseImOfferAction("ofr:ofr_abc123_deadbeef:im_0123456789ab:0")).toEqual({
      offerId: "ofr_abc123_deadbeef", mappingId: "im_0123456789ab", decision: "accept", optionIndex: 0,
    });
    const emojiTitle = `${"a".repeat(198)}🚀tail`;
    const card = renderImOfferCard({
      id: "ofr_abc123_deadbeef", channelId, botId: "offer_owner", kind: "create_automation",
      title: emojiTitle, summary: "", payload: {}, status: "pending", decisionNote: "", result: {},
      createdAt: new Date().toISOString(), decidedAt: "",
    }, "im_0123456789ab", "en-US", (text) => text);
    expect(card.title).not.toContain("\uFFFD");
    expect(card.title.endsWith("…")).toBe(true);
    expect(card.title.length).toBeLessThanOrEqual(200);
  });

  it("renders complete hook details and removes actions for group mirrors", () => {
    const card = renderImOfferCard({
      id: "ofr_hook_group", channelId, botId: "offer_owner", kind: "hook_change",
      title: "Hook change", summary: "Update notifier", payload: {
        action: "update", id: "hook_1", scope: "workspace", workspaceRoot: "C:\\repo",
        expectedRevision: 4, riskLevel: "high", patch: { command: "node", matcher: "*.md" },
        rule: { event: "turn.completed", command: "node", args: ["script.js"], matcher: "*.md" },
      }, status: "pending", decisionNote: "", result: {}, createdAt: new Date().toISOString(), decidedAt: "",
    }, "im_mapping", "en-US", (text) => text, { readOnly: true });
    expect(card.actions).toEqual([]);
    expect(card.summary).toContain("Action: update");
    expect(card.summary).toContain("Event: turn.completed");
    expect(card.summary).toContain("Revision: 4");
    expect(card.footer).toContain("desktop app");
  });
});
