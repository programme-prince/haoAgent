import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INTERACTIVE_RUNTIME_TYPES,
  InteractiveRuntimeTypeSchema,
  RUNTIME_METADATA,
  RuntimeTypeSchema,
  isTurnAggregatedUsageRuntime,
  normalizeRuntimeApprovalPolicy,
  sideChatEngine,
  supportsRuntimeApprovalPolicy,
  supportsRuntimeNativeContext,
  supportsRuntimePerRequestTps,
  supportsRuntimeReviewOnly,
  type RuntimeEvent,
} from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { extractCodexFilePatch } from "./adapters/codex-app.js";
import { OpenCodeAdapter, OpenCodeServerSession } from "./adapters/opencode.js";
import * as catalog from "./adapters/opencode/catalog.js";
import * as auth from "./auth-status.js";
import * as processTools from "./shared/process.js";
import { StdioJsonRpcClient } from "./jsonrpc/stdio-client.js";
import { RuntimeManager } from "./manager.js";
import { RequestClock, requestUsage } from "./request-timing.js";
import { classifyApprovalActionType } from "./shared/approval.js";
import { TodoPlanTracker, extractTodoPlanSteps } from "./shared/plan-extract.js";

afterEach(() => vi.restoreAllMocks());

describe("Cross-engine runtime capability contracts", () => {
  it("registers every RuntimeTypeSchema adapter with matching metadata and capabilities", () => {
    const manager = new RuntimeManager();
    for (const type of RuntimeTypeSchema.options) {
      const adapter = manager.getAdapter(type);
      const meta = RUNTIME_METADATA[type];
      expect(meta, `Missing RUNTIME_METADATA for ${type}`).toBeDefined();
      expect(adapter.type).toBe(type);
      expect(adapter.capabilities).toEqual(meta.capabilities);
      expect(manager.getCapabilities(type)).toEqual(meta.capabilities);

      // Native context capability must stay strictly aligned with adapter.readContextUsage implementation.
      expect(typeof adapter.readContextUsage === "function").toBe(
        meta.capabilities.supportsNativeContextUsage
      );
      expect(supportsRuntimeNativeContext(type)).toBe(meta.capabilities.supportsNativeContextUsage);
      expect(supportsRuntimeReviewOnly(type)).toBe(meta.capabilities.supportsReviewOnly);
      expect(isTurnAggregatedUsageRuntime(type)).toBe(meta.capabilities.turnAggregatedUsage);
      expect(supportsRuntimePerRequestTps(type)).toBe(meta.capabilities.supportsPerRequestTps);
    }

    // Interactive runtime list must match InteractiveRuntimeTypeSchema exactly.
    expect([...INTERACTIVE_RUNTIME_TYPES].sort()).toEqual(
      [...InteractiveRuntimeTypeSchema.options].sort()
    );
  });

  it("uses registered capabilities across health paths and invalidates stale probes", async () => {
    const manager = new RuntimeManager();
    for (const type of RuntimeTypeSchema.options) {
      const adapter = manager.getAdapter(type);
      const capabilities = { ...adapter.capabilities, interactive: !adapter.capabilities.interactive };
      vi.spyOn(adapter, "checkHealth").mockResolvedValue({ type, available: true, capabilities });
      expect((await manager.checkHealth(type)).capabilities).toBe(adapter.capabilities);
    }
    const all = await manager.checkAllHealth(undefined, { checkUpdates: false });
    for (const info of all) expect(info.capabilities).toBe(manager.getCapabilities(info.type));
    const old = manager.getAdapter("mock");
    const late = manager.checkHealth("mock");
    manager.register({
      type: old.type, capabilities: RUNTIME_METADATA.acp.capabilities,
      checkHealth: old.checkHealth, createSession: old.createSession,
    });
    await late;
    expect(manager.getCachedHealth().map(info => info.type)).not.toContain("mock");
    expect((await manager.checkHealth("mock")).capabilities).toBe(manager.getCapabilities("mock"));
  });

  it("skips OpenCode model and auth probes when the CLI version probe fails", async () => {
    vi.spyOn(processTools, "probeCliBinary").mockRejectedValue(new Error("missing CLI"));
    const models = vi.spyOn(catalog, "discoverOpenCodeModels").mockResolvedValue([]);
    const credentials = vi.spyOn(auth, "probeOpenCodeAuthStatus").mockResolvedValue({ authStatus: "unknown" });
    expect((await new OpenCodeAdapter().checkHealth()).available).toBe(false);
    expect(models).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
  });

  it("enforces consistent approval policy normalization and side-chat routing across all engines", () => {
    for (const type of RuntimeTypeSchema.options) {
      const caps = RUNTIME_METADATA[type].capabilities;
      const fallback = caps.supportedApprovalPolicies[0] ?? "ask-all";
      for (const policy of ["ask-all", "auto-safe", "full-auto"] as const) {
        const supported = caps.supportedApprovalPolicies.includes(policy);
        expect(supportsRuntimeApprovalPolicy(type, policy)).toBe(supported);
        expect(normalizeRuntimeApprovalPolicy(policy, type)).toBe(supported ? policy : fallback);
      }
      expect(sideChatEngine(type)).toBe(caps.supportsReviewOnly ? type : "claude-sdk");
    }

    // Pi always auto-executes (no host approval path), so it only advertises full-auto.
    expect(RUNTIME_METADATA.pi.capabilities.supportedApprovalPolicies).toEqual(["full-auto"]);
    expect(normalizeRuntimeApprovalPolicy("ask-all", "pi")).toBe("full-auto");
    expect(normalizeRuntimeApprovalPolicy("auto-safe", "pi")).toBe("full-auto");
    expect(normalizeRuntimeApprovalPolicy("full-auto", "pi")).toBe("full-auto");
    // Runtimes that only support ask-all still fall back to ask-all; unknown types keep the legacy fallback.
    expect(normalizeRuntimeApprovalPolicy("full-auto", "acp")).toBe("ask-all");
    expect(normalizeRuntimeApprovalPolicy("full-auto", "unknown-runtime")).toBe("ask-all");
    expect(normalizeRuntimeApprovalPolicy("full-auto")).toBe("full-auto");
    expect(supportsRuntimeApprovalPolicy("unknown-runtime", "ask-all")).toBe(true);
    expect(supportsRuntimeApprovalPolicy("unknown-runtime", "full-auto")).toBe(false);

    // Turn-aggregated engines must be flagged consistently so >200K tier pricing is never misapplied.
    expect(isTurnAggregatedUsageRuntime("claude-sdk")).toBe(true);
    expect(isTurnAggregatedUsageRuntime("antigravity")).toBe(true);
    expect(isTurnAggregatedUsageRuntime("acp")).toBe(true);
    expect(isTurnAggregatedUsageRuntime("codex-app")).toBe(false);
    expect(isTurnAggregatedUsageRuntime("opencode")).toBe(false);
    expect(isTurnAggregatedUsageRuntime("pi")).toBe(false);

    // Per-request TPS eligibility must stay typed on RUNTIME_METADATA rather than hardcoded.
    expect(supportsRuntimePerRequestTps("claude-sdk")).toBe(true);
    expect(supportsRuntimePerRequestTps("codex-app")).toBe(true);
    expect(supportsRuntimePerRequestTps("opencode")).toBe(true);
    expect(supportsRuntimePerRequestTps("pi")).toBe(true);
    expect(supportsRuntimePerRequestTps("antigravity")).toBe(true);
    expect(supportsRuntimePerRequestTps("acp")).toBe(false);
    expect(supportsRuntimePerRequestTps("pty")).toBe(false);
    expect(supportsRuntimePerRequestTps("mock")).toBe(false);
  });

  it("enforces RequestClock monotonicity, 100ms noise floor, reset, and requestUsage pairing", () => {
    const clock = new RequestClock();
    expect(clock.duration()).toBeUndefined();
    clock.delta(1000);
    expect(clock.duration()).toBeUndefined();
    clock.delta(1099);
    expect(clock.duration()).toBeUndefined(); // < 100ms noise floor
    clock.delta(1250);
    expect(clock.duration()).toBe(250);
    expect(clock.duration(1500)).toBe(500);
    expect(clock.duration(1200)).toBeUndefined(); // end < last rejected
    clock.reset();
    expect(clock.duration()).toBeUndefined();

    expect(requestUsage("req-1", { input: 10, output: 20, cached: null }, 250)).toEqual({
      type: "usage",
      key: "req-1",
      usage: { input: 10, output: 20, cached: null },
      requests: [{ id: "req-1", usage: { input: 10, output: 20, cached: null }, genMs: 250 }],
    });
  });
});

