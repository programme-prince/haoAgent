import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreateBotInputSchema, getBotDir } from "@haoagent/shared";
import { computeNextCronTime } from "./core/automation-engine.js";
import { parseSkillFrontmatter, syncBotSkills } from "./core/skills-sync.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function callHubTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError?: boolean; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: json.result.isError,
    data: JSON.parse(json.result.content[0].text) as Record<string, unknown>,
  };
}

describe("haoAgent workbench architecture upgrade", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-upgrade-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
    });
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps bot-drafted GitHub issues local until the user reviews the offer", async () => {
    const bot = daemon.botRegistry.createBot(CreateBotInputSchema.parse({
      id: "feedback_bot", name: "反馈", role: "测试", persona: "测试", runtimeType: "mock",
    }));
    const channelId = `ch_dm_${bot.id}`;
    const token = daemon.tokenRegistry.issue({ botId: bot.id, channelId, traceId: "feedback", hopDepth: 0 });
    const draft = { kind: "draft_issue", title: "排队消息重复", payload: { body: "点击一次后出现两条消息" } };
    const response = await callHubTool(daemon.baseUrl, token, "propose_action", draft);
    expect(response.isError).toBeFalsy();
    expect(daemon.offerHub.listOffers({ channelId, status: "pending" })).toMatchObject([draft]);
  });

  it("returns every pending offer to the composer beyond the default listing limit", async () => {
    const bot = daemon.botRegistry.createBot(CreateBotInputSchema.parse({
      id: "offer_queue_bot", name: "Offer queue", role: "Test", persona: "Test", runtimeType: "mock",
    }));
    const channelId = `ch_dm_${bot.id}`;
    const proposals = Array.from({ length: 55 }, (_, index) => daemon.offerHub.createOffer({
      kind: "create_bot", botId: bot.id, channelId, title: `Proposal ${index}`,
    }));
    daemon.offerHub.resolveOffer(proposals[0].id, { status: "rejected" });

    const list = async (query: string) => {
      const response = await fetch(`${daemon.baseUrl}/api/v1/offers?${query}`);
      expect(response.status).toBe(200);
      return (await response.json()).offers as { id: string }[];
    };
    expect(await list("status=pending")).toHaveLength(50);
    const offers = await list("status=pending&allPending=1");
    expect(offers).toHaveLength(54);
    expect(offers.map(offer => offer.id).sort()).toEqual(proposals.slice(1).map(offer => offer.id).sort());
  });

  it("syncs bot skills/ to .claude/skills and .agents/skills and cleans dangling links", () => {
    const bot = daemon.botRegistry.createBot({
      id: "bot_skills",
      name: "技能测试 Bot",
      avatar: "🧩",
      role: "全栈助手",
      persona: "测试技能同步",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const botDir = getBotDir(bot.id, tmpDir);
    const skillDir = path.join(botDir, "skills", "code-review");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Code Review Skill\n", "utf-8");

    const report1 = syncBotSkills(botDir);
    expect(report1.sourceCount).toBe(1);
    expect(report1.linked).toBe(2);
    expect(fs.existsSync(path.join(botDir, ".claude", "skills", "code-review", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(botDir, ".agents", "skills", "code-review", "SKILL.md"))).toBe(true);

    // 移除源技能后自动清理悬空链接
    fs.rmSync(skillDir, { recursive: true, force: true });
    const report2 = syncBotSkills(botDir);
    expect(report2.sourceCount).toBe(0);
    expect(report2.cleaned).toBe(2);
    expect(fs.existsSync(path.join(botDir, ".claude", "skills", "code-review"))).toBe(false);
    expect(fs.existsSync(path.join(botDir, ".agents", "skills", "code-review"))).toBe(false);
  });

  it("parses YAML block scalar and multiline skill frontmatter descriptions cleanly", () => {
    const folded = parseSkillFrontmatter(
      [
        "---",
        "name: nature-academic-search",
        "description: >-",
        "  Search academic literature across PubMed, Semantic Scholar,",
        "  and OpenAlex with automated citation checks.",
        "version: 1.0",
        "---",
        "# Academic Search",
      ].join("\n"),
      "fallback"
    );
    expect(folded.name).toBe("nature-academic-search");
    expect(folded.description).toBe(
      "Search academic literature across PubMed, Semantic Scholar, and OpenAlex with automated citation checks."
    );

    const literal = parseSkillFrontmatter(
      [
        "---",
        "name: nature-literature-pipeline",
        "description: |",
        "  End-to-end literature triage.",
        "  Produces structured synthesis tables.",
        "---",
        "# Pipeline",
      ].join("\n"),
      "fallback"
    );
    expect(literal.description).toBe(
      "End-to-end literature triage. Produces structured synthesis tables."
    );

    const fallback = parseSkillFrontmatter(
      [
        "---",
        "name: minimal-skill",
        "---",
        "# Heading Only",
        "",
        "> **Quick** summary from `body` text.",
      ].join("\n"),
      "fallback"
    );
    expect(fallback.description).toBe("Quick summary from body text.");
  });

  it("supports Work Items lifecycle, optimistic locking, and async needs_you answer wakeup", async () => {
    const master = daemon.botRegistry.createBot({
      id: "bot_master",
      name: "总控",
      avatar: "🧭",
      role: "总控助理",
      persona: "你是总控",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const dmId = `ch_dm_${master.id}`;
    const token = daemon.tokenRegistry.issue({
      botId: master.id,
      channelId: dmId,
      traceId: "trc_items",
      hopDepth: 0,
    });

    // 1. 创建工作项
    const created = await callHubTool(daemon.baseUrl, token, "create_item", {
      title: "实现支付回调签名验证",
      done_means: "单测覆盖合法与篡改签名",
    });
    expect(created.isError).toBeFalsy();
    const item = created.data.item as { id: string; version: number; status: string };
    expect(item.version).toBe(1);
    expect(item.status).toBe("in_progress");

    // 2. 更新为 needs_you 并附带问题
    const updated = await callHubTool(daemon.baseUrl, token, "update_item", {
      item_id: item.id,
      status: "needs_you",
      expected_version: 1,
      comment: "需要确认验签算法版本",
      questions: [
        {
          prompt: "生产环境采用哪种验签方案？",
          options: ["RSA-SHA256", "HMAC-SHA256"],
          recommended_index: 0,
        },
      ],
    });
    expect(updated.isError).toBeFalsy();
    const updatedItem = updated.data.item as { version: number; status: string; questions: Array<{ id: string }> };
    expect(updatedItem.version).toBe(2);
    expect(updatedItem.status).toBe("needs_you");

    // 3. 乐观锁冲突检测（继续传旧 version=1 必须拒绝）
    const conflict = await callHubTool(daemon.baseUrl, token, "update_item", {
      item_id: item.id,
      status: "waiting",
      expected_version: 1,
    });
    expect(conflict.isError).toBe(true);
    expect(String(conflict.data.error)).toContain("VERSION_CONFLICT");

    // 4. 用户通过 HTTP API 回答问题 -> 状态自动回到 in_progress 且唤醒 Bot
    const answerRes = await fetch(`${daemon.baseUrl}/api/v1/items/${item.id}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        questionId: updatedItem.questions[0].id,
        answer: "RSA-SHA256",
        wakeBot: true,
      }),
    });
    expect(answerRes.status).toBe(200);
    const answerJson = (await answerRes.json()) as {
      item: { status: string; version: number };
      allAnswered: boolean;
      wokeBotId: string;
    };
    expect(answerJson.allAnswered).toBe(true);
    expect(answerJson.item.status).toBe("in_progress");
    expect(answerJson.wokeBotId).toBe(master.id);

    // 5. 关闭工作项
    const closed = await callHubTool(daemon.baseUrl, token, "close_item", {
      item_id: item.id,
      status: "done",
      reason: "验签逻辑与单测全部通过",
      expected_version: answerJson.item.version,
    });
    expect(closed.isError).toBeFalsy();
    expect((closed.data.item as { status: string }).status).toBe("done");
  });

  it("supports Offer Cards execution (create_bot & create_automation), Artifact delivery, Forget Memory, Cross-Channel read, and Reset Session", async () => {
    const master = daemon.botRegistry.createBot({
      id: "bot_master",
      name: "主控",
      avatar: "🧭",
      role: "总控",
      persona: "你是主控",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const dmId = `ch_dm_${master.id}`;
    const token = daemon.tokenRegistry.issue({
      botId: master.id,
      channelId: dmId,
      traceId: "trc_offers",
      hopDepth: 0,
    });

    // 1. Bot 提议创建一个新 Bot（Offer Card）
    const offerRes = await callHubTool(daemon.baseUrl, token, "propose_action", {
      kind: "create_bot",
      title: "新建前端审查 Bot",
      summary: "专门负责 React 代码走查",
      payload: {
        id: "bot_fe_review",
        name: "前端审校",
        role: "前端代码审查专家",
        runtimeType: "mock",
      },
    });
    expect(offerRes.isError).toBeFalsy();
    const offerId = (offerRes.data.offer as { id: string }).id;

    // 2. 用户一键确认 Offer -> 真正创建 Bot
    const decideRes = await fetch(`${daemon.baseUrl}/api/v1/offers/${offerId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "accept" }),
    });
    expect(decideRes.status).toBe(200);
    expect(daemon.botRegistry.getBot("bot_fe_review")?.name).toBe("前端审校");

    // 2b. Bot 通过标准 mcpServers JSON 提议配置 MCP 服务器，确认后写入并支持同名覆盖更新
    const mcpOfferRes = await callHubTool(daemon.baseUrl, token, "propose_action", {
      kind: "add_mcp_server",
      title: "配置 kimi-cu MCP",
      payload: {
        mcpServers: {
          "kimi-cu": {
            command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
            args: ["mcp"],
            type: "stdio",
          },
        },
      },
    });
    expect(mcpOfferRes.isError).toBeFalsy();
    expect(mcpOfferRes.data).toMatchObject({
      offered: true, executionStatus: "pending_confirmation", requiresConfirmation: true, applied: false,
      offer: { status: "pending" },
    });
    expect(daemon.settingsStore.listEnabledMcpConfigs()).toEqual([]);
    const mcpOffer = mcpOfferRes.data.offer as { id: string; payload: { servers?: Array<{ name: string; transport: string }> } };
    expect(mcpOffer.payload.servers?.[0]).toMatchObject({ name: "kimi-cu", transport: "stdio" });

    const decideMcpRes = await fetch(`${daemon.baseUrl}/api/v1/offers/${mcpOffer.id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "accept" }),
    });
    expect(decideMcpRes.status).toBe(200);
    expect(daemon.offerHub.getOffer(mcpOffer.id)?.status).toBe("accepted");
    expect(daemon.settingsStore.listMcpServers()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "kimi-cu",
          transport: "stdio",
          command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
          args: ["mcp"],
          enabled: true,
        }),
      ])
    );

    // 再次提交同名配置应原地更新而不是重复新增
    const mcpUpdateOffer = await callHubTool(daemon.baseUrl, token, "propose_action", {
      kind: "add_mcp_server",
      title: "更新 kimi-cu 参数",
      payload: {
        name: "kimi-cu",
        type: "stdio",
        command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
        args: ["mcp", "--verbose"],
      },
    });
    const updateOfferId = (mcpUpdateOffer.data.offer as { id: string }).id;
    const decideUpdateRes = await fetch(`${daemon.baseUrl}/api/v1/offers/${updateOfferId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision: "accept" }),
    });
    expect(decideUpdateRes.status).toBe(200);
    const kimiEntries = daemon.settingsStore.listMcpServers().filter((s) => s.name === "kimi-cu");
    expect(kimiEntries).toHaveLength(1);
    expect(kimiEntries[0]?.args).toEqual(["mcp", "--verbose"]);

    // 3. 发送 HTML Artifact 富文件卡片
    const artRes = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      filename: "audit-report.html",
      content: "<html><body><h1>Audit OK</h1></body></html>",
      caption: "本次巡检报告已生成",
    });
    expect(artRes.isError).toBeFalsy();
    const att = artRes.data.attachment as { path: string; name: string; mimeType: string };
    expect(att.name).toBe("audit-report.html");
    expect(att.mimeType).toBe("text/html");
    expect(att.path).toContain("artifacts/audit-report.html");

    // 4. 记忆保存与遗忘
    const saved = await callHubTool(daemon.baseUrl, token, "save_memory", {
      content: "临时规则：明天上午不开会",
      category: "fact",
    });
    const memId = (saved.data.item as { id: string }).id;
    const forgot = await callHubTool(daemon.baseUrl, token, "forget_memory", { id: memId });
    expect(forgot.data.removed).toBe(true);

    // 5. 跨频道列表与重置会话
    const chList = await callHubTool(daemon.baseUrl, token, "list_channels");
    expect((chList.data.channels as unknown[]).length).toBeGreaterThanOrEqual(2);

    const resetRes = await callHubTool(daemon.baseUrl, token, "reset_session", {
      reason: "用户要求开启新话题",
    });
    expect(resetRes.data.channelId).toBe(dmId);
  });

  it("supports NO_REPLY suppression, async send_to_bot callback wakeup, and Automation cron/look_around scheduling", async () => {
    // 1. 验证 5 字段 Cron 下一次触发计算
    const next = computeNextCronTime("30 9 * * 1-5", new Date("2026-12-07T08:00:00"));
    expect(next.getHours()).toBe(9);
    expect(next.getMinutes()).toBe(30);

    const master = daemon.botRegistry.createBot({
      id: "bot_master",
      name: "主控",
      avatar: "🧭",
      role: "总控",
      persona: "你是主控",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const worker = daemon.botRegistry.createBot({
      id: "bot_worker",
      name: "执行工蜂",
      avatar: "⚙️",
      role: "代码实现",
      persona: "你是工蜂",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "异步协作群",
      masterBotId: master.id,
      memberBotIds: [master.id, worker.id],
      workspaceRoot: tmpDir,
      maxHops: 4,
    });

    // 2. Look-around 自动化返回 NO_REPLY 时，静默收口不污染消息流，且 once 执行后自动停用
    const auto = daemon.automationEngine.createAutomation({
      name: "只读巡检测试",
      botId: master.id,
      channelId: group.id,
      triggerType: "once",
      runAt: new Date(Date.now() + 60_000).toISOString(),
      intervalSec: 0,
      cronExpr: "",
      eventFilter: {},
      prompt: "检查项目状态 [FORCE_NO_REPLY]",
      mode: "look_around",
      enabled: true,
    });

    const run = await daemon.automationEngine.triggerNow(auto.id);
    expect(run.status).toBe("suppressed");
    expect(run.channelId).toBeTruthy();
    expect(run.channelId).not.toBe(group.id);
    // NO_REPLY 临时会话应自动归档，不出现在活跃会话列表中
    expect(daemon.collabEngine.getChannel(run.channelId!)?.archived).toBe(true);
    expect(daemon.collabEngine.listChannels().some((c) => c.id === run.channelId)).toBe(false);
    expect(daemon.automationEngine.getAutomation(auto.id)?.enabled).toBe(false);
    // 原群聊消息流保持干净
    expect(daemon.collabEngine.listMessages(group.id)).toHaveLength(0);

    // 2b. 有实质输出的自动化任务应新建独立会话并保留（含指定模型与思考强度）
    const activeAuto = daemon.automationEngine.createAutomation({
      name: "带配置巡检测试",
      botId: master.id,
      channelId: group.id,
      runtimeType: "mock",
      model: "gpt-5.4",
      reasoningEffort: "high",
      sessionStrategy: "new_session",
      triggerType: "interval",
      intervalSec: 300,
      prompt: "汇报仓库状态",
      mode: "standard",
      enabled: true,
    });
    const activeRun = await daemon.automationEngine.triggerNow(activeAuto.id);
    expect(activeRun.status).toBe("completed");
    expect(activeRun.channelId).toBeTruthy();
    expect(activeRun.channelId).not.toBe(group.id);
    const createdSession = daemon.collabEngine.getChannel(activeRun.channelId!);
    expect(createdSession?.archived).toBe(false);
    expect(createdSession?.session?.model).toBe("gpt-5.4");
    expect(createdSession?.session?.reasoningEffort).toBe("high");
    expect(daemon.collabEngine.listMessages(activeRun.channelId!).length).toBeGreaterThan(0);
    expect(daemon.collabEngine.listMessages(group.id)).toHaveLength(0);
    expect(daemon.automationEngine.listRuns(activeAuto.id)[0]?.channelId).toBe(activeRun.channelId);

    // 3. 异步非阻塞 send_to_bot + 完成自动回调唤醒发起方
    const masterToken = daemon.tokenRegistry.issue({
      botId: master.id,
      channelId: group.id,
      traceId: "trc_async",
      hopDepth: 0,
    });
    const dispatch = await callHubTool(daemon.baseUrl, masterToken, "send_to_bot", {
      target_bot_id: worker.id,
      message: "请异步排查登录异常",
      wait_reply: false,
      notify_on_complete: true,
    });
    expect(dispatch.data.status).toBe("dispatched");
    expect(dispatch.data.will_notify).toBe(true);

    // 等待子 Bot 执行及主 Bot 异步回调完成（并行全量运行时放宽时序）
    await vi.waitFor(
      () => {
        const msgs = daemon.collabEngine.listMessages(group.id);
        // 应包含：派活消息 + worker 回复 + 主 Bot 收到异步回报后的回复
        expect(msgs.some((m) => m.senderBotId === worker.id)).toBe(true);
        expect(msgs.some((m) => m.senderBotId === master.id && m.content.includes("异步协作回报"))).toBe(true);
      },
      { timeout: 15_000 }
    );
  }, 30_000);
});
