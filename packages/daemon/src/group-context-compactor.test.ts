import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
      expect(ms.digest.epoch).toBe(2);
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
});
