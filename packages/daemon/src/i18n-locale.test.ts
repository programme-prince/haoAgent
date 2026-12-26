import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HubMcpHandler } from "@haoagent/hub-mcp";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("daemon i18n locale support", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-i18n-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists uiLocale via PATCH /api/v1/settings", async () => {
    const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiLocale: "en-US" }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { settings: { uiLocale?: string } };
    expect(patchBody.settings.uiLocale).toBe("en-US");

    const infoRes = await fetch(`${daemon.baseUrl}/api/v1/system/info`);
    expect(infoRes.status).toBe(200);
    const infoBody = (await infoRes.json()) as { settings: { uiLocale?: string } };
    expect(infoBody.settings.uiLocale).toBe("en-US");
  });

  it("defaults agentLanguage to auto, sanitizes invalid values, and decouples Agent language from UI locale", async () => {
    const initialInfo = (await (await fetch(`${daemon.baseUrl}/api/v1/system/info`)).json()) as {
      settings: { agentLanguage?: string; uiLocale?: string };
    };
    expect(initialInfo.settings.agentLanguage).toBe("auto");

    // Legacy DB JSON missing agentLanguage normalizes to "auto".
    const rawDb = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    rawDb
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('app', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(JSON.stringify({ uiLocale: "en-US" }), new Date().toISOString());
    rawDb.close();
    expect(daemon.settingsStore.getSettings().agentLanguage).toBe("auto");
    expect(daemon.collabEngine.currentAgentLanguage()).toBe("en-US");

    // Invalid agentLanguage rejected by schema.
    const invalidRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentLanguage: "fr-FR" }),
    });
    expect(invalidRes.status).toBe(400);

    // Decoupled: English UI + Chinese Agent.
    const zhAgentRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiLocale: "en-US", agentLanguage: "zh-CN" }),
    });
    expect(zhAgentRes.status).toBe(200);
    expect(daemon.collabEngine.currentAgentLanguage()).toBe("zh-CN");

    const mcp = new HubMcpHandler(daemon.collabEngine);
    const bot = daemon.botRegistry.createBot({
      id: "lang-bot",
      name: "Lang Bot",
      avatar: "",
      role: "tester",
      persona: "",
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const session = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const ctx = { botId: bot.id, channelId: session.id, traceId: "t1", hopDepth: 0, issuedAt: Date.now() };

    const zhList = (await mcp.handleJsonRpc(ctx, { id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    expect(zhList.result.tools.find((t) => t.name === "list_bots")?.description).toMatch(/[\u4e00-\u9fff]/);

    // Decoupled: Chinese UI + English Agent.
    const enAgentRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiLocale: "zh-CN", agentLanguage: "en-US" }),
    });
    expect(enAgentRes.status).toBe(200);
    expect(daemon.collabEngine.currentAgentLanguage()).toBe("en-US");

    const enList = (await mcp.handleJsonRpc(ctx, { id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string; description: string }> };
    };
    expect(enList.result.tools.find((t) => t.name === "list_bots")?.description).not.toMatch(/[\u4e00-\u9fff]/);

    const enModels = await daemon.collabEngine.listAvailableModels(ctx, {});
    expect(enModels).not.toMatch(/[\u4e00-\u9fff]/);
    const enQuotas = await daemon.collabEngine.listAgentQuotas(ctx, {});
    expect(enQuotas).not.toMatch(/[\u4e00-\u9fff]/);

    // Additional L4 daemon prompts & tool responses follow agentLanguage.
    const reportEn = (
      daemon.collabEngine as unknown as {
        subsessionReportPrompt: (
          task: { title: string; state: string; child_id: string; result: string },
          result?: string,
          locale?: "zh-CN" | "en-US"
        ) => string;
      }
    ).subsessionReportPrompt(
      { title: "Audit", state: "done", child_id: "ch_sub", result: "all green" },
      undefined,
      daemon.collabEngine.currentAgentLanguage()
    );
    expect(reportEn).toContain("[Subsession report]");
    expect(reportEn).not.toMatch(/[\u4e00-\u9fff]/);

    const lockEn = (
      daemon.collabEngine as unknown as {
        acquireWorkspaceDispatch: (
          workspaceRoot: string,
          entry: { dispatchId: string; botId: string; targetChannelId: string; expectedWrite: boolean },
          locale?: "zh-CN" | "en-US"
        ) => string | null;
      }
    ).acquireWorkspaceDispatch(
      tmpDir,
      { dispatchId: "dsp_1", botId: bot.id, targetChannelId: session.id, expectedWrite: true },
      "en-US"
    );
    expect(lockEn).toBeNull();
    const lockConflictEn = (
      daemon.collabEngine as unknown as {
        acquireWorkspaceDispatch: (
          workspaceRoot: string,
          entry: { dispatchId: string; botId: string; targetChannelId: string; expectedWrite: boolean },
          locale?: "zh-CN" | "en-US"
        ) => string | null;
      }
    ).acquireWorkspaceDispatch(
      tmpDir,
      { dispatchId: "dsp_2", botId: bot.id, targetChannelId: session.id, expectedWrite: true },
      "en-US"
    );
    expect(lockConflictEn).toContain("active write task");
    expect(lockConflictEn).not.toMatch(/[\u4e00-\u9fff]/);

    const sensitiveEn = (
      daemon.collabEngine as unknown as {
        interceptSensitiveMemoryWrite: (
          c: typeof ctx,
          p: { text: string }
        ) => { message: string } | null;
      }
    ).interceptSensitiveMemoryWrite(ctx, { text: "my phone number is 13800138000" });
    expect(sensitiveEn?.message).toContain("Sensitive private info detected");
    expect(sensitiveEn?.message).not.toMatch(/[\u4e00-\u9fff]/);

    daemon.settingsStore.updateSettings({ agentLanguage: "zh-CN" });
    const sensitiveZh = (
      daemon.collabEngine as unknown as {
        interceptSensitiveMemoryWrite: (
          c: typeof ctx,
          p: { text: string }
        ) => { message: string } | null;
      }
    ).interceptSensitiveMemoryWrite(ctx, { text: "我的手机号是 13800138000" });
    expect(sensitiveZh?.message).toContain("检测到敏感隐私信息");
  });

  it("returns coded API errors localized by X-HaoAgent-Locale header", async () => {
    const enRes = await fetch(`${daemon.baseUrl}/api/v1/channels/missing-channel/side-chats`, {
      headers: { "X-HaoAgent-Locale": "en-US" },
    });
    expect(enRes.status).toBe(404);
    const enBody = (await enRes.json()) as { code?: string; error?: string };
    expect(enBody.code).toBe("session.parentNotFound");
    expect(enBody.error).toBe("Parent session no longer exists");

    const zhRes = await fetch(`${daemon.baseUrl}/api/v1/channels/missing-channel/side-chats`, {
      headers: { "X-HaoAgent-Locale": "zh-CN" },
    });
    expect(zhRes.status).toBe(404);
    const zhBody = (await zhRes.json()) as { code?: string; error?: string };
    expect(zhBody.code).toBe("session.parentNotFound");
    expect(zhBody.error).toBe("父会话已不存在");
  });

  it("returns CodedError for reserved MCP server name in request locale", async () => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/mcp-servers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-HaoAgent-Locale": "en-US",
      },
      body: JSON.stringify({
        name: "haoagent-hub",
        transport: "http",
        url: "http://127.0.0.1:9999/mcp",
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe("mcp.reservedName");
    expect(body.error).toContain("reserved for the built-in hub service");
  });

  it("seeds defaults in the requested locale only when DB is empty", () => {
    daemon.botRegistry.seedDefaultsIfEmpty("en-US");
    const bots = daemon.botRegistry.listBots();
    const master = bots.find((b) => b.id === "bot_master");
    expect(master?.name).toBe("Hao Master (Main Bot)");
    const group = daemon.collabEngine.getChannel("ch_grp_default");
    expect(group?.name).toBe("Multi-Bot Collaboration");

    // Calling again with a different locale must NOT overwrite existing rows.
    daemon.botRegistry.seedDefaultsIfEmpty("zh-CN");
    expect(daemon.botRegistry.getBot("bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.collabEngine.getChannel("ch_grp_default")?.name).toBe("Multi-Bot Collaboration");
  });

  it("localizes default session and branch names in the current UI locale", () => {
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
    const bot = daemon.botRegistry.createBot({
      id: "locale-naming-bot",
      name: "Locale Bot",
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const zhSession = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(zhSession.name).toBe("Codex 新会话");

    daemon.settingsStore.updateSettings({ uiLocale: "en-US" });
    expect(daemon.collabEngine.getChannel(zhSession.id)?.name).toBe("Codex new session");
    expect(daemon.collabEngine.createBotSession(bot.id, { runtimeType: "claude-sdk" }).name)
      .toBe("Claude Code new session");
    expect(daemon.collabEngine.createBotSession(bot.id, { runtimeType: "opencode" }).name)
      .toBe("OpenCode CLI new session");
    const forked = daemon.collabEngine.forkChannelSession(zhSession.id).channel;
    expect(forked.name).toMatch(/^Codex branch \d+$/);

    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
    expect(daemon.collabEngine.getChannel(zhSession.id)?.name).toBe("Codex 新会话");
    expect(daemon.collabEngine.getChannel(forked.id)?.name).toMatch(/^Codex 分支 \d+$/);
  });

  it("migrates untouched builtin seed bots and default group on locale switch while preserving user edits", async () => {
    // Fresh install seeded in zh-CN
    daemon.botRegistry.seedDefaultsIfEmpty("zh-CN");
    expect(daemon.botRegistry.getBot("bot_master")?.name).toBe("浩总管 (主 Bot)");
    expect(daemon.botRegistry.getBot("bot_frontend")?.name).toBe("前端专家 Bot");
    expect(daemon.botRegistry.getBot("bot_backend")?.name).toBe("后端专家 Bot");
    expect(daemon.collabEngine.getChannel("ch_grp_default")?.name).toBe("多 Bot 协作频道");

    // User customizes bot_frontend name and bot_backend SOUL.md on disk
    daemon.botRegistry.updateBot("bot_frontend", { name: "我的定制前端" });
    const backendBot = daemon.botRegistry.getBot("bot_backend")!;
    fs.writeFileSync(backendBot.personaPath, "My custom backend SOUL\n", "utf-8");

    // Switch UI locale to en-US via settings PATCH
    const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiLocale: "en-US" }),
    });
    expect(patchRes.status).toBe(200);

    // Untouched master bot + its home DM + untouched default group migrate to en-US
    expect(daemon.botRegistry.getBot("bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.collabEngine.getChannel("ch_dm_bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.collabEngine.getChannel("ch_grp_default")?.name).toBe("Multi-Bot Collaboration");

    // User-customized bots are NEVER overwritten
    expect(daemon.botRegistry.getBot("bot_frontend")?.name).toBe("我的定制前端");
    expect(daemon.collabEngine.getChannel("ch_dm_bot_frontend")?.name).toBe("我的定制前端");
    expect(daemon.botRegistry.getBot("bot_backend")?.name).toBe("后端专家 Bot");
    expect(daemon.botRegistry.getBot("bot_backend")?.persona).toBe("My custom backend SOUL");
    expect(daemon.collabEngine.getChannel("ch_dm_bot_backend")?.name).toBe("后端专家 Bot");

    // Editing only role also detaches the bot and its home DM from builtin locale migration.
    daemon.botRegistry.updateBot("bot_master", { role: "My custom orchestrator role" });

    // User renames default group -> switching back to zh-CN preserves group rename and customized master + home DM
    daemon.collabEngine.updateChannel("ch_grp_default", { name: "Core Engineering Room" });
    const backRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uiLocale: "zh-CN" }),
    });
    expect(backRes.status).toBe(200);
    expect(daemon.botRegistry.getBot("bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.collabEngine.getChannel("ch_dm_bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.collabEngine.getChannel("ch_grp_default")?.name).toBe("Core Engineering Room");
  });

  it("backfills builtin_key/builtin_hash on legacy DB upgrade without overwriting user-edited rows", async () => {
    daemon.botRegistry.seedDefaultsIfEmpty("zh-CN");
    daemon.settingsStore.updateSettings({ uiLocale: "en-US" });
    await daemon.close();

    // Simulate a pre-T4 legacy database where builtin_key and builtin_hash are NULL,
    // and the user had already renamed bot_backend before upgrading.
    const rawDb = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    rawDb.exec("UPDATE bots SET builtin_key = NULL, builtin_hash = NULL");
    rawDb.exec("UPDATE channels SET builtin_key = NULL, builtin_hash = NULL");
    rawDb.prepare("UPDATE bots SET name = ? WHERE id = ?").run("老用户后端", "bot_backend");
    rawDb.close();

    // Restart with seedDefaults: true so startup runs legacy backfill + locale sync.
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: true,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    expect(daemon.botRegistry.getBot("bot_master")?.name).toBe("Hao Master (Main Bot)");
    expect(daemon.botRegistry.getBot("bot_frontend")?.name).toBe("Frontend Specialist Bot");
    expect(daemon.botRegistry.getBot("bot_backend")?.name).toBe("老用户后端");
    expect(daemon.collabEngine.getChannel("ch_dm_bot_backend")?.name).toBe("后端专家 Bot");
    expect(daemon.collabEngine.getChannel("ch_grp_default")?.name).toBe("Multi-Bot Collaboration");
  });

  it("expands tilde defaultWorkspaceRoot in daemon previewRoot and workspace routes", async () => {
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const fakeHome = path.join(tmpDir, "fake-home");
    const targetDir = path.join(fakeHome, "my-ws");
    fs.mkdirSync(targetDir, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      daemon.botRegistry.seedDefaultsIfEmpty("en-US");
      daemon.settingsStore.updateSettings({ defaultWorkspaceRoot: "~/my-ws" });
      const res = await fetch(`${daemon.baseUrl}/api/v1/bots/bot_master/workspace`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceRoot: "~/my-ws", migrateFiles: false, resetActiveSession: false }),
      });
      expect(res.status).toBe(200);
      expect(daemon.botRegistry.getBot("bot_master")?.workspaceRoot).toBe(targetDir);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });
});
