import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startDaemonServer, type DaemonInstance } from "./server.js";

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
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
});