describe("Shared plan extraction & approval classification", () => {
  it("extracts stateless TodoWrite and tracks incremental TaskCreate/TaskUpdate", () => {
    expect(
      extractTodoPlanSteps("TodoWrite", {
        todos: [
          { content: "Inspect adapters", status: "completed" },
          { content: "Add contract tests", status: "in_progress" },
        ],
      })
    ).toEqual([
      { title: "Inspect adapters", status: "completed" },
      { title: "Add contract tests", status: "in_progress" },
    ]);

    const tracker = new TodoPlanTracker();
    expect(extractTodoPlanSteps("TodoWrite", { todos: [] })).toEqual([]);
    expect(extractTodoPlanSteps("TodoWrite", { todos: [{}] })).toBeUndefined();
    tracker.onToolUse("c1", "TaskCreate", { subject: "Step A" });
    expect(tracker.onToolResult("c1", { task: { id: "t-100" } })).toEqual([
      { title: "Step A", status: "pending" },
    ]);
    tracker.onToolUse("c2", "TaskCreate", { subject: "Step B" });
    expect(tracker.onToolResult("c2", "Task #t-200 created successfully")).toEqual([
      { title: "Step A", status: "pending" },
      { title: "Step B", status: "pending" },
    ]);
    tracker.onToolUse("c3", "TaskUpdate", { taskId: "t-100", status: "completed" });
    expect(tracker.onToolResult("c3", "ok")).toEqual([
      { title: "Step A", status: "completed" },
      { title: "Step B", status: "pending" },
    ]);
    tracker.onToolUse("c4", "TaskUpdate", { taskId: "t-200", status: "deleted" });
    expect(tracker.onToolResult("c4", "ok")).toEqual([
      { title: "Step A", status: "completed" },
    ]);
  });

  it("keeps numeric real IDs distinct from missing IDs and ignores duplicate creates", () => {
    const tracker = new TodoPlanTracker();
    tracker.onToolUse("a", "TaskCreate", { subject: "A" });
    tracker.onToolResult("a", { taskId: "2" });
    tracker.onToolUse("b", "TaskCreate", { subject: "B" });
    tracker.onToolResult("b", "Task created successfully");
    tracker.onToolUse("b2", "TaskCreate", { subject: "B2" });
    tracker.onToolResult("b2", "Task created successfully");
    tracker.onToolUse("c", "TaskCreate", { subject: "duplicate" });
    expect(tracker.onToolResult("c", { id: "2" })).toBeUndefined();
    tracker.onToolUse("d", "TaskUpdate", { taskId: "2", status: "completed" });
    expect(tracker.onToolResult("d", "ok")).toEqual([
      { title: "A", status: "completed" },
      { title: "B", status: "pending" },
      { title: "B2", status: "pending" },
    ]);
    tracker.onToolUse("num-create", "TaskCreate", { subject: "Numeric ID step" });
    expect(tracker.onToolResult("num-create", { task: { id: 9 } })).toEqual([
      { title: "A", status: "completed" },
      { title: "B", status: "pending" },
      { title: "B2", status: "pending" },
      { title: "Numeric ID step", status: "pending" },
    ]);
    tracker.onToolUse("num-update", "TaskUpdate", { taskId: 9, status: "in_progress" });
    expect(tracker.onToolResult("num-update", "ok")).toEqual([
      { title: "A", status: "completed" },
      { title: "B", status: "pending" },
      { title: "B2", status: "pending" },
      { title: "Numeric ID step", status: "in_progress" },
    ]);
  });

  it("classifies approval actions consistently across tools and ACP kinds", () => {
    expect(classifyApprovalActionType("execute", "Run tests")).toBe("command");
    expect(classifyApprovalActionType("bash")).toBe("command");
    expect(classifyApprovalActionType("edit", "src/app.ts")).toBe("file_write");
    expect(classifyApprovalActionType("mcp__hub__list_tasks")).toBe("mcp_tool");
    expect(classifyApprovalActionType("read", "README.md")).toBe("other");
  });

  it("extracts Codex single-file filePatch while preserving multi-file/delete changes on args", () => {
    const updated = extractCodexFilePatch({
      type: "fileChange",
      changes: [
        {
          path: "src/app.ts",
          kind: "update",
          diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n",
        },
      ],
    });
    expect(updated).toEqual({
      path: "src/app.ts",
      kind: "update",
      lines: ["@@ -1,2 +1,2 @@", "-old", "+new"],
    });

    const created = extractCodexFilePatch({
      type: "fileChange",
      changes: [{ path: "src/new.ts", kind: { type: "add" }, diff: "export const a = 1;\n" }],
    });
    expect(created).toEqual({
      path: "src/new.ts",
      kind: "create",
      lines: ["+export const a = 1;"],
    });
    for (const diff of ["++i;\n", "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+++i;\n"]) {
      const patch = extractCodexFilePatch({ type: "fileChange", changes: [{ path: "new.ts", kind: "add", diff }] });
      expect(patch?.lines.at(-1)).toBe("+++i;");
    }

    expect(
      extractCodexFilePatch({
        type: "fileChange",
        changes: [
          { path: "a.ts", kind: "update", diff: "@@ -1 +1 @@\n-1\n+2" },
          { path: "b.ts", kind: "update", diff: "@@ -1 +1 @@\n-3\n+4" },
        ],
      })
    ).toBeUndefined();

    expect(
      extractCodexFilePatch({
        type: "fileChange",
        changes: [{ path: "old.ts", kind: "delete", diff: "-gone" }],
      })
    ).toBeUndefined();
  });
});

