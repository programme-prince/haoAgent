import { expect, it, vi } from "vitest";
import { query, type Query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSdkAdapter } from "./claude-sdk.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

function sessionWith(messages: unknown[], resumeExternalSessionId?: string) {
  vi.mocked(query).mockReturnValue({
    async *[Symbol.asyncIterator]() { for (const message of messages) yield message; },
    close() {},
  } as unknown as Query);
  return new ClaudeSdkAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
    mcpServers: [], runtimeConfig: { binary: process.execPath }, approvalPolicy: "ask-all", resumeExternalSessionId,
  });
}

const noop = { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", stop_reason: "stop_sequence" };

it("counts only this query's API messages once on resume, including concurrent subagents", async () => {
  const modelUsage = { "claude-test": { inputTokens: 56672862, outputTokens: 1631220, costUSD: 50 },
    "old-model": { inputTokens: 842, outputTokens: 215 } };
  const assistant = (id: string, output: number, parent?: string) => ({
    type: "assistant", parent_tool_use_id: parent,
    message: { id, model: "claude-test", usage: { input_tokens: 120, output_tokens: output },
      content: [{ type: "text", text: parent ? "private child text" : "reply" }] },
  });
  const session = await sessionWith([
    { ...noop, modelUsage },
    assistant("main", 1), assistant("child", 859, "agent"), assistant("main", 3000),
    assistant("child", 859, "agent"),
    { type: "result", subtype: "success", num_turns: 2, modelUsage },
  ], "previous");
  const events = [];
  for await (const event of session.sendTurn("continue")) events.push(event);
  const final = events.filter(e => e.type === "usage").filter(e => !e.live);
  expect(final).toHaveLength(1);
  expect(final[0]).toMatchObject({ usage: { input: 240, output: 3859 }, requests: [{ id: "main" }, { id: "child" }] });
  expect(final[0].usage.costUsd).toBeUndefined();
  expect(events.at(-1)).toMatchObject({ finalText: "reply" });
});

it("skips the zero-turn result of a queued task notice and keeps the real reply", async () => {
  const session = await sessionWith([
    noop,
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "居中已修好" } } },
    { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "居中已修好", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("居中")) events.push(event);
  expect(events.filter((event) => event.type === "turn_complete")).toEqual([
    expect.objectContaining({ stopReason: "end_turn", finalText: "居中已修好", nativeTurns: 2 }),
  ]);
  expect(events.some((event) => event.type === "error")).toBe(false);
});

it("keeps completed requests but not partial blocks on a missing result", async () => {
  const session = await sessionWith([
    { type: "assistant", message: { id: "completed", model: "m", stop_reason: "tool_use",
      usage: { input_tokens: 50, output_tokens: 10 } } },
    { type: "assistant", message: { id: "pending", model: "m", stop_reason: null,
      usage: { input_tokens: 80, output_tokens: 1 } } },
  ], "resumed");
  const events = [];
  for await (const event of session.sendTurn("continue")) events.push(event);
  expect(events.filter(e => e.type === "usage")).toMatchObject([{ usage: { input: 50, output: 10 } }]);
  expect(events.at(-1)).toMatchObject({ stopReason: "error" });
});

it("reports one clean empty turn when only queued notices were answered", async () => {
  const session = await sessionWith([noop]);
  const events = [];
  for await (const event of session.sendTurn("你好")) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn", nativeTurns: 0, finalText: "" });
  expect(events.some((event) => event.type === "error")).toBe(false);
});

it("never surfaces the no-response placeholder as the turn text", async () => {
  const session = await sessionWith([
    { type: "assistant", message: { content: [{ type: "text", text: "No response requested." }] } },
    { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "No response requested.", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("你好")) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "turn_complete", finalText: "" });
});

it("emits plan_update for Claude TodoWrite and TaskCreate/TaskUpdate tool calls", async () => {
  const session = await sessionWith([
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu_todo",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Audit runtime adapters", status: "completed", activeForm: "Auditing" },
                { content: "Wire plan_update", status: "in_progress", activeForm: "Wiring" },
              ],
            },
          },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_todo", content: "ok" }] } },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu_tc",
            name: "TaskCreate",
            input: { subject: "Run verification", description: "Run full test suite" },
          },
        ],
      },
    },
    {
      type: "user",
      tool_use_result: { task: { id: "task-7" } },
      message: {
        content: [{ type: "tool_result", tool_use_id: "tu_tc", content: "Task #task-7 created" }],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tu_tu",
            name: "TaskUpdate",
            input: { taskId: "task-7", status: "completed" },
          },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_tu", content: "ok" }] } },
    { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "done", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("plan")) events.push(event);
  const plans = events.filter((e) => e.type === "plan_update");
  expect(plans).toEqual([
    {
      type: "plan_update",
      steps: [
        { title: "Audit runtime adapters", status: "completed" },
        { title: "Wire plan_update", status: "in_progress" },
      ],
    },
    {
      type: "plan_update",
      steps: [{ title: "Run verification", status: "pending" }],
    },
    {
      type: "plan_update",
      steps: [{ title: "Run verification", status: "completed" }],
    },
  ]);
});

