import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Mutable execFile implementation shared with the hoisted module mock below.
 * `dsh.ts` binds `promisify(execFile)` at import time, so tests can only swap the
 * behavior through this hoisted state — late `vi.spyOn` calls would be too late.
 */
const execFileState = vi.hoisted(() => ({
  impl:
    null as null | ((
      bin: string,
      args: string[],
      cb: (err: Error | null, stdout?: string, stderr?: string) => void
    ) => void),
}));

const PROBE_TEXT = "Agent Client Protocol (profile acp)\ndsh 0.4.2\n";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(
    (
      bin: string,
      args: string[],
      _opts: Record<string, unknown> | undefined,
      cb: (err: Error | null, stdout?: string, stderr?: string) => void
    ) => {
      if (execFileState.impl) {
        execFileState.impl(bin, args, cb);
        return;
      }
      if (args.includes("--version") || args.includes("--help")) {
        cb(null, PROBE_TEXT, "");
      } else {
        cb(null, "", "");
      }
    },
    {
      // `promisify(execFile)` in dsh.ts picks the custom impl via this Symbol key.
      // `Symbol.for` keeps the factory self-contained (vi.mock is hoisted above imports).
      // The custom function receives the original call arguments — forward them intact.
      [Symbol.for("nodejs.util.promisify.custom")]: (
        bin: string,
        args: string[] = [],
        opts?: { env?: Record<string, string | undefined> }
      ) => {
        if (execFileState.impl) {
          return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
            execFileState.impl!(bin, args, (err, stdout, stderr) =>
              err ? reject(err) : resolve({ stdout: stdout ?? "", stderr: stderr ?? "" })
            );
          });
        }
        const envArgs = opts?.env
          ? Object.entries(opts.env)
              .filter(([k]) => k.startsWith("HAOAGENT_CLI_ARG_"))
              .map(([, v]) => v ?? "")
          : [];
        const effectiveArgs = [...args, ...envArgs];
        if (effectiveArgs.includes("--version") || effectiveArgs.includes("--help")) {
          return Promise.resolve({ stdout: PROBE_TEXT, stderr: "" });
        }
        return Promise.resolve({ stdout: "", stderr: "" });
      },
    }
  ),
}));
import { RUNTIME_METADATA, type RuntimeEvent } from "@haoagent/shared";
import type { StartSessionOptions } from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import * as processTools from "../shared/process.js";
import type { ProcessTransport, SpawnedTransportProcess } from "../transport.js";
import {
  parseAcpConfigOptions,
  selectPermissionOutcome,
  type AcpRuntimeSession,
} from "./acp-client.js";
import {
  absolutizeMcpCommands,
  clearDshModelsCache,
  discoverDshCliCandidates,
  dshPermissionModeEnv,
  DshAdapter,
  findDshDesktopExecutable,
  getCachedDshModels,
} from "./dsh.js";

const FLASH_OFFICIAL = '["deepseek-official","deepseek-v4-flash"]';
const PRO_OFFICIAL = '["deepseek-official","deepseek-v4-pro"]';

function sampleConfigOptions(currentModel = FLASH_OFFICIAL, currentEffort = "high") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        {
          group: "deepseek-official",
          name: "DeepSeek API",
          options: [
            { value: FLASH_OFFICIAL, name: "deepseek-v4-flash" },
            {
              value: PRO_OFFICIAL,
              name: "DeepSeek-V4-Pro",
              description: "Stronger agentic coding",
            },
          ],
        },
        {
          group: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
            { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
          ],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: currentEffort,
      options: [
        { value: "off", name: "Off" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];
}

function startOptions(overrides: Partial<StartSessionOptions> = {}): StartSessionOptions {
  return {
    botId: "bot",
    botName: "bot",
    channelId: "ch",
    cwd: process.cwd(),
    systemPrompt: "sys",
    mcpServers: [],
    runtimeConfig: {},
    approvalPolicy: "ask-all",
    ...overrides,
  };
}

type RpcHandler = (
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number
) => unknown | Promise<unknown>;

function installRpcMock(handler: RpcHandler) {
  const calls: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
  const sequence: string[] = [];
  let serverReqHandler:
    | Parameters<StdioJsonRpcClient["onServerRequest"]>[0]
    | undefined;
  let notificationHandler:
    | Parameters<StdioJsonRpcClient["onNotification"]>[0]
    | undefined;
  const closeSpy = vi.spyOn(StdioJsonRpcClient.prototype, "close").mockImplementation(async () => {
    sequence.push("close");
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation((cb) => {
    notificationHandler = cb;
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "onServerRequest").mockImplementation((cb) => {
    serverReqHandler = cb;
  });
  vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method, params, timeoutMs) => {
    const record = { method, params: (params ?? {}) as Record<string, unknown>, timeoutMs };
    calls.push(record);
    sequence.push(`request:${method}`);
    return handler(method, record.params, timeoutMs);
  });
  return {
    calls,
    sequence,
    closeSpy,
    methods: () => calls.map((call) => call.method),
    getServerRequest: () => serverReqHandler,
    getNotification: () => notificationHandler,
  };
}

async function collectEvents(session: AcpRuntimeSession, prompt = "hello"): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const event of session.sendTurn(prompt)) events.push(event);
  return events;
}

afterEach(() => {
  vi.restoreAllMocks();
  clearDshModelsCache();
});

