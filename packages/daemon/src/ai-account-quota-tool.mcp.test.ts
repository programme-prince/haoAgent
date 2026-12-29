import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      aiAccountHomeDir: path.join(temp, "isolated-home"),
      aiAccountEnv: {},
    });
    daemonsToClose.push(daemon);
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });

    // Seed system default claude-sdk credentials (read-only mode detects local config directly).
    const claudeDir = path.join(temp, "isolated-home", ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "oauth-token-secret", subscriptionType: "pro" } })
    );
    fs.writeFileSync(
      path.join(claudeDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "dev@example.com", accountUuid: "uuid-1" } })
    );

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
    expect(text).toContain("dev@example.com");
    expect(text).toContain("provider=\"<codex-app|claude-sdk|antigravity|opencode|dsh|pi>\"");
    // Safety: no credential / filesystem leaks
    expect(text).not.toMatch(/homeDir|CODEX_HOME|CLAUDE_CONFIG_DIR|apiKey|sk-|oauth-token-secret/);
    expect(text).not.toContain(claudeDir);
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
      aiAccountHomeDir: path.join(temp, "isolated-home"),
      aiAccountEnv: {},
    });
    daemonsToClose.push(daemon);
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });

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

  it("refresh=true refreshes only the selected provider, or all when unfiltered, and degrades on refresh errors", async () => {
    const temp = createTempDir();
    const daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      antigravityBridge: new NullAntigravityBridge(),
      aiAccountHomeDir: path.join(temp, "isolated-home"),
      aiAccountEnv: {},
    });
    daemonsToClose.push(daemon);
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });

    const bot = daemon.botRegistry.createBot({
      id: "quota_bot3",
      name: "额度Bot3",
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
    const ctx = { botId: bot.id, channelId: dm.id, traceId: "t3", hopDepth: 0 };

    const getSnapshot = () => daemon.aiAccountStore.getSnapshot();
    const refreshQuotaSpy = vi
      .spyOn(daemon.aiAccountStore, "refreshQuota")
      .mockImplementation(async () => getSnapshot());
    const refreshAllSpy = vi
      .spyOn(daemon.aiAccountStore, "refreshAllQuotas")
      .mockImplementation(async () => getSnapshot());

    const filtered = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: { provider: "claude-sdk", refresh: true } },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(filtered.result.isError).toBeFalsy();
    expect(filtered.result.content[0].text).toContain("已强制刷新");
    expect(refreshQuotaSpy).toHaveBeenCalledTimes(1);
    expect(refreshQuotaSpy).toHaveBeenCalledWith(
      "claude-sdk",
      expect.objectContaining({ force: true })
    );
    expect(refreshAllSpy).not.toHaveBeenCalled();

    refreshQuotaSpy.mockClear();
    refreshAllSpy.mockClear();
    const all = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: { refresh: true } },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(all.result.isError).toBeFalsy();
    expect(all.result.content[0].text).toContain("已强制刷新");
    expect(refreshAllSpy).toHaveBeenCalledTimes(1);
    expect(refreshAllSpy).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(refreshQuotaSpy).not.toHaveBeenCalled();

    refreshAllSpy.mockRejectedValueOnce(new Error("quota backend boom"));
    const failed = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: { refresh: true } },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(failed.result.isError).toBeFalsy();
    expect(failed.result.content[0].text).toContain("查询 AI 账户额度失败：quota backend boom");
  });

  it("degrades gracefully when no AI account is configured", async () => {
    const temp = createTempDir();
    const daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      antigravityBridge: new NullAntigravityBridge(),
      aiAccountHomeDir: path.join(temp, "isolated-home"),
      aiAccountEnv: {},
    });
    daemonsToClose.push(daemon);
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });

    const bot = daemon.botRegistry.createBot({
      id: "quota_bot4",
      name: "额度Bot4",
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
    const ctx = { botId: bot.id, channelId: dm.id, traceId: "t4", hopDepth: 0 };

    const res = (await mcp.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_agent_quotas", arguments: {} },
    })) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(res.result.isError).toBeFalsy();
    const text = res.result.content[0].text;
    expect(text).toContain("AI 账户额度总览");
    expect(text).toContain("尚未检测到已配置的 AI 账户或登录凭证");
    expect(text).toContain("`opencode` (OpenCode) — 该引擎暂不支持额度查询");
  });
});
