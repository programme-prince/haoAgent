import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import {
  CodexAppServerAdapter,
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  extractCodexEffortOptions,
  fetchCodexCustomApiModels,
  fetchCodexLiveModels,
  parseCodexProviderBaseUrl,
  recordStreamedCommandDelta,
  resolveCodexBinary,
  sanitizeCodexToolArgs,
  toFriendlyCodexError,
} from "./codex-app.js";
import * as codexStore from "@haoagent/shared/codex-store";
import * as localExecutable from "@haoagent/shared/local-executable";
import * as processTools from "../shared/process.js";
import * as authStatus from "../auth-status.js";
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

it("resolves Codex binary with priority: override > CODEX_CLI_PATH > PATH/npm > standalone > store-relocated", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-resolve-"));
  try {
    const home = path.join(root, "home");
    const localData = path.join(root, "Local");
    const pathDir = path.join(root, "path-bin");
    const writeBin = (p: string) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "bin", { mode: 0o755 });
      return path.resolve(p);
    };
    const relocated = writeBin(path.join(localData, "OpenAI", "Codex", "bin", "codex.exe"));
    const baseEnv = { PATH: "", LOCALAPPDATA: localData, PATHEXT: ".EXE" };

    expect(resolveCodexBinary(undefined, baseEnv, { platform: "win32", home, skipAppxProbe: true })).toMatchObject({
      binaryPath: relocated,
      locatedPath: relocated,
      source: "store-relocated",
    });

    const standalone = writeBin(path.join(localData, "Programs", "OpenAI", "Codex", "bin", "codex.exe"));
    expect(resolveCodexBinary(undefined, baseEnv, { platform: "win32", home, skipAppxProbe: true })).toMatchObject({
      binaryPath: standalone,
      locatedPath: standalone,
      source: "standalone",
    });

    const pathBin = writeBin(path.join(pathDir, "codex.exe"));
    const withPathEnv = { ...baseEnv, PATH: pathDir };
    expect(resolveCodexBinary(undefined, withPathEnv, { platform: "win32", home, skipAppxProbe: true })).toMatchObject({
      binaryPath: pathBin,
      locatedPath: pathBin,
      source: "path-or-global",
    });

    const envCli = writeBin(path.join(root, "env-bin", "codex.exe"));
    const withEnvCli = { ...withPathEnv, CODEX_CLI_PATH: envCli };
    expect(resolveCodexBinary(undefined, withEnvCli, { platform: "win32", home, skipAppxProbe: true })).toMatchObject({
      binaryPath: envCli,
      locatedPath: envCli,
      source: "env",
    });

    const overrideBin = writeBin(path.join(root, "override-bin", "custom-codex.exe"));
    expect(resolveCodexBinary(overrideBin, withEnvCli, { platform: "win32", home, skipAppxProbe: true })).toMatchObject({
      binaryPath: overrideBin,
      locatedPath: overrideBin,
      source: "override",
    });

    const emptyRoot = path.join(root, "empty");
    fs.mkdirSync(emptyRoot, { recursive: true });
    expect(
      resolveCodexBinary(undefined, { PATH: "", LOCALAPPDATA: emptyRoot, PATHEXT: ".EXE" }, { platform: "win32", home: emptyRoot, skipAppxProbe: true }),
    ).toMatchObject({
      binaryPath: "codex",
      locatedPath: undefined,
      source: "missing",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("handles checkHealth scenarios for Store relocated CLI, Store+CLI, CLI only, missing, and Store-without-CLI", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-health-"));
  try {
    const adapter = new CodexAppServerAdapter();
    const fakeRelocated = path.join(root, "OpenAI", "Codex", "bin", "codex.exe");
    const fakePathCli = path.join(root, "npm", "codex.cmd");
    const emptyCodexHome = path.join(root, "codex-home");
    fs.mkdirSync(emptyCodexHome, { recursive: true });
    const writeFixture = (p: string) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, "bin", { mode: 0o755 });
    };
    writeFixture(fakeRelocated);
    writeFixture(fakePathCli);

    // Stub app-server model/list RPC
    const rpcCommands: string[] = [];
    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(function (this: unknown) {
      rpcCommands.push((this as { command: string }).command);
    });
    vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    vi.spyOn(StdioJsonRpcClient.prototype, "notify").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async function (this: unknown, method) {
      rpcCommands.push((this as { command: string }).command);
      if (method === "model/list") return { data: [{ id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", isDefault: true }] };
      return {};
    });

    const authSpy = vi.spyOn(authStatus, "probeCodexAuthStatus").mockResolvedValue({
      authStatus: "authenticated",
      authLabel: "已登录",
    });
    const probeSpy = vi.spyOn(processTools, "probeCliBinary");
    const discoverSpy = vi.spyOn(codexStore, "discoverCodexInstall");
    const locateSpy = vi.spyOn(localExecutable, "locateLocalExecutables");

    // 1. Store relocated CLI only
    locateSpy.mockReturnValue([fakeRelocated]);
    discoverSpy.mockReturnValue({
      storeRelocatedCliPath: fakeRelocated,
      storeAppInstalled: true,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    probeSpy.mockResolvedValue({ version: "0.180.0", binaryPath: fakeRelocated, rawStdout: "codex-cli 0.180.0" });
    const relocatedRes = await adapter.checkHealth(undefined, { CODEX_CLI_PATH: "", CODEX_HOME: emptyCodexHome });
    expect(relocatedRes.available).toBe(true);
    expect(relocatedRes.binaryPath).toBe(fakeRelocated);
    expect(relocatedRes.models.map((m) => m.id)).toEqual(["gpt-5.3-codex"]);
    expect(authSpy).toHaveBeenCalledWith(fakeRelocated, expect.anything());
    expect(rpcCommands).toContain(fakeRelocated);
    expect(rpcCommands).not.toContain("codex");

    // 2. Store + CLI (explicit override/env simulates CLI winning)
    locateSpy.mockReturnValue([fakePathCli, fakeRelocated]);
    discoverSpy.mockReturnValue({
      envCliPath: fakePathCli,
      storeRelocatedCliPath: fakeRelocated,
      storeAppInstalled: true,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    probeSpy.mockResolvedValue({ version: "0.181.0", binaryPath: fakePathCli, rawStdout: "codex-cli 0.181.0" });
    const bothRes = await adapter.checkHealth(undefined, { CODEX_HOME: emptyCodexHome });
    expect(bothRes.available).toBe(true);
    expect(bothRes.binaryPath).toBe(fakePathCli);
    expect(authSpy).toHaveBeenCalledWith(fakePathCli, expect.anything());

    // 3. CLI only
    locateSpy.mockReturnValue([fakePathCli]);
    discoverSpy.mockReturnValue({
      envCliPath: fakePathCli,
      storeAppInstalled: false,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    const cliOnlyRes = await adapter.checkHealth(undefined, { CODEX_HOME: emptyCodexHome });
    expect(cliOnlyRes.available).toBe(true);
    expect(cliOnlyRes.binaryPath).toBe(fakePathCli);

    // 4. Neither Store nor CLI installed
    locateSpy.mockReturnValue([]);
    probeSpy.mockRejectedValue(new Error("ENOENT"));
    discoverSpy.mockReturnValue({
      storeAppInstalled: false,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    const missingRes = await adapter.checkHealth(undefined, { CODEX_HOME: emptyCodexHome });
    expect(missingRes.available).toBe(false);
    expect(missingRes.models).toEqual([]);
    expect(missingRes.hintCode).toBe("runtime.hint.codexNotFound");

    // 5. Store desktop installed, CLI missing
    locateSpy.mockReturnValue([]);
    discoverSpy.mockReturnValue({
      storeAppInstalled: true,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    const storeMissingRes = await adapter.checkHealth(undefined, { CODEX_HOME: emptyCodexHome });
    expect(storeMissingRes.available).toBe(false);
    expect(storeMissingRes.models).toEqual([]);
    expect(storeMissingRes.hintCode).toBe("runtime.hint.codexStoreCliMissing");

    // 6. Store desktop installed AND relocated CLI exists, but fails with non-transient error (e.g. EPERM)
    locateSpy.mockReturnValue([fakeRelocated]);
    const epermError = Object.assign(new Error("spawn EPERM"), { code: "EPERM" });
    probeSpy.mockRejectedValue(epermError);
    discoverSpy.mockReturnValue({
      envCliPath: fakeRelocated,
      storeRelocatedCliPath: fakeRelocated,
      storeAppInstalled: true,
      storePackageDirs: [],
      storeDataDirs: [],
    });
    const brokenCliRes = await adapter.checkHealth(undefined, { CODEX_HOME: emptyCodexHome });
    expect(brokenCliRes.available).toBe(false);
    expect(brokenCliRes.hintCode).toBe("runtime.hint.codexNotFound");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("falls back to models_cache.json in Store sandbox data directories when app-server is unavailable", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-sandbox-cache-"));
  try {
    const emptyCodexHome = path.join(root, "codex-home");
    const sandboxData = path.join(root, "Packages", "OpenAI.Codex_abc", "LocalCache", "Local", "OpenAI", "Codex");
    fs.mkdirSync(emptyCodexHome, { recursive: true });
    fs.mkdirSync(path.join(sandboxData, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(sandboxData, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4-codex",
            display_name: "GPT-5.4 Codex",
            default_reasoning_level: "high",
            supported_reasoning_levels: ["low", "medium", "high"],
          },
        ],
      }),
      "utf8",
    );

    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockRejectedValue(new Error("rpc unavailable"));
    vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    vi.spyOn(StdioJsonRpcClient.prototype, "notify").mockImplementation(() => {});

    const models = await fetchCodexLiveModels(
      "__nonexistent_codex_bin__",
      { CODEX_HOME: emptyCodexHome },
      {
        platform: "win32",
        discovery: {
          storeAppInstalled: true,
          storePackageDirs: [],
          storeDataDirs: [sandboxData],
        },
      },
    );
    expect(models).toEqual([
      expect.objectContaining({
        id: "gpt-5.4-codex",
        label: "GPT-5.4 Codex",
        reasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "high",
      }),
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("skips corrupted models_cache.json and keeps custom-api.json relay models isolated from Store cache", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-codex-cache-safety-"));
  try {
    const emptyCodexHome = path.join(root, "codex-home");
    const badSandboxData = path.join(root, "bad-sandbox");
    const goodSandboxData = path.join(root, "good-sandbox");
    fs.mkdirSync(emptyCodexHome, { recursive: true });
    fs.mkdirSync(badSandboxData, { recursive: true });
    fs.mkdirSync(goodSandboxData, { recursive: true });
    fs.writeFileSync(path.join(badSandboxData, "models_cache.json"), "{invalid json", "utf8");
    fs.mkdirSync(path.join(badSandboxData, ".codex", "models_cache.json"), { recursive: true }); // directory, not file
    fs.writeFileSync(
      path.join(goodSandboxData, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "gpt-5.5-codex", display_name: "GPT-5.5 Codex" }] }),
      "utf8",
    );

    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockRejectedValue(new Error("rpc unavailable"));
    vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    vi.spyOn(StdioJsonRpcClient.prototype, "notify").mockImplementation(() => {});

    const fallbackModels = await fetchCodexLiveModels(
      "__nonexistent_codex_bin__",
      { CODEX_HOME: emptyCodexHome },
      {
        platform: "win32",
        discovery: {
          storeAppInstalled: true,
          storePackageDirs: [],
          storeDataDirs: [badSandboxData, goodSandboxData],
        },
      },
    );
    expect(fallbackModels.map((m) => m.id)).toEqual(["gpt-5.5-codex"]);

    const customHome = path.join(root, "custom-home");
    fs.mkdirSync(customHome, { recursive: true });
    fs.writeFileSync(
      path.join(customHome, "custom-api.json"),
      JSON.stringify({ baseUrl: "https://relay.example.test", apiKey: "sk-test", defaultModel: "relay-model" }),
      "utf8",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "relay-model" }] }), { status: 200 })),
    );
    const relayModels = await fetchCodexLiveModels(
      "__nonexistent_codex_bin__",
      { CODEX_HOME: customHome },
      {
        platform: "win32",
        discovery: {
          storeAppInstalled: true,
          storePackageDirs: [],
          storeDataDirs: [goodSandboxData],
        },
      },
    );
    expect(relayModels.map((m) => m.id)).toEqual(["relay-model"]);
  } finally {
    vi.unstubAllGlobals();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("keeps remote codex command for SSH transport instead of resolving local Windows Store binary", async () => {
  const spawnMock = vi.fn(() => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    return proc;
  });
  vi.spyOn(codexStore, "discoverCodexInstall").mockReturnValue({
    storeRelocatedCliPath: "C:\\Users\\alice\\AppData\\Local\\OpenAI\\Codex\\bin\\codex.exe",
    storeAppInstalled: true,
    storePackageDirs: [],
    storeDataDirs: [],
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) =>
    method === "thread/start" ? { thread: { id: "ssh-t1" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } } : {},
  );
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();

  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: "/remote/project",
    systemPrompt: "",
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    mcpServers: [],
    transport: { kind: "ssh", spawn: spawnMock },
  });
  expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({ command: "codex" }));
  await session.close();
});

it("emits plan_update for Codex turn/plan/updated with thread/turn filtering and guards empty malformed plans", async () => {
  let notify!: (method: string, params: Record<string, unknown>) => void;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notify = cb;
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) =>
    method === "thread/start"
      ? { thread: { id: "thread-plan" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } }
      : {}
  );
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
  const stream = session.sendTurn("plan task");
  notify("turn/started", { threadId: "thread-plan", turn: { id: "turn-1" } });
  // Stale thread and stale turn notifications must be ignored.
  notify("turn/plan/updated", {
    threadId: "other-thread",
    turnId: "turn-1",
    plan: [{ step: "Wrong thread", status: "pending" }],
  });
  notify("turn/plan/updated", {
    threadId: "thread-plan",
    turnId: "other-turn",
    plan: [{ step: "Wrong turn", status: "pending" }],
  });
  notify("turn/plan/updated", {
    threadId: "thread-plan",
    turnId: "turn-1",
    plan: [
      { step: "  Inspect files  ", status: "completed" },
      { step: "Edit code", status: "inProgress" },
      { step: "Verify", status: "pending" },
      { step: "   ", status: "pending" },
    ],
  });
  // Non-empty malformed array must not wipe out the active plan.
  notify("turn/plan/updated", {
    threadId: "thread-plan",
    turnId: "turn-1",
    plan: [{ step: "   ", status: "pending" }, null],
  });
  // Explicit empty array clears the plan.
  notify("turn/plan/updated", {
    threadId: "thread-plan",
    turnId: "turn-1",
    plan: [],
  });
  notify("turn/completed", { threadId: "thread-plan", turnId: "turn-1", turn: { status: "completed" } });

  const plans = [];
  for await (const e of stream) {
    if (e.type === "plan_update") plans.push(e.steps);
  }
  expect(plans).toEqual([
    [
      { title: "Inspect files", status: "completed" },
      { title: "Edit code", status: "inProgress" },
      { title: "Verify", status: "pending" },
    ],
    [],
  ]);
  await session.close();
});

it("passes staticSystemPrompt via native developerInstructions and only prepends dynamicSystemPrompt in turn/start", async () => {
  let notify!: (method: string, params: Record<string, unknown>) => void;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notify = cb;
  });
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
    if (method === "thread/start" || method === "thread/resume") {
      return { thread: { id: "thr_dev" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } };
    }
    return {};
  });

  // First turn: static goes to developerInstructions, dynamic goes before user prompt.
  const s1 = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "STATIC RULES\n\nDYNAMIC MEM",
    staticSystemPrompt: "STATIC RULES",
    dynamicSystemPrompt: "DYNAMIC MEM",
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    mcpServers: [],
  });
  const t1 = s1.sendTurn("hello");
  notify("turn/completed", { turn: { status: "completed" } });
  for await (const _e of t1) { /* drain */ }
  await s1.close();

  expect(request).toHaveBeenCalledWith("thread/start", expect.objectContaining({
    developerInstructions: "STATIC RULES",
  }));
  expect(request).toHaveBeenCalledWith("turn/start", expect.objectContaining({
    input: [{ type: "text", text: "DYNAMIC MEM\n\n---\n\nhello" }],
  }));

  // Resumed turn with no dynamic context: static goes via thread/resume developerInstructions, user input is pure prompt.
  request.mockClear();
  const s2 = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "STATIC RULES",
    staticSystemPrompt: "STATIC RULES",
    dynamicSystemPrompt: "",
    resumeExternalSessionId: "thr_dev",
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    mcpServers: [],
  });
  const t2 = s2.sendTurn("follow up");
  notify("turn/completed", { turn: { status: "completed" } });
  for await (const _e of t2) { /* drain */ }
  await s2.close();

  expect(request).toHaveBeenCalledWith("thread/resume", expect.objectContaining({
    threadId: "thr_dev",
    developerInstructions: "STATIC RULES",
  }));
  expect(request).toHaveBeenCalledWith("turn/start", expect.objectContaining({
    input: [{ type: "text", text: "follow up" }],
  }));
});

