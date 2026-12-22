import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import {
  CodexAppServerAdapter,
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  extractCodexEffortOptions,
  fetchCodexCustomApiModels,
  parseCodexProviderBaseUrl,
  recordStreamedCommandDelta,
  sanitizeCodexToolArgs,
  toFriendlyCodexError,
} from "./codex-app.js";
import { CODEX_THREAD_BUSY_NOTICE } from "@haoagent/shared";
import type { RuntimeEvent } from "@haoagent/shared";

afterEach(() => vi.restoreAllMocks());

it("pairs only measured Codex requests and ignores repeated totals and context snapshots", async () => {
  let notify!: (method: string, params: Record<string, unknown>) => void;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation(cb => { notify = cb; });
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async method =>
    method === "thread/start" ? { thread: { id: "test" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } } : {});
  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
    runtimeConfig: {}, approvalPolicy: "ask-all", mcpServers: [],
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const stream = session.sendTurn("go");
  const delta = () => notify("item/agentMessage/delta", { delta: "abc" });
  const bill = (totalTokens: number, outputTokens: number, reasoningOutputTokens = 0) =>
    notify("thread/tokenUsage/updated", { tokenUsage: {
      last: { inputTokens: outputTokens ? 10 : 0, outputTokens, reasoningOutputTokens }, total: { totalTokens },
    } });
  notify("item/started", { item: { type: "commandExecution", id: "x" } });
  bill(8000, 1800);
  delta();
  clock.mockReturnValue(1100);
  delta();
  bill(8210, 200);
  bill(8000, 1800);
  bill(19334, 0);
  delta();
  clock.mockReturnValue(1300);
  delta();
  bill(8420, 200, 160);
  const withoutTotal = () => notify("thread/tokenUsage/updated", {
    tokenUsage: { last: { inputTokens: 10, outputTokens: 60 } },
  });
  delta();
  clock.mockReturnValue(1600);
  delta();
  withoutTotal();
  withoutTotal();
  delta();
  clock.mockReturnValue(1900);
  delta();
  withoutTotal();
  notify("turn/completed", { turn: { status: "completed" } });
  const events = [];
  for await (const e of stream) if (e.type === "usage") events.push(e);
  expect(events.map(e => [e.usage.output, e.requests?.[0]?.genMs])).toEqual([
    [1800, undefined], [200, 1000], [200, undefined], [60, 300], [60, 300],
  ]);
  await session.close();
});

it.each([true, undefined])("requires native tool isolation before sending a side question (ack %s)", async ack => {
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockResolvedValue({
    thread: { id: "fresh" }, approvalPolicy: "never", sandbox: { type: "readOnly" }, isolatedDynamicTools: ack,
  });
  const session = new CodexAppServerAdapter().createSession({
    botId: "test", botName: "test", channelId: "side", cwd: process.cwd(), systemPrompt: "readonly",
    runtimeConfig: {}, reviewOnly: true, approvalPolicy: "full-auto", resumeExternalSessionId: "main",
    mcpServers: [{ name: "other", transport: "stdio", command: "ignored" }],
  });
  if (ack) await (await session).close();
  else await expect(session).rejects.toThrow("无工具隔离");
  expect(request).toHaveBeenCalledWith("thread/start", expect.objectContaining({
    isolatedDynamicTools: true, dynamicTools: [], ephemeral: true, environments: [],
    sandbox: "read-only", approvalPolicy: "never", config: undefined,
  }));
  expect(request).not.toHaveBeenCalledWith("turn/start", expect.anything());
});

it("turns a Codex active-writer conflict into a friendly notice with the thread id", () => {
  const friendly = toFriendlyCodexError(
    new Error("thread 01a28314-72b6-7a83-a73d-e252516b23cb already has an active writer"),
    "01a28314-72b6-7a83-a73d-e252516b23cb"
  );
  expect(friendly.message).toContain(CODEX_THREAD_BUSY_NOTICE);
  expect(friendly.message).toContain("thread 01a28314-72b6-7a83-a73d-e252516b23cb");
  expect(friendly.message).toContain("关闭该会话");
  expect(toFriendlyCodexError(new Error("already has an active writer"), "thr_fallback").message)
    .toContain("thread thr_fallback");

  const other = new Error("Codex 未采用所选原生审批或沙箱设置");
  expect(toFriendlyCodexError(other)).toBe(other);
});

it("rewrites active-writer errors from thread/resume during session creation", async () => {
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "initialize") return {};
    throw new Error("thread thr_busy already has an active writer");
  });
  await expect(new CodexAppServerAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "channel", cwd: process.cwd(), systemPrompt: "",
    runtimeConfig: {}, approvalPolicy: "ask-all", resumeExternalSessionId: "thr_busy", mcpServers: [],
  })).rejects.toThrow(new RegExp(`${CODEX_THREAD_BUSY_NOTICE}（thread thr_busy）[\\s\\S]*关闭该会话`));
});