describe("ACP adapter resume, permission classification & aggregated usage", () => {
  it("resumes via session/load when supported, classifies permission actions, and marks usage aggregated", async () => {
    let serverReqHandler!: Parameters<StdioJsonRpcClient["onServerRequest"]>[0];
    const methods: string[] = [];

    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "onServerRequest").mockImplementation((cb) => {
      serverReqHandler = cb;
    });
    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method) => {
      methods.push(method);
      if (method === "initialize") return { agentCapabilities: { loadSession: true } };
      if (method === "session/load") return { sessionId: "acp_resumed_1" };
      if (method === "session/prompt") {
        // Trigger a permission request mid-turn
        const permPromise = serverReqHandler(1, "session/request_permission", {
          toolCall: { kind: "execute", title: "npm test" },
        });
        await Promise.resolve();
        // Auto-resolved by test consumer below
        await permPromise;
        return { stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 300 } };
      }
      return {};
    });

    const session = await new AcpAdapter().createSession({
      botId: "bot",
      botName: "bot",
      channelId: "ch",
      cwd: process.cwd(),
      systemPrompt: "sys",
      mcpServers: [],
      resumeExternalSessionId: "acp_resumed_1",
      runtimeConfig: {},
      approvalPolicy: "ask-all",
    });

    expect(methods).toEqual(["initialize", "session/load"]);
    expect(session.externalSessionId).toBe("acp_resumed_1");

    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("hello")) {
      events.push(ev);
      if (ev.type === "approval_request") {
        await session.resolveApproval(ev.approvalId, "allow");
      }
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "approval_request",
        actionType: "command",
        summary: "npm test",
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "usage",
        aggregated: true,
        usage: expect.objectContaining({ input: 1200, output: 300 }),
      })
    );
  });

  it.each([
    { load: true, error: new Error("session not found") },
    { load: true, error: Object.assign(new Error("unknown RPC"), { code: -32601 }) },
    { load: false, error: new Error("must not load") },
  ])("creates a replacement with notice for missing or unsupported sessions ($load, $error)", async ({ load, error }) => {
    const methods: string[] = [];
    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    vi.spyOn(StdioJsonRpcClient.prototype, "onNotification").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "onServerRequest").mockImplementation(() => {});
    vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (method, _, timeout) => {
      methods.push(method);
      if (method !== "session/prompt") expect(timeout).toBe(15000);
      if (method === "initialize") return { agentCapabilities: { loadSession: load } };
      if (method === "session/load") throw error;
      if (method === "session/new") return { sessionId: "acp_fresh_2" };
      return {};
    });

    const session = await new AcpAdapter().createSession({
      botId: "bot",
      botName: "bot",
      channelId: "ch",
      cwd: process.cwd(),
      systemPrompt: "",
      mcpServers: [],
      resumeExternalSessionId: "acp_stale",
      runtimeConfig: {},
      approvalPolicy: "ask-all",
    });

    expect(methods).toEqual(load ? ["initialize", "session/load", "session/new"] : ["initialize", "session/new"]);
    expect(session.externalSessionId).toBe("acp_fresh_2");
    const events: RuntimeEvent[] = [];
    for await (const ev of session.sendTurn("hello")) events.push(ev);
    expect(events).toContainEqual({ type: "runtime_notice", message: expect.stringContaining("新建") });
  });

  it.each([
    ["initialize", "connection refused"],
    ["session/load", "temporary failure"],
    ["session/load", "session/load timed out"],
    ["session/load", "provider not found"],
    ["session/load", "unknown session state during reconnect"],
    ["session/new", "unavailable"],
  ])("surfaces %s failure (%s) and closes the client without retrying", async (method, message) => {
    vi.spyOn(StdioJsonRpcClient.prototype, "start").mockImplementation(() => {});
    const close = vi.spyOn(StdioJsonRpcClient.prototype, "close").mockResolvedValue();
    const rpc = vi.spyOn(StdioJsonRpcClient.prototype, "request").mockImplementation(async (name) => {
      if (name === method) throw new Error(message);
      if (name === "initialize") return { agentCapabilities: { loadSession: true } };
      return {};
    });
    const resumeExternalSessionId = method === "session/new" ? undefined : "original";
    await expect(new AcpAdapter().createSession({
      botId: "bot", botName: "bot", channelId: "ch", cwd: process.cwd(), systemPrompt: "",
      mcpServers: [], runtimeConfig: {}, approvalPolicy: "ask-all", resumeExternalSessionId,
    })).rejects.toThrow(message);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(
      method === "initialize" ? ["initialize"] : ["initialize", method]
    );
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("OpenCode quota notice error normalization", () => {
  const notice = "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";
  async function replay(delta: string, error?: Record<string, unknown>) {
    const stream: { response?: http.ServerResponse } = {};
    const server = http.createServer((req, res) => {
      if (req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
        res.write(": connected\n\n");
        stream.response = res;
        return;
      }
      if (req.method === "POST" && req.url === "/api/session") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { id: "ses_quota_1" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/session/ses_quota_1/diff") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/session/ses_quota_1/prompt") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => {
          stream.response?.write(
            `event: session.text.delta\ndata: ${JSON.stringify({
              type: "session.text.delta",
              data: {
                sessionID: "ses_quota_1",
                delta,
              },
            })}\n\n`
          );
          const type = error ? "session.execution.failed" : "session.execution.succeeded";
          stream.response?.write(
            `event: ${type}\ndata: ${JSON.stringify({
              type,
              data: { sessionID: "ses_quota_1", error },
            })}\n\n`
          );
        }, 10);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const session = new OpenCodeServerSession(
      {
        botId: "bot",
        botName: "bot",
        channelId: "ch",
        cwd: process.cwd(),
        systemPrompt: "",
        mcpServers: [],
        runtimeConfig: {},
        approvalPolicy: "ask-all",
      },
      { baseUrl: `http://127.0.0.1:${port}`, authHeader: "Basic test", close() {} }
    );

    try {
      await session.init();
      const events: RuntimeEvent[] = [];
      for await (const ev of session.sendTurn("hi")) events.push(ev);
      return events;
    } finally {
      await session.close();
      stream.response?.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it("converts the entire free usage limit notice into an error event", async () => {
    for (const delta of [notice, "  " + notice.toUpperCase() + "\n"]) {
      const events = await replay(delta);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "error",
          code: "OPENCODE_QUOTA_ERROR",
          message: expect.stringContaining("额度"),
        })
      );
      expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "error" });
    }
  });

  it("preserves a short answer that quotes and explains the free usage notice", async () => {
    const answer = notice + " 这句话是提示你可以更换模型。";
    const events = await replay(answer);
    expect(events.filter(e => e.type === "error")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn", finalText: answer });
  });

  it("prefers native failure details over the assistant text", async () => {
    const quota = await replay("partial answer", { code: "insufficient_quota" });
    expect(quota.filter(e => e.type === "error")).toMatchObject([{ code: "OPENCODE_QUOTA_ERROR" }]);
    const other = await replay(notice, { message: "provider offline" });
    expect(other.filter(e => e.type === "error")).toMatchObject([{ code: "OPENCODE_TURN_ERROR" }]);
  });
});