it("falls back to first-turn user prompt prefix when an older Codex CLI rejects developerInstructions", async () => {
  let notify!: (method: string, params: Record<string, unknown>) => void;
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notify = cb;
  });
  const request = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method, params) => {
    if (method === "thread/start" && params && "developerInstructions" in params) {
      throw new Error("RPC error -32602: unknown field `developerInstructions`");
    }
    if (method === "thread/start") {
      return { thread: { id: "thr_legacy" }, approvalPolicy: "on-request", sandbox: { type: "workspaceWrite" } };
    }
    return {};
  });

  const session = await new CodexAppServerAdapter().createSession({
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "STATIC RULES",
    staticSystemPrompt: "STATIC RULES",
    dynamicSystemPrompt: "",
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    mcpServers: [],
  });
  const t1 = session.sendTurn("first");
  notify("turn/completed", { turn: { status: "completed" } });
  for await (const _e of t1) { /* drain */ }

  const t2 = session.sendTurn("second");
  notify("turn/completed", { turn: { status: "completed" } });
  for await (const _e of t2) { /* drain */ }
  await session.close();

  const turnCalls = request.mock.calls.filter(([m]) => m === "turn/start");
  expect(turnCalls[0]?.[1]).toMatchObject({ input: [{ type: "text", text: "STATIC RULES\n\n---\n\nfirst" }] });
  expect(turnCalls[1]?.[1]).toMatchObject({ input: [{ type: "text", text: "second" }] });
});
