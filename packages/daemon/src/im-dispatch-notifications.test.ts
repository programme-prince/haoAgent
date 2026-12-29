import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as flushImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_FEISHU_ACCOUNT_ID, type ProjectRecord, type RuntimeEvent } from "@haoagent/shared";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { TelegramGatewayAdapter } from "./gateways/telegram-adapter.js";
import type { ImPlatform } from "./gateways/types.js";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("IM dispatch notifications", () => {
  let temp: string;
  let dbPath: string;
  let daemon: DaemonInstance;
  let daemonOpen: boolean;

  const start = async () => {
    const instance = await startDaemonServer({
      port: 0,
      dbPath,
      dataDir: temp,
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
    daemonOpen = true;
    return instance;
  };

  async function stop() {
    daemonOpen = false;
    await daemon.close();
  }

  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-im-dispatch-"));
    dbPath = path.join(temp, "daemon.db");
    daemon = await start();
    daemon.settingsStore.updateSettings({ uiLocale: "zh-CN" });
  });

  afterEach(async () => {
    if (daemonOpen) await stop();
    vi.restoreAllMocks();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function seedBot(id: string, name: string, isMaster = false) {
    return daemon.botRegistry.createBot({
      id, name, isMaster, avatar: "", role: "", persona: "",
      runtimeType: "mock", runtimeConfig: {}, workspaceRoot: temp,
      approvalPolicy: "auto-safe", extraMcpServers: [],
    });
  }

  function seedGroup(projectId?: string) {
    const master = seedBot("master", "Coordinator", true);
    const worker = seedBot("worker", "Reviewer");
    const group = daemon.collabEngine.createChannel({
      type: "group", name: "Project chat", memberBotIds: [master.id, worker.id],
      masterBotId: master.id, projectId,
    });
    return {
      group,
      master,
      worker,
      ctx: { botId: master.id, channelId: group.id, traceId: "tr_dispatch", hopDepth: 0, issuedAt: Date.now() },
      task: { targetBotId: worker.id, title: "Review changes", message: "Review the changes",
        expectedWrite: false, waitReply: false, notifyOnComplete: false, timeoutSec: 30 },
    };
  }

  function bind(platform: ImPlatform, botId: string, channelId: string, stopAdapter = async () => {}) {
    const accountId = platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : undefined;
    const sendMessage = vi.fn(async (_externalId: string, _text: string) => ({ messageId: platform }));
    daemon.imGatewayManager.registerAdapter({
      platform, accountId, mode: "bidirectional", sendMessage,
      async start() {}, stop: stopAdapter, isRunning: () => true, getLastError: () => undefined,
      async editMessage() {}, async sendApprovalCard() {},
    });
    daemon.imGatewayManager.bindChannel(platform, `${platform}-chat`, botId, channelId, accountId);
    return sendMessage;
  }

  function mockRuntime(sendTurn: (prompt: string) => AsyncIterable<RuntimeEvent>) {
    return vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-session", sendTurn,
      async close() {}, async cancelTurn() {}, async resolveApproval() {},
    });
  }

  function denyDispatch(condition = "true") {
    return daemon.userHooksRunner.createHook({
      scope: "global", actor: "test",
      rule: { event: "dispatch.before", command: process.execPath, args: ["-e",
        `const input = JSON.parse(require('node:fs').readFileSync(0));
         if (${condition}) { console.error('probe offline'); process.exitCode = 17; }`] },
    });
  }

  it("blocks Antigravity before session creation and lets the script allow a different runtime", async () => {
    const bot = seedBot("guarded", "Guarded", true);
    const agy = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "antigravity", model: "agy-fixture" });
    const codex = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const hook = denyDispatch('input.payload.runtimeType === "antigravity" && input.payload.model === "agy-fixture"');
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
    });
    const turn = (channel: typeof agy) => daemon.collabEngine.runBotTurn({
      botId: bot.id, channel, traceId: channel.id, hopDepth: 0, prompt: "private prompt", parentMessageId: null,
    });
    const denied = await turn(agy);
    expect(denied.message).toMatchObject({ status: "error", error: { code: "hooks.dispatchBlocked", params: { hookId: hook.id } } });
    expect(denied.finalText).toContain("probe offline");
    expect(createSession).not.toHaveBeenCalled();
    expect(daemon.collabEngine.listMessages(agy.id)).toEqual([denied.message]);
    await expect(turn(codex)).resolves.toMatchObject({ message: { status: "done" }, finalText: "ok" });
    expect(createSession).toHaveBeenCalledExactlyOnceWith("codex-app", expect.objectContaining({ channelId: codex.id }));
    expect(daemon.userHooksRunner.getLog()).toMatchObject([{ ok: true, exitCode: 0 }, { ok: false, exitCode: 17 }]);
  });

  it.each([false, true])("returns and settles a denied send_to_bot (waitReply=%s)", async (waitReply) => {
    const { group, ctx, task, master } = seedGroup();
    const send = bind("telegram", master.id, group.id);
    denyDispatch('input.payload.kind === "send_to_bot" && !!input.payload.dispatchId');
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "unexpected" };
    });
    const result = await daemon.collabEngine.sendToBot(ctx, { ...task, waitReply, notifyOnComplete: !waitReply });
    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("probe offline") });
    const db = openDaemonDatabase(dbPath);
    try {
      const row = db.prepare("SELECT terminal_json, callback_status FROM bot_dispatches WHERE id = ?")
        .get(String(result.dispatch_id));
      expect(row).toMatchObject({ callback_status: "off" });
      expect(JSON.parse(String(row?.terminal_json))).toMatchObject({ kind: "failed", status: "error" });
    } finally {
      db.close();
    }
    expect(daemon.collabEngine.listMessages(group.id).map(m => m.status)).toEqual(["error"]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][1]).toContain("任务失败");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("records a rejected project dispatch in the project session and the originating group", async () => {
    const repo = path.join(temp, "guarded-project");
    fs.mkdirSync(repo);
    const response = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ root: repo }),
    });
    expect(response.ok).toBe(true);
    const { project } = await response.json() as { project: ProjectRecord };
    const { group, ctx, task } = seedGroup(project.id);
    denyDispatch(`input.payload.projectId === ${JSON.stringify(project.id)} && input.payload.channelType === "dm"`);
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession");
    const result = await daemon.collabEngine.sendToBot(ctx, { ...task });
    expect(result).toMatchObject({ status: "error", target_channel_id: expect.any(String), error: expect.stringContaining("probe offline") });
    expect(daemon.collabEngine.listMessages(String(result.target_channel_id))).toMatchObject([{ status: "error" }]);
    expect(daemon.collabEngine.listMessages(group.id)).toMatchObject([{
      status: "error", blocks: [{ type: "bot_dispatch", kind: "failed", status: "error" }],
    }]);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("settles a denied callback without retrying the parent turn", async () => {
    const { group, ctx, task } = seedGroup();
    denyDispatch('input.payload.kind === "turn"');
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "worker result" };
    });
    const { dispatch_id } = await daemon.collabEngine.sendToBot(ctx, { ...task, notifyOnComplete: true });
    const db = openDaemonDatabase(dbPath);
    try {
      const callback = () => db.prepare("SELECT callback_status, callback_attempts FROM bot_dispatches WHERE id = ?")
        .get(String(dispatch_id));
      await vi.waitFor(() => expect(callback()).toMatchObject({ callback_status: "off", callback_attempts: 1 }), { timeout: 5000 });
      expect(daemon.collabEngine.listMessages(group.id)).toContainEqual(
        expect.objectContaining({ error: expect.objectContaining({ code: "hooks.dispatchBlocked" }) }),
      );
      expect(daemon.userHooksRunner.getLog().map(entry => entry.ok)).toEqual([false, true]);
      expect(createSession).toHaveBeenCalledOnce();

      await stop();
      daemon = await start();
      expect(callback()).toMatchObject({ callback_status: "off", callback_attempts: 1 });
    } finally {
      db.close();
    }
  });

  it("cancels an inline dispatch while its hook is still running", async () => {
    const { group, ctx, task, master } = seedGroup();
    const send = bind("telegram", master.id, group.id);
    const engine = daemon.collabEngine;
    const marker = path.join(temp, "hook-running");
    daemon.userHooksRunner.createHook({
      scope: "global", actor: "test",
      rule: { event: "dispatch.before", command: process.execPath, args: ["-e",
        "require('node:fs').writeFileSync(process.argv[1], 'started'); setInterval(() => {}, 1000);", marker] },
    });
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession");
    const dispatch = engine.sendToBot(ctx, { ...task, notifyOnComplete: true });
    const db = openDaemonDatabase(dbPath);
    try {
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 5000 });
      const row = db.prepare("SELECT id FROM bot_dispatches WHERE channel_id = ?").get(group.id);
      expect(await engine.cancelGroupDispatch(group.id, String(row?.id))).toEqual({ cancelled: true });
      await expect(dispatch).resolves.toMatchObject({ status: "cancelled" });
      expect(db.prepare("SELECT callback_status FROM bot_dispatches WHERE id = ?").get(row?.id as string))
        .toMatchObject({ callback_status: "off" });
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send.mock.calls[0][1]).toContain("任务已取消");
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("settles a denied subsession report without queuing another parent turn", async () => {
    const bot = seedBot("coordinator", "Coordinator", true);
    const primary = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    denyDispatch('input.payload.kind === "turn"');
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "child result" };
    });
    const { task_id } = await daemon.collabEngine.dispatchSubsession({
      botId: bot.id, channelId: primary.id, traceId: "tr_report", hopDepth: 0,
    }, {
      title: "Report after finish", task: "Proceed", runtimeType: "codex-app",
      waitResult: false, notifyOnComplete: true, timeoutSec: 30,
    });
    const db = openDaemonDatabase(dbPath);
    try {
      const delivery = () => db.prepare("SELECT state, delivery FROM subsession_tasks WHERE id = ?").get(String(task_id));
      await vi.waitFor(() => expect(delivery()).toMatchObject({ state: "done", delivery: "failed" }), { timeout: 5000 });
      expect(daemon.userHooksRunner.getLog().map(entry => entry.ok)).toEqual([false, true]);
      expect(createSession).toHaveBeenCalledOnce();
    } finally {
      db.close();
    }
  });

  it("blocks async subsessions at the HTTP entry point and preserves a reused session's configuration", async () => {
    const bot = seedBot("coordinator", "Coordinator", true);
    const primary = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const child = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app", parentSessionId: primary.id, model: "original" });
    const send = bind("telegram", bot.id, primary.id);
    denyDispatch('input.payload.kind === "dispatch_subsession" && !!input.payload.subsessionTaskId && input.payload.runtimeType === "antigravity"');
    const createSession = vi.spyOn(daemon.runtimeManager, "createSession");
    const checkHealth = vi.spyOn(daemon.runtimeManager, "checkHealth");
    const token = daemon.tokenRegistry.issue({ botId: bot.id, channelId: primary.id, traceId: "tr_denied", hopDepth: 0 });
    const response = await fetch(`${daemon.baseUrl}/api/v1/channels/${primary.id}/dispatch-subsession`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Blocked task", task: "Private instructions", runtimeType: "antigravity", sessionId: child.id }),
    });
    expect(response.status).toBe(403);
    const result = await response.json();
    expect(result).toMatchObject({ status: "error", session_id: child.id, error: expect.stringContaining("probe offline") });
    expect(daemon.collabEngine.getChannel(child.id)?.session).toMatchObject({ runtimeType: "codex-app", model: "original" });
    const db = openDaemonDatabase(dbPath);
    try {
      expect(db.prepare("SELECT state, delivery FROM subsession_tasks WHERE id = ?").get(result.task_id))
        .toMatchObject({ state: "error", delivery: "off" });
    } finally {
      db.close();
    }
    expect(daemon.collabEngine.listMessages(child.id).map(m => m.status)).toEqual(["error"]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][1]).toContain("任务失败");
    expect(createSession).not.toHaveBeenCalled();
    expect(checkHealth).not.toHaveBeenCalled();
    daemon.userHooksRunner.saveGlobalRules([]);
    const allowed = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "after allow" };
    });
    await expect(daemon.collabEngine.dispatchSubsession({
      botId: bot.id, channelId: primary.id, traceId: "tr_allowed", hopDepth: 0,
    }, {
      title: "Allowed task", task: "Proceed", runtimeType: "antigravity", sessionId: child.id,
      waitResult: true, notifyOnComplete: false, timeoutSec: 30,
    })).resolves.toMatchObject({ status: "completed", reply_text: "after allow" });
    expect(allowed).toHaveBeenCalledExactlyOnceWith("antigravity", expect.objectContaining({ channelId: child.id }));
    expect(daemon.collabEngine.getChannel(child.id)?.session?.runtimeType).toBe("antigravity");
  });

  it("guards inline revisions and automation turns and releases the channel when denied", async () => {
    const bot = seedBot("guarded", "Guarded", true);
    const channel = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "antigravity" });
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "Original answer" };
    });
    const original = await daemon.collabEngine.runBotTurn({
      botId: bot.id, channel, traceId: "tr_original", hopDepth: 0, prompt: "Original question", parentMessageId: null,
    });
    createSession.mockClear();
    denyDispatch('["revision", "automation"].includes(input.payload.kind)');
    await expect(daemon.collabEngine.reviseMessage(channel.id, original.message.id, {
      selectedText: "Original", instruction: "Explain", prefixContext: "", suffixContext: " answer",
    })).rejects.toThrow("probe offline");
    const automation = daemon.automationEngine.createAutomation({
      name: "Guarded auto", botId: bot.id, channelId: channel.id, prompt: "Run scheduled task",
      triggerType: "interval", intervalSec: 3600, sessionStrategy: "reuse_channel",
    });
    await expect(daemon.collabEngine.runAutomation(automation))
      .resolves.toMatchObject({ status: "error", summary: expect.stringContaining("probe offline") });
    expect(createSession).not.toHaveBeenCalled();
    expect(daemon.collabEngine.getChannel(channel.id)?.session?.busy).toBe(false);
  });

  it("shows a denied side-chat turn and preserves the user's question", async () => {
    const bot = seedBot("side", "Side chat", true);
    const engine = daemon.collabEngine;
    const channel = engine.createBotSession(bot.id, { runtimeType: "claude-sdk" }, { workspaceRoot: temp });
    const createSession = mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "Source answer" };
    });
    const source = await engine.runBotTurn({
      botId: bot.id, channel, traceId: "tr_source", hopDepth: 0, prompt: "Source question", parentMessageId: null,
    });
    createSession.mockClear();
    const hook = denyDispatch(`input.payload.kind === "tool_free" && input.payload.channelId === ${JSON.stringify(channel.id)}`);
    const chat = engine.openSideChat(channel.id, temp, source.message.id);
    engine.sideChats.ask(channel.id, chat.id, "Follow-up question", chat.revision, id => engine.sideChatRuntime(channel, id));
    const blocked = await engine.sideChats.wait(channel.id, chat.id);
    expect(blocked).toMatchObject({ draft: "Follow-up question", turns: [{ status: "error", error: expect.stringContaining(hook.id) }] });
    expect(blocked.turns[0].error).toContain("probe offline");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("sends a project worker's marked result to both origin bindings even when the coordinator replies NO_REPLY", async () => {
    const repo = path.join(temp, "project");
    fs.mkdirSync(repo);
    const response = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ root: repo }),
    });
    expect(response.status).toBeLessThan(300);
    const { project } = await response.json() as { project: ProjectRecord };
    const { master, group, ctx, task } = seedGroup(project.id);
    const feishu = bind("feishu", master.id, group.id);
    const telegram = bind("telegram", master.id, group.id);
    const fakeKey = "ghp_" + "A".repeat(32);
    const result = `检查通过 ${"长".repeat(1188)} ${fakeKey} ${"尾".repeat(200)}`;
    const run = mockRuntime(async function* (prompt) {
      const text = prompt.includes("GROUP_RESULT_SUMMARY")
        ? `完整工作日志\n<!-- GROUP_RESULT_SUMMARY -->\n${result}\n<!-- /GROUP_RESULT_SUMMARY -->`
        : "NO_REPLY";
      yield { type: "turn_complete", stopReason: "end_turn", finalText: text };
    });

    await daemon.collabEngine.sendToBot(ctx, { ...task, notifyOnComplete: true });
    await vi.waitFor(() => expect(run.mock.calls.length).toBeGreaterThanOrEqual(2));
    await vi.waitFor(() => expect(telegram).toHaveBeenCalledTimes(2));
    expect(feishu).toHaveBeenCalledTimes(2);
    expect(feishu.mock.calls[0]).toEqual(["feishu-chat", "已派发给 Reviewer · Review changes"]);
    const [heading, detail] = feishu.mock.calls[1][1].split("\n\n");
    expect(heading).toBe("任务完成 · Reviewer · Review changes");
    expect(Array.from(detail).length).toBeGreaterThan(1200);
    expect(detail).toMatch(/^检查通过/);
    expect(detail).not.toMatch(/…$/);
    expect(detail).not.toContain("ghp_");
    expect(telegram.mock.calls[1].slice(0, 2)).toEqual(["telegram-chat", feishu.mock.calls[1][1]]);
  });

  it("localizes inline failures, sanitizes diagnostics, and sends ordinary replies independently", async () => {
    daemon.settingsStore.updateSettings({ uiLocale: "en-US" });
    const { master, group, ctx, task } = seedGroup();
    const send = bind("feishu", master.id, group.id);
    const secret = "sk-" + "v".repeat(32);
    mockRuntime(async function* () {
      throw new Error(`Worker unavailable: ${secret}`);
    });
    await daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][1]).toContain("Task failed · Reviewer · Review changes");
    expect(send.mock.calls[1][1]).toContain("Worker unavailable");
    expect(send.mock.calls[1][1]).toContain("[REDACTED_OPENAI_KEY]");

    daemon.settingsStore.updateSettings({ imGateways: { notifyOnDispatch: false } });
    vi.mocked(daemon.runtimeManager.createSession).mockResolvedValue({
      id: "reply", async *sendTurn() {
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "Ordinary reply" };
      },
      async close() {}, async cancelTurn() {}, async resolveApproval() {},
    });
    await daemon.collabEngine.sendToBot({ ...ctx, traceId: "tr_disabled" }, { ...task, waitReply: true });
    await daemon.collabEngine.runBotTurn({
      botId: master.id, channel: group, traceId: "tr_chat", hopDepth: 0, prompt: "Hello", parentMessageId: null,
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(4));
    expect(send.mock.calls.slice(2).map(([, body]) => body)).toEqual(expect.arrayContaining([
      expect.stringContaining("Task completed"), "Ordinary reply",
    ]));
  });

  it("never forwards the internal NO_REPLY sentinel and stays independent from notifyOnBotReply", async () => {
    daemon.settingsStore.updateSettings({ imGateways: { notifyOnBotReply: false } });
    const { master, group, ctx, task } = seedGroup();
    const send = bind("feishu", master.id, group.id);
    mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "NO_REPLY" };
    });
    const result = await daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true });
    expect(result.status).toBe("completed");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      "已派发给 Reviewer · Review changes",
      "任务完成 · Reviewer · Review changes",
    ]);
  });

  it("mirrors terminal errors and cancellations while dropping silent and delegated turns", async () => {
    const { master, group } = seedGroup();
    daemon.settingsStore.updateSettings({ uiLocale: "en-US", imGateways: { notifyOnBotReply: false } });
    const send = bind("telegram", master.id, group.id);
    daemon.collabEngine["eventBus"].emit(group.id, "tr_err", {
      type: "message.done", messageId: "msg_failed", status: "error", finalContent: "  partial reply\n",
    });
    daemon.collabEngine["eventBus"].emit(group.id, "tr_cancel", {
      type: "message.done", messageId: "msg_cancelled", status: "cancelled",
    });
    daemon.collabEngine["eventBus"].emit(group.id, "tr_silent", {
      type: "message.done", messageId: "msg_silent", status: "error", finalContent: "  NO_REPLY  ",
    });
    daemon.collabEngine["eventBus"].emit(group.id, "tr_worker", {
      type: "message.done", messageId: "msg_worker", status: "cancelled", dispatchId: "dsp_worker", finalContent: "worker copy",
    });
    await vi.waitFor(() => expect(send.mock.calls.map(([, body]) => body)).toEqual([
      "  partial reply\n", "The reply was cancelled.",
    ]));
  });

  it("skips an unbound origin even if another channel is bound", async () => {
    const { worker, ctx, task } = seedGroup();
    const other = daemon.collabEngine.createBotSession(worker.id, { runtimeType: "codex-app" });
    const send = bind("telegram", worker.id, other.id);
    const sendToChannel = vi.spyOn(daemon.imGatewayManager, "sendToChannel");
    await daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true });
    await flushImmediate();
    expect(send).not.toHaveBeenCalled();
    expect(sendToChannel).not.toHaveBeenCalled();
  });

  it("reports cancellations once and preserves the assignment-before-result order", async () => {
    const { master, group, ctx, task } = seedGroup();
    const send = bind("telegram", master.id, group.id);
    let releaseAssignment!: () => void;
    const assignment = new Promise<void>((resolve) => { releaseAssignment = resolve; });
    send.mockImplementationOnce(async () => {
      await assignment;
      return { messageId: "assignment" };
    });
    try {
      const { dispatch_id } = await daemon.collabEngine.sendToBot(ctx, {
        ...task, message: "[SLOW_TURN] Review a long task", title: undefined,
      });
      const id = String(dispatch_id);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(await daemon.collabEngine.cancelGroupDispatch(group.id, id)).toEqual({ cancelled: true });
      expect(await daemon.collabEngine.cancelGroupDispatch(group.id, id)).toEqual({ cancelled: false });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      releaseAssignment();
    }
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      "已派发给 Reviewer · [SLOW_TURN] Review a long task",
      "任务已取消 · Reviewer · [SLOW_TURN] Review a long task",
    ]);
  });

  it("reports a timed-out dispatch once, even if the worker later completes", async () => {
    daemon.settingsStore.updateSettings({ uiLocale: "en-US" });
    const { master, group, ctx, task } = seedGroup();
    const send = bind("telegram", master.id, group.id);
    let releaseWorker!: () => void;
    const worker = new Promise<void>((resolve) => { releaseWorker = resolve; });
    mockRuntime(async function* () {
      await worker;
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "Late result" };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const dispatch = daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true, timeoutSec: 10 });
      const timedOut = expect(dispatch).rejects.toThrow("超时");
      await vi.advanceTimersByTimeAsync(10_000);
      await timedOut;
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
      releaseWorker();
    }
    await vi.waitFor(() => expect(
      daemon.collabEngine.listMessages(group.id).some((message) => message.content === "Late result")
    ).toBe(true));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      "Assigned to Reviewer · Review changes",
      "Task timed out · Reviewer · Review changes",
    ]);
  });

  it("delivers a subsession result through its primary channel binding", async () => {
    const bot = seedBot("coordinator", "Coordinator", true);
    const primary = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    const send = bind("telegram", bot.id, primary.id);
    mockRuntime(async function* () {
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "Check passed" };
    });
    await daemon.collabEngine.dispatchSubsession(
      { botId: bot.id, channelId: primary.id, traceId: "tr_subsession", hopDepth: 0 },
      { title: "Run checks", task: "Check the project", waitResult: false, notifyOnComplete: false, timeoutSec: 30 }
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      "已派发给 Coordinator · Run checks",
      "任务完成 · Coordinator · Run checks\n\nCheck passed",
    ]);
  });

  it("uses a persisted settlement to skip old notifications on subsequent restarts", async () => {
    const { master, group, ctx, task } = seedGroup();
    const accountId = "feishu_test";
    daemon.settingsStore.updateSettings({ imGateways: { feishuApps: { upsert: [{
      id: accountId, enabled: true, appId: "cli_0123456789abcdef", appSecret: "fake-test-app-secret",
    }] } } });
    daemon.imGatewayManager.bindChannel("feishu", "feishu-chat", master.id, group.id, accountId);

    const send = vi.spyOn(FeishuGatewayAdapter.prototype, "sendMessage").mockResolvedValue({ messageId: "out" });
    vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockResolvedValue();
    await stop();
    daemon = await start();
    const { dispatch_id } = await daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await stop();

    const db = openDaemonDatabase(dbPath);
    try {
      db.prepare(`INSERT INTO bot_dispatches (id, channel_id, from_bot_id, started_at_ms, sent_json, task_title, callback_status)
        SELECT ?, channel_id, from_bot_id, started_at_ms, json_set(sent_json, '$.dispatchId', ?), ?, 'off'
        FROM bot_dispatches WHERE channel_id = ?`).run("dsp_interrupted", "dsp_interrupted", "Interrupted task", group.id);
    } finally {
      db.close();
    }

    daemon = await start();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send.mock.calls[2].slice(0, 2)).toEqual([
      "feishu-chat", "任务已取消 · Reviewer · Interrupted task\n\n服务重启时任务中断。",
    ]);
    await stop();
    daemon = await start();
    daemon.imGatewayManager.enqueueDispatchResult({
      id: String(dispatch_id), botId: "worker", channelId: group.id, title: task.title, status: "completed",
    }, "Reviewer", "zh-CN");
    await vi.waitFor(() => {
      const db = openDaemonDatabase(dbPath);
      try {
        expect(db.prepare("SELECT COUNT(*) AS count FROM im_outbox WHERE kind = 'dispatch'").get()?.count).toBe(0);
      } finally {
        db.close();
      }
    });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("replays a result settled after the gateways stop, once per binding and after adapter startup", async () => {
    const { master, group, ctx, task } = seedGroup();
    daemon.settingsStore.updateSettings({ imGateways: {
      telegram: { enabled: true, botToken: "test-token" },
      feishuApps: { upsert: [{
        id: DEFAULT_FEISHU_ACCOUNT_ID, enabled: true, appId: "cli_0123456789abcdef", appSecret: "test-app-secret",
      }] },
    } });
    let releaseWorker!: () => void;
    const workerDone = new Promise<void>((resolve) => { releaseWorker = resolve; });
    let workerStarted = false;
    mockRuntime(async function* () {
      workerStarted = true;
      await workerDone;
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "Result during shutdown" };
    });
    let waitForDispatch: Promise<unknown>;
    const telegram = bind("telegram", master.id, group.id, async () => {
      expect(daemon.imGatewayManager.listAdapters()).toHaveLength(0);
      releaseWorker();
      await waitForDispatch;
    });
    const feishu = bind("feishu", master.id, group.id);
    const dispatch = daemon.collabEngine.sendToBot(ctx, { ...task, waitReply: true });
    waitForDispatch = dispatch;
    try {
      await vi.waitFor(() => expect(workerStarted).toBe(true));
      await vi.waitFor(() => expect(feishu).toHaveBeenCalledTimes(1));
    } finally {
      await stop();
    }
    const { dispatch_id } = await dispatch;
    expect(telegram).toHaveBeenCalledTimes(1);
    expect(feishu).toHaveBeenCalledTimes(1);
    const db = openDaemonDatabase(dbPath);
    try {
      const rows = db.prepare("SELECT json_extract(payload_json, '$.text') AS body, attempts FROM im_outbox WHERE ref_id = ?").all(`dispatch:${dispatch_id}:result`);
      expect(rows).toHaveLength(2);
      expect(rows.every(({ body, attempts }) => String(body).includes("Result during shutdown") && attempts === 0)).toBe(true);
      expect(db.prepare("SELECT terminal_json FROM bot_dispatches WHERE id = ?").get(String(dispatch_id))?.terminal_json)
        .toContain('"status":"completed"');
    } finally {
      db.close();
    }

    let releaseGateway!: () => void;
    const gatewayReady = new Promise<void>((resolve) => { releaseGateway = resolve; });
    const startTelegram = vi.spyOn(TelegramGatewayAdapter.prototype, "start").mockResolvedValue();
    const startFeishu = vi.spyOn(FeishuGatewayAdapter.prototype, "start").mockReturnValue(gatewayReady);
    const sendTelegram = vi.spyOn(TelegramGatewayAdapter.prototype, "sendMessage").mockResolvedValue({ messageId: "tg-out" });
    const sendFeishu = vi.spyOn(FeishuGatewayAdapter.prototype, "sendMessage").mockResolvedValue({ messageId: "fs-out" });
    daemon = await start();
    try {
      await vi.waitFor(() => expect(startFeishu).toHaveBeenCalledTimes(1));
      expect(startTelegram).toHaveBeenCalledTimes(1);
      expect(sendTelegram).not.toHaveBeenCalled();
      expect(sendFeishu).not.toHaveBeenCalled();
    } finally {
      releaseGateway();
    }
    await vi.waitFor(() => {
      expect(sendTelegram).toHaveBeenCalledTimes(1);
      expect(sendFeishu).toHaveBeenCalledTimes(1);
    });
    const expectedText = "任务完成 · Reviewer · Review changes\n\nResult during shutdown";
    expect(sendTelegram.mock.calls[0].slice(0, 2)).toEqual(["telegram-chat", expectedText]);
    expect(sendFeishu).toHaveBeenCalledWith("feishu-chat", expectedText, expect.objectContaining({ idempotencyKey: expect.any(String) }));
    await stop();
    daemon = await start();
    await vi.waitFor(() => expect(startFeishu).toHaveBeenCalledTimes(2));
    await flushImmediate();
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    expect(sendFeishu).toHaveBeenCalledTimes(1);
  });
});