it("emits incremental plan_update snapshots for batched TaskCreate and TaskUpdate calls", async () => {
  const session = await sessionWith([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tc_1", name: "TaskCreate", input: { subject: "Read files" } },
          { type: "tool_use", id: "tc_2", name: "TaskCreate", input: { subject: "Apply patch" } },
          { type: "tool_use", id: "tc_3", name: "TaskCreate", input: { subject: "Run tests" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tc_1", content: [{ type: "text", text: "Task #1 created successfully" }] },
          { type: "tool_result", tool_use_id: "tc_2", content: "Task #2 created successfully" },
          { type: "tool_result", tool_use_id: "tc_3", content: "Task #3 created successfully" },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tu_1", name: "TaskUpdate", input: { taskId: "1", status: "in_progress" } },
          { type: "tool_use", id: "tu_2", name: "TaskUpdate", input: { taskId: "1", status: "completed" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "Updated task #1" },
          { type: "tool_result", tool_use_id: "tu_2", content: "Updated task #1" },
        ],
      },
    },
    { type: "result", subtype: "success", is_error: false, num_turns: 2, result: "done", stop_reason: "end_turn" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("batch plan")) events.push(event);
  const plans = events.filter((e) => e.type === "plan_update").map((e) => e.steps);
  expect(plans).toEqual([
    [{ title: "Read files", status: "pending" }],
    [
      { title: "Read files", status: "pending" },
      { title: "Apply patch", status: "pending" },
    ],
    [
      { title: "Read files", status: "pending" },
      { title: "Apply patch", status: "pending" },
      { title: "Run tests", status: "pending" },
    ],
    [
      { title: "Read files", status: "in_progress" },
      { title: "Apply patch", status: "pending" },
      { title: "Run tests", status: "pending" },
    ],
    [
      { title: "Read files", status: "completed" },
      { title: "Apply patch", status: "pending" },
      { title: "Run tests", status: "pending" },
    ],
  ]);
});

it("commits only successful main-agent plans and clears them on empty TodoWrite", async () => {
  const use = (id: string, name: string, input: object, parent_tool_use_id?: string) => ({
    type: "assistant", parent_tool_use_id, message: { content: [{ type: "tool_use", id, name, input }] },
  });
  const result = (id: string, is_error = false, parent_tool_use_id?: string) => ({
    type: "user", parent_tool_use_id,
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "Task #2 created" }] },
  });
  const session = await sessionWith([
    use("main", "TaskCreate", { subject: "main task" }), result("main"),
    use("failed", "TaskCreate", { subject: "failed task" }), result("failed", true),
    use("edit", "TaskUpdate", { taskId: "2", subject: "bad title" }), result("edit", true),
    use("clear-failed", "TodoWrite", { todos: [] }), result("clear-failed", true),
    use("child", "TodoWrite", { todos: [{ content: "child task" }] }, "agent"), result("child", false, "agent"),
    use("child-use", "TodoWrite", { todos: [] }, "agent"), result("child-use"),
    use("update", "TaskUpdate", { taskId: "2", status: "completed" }),
    result("update", false, "agent"), result("update"),
    use("clear", "TodoWrite", { todos: [] }), result("clear"),
    use("late", "TaskUpdate", { taskId: "2", status: "pending" }), result("late"),
    use("unfinished", "TaskCreate", { subject: "unfinished" }),
    { type: "result", subtype: "success", num_turns: 2, result: "done" },
  ]);
  const events = [];
  for await (const event of session.sendTurn("plan")) events.push(event);
  const plans = events.filter(e => e.type === "plan_update");
  expect(plans.map(p => p.steps)).toEqual([
    [{ title: "main task", status: "pending" }],
    [{ title: "main task", status: "completed" }],
    [],
  ]);
  for (const plan of plans) {
    expect(events[events.indexOf(plan) - 1]).toMatchObject({ type: "tool_call", toolCall: { status: "completed" } });
  }
  expect(events).toContainEqual(expect.objectContaining({
    type: "tool_call", toolCall: expect.objectContaining({ callId: "child", status: "completed" }),
  }));
});

it.each([true, false])("reads the remote pre-query baseline when available=%s without charging previous turns", async available => {
  const sid = "00000000-1234-5678-90ab-000000000001";
  const readClaudeCostState = vi.fn(async () => {
    if (!available) throw new Error("log unavailable");
    return JSON.stringify({ type: "cost-state", sessionId: sid, modelUsage: {
      "claude-test": { inputTokens: 500, outputTokens: 80, costUSD: 2 },
    } });
  });
  vi.mocked(query).mockClear().mockReturnValue({
    async *[Symbol.asyncIterator]() {
      yield { type: "assistant", message: { id: "req", model: "claude-test", stop_reason: "end_turn",
        usage: { input_tokens: 20, output_tokens: 5 }, content: [{ type: "text", text: "ok" }] } };
      yield { type: "result", subtype: "success", num_turns: 1, modelUsage: {
        "claude-test": { inputTokens: 530, outputTokens: 86, costUSD: 2.25 },
      } };
    },
    close() {},
  } as unknown as Query);
  const session = await new ClaudeSdkAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: "/remote", systemPrompt: "",
    mcpServers: [], runtimeConfig: {}, approvalPolicy: "ask-all", resumeExternalSessionId: sid,
    transport: { kind: "ssh", spawn: vi.fn() }, readClaudeCostState,
  });
  const bills = [];
  for await (const event of session.sendTurn("continue")) {
    if (event.type === "usage" && !event.live) bills.push(event.usage);
  }
  expect(readClaudeCostState).toHaveBeenCalledWith(sid);
  expect(readClaudeCostState.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(query).mock.invocationCallOrder[0]);
  expect(bills).toMatchObject([available ? { input: 30, output: 6, costUsd: 0.25 } : { input: 20, output: 5 }]);
});
