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
});