describe("DSH ACP config mapping", () => {
  it("propagates contextWindow aliases from ACP model options", () => {
    const state = parseAcpConfigOptions([
      {
        id: "model",
        category: "model",
        currentValue: "m1",
        options: [
          { value: "m1", name: "M1", contextWindow: 128000 },
          { value: "m2", name: "M2", context_window: 256000 },
          { value: "m3", name: "M3", maxContextTokens: 64000 },
        ],
      },
    ], "dsh");
    expect(state.models.map((m) => m.contextWindow)).toEqual([128000, 256000, 64000]);
  });

  it("maps grouped config options to models and reasoning efforts while preserving opaque values", () => {
    const state = parseAcpConfigOptions(sampleConfigOptions(), "dsh");
    expect(state.currentModel).toBe(FLASH_OFFICIAL);
    expect(state.currentReasoningEffort).toBe("high");
    expect(state.reasoningEffortOptions).toEqual([
      { id: "off", label: "Off" },
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ]);
    expect(state.models).toHaveLength(4);
    expect(state.models[0]).toMatchObject({
      id: FLASH_OFFICIAL,
      label: "deepseek-v4-flash",
      providerId: "deepseek-official",
      providerLabel: "DeepSeek API",
      isDefault: true,
      defaultReasoningEffort: "high",
    });
    expect(state.models[1]).toMatchObject({
      id: PRO_OFFICIAL,
      label: "DeepSeek-V4-Pro",
      description: "Stronger agentic coding",
      providerId: "deepseek-official",
      providerLabel: "DeepSeek API",
    });
    expect(state.models[2]).toMatchObject({
      id: '["deepseek-account","deepseek-flash"]',
      providerId: "deepseek-account",
      providerLabel: "DeepSeek Account",
    });
    for (const model of state.models) {
      expect(model.reasoningEffortOptions?.map((option) => option.id)).toEqual([
        "off",
        "low",
        "high",
        "max",
      ]);
    }
  });

  it("selects one-shot permission outcomes by option kind", () => {
    const params = {
      options: [
        { optionId: "allow_opt", kind: "allow_once" },
        { optionId: "reject_opt", kind: "reject_once" },
      ],
    };
    expect(selectPermissionOutcome(params, true)).toEqual({
      outcome: "selected",
      optionId: "allow_opt",
    });
    expect(selectPermissionOutcome(params, false)).toEqual({
      outcome: "selected",
      optionId: "reject_opt",
    });
    expect(selectPermissionOutcome({}, true)).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(selectPermissionOutcome({}, false)).toEqual({ outcome: "cancelled" });
  });
});

