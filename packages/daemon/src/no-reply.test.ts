import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripTrailingNoReply } from "./core/no-reply.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("stripTrailingNoReply", () => {
  it("strips a trailing NO_REPLY line and keeps the body", () => {
    expect(stripTrailingNoReply("汇报正文。\n\nNO_REPLY")).toEqual({
      text: "汇报正文。",
      stripped: true,
    });
    expect(stripTrailingNoReply("汇报正文。\nNO_REPLY\n\n  ")).toEqual({
      text: "汇报正文。",
      stripped: true,
    });
  });

  it("reports stripped with empty body when only NO_REPLY is present", () => {
    expect(stripTrailingNoReply("NO_REPLY")).toEqual({ text: "", stripped: true });
    expect(stripTrailingNoReply("  \nNO_REPLY\n")).toEqual({ text: "", stripped: true });
  });

  it("leaves text untouched when NO_REPLY is not a standalone trailing line", () => {
    const inline = "可以回复 NO_REPLY 来静默收口。";
    expect(stripTrailingNoReply(inline)).toEqual({ text: inline, stripped: false });
    const middle = "NO_REPLY\n\n后续还有正文。";
    expect(stripTrailingNoReply(middle)).toEqual({ text: middle, stripped: false });
    const quoted = "说明：\n\n`NO_REPLY`";
    expect(stripTrailingNoReply(quoted)).toEqual({ text: quoted, stripped: false });
    expect(stripTrailingNoReply("普通正文")).toEqual({ text: "普通正文", stripped: false });
  });
});

describe("silent reply trailing NO_REPLY handling", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-no-reply-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function stubReply(reply: string) {
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn() {
        yield { type: "session_ready", externalSessionId: "ext_stub" };
        yield { type: "text_delta", text: reply };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: reply };
      },
      async cancelTurn() {},
      async close() {},
    }));
  }

  function setupChannel() {
    const bot = daemon.botRegistry.createBot({
      id: "bot_nr",
      name: "静默测试",
      avatar: "",
      role: "",
      persona: "",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    const channel = daemon.collabEngine.createChannel({
      type: "dm",
      name: "静默测试",
      workspaceRoot: tmpDir,
      maxHops: 4,
      memberBotIds: [bot.id],
    });
    return { bot, channel };
  }

  it("strips a trailing NO_REPLY line during silent turns and keeps the body", async () => {
    stubReply("巡检完成，无需处理。\n\nNO_REPLY");
    const { bot, channel } = setupChannel();

    const result = await daemon.collabEngine.runBotTurn({
      botId: bot.id,
      channel,
      traceId: "wake_task_123",
      hopDepth: 0,
      prompt: "按需汇报",
      parentMessageId: null,
    });

    expect(result.suppressed).toBeFalsy();
    expect(result.message.content).toBe("巡检完成，无需处理。");
    expect(result.finalText).toBe("巡检完成，无需处理。");
    const stored = daemon.collabEngine.listMessages(channel.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].content).toBe("巡检完成，无需处理。");
    expect(stored[0].content).not.toContain("NO_REPLY");
    const textBlocks = (stored[0].blocks ?? []).filter((block) => block.type === "text");
    expect(textBlocks.every((block) => !block.text.includes("NO_REPLY"))).toBe(true);
  });

  it("keeps the existing full suppression when the reply is only NO_REPLY", async () => {
    stubReply("NO_REPLY");
    const { bot, channel } = setupChannel();

    const result = await daemon.collabEngine.runBotTurn({
      botId: bot.id,
      channel,
      traceId: "wake_task_456",
      hopDepth: 0,
      prompt: "按需汇报",
      parentMessageId: null,
    });

    expect(result.suppressed).toBe(true);
    expect(daemon.collabEngine.listMessages(channel.id)).toHaveLength(0);
  });

  it("does not touch trailing NO_REPLY in normal user turns", async () => {
    stubReply("关于 NO_REPLY 机制的说明。\n\nNO_REPLY");
    const { bot, channel } = setupChannel();

    const result = await daemon.collabEngine.runBotTurn({
      botId: bot.id,
      channel,
      traceId: "trc_normal_1",
      hopDepth: 0,
      prompt: "介绍一下 NO_REPLY",
      parentMessageId: null,
    });

    expect(result.suppressed).toBeFalsy();
    expect(result.message.content).toBe("关于 NO_REPLY 机制的说明。\n\nNO_REPLY");
    expect(daemon.collabEngine.listMessages(channel.id)).toHaveLength(1);
  });
});
