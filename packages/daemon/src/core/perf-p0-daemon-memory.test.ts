import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HubTokenRegistry } from "@haoagent/hub-mcp";
import { BotMemoryStore } from "@haoagent/memory";
import { RuntimeManager } from "@haoagent/runtime";
import { openDaemonDatabase } from "../db/schema.js";
import { ApprovalHub } from "./approval-hub.js";
import { BotRegistry } from "./bot-registry.js";
import { CollabEngine } from "./collab-engine.js";
import { DaemonEventBus } from "./event-bus.js";
import { SettingsStore } from "./settings-store.js";

function createTestHarness(tmpDir: string, dbPath = ":memory:") {
  const db = openDaemonDatabase(dbPath);
  const memoryStore = new BotMemoryStore({
    db,
    dataDir: tmpDir,
    resolveMemoryPath: (botId) => path.join(tmpDir, "bots", botId, "MEMORY.md"),
  });
  const botRegistry = new BotRegistry(db, tmpDir, memoryStore);
  const settingsStore = new SettingsStore(db);
  const eventBus = new DaemonEventBus();
  const runtimeManager = new RuntimeManager();
  const approvalHub = new ApprovalHub(db, eventBus);
  const tokenRegistry = new HubTokenRegistry();
  const engine = new CollabEngine(
    db,
    botRegistry,
    memoryStore,
    runtimeManager,
    approvalHub,
    tokenRegistry,
    eventBus,
    () => "http://127.0.0.1:0/mcp",
    settingsStore,
    tmpDir
  );
  return { db, memoryStore, botRegistry, settingsStore, eventBus, engine };
}

function insertTestMessage(
  db: ReturnType<typeof openDaemonDatabase>,
  msg: {
    id: string;
    channelId: string;
    traceId?: string;
    senderType: "user" | "bot" | "system";
    senderBotId?: string | null;
    content: string;
    status: "queued" | "streaming" | "done" | "error" | "cancelled" | "blocked";
    createdAt?: string;
  }
) {
  const ts = msg.createdAt ?? "2026-12-31T10:00:00.000Z";
  db.prepare(
    `INSERT INTO messages (
      id, channel_id, trace_id, sender_type, sender_bot_id, target_bot_id,
      hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json,
      status, source_gateway, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, NULL, 0, ?, '', '[]', '[]', '[]', ?, 'desktop', ?, ?)`
  ).run(
    msg.id,
    msg.channelId,
    msg.traceId ?? `trc_${msg.id}`,
    msg.senderType,
    msg.senderBotId ?? null,
    msg.content,
    msg.status,
    ts,
    ts
  );
}

