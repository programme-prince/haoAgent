import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelRecord, GroupContextDigest, GroupEpochArchive } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

async function apiReq<T>(endpoint: string, body?: unknown, method = body !== undefined ? "POST" : "GET"): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("group context compactor and epoch rollover", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-group-digest-"));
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

  it("auto-compacts with deterministic fallback, respects user edits, and rolls over epochs", async () => {
    const master = daemon.botRegistry.createBot({
      id: "master",
      name: "总管",
      avatar: "",
      role: "主控统筹",
      persona: "协调者",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: true,
    });

    const { channel: group } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name: "长久协作群",
      masterBotId: master.id,
      memberBotIds: [master.id],
    });

    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    try {
      const now = new Date().toISOString();
      const insertMsg = db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES (?, ?, 'tr_seed', ?, ?, 0, ?, '', '[]', '[]', '[]', 'done', 'desktop', ?, ?)`
      );
      for (let i = 1; i <= 28; i++) {
        const isUser = i % 2 === 1;
        const text =
          i === 3
            ? "决定统一使用控制面与执行面分离方案"
            : i === 10
              ? "已完成 Phase 1 核心接口并验证通过"
              : `第 ${i} 条群聊讨论记录`;
        insertMsg.run(
          `msg_${String(i).padStart(4, "0")}`,
          group.id,
          isUser ? "user" : "bot",
          isUser ? null : master.id,
          text,
          now,
          now
        );
      }

      // Seed active runtime session for master bot
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES ('rs_master_1', ?, ?, 'mock', 'ext_master_1', ?, 'active', ?, ?)`
      ).run(master.id, group.id, temp, now, now);

      expect(daemon.collabEngine.groupCompactor.shouldAutoCompact(group.id)).toBe(true);

      // Force summarizer failure to verify deterministic fallback
      daemon.collabEngine.groupCompactor.setSummarizer(async () => {
        throw new Error("summarizer unavailable");
      });

      const compacted = await daemon.collabEngine.groupCompactor.compactGroupChannel(group.id);
      expect(compacted).not.toBeNull();
      expect(compacted!.coveredMessageCount).toBe(22); // 28 - 6 tail
      expect(compacted!.digestMarkdown).toContain("统一使用控制面与执行面分离方案");

      // User manually edits L1 digest; subsequent compaction must not overwrite it
      const userRes = await apiReq<{ digest: GroupContextDigest }>(
        `channels/${group.id}/digest`,
        { digestMarkdown: "### 人工目标\n保持架构简洁" },
        "PATCH"
      );
      expect(userRes.digest.updatedBy).toBe("user");
      expect(userRes.digest.digestMarkdown).toBe("### 人工目标\n保持架构简洁");

      insertMsg.run("msg_0029", group.id, "user", null, "补充消息", now, now);
      const afterUserLock = await daemon.collabEngine.groupCompactor.compactGroupChannel(group.id, { keepTail: 6 });
      expect(afterUserLock?.updatedBy).toBe("user");
      expect(afterUserLock?.digestMarkdown).toBe("### 人工目标\n保持架构简洁");

      // Trigger manual milestone -> archive + epoch increment + archive master runtime session + divider message
      const ms = await apiReq<{
        archive: GroupEpochArchive;
        digest: GroupContextDigest;
        dividerMessageId: string;
      }>(`channels/${group.id}/milestone`, { title: "第一阶段收官" });
      expect(ms.archive.epoch).toBe(1);
      expect(ms.archive.title).toBe("第一阶段收官");
      expect(ms.archive.summaryMarkdown).toBe("### 人工目标\n保持架构简洁");
      expect(ms.digest.epoch).toBe(2);
      expect(ms.digest.updatedBy).toBe("user");
      expect(ms.digest.digestMarkdown).toBe("### 人工目标\n保持架构简洁");
      expect(ms.dividerMessageId).toBeTruthy();

      const sessionRow = db
        .prepare("SELECT status FROM runtime_sessions WHERE id = 'rs_master_1'")
        .get() as { status: string };
      expect(sessionRow.status).toBe("archived");

      const info = await apiReq<{
        digest: GroupContextDigest;
        archives: GroupEpochArchive[];
      }>(`channels/${group.id}/digest`);
      expect(info.archives.length).toBe(1);
      expect(info.digest.epoch).toBe(2);
    } finally {
      db.close();
    }
  });

  function seedGroup(name = "测试群") {
    const master = daemon.botRegistry.createBot({
      id: `master_${Math.random().toString(36).slice(2, 8)}`,
      name: "总管",
      avatar: "",
      role: "主控统筹",
      persona: "协调者",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      isMaster: true,
    });
    return master;
  }

  async function createGroup(masterId: string, name = "测试群"): Promise<ChannelRecord> {
    const { channel } = await apiReq<{ channel: ChannelRecord }>("channels", {
      type: "group",
      name,
      masterBotId: masterId,
      memberBotIds: [masterId],
    });
    return channel;
  }

  function openDb() {
    return new DatabaseSync(path.join(temp, "haoagent.db"));
  }

  function insertDoneMessages(db: DatabaseSync, channelId: string, botId: string, count: number, options?: { startIndex?: number; text?: (i: number) => string }) {
    const now = new Date().toISOString();
    const stmt = db.prepare(
      `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, status, source_gateway, created_at, updated_at)
       VALUES (?, ?, 'tr_seed', ?, ?, 0, ?, '', '[]', '[]', '[]', 'done', 'desktop', ?, ?)`
    );
    const start = options?.startIndex ?? 1;
    for (let offset = 0; offset < count; offset++) {
      const i = start + offset;
      const isUser = i % 2 === 1;
      const text = options?.text?.(i) ?? `第 ${i} 条群聊讨论记录`;
      stmt.run(
        `msg_${String(i).padStart(4, "0")}`,
        channelId,
        isUser ? "user" : "bot",
        isUser ? null : botId,
        text,
        now,
        now
      );
    }
  }

  it("keeps text-only manual Markdown through compaction, forced rollover and archive, and tolerates legacy dirty rows", async () => {
    const master = seedGroup();
    const group = await createGroup(master.id, "脏数据群");
    const db = openDb();
    try {
      insertDoneMessages(db, group.id, master.id, 28, {
        text: (i) => (i === 3 ? "决定采用图对比学习方案" : `第 ${i} 条讨论`),
      });
      // Legacy dirty digest row: manual Markdown only, malformed structured JSON entries,
      // and an unexpected updated_by value / zeroed counters.
      db.prepare(
        `INSERT INTO group_context_digests
           (channel_id, epoch, digest_json, digest_markdown, covered_until_message_id, covered_message_count, token_estimate, updated_by, updated_at)
         VALUES (?, 1, ?, ?, NULL, 0, 0, 'user', ?)`
      ).run(
        group.id,
        JSON.stringify({
          currentGoal: 123,
          decisions: [null, { summary: "保留的决策", messageId: "msg_0003" }, "oops"],
          milestones: "bad",
          openQuestions: [1, "  ", "待确认事项"],
        }),
        "### 人工状态卡\n只有人工文本",
        new Date().toISOString()
      );

      const before = await apiReq<{ digest: GroupContextDigest }>(`channels/${group.id}/digest`);
      expect(before.digest.decisions).toEqual([{ summary: "保留的决策", messageId: "msg_0003" }]);
      expect(before.digest.milestones).toEqual([]);
      expect(before.digest.openQuestions).toEqual(["待确认事项"]);
      expect(before.digest.digestMarkdown).toBe("### 人工状态卡\n只有人工文本");
      expect(before.digest.updatedBy).toBe("user");

      // Auto compaction must not bypass the manual lock, even though new messages arrived.
      const compacted = await daemon.collabEngine.groupCompactor.compactGroupChannel(group.id);
      expect(compacted?.updatedBy).toBe("user");
      expect(compacted?.digestMarkdown).toBe("### 人工状态卡\n只有人工文本");
      expect(compacted?.coveredMessageCount).toBe(22);

      // Forced manual milestone rollover must preserve the manual text in digest and archive.
      const ms = await apiReq<{
        archive: GroupEpochArchive;
        digest: GroupContextDigest;
      }>(`channels/${group.id}/milestone`, { title: "人工归档" });
      expect(ms.archive.summaryMarkdown).toBe("### 人工状态卡\n只有人工文本");
      expect(ms.digest.digestMarkdown).toBe("### 人工状态卡\n只有人工文本");
      expect(ms.digest.updatedBy).toBe("user");
      expect(ms.digest.epoch).toBe(2);
    } finally {
      db.close();
    }
  });

  it("rejects empty, malformed or bad-JSON digest PATCH requests without touching the card", async () => {
    const master = seedGroup();
    const group = await createGroup(master.id, "校验群");
    const initial = await apiReq<{ digest: GroupContextDigest }>(
      `channels/${group.id}/digest`,
      { digestMarkdown: "### 初始人工卡片" },
      "PATCH"
    );
    expect(initial.digest.digestMarkdown).toBe("### 初始人工卡片");

    const rawPatch = async (body: string) =>
      fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/digest`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": "zh-CN" },
        body,
      });

    const badJson = await rawPatch("{not json");
    expect(badJson.status).toBe(400);
    expect((await badJson.json() as { error?: string }).error).toContain("JSON");
    const emptyBody = await rawPatch("");
    expect(emptyBody.status).toBe(400);
    const emptyPatch = await rawPatch("{}");
    expect(emptyPatch.status).toBe(400);
    expect((await emptyPatch.json() as { error?: string }).error).toContain("不能为空");
    const arrayPatch = await rawPatch("[]");
    expect(arrayPatch.status).toBe(400);
    const badType = await rawPatch(JSON.stringify({ digestMarkdown: 123 }));
    expect(badType.status).toBe(400);
    const emptyMarkdown = await rawPatch(JSON.stringify({ digestMarkdown: "   " }));
    expect(emptyMarkdown.status).toBe(400);
    const badDecision = await rawPatch(JSON.stringify({ decisions: [{ summary: "" }] }));
    expect(badDecision.status).toBe(400);
    const badOpenQuestion = await rawPatch(JSON.stringify({ openQuestions: ["  "] }));
    expect(badOpenQuestion.status).toBe(400);
    const unknownOnly = await rawPatch(JSON.stringify({ somethingElse: true }));
    expect(unknownOnly.status).toBe(400);

    const after = await apiReq<{ digest: GroupContextDigest }>(`channels/${group.id}/digest`);
    expect(after.digest.digestMarkdown).toBe("### 初始人工卡片");
    expect(after.digest.updatedBy).toBe("user");
    expect(after.digest.updatedAt).toBe(initial.digest.updatedAt);
  });

  it("auto-compacts from the real group turn path with local fallback and isolates failures", async () => {
    const master = seedGroup();
    const group = await createGroup(master.id, "自动压缩群");
    const db = openDb();
    try {
      insertDoneMessages(db, group.id, master.id, 26, {
        text: (i) =>
          i === 4
            ? "决定统一使用控制面与执行面分离方案"
            : i === 8
              ? "已完成基础接口并验证通过"
              : `第 ${i} 条讨论`,
      });
      const channel = daemon.collabEngine.getChannel(group.id)!;
      const result = await daemon.collabEngine.runBotTurn({
        botId: master.id,
        channel,
        traceId: "tr_auto_compact",
        prompt: "继续推进任务",
        parentMessageId: null,
        hopDepth: 0,
      });
      expect(result.message.status).toBe("done");

      let digest: GroupContextDigest | null = null;
      for (let attempt = 0; attempt < 50; attempt++) {
        digest = daemon.collabEngine.groupCompactor.getDigest(group.id);
        if (digest) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(digest).not.toBeNull();
      expect(digest!.updatedBy).toBe("system");
      expect(digest!.coveredMessageCount).toBeGreaterThanOrEqual(20);
      expect(digest!.digestMarkdown).toContain("统一使用控制面与执行面分离方案");
      expect(digest!.digestMarkdown).toContain("验证通过");

      // A failing compactor must never reject or disturb the bot reply.
      const spy = vi
        .spyOn(daemon.collabEngine.groupCompactor, "compactGroupChannel")
        .mockRejectedValue(new Error("compaction boom"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        insertDoneMessages(db, group.id, master.id, 30, { startIndex: 100 });
        const second = await daemon.collabEngine.runBotTurn({
          botId: master.id,
          channel: daemon.collabEngine.getChannel(group.id)!,
          traceId: "tr_auto_compact_fail",
          prompt: "继续推进",
          parentMessageId: null,
          hopDepth: 0,
        });
        expect(second.message.status).toBe("done");
        await new Promise((resolve) => setTimeout(resolve, 80));
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("does not let in-flight auto compaction overwrite a manual PATCH", async () => {
    const master = seedGroup();
    const group = await createGroup(master.id, "并发压缩群");
    const db = openDb();
    try {
      insertDoneMessages(db, group.id, master.id, 28);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const summarizerStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      daemon.collabEngine.groupCompactor.setSummarizer(async ({ existing }) => {
        started();
        await gate;
        return { currentGoal: existing.currentGoal || "自动摘要目标" };
      });
      const compaction = daemon.collabEngine.groupCompactor.compactGroupChannel(group.id);
      await summarizerStarted;
      const patched = await apiReq<{ digest: GroupContextDigest }>(
        `channels/${group.id}/digest`,
        { digestMarkdown: "### 并发期间人工编辑" },
        "PATCH"
      );
      expect(patched.digest.updatedBy).toBe("user");
      release();
      const result = await compaction;
      expect(result?.updatedBy).toBe("user");
      expect(result?.digestMarkdown).toBe("### 并发期间人工编辑");
      expect(result?.coveredMessageCount).toBe(22);
      const info = await apiReq<{ digest: GroupContextDigest }>(`channels/${group.id}/digest`);
      expect(info.digest.digestMarkdown).toBe("### 并发期间人工编辑");
    } finally {
      db.close();
    }
  });

  it("infers masterContextUsage window from master bot model when native reader returns null window", async () => {
    const master = seedGroup();
    const updatedMaster = daemon.botRegistry.updateBot(master.id, {
      runtimeConfig: { ...master.runtimeConfig, model: "deepseek-flash" },
    });
    const group = await createGroup(updatedMaster.id, "DeepSeek水位测试群");
    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES ('rs-ds', ?, ?, ?, '11223344-1234-4321-aaaa-112233445566', ?, 'active', '', '')`
      ).run(updatedMaster.id, group.id, updatedMaster.runtimeType, temp);
    } finally {
      db.close();
    }
    const readSpy = vi.spyOn(daemon.runtimeManager, "readContextUsage").mockResolvedValue({
      tokens: 185_000,
      window: null,
      lastCompaction: null,
    });
    const capsSpy = vi.spyOn(daemon.runtimeManager, "getCapabilities").mockReturnValue({
      supportsNativeContextUsage: true,
    } as ReturnType<typeof daemon.runtimeManager.getCapabilities>);
    try {
      const info = await daemon.collabEngine.getGroupDigestInfo(group.id);
      expect(info.masterContextUsage).toEqual({
        tokens: 185_000,
        window: 1_000_000,
        lastCompaction: null,
      });

      const healthSpy = vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([
        {
          type: updatedMaster.runtimeType,
          available: true,
          models: [{ id: "deepseek-flash", label: "DeepSeek-V4.1-Flash", contextWindow: 256_000 }],
        },
      ]);
      try {
        const fromCatalog = await daemon.collabEngine.getGroupDigestInfo(group.id);
        expect(fromCatalog.masterContextUsage?.window).toBe(256_000);
      } finally {
        healthSpy.mockRestore();
      }

      readSpy.mockResolvedValue({ tokens: 185_000, window: 512_000, lastCompaction: null });
      const explicit = await daemon.collabEngine.getGroupDigestInfo(group.id);
      expect(explicit.masterContextUsage?.window).toBe(512_000);

      readSpy.mockResolvedValue({ tokens: 185_000, window: 200_000, lastCompaction: null });
      const reconciled = await daemon.collabEngine.getGroupDigestInfo(group.id);
      expect(reconciled.masterContextUsage?.window).toBe(1_000_000);

      const staleCatalogSpy = vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([
        {
          type: updatedMaster.runtimeType,
          available: true,
          models: [{ id: "deepseek-flash", label: "DeepSeek-V4.1-Flash", contextWindow: 200_000 }],
        },
      ]);
      try {
        readSpy.mockResolvedValue({ tokens: 185_000, window: null, lastCompaction: null });
        const fromStaleCatalog = await daemon.collabEngine.getGroupDigestInfo(group.id);
        expect(fromStaleCatalog.masterContextUsage?.window).toBe(1_000_000);
      } finally {
        staleCatalogSpy.mockRestore();
      }

      daemon.botRegistry.updateBot(updatedMaster.id, {
        runtimeConfig: { ...updatedMaster.runtimeConfig, model: "claude-sonnet-4-6" },
      });
      readSpy.mockResolvedValue({ tokens: 100_000, window: 200_000, lastCompaction: null });
      const claudeKept = await daemon.collabEngine.getGroupDigestInfo(group.id);
      expect(claudeKept.masterContextUsage?.window).toBe(200_000);

      daemon.botRegistry.updateBot(updatedMaster.id, {
        runtimeConfig: { ...updatedMaster.runtimeConfig, model: "unknown-alias" },
      });
      readSpy.mockResolvedValue({ tokens: 185_000, window: null, lastCompaction: null });
      const unknown = await daemon.collabEngine.getGroupDigestInfo(group.id);
      expect(unknown.masterContextUsage?.window).toBeNull();

      // DM getChannelContextUsage defers stale 200K reported window to explicit non-default catalog window.
      daemon.botRegistry.updateBot(updatedMaster.id, {
        runtimeConfig: { ...updatedMaster.runtimeConfig, model: "deepseek-v4.1-flash" },
      });
      const dm = daemon.collabEngine.createChannel({
        type: "dm",
        name: "DM DeepSeek",
        memberBotIds: [updatedMaster.id],
        workspaceRoot: temp,
      });
      const dmDb = new DatabaseSync(path.join(temp, "haoagent.db"));
      try {
        dmDb.prepare(
          `INSERT INTO runtime_sessions (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
           VALUES ('rs-dm-ds', ?, ?, ?, '11223344-1234-4321-bbbb-112233445566', ?, 'active', '', '')`
        ).run(updatedMaster.id, dm.id, updatedMaster.runtimeType, temp);
      } finally {
        dmDb.close();
      }
      const dmCatalogSpy = vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockReturnValue([
        {
          type: updatedMaster.runtimeType,
          available: true,
          models: [{ id: "deepseek-v4.1-flash", label: "DeepSeek-V4.1-Flash", contextWindow: 512_000 }],
        },
      ]);
      try {
        readSpy.mockResolvedValue({ tokens: 185_000, window: 200_000, lastCompaction: null });
        const dmUsage = await daemon.collabEngine.getChannelContextUsage(dm.id);
        expect(dmUsage?.window).toBe(512_000);
      } finally {
        dmCatalogSpy.mockRestore();
      }
    } finally {
      readSpy.mockRestore();
      capsSpy.mockRestore();
    }
  });
});