describe("DSH ACP session lifecycle", () => {
  it("forwards structured ACP context usage updates", async () => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { close: {} } } };
      if (method === "session/new") return { sessionId: "sid-context", configOptions: sampleConfigOptions() };
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });
    const adapter = new DshAdapter();
    const options = startOptions();
    const session = await adapter.createSession(options);
    const read = { externalSessionId: "sid-context", cwd: options.cwd };
    const notify = (sessionId: string, sessionUpdate: string, used: number, size: number) => {
      rpc.getNotification()!("session/update", { sessionId, update: { sessionUpdate, used, size } });
    };
    expect(await adapter.readContextUsage(read)).toBeNull();
    const pending = session.sendTurn("hello");
    notify("sid-context", "usage_update", 12_345, 128_000);
    const liveReading = adapter.readContextUsage(read);
    notify("sid-context", "context_usage", 8_000, 64_000);
    notify("other-session", "usage_update", 20_000, 128_000);
    notify("sid-context", "usage_update", 20_000, 0);
    expect(await liveReading).toEqual({ tokens: 12_345, window: 128_000, lastCompaction: null });
    const events: RuntimeEvent[] = [];
    for await (const event of pending) events.push(event);
    expect(events.filter((event) => event.type === "usage")).toEqual([]);
    expect(events).toContainEqual({
      type: "turn_complete",
      stopReason: "end_turn",
      finalText: "",
    });
    await session.close();
    expect(await adapter.readContextUsage(read)).toEqual({ tokens: 8_000, window: 64_000, lastCompaction: null });
    expect(await adapter.readContextUsage({ ...read, externalSessionId: "other-session" })).toBeNull();
  });

  // Verified against a live `dsh --profile acp` (DeepSeek Harness 0.3.0-rc.5, 2026-12-25):
  // - `session/prompt` responds with `{ stopReason: "end_turn" }` and NO `usage` field.
  // - Billing tokens are never exposed over ACP; only a `session/update` notification with
  //   `update: { sessionUpdate: "usage_update", used: <int>, size: <int> }` arrives after the
  //   final assistant message (`used` = context occupancy, `size` = context window).
  // - Raw usage inside the DSH durable transcript (assistant/message.data.usage) uses
  //   `{ inputTokens, outputTokens, totalTokens, cacheReadTokens }` where
  //   `totalTokens === inputTokens + outputTokens + cacheReadTokens`, i.e. `inputTokens`
  //   is UNCACHED input and `cacheReadTokens` is reported separately (matches the
  //   `tokenUsage("dsh", …)` normalization that recombines them into cache-inclusive input).
  // - The `session/prompt` handler in dsh-acp/src/session.ts only ever returns `{ stopReason }`.
  it("emits no billing usage events because session/prompt does not carry usage (verified live)", async () => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { close: {} } } };
      if (method === "session/new") return { sessionId: "sid-no-usage", configOptions: sampleConfigOptions() };
      // Real DSH payload: the prompt response carries no usage field at all.
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });
    const adapter = new DshAdapter();
    const options = startOptions();
    const session = await adapter.createSession(options);
    const notify = (used: number, size: number) => {
      rpc.getNotification()!("session/update", {
        sessionId: "sid-no-usage",
        update: { sessionUpdate: "usage_update", used, size },
      });
    };
    const pending = session.sendTurn("Reply with exactly the single word: ok");
    // Real captured notification: {"sessionUpdate":"usage_update","used":9947,"size":1000000}
    notify(9_947, 1_000_000);
    const events: RuntimeEvent[] = [];
    for await (const event of pending) events.push(event);
    const promptCall = rpc.calls.find((call) => call.method === "session/prompt");
    expect(promptCall).toBeDefined();
    expect(events.filter((event) => event.type === "usage")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
    await session.close();
  });

  it("resumes via session/resume and applies model + reasoning_effort in order", async () => {
    let currentModel = FLASH_OFFICIAL;
    let currentEffort = "high";
    const rpc = installRpcMock((method, params) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/resume") {
        expect(params).toMatchObject({
          sessionId: "sid-1",
          cwd: process.cwd(),
          mcpServers: [],
        });
        return { configOptions: sampleConfigOptions(currentModel, currentEffort) };
      }
      if (method === "session/set_config_option") {
        if (params.configId === "model") currentModel = String(params.value);
        if (params.configId === "reasoning_effort") currentEffort = String(params.value);
        return { configOptions: sampleConfigOptions(currentModel, currentEffort) };
      }
      if (method === "session/prompt") {
        return {
          stopReason: "end_turn",
          usage: { prompt_tokens: 10, prompt_cache_hit_tokens: 6, prompt_cache_miss_tokens: 4, completion_tokens: 5 },
        };
      }
      return {};
    });

    const session = (await new DshAdapter().createSession(
      startOptions({
        resumeExternalSessionId: "sid-1",
        runtimeConfig: { model: PRO_OFFICIAL, reasoningEffort: "max" },
      })
    )) as AcpRuntimeSession;

    expect(session.externalSessionId).toBe("sid-1");
    expect(rpc.methods()).toEqual([
      "initialize",
      "session/resume",
      "session/set_config_option",
      "session/set_config_option",
    ]);
    expect(rpc.calls[2].params).toMatchObject({
      sessionId: "sid-1",
      configId: "model",
      value: PRO_OFFICIAL,
    });
    expect(rpc.calls[3].params).toMatchObject({
      sessionId: "sid-1",
      configId: "reasoning_effort",
      value: "max",
    });
    for (const call of rpc.calls.slice(0, 4)) {
      expect(call.timeoutMs).toBe(60_000);
    }
    expect(getCachedDshModels().map((model) => model.id)).toContain(PRO_OFFICIAL);

    const events = await collectEvents(session);
    expect(events).toContainEqual({ type: "session_ready", externalSessionId: "sid-1" });
    expect(events).toContainEqual({
      type: "runtime_notice",
      message: expect.stringMatching(/DeepSeek-V4-Pro.*max/),
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "usage",
        aggregated: true,
        usage: expect.objectContaining({ input: 10, output: 5, cached: 6, model: "deepseek-v4-pro" }),
      })
    );
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
  });

  it("creates a new session when resume explicitly reports the session is gone", async () => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/resume") {
        throw Object.assign(
          new Error("Invalid params: session is not resumable: sid-old"),
          { code: -32602 }
        );
      }
      if (method === "session/new") {
        return { sessionId: "sid-new", configOptions: sampleConfigOptions() };
      }
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });

    const session = await new DshAdapter().createSession(
      startOptions({ resumeExternalSessionId: "sid-old" })
    );
    expect(session.externalSessionId).toBe("sid-new");
    expect(rpc.methods()).toEqual(["initialize", "session/resume", "session/new"]);
    const events = await collectEvents(session);
    expect(events).toContainEqual({
      type: "runtime_notice",
      message: expect.stringContaining("新建"),
    });
  });

  it("reports a cwd mismatch on resume instead of creating a new session", async () => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/resume") {
        throw Object.assign(
          new Error("Invalid params: session cwd does not match: D:\\Desktop"),
          { code: -32602 }
        );
      }
      return {};
    });

    await expect(
      new DshAdapter().createSession(startOptions({ resumeExternalSessionId: "sid-old" }))
    ).rejects.toThrow(/工作目录.*不一致.*cwd does not match/);
    expect(rpc.methods()).toEqual(["initialize", "session/resume"]);
    expect(rpc.methods()).not.toContain("session/new");
    expect(rpc.methods()).not.toContain("session/close");
    expect(rpc.closeSpy).toHaveBeenCalledOnce();
  });

  it.each([
    "fetch failed: ECONNREFUSED",
    "provider not found",
    "unknown session state during reconnect",
    "session/load timed out",
  ])("surfaces transient resume failure (%s) without creating a new session", async (message) => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/resume") throw new Error(message);
      return {};
    });

    await expect(
      new DshAdapter().createSession(startOptions({ resumeExternalSessionId: "sid-old" }))
    ).rejects.toThrow(message);
    expect(rpc.methods()).toEqual(["initialize", "session/resume"]);
    expect(rpc.closeSpy).toHaveBeenCalledOnce();
  });

  it("rejects a saved model or reasoning effort that is not in the current catalog", async () => {
    const modelRpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-new", configOptions: sampleConfigOptions() };
      }
      return {};
    });
    await expect(
      new DshAdapter().createSession(
        startOptions({ runtimeConfig: { model: '["unknown","removed-model"]' } })
      )
    ).rejects.toThrow(/不在当前可用模型目录中.*DeepSeek-V4-Pro/);
    expect(modelRpc.methods()).toEqual(["initialize", "session/new", "session/close"]);

    vi.restoreAllMocks();
    const effortRpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-new", configOptions: sampleConfigOptions() };
      }
      return {};
    });
    await expect(
      new DshAdapter().createSession(
        startOptions({ runtimeConfig: { reasoningEffort: "medium" } })
      )
    ).rejects.toThrow(/推理强度「medium」不在当前可用选项中.*off、low、high、max/);
    expect(effortRpc.methods()).toEqual(["initialize", "session/new", "session/close"]);
  });

  it.each(["allow", "deny"] as const)(
    "ask-all forwards permission requests to the host and returns a one-shot %s",
    async (decision) => {
      const permissionParams = {
        toolCall: { kind: "execute", title: "npm test" },
        options: [
          { optionId: "allow_opt", kind: "allow_once" },
          { optionId: "reject_opt", kind: "reject_once" },
        ],
      };
      const rpc = installRpcMock(async (method) => {
        if (method === "initialize") {
          return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
        }
        if (method === "session/new") {
          return { sessionId: "sid-perm", configOptions: sampleConfigOptions() };
        }
        if (method === "session/prompt") {
          const handler = rpc.getServerRequest();
          permissionOutcome = Promise.resolve(
            handler?.(1, "session/request_permission", permissionParams)
          );
          await permissionOutcome;
          return { stopReason: "end_turn" };
        }
        return {};
      });
      let permissionOutcome: Promise<unknown> | undefined;
      const session = await new DshAdapter().createSession(startOptions());
      const events: RuntimeEvent[] = [];
      for await (const event of session.sendTurn("hello")) {
        events.push(event);
        if (event.type === "approval_request") {
          await session.resolveApproval(event.approvalId, decision);
        }
      }
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "approval_request",
          actionType: "command",
          summary: "npm test",
        })
      );
      await expect(permissionOutcome).resolves.toEqual({
        outcome: {
          outcome: "selected",
          optionId: decision === "allow" ? "allow_opt" : "reject_opt",
        },
      });
    }
  );

  it("full-auto auto-approves with a one-shot allow option without asking the host", async () => {
    const permissionParams = {
      toolCall: { kind: "execute", title: "npm test" },
      options: [
        { optionId: "allow_opt", kind: "allow_once" },
        { optionId: "reject_opt", kind: "reject_once" },
      ],
    };
    let permissionOutcome: Promise<unknown> | undefined;
    const mock = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/new") return { sessionId: "sid-full", configOptions: [] };
      if (method === "session/prompt") {
        permissionOutcome = Promise.resolve(
          mock.getServerRequest()?.(1, "session/request_permission", permissionParams)
        );
        return permissionOutcome.then(() => ({ stopReason: "end_turn" }));
      }
      return {};
    });
    const session = await new DshAdapter().createSession(
      startOptions({ approvalPolicy: "full-auto" })
    );
    const events = await collectEvents(session);
    expect(events.some((event) => event.type === "approval_request")).toBe(false);
    await expect(permissionOutcome).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow_opt" },
    });
  });

  it("closes via session/close before killing stdio, allowing a later process to resume", async () => {
    const rpc = installRpcMock((method, params) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/new") return { sessionId: "sid-keep", configOptions: [] };
      if (method === "session/resume") {
        expect(params.sessionId).toBe("sid-keep");
        return { configOptions: [] };
      }
      if (method === "session/close") {
        expect(params.sessionId).toBe("sid-keep");
        return {};
      }
      return {};
    });

    const first = await new DshAdapter().createSession(startOptions());
    expect(first.externalSessionId).toBe("sid-keep");
    await first.close();
    expect(rpc.calls.at(-1)?.method).toBe("session/close");
    expect(rpc.sequence.slice(-2)).toEqual(["request:session/close", "close"]);

    const before = rpc.calls.length;
    const resumed = await new DshAdapter().createSession(
      startOptions({ resumeExternalSessionId: "sid-keep" })
    );
    expect(resumed.externalSessionId).toBe("sid-keep");
    expect(rpc.methods().slice(before)).toEqual(["initialize", "session/resume"]);
  });

  it("keeps JSON-RPC working when DSH stdout contains non-JSON log lines", async () => {
    const script = `
      const readline = require("node:readline");
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
      console.log("DSH boot log: non JSON stdout");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log("initializing...");
          send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } });
        } else if (msg.method === "session/new") {
          console.log("creating session...");
          send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-pipe", configOptions: [] } });
        } else if (msg.method === "session/prompt") {
          console.log("prompt started (not json)");
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sid-pipe", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello from dsh" } } } });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        } else if (msg.method === "session/close") {
          console.log("closing session...");
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });
    `;
    const transport: ProcessTransport = {
      kind: "local",
      spawn(spec) {
        return spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          env: { ...process.env, ...spec.env },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        }) as unknown as SpawnedTransportProcess;
      },
    };
    const session = await new DshAdapter().createSession(
      startOptions({
        transport,
        runtimeConfig: { binary: process.execPath, args: ["-e", script] },
      })
    );
    expect(session.externalSessionId).toBe("sid-pipe");
    const events = await collectEvents(session);
    expect(events).toContainEqual({ type: "text_delta", text: "hello from dsh" });
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
    await session.close();
  });

  it.skipIf(process.platform === "linux")(
    "finds the official DeepSeek Harness desktop executable behind the dsh shim",
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-root-"));
      const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-desktop-shim-"));
      try {
        const desktopName =
          process.platform === "win32" ? "DeepSeek Harness.exe" : "DeepSeek Harness.app";
        const desktopPath = path.join(root, desktopName);
        if (process.platform === "win32") fs.writeFileSync(desktopPath, "");
        else fs.mkdirSync(desktopPath);
        const binDir = path.join(root, "resources", "runtime", "cli", "bin");
        fs.mkdirSync(binDir, { recursive: true });
        const bundledCmd = path.join(binDir, "dsh.cmd");
        fs.writeFileSync(bundledCmd, `@echo off\r\ncall "${bundledCmd}" %*\r\n`);
        const forwardingCmd = path.join(shimDir, "dsh.cmd");
        fs.writeFileSync(forwardingCmd, `@echo off\r\ncall "${bundledCmd}" %*\r\n`);
        expect(findDshDesktopExecutable({ binaryPath: forwardingCmd })).toBe(desktopPath);
        if (process.platform === "win32") {
          const posixShim = path.join(shimDir, "dsh");
          fs.writeFileSync(posixShim, '#!/bin/sh\nexec "$basedir/dsh.cmd" "$@"\n');
          expect(findDshDesktopExecutable({ binaryPath: posixShim })).toBe(desktopPath);
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(shimDir, { recursive: true, force: true });
      }
    }
  );

  it("advertises DSH capabilities without auto install or login", async () => {
    expect(RUNTIME_METADATA.dsh.capabilities).toMatchObject({
      interactive: true,
      supportedApprovalPolicies: ["ask-all", "full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: true,
      supportsSessionResume: true,
      supportsPlanUpdate: false,
      supportsHostApproval: true,
      turnAggregatedUsage: true,
      supportsPerRequestTps: false,
    });
  });
});

