import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelRecord } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

function openDb() {
  return new DatabaseSync(path.join(temp, "haoagent.db"));
}

function seedBot(id: string, name: string) {
  return daemon.botRegistry.createBot({
    id,
    name,
    avatar: "",
    role: "测试助手",
    persona: "简洁",
    runtimeType: "mock",
    runtimeConfig: {},
    workspaceRoot: temp,
    approvalPolicy: "auto-safe",
    extraMcpServers: [],
    enabled: true,
  });
}

function insertDoneMessages(db: DatabaseSync, channelId: string, botId: string, count: number, startIdx = 1, baseMs = 1_700_000_000_000) {
  const stmt = db.prepare(
    `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, status, source_gateway, created_at, updated_at)
     VALUES (?, ?, 'tr_seed', ?, ?, ?, 'done', 'api', ?, ?)`
  );
  for (let i = startIdx; i < startIdx + count; i++) {
    const isUser = i % 2 === 1;
    const id = `msg_${String(i).padStart(4, "0")}`;
    const ts = new Date(baseMs + i * 1000).toISOString();
    stmt.run(id, channelId, isUser ? "user" : "bot", isUser ? null : botId, `消息内容 ${i}`, ts, ts);
  }
}

describe("M1 group UX features", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-group-ux-m1-"));
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("persists channel pinning in DB and sorts pinned channels first without losing original order", () => {
    const bot = seedBot("m1_pin", "置顶测试Bot");
    const g1 = daemon.collabEngine.createChannel({ type: "group", name: "群A", masterBotId: bot.id, memberBotIds: [bot.id] });
    const g2 = daemon.collabEngine.createChannel({ type: "group", name: "群B", masterBotId: bot.id, memberBotIds: [bot.id] });
    const db = openDb();
    try {
      db.prepare("UPDATE channels SET updated_at = '2026-01-01T00:00:01.000Z' WHERE id = ?").run(g1.id);
      db.prepare("UPDATE channels SET updated_at = '2026-01-01T00:00:02.000Z' WHERE id = ?").run(g2.id);
    } finally {
      db.close();
    }

    expect(daemon.collabEngine.listChannels().filter((c) => c.type === "group").map((c) => c.id)).toEqual([g2.id, g1.id]);

    const pinned = daemon.collabEngine.updateChannel(g1.id, { pinned: true });
    expect(pinned?.pinnedAt).toBeTruthy();
    expect(daemon.collabEngine.listChannels().filter((c) => c.type === "group").map((c) => c.id)).toEqual([g1.id, g2.id]);

    const unpinned = daemon.collabEngine.updateChannel(g1.id, { pinned: false });
    expect(unpinned?.pinnedAt).toBeNull();
    expect(daemon.collabEngine.listChannels().filter((c) => c.type === "group").map((c) => c.id)).toEqual([g2.id, g1.id]);
  });

  it("returns 409 for empty or repeated epoch rollovers and detects auto_watermark threshold", async () => {
    const bot = seedBot("m1_ep", "归档测试Bot");
    const group = daemon.collabEngine.createChannel({ type: "group", name: "幂等群", masterBotId: bot.id, memberBotIds: [bot.id] });

    const emptyRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/milestone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyRes.status).toBe(409);
    expect(daemon.collabEngine.groupCompactor.getDigest(group.id)).toBeNull();

    const db = openDb();
    try {
      insertDoneMessages(db, group.id, bot.id, 12);
    } finally {
      db.close();
    }

    const firstRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/milestone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "首次归档" }),
    });
    expect(firstRes.status).toBe(200);
    expect(daemon.collabEngine.groupCompactor.listArchives(group.id).length).toBe(1);

    const repeatRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/milestone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(repeatRes.status).toBe(409);
    expect(daemon.collabEngine.groupCompactor.listArchives(group.id).length).toBe(1);
    expect(daemon.collabEngine.groupCompactor.getDigest(group.id)?.epoch).toBe(2);

    const db2 = openDb();
    try {
      insertDoneMessages(db2, group.id, bot.id, 80, 13);
    } finally {
      db2.close();
    }
    await daemon.collabEngine.groupCompactor.compactGroupChannel(group.id);
    expect(daemon.collabEngine.groupCompactor.shouldAutoArchiveEpoch(group.id)).toBe(true);
  });

  it("archives and restores groups without cascading linked project sessions and blocks unsettled dispatches/automations", () => {
    const bot = seedBot("m1_arch", "归档群Bot");
    const group = daemon.collabEngine.createChannel({ type: "group", name: "待归档群", masterBotId: bot.id, memberBotIds: [bot.id] });
    const db = openDb();
    try {
      const dm = daemon.collabEngine.createChannel({ type: "dm", name: "关联主会话", memberBotIds: [bot.id] });
      db.prepare("UPDATE channels SET source_group_id = ? WHERE id = ?").run(group.id, dm.id);

      // Unsettled dispatch blocks group archive
      db.prepare(
        `INSERT INTO bot_dispatches (id, channel_id, from_bot_id, origin_message_id, started_at_ms, sent_json, callback_status)
         VALUES ('dsp_unsettled', ?, ?, NULL, 1000, '{}', 'off')`
      ).run(group.id, bot.id);
      expect(() => daemon.collabEngine.archiveChannel(group.id)).toThrow(/未结算/);
      db.prepare("UPDATE bot_dispatches SET terminal_json = '{\"status\":\"completed\"}' WHERE id = 'dsp_unsettled'").run();

      // Enabled automation blocks group archive
      db.prepare(
        `INSERT INTO automations (id, name, bot_id, channel_id, trigger_type, prompt, enabled, created_at, updated_at)
         VALUES ('auto_1', '测试定时', ?, ?, 'interval', 'ping', 1, '2026-01-01', '2026-01-01')`
      ).run(bot.id, group.id);
      expect(() => daemon.collabEngine.archiveChannel(group.id)).toThrow(/自动化/);
      db.prepare("UPDATE automations SET enabled = 0 WHERE id = 'auto_1'").run();

      expect(daemon.collabEngine.archiveChannel(group.id)).toBe(true);
      expect(daemon.collabEngine.listArchivedChannels().some((c) => c.id === group.id)).toBe(true);
      expect(daemon.collabEngine.getChannel(dm.id)?.archived).toBe(false);

      expect(daemon.collabEngine.restoreChannel(group.id)).toBe(true);
      expect(daemon.collabEngine.getChannel(group.id)?.archived).toBe(false);
    } finally {
      db.close();
    }
  });

  it("inserts a full-text task card with source group link in project DM and supports cleanup on failure", async () => {
    const master = seedBot("m1_master", "总管");
    const coder = seedBot("m1_coder", "开发");
    const projectDir = path.join(temp, "proj");
    fs.mkdirSync(projectDir, { recursive: true });
    const db = openDb();
    let projectId = "proj_m1";
    try {
      db.prepare("INSERT INTO projects (id, name, root) VALUES (?, '测试项目', ?)").run(projectId, projectDir);
    } finally {
      db.close();
    }
    const group: ChannelRecord = daemon.collabEngine.createChannel({
      type: "group",
      name: "研发群",
      projectId,
      masterBotId: master.id,
      memberBotIds: [master.id, coder.id],
    });
    const res = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_card", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "请完成派活任务卡原文展示",
        waitReply: true,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    const targetChannelId = String(res.target_channel_id);
    const targetMessages = daemon.collabEngine.listMessages(targetChannelId, 50);
    const taskCard = targetMessages.find((m) => m.senderType === "user" && m.content.includes("请完成派活任务卡原文展示"));
    expect(taskCard).toBeTruthy();
    const block = taskCard?.blocks?.find((b) => b.type === "bot_dispatch");
    expect(block?.type === "bot_dispatch" && block.sourceGroupId).toBe(group.id);

    // discardEmptyBotSession allows deleting a session that only holds the task card
    const tempDm = daemon.collabEngine.createBotSession(coder.id, { runtimeType: "mock", title: "临时会话" });
    const singleMsg = daemon.collabEngine.insertMessage({
      channelId: tempDm.id,
      traceId: "tr_tmp",
      parentMessageId: null,
      senderType: "user",
      senderBotId: null,
      targetBotId: coder.id,
      hopDepth: 0,
      content: "临时任务卡",
      thought: "",
      toolCalls: [],
      attachments: [],
      status: "done",
      sourceGateway: "api",
    });
    expect(daemon.collabEngine.discardEmptyBotSession(tempDm.id)).toBe(false);
    expect(daemon.collabEngine.discardEmptyBotSession(tempDm.id, singleMsg.id)).toBe(true);
    expect(daemon.collabEngine.getChannel(tempDm.id)).toBeNull();
  });
});
