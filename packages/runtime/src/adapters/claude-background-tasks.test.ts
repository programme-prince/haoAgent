import { describe, expect, it, vi } from "vitest";
import { query, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { RuntimeEvent } from "@haoagent/shared";
import {
  ClaudeSdkAdapter,
  probeClaudeBackgroundTaskSupport,
  supportsClaudeBackgroundTaskProtocol,
} from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

interface FakeStreamOptions {
  messages?: unknown[];
  generator?: (controls: {
    inputMessages: SDKUserMessage[];
    stopTaskSpy: ReturnType<typeof vi.fn>;
    closeSpy: ReturnType<typeof vi.fn>;
  }) => AsyncGenerator<unknown>;
  runtimeConfig?: {
    backgroundTaskMaxWaitMs?: number;
    backgroundTaskIdleTimeoutMs?: number;
  };
  resumeExternalSessionId?: string;
}

async function createFakeSession(opts: FakeStreamOptions) {
  const stopTaskSpy = vi.fn(async () => {});
  const closeSpy = vi.fn();
  const inputMessages: SDKUserMessage[] = [];

  vi.mocked(query).mockImplementation(({ prompt }) => {
    if (prompt && typeof prompt !== "string" && Symbol.asyncIterator in prompt) {
      void (async () => {
        for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
          inputMessages.push(msg);
        }
      })();
    }
    const gen = opts.generator
      ? opts.generator({ inputMessages, stopTaskSpy, closeSpy })
      : (async function* () {
          for (const msg of opts.messages ?? []) yield msg;
        })();
    return {
      [Symbol.asyncIterator]: () => gen,
      stopTask: stopTaskSpy,
      close: closeSpy,
    } as unknown as Query;
  });

  const session = await new ClaudeSdkAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "",
    mcpServers: [],
    runtimeConfig: {
      binary: process.execPath,
      ...opts.runtimeConfig,
    },
    approvalPolicy: "ask-all",
    resumeExternalSessionId: opts.resumeExternalSessionId,
  });

  return { session, stopTaskSpy, closeSpy, inputMessages };
}