describe("DSH health-check model probing", () => {
  beforeEach(() => {
    clearDshModelsCache();
    vi.spyOn(processTools, "probeCliBinary").mockResolvedValue({
      version: "0.4.2",
      binaryPath: "dsh",
      rawStdout: "dsh 0.4.2",
    });
    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
  });

  afterEach(() => {
    clearDshModelsCache();
  });

  it.skipIf(process.platform !== "win32")(
    "discovers the CLI bundled with the desktop app from standard install locations",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-install-root-"));
      try {
        const installDir = path.join(root, "DeepSeek Harness");
        const cliDir = path.join(installDir, "resources", "runtime", "cli", "bin");
        fs.mkdirSync(cliDir, { recursive: true });
        const desktopExe = path.join(installDir, "DeepSeek Harness.exe");
        const bundledCmd = path.join(cliDir, "dsh.cmd");
        fs.writeFileSync(desktopExe, "");
        fs.writeFileSync(bundledCmd, "@echo off\r\n");
        vi.stubEnv("ProgramFiles", root);
        vi.stubEnv("ProgramFiles(x86)", root);
        vi.stubEnv("ProgramData", root);
        vi.stubEnv("LOCALAPPDATA", root);
        vi.stubEnv("APPDATA", root);

        expect(findDshDesktopExecutable()).toBe(desktopExe);
        const candidates = await discoverDshCliCandidates();
        expect(candidates).toContain(bundledCmd);

        // PATH has no `dsh`; only the bundled CLI answers the probe (with a quoted path).
        const probeSpy = vi.spyOn(processTools, "probeCliBinary").mockImplementation(async (bin) => {
          if (bin.replace(/^"|"$/g, "") === bundledCmd) {
            return { version: "0.4.2", binaryPath: `"${bundledCmd}"`, rawStdout: "dsh 0.4.2" };
          }
          throw new Error(`ENOENT: ${bin}`);
        });
        installProbeRpc((method) => {
          if (method === "initialize") return {};
          if (method === "session/new") return { sessionId: "sid-probe", configOptions: sampleConfigOptions() };
          return {};
        });

        const health = await new DshAdapter().checkHealth();
        expect(health.available).toBe(true);
        expect(health.binaryPath).toBe(bundledCmd);
        expect(probeSpy.mock.calls.some(([bin]) => bin === bundledCmd)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== "win32")(
    "finds a desktop install on a custom drive via the Windows uninstall registry",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-registry-root-"));
      try {
        const installDir = path.join(root, "Custom Drive Apps", "deepseek harness");
        const cliDir = path.join(installDir, "resources", "runtime", "cli", "bin");
        fs.mkdirSync(cliDir, { recursive: true });
        fs.writeFileSync(path.join(installDir, "DeepSeek Harness.exe"), "");
        const bundledCmd = path.join(cliDir, "dsh.cmd");
        fs.writeFileSync(bundledCmd, "@echo off\r\n");
        const emptyRoot = path.join(root, "empty");
        fs.mkdirSync(emptyRoot);
        vi.stubEnv("ProgramFiles", emptyRoot);
        vi.stubEnv("ProgramFiles(x86)", emptyRoot);
        vi.stubEnv("ProgramData", emptyRoot);
        vi.stubEnv("LOCALAPPDATA", emptyRoot);
        vi.stubEnv("APPDATA", emptyRoot);

        const regOutput = [
          "HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\dsh",
          "    DisplayName    REG_SZ    DeepSeek Harness",
          `    InstallLocation    REG_SZ    ${installDir}`,
          `    DisplayIcon    REG_SZ    ${path.join(installDir, "DeepSeek Harness.exe")},0`,
          "    UninstallString    REG_SZ    \"unused\"",
          "",
        ].join("\r\n");
        execFileState.impl = (bin, args, cb) => {
          if (bin === "reg") cb(null, regOutput, "");
          else if (args.includes("--help")) cb(null, PROBE_TEXT, "");
          else cb(new Error(`unexpected execFile call: ${bin}`));
        };
        vi.spyOn(processTools, "probeCliBinary").mockImplementation(async (bin) => {
          if (bin.replace(/^"|"$/g, "") === bundledCmd) {
            return { version: "0.4.2", binaryPath: bundledCmd, rawStdout: "dsh 0.4.2" };
          }
          throw new Error(`ENOENT: ${bin}`);
        });
        installProbeRpc((method) => {
          if (method === "initialize") return {};
          if (method === "session/new") return { sessionId: "sid-probe", configOptions: sampleConfigOptions() };
          return {};
        });

        const health = await new DshAdapter().checkHealth();
        expect(health.available).toBe(true);
        expect(health.binaryPath).toBe(bundledCmd);
      } finally {
        execFileState.impl = null;
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.skipIf(process.platform !== "win32")(
    "parses quoted UninstallString entries with switches and avoids double-probing dsh.cmd",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-uninstall-root-"));
      try {
        const installDir = path.join(root, "Custom Apps", "DeepSeek Harness");
        const cliDir = path.join(installDir, "resources", "runtime", "cli", "bin");
        fs.mkdirSync(cliDir, { recursive: true });
        const uninstaller = path.join(installDir, "Uninstall DeepSeek Harness.exe");
        fs.writeFileSync(uninstaller, "");
        const bundledCmd = path.join(cliDir, "dsh.cmd");
        fs.writeFileSync(bundledCmd, "@echo off\r\n");
        const emptyRoot = path.join(root, "empty");
        fs.mkdirSync(emptyRoot);
        vi.stubEnv("ProgramFiles", emptyRoot);
        vi.stubEnv("ProgramFiles(x86)", emptyRoot);
        vi.stubEnv("ProgramData", emptyRoot);
        vi.stubEnv("LOCALAPPDATA", emptyRoot);
        vi.stubEnv("APPDATA", emptyRoot);

        const regOutput = [
          "HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\dsh",
          "    DisplayName    REG_SZ    DeepSeek Harness",
          `    UninstallString    REG_SZ    "${uninstaller}" /currentuser`,
          "",
        ].join("\r\n");
        execFileState.impl = (bin, args, cb) => {
          if (bin === "reg") cb(null, regOutput, "");
          else if (args.includes("--help")) cb(null, PROBE_TEXT, "");
          else cb(new Error(`unexpected execFile call: ${bin}`));
        };
        const probeSpy = vi.spyOn(processTools, "probeCliBinary").mockImplementation(async (bin) => {
          if (bin.replace(/^"|"$/g, "") === bundledCmd) {
            return { version: "0.4.2", binaryPath: bundledCmd, rawStdout: "dsh 0.4.2" };
          }
          throw new Error(`ENOENT: ${bin}`);
        });
        installProbeRpc((method) => {
          if (method === "initialize") return {};
          if (method === "session/new") return { sessionId: "sid-probe", configOptions: sampleConfigOptions() };
          return {};
        });

        const health = await new DshAdapter().checkHealth();
        expect(health.available).toBe(true);
        expect(health.binaryPath).toBe(bundledCmd);
        expect(probeSpy.mock.calls.filter(([bin]) => bin === "dsh.cmd")).toHaveLength(1);
      } finally {
        execFileState.impl = null;
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  );

  function installProbeRpc(handler: (method: string) => unknown) {
    return vi
      .spyOn(StdioJsonRpcClient.prototype, "request")
      .mockImplementation(async (method: string) => handler(method) as never);
  }

  it("probes the model catalog via a throwaway ACP handshake when the cache is cold", async () => {
    const rpc = installProbeRpc((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: {} } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-probe", configOptions: sampleConfigOptions() };
      }
      return {};
    });

    const health = await new DshAdapter().checkHealth();
    expect(health.available).toBe(true);
    expect(health.models.map((model) => model.id)).toEqual([
      FLASH_OFFICIAL,
      PRO_OFFICIAL,
      '["deepseek-account","deepseek-flash"]',
      '["deepseek-account","deepseek-v4-pro"]',
    ]);
    expect(rpc.mock.calls.map((call) => call[0])).toEqual([
      "initialize",
      "session/new",
      "session/close",
    ]);
    expect(health.hint).toBeUndefined();

    // Second call within TTL must not spawn another probe.
    const again = await new DshAdapter().checkHealth();
    expect(again.models).toHaveLength(4);
    expect(rpc.mock.calls).toHaveLength(3);
  });

  it("reports an actionable hint instead of a generic login message when the probe fails", async () => {
    installProbeRpc((method) => {
      if (method === "initialize") return {};
      if (method === "session/new") throw new Error("Not logged in (401)");
      return {};
    });

    const health = await new DshAdapter().checkHealth();
    expect(health.available).toBe(true);
    expect(health.models).toHaveLength(0);
    expect(health.hint).toContain("模型目录不可用");
    expect(health.hint).toContain("Not logged in (401)");
    expect(health.hint).toContain("重新探测");
  });

  it("keeps a cached catalog on subsequent checks without re-probing within the TTL", async () => {
    const rpc = installProbeRpc((method) => {
      if (method === "initialize") return {};
      if (method === "session/new") {
        return { sessionId: "sid-probe", configOptions: sampleConfigOptions() };
      }
      return {};
    });

    await new DshAdapter().checkHealth();
    const callsAfterFirst = rpc.mock.calls.length;
    await new DshAdapter().checkHealth();
    expect(rpc.mock.calls.length).toBe(callsAfterFirst);
  });

  it("session creation still refreshes the cache from the live session handshake", async () => {
    installProbeRpc((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-live", configOptions: sampleConfigOptions(PRO_OFFICIAL) };
      }
      return {};
    });

    const session = await new DshAdapter().createSession(startOptions());
    expect(session.externalSessionId).toBe("sid-live");
    expect(getCachedDshModels().map((model) => model.id)).toContain(PRO_OFFICIAL);
  });

  it("skips Windows registry query when a fast candidate succeeds", async () => {
    let regCalled = false;
    execFileState.impl = (bin, _args, cb) => {
      if (bin === "reg") {
        regCalled = true;
        cb(new Error("should not query registry"));
        return;
      }
      cb(null, "", "");
    };
    try {
      vi.spyOn(processTools, "probeCliBinary").mockResolvedValue({
        version: "0.4.2",
        binaryPath: "dsh",
        rawStdout: "dsh 0.4.2",
      });
      vi.spyOn(processTools, "execCli").mockResolvedValue({ stdout: PROBE_TEXT, stderr: "" });
      installProbeRpc((method) => {
        if (method === "initialize") return {};
        if (method === "session/new") return { sessionId: "sid-fast", configOptions: sampleConfigOptions() };
        return {};
      });
      const health = await new DshAdapter().checkHealth();
      expect(health.available).toBe(true);
      expect(regCalled).toBe(false);
    } finally {
      execFileState.impl = null;
    }
  });

  it("retries --profile acp --help once on timeout and reports dshAcpTimeout if it still times out", async () => {
    let helpAttempts = 0;
    vi.spyOn(processTools, "probeCliBinary").mockResolvedValue({
      version: "0.4.2",
      binaryPath: "dsh",
      rawStdout: "dsh 0.4.2",
    });
    vi.spyOn(processTools, "execCli").mockImplementation(async (_bin, args) => {
      if (args.includes("--help")) {
        helpAttempts += 1;
        throw Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM" });
      }
      return { stdout: "", stderr: "" };
    });
    const health = await new DshAdapter().checkHealth();
    expect(health.available).toBe(false);
    expect(health.hintCode).toBe("runtime.hint.dshAcpTimeout");
    expect(helpAttempts).toBe(2);
  });

  it("reports dshProbeTimeout with binaryPath when an existing dsh binary times out on --version", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-dsh-timeout-"));
    try {
      const fakeBin = path.join(dir, process.platform === "win32" ? "dsh.cmd" : "dsh");
      fs.writeFileSync(fakeBin, "");
      vi.spyOn(processTools, "probeCliBinary").mockRejectedValue(
        Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM" })
      );
      const health = await new DshAdapter().checkHealth(fakeBin);
      expect(health.available).toBe(false);
      expect(health.binaryPath).toBe(fakeBin);
      expect(health.hintCode).toBe("runtime.hint.dshProbeTimeout");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DSH permission mode mapping", () => {
  it("maps full-auto to danger-full-access and ask-all to workspace-write", () => {
    expect(dshPermissionModeEnv("full-auto")).toEqual({ DSH_PERMISSION_MODE: "danger-full-access" });
    expect(dshPermissionModeEnv("ask-all")).toEqual({ DSH_PERMISSION_MODE: "workspace-write" });
  });

  it("passes DSH_PERMISSION_MODE to the dsh process env on session creation", async () => {
    clearDshModelsCache();
    execFileState.impl = null;
    const constructorEnvs: Array<Record<string, string> | undefined> = [];
    const OriginalClient = StdioJsonRpcClient;
    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(function (this: unknown) {});
    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(
      (async () => {
        return { sessionId: "sid-perm", configOptions: sampleConfigOptions() };
      }) as never
    );
    // Capture the env each client is constructed with.
    const origCtor = OriginalClient.prototype.onNotification;
    vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation(function (
      this: InstanceType<typeof OriginalClient> & { options?: { env?: Record<string, string> } },
      ...args: Parameters<typeof origCtor>
    ) {
      constructorEnvs.push((this as unknown as { options: { env?: Record<string, string> } }).options?.env);
      return origCtor.apply(this, args);
    });

    const session = await new DshAdapter().createSession(
      startOptions({ approvalPolicy: "full-auto" })
    );
    expect(session.externalSessionId).toBe("sid-perm");
    expect(constructorEnvs.some((env) => env?.DSH_PERMISSION_MODE === "danger-full-access")).toBe(
      true
    );
  });
});

describe("DSH stdio MCP command absolutization", () => {
  afterEach(() => {
    execFileState.impl = null;
    clearDshModelsCache();
  });

  function mockLocate(fakePath: string | null) {
    const locateCmd = process.platform === "win32" ? "where" : "which";
    execFileState.impl = (bin, _args, cb) => {
      if (bin === locateCmd) {
        if (fakePath === null) cb(new Error("not found"));
        else cb(null, `${fakePath}\n`, "");
        return;
      }
      cb(new Error(`unexpected execFile call: ${bin}`));
    };
  }

  it("resolves bare command names to absolute paths and keeps others untouched", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-path-"));
    const ext = process.platform === "win32" ? ".cmd" : "";
    const fakeName = `hao-mcp-fixture-${process.pid}`;
    const fakeBin = path.join(tmpDir, `${fakeName}${ext}`);
    fs.writeFileSync(fakeBin, "", { mode: 0o755 });
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    try {
      process.env.PATH = `${tmpDir}${path.delimiter}${prevPath ?? ""}`;
      if (process.platform === "win32") process.env.Path = process.env.PATH;
      const servers = [
        { name: "absolute", transport: "stdio" as const, command: "C:\\tools\\mcp.exe", args: [] },
        { name: "bare", transport: "stdio" as const, command: fakeName, args: ["-y", "foo"] },
        { name: "http", transport: "http" as const, url: "http://localhost:1" },
      ];
      const resolved = await absolutizeMcpCommands(servers);
      expect(resolved[0].command).toBe("C:\\tools\\mcp.exe");
      expect(resolved[1].command).toBe(fakeBin);
      expect(resolved[2].command).toBeUndefined();
    } finally {
      process.env.PATH = prevPath;
      if (process.platform === "win32") {
        if (prevWinPath === undefined) delete process.env.Path;
        else process.env.Path = prevWinPath;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the original command when PATH resolution fails", async () => {
    mockLocate(null);
    const servers = [{ name: "bare", transport: "stdio" as const, command: "missing-tool" }];
    const resolved = await absolutizeMcpCommands(servers);
    expect(resolved[0].command).toBe("missing-tool");
  });

  it("resolves bare MCP commands using the supplied runtime env without leaking cache across PATHs", async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-env-a-"));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-env-b-"));
    const ext = process.platform === "win32" ? ".cmd" : "";
    const fakeName = `hao-mcp-env-${process.pid}`;
    const binA = path.join(dirA, `${fakeName}${ext}`);
    const binB = path.join(dirB, `${fakeName}${ext}`);
    fs.writeFileSync(binA, "", { mode: 0o755 });
    fs.writeFileSync(binB, "", { mode: 0o755 });
    try {
      const servers = [{ name: "bare", transport: "stdio" as const, command: fakeName, args: ["-y", "foo"] }];
      const resolvedA = await absolutizeMcpCommands(servers, { PATH: dirA });
      const resolvedB = await absolutizeMcpCommands(servers, { PATH: dirB });
      expect(resolvedA[0].command).toBe(binA);
      expect(resolvedB[0].command).toBe(binB);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("createSession passes absolutized mcpServers to the ACP handshake", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mcp-session-"));
    const ext = process.platform === "win32" ? ".cmd" : "";
    const fakeName = `hao-mcp-sess-${process.pid}`;
    const fakeBin = path.join(tmpDir, `${fakeName}${ext}`);
    fs.writeFileSync(fakeBin, "", { mode: 0o755 });
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    try {
      process.env.PATH = `${tmpDir}${path.delimiter}${prevPath ?? ""}`;
      if (process.platform === "win32") process.env.Path = process.env.PATH;
      vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
      const rpc = installRpcMock((method) => {
        if (method === "initialize") {
          return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
        }
        if (method === "session/new") {
          return { sessionId: "sid-mcp", configOptions: sampleConfigOptions() };
        }
        return {};
      });

      const session = await new DshAdapter().createSession(
        startOptions({
          mcpServers: [
            { name: "bare", transport: "stdio", command: fakeName, args: ["-y", "foo"] },
          ],
        })
      );
      expect(session.externalSessionId).toBe("sid-mcp");
      const newCall = rpc.calls.find((call) => call.method === "session/new");
      expect(newCall?.params.mcpServers).toEqual([
        expect.objectContaining({ command: fakeBin }),
      ]);
    } finally {
      process.env.PATH = prevPath;
      if (process.platform === "win32") {
        if (prevWinPath === undefined) delete process.env.Path;
        else process.env.Path = prevWinPath;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("DSH context window inference and usage calibration", () => {
  it("infers 1M for DeepSeek V4/Flash models and 128K for legacy models when ACP omits contextWindow", () => {
    const parsed = parseAcpConfigOptions(
      [
        {
          id: "model",
          category: "model",
          currentValue: '["deepseek-official","deepseek-flash"]',
          options: [
            {
              group: "deepseek-official",
              name: "DeepSeek API",
              options: [
                { value: '["deepseek-official","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
                { value: '["deepseek-official","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
                { value: '["deepseek-official","deepseek-chat"]', name: "DeepSeek-V3" },
                { value: '["deepseek-official","custom-declared"]', name: "Custom", contextWindow: 512_000 },
              ],
            },
          ],
        },
      ],
      "dsh"
    );
    const byId = new Map(parsed.models.map((m) => [m.id, m.contextWindow]));
    expect(byId.get('["deepseek-official","deepseek-flash"]')).toBe(1_000_000);
    expect(byId.get('["deepseek-official","deepseek-v4-pro"]')).toBe(1_000_000);
    expect(byId.get('["deepseek-official","deepseek-chat"]')).toBe(128_000);
    expect(byId.get('["deepseek-official","custom-declared"]')).toBe(512_000);
  });

  it("reconciles generic 200K ACP catalog and usage_update windows for DeepSeek V4/Flash", async () => {
    const parsed = parseAcpConfigOptions(
      [
        {
          id: "model",
          category: "model",
          currentValue: "deepseekv4.1flash",
          options: [
            { value: "deepseekv4.1flash", name: "DeepSeek V4.1 Flash", contextWindow: 200_000 },
            { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
          ],
        },
      ],
      "dsh"
    );
    const byId = new Map(parsed.models.map((m) => [m.id, m.contextWindow]));
    expect(byId.get("deepseekv4.1flash")).toBe(1_000_000);
    expect(byId.get("claude-sonnet-4-6")).toBe(200_000);

    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-cal-200k", configOptions: sampleConfigOptions(FLASH_OFFICIAL) };
      }
      if (method === "session/prompt") {
        rpc.getNotification()?.("session/update", {
          sessionId: "sid-cal-200k",
          update: { sessionUpdate: "usage_update", used: 12_345, size: 200_000 },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });

    const adapter = new DshAdapter();
    const session = await adapter.createSession(startOptions());
    await collectEvents(session as AcpRuntimeSession, "ping");
    expect(await adapter.readContextUsage({ externalSessionId: "sid-cal-200k", cwd: startOptions().cwd })).toEqual({
      tokens: 12_345,
      window: 1_000_000,
      lastCompaction: null,
    });
    expect(getCachedDshModels().find((m) => m.id === FLASH_OFFICIAL)?.contextWindow).toBe(1_000_000);

    // Explicit non-default catalog window (512K) beats a stale generic 200K usage_update.
    const rpc2 = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return {
          sessionId: "sid-cal-512k",
          configOptions: [
            {
              id: "model",
              category: "model",
              currentValue: FLASH_OFFICIAL,
              options: [{ value: FLASH_OFFICIAL, name: "DeepSeek-V4.1-Flash", contextWindow: 512_000 }],
            },
          ],
        };
      }
      if (method === "session/prompt") {
        rpc2.getNotification()?.("session/update", {
          sessionId: "sid-cal-512k",
          update: { sessionUpdate: "usage_update", used: 10_000, size: 200_000 },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });
    const session2 = await adapter.createSession(startOptions());
    await collectEvents(session2 as AcpRuntimeSession, "ping");
    expect(await adapter.readContextUsage({ externalSessionId: "sid-cal-512k", cwd: startOptions().cwd })).toEqual({
      tokens: 10_000,
      window: 512_000,
      lastCompaction: null,
    });
  });

  it("calibrates cached DSH model contextWindow when usage_update reports a live window", async () => {
    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-cal", configOptions: sampleConfigOptions(FLASH_OFFICIAL) };
      }
      if (method === "session/prompt") {
        rpc.getNotification()?.("session/update", {
          sessionId: "sid-cal",
          update: { sessionUpdate: "usage_update", used: 12_345, size: 2_000_000 },
        });
        return { stopReason: "end_turn" };
      }
      return {};
    });

    const adapter = new DshAdapter();
    const session = await adapter.createSession(startOptions());
    await collectEvents(session as AcpRuntimeSession, "ping");
    const cached = getCachedDshModels().find((m) => m.id === FLASH_OFFICIAL);
    expect(cached?.contextWindow).toBe(2_000_000);
  });

  it("extracts deduplicated plan_update from ACP plan entries and todo_write tool calls", async () => {
    let turn = 0;
    const rpc = installRpcMock((method) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") {
        return { sessionId: "sid-plan", configOptions: sampleConfigOptions() };
      }
      if (method === "session/prompt") {
        turn++;
        const notify = (update: Record<string, unknown>) =>
          rpc.getNotification()?.("session/update", { sessionId: "sid-plan", update });
        if (turn === 1) {
          notify({
            sessionUpdate: "tool_call",
            toolCallId: "todo-1",
            name: "todo_write",
            title: "Updating task list",
            status: "running",
            rawInput: {
              todos: [
                { content: "  Inspect repo ", status: "completed" },
                { content: "Run checks", status: "in_progress" },
              ],
            },
          });
          // Duplicate completion snapshot should not emit a second plan_update.
          notify({
            sessionUpdate: "tool_call_update",
            toolCallId: "todo-1",
            status: "completed",
          });
          // Malformed non-empty plan entries must not clear the active plan.
          notify({
            sessionUpdate: "plan",
            entries: [null, { content: "   ", status: "pending" }],
          });
          // Native ACP plan update replaces steps.
          notify({
            sessionUpdate: "plan",
            entries: [
              { content: "Inspect repo", status: "completed" },
              { content: "Run checks", status: "completed" },
            ],
          });
          // Failed empty clear must not wipe the plan; successful clear does.
          notify({
            sessionUpdate: "tool_call",
            toolCallId: "todo-clear-fail",
            name: "todo_write",
            status: "failed",
            rawInput: { todos: [] },
          });
          notify({
            sessionUpdate: "tool_call",
            toolCallId: "todo-clear-ok",
            name: "todo_write",
            status: "running",
            rawInput: { todos: [] },
          });
          notify({
            sessionUpdate: "tool_call_update",
            toolCallId: "todo-clear-ok",
            status: "completed",
          });
        } else {
          // Dedup state resets across turns so an identical plan still surfaces.
          notify({
            sessionUpdate: "plan",
            entries: [{ content: "Follow-up step", status: "in_progress" }],
          });
        }
        return { stopReason: "end_turn" };
      }
      return {};
    });

    const adapter = new DshAdapter();
    const session = (await adapter.createSession(startOptions())) as AcpRuntimeSession;
    const firstTurn = await collectEvents(session, "plan");
    expect(firstTurn.filter((e) => e.type === "plan_update").map((e) => e.steps)).toEqual([
      [
        { title: "Inspect repo", status: "completed" },
        { title: "Run checks", status: "in_progress" },
      ],
      [
        { title: "Inspect repo", status: "completed" },
        { title: "Run checks", status: "completed" },
      ],
      [],
    ]);
    const secondTurn = await collectEvents(session, "next");
    expect(secondTurn.filter((e) => e.type === "plan_update").map((e) => e.steps)).toEqual([
      [{ title: "Follow-up step", status: "in_progress" }],
    ]);
    await session.close();
  });

  it("sends staticSystemPrompt only on initial turn and keeps resumed/subsequent ACP turns clean", async () => {
    const prompts: string[] = [];
    installRpcMock((method, params) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      }
      if (method === "session/new") return { sessionId: "acp-fresh" };
      if (method === "session/resume") return { sessionId: String(params.sessionId) };
      if (method === "session/prompt") {
        const list = params.prompt as Array<{ text?: string }>;
        prompts.push(String(list?.[0]?.text ?? ""));
        return { stopReason: "end_turn" };
      }
      return {};
    });

    const adapter = new DshAdapter();
    const fresh = (await adapter.createSession(
      startOptions({
        systemPrompt: "STATIC\n\nDYN1",
        staticSystemPrompt: "STATIC",
        dynamicSystemPrompt: "DYN1",
      })
    )) as AcpRuntimeSession;
    await collectEvents(fresh, "turn one");
    await collectEvents(fresh, "turn two");
    await fresh.close();

    const resumed = (await adapter.createSession(
      startOptions({
        resumeExternalSessionId: "acp-fresh",
        systemPrompt: "STATIC",
        staticSystemPrompt: "STATIC",
        dynamicSystemPrompt: "",
      })
    )) as AcpRuntimeSession;
    await collectEvents(resumed, "turn three");
    await resumed.close();

    expect(prompts).toEqual([
      "STATIC\n\nDYN1\n\n---\n\nturn one",
      "DYN1\n\n---\n\nturn two",
      "turn three",
    ]);
  });
});
