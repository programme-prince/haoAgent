import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "./store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSyncType;
};

describe("BotMemoryStore", () => {
  let tmpDir: string;
  let db: DatabaseSyncType;
  let store: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-mem-"));
    db = new DatabaseSync(":memory:");
    store = new BotMemoryStore({
      db,
      resolveMemoryPath: (botId) => path.join(tmpDir, botId, "MEMORY.md"),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("isolates memories strictly per bot_id and supports Chinese FTS5 search", async () => {
    await store.saveMemory("bot_fe", {
      content: "前端项目采用 React 19 + TypeScript，主色调为深海蓝",
      category: "decision",
      importance: 5,
      tags: ["frontend", "react"],
    });
    await store.saveMemory("bot_be", {
      content: "后端接口统一返回 JSON，鉴权采用 Bearer Token",
      category: "decision",
      importance: 4,
      tags: ["backend", "auth"],
    });

    const feHits = await store.searchMemory("bot_fe", { query: "深海蓝 React", limit: 5, category: "all" });
    expect(feHits).toHaveLength(1);
    expect(feHits[0].item.botId).toBe("bot_fe");
    expect(feHits[0].item.content).toContain("深海蓝");

    // bot_fe 不能检索到 bot_be 的记忆
    const crossHits = await store.searchMemory("bot_fe", { query: "Bearer Token", limit: 5, category: "all" });
    expect(crossHits).toHaveLength(0);
  });

  it("syncs manual edits made directly to MEMORY.md", async () => {
    const filePath = store.ensureMemoryFile("bot_master", "主 Bot");
    fs.appendFileSync(filePath, "\n- 每周五下午五点汇总周报发到飞书\n", "utf-8");

    const { synced } = store.syncFromMarkdown("bot_master");
    expect(synced).toBe(1);

    const hits = await store.searchMemory("bot_master", { query: "周报 飞书", limit: 5, category: "all" });
    expect(hits).toHaveLength(1);
    expect(hits[0].item.content).toContain("每周五下午五点");
  });

  it("supports forgetting memory by id or query with multi-match safety and markdown sync", async () => {
    const m1 = await store.saveMemory("bot_master", {
      content: "发布前必须跑 pnpm typecheck 和 vitest",
      category: "decision",
      importance: 5,
      tags: ["release"],
    });
    const m2 = await store.saveMemory("bot_master", {
      content: "发布前需要更新版本号到 CHANGELOG",
      category: "decision",
      importance: 4,
      tags: ["release"],
    });

    // 模糊关键词命中多条时返回候选，不误删
    const multi = await store.forgetMemory("bot_master", { query: "发布前" });
    expect(multi.removed).toBe(false);
    expect(multi.candidates?.length).toBe(2);

    // 跨 Bot 隔离：bot_other 不能删除 bot_master 的记忆
    const cross = await store.forgetMemory("bot_other", { id: m1.id });
    expect(cross.removed).toBe(false);

    // 按精确 ID 删除 m1，同步从 MEMORY.md 与索引中移除
    const del = await store.forgetMemory("bot_master", { id: m1.id });
    expect(del.removed).toBe(true);
    expect(del.removedItem?.id).toBe(m1.id);

    const raw = store.readRawMarkdown("bot_master");
    expect(raw).not.toContain("pnpm typecheck");
    expect(raw).toContain("CHANGELOG");

    const remaining = store.listMemories("bot_master");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(m2.id);
  });
});