it("rewrites active-writer errors from turn/start into an error event", async () => {
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "initialize") return {};
    if (method === "thread/start") return { thread: { id: "thr_turn" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } };
    throw new Error("thread thr_turn already has an active writer");
  });
  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "channel", cwd: process.cwd(), systemPrompt: "",
    runtimeConfig: {}, approvalPolicy: "ask-all", mcpServers: [],
  });
  const events: RuntimeEvent[] = [];
  for await (const event of session.sendTurn("continue")) events.push(event);
  await session.close();
  const errors = events.filter((event): event is Extract<RuntimeEvent, { type: "error" }> => event.type === "error");
  expect(errors).toHaveLength(1);
  expect(errors[0].message).toContain(CODEX_THREAD_BUSY_NOTICE);
  expect(errors[0].message).toContain("thread thr_turn");
  expect(request).toHaveBeenCalledWith("turn/start", expect.anything());
});

it("reads the active Codex provider base URL so routers can be detected", () => {
  const raw = [
    'model_provider = "magpie"',
    'model = "deepseek/deepseek-flash"',
    "",
    "[model_providers.magpie]",
    'name = "magpie"',
    'base_url = "http://127.0.0.1:3425/v1"',
    'wire_api = "responses"',
    "",
    "[model_providers.custom]",
    'base_url = "https://api.example.com/v1"',
  ].join("\n");
  expect(parseCodexProviderBaseUrl(raw)).toBe("http://127.0.0.1:3425/v1");
  expect(parseCodexProviderBaseUrl('model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://api.example.com/v1"')).toBe(
    "https://api.example.com/v1"
  );
});

it.each(["thread/start", "thread/resume"])("passes configured MCP servers and protects Hub auth on %s", async method => {
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockResolvedValue({
    thread: { id: "thread" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" },
  });
  const args = ["-y", "-p", "sculta-3d", "sculta-mcp"];
  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot", botName: "bot", channelId: "channel", cwd: process.cwd(), systemPrompt: "",
    runtimeConfig: {}, approvalPolicy: "ask-all",
    resumeExternalSessionId: method === "thread/resume" ? "thread" : undefined,
    mcpServers: [
      { name: "haoagent-hub", transport: "http", url: "http://localhost/mcp", headers: { Authorization: "Bearer secret" } },
      { name: "sculta", transport: "stdio", command: "npx", args },
      { name: "local", transport: "stdio", command: "C:\\My Tools\\server.exe", env: { MODE: "test" } },
      { name: "docs", transport: "http", url: "https://example.test/mcp", headers: { "X-Client": "test" } },
      { name: "incomplete", transport: "stdio" },
      { name: "missing", transport: "http" },
    ],
  });
  await session.close();
  expect(request).toHaveBeenCalledWith(method, expect.objectContaining({ config: { mcp_servers: {
    "haoagent-hub": { url: "http://localhost/mcp", bearer_token_env_var: "HAOAGENT_HUB_TOKEN" },
    sculta: { command: "npx", args },
    local: { command: "C:\\My Tools\\server.exe", env: { MODE: "test" } },
    docs: { url: "https://example.test/mcp", http_headers: { "X-Client": "test" } },
  } } }));
  expect(JSON.stringify(request.mock.calls)).not.toContain("secret");
});

it("strips aggregatedOutput from Codex toolCall args while preserving command and file changes", () => {
  const cmdItem = {
    id: "cmd_1",
    type: "commandExecution",
    command: "git diff",
    cwd: "/repo",
    exitCode: 0,
    aggregatedOutput: "x".repeat(50_000),
  };
  expect(sanitizeCodexToolArgs(cmdItem)).toEqual({
    id: "cmd_1",
    type: "commandExecution",
    command: "git diff",
    cwd: "/repo",
    exitCode: 0,
  });

  const fileItem = {
    id: "fc_1",
    type: "fileChange",
    changes: [{ path: "src/a.ts", diff: "+ok" }],
  };
  expect(sanitizeCodexToolArgs(fileItem)).toBe(fileItem);
});

