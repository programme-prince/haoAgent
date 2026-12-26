import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function callMcpTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
) {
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
  expect(res.status).toBe(200);
  const json = (await res.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  const rawText = json.result.content[0].text;
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    // Plain-text formatted tool response
  }
  return {
    isError: Boolean(json.result.isError),
    text: rawText,
    data,
  };
}

describe("Dual-scope SQLite Memory HTTP API & Hub MCP v2 tools", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-mem-api-"));
    daemon = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports full HTTP CRUD, candidates, experiences, history restore, and DSH backup import/export", async () => {
    // 1. Add candidate & accept
    const candRes = await fetch(`${daemon.baseUrl}/api/v1/memory/candidates`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "user",
        text: "主力开发环境是 Windows + PowerShell",
        category: "preference",
        reason: "自述",
        sourceTurn: "我在 Windows 下开发",
      }),
    });
    expect(candRes.status).toBe(201);
    const { candidate } = (await candRes.json()) as { candidate: { id: string } };

    const resolveRes = await fetch(
      `${daemon.baseUrl}/api/v1/memory/candidates/${candidate.id}/resolve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "user", accept: true }),
      }
    );
    expect(resolveRes.status).toBe(200);
    const { fact } = (await resolveRes.json()) as { fact: { id: string; text: string } };
    expect(fact.text).toContain("Windows");

    // 2. Save experience
    const expRes = await fetch(`${daemon.baseUrl}/api/v1/memory/experiences`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "user",
        title: "2026 haoAgent 记忆系统重构",
        summary: "纯 TS SQLite 双层长期记忆",
        details: ["实现 IDF 短语覆盖度检索", "兼容 DSH v3 备份导入导出"],
      }),
    });
    expect(expRes.status).toBe(200);

    // 3. Delete fact & undo restore from history
    const delRes = await fetch(`${daemon.baseUrl}/api/v1/memory/facts/${fact.id}?scope=user`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    const snapAfterDel = (await (
      await fetch(`${daemon.baseUrl}/api/v1/memory?scope=user`)
    ).json()) as {
      facts: unknown[];
      experiences: unknown[];
      history: Array<{ id: string; action: string; restored?: boolean }>;
    };
    expect(snapAfterDel.facts).toHaveLength(0);
    expect(snapAfterDel.experiences).toHaveLength(1);
    const deletedEv = snapAfterDel.history.find((h) => h.action === "deleted" && !h.restored);
    expect(deletedEv).toBeTruthy();

    const restoreRes = await fetch(
      `${daemon.baseUrl}/api/v1/memory/history/${deletedEv!.id}/restore`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "user" }),
      }
    );
    expect(restoreRes.status).toBe(200);

    // 4. Export v3 backup & re-import in replace mode
    const exportJson = (await (
      await fetch(`${daemon.baseUrl}/api/v1/memory/export?scope=user&format=json`)
    ).json()) as { data: { version: number; facts: unknown[]; experiences: unknown[] } };
    expect(exportJson.data.version).toBe(3);
    expect(exportJson.data.facts).toHaveLength(1);
    expect(exportJson.data.experiences).toHaveLength(1);

    const importRes = await fetch(`${daemon.baseUrl}/api/v1/memory/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "user",
        mode: "replace",
        source: "upload",
        data: exportJson.data,
      }),
    });
    expect(importRes.status).toBe(200);
    const importBody = (await importRes.json()) as {
      result: { importedFacts: number; importedExperiences: number };
    };
    expect(importBody.result.importedFacts).toBe(1);
    expect(importBody.result.importedExperiences).toBe(1);
  });

  it("exposes v2 Hub MCP memory tools with dual-scope sharing and isolation", async () => {
    const botA = daemon.botRegistry.createBot({
      id: "bot_alpha",
      name: "Alpha",
      role: "前端助手",
      persona: "Alpha",
      runtimeType: "claude-sdk",
    });
    const botB = daemon.botRegistry.createBot({
      id: "bot_beta",
      name: "Beta",
      role: "后端助手",
      persona: "Beta",
      runtimeType: "claude-sdk",
    });
    const ch = daemon.collabEngine.createChannel({
      type: "group",
      name: "测试群",
      memberBotIds: [botA.id, botB.id],
    });

    const tokenA = daemon.tokenRegistry.issue({
      botId: botA.id,
      channelId: ch.id,
      traceId: "trc_a",
      hopDepth: 0,
    });
    const tokenB = daemon.tokenRegistry.issue({
      botId: botB.id,
      channelId: ch.id,
      traceId: "trc_b",
      hopDepth: 0,
    });

    // Bot A saves global user fact + Bot A private fact + user experience
    const savedUser = await callMcpTool(daemon.baseUrl, tokenA, "save_fact", {
      text: "用户是全栈工程师，常用 TypeScript",
      category: "identity",
      scope: "user",
    });
    expect(savedUser.isError).toBe(false);

    const savedBotA = await callMcpTool(daemon.baseUrl, tokenA, "save_fact", {
      text: "Alpha 专属约定：组件样式必须走 DESIGN.md tokens",
      category: "lesson",
      scope: "bot",
    });
    expect(savedBotA.isError).toBe(false);

    const savedExp = await callMcpTool(daemon.baseUrl, tokenA, "save_experience", {
      title: "2026 设计系统搭建",
      summary: "构建 Hao Ink & Porcelain 视觉体系",
      details: ["落地 design:sync 自动生成 tokens.css"],
      scope: "user",
    });
    expect(savedExp.isError).toBe(false);

    // Bot B sees user identity + user experience in compact grouped text, but NOT Bot A's private lesson
    const bFacts = await callMcpTool(daemon.baseUrl, tokenB, "list_facts", { scope: "all" });
    expect(bFacts.text).toContain("共 1 条长期事实");
    expect(bFacts.text).toContain("## 身份 (1)");
    expect(bFacts.text).toContain("用户是全栈工程师，常用 TypeScript");
    expect(bFacts.text).not.toContain("Alpha 专属约定");

    const bSearchExp = await callMcpTool(daemon.baseUrl, tokenB, "search_experiences", {
      query: "tokens.css 设计系统",
    });
    expect(bSearchExp.text).toContain("命中 1 条记忆");
    expect(bSearchExp.text).toContain("2026 设计系统搭建");
  });
});
