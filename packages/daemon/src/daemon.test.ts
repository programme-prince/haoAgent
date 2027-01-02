import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { setImmediate as flushImmediate } from "node:timers/promises";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
import { buildSharedSystemPrompt, buildTaskProgressPrompt, estimatePromptTokens, parseMcpServerInput, USER_MEMORY_SCOPE, type MessageRecord } from "@haoagent/shared";
import { discoverLocalMcpServers } from "./core/mcp-discovery.js";
import { ModelPricingService } from "./core/model-pricing.js";
import { MagpieUsageResolver } from "./core/magpie-usage.js";
import { backfillUsage } from "./core/usage-history.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { DAEMON_SCHEMA_SQL, openDaemonDatabase } from "./db/schema.js";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { pruneOrphanUploads, UPLOAD_ORPHAN_TTL_MS } from "./upload-gc.js";

describe("haoAgent Daemon end-to-end", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-daemon-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["zh-CN", "en-US"] as const)("keeps the stable system prompt prefix ahead of dynamic context in %s", async (locale) => {
    const engine = daemon.collabEngine;
    const bot = daemon.botRegistry.createBot({
      id: "prefix_bot", name: "Prefix Bot", role: "Prompt tester", persona: "Stable persona fixture", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all",
    });
    const projectId = "proj_prefix";
    const isolatedRoot = path.join(tmpDir, "isolated");
    fs.mkdirSync(isolatedRoot);
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare("INSERT INTO projects (id, name, root, preferences, sort_order) VALUES (?, 'Prefix Project', ?, '{}', 0)")
        .run(projectId, tmpDir);
      db.prepare("INSERT INTO projects (id, name, root, preferences, sort_order) VALUES ('proj_isolated', 'Isolated Project', ?, '{}', 1)")
        .run(isolatedRoot);
    } finally {
      db.close();
    }
    const group = engine.createChannel({ type: "group", name: "Prompt Group", memberBotIds: [bot.id], projectId });
    const primary = engine.createBotSession(bot.id, { runtimeType: "codex-app", projectId });
    const child = engine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: primary.id });
    const other = engine.createChannel({ type: "group", name: "Other Channel", memberBotIds: [bot.id], projectId });
    const isolated = engine.createChannel({ type: "group", name: "Isolated Group", memberBotIds: [bot.id], projectId: "proj_isolated" });
    const isEn = locale === "en-US";
    const cases = [
      { channel: group, heading: isEn ? "## Current Group Chat Context" : "## 当前协作群聊上下文", detail: "Prefix Project" },
      { channel: primary, heading: isEn ? "## Primary Session Orchestration" : "## 主会话编排能力", detail: "dispatch_subsession" },
      { channel: child, heading: isEn ? "## Current Session Role" : "## 当前会话角色", detail: child.name },
    ];
    const otherHeading = isEn ? "[Other channels active in the last 48h" : "[最近 48 小时活跃的其他频道摘要";
    const notice = isEn
      ? "[Hot-reload notice: long-term memory changed outside this session. Use the persona above and any long-term memory injected in this turn.]"
      : "[增量更新通知：长期记忆 在本会话外已被更新，请以上文的人设和本轮实际注入的长期记忆为准。]";
    const mcpHeading = isEn ? "## Self-Service Platform Configuration" : "## 平台自助配置能力";
    const mcpEnding = isEn
      ? "empty resource/template lists do not prove tools failed to load or that the user did not confirm."
      : "资源或模板列表为空不能证明工具未加载，也不能据此推断用户未确认。";
    const memoryText = "Remember the prompt fixture marker";
    const preview = "Other channel preview fixture";
    const assemble = (channel: typeof group) => engine["assembleSystemPrompt"](bot, channel, "Fixture query", 0, undefined, undefined, locale);
    const before = await Promise.all(cases.map(({ channel }) => assemble(channel)));
    const emptyPrompt = await assemble(isolated);
    expect(emptyPrompt.split("\n\n").at(-1)).toContain(mcpEnding);

    const fact = await daemon.memoryStore.saveFact(USER_MEMORY_SCOPE, {
      text: memoryText, category: "identity", importance: 0.9, confidence: 1,
      source: "manual", tags: [], proactive: true, alwaysInject: true,
    });
    await engine.postToChannel({ botId: bot.id, channelId: other.id, traceId: "trace_prefix", hopDepth: 0, issuedAt: Date.now() }, {
      content: preview, mentions: [],
    });

    for (const [index, { channel, heading, detail }] of cases.entries()) {
      const item = daemon.workItemStore.createItem({
        channelId: channel.id, ownerBotId: bot.id, title: "Prompt work item", description: "", doneMeans: "Prefix is stable", linkedUrls: [],
      });
      const waiting = daemon.workItemStore.updateItem(item.id, { status: "waiting", waitingNote: "Fixture wait" });
      const itemLine = `- ${item.id} (v${waiting.version}) [waiting] ${item.title}` +
        (isEn ? " | done_means: Prefix is stable | waiting: Fixture wait" : " | 验收: Prefix is stable | 等待: Fixture wait");
      const after = await assemble(channel);
      expect(after.startsWith(`${buildSharedSystemPrompt(locale)}\n\n`)).toBe(true);
      let previous = -1;
      const markers = [
        bot.persona, JSON.stringify(tmpDir), heading, detail, mcpHeading,
        notice, memoryText, isEn ? "[Open work items in this channel" : "[当前频道活跃工作项", itemLine, otherHeading, preview,
      ];
      for (const marker of markers) {
        const position = after.indexOf(marker, previous + 1);
        expect(position, `${channel.type} prompt marker: ${marker}`).toBeGreaterThan(previous);
        previous = position;
      }
      expect(after.split(`\n\n${notice}`)[0]).toBe(before[index].split(`\n\n${otherHeading}`)[0]);
    }

    expect(await assemble(isolated)).toContain(memoryText);
    expect(daemon.memoryStore.deleteFact(USER_MEMORY_SCOPE, { id: fact.id })?.id).toBe(fact.id);
    expect(await assemble(isolated)).toBe(`${emptyPrompt}\n\n${notice}`);
    expect(await assemble(isolated)).toBe(emptyPrompt);
  });

  it.each(["zh-CN", "en-US"] as const)(
    "injects runtime-specific task progress guidance in the stable prefix and omits it when tools are disallowed (%s)",
    async (locale) => {
      const engine = daemon.collabEngine;
      const bot = daemon.botRegistry.createBot({
        id: "bot_plan_prompt",
        name: "Plan Bot",
        role: "Tester",
        persona: "Persona fixture",
        avatar: "",
        runtimeType: "codex-app",
        runtimeConfig: {},
        workspaceRoot: tmpDir,
        isMaster: false,
        extraMcpServers: [],
        approvalPolicy: "ask-all",
      });
      const channel = engine.createChannel({ type: "group", name: "Plan Prompt", memberBotIds: [bot.id] });
      const assemble = (runtimeType: "claude-sdk" | "codex-app" | "opencode" | "antigravity" | "dsh" | "acp" | "pi" | "pty" | "mock", allowTools?: boolean) =>
        engine["assembleSystemPrompt"](
          bot,
          channel,
          "Run multi-step task",
          0,
          undefined,
          undefined,
          locale,
          runtimeType,
          allowTools === undefined ? undefined : { allowTools }
        );

      const base = buildSharedSystemPrompt(locale);
      for (const runtimeType of ["claude-sdk", "codex-app", "opencode", "antigravity", "dsh", "acp"] as const) {
        const prompt = await assemble(runtimeType);
        const section = buildTaskProgressPrompt(runtimeType, locale);
        expect(prompt.startsWith(`${base}\n\n${section}\n\n`)).toBe(true);
        expect(section).toContain("report_task_progress");
        if (runtimeType === "codex-app") {
          expect(section.indexOf("report_task_progress")).toBeLessThan(section.indexOf("update_plan"));
        }

        const disabledPrompt = await assemble(runtimeType, false);
        expect(disabledPrompt).not.toContain("report_task_progress");
        expect(disabledPrompt).not.toContain(section);
      }

      for (const runtimeType of ["pi", "pty", "mock"] as const) {
        const prompt = await assemble(runtimeType);
        expect(prompt).not.toContain(locale === "en-US" ? "## Task Progress Tracking" : "## 任务进度展示");
      }
    }
  );

  it("streams and persists a single plan across Hub progress reports and native plan events", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "progress", name: "Progress", avatar: "", role: "", persona: "",
      runtimeType: "codex-app", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false,
      extraMcpServers: [], approvalPolicy: "ask-all",
    });
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(`ch_dm_${bot.id}`)!;
    const ctx = { botId: bot.id, channelId: channel.id, traceId: "progress-turn", hopDepth: 0, issuedAt: Date.now() };
    const first = [{ title: "Review", status: "pending" }];
    const second = [{ title: "Review", status: "in_progress" }];
    const native = [{ title: "Review", status: "done" }];
    const finish = [{ title: "Review", status: "completed" }];
    const rejected = [{ title: "Unrelated", status: "pending" as const }];
    const plans = (message?: MessageRecord) => message?.blocks?.filter(block => block.type === "plan") ?? [];
    const rejectedReports: unknown[] = [];
    const hubReports: unknown[] = [];
    const liveMessages: Array<MessageRecord | undefined> = [];
    const streamingUpdates: MessageRecord[] = [];
    const unsubscribe = engine["eventBus"].subscribe(({ channelId, traceId, event }) => {
      if (channelId === ctx.channelId && traceId === ctx.traceId && event.type === "message.updated" &&
        event.message.status === "streaming") {
        streamingUpdates.push(event.message);
      }
    });

    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_runtime, options) => ({
      id: "progress-session",
      async *sendTurn() {
        const hub = options.mcpServers.find(server => server.name === "haoagent-hub");
        if (hub?.transport !== "http") throw new Error("Expected Hub MCP HTTP configuration");
        const report = async (status: string) => {
          const response = await fetch(hub.url, {
            method: "POST",
            headers: { ...hub.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0", id: 1, method: "tools/call",
              params: { name: "report_task_progress", arguments: { steps: [{ title: " Review ", status }] } },
            }),
          });
          const rpc = await response.json();
          hubReports.push(JSON.parse(rpc.result.content[0].text));
          liveMessages.push(engine.listMessages(channel.id).find(message => message.traceId === ctx.traceId));
        };
        rejectedReports.push(await engine.reportTaskProgress({ ...ctx, traceId: "older-turn" }, rejected));
        rejectedReports.push(await engine.reportTaskProgress({ ...ctx, botId: "other-bot" }, rejected));
        rejectedReports.push(await engine.reportTaskProgress({ ...ctx, channelId: "other-channel" }, rejected));
        await report("pending");
        yield { type: "text_delta", text: "Reviewed." };
        await report("inProgress");
        yield { type: "plan_update", steps: native };
        await report("done");
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "Reviewed." };
      },
      async resolveApproval() {}, async close() {}, async cancelTurn() {},
    }));

    try {
      expect(await engine.reportTaskProgress(ctx, rejected)).toMatchObject({ ok: false, reason: expect.any(String) });
      const result = await engine.runBotTurn({
        botId: bot.id, channel, traceId: ctx.traceId, prompt: "Review", parentMessageId: null, hopDepth: 0,
      });
      expect(rejectedReports).toEqual(Array(3).fill({ ok: false, reason: expect.any(String) }));
      expect(hubReports).toEqual(Array(3).fill({ ok: true }));
      expect(liveMessages.map(message => message?.status)).toEqual(Array(3).fill("streaming"));
      expect(liveMessages.map(plans)).toEqual([first, second, finish].map(steps => [{ type: "plan", steps }]));
      expect(streamingUpdates.map(plans)).toEqual([first, second, native, finish].map(steps => [{ type: "plan", steps }]));
      expect(result.message).toMatchObject({ status: "done", content: "Reviewed." });
      expect(plans(result.message)).toEqual([{ type: "plan", steps: finish }]);
      expect(plans(engine.listMessages(channel.id).find(message => message.id === result.message.id)))
        .toEqual([{ type: "plan", steps: finish }]);
      expect(await engine.reportTaskProgress(ctx, rejected)).toMatchObject({ ok: false, reason: expect.any(String) });
    } finally {
      unsubscribe();
    }
  });

  it("paginates message history by an exclusive cursor and bounds the page size", async () => {
    const group = daemon.collabEngine.createChannel({ type: "group", name: "History", memberBotIds: [] });
    const other = daemon.collabEngine.createChannel({ type: "group", name: "Other", memberBotIds: [] });
    const ids = Array.from({ length: 205 }, (_, index) => `msg_${String(index).padStart(3, "0")}`);
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      const insert = db.prepare(`INSERT INTO messages (id, channel_id, trace_id, sender_type, created_at, updated_at)
        VALUES (?, ?, 'trace', 'user', '2026-01-01', '2026-01-01')`);
      for (const id of ids) insert.run(id, group.id);
      insert.run("msg_other", other.id);
    } finally {
      db.close();
    }
    const endpoint = `${daemon.baseUrl}/api/v1/channels/${group.id}/messages`;
    const list = async (query = "") => {
      const response = await fetch(endpoint + query);
      expect(response.status).toBe(200);
      const body = await response.json() as { messages: Array<{ id: string }>; hasMore: boolean };
      return { ids: body.messages.map(({ id }) => id), hasMore: body.hasMore };
    };
    const latest = await list();
    expect(latest).toEqual({ ids: ids.slice(105), hasMore: true });
    const older = await list(`?before=${latest.ids[0]}`);
    expect(older).toEqual({ ids: ids.slice(5, 105), hasMore: true });
    const first = await list(`?before=${older.ids[0]}`);
    expect(first).toEqual({ ids: ids.slice(0, 5), hasMore: false });
    expect([...first.ids, ...older.ids, ...latest.ids]).toEqual(ids);
    expect(await list(`?before=${first.ids[0]}`)).toEqual({ ids: [], hasMore: false });
    expect(await list("?limit=500")).toEqual({ ids: ids.slice(5), hasMore: true });
    expect(await list("?limit=-1")).toEqual({ ids: ids.slice(-1), hasMore: true });
    expect(await list("?limit=2.7")).toEqual({ ids: ids.slice(-2), hasMore: true });
    expect(await list("?limit=invalid")).toEqual(latest);
    expect(daemon.collabEngine.listMessages(group.id, 1000)).toHaveLength(205);

    const context = await fetch(`${endpoint}?around=msg_004`);
    expect((await context.json()).messages.map(({ id }: { id: string }) => id)).toEqual(ids.slice(0, 13));
  });

  it("extends history pages to group reply parents and computes hasMore from the expanded boundary", async () => {
    const group = daemon.collabEngine.createChannel({ type: "group", name: "Replies", memberBotIds: [] });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      const insert = db.prepare(`INSERT INTO messages
        (id, channel_id, trace_id, sender_type, parent_message_id, group_reply_mode, created_at, updated_at)
        VALUES (?, ?, 'trace', ?, ?, ?, '2026-01-01', '2026-01-01')`);
      insert.run("msg_01", group.id, "user", null, null);
      insert.run("msg_02", group.id, "user", null, null);
      insert.run("msg_03", group.id, "bot", "msg_01", "parallel");
      insert.run("msg_04", group.id, "user", null, null);
      insert.run("msg_05", group.id, "bot", "msg_04", "parallel");
    } finally {
      db.close();
    }
    const engine = daemon.collabEngine;
    const compact = (page: ReturnType<typeof engine.listMessagesPage>) => ({
      ids: page.messages.map(({ id }) => id), hasMore: page.hasMore,
    });
    const newest = engine.listMessagesPage(group.id, { limit: 1, includeGroupReplies: true });
    const earlier = engine.listMessagesPage(group.id, { before: newest.messages[0].id, limit: 2, includeGroupReplies: true });
    expect(compact(newest)).toEqual({ ids: ["msg_04", "msg_05"], hasMore: true });
    expect(compact(earlier)).toEqual({ ids: ["msg_01", "msg_02", "msg_03"], hasMore: false });
    expect(compact(engine.listMessagesPage(group.id, { before: "msg_04", limit: 2 })))
      .toEqual({ ids: ["msg_02", "msg_03"], hasMore: true });
  });

  it("deletes the home DM without deleting its bot or children and only recreates it on demand", async () => {
    const bot = daemon.botRegistry.createBot({ id: "home", name: "Home", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const id = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const child = engine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: id });
    engine.resetChannelSession(id, { reason: "old context" });
    expect(engine.listMessages(id)).not.toHaveLength(0);
    const response = await fetch(`${daemon.baseUrl}/api/v1/channels/${id}`, { method: "DELETE" });
    expect(response.status).toBe(200);
    expect(engine.getChannel(id)).toBeNull();
    expect(engine.getChannel(child.id)?.session?.primary).toBe(true);
    expect(daemon.botRegistry.getBot(bot.id)?.name).toBe("Home");
    const open = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/home`, { method: "POST" });
    expect(await open.json()).toMatchObject({ channel: { id, memberBotIds: [bot.id] } });
    expect(engine.listMessages(id)).toEqual([]);
  });

  it("archives and restores a session tree while keeping the default home active", async () => {
    const bot = daemon.botRegistry.createBot({ id: "archive", name: "Archive", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const primary = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const child = engine.createBotSession(bot.id, { runtimeType: "claude-sdk", parentSessionId: primary.id });

    const archived = await fetch(`${daemon.baseUrl}/api/v1/channels/${primary.id}/archive`, { method: "POST" });
    expect(archived.status).toBe(200);
    expect(engine.getChannel(primary.id)?.archived).toBe(true);
    expect(engine.getChannel(primary.id)?.archivedAt).toBeTruthy();
    expect(engine.getChannel(child.id)?.archived).toBe(true);
    expect(engine.getChannel(child.id)?.archivedAt).toBeTruthy();
    expect((await (await fetch(`${daemon.baseUrl}/api/v1/channels/archived`)).json()).channels)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: primary.id })]));
    expect((await (await fetch(`${daemon.baseUrl}/api/v1/channels`)).json()).channels)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: primary.id })]));

    const restored = await fetch(`${daemon.baseUrl}/api/v1/channels/${primary.id}/restore`, { method: "POST" });
    expect(restored.status).toBe(200);
    expect(engine.getChannel(primary.id)?.archived).toBe(false);
    expect(engine.getChannel(primary.id)?.archivedAt).toBeUndefined();
    expect(engine.getChannel(child.id)?.archived).toBe(false);
    expect(engine.getChannel(child.id)?.archivedAt).toBeUndefined();
    expect(engine.getChannel(child.id)?.session).toMatchObject({ primary: false, parentSessionId: primary.id });

    const homeArchive = await fetch(`${daemon.baseUrl}/api/v1/channels/ch_dm_${bot.id}/archive`, {
      method: "POST",
      headers: { "X-HaoAgent-Locale": "zh-CN" },
    });
    expect(homeArchive.status).toBe(400);
    expect((await homeArchive.json()).error).toContain("默认主会话不能归档");
  });

  it("auto-archives inactive bot and project sessions older than 5 days while keeping groups, home, pinned and recent ones active", async () => {
    const bot = daemon.botRegistry.createBot({ id: "autoarc", name: "AutoArc", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const oldPrimary = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const oldChild = engine.createBotSession(bot.id, { runtimeType: "claude-sdk", parentSessionId: oldPrimary.id });
    const recent = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const pinned = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    engine.updateChannel(pinned.id, { pinned: true });
    const group = engine.createChannel({ name: "Old Group", type: "group", memberBotIds: [bot.id] });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    let projectSessionId = "";
    try {
      db.prepare("INSERT INTO projects (id, name, root, preferences, sort_order) VALUES ('proj_old', 'Old Project', ?, '{}', 0)")
        .run(tmpDir);
      projectSessionId = engine.createBotSession(bot.id, { runtimeType: "codex-app", projectId: "proj_old" }).id;
      const oldIso = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString();
      const stale = [oldPrimary.id, oldChild.id, pinned.id, group.id, `ch_dm_${bot.id}`, projectSessionId];
      for (const id of stale) {
        db.prepare("UPDATE channels SET updated_at = ? WHERE id = ?").run(oldIso, id);
      }
      // Archived sessions remain searchable by humans in sidebar message search.
      db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
         VALUES ('msg_old_archive', ?, 'trace_archive', 'user', 'archived searchable needle', 'done', ?, ?)`
      ).run(oldPrimary.id, oldIso, oldIso);
    } finally {
      db.close();
    }

    const archivedIds = engine.autoArchiveInactiveSessions();
    expect(archivedIds).toEqual(expect.arrayContaining([oldPrimary.id, projectSessionId]));
    expect(engine.getChannel(oldPrimary.id)?.archived).toBe(true);
    expect(engine.getChannel(oldChild.id)?.archived).toBe(true);
    expect(engine.getChannel(projectSessionId)?.archived).toBe(true);
    expect(engine.getChannel(recent.id)?.archived).toBe(false);
    expect(engine.getChannel(pinned.id)?.archived).toBe(false);
    expect(engine.getChannel(group.id)?.archived).toBe(false);
    expect(engine.getChannel(`ch_dm_${bot.id}`)?.archived).toBe(false);

    const searchRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "searchable needle" }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { hits: Array<{ id: string; archived?: boolean }> };
    expect(searchJson.hits.find((h) => h.id === "msg_old_archive")).toMatchObject({ archived: true });
  });

  it("keeps project cwd, file previews, compactions and usage attached to the dispatched session", async () => {
    const root = path.join(tmpDir, "external project");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    const bot = daemon.botRegistry.createBot({ id: "project", name: "Project", role: "", persona: "", avatar: "",
      runtimeType: "codex-app", runtimeConfig: {}, workspaceRoot: "", isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const ctx = { botId: bot.id, channelId: `ch_dm_${bot.id}`, traceId: "review", hopDepth: 0 };
    const session = vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "usage",
      async *sendTurn() {
        for (let i=0;i<2;i++) yield { type: "usage", key: "1", usage: { input: 90, cached: 50, output: 10, model: "model" } };
        yield { type: "compaction", before: 90, after: 20 };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
      }, async resolveApproval() {}, async close() {}, async cancelTurn() {} });
    const task = { title: "review", task: `审查项目 “${root}”`, waitResult: true, notifyOnComplete: false, timeoutSec: 10 };
    const { session_id } = await daemon.collabEngine.dispatchSubsession(ctx, task);
    expect(session.mock.calls[0][1].cwd).toBe(root);
    const get = async (suffix: string) => (await fetch(`${daemon.baseUrl}/api/v1/${suffix}`, {
      headers: { "X-HaoAgent-Locale": "zh-CN" },
    })).json();
    expect(await get(`channels/${session_id}/files`)).toMatchObject({ dir: root });
    expect(await get(`channels/${session_id}/file?scope=workspace&path=package.json`)).toMatchObject({ content: "{}", readonly: true });
    expect(await get("usage?page=0")).toMatchObject({ rows: [{ channelId: session_id, botId: bot.id, model: "model", input: 90, cached: 50, output: 10, records: 1 }], details: [{ records: 1 }], usdToCnyRate: expect.any(Number) });
    expect(await get("usage?from=9998")).toMatchObject({ rows: [], details: [], usdToCnyRate: expect.any(Number) });
    expect(await get(`channels/${session_id}/stats`)).toMatchObject({
      stats: {
        channelId: session_id,
        totalInputTokens: 90,
        totalOutputTokens: 10,
        totalCachedTokens: 50,
        usageRecords: 1,
      },
    });
    const detail = (await get("usage?page=0")).details[0] as { at: string };
    const second = detail.at.replace(/\.\d{3}Z$/, "Z");
    // Second-precision bounds must match the stored millisecond timestamps at the boundary.
    expect(await get(`usage?from=${encodeURIComponent(second)}`))
      .toMatchObject({ rows: [{ channelId: session_id, input: 90 }] });
    expect(await get(`usage?to=${encodeURIComponent(second)}`)).toMatchObject({ rows: [], details: [] });
    expect(await get("usage?from=not-a-date")).toMatchObject({ error: "时间范围无效" });
    expect(daemon.collabEngine.listMessages(String(session_id)).at(-1)?.blocks).toContainEqual({ type: "compaction", before: 90, after: 20 });
    await expect(daemon.collabEngine.dispatchSubsession(ctx, { ...task, sessionId: String(session_id), workspaceRoot: tmpDir })).rejects.toThrow("新建分会话");
  });

  it("prices explicit and legacy usage granularity consistently in details, hourly totals and session stats", async () => {
    const bot = daemon.botRegistry.createBot({ id: "pricing", name: "Pricing", role: "", persona: "", avatar: "",
      runtimeType: "claude-sdk", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false,
      extraMcpServers: [], approvalPolicy: "ask-all" });
    const channelId = `ch_dm_${bot.id}`;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      const insert = db.prepare(`INSERT INTO token_usage
        (message_id, event_key, channel_id, bot_id, runtime, model, input, output, aggregated, at)
        VALUES (?, ?, ?, ?, ?, 'claude-sonnet-4-6', ?, 1000, ?, ?)`);
      insert.run("claude-request", "id:request", channelId, bot.id, "claude-sdk", 300000, 0, "2025-01-01T00:01:00Z");
      insert.run("legacy-request", "magpie:long", channelId, bot.id, "antigravity", 300000, null, "2025-01-01T01:01:00Z");
      insert.run("legacy-request", "magpie:short", channelId, bot.id, "antigravity", 100000, null, "2025-01-01T01:02:00Z");
      insert.run("roll-up", "id:turn", channelId, bot.id, "antigravity", 300000, 1, "2025-01-01T01:03:00Z");
    } finally {
      db.close();
    }

    const offlinePricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
    const resolveCost = offlinePricing.resolveUsageCost.bind(offlinePricing);
    const pricing = vi.spyOn(ModelPricingService.prototype, "resolveUsageCost").mockImplementation(resolveCost);
    try {
      const response = await fetch(`${daemon.baseUrl}/api/v1/usage?page=0`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        rows: [
          { runtime: "claude-sdk", records: 1, costUsd: expect.closeTo(1.8225, 6) },
          { runtime: "antigravity", records: 3, costUsd: expect.closeTo(3.0525, 6) },
        ],
        details: [0.915, 0.315, 1.8225, 1.8225].map((costUsd) => ({ costUsd: expect.closeTo(costUsd, 6) })),
      });
      expect(daemon.collabEngine.getChannelStats(channelId).totalCostUsd).toBeCloseTo(4.875, 6);
    } finally {
      pricing.mockRestore();
    }
  });

  it("filters /api/v1/usage by botId and model with stable facets, pagination, and routed group records", async () => {
    const botA = daemon.botRegistry.createBot({ id: "alpha", name: "Alpha", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const botB = daemon.botRegistry.createBot({ id: "beta", name: "Beta", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const chA = `ch_dm_${botA.id}`;
    const chB = `ch_dm_${botB.id}`;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      const insert = db.prepare(`INSERT INTO token_usage
        (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, aggregated, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?)`);
      // 22 records for botA + claude-sonnet-4-5 (exceeds page size 20)
      for (let i = 0; i < 22; i++) {
        const minute = String(i).padStart(2, "0");
        insert.run(`a-claude-${i}`, "e1", chA, botA.id, "claude-sdk", "claude-sonnet-4-5", 100, 50, `2026-06-01T10:${minute}:00Z`);
      }
      // 2 records for botB + gpt-5
      for (let i = 0; i < 2; i++) {
        insert.run(`b-gpt-${i}`, "e1", chB, botB.id, "codex-app", "gpt-5", 200, 100, `2026-06-01T11:0${i}:00Z`);
      }
      // 1 resolved routed group/* record for botB with 2 segments (claude-sonnet-4-5 + gemini-2.5-pro)
      insert.run("b-group-resolved", "magpie:r1", chB, botB.id, "claude-sdk", "group/coding", 500, 200, "2026-06-01T12:00:00Z");
      // 1 unresolved routed group/* record for botA (e.g. remote-cli)
      insert.run("a-group-unresolved", "remote:r2", chA, botA.id, "claude-sdk", "group/remote", 80, 20, "2026-06-01T12:05:00Z");
    } finally {
      db.close();
    }

    const resolveSpy = vi.spyOn(MagpieUsageResolver.prototype, "resolveGroupUsage").mockImplementation((params) => {
      if (params.reqModel === "group/coding") {
        return [
          { actualModel: "claude-sonnet-4-5", input: 300, output: 100, cached: 0, cacheWrite: 0 },
          { actualModel: "gemini-2.5-pro", input: 200, output: 100, cached: 0, cacheWrite: 0 },
        ];
      }
      return null;
    });
    const offlinePricing = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
    const resolveCost = offlinePricing.resolveUsageCost.bind(offlinePricing);
    const pricing = vi.spyOn(ModelPricingService.prototype, "resolveUsageCost").mockImplementation(resolveCost);

    try {
      // Unfiltered query returns full stable facets and total (22 + 2 + 1 + 1 = 26)
      resolveSpy.mockClear();
      const allRes = await (await fetch(`${daemon.baseUrl}/api/v1/usage?page=0&botId=&model=%20%20`)).json();
      expect(allRes.total).toBe(26);
      expect(allRes.details).toHaveLength(20);
      expect(allRes.facets.bots).toEqual(["alpha", "beta"]);
      expect(allRes.facets.models).toEqual(["claude-sonnet-4-5", "gpt-5", "gemini-2.5-pro", "group/remote"]);
      expect(allRes.rows.reduce((n: number, r: { records: number }) => n + r.records, 0)).toBe(26);
      // Reuses resolvedRouted in detail formatting instead of resolving group/coding twice
      expect(resolveSpy).toHaveBeenCalledTimes(1);

      // Filter by botId only keeps total/rows/details aligned and preserves full facets
      const betaOnly = await (await fetch(`${daemon.baseUrl}/api/v1/usage?botId=beta&page=0`)).json();
      expect(betaOnly.total).toBe(3);
      expect(betaOnly.details).toHaveLength(3);
      expect(betaOnly.rows.reduce((n: number, r: { records: number }) => n + r.records, 0)).toBe(3);
      expect(betaOnly.details.every((d: { botId: string }) => d.botId === "beta")).toBe(true);
      expect(betaOnly.facets).toEqual(allRes.facets);

      // Facets stay scoped to the requested time range
      const scopedRange = await (
        await fetch(`${daemon.baseUrl}/api/v1/usage?from=2026-06-01T11:00:00Z&to=2026-06-01T11:59:00Z&page=0`)
      ).json();
      expect(scopedRange.total).toBe(2);
      expect(scopedRange.facets).toEqual({ bots: ["beta"], models: ["gpt-5"] });

      // Invalid params return 400
      expect((await fetch(`${daemon.baseUrl}/api/v1/usage?page=-1`)).status).toBe(400);
      expect((await fetch(`${daemon.baseUrl}/api/v1/usage?from=not-a-date`)).status).toBe(400);

      // Filter by botId=alpha & model=claude-sonnet-4-5 -> 22 rows, paginated (20 on page 0, 2 on page 1)
      const page0 = await (await fetch(`${daemon.baseUrl}/api/v1/usage?botId=alpha&model=claude-sonnet-4-5&page=0`)).json();
      const page1 = await (await fetch(`${daemon.baseUrl}/api/v1/usage?botId=alpha&model=claude-sonnet-4-5&page=1`)).json();
      expect(page0.total).toBe(22);
      expect(page0.details).toHaveLength(20);
      expect(page0.rows.reduce((n: number, r: { records: number }) => n + r.records, 0)).toBe(22);
      expect(page0.facets).toEqual(allRes.facets);
      expect(page1.total).toBe(22);
      expect(page1.details).toHaveLength(2);
      expect(page1.details.every((d: { botId: string; model: string }) => d.botId === "alpha" && d.model === "claude-sonnet-4-5")).toBe(true);

      // Filter by the 1st resolved model across bots includes both non-routed & group/coding rows
      const sonnetAll = await (await fetch(`${daemon.baseUrl}/api/v1/usage?model=claude-sonnet-4-5&page=0`)).json();
      expect(sonnetAll.total).toBe(23);
      expect(sonnetAll.rows.reduce((n: number, r: { records: number }) => n + r.records, 0)).toBe(23);
      expect(sonnetAll.details[0]).toMatchObject({ botId: "beta", model: "claude-sonnet-4-5 + gemini-2.5-pro (group/coding)" });
      expect(sonnetAll.facets).toEqual(allRes.facets);

      // Filter by the 2nd resolved segment (gemini-2.5-pro) stays consistent between rows & details
      const geminiRes = await (await fetch(`${daemon.baseUrl}/api/v1/usage?model=gemini-2.5-pro&page=0`)).json();
      expect(geminiRes.total).toBe(1);
      expect(geminiRes.rows).toHaveLength(1);
      expect(geminiRes.rows[0]).toMatchObject({ botId: "beta", model: "gemini-2.5-pro", input: 200, output: 100, records: 1 });
      expect(geminiRes.details).toHaveLength(1);
      expect(geminiRes.details[0]).toMatchObject({ botId: "beta", model: "claude-sonnet-4-5 + gemini-2.5-pro (group/coding)" });

      // Unresolved routed model remains directly filterable by its raw name
      const remoteRes = await (await fetch(`${daemon.baseUrl}/api/v1/usage?model=group%2Fremote&page=0`)).json();
      expect(remoteRes.total).toBe(1);
      expect(remoteRes.details).toHaveLength(1);
      expect(remoteRes.details[0]).toMatchObject({ botId: "alpha", model: "group/remote", input: 80, output: 20 });

      // Non-matching botId + model combination returns empty results with full facets preserved
      const emptyRes = await (await fetch(`${daemon.baseUrl}/api/v1/usage?botId=alpha&model=gpt-5&page=0`)).json();
      expect(emptyRes.total).toBe(0);
      expect(emptyRes.rows).toEqual([]);
      expect(emptyRes.details).toEqual([]);
      expect(emptyRes.facets).toEqual(allRes.facets);
    } finally {
      resolveSpy.mockRestore();
      pricing.mockRestore();
    }
  });

  it("shows streamed usage while a dispatched session runs and keeps only the authoritative roll-up", async () => {
    const bot = daemon.botRegistry.createBot({ id: "live", name: "Live", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const ctx = { botId: bot.id, channelId: `ch_dm_${bot.id}`, traceId: "live", hopDepth: 0 };
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let liveReported!: () => void;
    const sawLive = new Promise<void>(resolve => { liveReported = resolve; });
    const statsOf = async (channelId: string) =>
      (await (await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/stats`)).json()).stats;
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "live-session",
      async *sendTurn() {
        yield { type: "usage", key: "msg_a", live: true, usage: { input: 900, cached: 800, output: 5, model: "model" } };
        yield { type: "text_delta", text: "working" };
        liveReported();
        await released;
        // The turn-end roll-up is the real total for the whole turn.
        yield { type: "usage", key: "model", usage: { input: 1200, cached: 1000, output: 20, model: "model" } };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
      }, async resolveApproval() {}, async close() {}, async cancelTurn() {} });

    const task = { title: "live", task: "stream usage", waitResult: false, notifyOnComplete: false, timeoutSec: 10 };
    const { session_id } = await daemon.collabEngine.dispatchSubsession(ctx, task);
    try {
      await sawLive;
      // Mid-turn the session already reports usage, so a fresh subsession is not blank.
      await vi.waitFor(async () => expect(await statsOf(String(session_id))).toMatchObject({
        totalInputTokens: 900, totalOutputTokens: 5, totalCachedTokens: 800, usageRecords: 1,
      }));
    } finally { release(); }
    await vi.waitFor(async () => expect(await statsOf(String(session_id))).toMatchObject({
      totalInputTokens: 1200, totalOutputTokens: 20, totalCachedTokens: 1000, usageRecords: 1,
    }));
  });

  it.each(["codex-app", "claude-sdk", "opencode", "pi"] as const)("uses paired request timings for %s and still bills untimed tokens", async runtimeType => {
    const bot = daemon.botRegistry.createBot({ id: "speed", name: "Speed", role: "", persona: "", avatar: "",
      runtimeType, runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channel = daemon.collabEngine.getChannel(`ch_dm_${bot.id}`)!;
    const usage = (output: number) => ({ input: 100, cached: 0, output, model: "model" });
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "tps",
      async *sendTurn() {
        yield { type: "usage", key: "a", live: true, usage: usage(1) };
        yield { type: "usage", key: "model", usage: { ...usage(1000), input: 300 }, requests: [
          { id: "a", genMs: 1000, usage: usage(300) },
          { id: "b", genMs: 2000, usage: usage(300) },
          { id: "c", usage: usage(400) },
        ] };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
      }, async resolveApproval() {}, async close() {}, async cancelTurn() {} });
    await daemon.collabEngine.runBotTurn({ botId: bot.id, channel, traceId: "tps", prompt: "go", parentMessageId: null, hopDepth: 0 });
    const stats = (await (await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/stats`)).json()).stats;
    expect(stats).toMatchObject({ totalInputTokens: 300, totalOutputTokens: 1000, outputTps: 200 });
  });

  it("discards streamed usage when a turn ends without its authoritative roll-up", async () => {
    const bot = daemon.botRegistry.createBot({ id: "live-fail", name: "Live fail", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channel = daemon.collabEngine.getChannel(`ch_dm_${bot.id}`)!;
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "live-fail-session",
      async *sendTurn() {
        yield { type: "usage", key: "msg_a", live: true, usage: { input: 900, cached: 800, output: 5, model: "model" } };
        yield { type: "error", code: "UPSTREAM", message: "上游中断" };
        yield { type: "turn_complete", stopReason: "error", finalText: "" };
      }, async resolveApproval() {}, async close() {}, async cancelTurn() {} });
    await daemon.collabEngine.runBotTurn({ botId: bot.id, channel, traceId: "live-fail", prompt: "go", parentMessageId: null, hopDepth: 0 });
    const stats = (await (await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/stats`)).json()).stats;
    expect(stats).toMatchObject({ totalInputTokens: 0, totalOutputTokens: 0, usageRecords: 0 });
  });

  it("edits the bound DM workspace tree while keeping unbound sessions preview-only", async () => {
    const root = path.join(tmpDir, "bound workspace");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "keep.txt"), "hi");
    const bot = daemon.botRegistry.createBot({ id: "editor", name: "Editor", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: root, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const dmId = `ch_dm_${bot.id}`;
    const action = (body: Record<string, unknown>, channelId = dmId) => fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/file-action`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const files = async () => (await (await fetch(`${daemon.baseUrl}/api/v1/channels/${dmId}/files`)).json());

    expect(await files()).toMatchObject({ dir: root, writable: true });
    expect((await action({ action: "delete", path: "keep.txt" })).status).toBe(400);

    expect((await action({ action: "create-file", path: "draft.md", scope: "workspace" })).status).toBe(200);
    expect(fs.existsSync(path.join(root, "draft.md"))).toBe(true);
    expect((await action({ action: "create-folder", path: "notes", scope: "workspace" })).status).toBe(200);
    expect((await action({ action: "rename", path: "draft.md", destination: "final.md", scope: "workspace" })).status).toBe(200);
    expect(fs.existsSync(path.join(root, "final.md"))).toBe(true);
    expect((await action({ action: "delete", path: "notes", scope: "workspace" })).status).toBe(200);
    expect(fs.existsSync(path.join(root, "notes"))).toBe(false);
    expect((await action({ action: "delete", path: "../escape.txt", scope: "workspace" })).status).toBe(400);
    expect((await files()).tree).toEqual(expect.arrayContaining([expect.objectContaining({ name: "final.md" })]));

    // Batch duplicate & batch delete with nested deduplication on writable workspace.
    fs.mkdirSync(path.join(root, "batch-dir"), { recursive: true });
    fs.writeFileSync(path.join(root, "batch-dir", "inner.txt"), "inner");
    const dupBatchRes = await action({ action: "duplicate", paths: ["final.md", "batch-dir"], scope: "workspace" });
    expect(dupBatchRes.status).toBe(200);
    expect(await dupBatchRes.json()).toMatchObject({
      succeeded: 1,
      failed: 1,
      results: [
        { path: "final.md", destination: "final 副本.md", ok: true },
        { path: "batch-dir", ok: false },
      ],
    });
    expect(fs.existsSync(path.join(root, "final 副本.md"))).toBe(true);
    const delBatchRes = await action({
      action: "delete",
      paths: ["batch-dir/inner.txt", "batch-dir", "final 副本.md"],
      scope: "workspace",
    });
    expect(delBatchRes.status).toBe(200);
    expect(await delBatchRes.json()).toMatchObject({ succeeded: 2, failed: 0 });
    expect(fs.existsSync(path.join(root, "batch-dir"))).toBe(false);
    expect(fs.existsSync(path.join(root, "final 副本.md"))).toBe(false);

    // A dispatched session that only mentioned another repository must stay read-only.
    const other = path.join(tmpDir, "mentioned repo");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "package.json"), "{}");
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "preview-only",
      async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" }; },
      async resolveApproval() {}, async close() {}, async cancelTurn() {} });
    const { session_id } = await daemon.collabEngine.dispatchSubsession(
      { botId: bot.id, channelId: dmId, traceId: "review", hopDepth: 0 },
      { title: "review", task: `审查项目 “${other}”`, waitResult: true, notifyOnComplete: false, timeoutSec: 10 });
    expect(await files()).toMatchObject({ writable: true });
    const childFiles = await (await fetch(`${daemon.baseUrl}/api/v1/channels/${session_id}/files`)).json();
    expect(childFiles).toMatchObject({ dir: other, writable: false });
    expect((await action({ action: "create-file", path: "new.md", scope: "workspace" }, String(session_id))).status).toBe(403);
    expect((await action({ action: "delete", paths: ["package.json"], scope: "workspace" }, String(session_id))).status).toBe(403);
  });

  it("keeps a Claude question pending until the desktop submits all answers and delivers them once", async () => {
    const bot = daemon.botRegistry.createBot({ id: "asking", name: "Asking", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channel = daemon.collabEngine.getChannel("ch_dm_" + bot.id)!;
    const detail = { toolName: "AskUserQuestion", input: { questions: [
      { question: "Which?", options: [{ label: "One" }, { label: "Two" }] },
      { question: "Why?", options: [] },
    ] } };
    let answer!: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve; });
    const resolveApproval = vi.fn(async () => { answer(); });
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "asking-session",
      async *sendTurn() {
        yield { type: "approval_request", approvalId: "ask", actionType: "human_input", summary: "Which?", detail };
        await answered;
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "answered" };
      }, resolveApproval, async close() {}, async cancelTurn() {} });
    const turn = daemon.collabEngine.runBotTurn({ botId: bot.id, channel, traceId: "ask", prompt: "ask", parentMessageId: null, hopDepth: 0 });
    const post = (answers?: Record<string, string>) => fetch(daemon.baseUrl + "/api/v1/approvals/ask/decide", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "allow", answers }),
    });
    try {
      await vi.waitFor(() => expect(daemon.approvalHub.listPending()).toHaveLength(1));
      expect((await post()).status).toBe(400);
      expect((await post({ "Which?": "One" })).status).toBe(400);
      expect(resolveApproval).not.toHaveBeenCalled();
      const answers = { "Which?": "Two", "Why?": "Custom reason" };
      expect((await post(answers)).status).toBe(200);
      await turn;
      expect(resolveApproval).toHaveBeenCalledWith("ask", "allow", JSON.stringify(answers), answers);
      expect((await post(answers)).status).toBe(404);
      expect(resolveApproval).toHaveBeenCalledTimes(1);
    } finally { await daemon.approvalHub.decide("ask", "deny"); await turn; }
  });

  it("publishes Feishu image, file, video, and audio attachments and sends question answers to the approval hub", async () => {
    const bot = daemon.botRegistry.createBot({ id: "feishu-bot", name: "Feishu", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channelId = `ch_dm_${bot.id}`;
    const accountId = "fapp_test";
    daemon.imGatewayManager.bindChannel("feishu", "oc_test", bot.id, channelId, accountId);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3xkAAAAASUVORK5CYII=", "base64");
    const files = [
      { id: "pdf", type: "file", name: "飞书报告.pdf", mimeType: "application/pdf", bytes: Buffer.from("%PDF-1.4\n%%EOF\n") },
      { id: "zip", type: "file", name: "archive.zip", mimeType: "application/octet-stream", bytes: Buffer.from("504b0506000000000000000000000000000000000000", "hex") },
      { id: "video", type: "media", name: "飞书视频.mp4", mimeType: "video/mp4", bytes: Buffer.from("00000018667479706d703432", "hex") },
      { id: "voice", type: "audio", name: "feishu-om_voice.opus", mimeType: "audio/ogg", bytes: Buffer.from("OggS\0OpusHead") },
    ] as const;
    const sendCard = vi.fn();
    const sendText = vi.fn();
    const nativeFetch = globalThis.fetch;
    const start = vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockResolvedValue();
    const requests = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const address = String(url);
      if (!address.startsWith("https://open.feishu.cn/")) return nativeFetch(url, init);
      if (address.includes("/tenant_access_token/")) return Response.json({ code: 0, tenant_access_token: "test-token" });
      if (address.endsWith("/om_photo/resources/img_photo?type=image")) return new Response(new Uint8Array(png));
      const file = files.find(({ id }) => address.endsWith(`/om_${id}/resources/file_${id}?type=file`));
      if (file) return new Response(new Uint8Array(file.bytes), {
        headers: { "content-type": file.type === "audio" ? "application/octet-stream" : file.mimeType },
      });
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        const content = JSON.parse(body.content);
        if (body.msg_type === "interactive") {
          sendCard(content);
          return Response.json({ code: 0, data: { message_id: "om_question" } });
        }
        sendText(content.text);
        return Response.json({ code: 0, data: { message_id: `om_reply_${sendText.mock.calls.length}` } });
      }
      return Response.json({ code: 0 });
    });
    const runBotTurn = vi.spyOn(daemon.collabEngine, "runBotTurn");
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "feishu-session",
      async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "received" }; },
      async resolveApproval() {}, async close() {}, async cancelTurn() {} });
    const abort = new AbortController();
    try {
      const settings = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: `Bearer ${daemon.sshDesktop.control}` },
        body: JSON.stringify({ imGateways: { notifyOnBotReply: false, feishuApps: { upsert: [{
          id: accountId, enabled: true, appId: "cli_0123456789abcdef", appSecret: "test-secret",
        }] } } }),
      });
      expect(settings.status).toBe(200);
      await vi.waitFor(() => expect(start).toHaveBeenCalled());
      const adapter = daemon.imGatewayManager.getAdapter("feishu", accountId) as FeishuGatewayAdapter;
      expect(await adapter.processMessageEvent({ message: {
        chat_type: "p2p", chat_id: "oc_test", message_id: "om_photo", message_type: "image",
        content: JSON.stringify({ image_key: "img_photo" }),
      } })).toBe(true);
      const message = daemon.collabEngine.listMessages(channelId).find(({ senderType }) => senderType === "user");
      const attachment = { type: "image", path: "workspace/uploads/feishu-om_photo.png", name: "feishu-om_photo.png", mimeType: "image/png", size: png.length };
      expect(message).toMatchObject({ content: "", sourceGateway: "feishu", attachments: [attachment] });
      expect(runBotTurn).toHaveBeenCalledWith(expect.objectContaining({ attachments: [attachment] }));
      const raw = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/file/raw?path=${encodeURIComponent(attachment.path)}`);
      expect(raw.status).toBe(200);
      expect(raw.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(png);
      await runBotTurn.mock.results[0].value;

      for (const { id, type, name, mimeType, bytes } of files) {
        expect(await adapter.processMessageEvent({ message: {
          chat_type: "p2p", chat_id: "oc_test", message_id: `om_${id}`, message_type: type,
          content: JSON.stringify({ file_key: `file_${id}`, file_name: type === "audio" ? undefined : `..\\..\\${name}` }),
        } })).toBe(true);
        const fileAttachment = { type: "file", path: `workspace/uploads/${name}`, name, mimeType, size: bytes.length };
        expect(daemon.collabEngine.listMessages(channelId)).toContainEqual(expect.objectContaining({
          senderType: "user", content: "", sourceGateway: "feishu", attachments: [fileAttachment],
        }));
        expect(runBotTurn).toHaveBeenLastCalledWith(expect.objectContaining({ attachments: [fileAttachment] }));
        const query = `path=${encodeURIComponent(fileAttachment.path)}`;
        if (id === "pdf") {
          const preview = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/file?${query}`);
          expect(preview.status).toBe(200);
          expect(await preview.json()).toMatchObject({ documentFormat: "pdf", readonly: true });
        }
        const isMedia = type !== "file";
        const downloadQuery = isMedia ? `${query}&download=1` : query;
        const downloaded = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/file/raw?${downloadQuery}`, {
          headers: { origin: "null" },
        });
        expect(downloaded.status).toBe(200);
        expect(downloaded.headers.get("content-type")).toBe(isMedia ? "application/octet-stream" : mimeType);
        if (isMedia) expect(downloaded.headers.get("access-control-allow-origin")).toBe("null");
        expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(bytes);
        await runBotTurn.mock.results.at(-1)?.value;
      }
      for (const badPath of [
        "SOUL.md",
        "",
        "workspace/uploads/../SOUL.md",
        "workspace/uploads/nested/飞书视频.mp4",
        "workspace/uploads\\..\\SOUL.md",
        "uploads/飞书视频.mp4",
      ]) {
        const unavailable = await fetch(
          `${daemon.baseUrl}/api/v1/channels/${channelId}/file/raw?path=${encodeURIComponent(badPath)}&download=1`,
          { headers: { origin: "null" } },
        );
        expect(unavailable.status, badPath).toBe(403);
      }
      const missing = await fetch(
        `${daemon.baseUrl}/api/v1/channels/${channelId}/file/raw?path=${encodeURIComponent("workspace/uploads/missing.mp4")}&download=1`,
        { headers: { origin: "null" } },
      );
      expect(missing.status).toBe(404);
      const db = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
      try {
        expect(pruneOrphanUploads(db, tmpDir, { now: Date.now() + UPLOAD_ORPHAN_TTL_MS + 1000 })).toMatchObject({
          scannedFiles: files.length + 1, removed: [],
        });
      } finally {
        db.close();
      }

      const applied = vi.fn(async () => {});
      const pending = daemon.approvalHub.requestApproval({
        traceId: "feishu-test", channelId, botId: bot.id, actionType: "human_input", summary: "Which?",
        detail: { toolName: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "One" }] }] } },
        applyDecision: applied, signal: abort.signal,
      });
      await vi.waitFor(() => expect(daemon.imGatewayManager.listSentMessagesForRef("approval", pending.record.id)).toHaveLength(1));
      await vi.waitFor(() => expect(sendText.mock.calls.flat()).toEqual(Array(files.length + 1).fill("received")));
      const sent = sendCard.mock.calls[0][0];
      expect(sent.header.title.content).toContain("Question");
      const select = sent.elements.find((element: { tag: string }) => element.tag === "action").actions[0].value;
      const result = await adapter.processCardActionEvent({
        context: { open_chat_id: "oc_test", open_message_id: "om_question" }, action: { value: select },
      });
      expect(result.toast?.type).toBe("success");
      expect(await pending.promise).toMatchObject({ status: "allowed", decidedBy: "feishu", answers: { "Which?": "One" } });
      expect(applied).toHaveBeenCalledTimes(1);
    } finally {
      abort.abort();
      runBotTurn.mockRestore();
      createSession.mockRestore();
      requests.mockRestore();
      start.mockRestore();
    }
  });

  it.each(["runtime exit", "request closed"])("expires Claude questions on %s without accepting answers", async failure => {
    const bot = daemon.botRegistry.createBot({ id: "lost-ask", name: "Lost ask", role: "", persona: "", avatar: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channel = daemon.collabEngine.getChannel(`ch_dm_${bot.id}`)!;
    let exit!: () => void;
    const exited = new Promise<void>(resolve => { exit = resolve; });
    const resolveApproval = vi.fn(async () => { throw new Error("The approval callback is gone"); });
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "lost-ask-session",
      async *sendTurn() {
        yield { type: "approval_request", approvalId: "lost", actionType: "human_input", summary: "Which?",
          detail: { toolName: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [] }] } } };
        await exited;
        yield { type: "error", code: "DISCONNECTED", message: "Runtime exited" };
        yield { type: "turn_complete", stopReason: "error" };
      }, resolveApproval, async close() {}, async cancelTurn() { exit(); } });
    const turn = daemon.collabEngine.runBotTurn({ botId: bot.id, channel, traceId: "lost", prompt: "ask", parentMessageId: null, hopDepth: 0 });
    try {
      await vi.waitFor(() => expect(daemon.approvalHub.listPending()).toHaveLength(1));
      if (failure === "runtime exit") {
        exit();
        await vi.waitFor(() => expect(daemon.approvalHub.listPending()).toHaveLength(0));
      }
      const response = await fetch(daemon.baseUrl + "/api/v1/approvals/lost/decide", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "allow", answers: { "Which?": "One" } }),
      });
      expect(response.status).toBe(404);
      expect(resolveApproval).toHaveBeenCalledTimes(failure === "runtime exit" ? 0 : 1);
      const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
      try {
        expect(db.prepare("SELECT status, decided_by FROM approvals WHERE id = 'lost'").get())
          .toMatchObject({ status: "expired", decided_by: "system" });
      } finally { db.close(); }
    } finally { exit(); }
    expect((await turn).message.status).toBe("error");
  });

  it("saves valid bot.json edits through the registry and rejects stale or protected changes", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "file-editor", name: "Before", role: "Review", persona: "Review files",
      runtimeType: "mock", isMaster: false, avatar: "", runtimeConfig: {},
      workspaceRoot: "", approvalPolicy: "auto-safe", extraMcpServers: [],
    });
    const url = `${daemon.baseUrl}/api/v1/bots/${bot.id}/file?path=bot.json`;
    const filePath = path.join(path.dirname(bot.personaPath), "bot.json");
    const { content, readonly } = await (await fetch(url)).json();
    expect(readonly).toBe(false);
    const save = (next: string, originalContent = content) => fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: next, originalContent }),
    });
    const config = JSON.parse(content);
    expect((await save("{")).status).toBe(400);
    expect((await save(JSON.stringify({ ...config, id: "other" }))).status).toBe(400);
    expect(daemon.botRegistry.getBot(bot.id)?.name).toBe("Before");
    expect(fs.readFileSync(filePath, "utf8")).toBe(content);

    const response = await save(JSON.stringify({ ...config, name: "After", sessionApprovalPolicy: "ask-all" }));
    expect(response.status).toBe(200);
    const persisted = (await response.json()).content;
    expect(fs.readFileSync(filePath, "utf8")).toBe(persisted);
    expect(daemon.botRegistry.getBot(bot.id)).toMatchObject({ name: "After", sessionApprovalPolicy: "ask-all", workspaceRoot: "" });
    expect((await save(JSON.stringify({ ...config, role: "Stale" }))).status).toBe(409);
    expect((await (await fetch(url)).json()).content).toBe(persisted);
  });

  it("exposes retry and recovery on live snapshots and protects the running turn until completion", async () => {
    const bot = daemon.botRegistry.createBot({ id: "relay", name: "relay", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(channel.name).toMatch(/^Codex (新会话|new session)$/);
    engine.updateChannel(channel.id, { name: "Codex 会话 11" });
    expect(engine.createBotSession(bot.id, { runtimeType: "codex-app", reuseEmpty: true })).toMatchObject({
      id: channel.id,
      name: expect.stringMatching(/^Codex (新会话|new session)$/),
    });
    let resume!: () => void;
    let finish!: () => void;
    const retry = new Promise<void>(resolve => { resume = resolve; });
    const streaming = new Promise<void>(resolve => { finish = resolve; });
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test", async *sendTurn() {
        yield { type: "runtime_notice", message: "重连 1/3" };
        await retry;
        yield { type: "text_delta", text: "已恢复" };
        await streaming;
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "已恢复" };
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    });
    const health = async () => (await (await fetch(`${daemon.baseUrl}/api/v1/health`)).json()).activeWork;
    const turn = engine.runBotTurn({ botId: bot.id, channel, prompt: "test", traceId: "retry", parentMessageId: null, hopDepth: 0 });
    try {
      await vi.waitFor(() => expect(engine.listMessages(channel.id)[0]?.runtimeNotice).toBe("重连 1/3"));
      expect(await health()).toBe(true);
      resume();
      await vi.waitFor(() => expect(engine.listMessages(channel.id)[0]?.content).toBe("已恢复"));
      expect(engine.listMessages(channel.id)[0]?.runtimeNotice).toBeUndefined();
    } finally {
      resume();
      finish();
      await turn;
    }
    expect(await health()).toBe(false);
    expect(engine.listMessages(channel.id)[0]).toMatchObject({ status: "done", content: "已恢复" });
  });

  it("keeps a quiet tool free of stall warnings while waiting for its next response", async () => {
    const bot = daemon.botRegistry.createBot({ id: "quiet", name: "quiet", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(`ch_dm_${bot.id}`)!;
    const notices: Array<{ notice: string; kind?: string }> = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test", async *sendTurn() {
        const tool = { callId: "tests", toolName: "Bash", args: { command: "pnpm test" } };
        yield { type: "tool_call", toolCall: { ...tool, status: "running" } };
        await vi.advanceTimersByTimeAsync(34_100);
        const snapshotAfterTool = engine.listMessages(channel.id)[0];
        notices.push({ notice: snapshotAfterTool?.runtimeNotice ?? "", kind: snapshotAfterTool?.runtimeNoticeMeta?.kind });
        yield { type: "tool_call", toolCall: { ...tool, status: "completed" } };
        await vi.advanceTimersByTimeAsync(21_000);
        const snapshot = engine.listMessages(channel.id)[0];
        notices.push({ notice: snapshot?.runtimeNotice ?? "", kind: snapshot?.runtimeNoticeMeta?.kind });
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "验证完成" };
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await engine.runBotTurn({ botId: bot.id, channel, prompt: "test", traceId: "quiet", parentMessageId: null, hopDepth: 0 });
      expect(notices).toEqual([
        { notice: "", kind: undefined },
        { notice: "等待下一步响应", kind: "thinking" },
      ]);
      expect(engine.listMessages(channel.id)[0]?.status).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits neutral tool stall notice and warn model stall notice after 90s without aborting, and pauses during approval", async () => {
    const bot = daemon.botRegistry.createBot({ id: "watchdog", name: "watchdog", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(`ch_dm_${bot.id}`)!;
    const snapshots: Array<{ notice?: string; kind?: string; toolName?: string }> = [];
    const origRequestApproval = daemon.approvalHub.requestApproval.bind(daemon.approvalHub);
    vi.spyOn(daemon.approvalHub, "requestApproval").mockImplementation((params) => {
      const result = origRequestApproval(params);
      if (params.id === "apr_pause_test") {
        void (async () => {
          await vi.advanceTimersByTimeAsync(120_000);
          const mApr = engine.listMessages(channel.id)[0];
          snapshots.push({ notice: mApr?.runtimeNotice, kind: mApr?.runtimeNoticeMeta?.kind });
          daemon.approvalHub.decide("apr_pause_test", "allowed", "tester");
        })();
      }
      return result;
    });

    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-stall",
      async *sendTurn() {
        const tool = { callId: "t_test", toolName: "Bash", args: { command: "pnpm test" } };
        yield { type: "tool_call", toolCall: { ...tool, status: "running" } };
        await vi.advanceTimersByTimeAsync(90_500);
        const m1 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m1?.runtimeNotice, kind: m1?.runtimeNoticeMeta?.kind, toolName: m1?.runtimeNoticeMeta?.toolName });

        // runtime_activity clears the stall notice and resets the 90s timer
        yield { type: "runtime_activity" };
        await vi.advanceTimersByTimeAsync(60_000);
        const m2 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m2?.runtimeNotice, kind: m2?.runtimeNoticeMeta?.kind });

        // Waiting for human approval pauses the stall timer even past 120s
        yield { type: "approval_request", approvalId: "apr_pause_test", actionType: "command", summary: "Run test", detail: {} };

        yield { type: "tool_call", toolCall: { ...tool, status: "completed" } };
        await vi.advanceTimersByTimeAsync(90_500);
        const m3 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m3?.runtimeNotice, kind: m3?.runtimeNoticeMeta?.kind });

        yield { type: "text_delta", text: "全部测试通过" };
        const m4 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m4?.runtimeNotice, kind: m4?.runtimeNoticeMeta?.kind });
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "全部测试通过" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await engine.runBotTurn({ botId: bot.id, channel, prompt: "run full tests", traceId: "stall_test", parentMessageId: null, hopDepth: 0 });
      expect(snapshots[0]?.kind).toBe("stall_tool");
      expect(snapshots[0]?.toolName).toContain("pnpm test");
      expect(snapshots[1]?.notice).toBeUndefined();
      expect(snapshots[2]?.notice).toBeUndefined();
      expect(snapshots[3]?.kind).toBe("stall_model");
      expect(snapshots[3]?.notice).toContain("超过 90 秒");
      expect(snapshots[4]?.notice).toBeUndefined();
      expect(engine.listMessages(channel.id)[0]).toMatchObject({ status: "done", content: "全部测试通过" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits live thinking/compacting status across tool completion and compaction without blocking stall escalation", async () => {
    const bot = daemon.botRegistry.createBot({ id: "livephase", name: "livephase", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.createChannel({ type: "dm", name: "live-phase", memberBotIds: [bot.id] });
    const snapshots: Array<{ notice?: string; kind?: string }> = [];

    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-live-phase",
      async *sendTurn() {
        const tool = { callId: "t_build", toolName: "Bash", args: { command: "pnpm build" } };
        yield { type: "tool_call", toolCall: { ...tool, status: "running" } };
        yield { type: "tool_call", toolCall: { ...tool, status: "completed" } };
        const m1 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m1?.runtimeNotice, kind: m1?.runtimeNoticeMeta?.kind });

        yield { type: "runtime_activity", phase: "compacting" };
        const m2 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m2?.runtimeNotice, kind: m2?.runtimeNoticeMeta?.kind });

        await vi.advanceTimersByTimeAsync(90_500);
        const m3 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m3?.runtimeNotice, kind: m3?.runtimeNoticeMeta?.kind });

        yield { type: "compaction" };
        const m4 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m4?.runtimeNotice, kind: m4?.runtimeNoticeMeta?.kind });

        yield { type: "text_delta", text: "构建并压缩完成" };
        const m5 = engine.listMessages(channel.id)[0];
        snapshots.push({ notice: m5?.runtimeNotice, kind: m5?.runtimeNoticeMeta?.kind });
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "构建并压缩完成" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await engine.runBotTurn({ botId: bot.id, channel, prompt: "build", traceId: "phase_test", parentMessageId: null, hopDepth: 0 });
      expect(snapshots[0]).toEqual({ notice: "等待下一步响应", kind: "thinking" });
      expect(snapshots[1]).toEqual({ notice: "压缩上下文", kind: "compacting" });
      expect(snapshots[2]?.kind).toBe("stall_model");
      expect(snapshots[2]?.notice).toContain("正在压缩上下文已超过 90 秒");
      expect(snapshots[3]).toEqual({ notice: "等待继续响应", kind: "thinking" });
      expect(snapshots[4]?.notice).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds HTTP task results while a coordinator is busy, reports blockers once, and delivers on idle", async () => {
    const bot = daemon.botRegistry.createBot({ id: "outbox", name: "outbox", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const parent = engine.getChannel(`ch_dm_${bot.id}`)!;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let token = "";
    let workerRelease!: () => void;
    const workerHold = new Promise<void>(resolve => { workerRelease = resolve; });
    const mock = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_rt, options) => ({
      id: options.channelId,
      async *sendTurn(prompt) {
        if (prompt === "hold") { token = options.runtimeConfig.env!.HAOAGENT_DISPATCH_AUTH; await hold; }
        if (options.channelId !== parent.id) {
          yield { type: "tool_call", toolCall: { callId: "read", toolName: "Read", args: { file_path: "/tmp/review.ts" }, status: "running" } };
          await workerHold;
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "review complete" };
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    }));
    const turn = engine.runBotTurn({ botId: bot.id, channel: parent, prompt: "hold", traceId: "hold", parentMessageId: null, hopDepth: 0 });
    try {
      await vi.waitFor(() => expect(token).not.toBe(""));
      const url = `${daemon.baseUrl}/api/v1/channels/${parent.id}/dispatch-subsession`;
      const post = (credential: string) => fetch(url, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "review", task: "check change", runtimeType: "claude-sdk" }) });
      expect((await post("invalid")).status).toBe(403);
      const res = await post(token);
      expect(res.status).toBe(202);
      const task = await res.json();
      await vi.waitFor(() => expect(engine.getChannel(task.session_id)?.session?.taskProgress?.activity).toContain("review.ts"));
      const ctx = { channelId: task.session_id, traceId: task.task_id, botId: bot.id, hopDepth: 1, issuedAt: Date.now() };
      await engine.reportSubsessionBlocker(ctx, "confirmed blocker");
      await engine.reportSubsessionBlocker(ctx, "repeat");
      workerRelease();
      await vi.waitFor(() => expect(engine.getChannel(task.session_id)?.session?.taskProgress?.state).toBe("done"));
      expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(1);
      expect(mock.mock.calls.filter(([, options]) => options.channelId === parent.id)).toHaveLength(1);
      release();
      await turn;
      await vi.waitFor(() => expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(0));
      expect(mock.mock.calls.filter(([, options]) => options.channelId === parent.id)).toHaveLength(2);
      const parentMessages = engine.listMessages(parent.id);
      const systemMessages = parentMessages.filter(m => m.senderType === "system");
      expect(systemMessages).toHaveLength(2);
      expect(systemMessages[0]?.blocks).toEqual([
        expect.objectContaining({
          type: "subsession",
          kind: "blocker",
          sessionId: task.session_id,
          title: "review",
          runtimeType: "claude-sdk",
          summary: "confirmed blocker",
        }),
      ]);
      expect(systemMessages[1]?.blocks).toEqual([
        expect.objectContaining({
          type: "subsession",
          kind: "report",
          sessionId: task.session_id,
          title: "review",
          runtimeType: "claude-sdk",
          state: "done",
          summary: "review complete",
        }),
      ]);
      const dispatchBotMsg = parentMessages.find(m => m.senderType === "bot" && m.traceId === "hold");
      expect(parentMessages.indexOf(dispatchBotMsg!)).toBeLessThan(parentMessages.indexOf(systemMessages[0]));
      expect(dispatchBotMsg?.blocks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "subsession",
            kind: "dispatched",
            sessionId: task.session_id,
            title: "review",
            runtimeType: "claude-sdk",
            summary: "check change",
          }),
        ])
      );
    } finally { release(); workerRelease(); await turn; }
  });

  it.each(["finish", "delete", "delete completed child"])("isolates pending reports and wakes once for %s", async exit => {
    const bot = daemon.botRegistry.createBot({ id: "batch", name: "Batch", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const parent = engine.getChannel(`ch_dm_${bot.id}`)!;
    const turns = vi.spyOn(engine, "runBotTurn");
    const wakes = () => turns.mock.calls.map(([turn]) => turn).filter(turn => turn.traceId.startsWith("wake_task_")).map(turn => turn.prompt);
    const summaries: string[] = [];
    const independentInputs: string[] = [];
    let branchInput = "";
    const frontResult = "unique-front-result-for-the-batch";
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let firstChild = "";
    let secondChild = "";
    const dispatch = (traceId: string, title: string) => engine.dispatchSubsession(
      { botId: bot.id, channelId: parent.id, traceId, hopDepth: 0 },
      { title, task: title, waitResult: false, notifyOnComplete: true, timeoutSec: 30 });
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn(prompt) {
        let text = "reviewed";
        if (options.channelId === parent.id) {
          if (prompt.endsWith("pair")) {
            firstChild = String((await dispatch("pair", "front")).session_id);
            secondChild = String((await dispatch("pair", "back")).session_id);
          } else if (prompt.endsWith("independent")) {
            independentInputs.push(prompt, options.systemPrompt);
            await dispatch("independent", "docs");
          }
          else { summaries.push(prompt); text = "NO_REPLY"; }
        } else if (prompt.endsWith("branch check")) branchInput = prompt;
        else if (prompt.includes("任务标题：front")) text = frontResult;
        else if (prompt.includes("任务标题：back")) {
          await hold;
          yield { type: "error", code: "test", message: "backend failed" };
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: text };
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    }));
    const turn = (name: string) => engine.runBotTurn({ botId: bot.id, channel: parent, prompt: name,
      traceId: name, hopDepth: 0, parentMessageId: null });
    try {
      await turn("pair");
      await vi.waitFor(() => expect(engine.getChannel(firstChild)?.session?.taskProgress?.state).toBe("done"));
      await vi.waitFor(() => expect(engine.listMessages(parent.id).some(m => m.senderType === "system" && m.content.includes(frontResult))).toBe(true));
      expect(engine.getChannel(parent.id)?.session).toMatchObject({ busy: false, pendingTasks: 2, finishedPendingTasks: 1 });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const wait = engine.waitSubsessions({ botId: bot.id, channelId: parent.id, traceId: "manual", hopDepth: 0 },
          { sessionIds: [secondChild], timeoutSec: 900 });
        await vi.advanceTimersByTimeAsync(15_000);
        expect((await wait).results).toMatchObject([{ status: "running", will_notify: true }]);
        expect(wakes()).toHaveLength(0);
      } finally { vi.useRealTimers(); }
      const branch = engine.forkChannelSession(parent.id).channel;
      await engine.runBotTurn({ botId: bot.id, channel: branch, prompt: "branch check", traceId: "branch",
        hopDepth: 0, parentMessageId: null });
      expect(branchInput).toContain("branch check");
      expect(branchInput).not.toContain(frontResult);
      if (exit === "delete completed child") {
        const response = await fetch(daemon.baseUrl + "/api/v1/channels/" + firstChild, { method: "DELETE" });
        expect(response.status).toBe(200);
        expect(engine.getChannel(firstChild)).toBeFalsy();
        const afterDelete = engine.forkChannelSession(parent.id).channel;
        branchInput = "";
        await engine.runBotTurn({ botId: bot.id, channel: afterDelete, prompt: "branch check", traceId: "branch-after-delete",
          hopDepth: 0, parentMessageId: null });
        expect(branchInput).toContain("branch check");
        expect(branchInput).not.toContain(frontResult);
      }
      await turn("independent");
      expect(independentInputs).toHaveLength(2);
      expect(independentInputs.join("\n")).not.toContain(frontResult);
      await vi.waitFor(() => expect(wakes()).toHaveLength(1));
      expect(wakes()[0]).toContain("docs");
      expect(wakes()[0]).not.toContain("front");
      await vi.waitFor(() => expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(2));
      await flushImmediate();
      if (exit === "delete") {
        const response = await fetch(daemon.baseUrl + "/api/v1/channels/" + secondChild, { method: "DELETE" });
        expect(response.status).toBe(200);
      } else release();
      await vi.waitFor(() => expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(0));
      expect(wakes()).toHaveLength(2);
      expect(wakes()[1]).toContain("front (done,");
      if (exit !== "delete") expect(wakes()[1]).toContain("back (error,");
      else expect(wakes()[1]).not.toContain("back (");
      expect(summaries[1].match(/front \(done,/g)).toHaveLength(1);
      expect(summaries[1].split(frontResult)).toHaveLength(2);
      expect(engine.listMessages(parent.id).flatMap(m => m.blocks ?? []).filter(b => b.type === "subsession" && b.kind === "report")).toHaveLength(exit === "delete" ? 2 : 3);
    } finally { release(); }
  });

  it("backfills only linked native history, counting Claude requests and Codex deltas once", async () => {
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const dirs = { claude: tmpDir, codex: tmpDir, opencode: path.join(tmpDir, "missing.db") };
    const bot = daemon.botRegistry.createBot({ id: "historical", name: "Old", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const parent = `ch_dm_${bot.id}`;
    const child = daemon.collabEngine.createBotSession(bot.id, { parentSessionId: parent, runtimeType: "codex-app" });
    const a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const timestamp = "2026-12-01T10:00:00.000Z";
    try {
      const save = db.prepare(`INSERT INTO runtime_sessions (id,bot_id,channel_id,runtime_type,external_session_id,cwd,last_active_at,created_at) VALUES (?,?,?,?,?,?,?,?)`);
      save.run("a",bot.id,parent,"claude-sdk",a,"abc",timestamp,timestamp);
      save.run("b",bot.id,child.id,"codex-app",b,"abc",timestamp,timestamp);
      const claude = path.join(tmpDir,"projects/abc"), codex = path.join(tmpDir,"sessions/2026/12/01");
      fs.mkdirSync(claude,{recursive:true}); fs.mkdirSync(codex,{recursive:true});
      const reply = { timestamp, type:"assistant", sessionId:a, message:{ id:"part", model:"test",usage:{input_tokens:10,cache_read_input_tokens:20,output_tokens:5} } };
      fs.writeFileSync(path.join(claude,`${a}.jsonl`),[reply,reply,{...reply,sessionId:b}, {...reply,timestamp:"2026-12-02T00:00:00Z",requestRef:"live"}].map(x=>JSON.stringify(x)).join("\n"));
      const ticks = [1,1,3].map(n => ({timestamp,type:"event_msg",payload:{type:"token_count", info:{total_token_usage:{input_tokens:n*90,cached_input_tokens:n*50,output_tokens:n*10}}}}));
      fs.writeFileSync(path.join(codex,`rollout-${b}.jsonl`),[{type:"session_meta",payload:{id:b}},{type:"turn_context",payload:{model:"test"}},...ticks].map(x=>JSON.stringify(x)).join("\n"));
      db.prepare(`INSERT INTO token_usage (message_id,event_key,channel_id,bot_id,runtime,model,input,output,cached,at) VALUES ('live','1',?,?,'claude-sdk','test',5,2,null,'2026-12-01T12:00:00Z')`).run(parent, bot.id);
      const dry = await backfillUsage(db,dirs);
      expect(dry.stats).toMatchObject({"claude-sdk":{records:1,tokens:35},"codex-app":{records:2,tokens:300}});
      expect((await backfillUsage(db,dirs,true)).stats).toEqual(dry.stats);
      expect((await backfillUsage(db,dirs,true)).stats).toEqual({});
      expect(db.prepare("SELECT count(*) n, sum(input+output) tokens FROM token_usage").get()).toMatchObject({n:4,tokens:342});
    } finally { db.close(); }
  });

  it("repeats a clean empty DM turn once so a swallowed reply still lands", async () => {
    const bot = daemon.botRegistry.createBot({ id: "empty-dm", name: "Empty", avatar: "", role: "", persona: "",
      runtimeType: "claude-sdk", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(`ch_dm_${bot.id}`)!;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const prompts: string[] = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "empty-dm", async *sendTurn(prompt) {
      prompts.push(prompt);
      yield { type: "turn_complete", stopReason: "end_turn", nativeStopReason: "success", nativeTurns: 0,
        finalText: prompts.length === 1 ? "" : "第二次拿到了正文" };
    }, async close() {}, async cancelTurn() {}, async resolveApproval() {} });
    try {
      const result = await engine.runBotTurn({ botId: bot.id, channel, prompt: "居中", traceId: "empty-dm", parentMessageId: null, hopDepth: 0 });
      expect(prompts).toHaveLength(2);
      expect(result.message).toMatchObject({ status: "done", content: "第二次拿到了正文" });
      expect(result.emptyReply).toBe(false);
      expect(db.prepare("SELECT attempt, action FROM empty_turns ORDER BY attempt").all()).toEqual([{ attempt: 1, action: "retry" }]);
    } finally { db.close(); }
  });

  it("still fails a DM turn that stays empty after the single retry", async () => {
    const bot = daemon.botRegistry.createBot({ id: "empty-dm-twice", name: "Empty", avatar: "", role: "", persona: "",
      runtimeType: "claude-sdk", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(`ch_dm_${bot.id}`)!;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    let turns = 0;
    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({ id: "empty-dm-twice", async *sendTurn() {
      turns++;
      yield { type: "turn_complete", stopReason: "end_turn", nativeStopReason: "success", nativeTurns: 0, finalText: "" };
    }, async close() {}, async cancelTurn() {}, async resolveApproval() {} });
    try {
      const result = await engine.runBotTurn({ botId: bot.id, channel, prompt: "居中", traceId: "empty-dm-twice", parentMessageId: null, hopDepth: 0 });
      expect(turns).toBe(2);
      expect(result.message.status).toBe("error");
      expect(result.message.content).toBe("");
      expect(result.message.error).toMatchObject({
        code: "EMPTY_REPLY",
        params: { runtimeType: "claude-sdk", attempt: 2, unsafe: "0", wake: "0" },
      });
      expect(db.prepare("SELECT attempt, action FROM empty_turns ORDER BY attempt").all())
        .toEqual([{ attempt: 1, action: "retry" }, { attempt: 2, action: "failed" }]);
    } finally { db.close(); }
  });

  it.each(["recover", "exhaust", "tool", "silent", "cancel"])("handles empty report wake: %s", async mode => {
    const bot = daemon.botRegistry.createBot({ id: "wake", name: "Wake", avatar: "", role: "", persona: "",
      runtimeType: "claude-sdk", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const parent = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const child = engine.createBotSession(bot.id, { parentSessionId: parent, runtimeType: "codex-app" });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const prompts: string[] = [];
    vi.spyOn(daemon.runtimeManager,"createSession").mockResolvedValue({ id: "wake-test", async *sendTurn(prompt) {
      prompts.push(prompt);
      if (mode === "tool") yield {type:"tool_call",toolCall:{callId:"edit",toolName:"Edit",args:{},status:"completed"}};
      yield {type:"usage",key:"same",usage:{ input:10,output:0,cached:null }};
      yield {type:"turn_complete",stopReason:mode === "cancel" ? "cancelled" : "end_turn",nativeTurns:1,
        finalText:mode === "silent" ? "NO_REPLY" : (mode === "recover" && prompts.length === 2) || prompts.length === 3 ? "summary" : "  "};
    },async close(){},async cancelTurn(){},async resolveApproval(){} });
    const state = () => db.prepare("SELECT delivery FROM subsession_tasks WHERE id='task_front'").get()?.delivery;
    try {
      for (const name of ["front","back"]) db.prepare(`INSERT INTO subsession_tasks (id,parent_id,child_id,title,state,delivery,batch_id,result,updated_at)
        VALUES (?,?,?,?,'done','pending','batch',?,'')`).run(`task_${name}`,parent,child.id,name,`${name} result`);
      engine.resumePendingForBot(bot.id);
      await vi.waitFor(() => expect(state()).toBe(["recover","silent"].includes(mode) ? "delivered" : "failed"));
      expect(prompts).toHaveLength(["recover","exhaust"].includes(mode) ? 2 : 1);
      expect(prompts.every(p=>p.includes("front result") && p.includes("back result"))).toBe(true);
      const replies = engine.listMessages(parent).filter(m=>m.senderType === "bot");
      expect(replies).toHaveLength(mode === "silent" ? 0 : 1);
      if (mode === "recover") {
        expect(replies[0]).toMatchObject({status:"done",content:"summary"});
        expect(db.prepare("SELECT COUNT(*) n FROM token_usage").get()?.n).toBe(2);
      }
      if (mode === "exhaust") {
        expect(replies[0].status).toBe("error");
        expect(replies[0].content).toBe("");
        expect(replies[0].error).toMatchObject({
          code: "EMPTY_REPLY",
          params: { attempt: 2, wake: "1" },
        });
        expect(db.prepare("SELECT action FROM empty_turns ORDER BY attempt").all()).toEqual([{action:"retry"},{action:"failed"}]);
        engine.recoverCollaboration();
        await flushImmediate();
        expect(prompts).toHaveLength(2);
        expect(engine.retryEmptyWake(parent,replies[0].id)).toBe(true);
        expect(engine.retryEmptyWake(parent,replies[0].id)).toBe(false);
        await vi.waitFor(() => expect(state()).toBe("delivered"));
        expect(prompts).toHaveLength(3);
        expect(engine.listMessages(parent).filter(m => m.senderType === "system")).toHaveLength(2);
      }
    } finally { db.close(); }
  });

  it("keeps a failed task receipt pending until a later parent turn", async () => {
    const bot = daemon.botRegistry.createBot({ id: "retry-receipt", name: "retry-receipt", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const parent = engine.getChannel(`ch_dm_${bot.id}`)!;
    const child = engine.createBotSession(bot.id, { parentSessionId: parent.id, runtimeType: "claude-sdk" });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare(`INSERT INTO subsession_tasks (id, parent_id, child_id, title, state, delivery, result, updated_at)
        VALUES ('task_retry', ?, ?, 'review', 'done', 'pending', 'review complete', '')`).run(parent.id, child.id);
    } finally { db.close(); }
    const turns = vi.spyOn(engine, "runBotTurn");
    const wakeAttempts = () => turns.mock.calls.filter(([params]) => params.traceId === "wake_task_retry").length;
    let failFirstTurn = true;
    const mock = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_rt, options) => ({
      id: options.channelId,
      async *sendTurn() {
        if (failFirstTurn) {
          failFirstTurn = false;
          throw new Error("runtime unavailable");
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "received" };
      }, async close() {}, async cancelTurn() {}, async resolveApproval() {},
    }));
    try {
      engine.resumePendingForBot(bot.id);
      await vi.waitFor(() => expect(engine.listMessages(parent.id).some(m => m.traceId === "wake_task_retry" && m.status === "error")).toBe(true));
      expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(1);
      expect(wakeAttempts()).toBe(1);
      await engine.runBotTurn({ botId: bot.id, channel: parent, traceId: "parent-followup", prompt: "continue", parentMessageId: null, hopDepth: 0 });
      await vi.waitFor(() => expect(engine.getChannel(parent.id)?.session?.pendingTasks).toBe(0));
      expect(wakeAttempts()).toBe(2);
      expect(engine.listMessages(parent.id).filter(m => m.senderType === "system")).toHaveLength(1);
    } finally {
      mock.mockRestore();
      turns.mockRestore();
    }
  });

  it("recovers a pending task receipt after restart and deduplicates a completed wake", async () => {
    const bot = daemon.botRegistry.createBot({ id: "recover", name: "recover", avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const parent = `ch_dm_${bot.id}`;
    const child = daemon.collabEngine.createBotSession(bot.id, { parentSessionId: parent, runtimeType: "claude-sdk" });
    const dbPath = path.join(tmpDir, "haoagent.db");
    const restart = async (seed: (db: DatabaseSyncType) => void) => {
      await daemon.close();
      const db = new DatabaseSync(dbPath);
      try { seed(db); } finally { db.close(); }
      daemon = await startDaemonServer({ port: 0, dataDir: tmpDir, dbPath, seedDefaults: false, watchMemoryFiles: false });
      await vi.waitFor(() => expect(daemon.collabEngine.getChannel(parent)?.session?.pendingTasks).toBe(0));
    };
    await restart(db => { db.prepare(`INSERT INTO subsession_tasks (id, parent_id, child_id, title, state, delivery, result, updated_at)
      VALUES ('task_restart', ?, ?, 'review', 'done', 'pending', 'review complete', '')`).run(parent, child.id); });
    const received = daemon.collabEngine.listMessages(parent).map(m => m.id);
    expect(received).toHaveLength(2);
    await restart(db => { db.exec("UPDATE subsession_tasks SET delivery = 'sending'"); });
    expect(daemon.collabEngine.listMessages(parent).map(m => m.id)).toEqual(received);
  });

  it("defaults manually created subsessions to ask-all even under a full-auto parent", async () => {
    const bot = daemon.botRegistry.createBot({ id: "manual-child", name: "manual-child", avatar: "", role: "", persona: "",
      runtimeType: "codex-app", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [], isMaster: false, approvalPolicy: "ask-all" });
    const parent = await daemon.collabEngine.updateSessionPermissions(`ch_dm_${bot.id}`, "full-auto");
    const res = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/sessions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeType: "claude-sdk", parentSessionId: parent.id }),
    });
    expect(res.status).toBe(201);
    expect((await res.json()).channel.session).toMatchObject({ parentSessionId: parent.id, approvalPolicy: "ask-all" });
  });

  it.each([
    { runtimeType: "acp" as const, stored: "full-auto" as const, expected: "ask-all" as const },
    { runtimeType: "pi" as const, stored: "ask-all" as const, expected: "full-auto" as const },
    { runtimeType: "pi" as const, stored: "auto-safe" as const, expected: "full-auto" as const },
  ])("normalizes legacy $runtimeType $stored policies when reading a session and when starting a turn", async ({ runtimeType, stored, expected }) => {
    const bot = daemon.botRegistry.createBot({ id: `legacy-approval-${runtimeType}-${stored}`, name: "Legacy Approval", role: "", persona: "", avatar: "",
      runtimeType, runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const channelId = `ch_dm_${bot.id}`;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare(`INSERT INTO dm_session_settings (channel_id, approval_policy) VALUES (?, ?)
        ON CONFLICT(channel_id) DO UPDATE SET approval_policy = excluded.approval_policy`).run(channelId, stored);
    } finally {
      db.close();
    }
    const engine = daemon.collabEngine;
    const channel = engine.getChannel(channelId)!;
    expect(channel.session).toMatchObject({ runtimeType, approvalPolicy: expected });

    const create = vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "legacy-approval",
      async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" }; },
      async resolveApproval() {}, async close() {}, async cancelTurn() {},
    });
    // A caller can already hold a channel snapshot with an outdated policy.
    const stalePolicy = expected === "ask-all" ? "full-auto" : "ask-all";
    await engine.runBotTurn({
      botId: bot.id,
      channel: { ...channel, session: { ...channel.session!, approvalPolicy: stalePolicy } },
      prompt: "test", traceId: "legacy-approval", parentMessageId: null, hopDepth: 0,
    });
    expect(create).toHaveBeenCalledWith(runtimeType, expect.objectContaining({ approvalPolicy: expected }));
  });

  it("keeps native sessions on rejected engine switches and stores a supported inherited policy on success", async () => {
    const bot = daemon.botRegistry.createBot({ id: "switch-approval", name: "Switch Approval", role: "", persona: "", avatar: "",
      runtimeType: "codex-app", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.createBotSession(bot.id, { runtimeType: "codex-app", approvalPolicy: "auto-safe" });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const checkHealth = vi.spyOn(daemon.runtimeManager, "checkHealth").mockResolvedValue({
      type: "pi", available: true, automaticApproval: { available: false },
    });
    try {
      db.prepare(`INSERT INTO runtime_sessions
        (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at)
        VALUES ('old-session', ?, ?, 'codex-app', 'old-native', ?, '', '')`).run(bot.id, channel.id, tmpDir);
      for (const approvalPolicy of ["auto-safe", "ask-all"] as const) {
        await expect(engine.updateSessionConfig(channel.id, { runtimeType: "pi", approvalPolicy })).rejects.toThrow("此代理不支持");
        expect(engine.getChannel(channel.id)?.session).toMatchObject({
          runtimeType: "codex-app", externalSessionId: "old-native", approvalPolicy: "auto-safe",
        });
        expect(db.prepare("SELECT status FROM runtime_sessions WHERE id = 'old-session'").get()).toMatchObject({ status: "active" });
      }
      const updated = await engine.updateSessionConfig(channel.id, { runtimeType: "pi" });
      expect(updated.session).toMatchObject({ runtimeType: "pi", approvalPolicy: "full-auto" });
      expect(updated.session?.externalSessionId).toBeUndefined();
      expect(db.prepare("SELECT approval_policy FROM dm_session_settings WHERE channel_id = ?").get(channel.id))
        .toMatchObject({ approval_policy: "full-auto" });
      expect(db.prepare("SELECT status FROM runtime_sessions WHERE id = 'old-session'").get()).toMatchObject({ status: "archived" });
    } finally {
      checkHealth.mockRestore();
      db.close();
    }
  });

  it("normalizes Pi permissions on creation, permission updates and runtime switches", async () => {
    const bot = daemon.botRegistry.createBot({ id: "pi-permissions", name: "Pi Permissions", role: "", persona: "", avatar: "",
      runtimeType: "pi", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const created = engine.createBotSession(bot.id, { runtimeType: "pi", approvalPolicy: "ask-all" });
    expect(created.session?.approvalPolicy).toBe("full-auto");
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      expect(db.prepare("SELECT approval_policy FROM dm_session_settings WHERE channel_id = ?").get(created.id))
        .toMatchObject({ approval_policy: "full-auto" });
    } finally {
      db.close();
    }

    const updated = await engine.updateSessionPermissions(created.id, "full-auto");
    expect(updated.session?.approvalPolicy).toBe("full-auto");
    await expect(engine.updateSessionPermissions(created.id, "ask-all")).rejects.toThrow("此代理不支持所选权限策略");
    await expect(engine.updateSessionPermissions(created.id, "auto-safe")).rejects.toThrow("此代理不支持");

    const switched = await engine.updateSessionConfig(created.id, { runtimeType: "codex-app" });
    expect(switched.session).toMatchObject({ runtimeType: "codex-app", approvalPolicy: "full-auto" });
    const backToPi = await engine.updateSessionConfig(created.id, { runtimeType: "pi" });
    expect(backToPi.session).toMatchObject({ runtimeType: "pi", approvalPolicy: "full-auto" });

    const dispatchBot = daemon.botRegistry.createBot({ id: "pi-dispatch", name: "Pi Dispatch", role: "", persona: "", avatar: "",
      runtimeType: "pi", runtimeConfig: {}, workspaceRoot: tmpDir, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const primary = engine.getChannel(`ch_dm_${dispatchBot.id}`)!;
    expect(primary.session?.approvalPolicy).toBe("full-auto");
    const health = vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([
      { type: "codex-app", available: true },
      { type: "pi", available: true },
    ] as ReturnType<typeof daemon.runtimeManager.getCachedHealth>);
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "pi-dispatch",
      async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" }; },
      async resolveApproval() {}, async close() {}, async cancelTurn() {},
    });
    try {
      const child = await engine.dispatchSubsession(
        { botId: dispatchBot.id, channelId: primary.id, traceId: "trc_pi_dispatch", hopDepth: 0 },
        {
          title: "Pi 派发的 Codex 子会话",
          task: "verify inherited permissions",
          runtimeType: "codex-app",
          approvalPolicy: "full-auto",
          waitResult: true,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      );
      expect(child).toMatchObject({ approval_policy: "full-auto" });
      const piChild = await engine.dispatchSubsession(
        { botId: dispatchBot.id, channelId: primary.id, traceId: "trc_pi_child", hopDepth: 0 },
        {
          title: "Pi 子会话",
          task: "verify normalized permissions",
          runtimeType: "pi",
          approvalPolicy: "ask-all",
          waitResult: true,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      );
      expect(piChild).toMatchObject({ runtime_type: "pi", approval_policy: "full-auto" });
    } finally {
      health.mockRestore();
      createSession.mockRestore();
    }
  });

  it("reads Claude context across compaction, subsequent requests and session resets", async () => {
    const cwd = path.join(tmpDir, "工作区");
    const bot = daemon.botRegistry.createBot({
      id: "meter", name: "Meter", runtimeType: "claude-sdk", workspaceRoot: cwd,
      runtimeConfig: { env: { CLAUDE_CONFIG_DIR: tmpDir } },
      approvalPolicy: "ask-all", extraMcpServers: [], isMaster: false, avatar: "", role: "", persona: "",
    });
    const channelId = `ch_dm_${bot.id}`;
    const sessionId = "11223344-1234-4321-aaaa-112233445566";
    const dir = path.join(tmpDir, "projects", cwd.replace(/[^a-z0-9]/gi, "-"));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sessionId}.jsonl`);
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare(`INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at)
        VALUES ('active', ?, ?, 'claude-sdk', ?, ?, '', '')`).run(bot.id, channelId, sessionId, cwd);
    } finally { db.close(); }
    const read = async () => {
      const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${channelId}/context-usage`);
      expect(res.status).toBe(200);
      return (await res.json()).usage;
    };
    const line = (entry: object) => JSON.stringify({ sessionId, ...entry }) + "\n";
    const assistant = { type: "assistant", requestedModel: "routing[1m]", message: {
      usage: { input_tokens: 430, cache_read_input_tokens: 86500, cache_creation_input_tokens: 28, output_tokens: 866 },
    } };
    fs.writeFileSync(file, line(assistant));
    expect(await read()).toEqual({ tokens: 87824, window: 1000000, lastCompaction: null });
    const boundary = line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", postTokens: 10276 } });
    fs.appendFileSync(file, boundary.slice(0, -3));
    expect((await read()).tokens).toBe(87824);
    fs.appendFileSync(file, boundary.slice(-3) + line({ ...assistant, isSidechain: true }));
    expect(await read()).toMatchObject({ tokens: 10276, lastCompaction: { automatic: true, tokens: 10276 } });
    fs.appendFileSync(file, line({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto" } }));
    expect((await read()).tokens).toBeNull();
    fs.appendFileSync(file, line({ ...assistant, requestedModel: "other" }));
    expect(await read()).toMatchObject({ tokens: 87824, window: null });
    daemon.collabEngine.resetChannelSession(channelId);
    expect(await read()).toBeNull();
  });

  it("does not pass a different engine's environment to native context readers", async () => {
    const bot = daemon.botRegistry.createBot({ id: "context-env", name: "Context Env", role: "", persona: "", avatar: "",
      runtimeType: "codex-app", runtimeConfig: { env: { CLAUDE_CONFIG_DIR: tmpDir } }, workspaceRoot: tmpDir,
      isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
    const engine = daemon.collabEngine;
    const channel = engine.createBotSession(bot.id, { runtimeType: "claude-sdk" });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare(`INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at)
        VALUES ('context-env', ?, ?, 'claude-sdk', 'claude-native', ?, '', '')`).run(bot.id, channel.id, tmpDir);
    } finally {
      db.close();
    }
    const readContext = vi.spyOn(daemon.runtimeManager, "readContextUsage").mockResolvedValue(null);
    await engine.getChannelContextUsage(channel.id);
    expect(readContext).toHaveBeenCalledWith("claude-sdk", expect.objectContaining({
      externalSessionId: "claude-native", env: undefined,
    }));
  });

  it("retains legacy primary chats and isolates provider state and active turns per direct conversation", async () => {
    const dbPath = path.join(tmpDir, "haoagent.db");
    const bot = daemon.botRegistry.createBot({
      id: "session-bot", name: "Session Bot", avatar: "orbit", role: "test", persona: "test",
      runtimeType: "codex-app", runtimeConfig: {}, approvalPolicy: "full-auto", workspaceRoot: "",
      extraMcpServers: [], isMaster: false,
    });
    const primaryId = `ch_dm_${bot.id}`;
    const legacy = new DatabaseSync(dbPath);
    legacy.prepare(`INSERT INTO messages
      (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
      VALUES ('legacy-message', ?, 'legacy-trace', 'user', 'legacy history', 'done', '2025-01-01', '2025-01-01')`).run(primaryId);
    legacy.prepare(`INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, last_active_at, created_at)
      VALUES ('legacy-session', ?, ?, 'codex-app', 'legacy-native', ?, '2025-01-01', '2025-01-01')`).run(bot.id, primaryId, tmpDir);
    const oldChild = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: primaryId });
    legacy.exec("DROP INDEX IF EXISTS idx_channels_parent_session");
    legacy.exec("ALTER TABLE channels DROP COLUMN parent_session_id");
    legacy.exec("DROP TABLE dm_session_settings");
    legacy.close();
    await daemon.close();
    daemon = await startDaemonServer({ port: 0, dataDir: tmpDir, dbPath, seedDefaults: false, watchMemoryFiles: false });
    const engine = daemon.collabEngine;
    expect(engine.getChannel(oldChild.id)?.session).toMatchObject({ primary: false, parentSessionId: primaryId });
    const a = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const b = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const c = engine.createBotSession(bot.id, { runtimeType: "claude-sdk" });
    expect(new Set([primaryId, a.id, b.id, c.id]).size).toBe(4);
    expect(engine.getChannel(primaryId)?.session).toMatchObject({ primary: true, approvalPolicy: "ask-all" });
    expect(engine.listMessages(primaryId).map((message) => message.content)).toEqual(["legacy history"]);
    expect([a, b, c].map((session) => engine.listMessages(session.id))).toEqual([[], [], []]);

    const gates = new Map<string, () => void>();
    const mock = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (runtimeType, options) => ({
      id: options.channelId,
      async *sendTurn(prompt) {
        yield { type: "session_ready", externalSessionId: options.resumeExternalSessionId || `native-${options.channelId}` };
        if (prompt === "hold") await new Promise<void>((resolve) => gates.set(options.channelId, resolve));
        yield { type: "turn_complete", stopReason: "end_turn", finalText: `${runtimeType}:${prompt}` };
      },
      async resolveApproval() {},
      async cancelTurn() { gates.get(options.channelId)?.(); },
      async close() {},
    }));
    const run = (channel: typeof a, prompt: string) => engine.runBotTurn({
      botId: bot.id, channel, prompt, traceId: `trace-${channel.id}-${prompt}`, parentMessageId: null, hopDepth: 0,
    });
    const aFirst = run(a, "hold");
    await vi.waitFor(() => expect(gates.has(a.id)).toBe(true));
    await expect(run(a, "overlap")).rejects.toThrow("活动轮次");
    await engine.updateSessionPermissions(a.id, "full-auto");
    expect(mock.mock.calls[0][1].approvalPolicy).toBe("ask-all");
    await Promise.all([run(b, "b-only"), run(c, "c-only"), run(engine.getChannel(primaryId)!, "legacy-turn")]);
    expect(engine.getChannel(a.id)?.session?.busy).toBe(true);
    expect(engine.getChannel(b.id)?.session?.busy).toBe(false);
    expect(daemon.botRegistry.getBot(bot.id)?.status).toBe("busy");
    gates.get(a.id)?.();
    await aFirst;
    await run(a, "a-resumed");
    expect(mock.mock.calls.find(([, options]) => options.channelId === b.id)?.[1].resumeExternalSessionId).toBeUndefined();
    expect(mock.mock.calls.find(([, options]) => options.channelId === c.id)?.[1].resumeExternalSessionId).toBeUndefined();
    expect(mock.mock.calls.find(([, options]) => options.channelId === primaryId)?.[1].resumeExternalSessionId).toBe("legacy-native");
    expect(mock.mock.calls.at(-1)?.[1]).toMatchObject({
      approvalPolicy: "full-auto", cwd: path.join(tmpDir, "bots", bot.id, "workspace"), resumeExternalSessionId: `native-${a.id}`,
    });
    expect(engine.listMessages(b.id).map((message) => message.content)).toEqual(["codex-app:b-only"]);
    expect(engine.listMessages(c.id).map((message) => message.content)).toEqual(["claude-sdk:c-only"]);
    expect(engine.listMessages(primaryId).some((message) => message.content === "legacy history")).toBe(true);

    // reuseEmpty: true should reuse an existing empty session instead of creating duplicates
    const emptyCodex = engine.createBotSession(bot.id, { runtimeType: "codex-app", reuseEmpty: true });
    const reusedCodex = engine.createBotSession(bot.id, { runtimeType: "codex-app", reuseEmpty: true });
    expect(reusedCodex.id).toBe(emptyCodex.id);
    // Different runtime still creates its own empty session and reuses that one on repeat
    const emptyClaude = engine.createBotSession(bot.id, { runtimeType: "claude-sdk", reuseEmpty: true });
    expect(emptyClaude.id).not.toBe(emptyCodex.id);
    expect(engine.createBotSession(bot.id, { runtimeType: "claude-sdk", reuseEmpty: true }).id).toBe(emptyClaude.id);
  });

  it("supports multi-bot group collaboration, Hub MCP delegation, and isolated bot memory", async () => {
    const master = daemon.botRegistry.createBot({
      id: "bot_master",
      name: "浩总管",
      avatar: "🧭",
      role: "总控协调者",
      persona: "你是主 Bot",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const backend = daemon.botRegistry.createBot({
      id: "bot_be",
      name: "后端 Bot",
      avatar: "⚙️",
      role: "后端开发",
      persona: "你是后端 Bot",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "核心项目群",
      masterBotId: master.id,
      memberBotIds: [master.id, backend.id],
      workspaceRoot: tmpDir,
      maxHops: 2,
    });

    // 通过 Hub MCP HTTP 接口模拟 bot_master 调用 save_memory 与 send_to_bot
    const masterToken = daemon.tokenRegistry.issue({
      botId: master.id,
      channelId: group.id,
      traceId: "trc_test_1",
      hopDepth: 0,
    });

    // 1. bot_master 保存专属记忆
    const saveRes = await fetch(`${daemon.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${masterToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: { content: "主控约定：上线前必须跑全量单测", category: "decision", importance: 5 },
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    // 2. bot_be 无法通过 Hub MCP 查到 bot_master 的专属记忆
    const beToken = daemon.tokenRegistry.issue({
      botId: backend.id,
      channelId: group.id,
      traceId: "trc_test_1",
      hopDepth: 1,
    });
    const searchRes = await fetch(`${daemon.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${beToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "search_memory",
          arguments: { query: "上线前 全量单测" },
        },
      }),
    });
    const searchJson = (await searchRes.json()) as { result: { content: Array<{ text: string }> } };
    const parsedSearch = JSON.parse(searchJson.result.content[0].text) as { results: unknown[] };
    expect(parsedSearch.results).toHaveLength(0);

    // 3. bot_master 通过 Hub MCP send_to_bot 委派给 bot_be，并在群聊留痕
    const delegateRes = await fetch(`${daemon.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${masterToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "send_to_bot",
          arguments: {
            target_bot_id: backend.id,
            message: "请检查 SQLite FTS5 索引状态",
            wait_reply: true,
          },
        },
      }),
    });
    const delegateJson = (await delegateRes.json()) as { result: { content: Array<{ text: string }> } };
    const delegateOutput = JSON.parse(delegateJson.result.content[0].text) as {
      status: string;
      reply_text: string;
    };
    expect(delegateOutput.status).toBe("completed");
    expect(delegateOutput.reply_text).toContain("后端 Bot");

    const history = daemon.collabEngine.listMessages(group.id);
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history.some((m) => m.senderBotId === master.id && m.targetBotId === backend.id)).toBe(true);
    expect(history.some((m) => m.senderBotId === backend.id)).toBe(true);
  });

  it("parses custom MCP URLs, CLI commands, and JSON configs accurately", () => {
    const urlRes = parseMcpServerInput("https://mcp.context7.com/mcp");
    expect(urlRes.ok).toBe(true);
    expect(urlRes.kind).toBe("url");
    expect(urlRes.servers).toHaveLength(1);
    expect(urlRes.servers[0]).toMatchObject({
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    });

    const cmdRes = parseMcpServerInput('GITHUB_TOKEN=abc npx -y @modelcontextprotocol/server-filesystem "D:\\My Docs"');
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.kind).toBe("command");
    expect(cmdRes.servers[0]).toMatchObject({
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\My Docs"],
      env: { GITHUB_TOKEN: "abc" },
    });

    const jsonRes = parseMcpServerInput(
      JSON.stringify({
        mcpServers: {
          playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
          linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer tok" } },
        },
      })
    );
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.kind).toBe("json");
    expect(jsonRes.servers).toHaveLength(2);
    expect(jsonRes.servers[0].name).toBe("playwright");
    expect(jsonRes.servers[1]).toMatchObject({
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: "Bearer tok" },
    });
  });

  it("discovers MCP servers across Claude, Codex, and Antigravity configs and exposes API", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-home-"));
    try {
      fs.writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            "kimi-cu": { command: "npx", args: ["-y", "kimi-cu"] },
          },
        })
      );
      fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, ".codex", "config.toml"),
        `[mcp_servers."kimi-cu"]\ncommand = "npx"\nargs = ["-y", "kimi-cu"]\n`
      );
      fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity"), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "kimi-cu": { command: "npx", args: ["-y", "kimi-cu"] },
            "docs-http": { url: "https://mcp.context7.com/mcp" },
          },
        })
      );

      const res = discoverLocalMcpServers(new Set(["docs-http"]), fakeHome);
      expect(res.scannedSources).toEqual(expect.arrayContaining(["Claude", "Codex", "Antigravity"]));
      const kimi = res.servers.find((s) => s.key === "kimi-cu");
      expect(kimi).toBeDefined();
      expect(kimi?.sources).toEqual(["Claude", "Antigravity", "Codex"]);
      expect(kimi?.imported).toBe(false);

      const docs = res.servers.find((s) => s.key === "docs-http");
      expect(docs?.imported).toBe(true);
      expect(docs?.transport).toBe("http");
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }

    const apiRes = await fetch(`${daemon.baseUrl}/api/v1/mcp-servers/discovered`);
    expect(apiRes.status).toBe(200);
    const body = (await apiRes.json()) as { servers: unknown[]; scannedSources: string[] };
    expect(Array.isArray(body.servers)).toBe(true);
    expect(Array.isArray(body.scannedSources)).toBe(true);
  });

  it("auto-creates dedicated group workspace, syncs CHAT.md, and exposes group file APIs", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "bot_grp_ws",
      name: "群测试助手",
      avatar: "",
      role: "测试",
      persona: "你是测试助手",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const createRes = await fetch(`${daemon.baseUrl}/api/v1/channels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "group",
        name: "相亲相爱一家人",
        memberBotIds: [bot.id],
        masterBotId: bot.id,
        workspaceRoot: "",
        maxHops: 3,
      }),
    });
    expect(createRes.status).toBe(201);
    const { channel } = (await createRes.json()) as {
      channel: { id: string; workspaceRoot: string };
    };
    expect(channel.workspaceRoot).toContain(path.join("groups", channel.id, "workspace"));
    expect(fs.existsSync(channel.workspaceRoot)).toBe(true);

    const filesRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files`);
    expect(filesRes.status).toBe(200);
    const filesJson = (await filesRes.json()) as {
      tree: Array<{ name: string; type: string }>;
    };
    const names = filesJson.tree.map((n) => n.name);
    expect(names).toEqual(
      expect.arrayContaining(["workspace", "transcript.jsonl", "README.md", "group.json"])
    );

    // Write a deliverable file inside group workspace/
    const putRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=${encodeURIComponent("workspace/plan.md")}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# 群协作计划\n\n共同推进项目" }),
      }
    );
    expect(putRes.status).toBe(200);

    const readRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=${encodeURIComponent("workspace/plan.md")}`
    );
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { content: string; readonly: boolean };
    expect(readJson.readonly).toBe(false);
    expect(readJson.content).toContain("群协作计划");

    // Send a user message and confirm structured transcript.jsonl updates
    const msgRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "大家好，今天一起整理文档" }),
    });
    expect(msgRes.status).toBe(202);

    const chatRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=transcript.jsonl`
    );
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as { content: string; readonly: boolean };
    expect(chatJson.readonly).toBe(true);
    const records = chatJson.content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { content: string });
    expect(records.some((r) => r.content.includes("大家好，今天一起整理文档"))).toBe(true);
  });

  it("forks a DM session up to a specific message without mutating original history", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "bot_fork_test",
      name: "分支测试助手",
      avatar: "",
      role: "测试",
      persona: "你是测试助手",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const dmId = `ch_dm_${bot.id}`;
    const waitIdle = async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const ch = daemon.collabEngine.getChannel(dmId);
        const msgs = daemon.collabEngine.listMessages(dmId);
        if (!ch?.session?.busy && msgs.every((m) => m.status !== "streaming")) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for DM session to become idle");
    };

    await daemon.collabEngine.handleUserMessage(dmId, {
      content: "第一轮提问",
      attachments: [],
      sourceGateway: "desktop",
    });
    await waitIdle();
    const afterFirst = daemon.collabEngine.listMessages(dmId);
    expect(afterFirst.length).toBeGreaterThanOrEqual(2);
    const forkPointId = afterFirst[afterFirst.length - 1].id;

    await daemon.collabEngine.handleUserMessage(dmId, {
      content: "第二轮提问",
      attachments: [],
      sourceGateway: "desktop",
    });
    await waitIdle();
    const afterSecond = daemon.collabEngine.listMessages(dmId);
    expect(afterSecond.length).toBeGreaterThan(afterFirst.length);

    const forkRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${dmId}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ upToMessageId: forkPointId }),
    });
    expect(forkRes.status).toBe(201);
    const forkBody = (await forkRes.json()) as {
      channel: { id: string; type: string; memberBotIds: string[] };
      copiedCount: number;
    };
    expect(forkBody.channel.id).not.toBe(dmId);
    expect(forkBody.channel.type).toBe("dm");
    expect(forkBody.channel.memberBotIds).toEqual([bot.id]);
    expect(forkBody.copiedCount).toBe(afterFirst.length);

    const forkedMessages = daemon.collabEngine.listMessages(forkBody.channel.id);
    expect(forkedMessages).toHaveLength(afterFirst.length);
    expect(forkedMessages.some((m) => m.content.includes("第一轮提问"))).toBe(true);
    expect(forkedMessages.some((m) => m.content.includes("第二轮提问"))).toBe(false);
    // Original channel stays intact
    expect(daemon.collabEngine.listMessages(dmId)).toHaveLength(afterSecond.length);
  });

  it("rejects sendToBot to a busy bot without inserting orphan mirrored messages", async () => {
    const botA = daemon.botRegistry.createBot({
      id: "bot_busy_a",
      name: "忙测A",
      avatar: "",
      role: "测试",
      persona: "你是测试助手A",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const botB = daemon.botRegistry.createBot({
      id: "bot_busy_b",
      name: "忙测B",
      avatar: "",
      role: "测试",
      persona: "你是测试助手B",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const dmA = `ch_dm_${botA.id}`;

    // Start a real turn on botA so botA is actively busy in dmA
    await daemon.collabEngine.handleUserMessage(dmA, {
      content: "测试并发防护",
      attachments: [],
      sourceGateway: "desktop",
    });

    const beforeCount = daemon.collabEngine.listMessages(dmA).length;
    await expect(
      daemon.collabEngine.sendToBot(
        {
          botId: botB.id,
          channelId: dmA,
          traceId: "trc_busy_guard",
          hopDepth: 1,
        },
        {
          targetBotId: botA.id,
          message: "不应产生孤儿镜像消息",
          waitReply: true,
          notifyOnComplete: true,
          timeoutSec: 30,
          mirrorToChannel: true,
        }
      )
    ).rejects.toThrow("已有活动轮次");

    // Verify no orphan dispatch message was inserted into dmA
    const afterMessages = daemon.collabEngine.listMessages(dmA);
    expect(afterMessages.length).toBe(beforeCount);
    expect(afterMessages.some((m) => m.content.includes("不应产生孤儿镜像消息"))).toBe(false);

    // Wait for botA's turn to settle cleanly before teardown
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const ch = daemon.collabEngine.getChannel(dmA);
      if (!ch?.session?.busy) break;
      await new Promise((r) => setTimeout(r, 25));
    }
  });

  it("injects incremental missed group messages when an existing bot is mentioned again", async () => {
    const botA = daemon.botRegistry.createBot({
      id: "bot_grp_a",
      name: "群成员A",
      avatar: "",
      role: "架构",
      persona: "你是A",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const botB = daemon.botRegistry.createBot({
      id: "bot_grp_b",
      name: "群成员B",
      avatar: "",
      role: "前端",
      persona: "你是B",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "增量上下文测试群",
      masterBotId: botA.id,
      memberBotIds: [botA.id, botB.id],
      workspaceRoot: "",
      maxHops: 4,
    });

    const waitGroupIdle = async (expectedMinMessages: number) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const msgs = daemon.collabEngine.listMessages(group.id);
        if (msgs.length >= expectedMinMessages && msgs.every((m) => m.status !== "streaming")) {
          return msgs;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for group messages");
    };

    // 1. First turn: mention botA (creates runtime_sessions entry for botA)
    await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@bot_grp_a 先打个招呼",
      attachments: [],
      sourceGateway: "desktop",
    });
    const after1 = await waitGroupIdle(2);

    // 2. Second turn: talk to botB while botA is silent
    await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@bot_grp_b 决定改用深蓝色主题",
      attachments: [],
      sourceGateway: "desktop",
    });
    const after2 = await waitGroupIdle(after1.length + 2);

    // 3. Third turn: mention botA again -> should receive missed messages since its last reply
    await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@bot_grp_a 你觉得怎么样",
      attachments: [],
      sourceGateway: "desktop",
    });
    const after3 = await waitGroupIdle(after2.length + 2);
    const botAThirdReply = [...after3].reverse().find((m) => m.senderBotId === botA.id);
    expect(botAThirdReply?.content).toContain("自你上次发言以来，群内新增的对话记录");
    expect(botAThirdReply?.content).toContain("决定改用深蓝色主题");

    // 4. Fourth turn: immediately mention botA again with zero missed messages -> no catch-up header
    await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@bot_grp_a 好的谢谢",
      attachments: [],
      sourceGateway: "desktop",
    });
    const after4 = await waitGroupIdle(after3.length + 2);
    const botAFourthReply = [...after4].reverse().find((m) => m.senderBotId === botA.id);
    expect(botAFourthReply?.content).not.toContain("自你上次发言以来，群内新增的对话记录");
  });

  it("wakes all enabled member bots in a group when mentioning @所有人 or @all", async () => {
    const bot1 = daemon.botRegistry.createBot({
      id: "grp_all_1",
      name: "一号",
      avatar: "🤖",
      role: "研发",
      persona: "研发",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const bot2 = daemon.botRegistry.createBot({
      id: "grp_all_2",
      name: "二号",
      avatar: "🧪",
      role: "测试",
      persona: "测试",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const bot3 = daemon.botRegistry.createBot({
      id: "grp_all_3",
      name: "三号",
      avatar: "⏸️",
      role: "已暂停",
      persona: "暂停测试",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    daemon.botRegistry.updateBot(bot3.id, { enabled: false });

    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "全员群",
      memberBotIds: [bot1.id, bot2.id, bot3.id],
      masterBotId: bot1.id,
      workspaceRoot: tmpDir,
    });

    const waitAllSettled = async (minMessages: number) => {
      for (let i = 0; i < 60; i++) {
        const msgs = daemon.collabEngine.listMessages(group.id);
        if (msgs.length >= minMessages && msgs.every((m) => m.status !== "streaming" && m.status !== "queued")) {
          return msgs;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      throw new Error("Timed out waiting for group @all messages");
    };

    const resCn = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@所有人 汇报一下当前进度",
      attachments: [],
      sourceGateway: "desktop",
    });
    expect(resCn.triggeredBotIds).toEqual([bot1.id, bot2.id]);
    const afterCn = await waitAllSettled(3);

    const resEn = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "@all please sync",
      attachments: [],
      sourceGateway: "desktop",
    });
    expect(resEn.triggeredBotIds).toEqual([bot1.id, bot2.id]);
    const afterEn = await waitAllSettled(afterCn.length + 3);

    // Must not falsely trigger all bots on email or prefix like @allow
    const resEmail = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "联系 user@all.com 并检查 @allow 规则",
      attachments: [],
      sourceGateway: "desktop",
    });
    expect(resEmail.triggeredBotIds).toEqual([bot1.id]);
    await waitAllSettled(afterEn.length + 2);
  });

  function createReplyTestGroup(count: number) {
    const ids = Array.from({ length: count }, (_, index) => {
      const id = `reply_${index + 1}`;
      return daemon.botRegistry.createBot({
        id, name: `成员 ${index + 1}`, avatar: "🤖", role: "", persona: "",
        runtimeType: "mock", runtimeConfig: {}, workspaceRoot: tmpDir, extraMcpServers: [],
        isMaster: index === 0, approvalPolicy: "auto-safe",
      }).id;
    });
    const group = daemon.collabEngine.createChannel({
      type: "group", name: "多 Bot 回复", memberBotIds: ids, masterBotId: ids[0], workspaceRoot: tmpDir,
    });
    return { group, ids, engine: daemon.collabEngine };
  }

  it("limits parallel group replies, preserves their slots, and cancels pending Bots with the round", async () => {
    const { group, ids, engine } = createReplyTestGroup(8);
    const started = new Map<string, () => void>();
    const mock = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_runtime, options) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      return {
        id: options.botId,
        async *sendTurn() {
          started.set(options.botId, release);
          await hold;
          yield { type: "text_delta", text: `回复 ${options.botId}` };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: `回复 ${options.botId}` };
        },
        async cancelTurn() { release(); }, async close() {}, async resolveApproval() {},
      };
    });
    try {
      const { userMessage } = await engine.handleUserMessage(group.id, { content: `${ids.map((id) => `@${id}`).join(" ")} 各自回答` });
      const replies = () => engine.listMessages(group.id).filter((message) => message.parentMessageId === userMessage!.id);
      await vi.waitFor(() => expect(started.size).toBe(6));
      const slotIds = replies().map((message) => message.id);
      expect(replies().map((message) => message.status)).toEqual(["streaming", "streaming", "streaming", "streaming", "streaming", "streaming", "queued", "queued"]);
      started.get(ids[1])!();
      await vi.waitFor(() => expect(started.has(ids[6])).toBe(true));
      expect(replies()[1]).toMatchObject({ status: "done", content: `回复 ${ids[1]}` });
      expect(started.has(ids[7])).toBe(false);

      await engine.cancelChannel(group.id);
      expect(replies().map((message) => message.id)).toEqual(slotIds);
      expect(replies().map((message) => message.status)).toEqual(["cancelled", "done", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
      expect(started.has(ids[7])).toBe(false);
      const history = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/messages?limit=2&includeGroupReplies=1`);
      expect((await history.json()).messages.map((message: { id: string }) => message.id))
        .toEqual([userMessage!.id, ...slotIds]);

      const fork = engine.forkChannelSession(group.id);
      const [copiedUser, ...copiedReplies] = engine.listMessages(fork.channel.id);
      expect(copiedReplies.map((message) => message.senderBotId)).toEqual(ids);
      expect(copiedReplies.every((message) => message.parentMessageId === copiedUser.id && message.groupReplyMode === "parallel")).toBe(true);
    } finally {
      await engine.cancelChannel(group.id);
      mock.mockRestore();
    }
  });

  it("hands off the upstream result in the requested order, blocks dependents on failure, and preserves a queued reply plan", async () => {
    const { group, ids: [first, second, third], engine } = createReplyTestGroup(3);
    const turns: Array<{ id: string; prompt: string }> = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const mock = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_runtime, options) => ({
      id: options.botId,
      async *sendTurn(prompt) {
        turns.push({ id: options.botId, prompt });
        if (options.botId === second && prompt.includes("第一轮")) await hold;
        if (options.botId === first && prompt.includes("第一轮") && !prompt.includes("第二轮")) {
          yield { type: "turn_complete", stopReason: "error", finalText: "执行失败" };
        } else {
          yield { type: "turn_complete", stopReason: "end_turn", finalText: `上游产出 ${options.botId}` };
        }
      },
      async cancelTurn() { release(); }, async close() {}, async resolveApproval() {},
    }));
    const send = (input: object) => fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/messages`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    });
    try {
      const response = await send({ content: "@所有人 第一轮", groupReply: { mode: "sequential", order: [second, first, third] } });
      expect(response.status).toBe(202);
      const { userMessage, triggeredBotIds } = await response.json();
      expect(triggeredBotIds).toEqual([second, first, third]);
      await vi.waitFor(() => expect(turns.map((turn) => turn.id)).toEqual([second]));
      expect(engine.listMessages(group.id).filter((message) => message.parentMessageId === userMessage.id)
        .map((message) => message.status)).toEqual(["streaming", "queued", "queued"]);

      const queued = await send({ content: `@${first} @${third} 第二轮`, groupReply: { mode: "sequential", order: [third, first] } });
      expect(await queued.json()).toMatchObject({ queued: true, queueItem: { groupReply: { order: [third, first] } } });
      release();
      await vi.waitFor(() => expect(turns.map((turn) => turn.id)).toEqual([second, first, third, first]));
      expect(turns[1].prompt).toContain(`上游产出 ${second}`);
      expect(turns[3].prompt).toContain(`上游产出 ${third}`);
      const replies = engine.listMessages(group.id).filter((message) => message.parentMessageId === userMessage.id);
      expect(replies.map((message) => message.status)).toEqual(["done", "error", "blocked"]);
      expect(replies[2].content).toContain("成员 1");
      await vi.waitFor(() => expect(engine.listMessages(group.id).at(-1)?.status).toBe("done"));
    } finally {
      release();
      await engine.cancelChannel(group.id);
      mock.mockRestore();
    }
  });

  it("auto-renames default subsessions on first message and orchestrates multi-engine subsessions from primary", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "orch_bot",
      name: "总控助手",
      avatar: "cat",
      role: "全栈编排",
      persona: "你是主会话协调者",
      runtimeType: "codex-app",
      runtimeConfig: {},
      approvalPolicy: "full-auto",
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: true,
    });
    const primaryId = `ch_dm_${bot.id}`;

    const capturedStarts: Array<{
      runtimeType: string;
      channelId: string;
      model?: string;
      reasoningEffort?: string;
      approvalPolicy?: string;
    }> = [];

    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (runtimeType, options) => {
      capturedStarts.push({
        runtimeType,
        channelId: options.channelId,
        model: options.runtimeConfig.model,
        reasoningEffort: options.runtimeConfig.reasoningEffort,
        approvalPolicy: options.approvalPolicy,
      });
      return {
        id: options.channelId,
        async *sendTurn(prompt) {
          yield { type: "session_ready", externalSessionId: `ext-${options.channelId}` };
          yield {
            type: "turn_complete",
            stopReason: "end_turn",
            finalText: `[${runtimeType}@${options.cwd}|${options.runtimeConfig.model ?? "default"}|${options.runtimeConfig.reasoningEffort ?? "default"}] done: ${prompt.slice(0, 40)}`,
          };
        },
        async resolveApproval() {},
        async cancelTurn() {},
        async close() {},
      };
    });

    // 1. Default-named subsession should auto-rename on first user message
    const sub = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: primaryId });
    expect(sub.name).toMatch(/^Codex (新会话|new session)$/);
    await daemon.collabEngine.handleUserMessage(sub.id, {
      content: "帮我重构用户登录鉴权模块，顺便补一下单元测试",
      attachments: [],
      sourceGateway: "desktop",
    });
    const renamed = daemon.collabEngine.getChannel(sub.id)!;
    expect(renamed.name).toBe("帮我重构用户登录鉴权模块，顺便补一下单元测试");
    await vi.waitFor(() => expect(daemon.collabEngine.getChannel(sub.id)?.session?.busy).toBe(false));

    // 2. Primary session dispatches parallel Codex (strong model + xhigh) + Claude Code (fast model + low) subsessions
    await daemon.collabEngine.updateSessionPermissions(primaryId, "full-auto");
    const primaryCtx = { botId: bot.id, channelId: primaryId, traceId: "trc_orch", hopDepth: 0 };
    const d1 = await daemon.collabEngine.dispatchSubsession(primaryCtx, {
      title: "架构方案 Plan",
      task: "先构建登录模块实现方案",
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
      reasoningEffort: "xhigh",
      approvalPolicy: "ask-all",
      waitResult: false,
      notifyOnComplete: false,
      timeoutSec: 60,
    });
    const d2 = await daemon.collabEngine.dispatchSubsession(primaryCtx, {
      title: "快速代码实现",
      task: "按方案实现前端页面",
      runtimeType: "claude-sdk",
      model: "claude-haiku-4-5",
      reasoningEffort: "low",
      approvalPolicy: "full-auto",
      waitResult: false,
      notifyOnComplete: false,
      timeoutSec: 60,
    });
    expect(d1.status).toBe("dispatched");
    expect(d2.status).toBe("dispatched");
    expect(d1).toMatchObject({
      runtime_type: "codex-app",
      model: "gpt-6.2-sol",
      reasoning_effort: "xhigh",
      approval_policy: "ask-all",
    });
    expect(d2).toMatchObject({
      runtime_type: "claude-sdk",
      model: "claude-haiku-4-5",
      reasoning_effort: "low",
      approval_policy: "full-auto",
    });

    const waited = (await daemon.collabEngine.waitSubsessions(primaryCtx, {
      sessionIds: [String(d1.session_id), String(d2.session_id)],
      timeoutSec: 60,
    })) as { results: Array<{ session_id: string; runtime_type: string; status: string; reply_text: string }> };

    expect(waited.results).toHaveLength(2);
    expect(waited.results[0]).toMatchObject({
      session_id: d1.session_id,
      runtime_type: "codex-app",
      status: "completed",
    });
    expect(waited.results[0].reply_text).toContain(`[codex-app@${tmpDir}|gpt-6.2-sol|xhigh]`);
    expect(waited.results[1]).toMatchObject({
      session_id: d2.session_id,
      runtime_type: "claude-sdk",
      status: "completed",
    });
    expect(waited.results[1].reply_text).toContain(`[claude-sdk@${tmpDir}|claude-haiku-4-5|low]`);
    expect(capturedStarts.find((s) => s.channelId === d1.session_id)).toMatchObject({
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
      reasoningEffort: "xhigh",
      approvalPolicy: "ask-all",
    });
    expect(capturedStarts.find((s) => s.channelId === d2.session_id)).toMatchObject({
      runtimeType: "claude-sdk",
      model: "claude-haiku-4-5",
      reasoningEffort: "low",
      approvalPolicy: "full-auto",
    });

    // Updating a subsession's model/effort independently does not mutate the primary bot config
    const updatedD2 = await daemon.collabEngine.updateSessionConfig(String(d2.session_id), {
      model: "claude-opus-4-6",
      reasoningEffort: "max",
    });
    expect(updatedD2.session).toMatchObject({
      runtimeType: "claude-sdk",
      model: "claude-opus-4-6",
      reasoningEffort: "max",
    });
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBeUndefined();

    // 3. listSubsessions exposes all created subsessions with their model/effort/policy
    const listed = (await daemon.collabEngine.listSubsessions(primaryCtx, {
      includeLastReply: true,
    })) as {
      is_primary_session: boolean;
      subsessions: Array<{ session_id: string; title: string; model: string | null; reasoning_effort: string | null }>;
    };
    expect(listed.is_primary_session).toBe(true);
    expect(listed.subsessions.map((s) => s.title)).toEqual(
      expect.arrayContaining(["架构方案 Plan", "快速代码实现"])
    );
    expect(listed.subsessions.find((s) => s.session_id === d1.session_id)).toMatchObject({
      model: "gpt-6.2-sol",
      reasoning_effort: "xhigh",
    });

    const primaryReports = daemon.collabEngine.listMessages(primaryId);
    expect(primaryReports.flatMap((message) => message.blocks ?? [])).toMatchObject([
      { type: "subsession", kind: "report", taskId: d1.task_id, state: "done" },
      { type: "subsession", kind: "report", taskId: d2.task_id, state: "done" },
    ]);
    // A second coordinator uses the public creation route, with its own workers and callbacks.
    const response = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/sessions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtimeType: "claude-sdk" }),
    });
    expect(response.status).toBe(201);
    const second = (await response.json()).channel;
    expect(second.session.primary).toBe(true);
    const secondCtx = { ...primaryCtx, channelId: second.id };
    const job = { title: "review", task: "review", waitResult: false, notifyOnComplete: true, timeoutSec: 30 };
    const own = await daemon.collabEngine.dispatchSubsession(secondCtx, job);
    expect(daemon.collabEngine.getChannel(String(own.session_id))?.session).toMatchObject({
      primary: false, parentSessionId: second.id, runtimeType: "claude-sdk",
    });
    await vi.waitFor(() => expect(daemon.collabEngine.listMessages(second.id).some(m => m.status === "done" && m.senderType === "bot")).toBe(true));
    expect(daemon.collabEngine.listMessages(primaryId)).toEqual(primaryReports);
    expect((await daemon.collabEngine.listSubsessions(secondCtx, { includeLastReply: true })).subsessions).toEqual([
      expect.objectContaining({ session_id: own.session_id }),
    ]);
    await expect(daemon.collabEngine.dispatchSubsession(secondCtx, { ...job, sessionId: String(d1.session_id) })).rejects.toThrow("当前主会话");
    expect((await daemon.collabEngine.waitSubsessions(secondCtx, { sessionIds: [String(d1.session_id)], timeoutSec: 30 })).results)
      .toEqual([expect.objectContaining({ status: "error" })]);
    expect(() => daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: String(own.session_id) })).toThrow();

    // 4. Subsession cannot recursively dispatch new subsessions
    await expect(
      daemon.collabEngine.dispatchSubsession(
        { botId: bot.id, channelId: String(d1.session_id), traceId: "trc_nested", hopDepth: 1 },
        {
          title: "禁止嵌套",
          task: "should fail",
          waitResult: true,
          notifyOnComplete: false,
          timeoutSec: 30,
        }
      )
    ).rejects.toThrow("只有 Bot 的主会话可以创建并派发分会话");

    // 5. Subsession approvalPolicy is clamped to caller primary session ceiling (no privilege escalation)
    await daemon.collabEngine.updateSessionPermissions(primaryId, "ask-all");
    const clamped = await daemon.collabEngine.dispatchSubsession(primaryCtx, {
      title: "权限降级校验",
      task: "verify clamp",
      runtimeType: "claude-sdk",
      approvalPolicy: "full-auto",
      waitResult: true,
      notifyOnComplete: false,
      timeoutSec: 30,
    });
    expect(clamped).toMatchObject({ approval_policy: "ask-all" });
    const childCh = daemon.collabEngine.getChannel(String(clamped.session_id));
    expect(childCh?.session?.taskProgress?.createdAt).toBeTruthy();
  });

  it("persists BotDispatchTimelineBlock for both completed and failed sendToBot calls", async () => {
    const botA = daemon.botRegistry.createBot({
      id: "bot_tl_a",
      name: "主控A",
      avatar: "",
      role: "架构",
      persona: "测试A",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const botB = daemon.botRegistry.createBot({
      id: "bot_tl_b",
      name: "协作B",
      avatar: "",
      role: "后端",
      persona: "测试B",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "时间线测试群",
      masterBotId: botA.id,
      memberBotIds: [botA.id, botB.id],
      workspaceRoot: "",
      maxHops: 4,
    });

    const originalCreate = daemon.runtimeManager.createSession.bind(daemon.runtimeManager);
    let dispatchId: unknown;
    let intercepted = false;
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (runtimeType, options) => {
      if (options.botId === botA.id && options.channelId === group.id && !intercepted) {
        intercepted = true;
        return {
          id: options.channelId,
          async *sendTurn() {
            yield { type: "session_ready", externalSessionId: "ext-tl-a" };
            const ctx = { botId: botA.id, channelId: group.id, traceId: "trc_tl", hopDepth: 0, issuedAt: Date.now() };
            await expect(
              daemon.collabEngine.sendToBot(ctx, {
                targetBotId: "non_existent_bot",
                message: "通知设置页带上回跳",
                waitReply: true,
                notifyOnComplete: false,
                timeoutSec: 15,
                mirrorToChannel: false,
              })
            ).rejects.toThrow("不存在或未启用");

            const result = await daemon.collabEngine.sendToBot(ctx, {
              targetBotId: botB.id,
              message: "登录页算限流吗？",
              waitReply: true,
              notifyOnComplete: false,
              timeoutSec: 15,
              mirrorToChannel: false,
            });
            dispatchId = result.dispatch_id;
            yield { type: "text_delta", text: "已收到协作B的确认。" };
            yield { type: "turn_complete", stopReason: "end_turn", finalText: "已收到协作B的确认。" };
          },
          cancelTurn: async () => {},
          close: async () => {},
        };
      }
      return originalCreate(runtimeType, options);
    });

    const result = await daemon.collabEngine.runBotTurn({
      botId: botA.id, channel: group, prompt: "查一下限流规则", traceId: "trc_tl", parentMessageId: null, hopDepth: 0,
    });
    expect(result.message.status).toBe("done");
    const botAMsg = daemon.collabEngine.listMessages(group.id).find((message) => message.id === result.message.id);
    const dispatchBlocks = (botAMsg?.blocks ?? []).filter((b) => b.type === "bot_dispatch");
    expect(dispatchId).toEqual(expect.any(String));
    expect(dispatchBlocks).toMatchObject([
      { kind: "failed", status: "error", targetBotId: "non_existent_bot" },
      { kind: "sent", status: "dispatched", targetBotId: botB.id, dispatchId },
      { kind: "reply", status: "completed", targetBotId: botB.id, dispatchId, durationMs: expect.any(Number) },
    ]);
    expect(dispatchBlocks[0].dispatchId).not.toBe(dispatchId);
  });

  function createDispatchGroup() {
    const [sender, target] = ["sender", "target"].map((id) => daemon.botRegistry.createBot({
      id, name: id, avatar: "", role: "", persona: "", isMaster: false, runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: tmpDir, approvalPolicy: "auto-safe", extraMcpServers: [],
    }));
    const channel = daemon.collabEngine.createChannel({
      type: "group", name: "Dispatch regression", masterBotId: sender.id,
      memberBotIds: [sender.id, target.id], workspaceRoot: tmpDir, maxHops: 4,
    });
    return { sender, target, channel };
  }

  it.each(["silent", "busy", "no-notify", "late", "target-cancelled"] as const)("retains dispatch outcomes for %s completion", async (mode) => {
    const engine = daemon.collabEngine;
    const { sender, target, channel } = createDispatchGroup();
    const targetStarted = Promise.withResolvers<void>();
    const releaseTarget = Promise.withResolvers<void>();
    const releaseSender = Promise.withResolvers<void>();
    const traceId = "dispatch-regression";
    let dispatched!: ReturnType<typeof engine.sendToBot>;
    let senderTurns = 0;
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn() {
        if (options.botId === target.id) {
          targetStarted.resolve();
          await releaseTarget.promise;
          yield { type: "turn_complete", stopReason: mode === "target-cancelled" ? "cancelled" : "end_turn", finalText: "target result" };
        } else if (++senderTurns > 1) {
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "NO_REPLY" };
        } else {
          dispatched = engine.sendToBot({ botId: sender.id, channelId: channel.id, traceId, hopDepth: 0, issuedAt: Date.now() }, {
            targetBotId: target.id, message: "task", waitReply: mode === "late",
            notifyOnComplete: mode === "silent" || mode === "busy", mirrorToChannel: false, timeoutSec: 10,
          });
          if (mode !== "late") await dispatched;
          await targetStarted.promise;
          if (mode === "busy") await releaseSender.promise;
          yield { type: "turn_complete", stopReason: mode === "late" ? "cancelled" : "end_turn", finalText: "sender result" };
        }
      },
      async cancelTurn() {},
      async close() {},
    }));
    const turn = engine.runBotTurn({ botId: sender.id, channel, traceId, hopDepth: 0, prompt: "dispatch", parentMessageId: null });
    let origin;
    try {
      await targetStarted.promise;
      if (mode === "busy") {
        releaseTarget.resolve();
        await flushImmediate();
        expect(senderTurns).toBe(1);
        expect(engine.listMessages(channel.id).some((message) => message.senderBotId === target.id && message.status === "done")).toBe(true);
      } else {
        origin = (await turn).message;
      }
    } finally {
      releaseSender.resolve();
      releaseTarget.resolve();
    }
    origin ??= (await turn).message;
    const dispatchId = (await dispatched).dispatch_id;
    await vi.waitFor(() => {
      expect(engine.getChannel(channel.id)?.busy).toBe(false);
      expect(senderTurns).toBe(mode === "busy" || mode === "silent" ? 2 : 1);
      const messages = engine.listMessages(channel.id);
      expect(messages.filter((message) => message.senderBotId === sender.id)).toHaveLength(1);
      const persistedOrigin = messages.find((message) => message.id === origin.id);
      expect(persistedOrigin?.status).toBe(mode === "late" ? "cancelled" : "done");
      const blocks = persistedOrigin?.blocks?.filter((block) => block.type === "bot_dispatch" && block.dispatchId === dispatchId);
      expect(blocks).toMatchObject([
        { kind: "sent", status: "dispatched" },
        mode === "target-cancelled"
          ? { kind: "failed", status: "cancelled", error: "target result", durationMs: expect.any(Number) }
          : { kind: "reply", status: "completed", summary: "target result", durationMs: expect.any(Number) },
      ]);
    }, { timeout: 1000 });
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      const row = db.prepare("SELECT origin_message_id, terminal_json, callback_status FROM bot_dispatches WHERE id = ?").get(String(dispatchId));
      expect(row).toMatchObject({ origin_message_id: origin.id, callback_status: mode === "busy" || mode === "silent" ? "delivered" : "off" });
      expect(JSON.parse(String(row?.terminal_json))).toMatchObject({
        dispatchId, status: mode === "target-cancelled" ? "cancelled" : "completed",
      });
    } finally {
      db.close();
    }
  });

  it.each(["timeout", "execution-error"] as const)("records a single dispatch terminal event for %s", async (mode) => {
    const engine = daemon.collabEngine;
    const { sender, target, channel } = createDispatchGroup();
    const targetStarted = Promise.withResolvers<void>();
    const releaseTarget = Promise.withResolvers<void>();
    const traceId = "dispatch-deadline";
    let rejection: unknown;
    const runTurn = engine.runBotTurn.bind(engine);
    vi.spyOn(engine, "runBotTurn").mockImplementation(async (params) => {
      if (params.botId === target.id && mode === "execution-error") throw new Error("上游请求超时");
      return runTurn(params);
    });
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn() {
        if (options.botId === target.id) {
          targetStarted.resolve();
          await releaseTarget.promise;
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "late target result" };
        } else {
          try {
            await engine.sendToBot({ botId: sender.id, channelId: channel.id, traceId, hopDepth: 0, issuedAt: Date.now() }, {
              targetBotId: target.id, message: "task", waitReply: true, notifyOnComplete: false, mirrorToChannel: false, timeoutSec: 10,
            });
          } catch (error) {
            rejection = error;
          }
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "handled" };
        }
      },
      async cancelTurn() {},
      async close() {},
    }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let originId: string;
    try {
      const origin = runTurn({ botId: sender.id, channel, traceId, hopDepth: 0, prompt: "deadline", parentMessageId: null });
      if (mode === "timeout") {
        await targetStarted.promise;
        await vi.advanceTimersByTimeAsync(10_000);
      }
      originId = (await origin).message.id;
    } finally {
      releaseTarget.resolve();
      vi.useRealTimers();
    }
    await flushImmediate();
    expect(rejection).toMatchObject({ message: mode === "timeout" ? "等待 target 回复超时" : "上游请求超时" });
    const blocks = engine.listMessages(channel.id).find((message) => message.id === originId)?.blocks
      ?.filter((block) => block.type === "bot_dispatch") ?? [];
    expect(blocks).toMatchObject([
      { kind: "sent", status: "dispatched" },
      { kind: "failed", status: mode === "timeout" ? "timeout" : "error", dispatchId: blocks[0]?.dispatchId },
    ]);
  });

  it.each([1, 3])("retries dispatch callbacks with backoff after %i runtime failure(s)", async (failureCount) => {
    const { sender, target, channel } = createDispatchGroup();
    const engine = daemon.collabEngine;
    const prompts: string[] = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn(prompt: string) {
        if (options.botId === target.id) {
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "original callback body" };
        } else {
          prompts.push(prompt);
          if (prompts.length <= failureCount) throw new Error("temporary callback runtime failure");
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "callback received" };
        }
      },
      async cancelTurn() {},
      async close() {},
    }));
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const dispatch = await engine.sendToBot({
        botId: sender.id, channelId: channel.id, traceId: "dispatch-retry", hopDepth: 0, issuedAt: Date.now(),
      }, {
        targetBotId: target.id, message: "task", waitReply: false, notifyOnComplete: true, mirrorToChannel: true, timeoutSec: 10,
      });
      const status = () => db.prepare("SELECT * FROM bot_dispatches WHERE id = ?").get(String(dispatch.dispatch_id));
      const wakes = () => engine.listMessages(channel.id).filter((message) => message.traceId === `wake_${dispatch.dispatch_id}`);
      for (let attempt = 1; attempt <= Math.min(failureCount, 2); attempt++) {
        await vi.waitFor(() => {
          expect(wakes().filter((message) => message.status === "error")).toHaveLength(attempt);
          expect(status()).toMatchObject({ callback_status: "pending", callback_text: "original callback body" });
        }, { interval: 5, timeout: 500 });
        expect(status()?.callback_attempts).toBe(attempt);
        const delay = Number(status()?.callback_retry_at_ms) - Date.now();
        const expectedBackoff = 1000 * 2 ** (attempt - 1);
        expect(delay).toBeGreaterThan(expectedBackoff - 100);
        expect(delay).toBeLessThanOrEqual(expectedBackoff);
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(prompts).toHaveLength(attempt);
        await vi.advanceTimersByTimeAsync(1);
      }
      const delivered = failureCount === 1;
      const totalAttempts = delivered ? 2 : 3;
      await vi.waitFor(() => {
        expect(status()).toMatchObject({
          callback_status: delivered ? "delivered" : "failed",
          callback_attempts: totalAttempts,
          callback_text: delivered ? "" : "original callback body",
        });
      }, { interval: 5, timeout: 500 });
      await vi.advanceTimersByTimeAsync(4000);
      await flushImmediate();
      expect(prompts).toHaveLength(totalAttempts);
      for (const prompt of prompts) expect(prompt).toContain("original callback body");
      expect(wakes().filter((message) => message.status === "done")).toHaveLength(delivered ? 1 : 0);
      const terminalBlocks = engine.listMessages(channel.id).flatMap((message) => message.blocks ?? [])
        .filter((block) => block.type === "bot_dispatch" && block.dispatchId === dispatch.dispatch_id);
      expect(terminalBlocks).toMatchObject([{ kind: "sent" }, { kind: "reply", status: "completed" }]);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it("migrates and restores failed dispatch callbacks below the retry limit on restart", async () => {
    const { sender, target, channel } = createDispatchGroup();
    const dbPath = path.join(tmpDir, "haoagent.db");
    daemon.botRegistry.updateBot(sender.id, { enabled: false });
    const restart = async (seed: (db: DatabaseSyncType) => void) => {
      await daemon.close();
      const db = new DatabaseSync(dbPath);
      try {
        seed(db);
      } finally {
        db.close();
      }
      daemon = await startDaemonServer({ port: 0, dataDir: tmpDir, dbPath, seedDefaults: false, watchMemoryFiles: false });
    };
    const seedFailed = (db: DatabaseSyncType, id: string, body: string) => {
      const dispatch = { type: "bot_dispatch", kind: "sent", dispatchId: id, fromBotId: sender.id, targetBotId: target.id };
      db.prepare(`INSERT INTO bot_dispatches
        (id, channel_id, from_bot_id, started_at_ms, sent_json, terminal_json, callback_text, callback_status)
        VALUES (?, ?, ?, 0, ?, ?, ?, 'failed')`)
        .run(id, channel.id, sender.id, JSON.stringify(dispatch), JSON.stringify({ ...dispatch, kind: "reply", status: "completed", summary: "old result summary" }), body);
    };
    const readStatus = (id: string) => {
      const db = new DatabaseSync(dbPath);
      try {
        return db.prepare("SELECT * FROM bot_dispatches WHERE id = ?").get(id);
      } finally {
        db.close();
      }
    };
    await restart((db) => {
      const columns = db.prepare("PRAGMA table_info(bot_dispatches)").all().map(({ name }) => name);
      if (columns.includes("callback_retry_at_ms")) db.exec("ALTER TABLE bot_dispatches DROP COLUMN callback_retry_at_ms");
      if (columns.includes("callback_attempts")) db.exec("ALTER TABLE bot_dispatches DROP COLUMN callback_attempts");
      seedFailed(db, "dsp_legacy_retry", "");
    });
    expect(readStatus("dsp_legacy_retry")).toMatchObject({
      callback_status: "pending", callback_attempts: 0, callback_retry_at_ms: 0, callback_text: "old result summary",
    });
    await restart((db) => {
      seedFailed(db, "dsp_retryable", "remaining body");
      seedFailed(db, "dsp_exhausted", "retained body");
      db.exec(`UPDATE bot_dispatches SET callback_attempts = 2 WHERE id = 'dsp_retryable';
        UPDATE bot_dispatches SET callback_attempts = 3 WHERE id = 'dsp_exhausted';`);
    });
    expect(readStatus("dsp_retryable")).toMatchObject({ callback_status: "pending", callback_attempts: 2, callback_text: "remaining body" });
    expect(readStatus("dsp_exhausted")).toMatchObject({ callback_status: "failed", callback_attempts: 3, callback_text: "retained body" });
  });

  it("recovers a settled target and delivers its queued callback once across restarts", async () => {
    const { sender, target, channel } = createDispatchGroup();
    const dbPath = path.join(tmpDir, "haoagent.db");
    const dispatchId = "dsp_restart";
    const traceId = "dispatch-before-restart";
    const callbackTrace = `wake_${dispatchId}`;
    const originId = "msg_restart_origin";
    const targetId = "msg_restart_target";
    const sent = {
      type: "bot_dispatch", kind: "sent", dispatchId, status: "dispatched", fromBotId: sender.id,
      targetBotId: target.id, waitReply: false, notifyOnComplete: true, mirrorToChannel: false, summary: "task",
    };
    await daemon.close();
    const db = new DatabaseSync(dbPath);
    try {
      const insertMessage = db.prepare(`INSERT INTO messages
        (id, channel_id, trace_id, sender_type, sender_bot_id, status, content, blocks_json, created_at, updated_at)
        VALUES (?, ?, ?, 'bot', ?, 'done', ?, ?, ?, ?)`);
      const startedAt = "2026-01-01T00:00:00.000Z";
      const finishedAt = "2026-01-01T00:00:01.500Z";
      insertMessage.run(originId, channel.id, traceId, sender.id, "dispatched", JSON.stringify([sent]), startedAt, startedAt);
      insertMessage.run(targetId, channel.id, traceId, target.id, "completed the work", "[]", startedAt, finishedAt);
      db.prepare(`INSERT INTO bot_dispatches
        (id, channel_id, from_bot_id, origin_message_id, target_message_id, started_at_ms, sent_json, callback_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'off')`)
        .run(dispatchId, channel.id, sender.id, originId, targetId, Date.parse(startedAt), JSON.stringify(sent));
    } finally {
      db.close();
    }
    for (let restart = 0; restart < 2; restart++) {
      daemon = await startDaemonServer({ port: 0, dataDir: tmpDir, dbPath, seedDefaults: false, watchMemoryFiles: false });
      await vi.waitFor(() => {
        const messages = daemon.collabEngine.listMessages(channel.id);
        const wakes = messages.filter((message) => message.traceId === callbackTrace);
        expect(wakes).toHaveLength(1);
        expect(wakes[0]).toMatchObject({ status: "done", parentMessageId: targetId });
        expect(messages.find((message) => message.id === originId)?.blocks).toMatchObject([
          { dispatchId, kind: "sent" },
          { dispatchId, kind: "reply", status: "completed", targetMessageId: targetId, durationMs: 1500 },
        ]);
      });
      if (restart === 0) await daemon.close();
    }
  });

  it("records one subsession report when a parent explicitly collects the result twice", async () => {
    const engine = daemon.collabEngine;
    const bot = daemon.botRegistry.createBot({
      id: "collector", name: "Collector", avatar: "", role: "", persona: "", isMaster: false, runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: tmpDir, approvalPolicy: "auto-safe", extraMcpServers: [],
    });
    const parent = engine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const ctx = { botId: bot.id, channelId: parent.id, traceId: "collection", hopDepth: 0, issuedAt: Date.now() };
    let taskId: unknown;
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn() {
        if (options.channelId === parent.id) {
          const task = await engine.dispatchSubsession(ctx, {
            title: "Collect", task: "Run", waitResult: false, notifyOnComplete: true, timeoutSec: 15,
          });
          taskId = task.task_id;
          for (let attempt = 0; attempt < 2; attempt++) {
            const result = await engine.waitSubsessions(ctx, { sessionIds: [String(task.session_id)], timeoutSec: 15 });
            expect(result.results).toMatchObject([{ status: "completed", reply_text: "child result" }]);
          }
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: options.channelId === parent.id ? "parent result" : "child result" };
      },
      async cancelTurn() {},
      async close() {},
    }));
    const result = await engine.runBotTurn({ botId: bot.id, channel: parent, traceId: ctx.traceId, hopDepth: 0, prompt: "collect", parentMessageId: null });
    expect(result.message.status).toBe("done");
    expect(taskId).toEqual(expect.any(String));
    await flushImmediate();
    const blocks = engine.listMessages(parent.id).flatMap((message) => message.blocks ?? [])
      .filter((block) => block.type === "subsession" && block.taskId === taskId);
    expect(blocks).toMatchObject([
      { kind: "dispatched" },
      { kind: "report", state: "done", summary: "child result", durationMs: expect.any(Number) },
    ]);
  });

  it("keeps task start times unknown when upgrading a pre-timeline database", () => {
    const dbPath = path.join(tmpDir, "legacy-timeline.db");
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(DAEMON_SCHEMA_SQL
        .replace("child_id TEXT NOT NULL,", "child_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,"));
      legacy.exec(`
        ALTER TABLE subsession_tasks DROP COLUMN created_at;
        ALTER TABLE subsession_tasks DROP COLUMN report_recorded;
        ALTER TABLE subsession_tasks DROP COLUMN formation_id;
      `);
      const legacyCols = legacy.prepare("PRAGMA table_info(subsession_tasks)").all().map(({ name }) => name);
      expect(legacyCols).not.toContain("created_at");
      expect(legacyCols).not.toContain("report_recorded");
      expect(legacyCols).not.toContain("formation_id");
      const insertChannel = legacy.prepare("INSERT INTO channels (id, type, name, created_at, updated_at) VALUES (?, 'dm', ?, ?, ?)");
      const oldUpdatedAt = "2026-01-01T00:12:00.000Z";
      for (const id of ["parent", "child"]) insertChannel.run(id, id, oldUpdatedAt, oldUpdatedAt);
      legacy.prepare(`INSERT INTO subsession_tasks (id, parent_id, child_id, title, state, delivery, updated_at)
        VALUES ('old-task', 'parent', 'child', 'Legacy', 'done', 'pending', ?)`).run(oldUpdatedAt);
      legacy.prepare(`INSERT INTO subsession_tasks (id, parent_id, child_id, title, state, delivery, updated_at)
        VALUES ('old-running', 'parent', 'child', 'Running', 'running', 'pending', ?)`).run(oldUpdatedAt);
    } finally {
      legacy.close();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const upgraded = openDaemonDatabase(dbPath);
      try {
        const row = upgraded.prepare("SELECT created_at, updated_at, state, delivery FROM subsession_tasks WHERE id = 'old-task'").get();
        expect(row?.created_at || undefined).toBeUndefined();
        expect(row).toMatchObject({ updated_at: "2026-01-01T00:12:00.000Z", state: "done", delivery: "pending" });
        if (attempt === 0) upgraded.exec("DELETE FROM channels WHERE id = 'child'");
        expect(upgraded.prepare("SELECT id, child_id FROM subsession_tasks ORDER BY rowid").all())
          .toEqual([{ id: "old-task", child_id: "child" }]);
        expect(upgraded.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgraded.close();
      }
    }
  });

  it("preserves live thought/toolCalls across listMessages reloads and supports queue + steer while busy", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "stream_bot",
      name: "流式测试",
      avatar: "cat",
      role: "测试",
      persona: "测试助手",
      runtimeType: "codex-app",
      runtimeConfig: {},
      approvalPolicy: "full-auto",
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;

    const turnGates: Array<{ release: () => void; cancelled: boolean }> = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_runtimeType, options) => {
      const gate = { release: () => {}, cancelled: false };
      let resolveGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        resolveGate = resolve;
      });
      gate.release = resolveGate;
      turnGates.push(gate);
      return {
        id: options.channelId,
        async *sendTurn(prompt) {
          yield { type: "session_ready", externalSessionId: `ext-${options.channelId}` };
          yield { type: "thought_delta", text: `思考:${prompt}` };
          yield {
            type: "tool_call",
            toolCall: {
              callId: `tc-${turnGates.length}`,
              toolName: "commandExecution",
              args: { command: "git status" },
              status: "running",
            },
          };
          yield { type: "text_delta", text: `进行中:${prompt}` };
          await gatePromise;
          if (gate.cancelled) {
            yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
            return;
          }
          yield {
            type: "tool_call",
            toolCall: {
              callId: `tc-${turnGates.length}`,
              toolName: "commandExecution",
              args: { command: "git status" },
              status: "completed",
            },
          };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: `完成:${prompt}` };
        },
        async resolveApproval() {},
        async cancelTurn() {
          gate.cancelled = true;
          gate.release();
        },
        async close() {},
      };
    });

    // 1. Start turn 1 and verify listMessages returns live thought + toolCalls + content mid-stream
    await daemon.collabEngine.handleUserMessage(dmId, {
      content: "第一轮任务",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });
    await vi.waitFor(() => {
      const liveMsgs = daemon.collabEngine.listMessages(dmId);
      const streaming = liveMsgs.find((m) => m.senderType === "bot" && m.status === "streaming");
      expect(streaming?.thought).toBe("思考:第一轮任务");
      expect(streaming?.toolCalls).toHaveLength(1);
      expect(streaming?.toolCalls[0].thoughtOffset).toBe("思考:第一轮任务".length);
      expect(streaming?.content).toBe("进行中:第一轮任务");
    });

    // 2. While busy, queue a second message -> should enqueue without error
    const qRes = await daemon.collabEngine.handleUserMessage(dmId, {
      content: "排队任务二",
      attachments: [],
      sourceGateway: "desktop",
      mode: "queue",
    });
    expect(qRes.queued).toBe(true);
    expect(daemon.collabEngine.listChannelQueue(dmId)).toHaveLength(1);

    // Release turn 1 -> turn 2 should auto-drain and start running
    turnGates[0].release();
    await vi.waitFor(() => expect(turnGates.length).toBeGreaterThanOrEqual(2));
    expect(daemon.collabEngine.listChannelQueue(dmId)).toHaveLength(0);

    // 3. While turn 2 is running, steer with message 3 -> cancels turn 2 and starts turn 3 immediately
    const steerRes = await daemon.collabEngine.handleUserMessage(dmId, {
      content: "立即介入任务三",
      attachments: [],
      sourceGateway: "desktop",
      mode: "steer",
    });
    expect(steerRes.queued).toBeUndefined();
    expect(turnGates[1].cancelled).toBe(true);
    await vi.waitFor(() => expect(turnGates.length).toBeGreaterThanOrEqual(3));

    turnGates[2].release();
    await vi.waitFor(() => expect(daemon.collabEngine.getChannel(dmId)?.session?.busy).toBe(false));
    const finalMsgs = daemon.collabEngine.listMessages(dmId);
    expect(finalMsgs.some((m) => m.senderType === "bot" && m.content.includes("进行中:立即介入任务三"))).toBe(true);
  });

  it("records chronological thought/text/tool blocks and preserves queued order when steering a queued item", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "timeline-bot",
      name: "TimelineBot",
      avatar: "orbit",
      role: "测试",
      persona: "测试助手",
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      approvalPolicy: "full-auto",
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;

    const executedPrompts: string[] = [];
    const gates: Array<{ release: () => void; cancelled: boolean }> = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_runtimeType, options) => {
      const gate = { release: () => {}, cancelled: false };
      const wait = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      gates.push(gate);
      return {
        id: options.channelId,
        async *sendTurn(prompt) {
          executedPrompts.push(prompt);
          yield { type: "session_ready", externalSessionId: `ext-${options.channelId}` };
          yield { type: "thought_delta", text: "第一步思考" };
          yield { type: "text_delta", text: "先看看工作区状态。" };
          yield {
            type: "tool_call",
            toolCall: {
              callId: `tc-${gates.length}-1`,
              toolName: "Bash",
              args: { command: "git status" },
              status: "running",
            },
          };
          yield {
            type: "tool_call",
            toolCall: {
              callId: `tc-${gates.length}-1`,
              toolName: "Bash",
              args: { command: "git status" },
              status: "completed",
              resultPreview: "clean",
            },
          };
          yield { type: "thought_delta", text: "第二步思考" };
          yield { type: "text_delta", text: "最终结论：一切正常。" };
          await wait;
          if (gate.cancelled) {
            yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
            return;
          }
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "" };
        },
        async resolveApproval() {},
        async cancelTurn() {
          gate.cancelled = true;
          gate.release();
        },
        async close() {},
      };
    });

    await daemon.collabEngine.handleUserMessage(dmId, {
      content: "主任务",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await vi.waitFor(() => {
      const streaming = daemon.collabEngine
        .listMessages(dmId)
        .find((m) => m.senderType === "bot" && m.status === "streaming");
      expect(streaming?.blocks?.[0]).toMatchObject({
        type: "context_injection",
        mode: "initial",
        delivery: "native_system",
      });
      expect(streaming?.blocks?.filter((b) => b.type !== "context_injection")).toEqual([
        { type: "thought", text: "第一步思考" },
        { type: "text", text: "先看看工作区状态。" },
        { type: "tool", callId: "tc-1-1" },
        { type: "thought", text: "第二步思考" },
        { type: "text", text: "最终结论：一切正常。" },
      ]);
      expect(streaming?.content).toBe("先看看工作区状态。\n\n最终结论：一切正常。");
    });

    // Queue two messages, then steer the SECOND one -> must preempt immediately without draining the first first
    const q1 = await daemon.collabEngine.handleUserMessage(dmId, {
      content: "排队第一条",
      attachments: [],
      sourceGateway: "desktop",
      mode: "queue",
    });
    const q2 = await daemon.collabEngine.handleUserMessage(dmId, {
      content: "排队第二条（立即介入）",
      attachments: [],
      sourceGateway: "desktop",
      mode: "queue",
    });
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);
    expect(daemon.collabEngine.listChannelQueue(dmId)).toHaveLength(2);

    await daemon.collabEngine.steerQueuedMessage(dmId, q2.queueItem!.id);
    await vi.waitFor(() => expect(executedPrompts.length).toBeGreaterThanOrEqual(2));
    expect(executedPrompts[1]).toContain("排队第二条（立即介入）");
    expect(daemon.collabEngine.listChannelQueue(dmId).map((i) => i.content)).toEqual(["排队第一条"]);

    // Release steered turn -> remaining queued item #1 drains automatically
    gates[1].release();
    await vi.waitFor(() => expect(executedPrompts.length).toBeGreaterThanOrEqual(3));
    expect(executedPrompts[2]).toContain("排队第一条");
    gates[2].release();
    await vi.waitFor(() => expect(daemon.collabEngine.getChannel(dmId)?.session?.busy).toBe(false));

    // Verify persisted blocks after completion
    const completedBotMsgs = daemon.collabEngine
      .listMessages(dmId)
      .filter((m) => m.senderType === "bot" && m.status === "done");
    expect(completedBotMsgs.length).toBeGreaterThanOrEqual(2);
    expect(completedBotMsgs[0].blocks?.filter((b) => b.type !== "context_injection")).toEqual([
      { type: "thought", text: "第一步思考" },
      { type: "text", text: "先看看工作区状态。" },
      { type: "tool", callId: "tc-2-1" },
      { type: "thought", text: "第二步思考" },
      { type: "text", text: "最终结论：一切正常。" },
    ]);
  });

  it("supports optional non-destructive workspace migration and rejects nested paths", async () => {
    const newWs = path.join(tmpDir, "target-workspace");
    const bot = daemon.botRegistry.createBot({
      id: "migrator",
      name: "Migrator",
      role: "测试工作区迁移",
      persona: "测试用 Bot",
      runtimeType: "mock",
      avatar: "cat",
      isMaster: false,
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "ask-all",
      extraMcpServers: [],
    });

    const oldWs = path.join(tmpDir, "bots", bot.id, "workspace");
    fs.mkdirSync(path.join(oldWs, "notes"), { recursive: true });
    fs.mkdirSync(path.join(oldWs, ".git"), { recursive: true });
    fs.mkdirSync(path.join(oldWs, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(oldWs, "notes", "plan.md"), "old plan", "utf-8");
    fs.writeFileSync(path.join(oldWs, "shared.txt"), "from old", "utf-8");
    fs.writeFileSync(path.join(oldWs, ".git", "HEAD"), "ref: refs/heads/main", "utf-8");
    fs.writeFileSync(path.join(oldWs, "node_modules", "pkg", "index.js"), "module.exports={}", "utf-8");

    fs.mkdirSync(newWs, { recursive: true });
    fs.writeFileSync(path.join(newWs, "shared.txt"), "keep existing", "utf-8");

    const base = `http://127.0.0.1:${daemon.port}`;
    const res = await fetch(`${base}/api/v1/bots/${bot.id}/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceRoot: newWs,
        migrateFiles: true,
        resetActiveSession: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      bot: { workspaceRoot: string };
      migration: { copied: number; skipped: number; skippedDirs: string[] };
      sessionReset: boolean;
    };
    expect(body.bot.workspaceRoot).toBe(newWs);
    expect(body.migration.copied).toBe(1);
    expect(body.migration.skipped).toBe(1);
    expect(body.migration.skippedDirs).toEqual(expect.arrayContaining([".git", "node_modules"]));
    expect(body.sessionReset).toBe(true);
    expect(fs.readFileSync(path.join(newWs, "notes", "plan.md"), "utf-8")).toBe("old plan");
    expect(fs.readFileSync(path.join(newWs, "shared.txt"), "utf-8")).toBe("keep existing");
    expect(fs.existsSync(path.join(newWs, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(newWs, "node_modules"))).toBe(false);
    // Original files remain untouched
    expect(fs.readFileSync(path.join(oldWs, "notes", "plan.md"), "utf-8")).toBe("old plan");

    // Nested path must be rejected safely without mutating bot config
    const nestedRes = await fetch(`${base}/api/v1/bots/${bot.id}/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceRoot: path.join(newWs, "subdir"),
        migrateFiles: true,
      }),
    });
    expect(nestedRes.status).toBe(400);
    expect(daemon.botRegistry.getBot(bot.id)?.workspaceRoot).toBe(newWs);
  });

  it("applies global and per-Bot default approval policies to new sessions and persists across restarts (#5)", async () => {
    const dbPath = path.join(tmpDir, "haoagent.db");
    const base = daemon.baseUrl;
    const bot = daemon.botRegistry.createBot({
      id: "perm-bot",
      name: "Perm Bot",
      avatar: "cat",
      role: "tester",
      persona: "test",
      runtimeType: "codex-app",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });

    // Update global default to auto-safe via API
    const patchRes = await fetch(`${base}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultApprovalPolicy: "auto-safe" }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as { settings: { defaultApprovalPolicy: string } };
    expect(patchBody.settings.defaultApprovalPolicy).toBe("auto-safe");

    // Primary DM and newly created sessions follow global default
    expect(daemon.collabEngine.getChannel(`ch_dm_${bot.id}`)?.session?.approvalPolicy).toBe("auto-safe");
    const s1 = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(s1.session?.approvalPolicy).toBe("auto-safe");
    // Child session inherits the same default unless overridden
    const sub1 = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "claude-sdk",
      parentSessionId: `ch_dm_${bot.id}`,
    });
    expect(sub1.session?.approvalPolicy).toBe("auto-safe");
    // Runtime without native auto-safe downgrades cleanly to ask-all
    const opencodeSess = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "opencode" });
    expect(opencodeSess.session?.approvalPolicy).toBe("ask-all");

    // Per-Bot override takes precedence over global default
    const botPatchRes = await fetch(`${base}/api/v1/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionApprovalPolicy: "full-auto" }),
    });
    expect(botPatchRes.status).toBe(200);
    const s2 = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(s2.session?.approvalPolicy).toBe("full-auto");

    // Explicit input overrides per-Bot and global defaults
    const s3 = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "codex-app",
      approvalPolicy: "ask-all",
    });
    expect(s3.session?.approvalPolicy).toBe("ask-all");

    // Persistence across daemon restart
    await daemon.close();
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: false,
      watchMemoryFiles: false,
    });
    expect(daemon.settingsStore.getSettings().defaultApprovalPolicy).toBe("auto-safe");
    expect(daemon.botRegistry.getBot(bot.id)?.sessionApprovalPolicy).toBe("full-auto");
    const sAfterRestart = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(sAfterRestart.session?.approvalPolicy).toBe("full-auto");

    // Clearing per-Bot override reverts to global default
    daemon.botRegistry.updateBot(bot.id, { sessionApprovalPolicy: null });
    const sFallback = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(sFallback.session?.approvalPolicy).toBe("auto-safe");
  });

  it("clears runtime-specific model and resets the home session when a Bot switches agent runtime", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "switch-bot",
      name: "Switch Bot",
      avatar: "cat",
      role: "tester",
      persona: "test",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-sol", reasoningEffort: "xhigh", env: { FOO: "bar" } },
      workspaceRoot: "",
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;
    const now = new Date().toISOString();
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    try {
      db.prepare(
        `INSERT INTO runtime_sessions
         (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      ).run("rs-switch", bot.id, dmId, "codex-app", "ext-switch", tmpDir, now, now);
      db.prepare(
        `INSERT INTO dm_session_settings (channel_id, runtime_type, approval_policy, model, reasoning_effort)
         VALUES (?, ?, ?, ?, ?)`
      ).run(dmId, "codex-app", "ask-all", "gpt-6.2-sol", "xhigh");
    } finally {
      db.close();
    }
    expect(daemon.collabEngine.getChannel(dmId)?.session).toMatchObject({
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
      reasoningEffort: "xhigh",
      externalSessionId: "ext-switch",
    });

    const res = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeType: "opencode" }),
    });
    expect(res.status).toBe(200);
    const { bot: updated } = (await res.json()) as {
      bot: { runtimeType: string; runtimeConfig: Record<string, unknown> };
    };
    expect(updated.runtimeType).toBe("opencode");
    expect(updated.runtimeConfig).toEqual({ env: { FOO: "bar" } });

    const home = daemon.collabEngine.getChannel(dmId)!;
    expect(home.session).toMatchObject({ runtimeType: "opencode" });
    expect(home.session?.model).toBeUndefined();
    expect(home.session?.reasoningEffort).toBeUndefined();
    expect(home.session?.externalSessionId).toBeUndefined();

    // A runtimeConfig explicitly supplied in the same patch is kept.
    const explicitRes = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runtimeType: "claude-sdk",
        runtimeConfig: { model: "claude-sonnet-4-5", reasoningEffort: "high" },
      }),
    });
    expect(explicitRes.status).toBe(200);
    const explicit = (await explicitRes.json()) as {
      bot: { runtimeConfig: { model?: string; reasoningEffort?: string } };
    };
    expect(explicit.bot.runtimeConfig).toEqual({
      model: "claude-sonnet-4-5",
      reasoningEffort: "high",
    });
  });

  it("uploads attachments with byte size and serves raw channel image files safely (#6)", async () => {
    const base = daemon.baseUrl;
    const bot = daemon.botRegistry.createBot({
      id: "img-bot",
      name: "Img Bot",
      avatar: "cat",
      role: "tester",
      persona: "test",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;
    // Minimal 1x1 PNG bytes
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64"
    );
    const uploadRes = await fetch(`${base}/api/v1/channels/${dmId}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: [
          {
            name: "sample.png",
            mimeType: "image/png",
            dataBase64: `data:image/png;base64,${pngBytes.toString("base64")}`,
          },
        ],
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploadBody = (await uploadRes.json()) as {
      attachments: Array<{ type: string; path: string; name: string; mimeType: string; size: number }>;
    };
    expect(uploadBody.attachments).toHaveLength(1);
    expect(uploadBody.attachments[0]).toMatchObject({
      type: "image",
      name: "sample.png",
      mimeType: "image/png",
      size: pngBytes.length,
    });

    const rawRes = await fetch(
      `${base}/api/v1/channels/${dmId}/file/raw?path=${encodeURIComponent(uploadBody.attachments[0].path)}`,
      { headers: { Origin: "null" } }
    );
    expect(rawRes.status).toBe(200);
    expect(rawRes.headers.get("content-type")).toBe("image/png");
    expect(rawRes.headers.get("access-control-allow-origin")).toBe("*");
    const rawBuf = Buffer.from(await rawRes.arrayBuffer());
    expect(rawBuf.equals(pngBytes)).toBe(true);

    const traversalRes = await fetch(
      `${base}/api/v1/channels/${dmId}/file/raw?path=${encodeURIComponent("../../secret.txt")}`
    );
    expect(traversalRes.status).toBe(400);
  });

  it("recovers interrupted DM streaming messages, running tools, and automation runs on restart", () => {
    const bot = daemon.botRegistry.createBot({
      id: "recover-dm",
      name: "RecoverDM",
      avatar: "",
      role: "tester",
      persona: "test",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;
    const db = new DatabaseSync(path.join(tmpDir, "haoagent.db"));
    const now = new Date().toISOString();
    try {
      const staleTools = JSON.stringify([
        { callId: "t1", toolName: "Bash", args: { command: "echo done" }, status: "completed" },
        { callId: "t2", toolName: "Bash", args: { command: "python sculpt.py" }, status: "running" },
        { callId: "t3", toolName: "Read", args: { path: "a.py" }, status: "pending" },
      ]);
      db.prepare(
        `INSERT INTO messages
         (id, channel_id, trace_id, sender_type, sender_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES ('msg_stale_dm', ?, 'tr_stale', 'bot', ?, 0, '', 'thinking...', ?, '[]', '[]', 'streaming', 'web', ?, ?)`
      ).run(dmId, bot.id, staleTools, now, now);
      db.prepare(
        `INSERT INTO messages
         (id, channel_id, trace_id, sender_type, sender_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES ('msg_stale_queued', ?, 'tr_stale_q', 'bot', ?, 0, '', '', '[]', '[]', '[]', 'queued', 'web', ?, ?)`
      ).run(dmId, bot.id, now, now);

      const auto = daemon.automationEngine.createAutomation({
        name: "stale-auto",
        botId: bot.id,
        channelId: dmId,
        prompt: "ping",
        triggerType: "interval",
        intervalSec: 3600,
      });
      db.prepare(
        `INSERT INTO automation_runs (id, automation_id, channel_id, status, summary, started_at, finished_at)
         VALUES ('run_stale_1', ?, ?, 'running', '', ?, '')`
      ).run(auto.id, dmId, now);

      daemon.collabEngine.recoverCollaboration();
      const recoveredRuns = daemon.automationEngine.recoverInterruptedRuns();
      expect(recoveredRuns).toBe(1);

      const messages = daemon.collabEngine.listMessages(dmId);
      const staleDm = messages.find((m) => m.id === "msg_stale_dm");
      expect(staleDm?.status).toBe("cancelled");
      expect(staleDm?.toolCalls.map((tc) => tc.status)).toEqual(["completed", "error", "error"]);
      expect(messages.find((m) => m.id === "msg_stale_queued")?.status).toBe("cancelled");

      const runs = daemon.automationEngine.listRuns(auto.id, 5);
      expect(runs[0]).toMatchObject({
        id: "run_stale_1",
        status: "error",
        summary: "服务重启，自动化执行中断",
      });
      expect(runs[0].finishedAt).not.toBe("");
    } finally {
      db.close();
    }
  });

  it("emits initial context_injection block on first turn, delta-only on resumed turn with dynamic context, and none when resumed without dynamic context", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "ctx-bot",
      name: "CtxBot",
      role: "tester",
      persona: "Test persona body.",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;

    const capturedSessions: Array<{ staticSystemPrompt?: string; dynamicSystemPrompt?: string; resumeExternalSessionId?: string }> = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_rt, opts) => {
      capturedSessions.push({
        staticSystemPrompt: opts.staticSystemPrompt,
        dynamicSystemPrompt: opts.dynamicSystemPrompt,
        resumeExternalSessionId: opts.resumeExternalSessionId,
      });
      return {
        id: `stub_${capturedSessions.length}`,
        externalSessionId: "ext_ctx_session_1",
        async *sendTurn() {
          yield { type: "session_ready", externalSessionId: "ext_ctx_session_1" };
          yield { type: "text_delta", text: `reply-${capturedSessions.length}` };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: `reply-${capturedSessions.length}` };
        },
        async resolveApproval() {},
        async cancelTurn() {},
        async close() {},
      };
    });

    // Turn 1: fresh session, no memory yet -> initial block with static sections only.
    await daemon.collabEngine.handleUserMessage(dmId, { content: "first message" });
    await vi.waitFor(() => {
      const bots = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done");
      expect(bots).toHaveLength(1);
    });
    const turn1Bot = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[0];
    const turn1Ctx = turn1Bot.blocks?.find((b) => b.type === "context_injection");
    expect(turn1Ctx).toBeDefined();
    if (turn1Ctx?.type === "context_injection") {
      expect(turn1Ctx.mode).toBe("initial");
      expect(turn1Ctx.sections.map((s) => s.kind)).toContain("base_rules");
      expect(turn1Ctx.sections.map((s) => s.kind)).toContain("persona");
      expect(turn1Ctx.sections.map((s) => s.kind)).toContain("mcp_config");
    }
    expect(capturedSessions[0].staticSystemPrompt).toContain("Test persona body.");
    expect(capturedSessions[0].dynamicSystemPrompt).toBe("");

    // Turn 2: resumed session, still no dynamic context -> NO context_injection block emitted.
    await daemon.collabEngine.handleUserMessage(dmId, { content: "second message" });
    await vi.waitFor(() => {
      const bots = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done");
      expect(bots).toHaveLength(2);
    });
    const turn2Bot = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[1];
    expect(turn2Bot.blocks?.find((b) => b.type === "context_injection")).toBeUndefined();
    expect(capturedSessions[1].resumeExternalSessionId).toBe("ext_ctx_session_1");

    // Turn 3: add an alwaysInject identity memory fact -> resumed turn emits delta block with dynamic sections only.
    await daemon.memoryStore.saveFact(USER_MEMORY_SCOPE, {
      text: "User prefers concise bullet points",
      category: "identity",
      importance: 0.9,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: true,
    });
    await daemon.collabEngine.handleUserMessage(dmId, { content: "third message" });
    await vi.waitFor(() => {
      const bots = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done");
      expect(bots).toHaveLength(3);
    });
    const turn3Bot = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[2];
    const turn3Ctx = turn3Bot.blocks?.find((b) => b.type === "context_injection");
    expect(turn3Ctx).toBeDefined();
    if (turn3Ctx?.type === "context_injection") {
      expect(turn3Ctx.mode).toBe("delta");
      expect(turn3Ctx.sections.every((s) => s.layer === "dynamic")).toBe(true);
      expect(turn3Ctx.sections.map((s) => s.kind)).toContain("hot_reload");
      expect(turn3Ctx.sections.map((s) => s.kind)).toContain("memory");
      expect(turn3Ctx.sections.map((s) => s.kind)).not.toContain("base_rules");
      const memSec = turn3Ctx.sections.find((s) => s.kind === "memory");
      expect(memSec).toBeDefined();
      expect(memSec!.estimatedTokens).toBe(estimatePromptTokens(memSec!.content));
      expect(turn3Ctx.totalTokens).toBe(
        turn3Ctx.sections.reduce((sum, s) => sum + s.estimatedTokens, 0)
      );
    }
    expect(capturedSessions[2].dynamicSystemPrompt).toContain("User prefers concise bullet points");

    // Turn 4: simulate silent runtime resume fallback (returns a different externalSessionId)
    // -> context_injection must promote to "initial" so re-sent static instructions are visible.
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementationOnce(async () => ({
      id: "stub_fallback",
      externalSessionId: "ext_ctx_session_new",
      async *sendTurn() {
        yield { type: "session_ready", externalSessionId: "ext_ctx_session_new" };
        yield { type: "text_delta", text: "reply-fallback" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "reply-fallback" };
      },
      async resolveApproval() {},
      async cancelTurn() {},
      async close() {},
    }));
    await daemon.collabEngine.handleUserMessage(dmId, { content: "fourth message" });
    await vi.waitFor(() => {
      const bots = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done");
      expect(bots).toHaveLength(4);
    });
    const turn4Bot = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[3];
    const turn4Ctx = turn4Bot.blocks?.find((b) => b.type === "context_injection");
    expect(turn4Ctx).toBeDefined();
    if (turn4Ctx?.type === "context_injection") {
      expect(turn4Ctx.mode).toBe("initial");
      expect(turn4Ctx.sections.map((s) => s.kind)).toContain("base_rules");
    }
  });

  it("reports mixed delivery when claude-sdk injects turn-prompt revisions alongside native system instructions", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "claude-ctx-bot",
      name: "ClaudeCtxBot",
      role: "tester",
      persona: "Claude test persona.",
      avatar: "",
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "ask-all",
      extraMcpServers: [],
      isMaster: false,
    });
    const dmId = `ch_dm_${bot.id}`;
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async () => ({
      id: "stub_claude",
      externalSessionId: "claude_sess_1",
      async *sendTurn() {
        yield { type: "session_ready", externalSessionId: "claude_sess_1" };
        yield { type: "text_delta", text: "ok" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
      },
      async resolveApproval() {},
      async cancelTurn() {},
      async close() {},
    }));

    await daemon.collabEngine.handleUserMessage(dmId, { content: "turn 1" });
    await vi.waitFor(() => {
      expect(daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done")).toHaveLength(1);
    });
    const firstBotMsg = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[0];
    const turn1Ctx = firstBotMsg.blocks?.find((b) => b.type === "context_injection");
    expect(turn1Ctx?.type === "context_injection" ? turn1Ctx.delivery : undefined).toBe("native_system");

    // Seed an unsynced revision directly to verify turnPrompt-prefixed revisions switch delivery to "mixed" (initial) / "prompt_prefix" (delta without system sections).
    daemon.collabEngine["db"].prepare(
      `INSERT INTO message_revisions (id, channel_id, message_id, status, patches_json, user_instruction, synced_to_runtime, created_at)
       VALUES (?, ?, ?, 'applied', ?, ?, 0, ?)`
    ).run(
      "rev_ctx_1",
      dmId,
      firstBotMsg.id,
      JSON.stringify([{ originalText: "ok", revisedText: "confirmed" }]),
      "clarify wording",
      new Date().toISOString()
    );
    await daemon.collabEngine.handleUserMessage(dmId, { content: "turn 2" });
    await vi.waitFor(() => {
      expect(daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot" && m.status === "done")).toHaveLength(2);
    });
    const turn2Bot = daemon.collabEngine.listMessages(dmId).filter((m) => m.senderType === "bot")[1];
    const turn2Ctx = turn2Bot.blocks?.find((b) => b.type === "context_injection");
    expect(turn2Ctx).toBeDefined();
    if (turn2Ctx?.type === "context_injection") {
      expect(turn2Ctx.mode).toBe("delta");
      expect(turn2Ctx.sections.map((s) => s.kind)).toContain("revisions");
      expect(turn2Ctx.delivery).toBe("prompt_prefix");
    }
  });
});