it("deduplicates aggregatedOutput against already-streamed live deltas", () => {
  const exact = createStreamedCommandOutputState();
  recordStreamedCommandDelta(exact, "步骤 1\n");
  recordStreamedCommandDelta(exact, "步骤 2\n");
  expect(computeMissingCommandOutput(exact, "步骤 1\n步骤 2\n")).toBe("");

  const partial = createStreamedCommandOutputState();
  recordStreamedCommandDelta(partial, "步骤 1\n");
  expect(computeMissingCommandOutput(partial, "步骤 1\n步骤 2\n")).toBe("步骤 2\n");

  // No deltas received -> emit aggregatedOutput once
  expect(computeMissingCommandOutput(createStreamedCommandOutputState(), "fast output\n")).toBe("fast output\n");

  // Large > 64KB live stream does not duplicate aggregatedOutput
  const big = createStreamedCommandOutputState();
  const chunkA = "A".repeat(40_000);
  const chunkB = "B".repeat(30_000);
  recordStreamedCommandDelta(big, chunkA);
  recordStreamedCommandDelta(big, chunkB);
  expect(big.fullText).toBeNull();
  expect(computeMissingCommandOutput(big, chunkA + chunkB)).toBe("");
  expect(computeMissingCommandOutput(big, chunkA + chunkB + "TAIL")).toBe("TAIL");
});

it("streams live item/commandExecution/outputDelta for concurrent commands without duplicating aggregatedOutput", async () => {
  let notifyHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notifyHandler = cb;
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "initialize") return {};
    if (method === "thread/start") {
      return {
        thread: { id: "thr_live" },
        approvalPolicy: "on-request",
        sandbox: { type: "workspaceWrite" },
      };
    }
    if (method === "turn/start") return { turn: { id: "turn_1" } };
    return {};
  });

  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "",
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    mcpServers: [],
  });

  const events: RuntimeEvent[] = [];
  const collectPromise = (async () => {
    for await (const ev of session.sendTurn("run build")) {
      events.push(ev);
    }
  })();

  // Let turn/start attach
  await Promise.resolve();
  expect(notifyHandler).toBeDefined();

  notifyHandler!("turn/started", { threadId: "thr_live", turn: { id: "turn_1" } });
  // Two concurrent commands in the same turn
  notifyHandler!("item/started", {
    threadId: "thr_live",
    turnId: "turn_1",
    item: { id: "cmd_1", type: "commandExecution", command: "npm run build", status: "inProgress", aggregatedOutput: null },
  });
  notifyHandler!("item/started", {
    threadId: "thr_live",
    turnId: "turn_1",
    item: { id: "cmd_2", type: "commandExecution", command: "npm test", status: "inProgress", aggregatedOutput: null },
  });
  // Interleaved live deltas with ANSI + Chinese + carriage return progress
  notifyHandler!("item/commandExecution/outputDelta", {
    threadId: "thr_live",
    turnId: "turn_1",
    itemId: "cmd_1",
    delta: "\x1b[32m编译中 50%\x1b[0m\r",
  });
  notifyHandler!("item/commandExecution/outputDelta", {
    threadId: "thr_live",
    turnId: "turn_1",
    itemId: "cmd_2",
    delta: "测试通过 1/2\n",
  });
  notifyHandler!("item/commandExecution/outputDelta", {
    threadId: "thr_live",
    turnId: "turn_1",
    itemId: "cmd_1",
    delta: "\x1b[32m编译完成\x1b[0m\n",
  });
  // fileChange outputDelta still emits runtime_activity
  notifyHandler!("item/fileChange/outputDelta", {
    threadId: "thr_live",
    turnId: "turn_1",
    itemId: "fc_1",
    delta: "diff",
  });
  // cmd_1 completes with identical aggregatedOutput -> must NOT emit duplicate tool_output
  notifyHandler!("item/completed", {
    threadId: "thr_live",
    turnId: "turn_1",
    item: {
      id: "cmd_1",
      type: "commandExecution",
      command: "npm run build",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: "\x1b[32m编译中 50%\x1b[0m\r\x1b[32m编译完成\x1b[0m\n",
    },
  });
  // cmd_2 completes with one extra tail line missed before completion -> emits ONLY the tail
  notifyHandler!("item/completed", {
    threadId: "thr_live",
    turnId: "turn_1",
    item: {
      id: "cmd_2",
      type: "commandExecution",
      command: "npm test",
      status: "failed",
      exitCode: 1,
      aggregatedOutput: "测试通过 1/2\n测试失败 2/2\n",
    },
  });
  notifyHandler!("turn/completed", {
    threadId: "thr_live",
    turnId: "turn_1",
    turn: { id: "turn_1", status: "completed" },
  });

  await collectPromise;
  await session.close();

  const cmd1Outputs = events.filter((e): e is Extract<RuntimeEvent, { type: "tool_output" }> => e.type === "tool_output" && e.callId === "cmd_1");
  const cmd2Outputs = events.filter((e): e is Extract<RuntimeEvent, { type: "tool_output" }> => e.type === "tool_output" && e.callId === "cmd_2");
  expect(cmd1Outputs.map((e) => e.delta).join("")).toBe("\x1b[32m编译中 50%\x1b[0m\r\x1b[32m编译完成\x1b[0m\n");
  expect(cmd2Outputs.map((e) => e.delta)).toEqual(["测试通过 1/2\n", "测试失败 2/2\n"]);

  const startedCmd1 = events.find((e) => e.type === "tool_call" && e.toolCall.callId === "cmd_1" && e.toolCall.status === "running");
  expect(startedCmd1?.type === "tool_call" && startedCmd1.toolCall.resultPreview).toBeUndefined();
  expect(startedCmd1?.type === "tool_call" && startedCmd1.toolCall.supportsLiveOutput).toBe(true);

  const completedCmd2 = events.find((e) => e.type === "tool_call" && e.toolCall.callId === "cmd_2" && e.toolCall.status === "error");
  expect(completedCmd2?.type === "tool_call" && completedCmd2.toolCall.exitCode).toBe(1);
  expect(events.some((e) => e.type === "runtime_activity")).toBe(true);
});