describe("ClaudeSdkAdapter background task lifecycle (Batch 1)", () => {
  it("scenario 1 & 9: keeps query alive after main result until background task_notification + follow-up result, linking tool_use_id", async () => {
    const { session, closeSpy } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            id: "msg_main_1",
            model: "claude-sonnet-4-5",
            stop_reason: "tool_use",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [
              {
                type: "tool_use",
                id: "tu_agent_1",
                name: "Agent",
                input: { description: "Research architecture", prompt: "Inspect codebase", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "bg_1",
          tool_use_id: "tu_agent_1",
          description: "Research architecture",
          subagent_type: "Explore",
          is_backgrounded: true,
        },
        {
          type: "user",
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_agent_1",
                content: "Async agent launched successfully.",
              },
            ],
          },
        },
        {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "已启动后台调研。" } },
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 2,
          result: "已启动后台调研。",
          stop_reason: "end_turn",
          modelUsage: { "claude-sonnet-4-5": { inputTokens: 100, outputTokens: 20, costUSD: 0.01 } },
        },
        {
          type: "system",
          subtype: "task_progress",
          task_id: "bg_1",
          tool_use_id: "tu_agent_1",
          description: "Research architecture",
          usage: { total_tokens: 500, tool_uses: 3, duration_ms: 1200 },
          last_tool_name: "Read",
          summary: "Reading adapter code",
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "bg_1",
          tool_use_id: "tu_agent_1",
          status: "completed",
          output_file: "/tmp/bg_1.out",
          summary: "Found root cause in claude-sdk.ts",
          usage: { total_tokens: 1500, tool_uses: 6, duration_ms: 4200 },
        },
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
        },
        {
          type: "stream_event",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "调研结论：根因在适配器。" } },
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          num_turns: 1,
          queued_turn_count: 0,
          result: "调研结论：根因在适配器。",
          stop_reason: "end_turn",
          modelUsage: { "claude-sonnet-4-5": { inputTokens: 400, outputTokens: 80, costUSD: 0.04 } },
        },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("调查一下")) events.push(ev);

    // Exactly one turn_complete, after the notification turn finishes
    const completions = events.filter((e) => e.type === "turn_complete");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      stopReason: "end_turn",
      nativeTurns: 3,
      finalText: "已启动后台调研。\n\n调研结论：根因在适配器。",
    });
    expect(events.some((e) => e.type === "error")).toBe(false);

    // Final usage emitted once using the cumulative modelUsage from the final result
    const finalUsages = events.filter((e) => e.type === "usage" && !e.live);
    expect(finalUsages).toHaveLength(1);
    expect(finalUsages[0]).toMatchObject({ usage: { input: 400, output: 80, costUsd: 0.04 } });

    // Tool call linked via tool_use_id stayed running after launch tool_result and became completed on task_notification
    const agentUpdates = events
      .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
      .map((e) => e.toolCall)
      .filter((tc) => tc.callId === "tu_agent_1");
    expect(agentUpdates.some((tc) => tc.backgroundTaskId === "bg_1" && tc.status === "running")).toBe(true);
    // Launch tool_result must not prematurely mark background tool call completed
    const afterLaunchResult = agentUpdates.find((tc) => tc.resultPreview?.includes("Async agent launched"));
    expect(afterLaunchResult?.status).toBe("running");
    expect(afterLaunchResult?.backgroundState).toBe("running");
    expect(agentUpdates.at(-1)).toMatchObject({
      callId: "tu_agent_1",
      status: "completed",
      backgroundTaskId: "bg_1",
      backgroundState: "completed",
      resultPreview: "Found root cause in claude-sdk.ts",
      durationMs: 4200,
    });

    // background_wait activity emitted while waiting
    expect(events).toContainEqual(
      expect.objectContaining({ type: "runtime_activity", phase: "background_wait" })
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("scenario 2: tracks two concurrent background tasks finishing out of order", async () => {
    const { session } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_a", name: "Agent", input: { description: "Task A", run_in_background: true } },
              { type: "tool_use", id: "tu_b", name: "Agent", input: { description: "Task B", run_in_background: true } },
            ],
          },
        },
        { type: "system", subtype: "task_started", task_id: "t_a", tool_use_id: "tu_a", description: "Task A", is_backgrounded: true },
        { type: "system", subtype: "task_started", task_id: "t_b", tool_use_id: "tu_b", description: "Task B", is_backgrounded: true },
        {
          type: "user",
          message: {
            content: [
              { type: "tool_result", tool_use_id: "tu_a", content: "launched A" },
              { type: "tool_result", tool_use_id: "tu_b", content: "launched B" },
            ],
          },
        },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched A and B", stop_reason: "end_turn" },
        // Task B finishes first, triggering an intermediate notification turn while A is still pending
        { type: "system", subtype: "task_notification", task_id: "t_b", tool_use_id: "tu_b", status: "completed", output_file: "/tmp/b", summary: "B done" },
        { type: "assistant", message: { content: [{ type: "text", text: "B 完成，继续等 A。" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "B 完成，继续等 A。", stop_reason: "end_turn" },
        // Task A finishes second
        { type: "system", subtype: "task_notification", task_id: "t_a", tool_use_id: "tu_a", status: "completed", output_file: "/tmp/a", summary: "A done" },
        { type: "assistant", message: { content: [{ type: "text", text: "A 也完成了，汇总如下。" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "A 也完成了，汇总如下。", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("并行调研")) events.push(ev);

    const completions = events.filter((e) => e.type === "turn_complete");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      stopReason: "end_turn",
      finalText: "Launched A and B\n\nB 完成，继续等 A。\n\nA 也完成了，汇总如下。",
    });

    const taskUpdates = events.filter((e): e is Extract<RuntimeEvent, { type: "task_update" }> => e.type === "task_update");
    expect(taskUpdates.map((e) => [e.task.taskId, e.task.state, e.activeCount])).toEqual([
      ["t_a", "started", 1],
      ["t_b", "started", 2],
      ["t_b", "completed", 1],
      ["t_a", "completed", 0],
    ]);

    const finalTools = new Map(
      events
        .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
        .map((e) => [e.toolCall.callId, e.toolCall])
    );
    expect(finalTools.get("tu_a")).toMatchObject({ status: "completed", backgroundState: "completed", resultPreview: "A done" });
    expect(finalTools.get("tu_b")).toMatchObject({ status: "completed", backgroundState: "completed", resultPreview: "B done" });
  });

  it("scenario 3 (User Decision #4): failed background subagent marks tool row error with reason but keeps turn_complete end_turn", async () => {
    const { session } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_fail", name: "Agent", input: { description: "Run check", run_in_background: true } },
            ],
          },
        },
        { type: "system", subtype: "task_started", task_id: "t_fail", tool_use_id: "tu_fail", description: "Run check", is_backgrounded: true },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_fail", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched check", stop_reason: "end_turn" },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t_fail",
          tool_use_id: "tu_fail",
          status: "failed",
          output_file: "/tmp/fail",
          summary: "Permission denied while reading config",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "子任务失败：权限不足。" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "子任务失败：权限不足。", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("检查")) events.push(ev);

    // Per user decision #4: single failed background subagent does NOT pollute overall turn stopReason
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Launched check\n\n子任务失败：权限不足。",
    });
    const lastTool = events
      .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
      .map((e) => e.toolCall)
      .filter((tc) => tc.callId === "tu_fail")
      .at(-1);
    expect(lastTool).toMatchObject({
      status: "error",
      backgroundState: "failed",
      backgroundError: "Permission denied while reading config",
      resultPreview: "Permission denied while reading config",
    });
  });

  it("scenario 4 (regression/rollback test): stream ending after result with pending background task emits explicit error instead of silent end_turn", async () => {
    const { session } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_orphan", name: "Agent", input: { description: "Explore repo", run_in_background: true } },
            ],
          },
        },
        { type: "system", subtype: "task_started", task_id: "t_orphan", tool_use_id: "tu_orphan", description: "Explore repo", is_backgrounded: true },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_orphan", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "两个子代理已在后台启动", stop_reason: "end_turn" },
        // Stream ends abruptly here (simulating CLI exit / crash before task_notification arrives)
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("调研")) events.push(ev);

    const errEvents = events.filter((e): e is Extract<RuntimeEvent, { type: "error" }> => e.type === "error");
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0]).toMatchObject({
      code: "CLAUDE_BG_TASK_INTERRUPTED",
      params: { count: 1 },
    });
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "error",
    });

    // The orphaned Agent tool call must also be marked error/stopped
    const lastTool = events
      .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
      .map((e) => e.toolCall)
      .filter((tc) => tc.callId === "tu_orphan")
      .at(-1);
    expect(lastTool).toMatchObject({
      status: "error",
      backgroundState: "stopped",
    });
  });

  it("scenario 5a (idle timeout): stops pending task via stopTask and emits explicit timeout error when no heartbeat arrives", async () => {
    let resolveStop!: () => void;
    const stopCalled = new Promise<void>((r) => { resolveStop = r; });

    const { session, stopTaskSpy } = await createFakeSession({
      runtimeConfig: {
        backgroundTaskIdleTimeoutMs: 60,
        backgroundTaskMaxWaitMs: 5_000,
      },
      generator: async function* ({ stopTaskSpy: spy }) {
        spy.mockImplementation(async () => {
          resolveStop();
        });
        yield {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_hang", name: "Agent", input: { description: "Hung agent", run_in_background: true } },
            ],
          },
        };
        yield { type: "system", subtype: "task_started", task_id: "t_hang", tool_use_id: "tu_hang", description: "Hung agent", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_hang", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
        // Hang until stopTask is called, then emit task_notification(stopped)
        await stopCalled;
        yield {
          type: "system",
          subtype: "task_notification",
          task_id: "t_hang",
          tool_use_id: "tu_hang",
          status: "stopped",
          output_file: "/tmp/hang",
          summary: "Stopped by host",
        };
      },
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("run")) events.push(ev);

    expect(stopTaskSpy).toHaveBeenCalledWith("t_hang");
    expect(events.some((e) => e.type === "runtime_notice")).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: "CLAUDE_BG_TASK_TIMEOUT",
        params: expect.objectContaining({ reason: "idle" }),
      })
    );
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "error" });
  });

  it("scenario 5b (max wait timeout): enforces single-task max wait even when task_progress heartbeats keep arriving", async () => {
    const { session, stopTaskSpy } = await createFakeSession({
      runtimeConfig: {
        backgroundTaskIdleTimeoutMs: 5_000,
        backgroundTaskMaxWaitMs: 80,
      },
      generator: async function* () {
        yield {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_long", name: "Agent", input: { description: "Endless agent", run_in_background: true } },
            ],
          },
        };
        yield { type: "system", subtype: "task_started", task_id: "t_long", tool_use_id: "tu_long", description: "Endless agent", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_long", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
        // Keep emitting progress heartbeats every 25ms past the 80ms maxWaitMs cap
        for (let i = 1; i <= 10; i++) {
          await new Promise((r) => setTimeout(r, 25));
          yield {
            type: "system",
            subtype: "task_progress",
            task_id: "t_long",
            tool_use_id: "tu_long",
            description: "Endless agent",
            usage: { total_tokens: i * 100, tool_uses: i, duration_ms: i * 25 },
            last_tool_name: "Grep",
          };
        }
      },
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("run long")) events.push(ev);

    expect(stopTaskSpy).toHaveBeenCalledWith("t_long");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: "CLAUDE_BG_TASK_TIMEOUT",
        params: expect.objectContaining({ reason: "max_wait" }),
      })
    );
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "error" });
  });

  it("scenario 6: handles noop result coexisting with pending background task without premature exit", async () => {
    const { session } = await createFakeSession({
      messages: [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Agent", input: { description: "Bg", run_in_background: true } }] } },
        { type: "system", subtype: "task_started", task_id: "t_1", tool_use_id: "tu_1", description: "Bg", is_backgrounded: true },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Started", stop_reason: "end_turn" },
        // Intermediate noop result while task is still running
        { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", stop_reason: "stop_sequence" },
        { type: "system", subtype: "task_notification", task_id: "t_1", tool_use_id: "tu_1", status: "completed", output_file: "/tmp/1", summary: "Done" },
        { type: "assistant", message: { content: [{ type: "text", text: "Completed!" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Completed!", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("go")) events.push(ev);

    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Started\n\nCompleted!",
    });
  });

  it("scenario 7: legacy stream without task_* messages behaves identically to before", async () => {
    const { session } = await createFakeSession({
      messages: [
        { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello legacy" } } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Hello legacy", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("hi")) events.push(ev);

    expect(events.some((e) => e.type === "task_update")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Hello legacy",
      nativeTurns: 1,
    });
  });

  it("scenario 8: allows steerTurn while awaiting background tasks", async () => {
    let releaseAfterSteer!: () => void;
    const waitSteer = new Promise<void>((r) => { releaseAfterSteer = r; });

    const { session, inputMessages } = await createFakeSession({
      generator: async function* () {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_s", name: "Agent", input: { description: "Bg", run_in_background: true } }] } };
        yield { type: "system", subtype: "task_started", task_id: "t_s", tool_use_id: "tu_s", description: "Bg", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_s", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
        await waitSteer;
        yield { type: "system", subtype: "task_notification", task_id: "t_s", tool_use_id: "tu_s", status: "completed", output_file: "/tmp/s", summary: "ok" };
        yield { type: "assistant", message: { content: [{ type: "text", text: "收到插话并完成。" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "收到插话并完成。", stop_reason: "end_turn" };
      },
    });

    const events: RuntimeEvent[] = [];
    let steered = false;
    for await (const ev of session.sendTurn("start")) {
      events.push(ev);
      if (ev.type === "runtime_activity" && ev.phase === "background_wait" && !steered) {
        steered = true;
        await expect(session.steerTurn?.("补充重点看性能")).resolves.toBeUndefined();
        releaseAfterSteer();
      }
    }

    expect(steered).toBe(true);
    expect(inputMessages.some((m) => JSON.stringify(m.message).includes("补充重点看性能"))).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Launched\n\n收到插话并完成。",
    });
  });

  it("ignores ambient/skip_transcript tasks and honors queued_turn_count > 0", async () => {
    const { session } = await createFakeSession({
      messages: [
        { type: "system", subtype: "task_started", task_id: "t_ambient", description: "Watcher", is_backgrounded: true, ambient: true },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, queued_turn_count: 1, result: "First", stop_reason: "end_turn" },
        { type: "assistant", message: { content: [{ type: "text", text: "Second" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, queued_turn_count: 0, result: "Second", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("go")) events.push(ev);

    expect(events.some((e) => e.type === "task_update")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "First\n\nSecond",
    });
  });

  it("keeps cancelTurn killing the query and reporting cancelled (User Decision #2)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });

    const { session, closeSpy } = await createFakeSession({
      generator: async function* () {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_c", name: "Agent", input: { description: "Bg", run_in_background: true } }] } };
        yield { type: "system", subtype: "task_started", task_id: "t_c", tool_use_id: "tu_c", description: "Bg", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_c", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
        await gate;
      },
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("start")) {
      events.push(ev);
      if (ev.type === "runtime_activity" && ev.phase === "background_wait") {
        await session.cancelTurn();
        release();
      }
    }

    expect(closeSpy).toHaveBeenCalled();
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "cancelled" });
  });

  it("scenario 10 (Batch 2): sets forwardSubagentText, attaches parentCallId to nested subagent tools, and throttles subagent text into parent summary without leaking to main reply", async () => {
    const { session } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu_parent",
                name: "Agent",
                input: { description: "Inspect runtime", subagent_type: "Explore", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "t_nested",
          tool_use_id: "tu_parent",
          description: "Inspect runtime",
          subagent_type: "Explore",
          is_backgrounded: true,
        },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_parent", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Main turn done.", stop_reason: "end_turn" },
        // Subagent streams text (must NOT become main text_delta or finalText)
        {
          type: "stream_event",
          parent_tool_use_id: "tu_parent",
          event: { type: "content_block_delta", delta: { type: "text_delta", text: "Scanning claude-sdk.ts..." } },
        },
        // Subagent calls Read tool internally
        {
          type: "assistant",
          parent_tool_use_id: "tu_parent",
          message: {
            content: [
              { type: "tool_use", id: "tu_child_read", name: "Read", input: { file_path: "packages/runtime/src/adapters/claude-sdk.ts" } },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "tu_parent",
          message: {
            content: [{ type: "tool_result", tool_use_id: "tu_child_read", content: "file content" }],
          },
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t_nested",
          tool_use_id: "tu_parent",
          status: "completed",
          output_file: "/tmp/nested",
          summary: "Inspected claude-sdk.ts",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "Final summary ready." }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Final summary ready.", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("check")) events.push(ev);

    // forwardSubagentText must be enabled for interactive sessions
    const callArgs = vi.mocked(query).mock.calls.at(-1)?.[0];
    expect(callArgs?.options).toMatchObject({ forwardSubagentText: true });

    // Subagent streamed text must NOT leak into main text_delta or finalText
    const mainDeltas = events
      .filter((e): e is Extract<RuntimeEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    expect(mainDeltas).not.toContain("Scanning claude-sdk.ts");
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Main turn done.\n\nFinal summary ready.",
    });

    // Parent tool received the throttled subagent text preview while running
    const parentUpdates = events
      .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
      .map((e) => e.toolCall)
      .filter((tc) => tc.callId === "tu_parent");
    expect(parentUpdates.some((tc) => tc.backgroundSummary?.includes("Scanning claude-sdk.ts"))).toBe(true);

    // Nested child tool carries parentCallId across both start and completion
    const childUpdates = events
      .filter((e): e is Extract<RuntimeEvent, { type: "tool_call" }> => e.type === "tool_call")
      .map((e) => e.toolCall)
      .filter((tc) => tc.callId === "tu_child_read");
    expect(childUpdates).toHaveLength(2);
    expect(childUpdates[0]).toMatchObject({ callId: "tu_child_read", parentCallId: "tu_parent", status: "running" });
    expect(childUpdates[1]).toMatchObject({ callId: "tu_child_read", parentCallId: "tu_parent", status: "completed" });
  });

  it("Batch 3: injects CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 and foreground constraint when disableBackgroundTasks is enabled", async () => {
    const adapter = new ClaudeSdkAdapter();
    vi.mocked(query).mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", stop_reason: "end_turn" };
      },
      close() {},
    } as unknown as Query);

    const session = await adapter.createSession({
      botId: "bot",
      botName: "bot",
      channelId: "ch",
      cwd: process.cwd(),
      systemPrompt: "Base prompt",
      mcpServers: [],
      runtimeConfig: { binary: process.execPath, disableBackgroundTasks: true },
      approvalPolicy: "ask-all",
    });
    for await (const _ev of session.sendTurn("hello")) {
      // drain
    }
    const callArgs = vi.mocked(query).mock.calls.at(-1)?.[0];
    expect(callArgs?.options?.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect((callArgs?.options?.systemPrompt as { append?: string })?.append).toContain("run_in_background");
  });

  it("Batch 3: detects legacy CLI versions (< 2.0) and auto-degrades session options", async () => {
    expect(supportsClaudeBackgroundTaskProtocol("2.1.358 (Claude Code)")).toBe(true);
    expect(supportsClaudeBackgroundTaskProtocol("2.0.0")).toBe(true);
    expect(supportsClaudeBackgroundTaskProtocol("v2.1.0")).toBe(true);
    expect(supportsClaudeBackgroundTaskProtocol("1.0.88 (Claude Code)")).toBe(false);
    expect(supportsClaudeBackgroundTaskProtocol("v1.0.88")).toBe(false);
    expect(supportsClaudeBackgroundTaskProtocol("0.9.5")).toBe(false);
    expect(supportsClaudeBackgroundTaskProtocol(undefined)).toBe(true);
    expect(probeClaudeBackgroundTaskSupport("1.0.88")).toMatchObject({ available: false, version: "1.0.88" });
    expect(probeClaudeBackgroundTaskSupport("2.1.358")).toMatchObject({ available: true, version: "2.1.358" });

    // Simulate a probed legacy CLI cached on the adapter instance
    const adapter = new ClaudeSdkAdapter();
    (adapter as unknown as { rememberProbedVersion: (bin: string, ver: string) => void }).rememberProbedVersion(
      process.execPath,
      "1.0.88"
    );
    vi.mocked(query).mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "legacy ok", stop_reason: "end_turn" };
      },
      close() {},
    } as unknown as Query);

    const session = await adapter.createSession({
      botId: "bot",
      botName: "bot",
      channelId: "ch",
      cwd: process.cwd(),
      systemPrompt: "Base prompt",
      mcpServers: [],
      runtimeConfig: { binary: process.execPath },
      approvalPolicy: "ask-all",
    });
    for await (const _ev of session.sendTurn("legacy")) {
      // drain
    }
    const callArgs = vi.mocked(query).mock.calls.at(-1)?.[0];
    expect(callArgs?.options?.env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
    expect((callArgs?.options?.systemPrompt as { append?: string })?.append).toContain("run_in_background");
  });

  it("Batch 3: session close() gracefully calls stopTask() for pending background tasks before closing query", async () => {
    let releaseStopped!: () => void;
    const waitStopped = new Promise<void>((r) => { releaseStopped = r; });

    const { session, stopTaskSpy, closeSpy } = await createFakeSession({
      generator: async function* ({ stopTaskSpy: spy }) {
        spy.mockImplementation(async () => {
          releaseStopped();
        });
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_cl", name: "Agent", input: { description: "Bg", run_in_background: true } }] } };
        yield { type: "system", subtype: "task_started", task_id: "t_cl", tool_use_id: "tu_cl", description: "Bg", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_cl", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
        await waitStopped;
        yield {
          type: "system",
          subtype: "task_notification",
          task_id: "t_cl",
          tool_use_id: "tu_cl",
          status: "stopped",
          output_file: "/tmp/cl",
          summary: "Stopped on session close",
        };
      },
    });

    const events: RuntimeEvent[] = [];
    let closed = false;
    for await (const ev of session.sendTurn("start")) {
      events.push(ev);
      if (ev.type === "runtime_activity" && ev.phase === "background_wait" && !closed) {
        closed = true;
        void session.close();
      }
    }

    expect(stopTaskSpy).toHaveBeenCalledWith("t_cl");
    expect(closeSpy).toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "task_update",
        task: expect.objectContaining({ taskId: "t_cl", state: "stopped" }),
      })
    );
  });

  it("tracks multi-level nested background tasks (parent_task_id / spawn_depth) until all settle", async () => {
    const { session } = await createFakeSession({
      messages: [
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "tu_outer", name: "Agent", input: { description: "Outer", run_in_background: true } },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "t_outer",
          tool_use_id: "tu_outer",
          description: "Outer",
          spawn_depth: 1,
          is_backgrounded: true,
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "t_inner",
          tool_use_id: "tu_inner",
          parent_task_id: "t_outer",
          description: "Inner",
          spawn_depth: 2,
          is_backgrounded: true,
        },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_outer", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Started outer", stop_reason: "end_turn" },
        // Outer finishes before inner -> must keep waiting for inner!
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t_outer",
          tool_use_id: "tu_outer",
          status: "completed",
          output_file: "/tmp/outer",
          summary: "Outer done",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "Outer done, waiting inner." }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Outer done, waiting inner.", stop_reason: "end_turn" },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t_inner",
          tool_use_id: "tu_inner",
          status: "completed",
          output_file: "/tmp/inner",
          summary: "Inner done",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "All nested tasks finished." }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "All nested tasks finished.", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("nested")) events.push(ev);

    const completions = events.filter((e) => e.type === "turn_complete");
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      stopReason: "end_turn",
      finalText: "Started outer\n\nOuter done, waiting inner.\n\nAll nested tasks finished.",
    });
    expect(events.some((e) => e.type === "error")).toBe(false);
    const taskUpdates = events.filter((e): e is Extract<RuntimeEvent, { type: "task_update" }> => e.type === "task_update");
    expect(taskUpdates.find((e) => e.task.taskId === "t_inner" && e.task.state === "started")?.task).toMatchObject({
      parentTaskId: "t_outer",
      spawnDepth: 2,
    });
  });

  it("background_tasks_changed emits newly discovered tasks and preserves real task_notification failure reason over synthetic early-exit fallback", async () => {
    const { session } = await createFakeSession({
      messages: [
        { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_drop", name: "Agent", input: { description: "Drop test", run_in_background: true } }] } },
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "t_discovered", task_type: "local_agent", description: "Discovered via snapshot" }],
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "t_drop",
          tool_use_id: "tu_drop",
          description: "Drop test",
          is_backgrounded: true,
        },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_drop", content: "launched" }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" },
        // Snapshot drops t_drop BEFORE its real failed task_notification arrives
        { type: "system", subtype: "background_tasks_changed", tasks: [] },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "t_drop",
          tool_use_id: "tu_drop",
          status: "failed",
          output_file: "/tmp/drop",
          summary: "Real failure reason: EACCES",
        },
        { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } },
        { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Done.", stop_reason: "end_turn" },
      ],
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("snapshot")) events.push(ev);

    const taskUpdates = events.filter((e): e is Extract<RuntimeEvent, { type: "task_update" }> => e.type === "task_update");
    expect(taskUpdates.some((e) => e.task.taskId === "t_discovered" && e.task.state === "started")).toBe(true);
    const finalDrop = taskUpdates.filter((e) => e.task.taskId === "t_drop").at(-1)?.task;
    expect(finalDrop).toMatchObject({
      state: "failed",
      error: "Real failure reason: EACCES",
    });
  });

  it("ignores stale task_progress and duplicate terminal task_notification, and does not cut off follow-up turn on transient idle", async () => {
    const { session } = await createFakeSession({
      runtimeConfig: {
        backgroundTaskIdleTimeoutMs: 5_000,
        backgroundTaskMaxWaitMs: 10_000,
      },
      generator: async function* () {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_dup", name: "Agent", input: { description: "Dup", run_in_background: true } }] } };
        yield { type: "system", subtype: "task_started", task_id: "t_dup", run_id: "r1", tool_use_id: "tu_dup", description: "Dup", is_backgrounded: true };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_dup", content: "launched" }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Started", stop_reason: "end_turn" };
        yield { type: "system", subtype: "task_notification", task_id: "t_dup", run_id: "r1", tool_use_id: "tu_dup", status: "completed", output_file: "/tmp/dup", summary: "Final summary" };
        // Duplicate terminal notification & stale progress after completion
        yield { type: "system", subtype: "task_notification", task_id: "t_dup", run_id: "r1", tool_use_id: "tu_dup", status: "completed", output_file: "/tmp/dup", summary: "Should ignore" };
        yield { type: "system", subtype: "task_progress", task_id: "t_dup", run_id: "r1", description: "Dup", usage: { total_tokens: 999, tool_uses: 9, duration_ms: 999 }, last_tool_name: "Grep", summary: "Stale progress" };
        // Transient idle signal while awaitingNotificationTurn is true must NOT cut off follow-up reply after 1.5s
        yield { type: "system", subtype: "session_state_changed", state: "idle" };
        await new Promise((r) => setTimeout(r, 1_700));
        yield { type: "assistant", message: { content: [{ type: "text", text: "Follow-up arrived after transient idle." }] } };
        yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Follow-up arrived after transient idle.", stop_reason: "end_turn" };
      },
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("dup")) events.push(ev);

    const dupUpdates = events
      .filter((e): e is Extract<RuntimeEvent, { type: "task_update" }> => e.type === "task_update")
      .filter((e) => e.task.taskId === "t_dup");
    expect(dupUpdates.map((e) => e.task.state)).toEqual(["started", "completed"]);
    expect(dupUpdates[1].task.summary).toBe("Final summary");
    expect(events.at(-1)).toMatchObject({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "Started\n\nFollow-up arrived after transient idle.",
    });
  });

  it("close() bounds a hung stopTask() instead of deadlocking", async () => {
    vi.useFakeTimers();
    try {
      const hungStop = vi.fn(() => new Promise<void>(() => {}));
      const closeSpy = vi.fn();
      vi.mocked(query).mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_h", name: "Agent", input: { description: "Hung stop", run_in_background: true } }] } };
          yield { type: "system", subtype: "task_started", task_id: "t_h", tool_use_id: "tu_h", description: "Hung stop", is_backgrounded: true };
          yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_h", content: "launched" }] } };
          yield { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Launched", stop_reason: "end_turn" };
          await new Promise<void>(() => {});
        },
        stopTask: hungStop,
        close: closeSpy,
      }) as unknown as Query);

      const session = await new ClaudeSdkAdapter().createSession({
        botId: "bot",
        botName: "bot",
        channelId: "ch",
        cwd: process.cwd(),
        systemPrompt: "",
        mcpServers: [],
        runtimeConfig: { binary: process.execPath },
        approvalPolicy: "ask-all",
      });

      const iter = session.sendTurn("go")[Symbol.asyncIterator]();
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        if (next.value.type === "runtime_activity" && next.value.phase === "background_wait") {
          break;
        }
      }

      const closePromise = session.close();
      await vi.advanceTimersByTimeAsync(3_100);
      await expect(closePromise).resolves.toBeUndefined();
      expect(hungStop).toHaveBeenCalledWith("t_h");
      expect(closeSpy).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
