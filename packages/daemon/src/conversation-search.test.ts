import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDaemonDatabase } from "./db/schema.js";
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
    // plain text
  }
  return {
    isError: Boolean(json.result.isError),
    text: rawText,
    data,
  };
}

function makeTestVector(text: string): Float32Array {
  // Deterministic 4D topic embedding for testing semantic recall without lexical overlap:
  // dim0: school/university/education, dim1: habit/reading/book, dim2: food/coffee, dim3: fallback
  const t = text.toLowerCase();
  const vec = new Float32Array([0.05, 0.05, 0.05, 0.05]);
  if (/学校|大学|复旦|母校|本科|读研|毕业|campus|alma/.test(t)) vec[0] = 0.98;
  if (/习惯|原子习惯|养成|作息|书籍|推荐|habit|book/.test(t)) vec[1] = 0.98;
  if (/咖啡|拿铁|美式|coffee/.test(t)) vec[2] = 0.98;
  const norm = Math.hypot(vec[0], vec[1], vec[2], vec[3]) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}

describe("Conversation search (Phase 1 FTS5 + permissions + redaction & Phase 2 hybrid embeddings)", () => {
  let tmpDir: string;
  let dbPath: string;
  let daemon: DaemonInstance;
  let embeddedTexts: string[];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-conv-search-"));
    dbPath = path.join(tmpDir, "haoagent.db");
    embeddedTexts = [];
    daemon = await startDaemonServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      conversationEmbedder: async (text: string) => {
        embeddedTexts.push(text);
        return makeTestVector(text);
      },
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces master vs per-bot cross-bot search permissions, synonym expansion, archived recall, context window, redaction, and hybrid vector search", async () => {
    const master = daemon.botRegistry.createBot({
      id: "bot_master",
      name: "主控",
      avatar: "🧭",
      role: "总控",
      persona: "主控人设",
      isMaster: true,
      allowCrossBotSearch: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const botA = daemon.botRegistry.createBot({
      id: "bot_a",
      name: "助手A",
      avatar: "🎨",
      role: "前端",
      persona: "助手A人设",
      isMaster: false,
      allowCrossBotSearch: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const botB = daemon.botRegistry.createBot({
      id: "bot_b",
      name: "助手B",
      avatar: "⚙️",
      role: "后端",
      persona: "助手B人设",
      isMaster: false,
      allowCrossBotSearch: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    // Create a secondary session under Bot A (which we will archive later)
    const sessionARes = await fetch(`${daemon.baseUrl}/api/v1/bots/${botA.id}/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runtimeType: "claude-sdk", name: "闲聊与背景介绍" }),
    });
    expect(sessionARes.status).toBe(201);
    const { channel: chanA2 } = (await sessionARes.json()) as { channel: { id: string } };

    // Insert conversation turns into Bot A's secondary session directly, then sync + flush embeddings
    const db = openDaemonDatabase(dbPath);
    try {
      const ins = db.prepare(
        `INSERT INTO messages (id, channel_id, trace_id, sender_type, sender_bot_id, content, status, created_at, updated_at)
         VALUES (?, ?, 'trace_bg', ?, ?, ?, 'done', ?, ?)`
      );
      ins.run("msg_001", chanA2.id, "bot", botA.id, "你好呀，你平时是在哪读书的？", "2026-01-10T10:00:00.000Z", "2026-01-10T10:00:00.000Z");
      ins.run(
        "msg_002",
        chanA2.id,
        "user",
        null,
        "我本科在复旦大学读计算机，手机号 13911112222，平时用 sk-secretkey1234567890abcdef 测试。",
        "2026-01-10T10:01:00.000Z",
        "2026-01-10T10:01:00.000Z"
      );
      ins.run("msg_003", chanA2.id, "bot", botA.id, "复旦计算机很厉害！", "2026-01-10T10:02:00.000Z", "2026-01-10T10:02:00.000Z");
      ins.run(
        "msg_004",
        chanA2.id,
        "user",
        null,
        "顺便提一下，原子习惯彻底改变了我的早晨作息。",
        "2026-01-10T10:03:00.000Z",
        "2026-01-10T10:03:00.000Z"
      );
      ins.run(
        "msg_005",
        `ch_dm_${botB.id}`,
        "user",
        null,
        "我最喜欢喝冰美式咖啡",
        "2026-01-11T10:00:00.000Z",
        "2026-01-11T10:00:00.000Z"
      );
    } finally {
      db.close();
    }

    daemon.collabEngine.conversationSearch.backfillAllSync();
    await daemon.collabEngine.conversationSearch.flushEmbeddings();

    // Verify PII was redacted BEFORE being sent to the external embedder
    const embeddedSchoolTurn = embeddedTexts.find((t) => t.includes("复旦大学"));
    expect(embeddedSchoolTurn).toBeTruthy();
    expect(embeddedSchoolTurn).not.toContain("13911112222");
    expect(embeddedSchoolTurn).not.toContain("sk-secretkey1234567890abcdef");
    expect(embeddedSchoolTurn).toContain("[已脱敏:手机号]");

    // Archive Bot A's secondary session to prove archived recall works
    const archiveRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${chanA2.id}/archive`, {
      method: "POST",
    });
    expect(archiveRes.status).toBe(200);

    const tokenMaster = daemon.tokenRegistry.issue({
      botId: master.id,
      channelId: `ch_dm_${master.id}`,
      traceId: "t_master",
      hopDepth: 0,
    });
    const tokenB = daemon.tokenRegistry.issue({
      botId: botB.id,
      channelId: `ch_dm_${botB.id}`,
      traceId: "t_b",
      hopDepth: 0,
    });

    // 1. Master Bot can search ALL bots' sessions (including archived) with synonym queries even when "学校" is not literally present
    const masterSearch = await callMcpTool(daemon.baseUrl, tokenMaster, "search_conversations", {
      queries: ["学校", "大学", "本科", "毕业"],
      sender: "user",
      include_archived: true,
    });
    expect(masterSearch.isError).toBe(false);
    expect(masterSearch.data.scope).toBe("all_bots");
    const masterHits = masterSearch.data.hits as Array<Record<string, unknown>>;
    expect(masterHits.length).toBeGreaterThanOrEqual(1);
    const schoolHit = masterHits.find((h) => h.message_id === "msg_002")!;
    expect(schoolHit).toBeTruthy();
    expect(schoolHit.channel_id).toBe(chanA2.id);
    expect(schoolHit.archived).toBe(true);
    expect(schoolHit.redacted).toBe(true);
    expect(String(schoolHit.snippet)).toContain("复旦大学");
    expect(String(schoolHit.snippet)).not.toContain("13911112222");
    expect(String(schoolHit.snippet)).not.toContain("sk-secretkey1234567890abcdef");
    expect(String(schoolHit.snippet)).toContain("[已脱敏:手机号]");
    expect(String(schoolHit.snippet)).toContain("[已脱敏:密钥/密码]");

    const timeFiltered = await callMcpTool(daemon.baseUrl, tokenMaster, "search_conversations", {
      query: "复旦", channel_id: chanA2.id,
      since: "2026-01-10T18:01:00+08:00", until: "2026-01-10T05:01:00-05:00",
    });
    expect(timeFiltered.data.hits).toEqual([expect.objectContaining({ message_id: "msg_002" })]);
    const invalidTime = await callMcpTool(daemon.baseUrl, tokenMaster, "search_conversations", {
      query: "复旦", since: "not-a-date",
    });
    expect(invalidTime.isError).toBe(true);
    expect(invalidTime.text).toContain("since");

    // Excluding archived hides chanA2
    const masterNoArch = await callMcpTool(daemon.baseUrl, tokenMaster, "search_conversations", {
      queries: ["复旦大学"],
      include_archived: false,
    });
    expect((masterNoArch.data.hits as unknown[]).length).toBe(0);

    // 2. Normal Bot B by default CANNOT search Bot A's sessions, only its own
    const botBDefaultOther = await callMcpTool(daemon.baseUrl, tokenB, "search_conversations", {
      queries: ["学校", "大学", "复旦"],
      sender: "user",
    });
    expect(botBDefaultOther.isError).toBe(false);
    expect(botBDefaultOther.data.scope).toBe("own_channels");
    expect((botBDefaultOther.data.hits as unknown[]).length).toBe(0);

    const botBDefaultOwn = await callMcpTool(daemon.baseUrl, tokenB, "search_conversations", {
      queries: ["咖啡"],
      sender: "user",
    });
    expect((botBDefaultOwn.data.hits as Array<Record<string, unknown>>).some((h) => h.message_id === "msg_005")).toBe(true);

    // Bot B cannot read Bot A's channel by default
    const botBReadDenied = await callMcpTool(daemon.baseUrl, tokenB, "read_channel_messages", {
      channel_id: chanA2.id,
      around_message_id: "msg_002",
    });
    expect(botBReadDenied.isError).toBe(true);

    // 3. Enable allowCrossBotSearch for Bot B via HTTP settings API
    const patchRes = await fetch(`${daemon.baseUrl}/api/v1/bots/${botB.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowCrossBotSearch: true }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { bot: { allowCrossBotSearch: boolean } };
    expect(patched.bot.allowCrossBotSearch).toBe(true);

    // Now Bot B CAN search Bot A's archived session AND read context window around msg_002 with privacy redaction
    const botBAllowed = await callMcpTool(daemon.baseUrl, tokenB, "search_conversations", {
      queries: ["学校", "大学", "本科"],
      sender: "user",
    });
    expect(botBAllowed.isError).toBe(false);
    expect(botBAllowed.data.scope).toBe("all_bots");
    expect((botBAllowed.data.hits as Array<Record<string, unknown>>).some((h) => h.message_id === "msg_002")).toBe(true);

    const botBAround = await callMcpTool(daemon.baseUrl, tokenB, "read_channel_messages", {
      channel_id: chanA2.id,
      around_message_id: "msg_002",
      window: 2,
    });
    expect(botBAround.isError).toBe(false);
    const aroundMsgs = botBAround.data.messages as Array<{ id: string; content: string }>;
    expect(aroundMsgs.map((m) => m.id)).toEqual(["msg_001", "msg_002", "msg_003", "msg_004"]);
    const msg2 = aroundMsgs.find((m) => m.id === "msg_002")!;
    expect(msg2.content).toContain("复旦大学");
    expect(msg2.content).not.toContain("13911112222");
    expect(msg2.content).toContain("[已脱敏:手机号]");

    // 4. Phase 2 Hybrid Vector Recall: query with ZERO lexical overlap finds "原子习惯" via vector similarity!
    const semanticRes = await callMcpTool(daemon.baseUrl, tokenB, "search_conversations", {
      query: "habit book recommendation",
      sender: "user",
    });
    expect(semanticRes.isError).toBe(false);
    const semanticHits = semanticRes.data.hits as Array<Record<string, unknown>>;
    const habitHit = semanticHits.find((h) => h.message_id === "msg_004");
    expect(habitHit).toBeTruthy();
    expect(habitHit?.matched_by).toContain("vector");

    // 5. Revoking allowCrossBotSearch immediately restricts Bot B back to own_channels
    await fetch(`${daemon.baseUrl}/api/v1/bots/${botB.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowCrossBotSearch: false }),
    });
    const botBRevoked = await callMcpTool(daemon.baseUrl, tokenB, "search_conversations", {
      queries: ["复旦大学"],
    });
    expect(botBRevoked.data.scope).toBe("own_channels");
    expect((botBRevoked.data.hits as unknown[]).length).toBe(0);

    // 6. Sidebar FTS5 multi-word search works on non-archived messages
    const restoreRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${chanA2.id}/restore`, {
      method: "POST",
    });
    expect(restoreRes.status).toBe(200);
    const sidebarRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "复旦 计算机" }),
    });
    expect(sidebarRes.status).toBe(200);
    const sidebarJson = (await sidebarRes.json()) as { hits: Array<{ id: string }> };
    expect(sidebarJson.hits.some((h) => h.id === "msg_002")).toBe(true);

    // 7. Prefix ("gith") and infix ("hub") English substring searches both match "GitHub"
    const db2 = openDaemonDatabase(dbPath);
    try {
      db2
        .prepare(
          `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
           VALUES (?, ?, 'trace_gh', 'user', ?, 'done', '2026-01-12T10:00:00.000Z', '2026-01-12T10:00:00.000Z')`
        )
        .run("msg_006", `ch_dm_${botB.id}`, "第一行\n第二行\n这里配置了 GitHub PR 代理");
    } finally {
      db2.close();
    }
    const prefixRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "gith" }),
    });
    const prefixJson = (await prefixRes.json()) as { hits: Array<{ id: string; snippet: string }> };
    const ghHit = prefixJson.hits.find((h) => h.id === "msg_006");
    expect(ghHit).toBeTruthy();
    expect(ghHit?.snippet).toContain("GitHub");
    expect(ghHit?.snippet).not.toContain("\n");

    const infixRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "hub" }),
    });
    const infixJson = (await infixRes.json()) as { hits: Array<{ id: string }> };
    expect(infixJson.hits.some((h) => h.id === "msg_006")).toBe(true);

    // Bot search also supports ASCII prefix matching ("gith" -> "GitHub")
    const botPrefix = await callMcpTool(daemon.baseUrl, tokenMaster, "search_conversations", {
      query: "gith",
    });
    expect((botPrefix.data.hits as Array<Record<string, unknown>>).some((h) => h.message_id === "msg_006")).toBe(true);

    // 8. Single-char Chinese searches ("复" at start, "旦" at end, and multi-word "旦 计算机") all match "复旦大学"
    const singleCjkHead = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "复" }),
    });
    expect(((await singleCjkHead.json()) as { hits: Array<{ id: string }> }).hits.some((h) => h.id === "msg_002")).toBe(true);

    const singleCjkTail = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "旦" }),
    });
    expect(((await singleCjkTail.json()) as { hits: Array<{ id: string }> }).hits.some((h) => h.id === "msg_002")).toBe(true);

    const singleCjkMulti = await fetch(`${daemon.baseUrl}/api/v1/messages/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "旦 计算机" }),
    });
    expect(((await singleCjkMulti.json()) as { hits: Array<{ id: string }> }).hits.some((h) => h.id === "msg_002")).toBe(true);

    // 9. Search telemetry stats endpoint exposes aggregate metadata without plaintext and blocks untrusted origins
    const statsRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search/stats?limit=10`);
    expect(statsRes.status).toBe(200);
    const statsBody = await statsRes.text();
    const statsJson = JSON.parse(statsBody) as {
      totalQueries: number;
      byCategory: { single_cjk: { total: number }; multi_term: { total: number } };
      index: { messageCount: number | null; ftsVersion: string };
      recent: unknown[];
    };
    expect(statsJson.totalQueries).toBeGreaterThanOrEqual(6);
    expect(statsJson.byCategory.single_cjk.total).toBeGreaterThanOrEqual(2);
    expect(statsJson.byCategory.multi_term.total).toBeGreaterThanOrEqual(2);
    expect(statsJson.index.messageCount).toBeGreaterThanOrEqual(6);
    expect(statsJson.index.ftsVersion).toBe("v2");
    expect(statsJson.recent.length).toBeGreaterThan(0);
    for (const leaked of ["复旦", "计算机", "GitHub", "gith", "13911112222"]) {
      expect(statsBody).not.toContain(leaked);
    }

    const forbiddenRes = await fetch(`${daemon.baseUrl}/api/v1/messages/search/stats`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(forbiddenRes.status).toBe(403);
  });
});