it("extracts native per-model Codex reasoning efforts including persistent, ultra, none, and empty lists", () => {
  expect(
    extractCodexEffortOptions({
      model: "gpt-6.3-astra",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Fast responses" },
        { reasoningEffort: "medium" },
        { reasoningEffort: "high" },
        { reasoningEffort: "xhigh" },
        { reasoningEffort: "max" },
        { reasoningEffort: "persistent", description: "Keep working on long-running tasks" },
      ],
    })
  ).toEqual([
    { id: "low", description: "Fast responses" },
    { id: "medium" },
    { id: "high" },
    { id: "xhigh" },
    { id: "max" },
    { id: "persistent", description: "Keep working on long-running tasks" },
  ]);

  expect(
    extractCodexEffortOptions({
      slug: "baobao321/gpt-6-sol",
      supported_reasoning_levels: [{ effort: "none" }, { effort: "low" }, { effort: "ultra" }],
    })
  ).toEqual([{ id: "none" }, { id: "low" }, { id: "ultra" }]);

  // Explicit empty array means the model does NOT support reasoning effort adjustment
  expect(extractCodexEffortOptions({ slug: "baobao321/codex-auto-review", supported_reasoning_levels: [] })).toEqual([]);
  // Missing field means capability unknown
  expect(extractCodexEffortOptions({ slug: "legacy-model" })).toBeUndefined();
});

it.each(["none", "max", "persistent"])("forwards native Codex effort '%s' to turn/start verbatim without downgrading", async (effort) => {
  let notifyHandler: ((method: string, params: Record<string, unknown>) => void) | undefined;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notifyHandler = cb;
  });
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "initialize") return {};
    if (method === "thread/start") {
      return { thread: { id: "thr_eff" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } };
    }
    if (method === "turn/start") {
      queueMicrotask(() => notifyHandler?.("turn/completed", { threadId: "thr_eff", turnId: "t1", turn: { id: "t1", status: "completed" } }));
      return { turn: { id: "t1" } };
    }
    return {};
  });

  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "",
    runtimeConfig: { model: "gpt-6.3-astra", reasoningEffort: effort },
    approvalPolicy: "ask-all",
    mcpServers: [],
  });
  for await (const _ev of session.sendTurn("hello")) {
    // drain
  }
  await session.close();
  expect(request).toHaveBeenCalledWith(
    "turn/start",
    expect.objectContaining({ model: "gpt-6.3-astra", effort })
  );
});

it("lists only models from the custom relay for managed custom-api Codex accounts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-custom-models-"));
  try {
    fs.writeFileSync(
      path.join(dir, "custom-api.json"),
      JSON.stringify({
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-ds-test-1234",
        defaultModel: "deepseek-flash",
      }),
      "utf8"
    );
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ data: [{ id: "deepseek-v4-pro" }, { id: "deepseek-flash" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    ) as unknown as typeof fetch;

    const models = await fetchCodexCustomApiModels(dir, undefined, mockFetch);
    expect(models).toEqual([
      {
        id: "deepseek-flash",
        label: "deepseek-flash",
        description: "来自第三方 API（api.deepseek.com）",
        isDefault: true,
      },
      {
        id: "deepseek-v4-pro",
        label: "deepseek-v4-pro",
        description: "来自第三方 API（api.deepseek.com）",
        isDefault: false,
      },
    ]);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.deepseek.com/v1/models",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer sk-ds-test-1234" }),
      })
    );

    // Unreachable relay falls back to configured defaultModel only (no GPT presets).
    const failingFetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const fallback = await fetchCodexCustomApiModels(dir, undefined, failingFetch);
    expect(fallback?.map((m) => m.id)).toEqual(["deepseek-flash"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
