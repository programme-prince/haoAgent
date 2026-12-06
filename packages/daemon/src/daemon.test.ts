import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseMcpServerInput } from "@haoagent/shared";
import { discoverLocalMcpServers } from "./core/mcp-discovery.js";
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

  it("parses custom MCP URLs, CLI commands, and JSON configs accurately", () => {
    const urlRes = parseMcpServerInput("https://mcp.context7.com/mcp");
    expect(urlRes.ok).toBe(true);
    expect(urlRes.kind).toBe("url");
    expect(urlRes.servers).toHaveLength(1);
    expect(urlRes.servers[0]).toMatchObject({
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    });

    const cmdRes = parseMcpServerInput('GITHUB_TOKEN=abc npx -y @modelcontextprotocol/server-filesystem "D:\\My Docs"');
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.kind).toBe("command");
    expect(cmdRes.servers[0]).toMatchObject({
      name: "filesystem",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:\\My Docs"],
      env: { GITHUB_TOKEN: "abc" },
    });

    const jsonRes = parseMcpServerInput(
      JSON.stringify({
        mcpServers: {
          playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
          linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer tok" } },
        },
      })
    );
    expect(jsonRes.ok).toBe(true);
    expect(jsonRes.kind).toBe("json");
    expect(jsonRes.servers).toHaveLength(2);
    expect(jsonRes.servers[0].name).toBe("playwright");
    expect(jsonRes.servers[1]).toMatchObject({
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: "Bearer tok" },
    });
  });

  it("discovers MCP servers across Claude, Codex, and Antigravity configs and exposes API", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-home-"));
    try {
      fs.writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({
          mcpServers: {
            "kimi-cu": { command: "npx", args: ["-y", "kimi-cu"] },
          },
        })
      );
      fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, ".codex", "config.toml"),
        `[mcp_servers."kimi-cu"]\ncommand = "npx"\nargs = ["-y", "kimi-cu"]\n`
      );
      fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity"), { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, ".gemini", "antigravity", "mcp_config.json"),
        JSON.stringify({
          mcpServers: {
            "kimi-cu": { command: "npx", args: ["-y", "kimi-cu"] },
            "docs-http": { url: "https://mcp.context7.com/mcp" },
          },
        })
      );

      const res = discoverLocalMcpServers(new Set(["docs-http"]), fakeHome);
      expect(res.scannedSources).toEqual(expect.arrayContaining(["Claude", "Codex", "Antigravity"]));
      const kimi = res.servers.find((s) => s.key === "kimi-cu");
      expect(kimi).toBeDefined();
      expect(kimi?.sources).toEqual(["Claude", "Antigravity", "Codex"]);
      expect(kimi?.imported).toBe(false);

      const docs = res.servers.find((s) => s.key === "docs-http");
      expect(docs?.imported).toBe(true);
      expect(docs?.transport).toBe("http");
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }

    const apiRes = await fetch(`${daemon.baseUrl}/api/v1/mcp-servers/discovered`);
    expect(apiRes.status).toBe(200);
    const body = (await apiRes.json()) as { servers: unknown[]; scannedSources: string[] };
    expect(Array.isArray(body.servers)).toBe(true);
    expect(Array.isArray(body.scannedSources)).toBe(true);
  });

  it("auto-creates dedicated group workspace, syncs CHAT.md, and exposes group file APIs", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "bot_grp_ws",
      name: "群测试助手",
      avatar: "",
      role: "测试",
      persona: "你是测试助手",
      isMaster: true,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });

    const createRes = await fetch(`${daemon.baseUrl}/api/v1/channels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "group",
        name: "相亲相爱一家人",
        memberBotIds: [bot.id],
        masterBotId: bot.id,
        workspaceRoot: "",
        maxHops: 3,
      }),
    });
    expect(createRes.status).toBe(201);
    const { channel } = (await createRes.json()) as {
      channel: { id: string; workspaceRoot: string };
    };
    expect(channel.workspaceRoot).toContain(path.join("groups", channel.id, "workspace"));
    expect(fs.existsSync(channel.workspaceRoot)).toBe(true);

    const filesRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/files`);
    expect(filesRes.status).toBe(200);
    const filesJson = (await filesRes.json()) as {
      tree: Array<{ name: string; type: string }>;
    };
    const names = filesJson.tree.map((n) => n.name);
    expect(names).toEqual(
      expect.arrayContaining(["workspace", "transcript.jsonl", "README.md", "group.json"])
    );

    // Write a deliverable file inside group workspace/
    const putRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=${encodeURIComponent("workspace/plan.md")}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# 群协作计划\n\n共同推进项目" }),
      }
    );
    expect(putRes.status).toBe(200);

    const readRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=${encodeURIComponent("workspace/plan.md")}`
    );
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { content: string; readonly: boolean };
    expect(readJson.readonly).toBe(false);
    expect(readJson.content).toContain("群协作计划");

    // Send a user message and confirm structured transcript.jsonl updates
    const msgRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${channel.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "大家好，今天一起整理文档" }),
    });
    expect(msgRes.status).toBe(202);

    const chatRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channel.id}/file?path=transcript.jsonl`
    );
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as { content: string; readonly: boolean };
    expect(chatJson.readonly).toBe(true);
    const records = chatJson.content
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { content: string });
    expect(records.some((r) => r.content.includes("大家好，今天一起整理文档"))).toBe(true);
  });
});
