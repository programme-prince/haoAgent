import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubMcpHandler } from "@haoagent/hub-mcp";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import type { AntigravityCredentialBackend, ParsedAntigravityCredential } from "./core/antigravity-credential-bridge.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-quota-mcp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemonsToClose.length > 0) {
    const daemon = daemonsToClose.pop()!;
    try {
      await daemon.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows
    }
  }
});

const daemonsToClose: DaemonInstance[] = [];

class NullAntigravityBridge implements AntigravityCredentialBackend {
  async readActive(): Promise<ParsedAntigravityCredential | null> {
    return null;
  }
  async writeActive(
    contents: string,
    _expectedCurrentContents?: string | null
  ): Promise<ParsedAntigravityCredential> {
    throw new Error("not supported in test");
  }
}

describe("list_agent_quotas MCP tool", () => {
  it("lists cached quota snapshot for all providers without leaking sensitive fields", async () => {
    const temp = createTempDir();
    const daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      antigravityBridge: new NullAntigravityBridge(),
    });
    daemonsToClose.push(daemon);

    // Seed a claude-sdk managed account with quota via the store API.
    const homeDir = path.join(temp, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const prep = daemon.aiAccountStore.prepareAccountForLogin("claude-sdk", { displayName: "主力号" });
    expect(prep.account).toBeTruthy();
    const finalized = daemon.aiAccountStore.finalizeAccountLogin("claude-sdk", prep.account!.id);
    expect(finalized).toBeTruthy();

    const bot = daemon.botRegistry.createBot({
      id: "quota_bot",
      name: "额度Bot",
      avatar: "",
      role: "测试",
      persona: "简洁",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      enabled: true,
    });
    const dm = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock" });
    const mcp = new HubMcpHandler(daemon.collabEngine);
    const ctx = { botId: bot.id, channelId: dm.id, traceId: "t1", hopDepth: 0 };

    const res = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: {} },
    })) as { result: { content: Array<{ type: string; text: string }>; isError?: boolean } };
    expect(res.result.isError).toBeFalsy();
    const text = res.result.content[0].text;
    expect(text).toContain("AI 账户额度总览");
    expect(text).toContain("`claude-sdk`");
    expect(text).toContain("「主力号」");
    expect(text).toContain("provider=\"<codex-app|claude-sdk|antigravity|opencode|dsh>\"");
    // Safety: no credential / filesystem leaks
    expect(text).not.toMatch(/homeDir|CODEX_HOME|CLAUDE_CONFIG_DIR|apiKey|sk-/);
    expect(text).not.toContain(prep.account!.homeDir!);
    // Structured output of tools/list must include the new tool
    const toolsRes = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string }> } };
    expect(toolsRes.result.tools.map((t) => t.name)).toContain("list_agent_quotas");
  });

  it("supports provider filtering and rejects unknown providers", async () => {
    const temp = createTempDir();
    const daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      antigravityBridge: new NullAntigravityBridge(),
    });
    daemonsToClose.push(daemon);

    const bot = daemon.botRegistry.createBot({
      id: "quota_bot2",
      name: "额度Bot2",
      avatar: "",
      role: "测试",
      persona: "简洁",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      enabled: true,
    });
    const dm = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock" });
    const mcp = new HubMcpHandler(daemon.collabEngine);
    const ctx = { botId: bot.id, channelId: dm.id, traceId: "t2", hopDepth: 0 };

    const res = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: { provider: "codex-app" } },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(res.result.isError).toBeFalsy();
    const text = res.result.content[0].text;
    expect(text).toContain("`codex-app`");
    expect(text).not.toContain("`claude-sdk` (Claude Code)");
    expect(text).toContain("refresh=true");

    const bad = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: { provider: "not-real" } },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0].text).toContain("不支持的 provider");
  });
});
