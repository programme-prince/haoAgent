import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { USER_MEMORY_SCOPE, botMemoryScope } from "@haoagent/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotMemoryStore } from "./store.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (location: string) => DatabaseSyncType;
};

describe("BotMemoryStore (SQLite v2 dual-scope)", () => {
  let tmpDir: string;
  let db: DatabaseSyncType;
  let store: BotMemoryStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-mem-"));
    db = new DatabaseSync(":memory:");
    store = new BotMemoryStore({
      db,
      resolveMemoryPath: (botId) => path.join(tmpDir, botId, "MEMORY.md"),
      dshMemoryPath: path.join(tmpDir, "memory_custom.json"),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("isolates bot-scoped memories while sharing global user scope across bots", async () => {
    await store.saveFact(USER_MEMORY_SCOPE, {
      text: "用户是软件工程研究生，主要使用 TypeScript 与 Python",
      category: "identity",
      importance: 0.9,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: true,
    });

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

    const feHits = await store.searchMemory("bot_fe", {
      query: "深海蓝 React",
      limit: 5,
      category: "all",
      scope: "bot",
    });
    expect(feHits).toHaveLength(1);
    expect(feHits[0].item.botId).toBe("bot_fe");
    expect(feHits[0].item.content).toContain("深海蓝");

    // bot_fe 不能检索到 bot_be 的记忆
    const crossHits = await store.searchMemory("bot_fe", {
      query: "Bearer Token",
      limit: 5,
      category: "all",
      scope: "all",
    });
    expect(crossHits).toHaveLength(0);

    // bot_be 可以检索到共享的 user 记忆
    const sharedHits = await store.searchMemories(store.resolveTargetScopes("bot_be", "all"), {
      query: "软件工程研究生 TypeScript",
      topK: 5,
    });
    expect(sharedHits.some((h) => h.scope === USER_MEMORY_SCOPE)).toBe(true);
  });

  it("enforces IDF phrase coverage gating and filters conversational filler", async () => {
    await store.saveFact(USER_MEMORY_SCOPE, {
      text: "偏好使用 pnpm 作为 Node 包管理器",
      category: "preference",
      importance: 0.7,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: false,
    });

    // Filler queries return nothing
    const fillerHits = await store.searchMemories([USER_MEMORY_SCOPE], { query: "好的，继续吧" });
    expect(fillerHits).toHaveLength(0);

    // Unrelated multi-phrase query does not leak due to importance
    const unrelated = await store.searchMemories([USER_MEMORY_SCOPE], {
      query: "帮我查一下明天的天气预报和机票",
    });
    expect(unrelated).toHaveLength(0);

    // Covered query hits
    const matched = await store.searchMemories([USER_MEMORY_SCOPE], { query: "pnpm 包管理器" });
    expect(matched).toHaveLength(1);
    expect(matched[0].text).toContain("pnpm");
  });

  it("detects prefix/suffix contradictions, records history, and supports undo restore", async () => {
    const f1 = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "我的论文指导老师是张老师",
      category: "identity",
      importance: 0.8,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: false,
    });

    await store.saveFact(USER_MEMORY_SCOPE, {
      text: "我的论文指导老师是李老师",
      category: "identity",
      importance: 0.8,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: false,
    });

    const active = store.listFacts(USER_MEMORY_SCOPE);
    expect(active).toHaveLength(1);
    expect(active[0].text).toBe("我的论文指导老师是李老师");
    expect(active[0].id).not.toBe(f1.id);

    // Delete and restore from history
    const deleted = store.deleteFact(USER_MEMORY_SCOPE, { id: active[0].id });
    expect(deleted?.text).toBe("我的论文指导老师是李老师");
    expect(store.listFacts(USER_MEMORY_SCOPE)).toHaveLength(0);

    const delEvent = store.listHistory(USER_MEMORY_SCOPE).find((h) => h.action === "deleted");
    expect(delEvent).toBeTruthy();

    const restored = store.restoreDeleted(USER_MEMORY_SCOPE, delEvent!.id);
    expect(restored?.text).toBe("我的论文指导老师是李老师");
    expect(store.listFacts(USER_MEMORY_SCOPE)).toHaveLength(1);
  });

  it("manages experiences (create, merge, group facts, search, overwrite by id) and batch deletion", async () => {
    const f = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "主导了多 Agent 协作控制平面架构设计",
      category: "general",
      importance: 0.7,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: false,
    });

    const exp = store.saveExperience(USER_MEMORY_SCOPE, {
      title: "2026 haoAgent 桌面工作台项目（负责人）",
      summary: "纯 TypeScript 多 Bot 协同控制平面",
      details: ["实现了 SQLite 双层长期记忆引擎"],
      existingFacts: [f.text],
    });
    expect(exp.details).toHaveLength(2);
    expect(store.listFacts(USER_MEMORY_SCOPE)).toHaveLength(0);

    // Search experiences returns matched detail
    const expHits = await store.searchExperiences([USER_MEMORY_SCOPE], "SQLite 长期记忆引擎");
    expect(expHits).toHaveLength(1);
    expect(expHits[0].matchedDetail).toContain("SQLite");

    // Batch delete atomically deletes fact + experience
    const f2 = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "习惯使用深色代码主题",
      category: "preference",
      importance: 0.6,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: false,
    });
    const batchRes = store.deleteSelected({
      scope: USER_MEMORY_SCOPE,
      factIds: [f2.id],
      experienceIds: [exp.id],
    });
    expect(batchRes).toEqual({ deletedFacts: 1, deletedExperiences: 1 });
    expect(store.listFacts(USER_MEMORY_SCOPE)).toHaveLength(0);
    expect(store.listExperiences(USER_MEMORY_SCOPE)).toHaveLength(0);
  });

  it("supports candidate review inbox (propose, accept with edit, reject)", async () => {
    const c1 = store.addCandidate(USER_MEMORY_SCOPE, {
      text: "喜欢简洁的中文回复",
      category: "preference",
      reason: "用户明确表达风格偏好",
      sourceTurn: "以后回答尽量简洁",
    });
    const c2 = store.addCandidate(USER_MEMORY_SCOPE, {
      text: "临时测试条目",
      category: "general",
      reason: "测试",
      sourceTurn: "测试对话",
    });

    const acc = await store.resolveCandidate(USER_MEMORY_SCOPE, c1.id, {
      accept: true,
      editedText: "偏好简洁清晰的中文回复",
    });
    expect(acc.resolved).toBe(true);
    expect(acc.fact?.text).toBe("偏好简洁清晰的中文回复");

    const rej = await store.resolveCandidate(USER_MEMORY_SCOPE, c2.id, { accept: false });
    expect(rej.resolved).toBe(true);
    expect(store.listCandidates(USER_MEMORY_SCOPE)).toHaveLength(0);
    expect(store.listFacts(USER_MEMORY_SCOPE)).toHaveLength(1);
  });

  it("builds structured injection with identity anchors, inventory short index, and stale preference filtering", async () => {
    const pinned = await store.saveFact(USER_MEMORY_SCOPE, {
      text: "我是浩，全栈开发者与研究生",
      category: "identity",
      importance: 0.9,
      confidence: 1,
      source: "manual",
      tags: [],
      proactive: true,
      alwaysInject: true,
    });
    expect(pinned.alwaysInject).toBe(true);

    // Filler query still gets pinned identity anchor
    const fillerInj = await store.buildInjectionContext({
      botId: "bot_master",
      query: "继续",
    });
    expect(fillerInj.inventoryMode).toBe(false);
    expect(fillerInj.text).toContain("我是浩");

    // Inventory query gets compact count index + tool hint
    const invInj = await store.buildInjectionContext({
      botId: "bot_master",
      query: "帮我写一份我的简历，你记得我哪些信息？",
    });
    expect(invInj.inventoryMode).toBe(true);
    expect(invInj.text).toContain("list_facts");
    expect(invInj.text).toContain("list_experiences");
  });

  it("migrates dsh-memory-plugin v3 JSON (merge & replace) and legacy MEMORY.md idempotently", () => {
    const dshPayload = {
      version: 3,
      facts: [
        {
          text: "正在攻读软件工程学位",
          category: "identity",
          importance: 0.9,
          confidence: 1.0,
          source: "manual",
          last_confirmed: "2026-10-01 12:00:00",
          proactive: true,
          always_inject: true,
          recall_count: 5,
          created_at: "2026-10-01 12:00:00",
          updated_at: "2026-10-01 12:00:00",
          embedding: [0.1, 0.2, 0.3],
        },
        {
          text: "旧的被替代事实",
          category: "general",
          importance: 0.5,
          superseded_by: "新事实",
        },
      ],
      experiences: [
        {
          id: "exp_dsh_1",
          title: "2025 校园助手项目",
          summary: "全栈开发",
          details: ["设计记忆系统", "优化检索排序"],
          created_at: "2026-09-01 10:00:00",
          updated_at: "2026-09-02 10:00:00",
        },
      ],
      candidates: [
        {
          id: "cand_1",
          text: "偏好咖啡",
          category: "preference",
          reason: "自述",
          source_turn: "我每天喝美式",
          created_at: "2026-10-02 09:00:00",
        },
      ],
      history: [],
    };
    const dshFile = path.join(tmpDir, "memory_custom.json");
    fs.writeFileSync(dshFile, JSON.stringify(dshPayload), "utf-8");

    const snapBefore = store.getSnapshot(USER_MEMORY_SCOPE);
    expect(snapBefore.dshMigrationAvailable?.factCount).toBe(1);
    expect(snapBefore.dshMigrationAvailable?.experienceCount).toBe(1);

    const imported = store.importFromDshFile({ mode: "merge" });
    expect("importedFacts" in imported && imported.importedFacts).toBe(1);
    expect("importedExperiences" in imported && imported.importedExperiences).toBe(1);
    expect(store.listFacts(USER_MEMORY_SCOPE)[0].alwaysInject).toBe(true);
    expect(store.listExperiences(USER_MEMORY_SCOPE)[0].details).toHaveLength(2);
    expect(store.listCandidates(USER_MEMORY_SCOPE)).toHaveLength(1);

    // Once migrated, the DSH migration banner is suppressed
    expect(store.getSnapshot(USER_MEMORY_SCOPE).dshMigrationAvailable).toBeNull();

    // Merge again skips duplicates
    const secondImport = store.importFromDshFile({ mode: "merge" });
    expect("skippedFacts" in secondImport && secondImport.skippedFacts).toBe(1);
    expect("skippedExperiences" in secondImport && secondImport.skippedExperiences).toBe(1);

    // Export v3 backup round-trips cleanly
    const exported = store.exportBackup(USER_MEMORY_SCOPE);
    expect(exported.version).toBe(3);
    expect(exported.facts).toHaveLength(1);
    expect(exported.experiences).toHaveLength(1);

    // Legacy MEMORY.md migration
    const mdPath = path.join(tmpDir, "bot_master", "MEMORY.md");
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(
      mdPath,
      "# 主 Bot 长期记忆\n\n<!-- mem:mem_old1 | cat:decision | imp:5 | tags:release | at:2026-08-01T00:00:00.000Z -->\n- 发布前必须跑全量测试\n",
      "utf-8"
    );
    const mdRes = store.migrateLegacyMarkdownForBot("bot_master", mdPath);
    expect(mdRes.migrated).toBe(1);
    expect(store.listFacts(botMemoryScope("bot_master"))).toHaveLength(1);
    expect(store.listFacts(botMemoryScope("bot_master"))[0].text).toBe("发布前必须跑全量测试");
    // Second call is idempotent
    expect(store.migrateLegacyMarkdownForBot("bot_master", mdPath).migrated).toBe(0);
  });

  it("preserves legacy forgetMemory multi-match safety and scope isolation", async () => {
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

    const multi = await store.forgetMemory("bot_master", { query: "发布前", scope: "bot" });
    expect(multi.removed).toBe(false);
    expect(multi.candidates?.length).toBe(2);

    const cross = await store.forgetMemory("bot_other", { id: m1.id, scope: "bot" });
    expect(cross.removed).toBe(false);

    const del = await store.forgetMemory("bot_master", { id: m1.id, scope: "bot" });
    expect(del.removed).toBe(true);
    expect(store.listMemories("bot_master").map((m) => m.id)).toEqual([m2.id]);
  });
});