describe("P0-3 / P0-4 daemon memory and SQLite optimizations", () => {
  it("applies tuned SQLite PRAGMAs and hot-path indexes used by query planner", () => {
    const db = openDaemonDatabase(":memory:");
    try {
      const cacheSize = db.prepare("PRAGMA cache_size").get() as { cache_size: number };
      const tempStore = db.prepare("PRAGMA temp_store").get() as { temp_store: number };
      expect(cacheSize.cache_size).toBe(-16384);
      expect(tempStore.temp_store).toBe(2);

      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          "idx_runtime_sessions_channel",
          "idx_channels_parent_session",
          "idx_turn_checkpoints_started",
          "idx_messages_channel_status_id",
        ])
      );

      const plan = (sql: string) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(" | ");

      expect(plan("SELECT * FROM runtime_sessions WHERE channel_id = 'ch_1'")).toContain(
        "idx_runtime_sessions_channel"
      );
      expect(plan("SELECT * FROM channels WHERE parent_session_id = 'ch_parent'")).toContain(
        "idx_channels_parent_session"
      );
      expect(plan("SELECT * FROM turn_checkpoints ORDER BY started_at DESC LIMIT 10")).toContain(
        "idx_turn_checkpoints_started"
      );
      expect(
        plan("SELECT id FROM messages WHERE channel_id = 'ch_1' AND status = 'done' ORDER BY id ASC")
      ).toContain("idx_messages_channel_status_id");
    } finally {
      db.close();
    }
  });

  it("caches SettingsStore reads, isolates mutations, and invalidates on updates and external writes", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-settings-cache-"));
    const dbPath = path.join(tmp, "haoagent.db");
    const { db, settingsStore } = createTestHarness(tmp, dbPath);
    try {
      const prepareSpy = vi.spyOn(db, "prepare");
      const first = settingsStore.getSettings();
      const firstRowReads = prepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes("SELECT value_json FROM app_settings")
      ).length;
      expect(firstRowReads).toBe(1);

      // Mutating returned object must not pollute cached copy.
      first.runtimeBinaryOverrides.claude = "/tmp/mutated";
      const second = settingsStore.getSettings();
      expect(second.runtimeBinaryOverrides.claude).toBeUndefined();
      const afterSecondRowReads = prepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes("SELECT value_json FROM app_settings")
      ).length;
      expect(afterSecondRowReads).toBe(1);

      // updateSettings immediately updates the cache.
      settingsStore.updateSettings({ defaultWorkspaceRoot: "/workspace/a" });
      expect(settingsStore.getSettings().defaultWorkspaceRoot).toBe("/workspace/a");
      const afterUpdateRowReads = prepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes("SELECT value_json FROM app_settings")
      ).length;
      expect(afterUpdateRowReads).toBe(1);

      // Cross-connection write invalidates cache via PRAGMA data_version.
      const otherDb = openDaemonDatabase(dbPath);
      try {
        otherDb
          .prepare(
            `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('app', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
          )
          .run(JSON.stringify({ defaultWorkspaceRoot: "/workspace/external" }), new Date().toISOString());
      } finally {
        otherDb.close();
      }
      expect(settingsStore.getSettings().defaultWorkspaceRoot).toBe("/workspace/external");

      // Same-connection direct SQL write refreshes after explicit invalidateSettingsCache().
      db.prepare("UPDATE app_settings SET value_json = ? WHERE key = 'app'").run(
        JSON.stringify({ defaultWorkspaceRoot: "/workspace/direct" })
      );
      settingsStore.invalidateSettingsCache();
      expect(settingsStore.getSettings().defaultWorkspaceRoot).toBe("/workspace/direct");
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("caches BotRegistry persona reads by (path, mtimeMs, size) and refreshes on edits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-persona-cache-"));
    const { db, botRegistry, memoryStore } = createTestHarness(tmp);
    try {
      const bot = botRegistry.createBot({
        id: "bot_a",
        name: "Bot A",
        avatar: "",
        role: "helper",
        persona: "Initial persona text",
        isMaster: true,
        runtimeType: "claude-sdk",
      });
      const readSpy = vi.spyOn(fs, "readFileSync");
      // createBot() already warmed the cache; a fresh BotRegistry verifies cold read -> cached hit.
      const freshRegistry = new BotRegistry(db, tmp, memoryStore);
      expect(freshRegistry.getBot("bot_a")?.persona).toBe("Initial persona text");
      const afterFirstRead = readSpy.mock.calls.filter(([p]) => String(p) === bot.personaPath).length;
      expect(afterFirstRead).toBe(1);

      expect(freshRegistry.getBot("bot_a")?.persona).toBe("Initial persona text");
      const afterSecondRead = readSpy.mock.calls.filter(([p]) => String(p) === bot.personaPath).length;
      expect(afterSecondRead).toBe(1);

      // updateBot invalidates cache even within the same millisecond tick.
      freshRegistry.updateBot("bot_a", { persona: "Updated same-length!!" });
      expect(freshRegistry.getBot("bot_a")?.persona).toBe("Updated same-length!!");
      const afterUpdateRead = readSpy.mock.calls.filter(([p]) => String(p) === bot.personaPath).length;
      expect(afterUpdateRead).toBe(2);

      // External modification with bumped mtime refreshes cache.
      const nextTime = new Date(Date.now() + 2000);
      fs.writeFileSync(bot.personaPath, "External persona edit\n", "utf-8");
      fs.utimesSync(bot.personaPath, nextTime, nextTime);
      expect(freshRegistry.getBot("bot_a")?.persona).toBe("External persona edit");
      const afterExternalRead = readSpy.mock.calls.filter(([p]) => String(p) === bot.personaPath).length;
      expect(afterExternalRead).toBe(3);

      // Atomic replacement with identical mtime and size still refreshes via inode check.
      const fixedTime = fs.statSync(bot.personaPath).mtime;
      const tmpPersona = `${bot.personaPath}.swap`;
      fs.writeFileSync(tmpPersona, "Atomic!! persona edit\n", "utf-8");
      fs.utimesSync(tmpPersona, fixedTime, fixedTime);
      fs.renameSync(tmpPersona, bot.personaPath);
      expect(freshRegistry.getBot("bot_a")?.persona).toBe("Atomic!! persona edit");

      // Deleting the bot clears its cached persona entry.
      expect(freshRegistry.deleteBot("bot_a")).toBe(true);
      const internal = freshRegistry as unknown as { personaCache: Map<string, unknown> };
      expect(internal.personaCache.has(bot.personaPath)).toBe(false);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("batch-loads message_revisions without N+1 queries and preserves revision ordering", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-batch-rev-"));
    const { db, botRegistry, engine } = createTestHarness(tmp);
    try {
      botRegistry.createBot({
        id: "bot_r",
        name: "Bot R",
        avatar: "",
        role: "helper",
        persona: "helper",
        isMaster: true,
        runtimeType: "claude-sdk",
      });
      const channel = engine.createChannel({
        type: "group",
        name: "Batch Group",
        memberBotIds: ["bot_r"],
        masterBotId: "bot_r",
      });

      const insertRev = db.prepare(
        `INSERT INTO message_revisions (
          id, message_id, channel_id, selected_text, user_instruction, assistant_note,
          patches_json, status, synced_to_runtime, created_at, reverted_at
        ) VALUES (?, ?, ?, 'old', 'fix', 'ok', '[]', 'applied', 1, '2026-12-31T10:00:00.000Z', '')`
      );
      for (let i = 1; i <= 25; i += 1) {
        const msgId = `msg_${String(i).padStart(4, "0")}`;
        insertTestMessage(db, {
          id: msgId,
          channelId: channel.id,
          senderType: "bot",
          senderBotId: "bot_r",
          content: `reply ${i}`,
          status: "done",
        });
        insertRev.run(`rev_${msgId}_b`, msgId, channel.id);
        insertRev.run(`rev_${msgId}_a`, msgId, channel.id);
      }

      const prepareSpy = vi.spyOn(db, "prepare");
      const messages = engine.listMessages(channel.id, 100);
      expect(messages).toHaveLength(25);
      for (const msg of messages) {
        expect(msg.revisions?.map((r) => r.id)).toEqual([`rev_${msg.id}_a`, `rev_${msg.id}_b`]);
      }

      const revQueries = prepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes("FROM message_revisions WHERE message_id")
      );
      expect(revQueries).toHaveLength(1);
      expect(String(revQueries[0][0])).toContain("IN (");
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("incrementally appends group transcript.jsonl, handles out-of-order completions, and rebuilds on fullRewrite or deletion", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-group-log-"));
    const { db, botRegistry, engine } = createTestHarness(tmp);
    try {
      botRegistry.createBot({
        id: "bot_g",
        name: "Bot G",
        avatar: "",
        role: "helper",
        persona: "helper",
        isMaster: true,
        runtimeType: "claude-sdk",
      });
      const channel = engine.createChannel({
        type: "group",
        name: "Log Group",
        memberBotIds: ["bot_g"],
        masterBotId: "bot_g",
      });
      const transcriptPath = path.join(tmp, "groups", channel.id, "transcript.jsonl");
      const readLines = () =>
        fs
          .readFileSync(transcriptPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id: string; content: string; status: string });

      insertTestMessage(db, {
        id: "msg_001",
        channelId: channel.id,
        senderType: "user",
        content: "hello",
        status: "done",
      });
      engine.syncGroupChatLog(channel.id);
      expect(readLines().map((l) => l.id)).toEqual(["msg_001"]);

      const appendSpy = vi.spyOn(fs, "appendFileSync");
      const renameSpy = vi.spyOn(fs, "renameSync");

      // Out-of-order parallel completion: msg_002 still streaming while msg_003 already done.
      insertTestMessage(db, {
        id: "msg_002",
        channelId: channel.id,
        senderType: "bot",
        senderBotId: "bot_g",
        content: "",
        status: "streaming",
      });
      insertTestMessage(db, {
        id: "msg_003",
        channelId: channel.id,
        senderType: "bot",
        senderBotId: "bot_g",
        content: "done second",
        status: "done",
      });
      engine.syncGroupChatLog(channel.id);
      expect(readLines().map((l) => l.id)).toEqual(["msg_001"]);
      expect(renameSpy).not.toHaveBeenCalled();

      // Completing msg_002 appends both in exact id order without rewriting the file.
      db.prepare("UPDATE messages SET content = 'done first', status = 'done' WHERE id = 'msg_002'").run();
      engine.syncGroupChatLog(channel.id);
      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(renameSpy).not.toHaveBeenCalled();
      expect(readLines().map((l) => [l.id, l.content])).toEqual([
        ["msg_001", "hello"],
        ["msg_002", "done first"],
        ["msg_003", "done second"],
      ]);

      // Edit triggers fullRewrite to reflect changed historical content.
      db.prepare("UPDATE messages SET content = 'edited first' WHERE id = 'msg_002'").run();
      engine.syncGroupChatLog(channel.id, { fullRewrite: true });
      expect(readLines().map((l) => [l.id, l.content])).toEqual([
        ["msg_001", "hello"],
        ["msg_002", "edited first"],
        ["msg_003", "done second"],
      ]);

      // Deleting the file externally triggers automatic rebuild.
      fs.rmSync(transcriptPath);
      engine.syncGroupChatLog(channel.id);
      expect(readLines().map((l) => [l.id, l.content])).toEqual([
        ["msg_001", "hello"],
        ["msg_002", "edited first"],
        ["msg_003", "done second"],
      ]);

      // Full rewrite with a queued gap before a final message must not duplicate or reorder msg_005.
      insertTestMessage(db, {
        id: "msg_004",
        channelId: channel.id,
        senderType: "bot",
        senderBotId: "bot_g",
        content: "",
        status: "queued",
      });
      insertTestMessage(db, {
        id: "msg_005",
        channelId: channel.id,
        senderType: "bot",
        senderBotId: "bot_g",
        content: "after gap",
        status: "done",
      });
      engine.syncGroupChatLog(channel.id, { fullRewrite: true });
      db.prepare("UPDATE messages SET content = 'gap filled', status = 'done' WHERE id = 'msg_004'").run();
      engine.syncGroupChatLog(channel.id);
      expect(readLines().map((l) => [l.id, l.content])).toEqual([
        ["msg_001", "hello"],
        ["msg_002", "edited first"],
        ["msg_003", "done second"],
        ["msg_004", "gap filled"],
        ["msg_005", "after gap"],
      ]);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("releases subsessionRuns promise references and bounds traceTurnCounts and remoteAttachmentCache", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-engine-lru-"));
    const { db, engine } = createTestHarness(tmp);
    try {
      const internal = engine as unknown as {
        subsessionRuns: Map<
          string,
          {
            sessionId: string;
            title: string;
            runtimeType: string;
            botId: string;
            primaryChannelId: string;
            startedAt: number;
            promise?: Promise<unknown>;
            taskId: string;
            status?: string;
            error?: string;
            finishedAt?: number;
          }
        >;
        finalizeSubsessionRun: (
          sessionId: string,
          entry: Record<string, unknown>,
          status: string,
          error?: string
        ) => void;
        pruneSubsessionRuns: (nowMs?: number) => void;
        traceTurnCounts: Map<string, number>;
        setTraceTurnCount: (traceId: string, count: number) => void;
        remoteAttachmentCache: Map<string, string>;
        setRemoteAttachmentCache: (key: string, value: string) => void;
      };

      const entry = {
        sessionId: "sub_1",
        title: "Sub 1",
        runtimeType: "claude-sdk",
        botId: "bot_a",
        primaryChannelId: "ch_1",
        startedAt: Date.now() - 1000,
        promise: Promise.resolve({ bigPayload: "x".repeat(10_000) }),
        taskId: "task_1",
      };
      internal.subsessionRuns.set("sub_1", entry);
      internal.finalizeSubsessionRun("sub_1", entry, "error", "e".repeat(1000));
      expect(entry.promise).toBeUndefined();
      expect(entry.status).toBe("error");
      expect(entry.error?.length).toBe(500);
      expect(typeof entry.finishedAt).toBe("number");

      // Expired finished metadata (>10 min) is evicted.
      internal.pruneSubsessionRuns((entry.finishedAt ?? Date.now()) + 10 * 60_000 + 1);
      expect(internal.subsessionRuns.has("sub_1")).toBe(false);

      // Over 200 finished entries are capped to 200.
      const base = Date.now();
      for (let i = 0; i < 230; i += 1) {
        internal.subsessionRuns.set(`sub_cap_${i}`, {
          sessionId: `sub_cap_${i}`,
          title: `Sub ${i}`,
          runtimeType: "claude-sdk",
          botId: "bot_a",
          primaryChannelId: "ch_1",
          startedAt: base + i,
          finishedAt: base + i,
          status: "done",
          taskId: `t_${i}`,
        });
      }
      internal.pruneSubsessionRuns(base + 300);
      expect(internal.subsessionRuns.size).toBe(200);
      expect(internal.subsessionRuns.has("sub_cap_0")).toBe(false);
      expect(internal.subsessionRuns.has("sub_cap_229")).toBe(true);

      // traceTurnCounts capped at 1000, remoteAttachmentCache capped at 256.
      for (let i = 0; i < 1100; i += 1) {
        internal.setTraceTurnCount(`trc_${i}`, i);
      }
      expect(internal.traceTurnCounts.size).toBe(1000);
      expect(internal.traceTurnCounts.has("trc_0")).toBe(false);
      expect(internal.traceTurnCounts.has("trc_1099")).toBe(true);

      for (let i = 0; i < 300; i += 1) {
        internal.setRemoteAttachmentCache(`k_${i}`, `/remote/${i}`);
      }
      expect(internal.remoteAttachmentCache.size).toBe(256);
      expect(internal.remoteAttachmentCache.has("k_0")).toBe(false);
      expect(internal.remoteAttachmentCache.has("k_299")).toBe(true);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
