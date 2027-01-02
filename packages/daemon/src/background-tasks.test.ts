import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("CollabEngine background task observability & stall exemption (Batch 2)", () => {
  let tmpDir: string;
  let daemon: DaemonInstance | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("consumes task_update, preserves parentCallId, and exempts background_wait from 90s stall escalation", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-bg-tasks-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const bot = daemon.botRegistry.createBot({
      id: "bgbot",
      name: "bgbot",
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const engine = daemon.collabEngine;
    const channel = engine.createChannel({ type: "dm", name: "bg-wait", memberBotIds: [bot.id] });
    const noticeSnapshots: Array<{ notice?: string; kind?: string; count?: number }> = [];

    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-bg-wait",
      async *sendTurn() {
        yield {
          type: "tool_call",
          toolCall: {
            callId: "tu_agent",
            toolName: "Agent",
            args: { description: "Explore codebase", run_in_background: true },
            status: "running",
          },
        };
        yield {
          type: "task_update",
          activeCount: 1,
          task: {
            taskId: "bg_1",
            toolUseId: "tu_agent",
            state: "started",
            description: "Explore codebase",
            subagentType: "Explore",
          },
        };
        yield {
          type: "runtime_activity",
          phase: "background_wait",
          message: "正在等待 1 个后台子代理完成",
        };
        const m1 = engine.listMessages(channel.id)[0];
        noticeSnapshots.push({
          notice: m1?.runtimeNotice,
          kind: m1?.runtimeNoticeMeta?.kind,
          count: m1?.runtimeNoticeMeta?.backgroundTaskCount,
        });

        // Nested subagent tool call arrives during background_wait without clearing background_wait notice
        yield {
          type: "tool_call",
          toolCall: {
            callId: "tu_child_read",
            toolName: "Read",
            args: { file_path: "README.md" },
            status: "running",
            parentCallId: "tu_agent",
          },
        };
        yield {
          type: "tool_call",
          toolCall: {
            callId: "tu_child_read",
            toolName: "Read",
            args: { file_path: "README.md" },
            status: "completed",
            parentCallId: "tu_agent",
          },
        };

        // Advance well past the 90s stall watchdog threshold: must NOT overwrite background_wait with stall_model/stall_tool
        await vi.advanceTimersByTimeAsync(120_000);
        const m2 = engine.listMessages(channel.id)[0];
        noticeSnapshots.push({
          notice: m2?.runtimeNotice,
          kind: m2?.runtimeNoticeMeta?.kind,
          count: m2?.runtimeNoticeMeta?.backgroundTaskCount,
        });

        yield {
          type: "task_update",
          activeCount: 0,
          task: {
            taskId: "bg_1",
            toolUseId: "tu_agent",
            state: "completed",
            description: "Explore codebase",
            summary: "All findings ready",
            usage: { totalTokens: 880, toolUses: 3, durationMs: 2500 },
          },
        };
        yield { type: "text_delta", text: "后台调研已完成。" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "后台调研已完成。" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await engine.runBotTurn({
      botId: bot.id,
      channel,
      prompt: "run bg research",
      traceId: "bg_wait_test",
      parentMessageId: null,
      hopDepth: 0,
    });

    expect(noticeSnapshots[0]).toEqual({
      notice: "正在等待 1 个后台子代理完成",
      kind: "background_wait",
      count: 1,
    });
    // Still background_wait after 120s (exempt from 90s stall watchdog)
    expect(noticeSnapshots[1]).toEqual({
      notice: "正在等待 1 个后台子代理完成",
      kind: "background_wait",
      count: 1,
    });

    const finalMsg = engine.listMessages(channel.id)[0];
    expect(finalMsg).toMatchObject({ status: "done", content: "后台调研已完成。" });
    const agentCall = finalMsg?.toolCalls.find((tc) => tc.callId === "tu_agent");
    const childCall = finalMsg?.toolCalls.find((tc) => tc.callId === "tu_child_read");
    expect(agentCall).toMatchObject({
      status: "completed",
      backgroundTaskId: "bg_1",
      backgroundState: "completed",
      backgroundSummary: "All findings ready",
      backgroundUsage: { totalTokens: 880, toolUses: 3, durationMs: 2500 },
    });
    expect(childCall).toMatchObject({
      status: "completed",
      parentCallId: "tu_agent",
    });
  });

  it("persists structured CLAUDE_BG_TASK_INTERRUPTED error when background tasks terminate unexpectedly", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-bg-err-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const bot = daemon.botRegistry.createBot({
      id: "bgerr",
      name: "bgerr",
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const engine = daemon.collabEngine;
    const channel = engine.createChannel({ type: "dm", name: "bg-err", memberBotIds: [bot.id] });

    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-bg-err",
      async *sendTurn() {
        yield {
          type: "error",
          code: "CLAUDE_BG_TASK_INTERRUPTED",
          message: "有 2 个后台子代理尚未完成，Claude Code 进程已提前退出",
          params: { count: 2 },
        };
        yield { type: "turn_complete", stopReason: "error", finalText: "" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    await engine.runBotTurn({
      botId: bot.id,
      channel,
      prompt: "run bg",
      traceId: "bg_err_test",
      parentMessageId: null,
      hopDepth: 0,
    });

    const finalMsg = engine.listMessages(channel.id)[0];
    expect(finalMsg?.status).toBe("error");
    expect(finalMsg?.error).toMatchObject({
      code: "CLAUDE_BG_TASK_INTERRUPTED",
      params: { count: 2 },
    });
  });

  it("Batch 3: persists disableClaudeBackgroundTasks setting and injects env + prompt constraint for claude-sdk sessions", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-bg-setting-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    expect(daemon.settingsStore.getSettings().disableClaudeBackgroundTasks).toBe(false);

    // Toggle via HTTP API and verify persistence
    const patchRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ disableClaudeBackgroundTasks: true }),
    });
    expect(patchRes.status).toBe(200);
    expect(daemon.settingsStore.getSettings().disableClaudeBackgroundTasks).toBe(true);

    const bot = daemon.botRegistry.createBot({
      id: "claudebg",
      name: "claudebg",
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "claude-sdk",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const engine = daemon.collabEngine;
    const channel = engine.createChannel({ type: "dm", name: "claude-bg-off", memberBotIds: [bot.id] });

    const createSpy = vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-claude-bg-off",
      async *sendTurn() {
        yield { type: "text_delta", text: "foreground ok" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "foreground ok" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    await engine.runBotTurn({
      botId: bot.id,
      channel,
      prompt: "inspect",
      traceId: "bg_setting_test",
      parentMessageId: null,
      hopDepth: 0,
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    const [, startOpts] = createSpy.mock.calls[0];
    expect(startOpts.runtimeConfig.disableBackgroundTasks).toBe(true);
    expect(startOpts.runtimeConfig.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect(startOpts.systemPrompt).toContain("run_in_background");

    // Flipping the toggle back off must NOT inject the env flag or foreground constraint
    const patchOffRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ disableClaudeBackgroundTasks: false }),
    });
    expect(patchOffRes.status).toBe(200);
    await engine.runBotTurn({
      botId: bot.id,
      channel,
      prompt: "inspect again",
      traceId: "bg_setting_off_test",
      parentMessageId: null,
      hopDepth: 0,
    });
    const [, startOptsOff] = createSpy.mock.calls[1];
    expect(startOptsOff.runtimeConfig.disableBackgroundTasks).toBeUndefined();
    expect(startOptsOff.runtimeConfig.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBeUndefined();
    expect(startOptsOff.systemPrompt).not.toContain("run_in_background");
  });

  it("does not exempt a stranded background_wait notice from stall watchdog when 0 background tasks are active", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-bg-strand-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const bot = daemon.botRegistry.createBot({
      id: "bgstrand",
      name: "bgstrand",
      avatar: "",
      role: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      extraMcpServers: [],
      isMaster: false,
      approvalPolicy: "ask-all",
    });
    const engine = daemon.collabEngine;
    const channel = engine.createChannel({ type: "dm", name: "bg-strand", memberBotIds: [bot.id] });
    let kindAfterStall: string | undefined;

    vi.spyOn(daemon.runtimeManager, "createSession").mockResolvedValue({
      id: "test-bg-strand",
      async *sendTurn() {
        // Emit background_wait WITHOUT any active task_update(started)
        yield {
          type: "runtime_activity",
          phase: "background_wait",
          message: "等待后台子代理完成",
        };
        await vi.advanceTimersByTimeAsync(120_000);
        kindAfterStall = engine.listMessages(channel.id)[0]?.runtimeNoticeMeta?.kind;
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
      },
      async close() {},
      async cancelTurn() {},
      async resolveApproval() {},
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await engine.runBotTurn({
      botId: bot.id,
      channel,
      prompt: "stranded",
      traceId: "bg_strand_test",
      parentMessageId: null,
      hopDepth: 0,
    });

    expect(kindAfterStall).toBe("stall_model");
  });
});
