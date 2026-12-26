import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as flushImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FEISHU_ACCOUNT_ID, getBotDir, getBotWorkspaceDir } from "@haoagent/shared";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function waitFor(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await flushImmediate();
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Feishu outbound attachments integration", () => {
  let temp: string;
  let dbPath: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-feishu-att-e2e-"));
    dbPath = path.join(temp, "daemon.db");
    daemon = await startDaemonServer({
      port: 0,
      dbPath,
      dataDir: temp,
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
    daemon.settingsStore.updateSettings({
      uiLocale: "zh-CN",
      imGateways: { notifyOnBotReply: true },
    });
  });

  afterEach(async () => {
    await daemon.close();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function setupBotAndMapping() {
    const bot = daemon.botRegistry.createBot({
      id: "writer",
      name: "Writer",
      isMaster: true,
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: path.join(temp, "project"),
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    fs.mkdirSync(bot.workspaceRoot, { recursive: true });
    const channel = daemon.collabEngine.createChannel({
      type: "dm",
      name: "Writer DM",
      memberBotIds: [bot.id],
      masterBotId: bot.id,
      workspaceRoot: bot.workspaceRoot,
    });

    const sendMessage = vi.fn(async (_ext: string, _text: string) => ({ messageId: `txt_${Math.random()}` }));
    const sendAttachment = vi.fn(async (_ext: string, att: { name: string }) => ({
      messageId: `att_${att.name}`,
      msgType: "file" as const,
      fileKey: `fk_${att.name}`,
    }));
    daemon.imGatewayManager.registerAdapter({
      platform: "feishu",
      accountId: DEFAULT_FEISHU_ACCOUNT_ID,
      mode: "bidirectional",
      async start() {},
      async stop() {},
      isRunning: () => true,
      getLastError: () => undefined,
      sendMessage,
      sendAttachment,
      async editMessage() {},
      async sendApprovalCard() {},
    });
    daemon.imGatewayManager.bindChannel("feishu", "oc_e2e_1", bot.id, channel.id, DEFAULT_FEISHU_ACCOUNT_ID);
    return { bot, channel, sendMessage, sendAttachment };
  }

  it("pushes send_artifact files without duplicating default caption and pushes custom caption", async () => {
    const { bot, channel, sendMessage, sendAttachment } = setupBotAndMapping();
    const wsFile = path.join(bot.workspaceRoot, "report.pdf");
    fs.writeFileSync(wsFile, "%PDF-1.4 report");

    await daemon.collabEngine.sendArtifact(
      { botId: bot.id, channelId: channel.id, traceId: "tr_art_1", hopDepth: 0, issuedAt: Date.now() },
      { path: "report.pdf" }
    );
    await waitFor(() => sendAttachment.mock.calls.length === 1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(sendAttachment.mock.calls[0][1].name).toBe("report.pdf");

    sendAttachment.mockClear();
    await daemon.collabEngine.sendArtifact(
      { botId: bot.id, channelId: channel.id, traceId: "tr_art_2", hopDepth: 0, issuedAt: Date.now() },
      { filename: "notes.txt", content: "hello feishu", caption: "这是你要的备注" }
    );
    await waitFor(() => sendAttachment.mock.calls.length === 1 && sendMessage.mock.calls.length === 1);
    expect(sendMessage.mock.calls[0][1]).toBe("这是你要的备注");
    expect(sendAttachment.mock.calls[0][1].name).toBe("notes.txt");
    expect(getBotDir(bot.id, temp)).toBeTruthy();
    expect(getBotWorkspaceDir(bot.id, temp)).toBeTruthy();
  });

  it("pushes message.done text+attachments and attachment-only replies, and respects notifyOnBotReply=false", async () => {
    const { bot, channel, sendMessage, sendAttachment } = setupBotAndMapping();
    const attFile = path.join(bot.workspaceRoot, "data.csv");
    fs.writeFileSync(attFile, "a,b\n1,2\n");

    const db = openDaemonDatabase(dbPath);
    const eventBus = (
      daemon.collabEngine as unknown as {
        eventBus: { emit(channelId: string, traceId: string, event: Record<string, unknown>): void };
      }
    ).eventBus;
    const now = new Date().toISOString();
    const insertMsg = (id: string, content: string) => {
      db
        .prepare(
          `INSERT INTO messages (id, channel_id, trace_id, parent_message_id, sender_type, sender_bot_id, target_bot_id, hop_depth, content, thought, tool_calls_json, blocks_json, attachments_json, error_json, status, source_gateway, created_at, updated_at)
           VALUES (?, ?, 'tr_done', NULL, 'bot', ?, NULL, 0, ?, '', '[]', '[]', ?, NULL, 'done', 'desktop', ?, ?)`
        )
        .run(
          id,
          channel.id,
          bot.id,
          content,
          JSON.stringify([{ type: "file", path: "data.csv", name: "data.csv", scope: "workspace" }]),
          now,
          now
        );
    };

    try {
      insertMsg("msg_both", "数据已导出");
      eventBus.emit(channel.id, "tr_done", {
        type: "message.done",
        messageId: "msg_both",
        status: "done",
        finalContent: "数据已导出",
      });
      await waitFor(() => sendMessage.mock.calls.length === 1 && sendAttachment.mock.calls.length === 1);
      expect(sendMessage.mock.calls[0][1]).toBe("数据已导出");
      expect(sendAttachment.mock.calls[0][1].name).toBe("data.csv");

      // Attachment-only reply (empty finalContent).
      sendMessage.mockClear();
      sendAttachment.mockClear();
      insertMsg("msg_att_only", "");
      eventBus.emit(channel.id, "tr_done", {
        type: "message.done",
        messageId: "msg_att_only",
        status: "done",
        finalContent: "   ",
      });
      await waitFor(() => sendAttachment.mock.calls.length === 1);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(sendAttachment.mock.calls[0][1].name).toBe("data.csv");

      // notifyOnBotReply = false suppresses both text and attachments (and send_artifact).
      sendMessage.mockClear();
      sendAttachment.mockClear();
      daemon.settingsStore.updateSettings({ imGateways: { notifyOnBotReply: false } });
      insertMsg("msg_muted", "不该发出");
      eventBus.emit(channel.id, "tr_done", {
        type: "message.done",
        messageId: "msg_muted",
        status: "done",
        finalContent: "不该发出",
      });
      await daemon.collabEngine.sendArtifact(
        { botId: bot.id, channelId: channel.id, traceId: "tr_art_muted", hopDepth: 0, issuedAt: Date.now() },
        { path: "data.csv" }
      );
      await new Promise((r) => setTimeout(r, 80));
      expect(sendMessage).not.toHaveBeenCalled();
      expect(sendAttachment).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
