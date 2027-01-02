import { describe, expect, it, vi } from "vitest";
import { UserHookRuleSchema } from "@haoagent/shared";
import {
  HUB_MCP_TOOLS,
  HUB_REMOTE_WORKSPACE_TOOLS,
  HUB_TOOL_DESCRIPTIONS_EN,
  HubMcpHandler,
  getHubMcpTools,
  getHubRemoteWorkspaceTools,
  type HubAgentLocale,
  type HubBackendBridge,
  type HubCallerContext,
} from "./index.js";

const HAN_RE = /[\u4e00-\u9fff]/;

function collectSchemaStructure(tool: {
  name: string;
  inputSchema: Record<string, unknown>;
}) {
  const props = (tool.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const strippedProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    const { description: _desc, ...rest } = v;
    strippedProps[k] = rest;
  }
  return {
    name: tool.name,
    type: tool.inputSchema.type,
    required: tool.inputSchema.required ?? [],
    properties: strippedProps,
  };
}

function makeBridge(getLocale: () => HubAgentLocale): HubBackendBridge {
  return {
    getAgentLocale: () => getLocale(),
    hasRemoteWorkspace: () => true,
    listBots: async () => [],
    getChannelContext: async () => [],
    listAccessibleChannels: async () => [],
    readChannelMessages: async () => [],
    searchConversations: async () => ({
      scope: "own_channels",
      queries: ["test"],
      totalFound: 0,
      hits: [],
    }),
    resetSession: async () => ({ reset: true }),
    sendToBot: async () => ({ sent: true }),
    dispatchSubsession: async () => ({ dispatched: true }),
    listAvailableModels: async () => "models",
    listAgentQuotas: async () => "quotas",
    reportSubsessionBlocker: async () => ({ ok: true }),
    waitSubsessions: async () => ({ ok: true }),
    listSubsessions: async () => ({ subsessions: [] }),
    cancelFormation: async () => ({ cancelled: true }),
    completeFormation: async () => ({ completed: true }),
    createFormation: async () => ({ formation_id: "fmt_mock" }),
    listFormations: async () => ({ formations: [] }),
    submitFormationReview: async () => ({ ok: true }),
    cancelDispatch: async () => ({ cancelled: true }),
    listActiveDispatches: async () => ({ dispatches: [] }),
    postToChannel: async () => ({ posted: true }),
    searchMemory: async () => [],
    saveMemory: async () => {
      throw new Error("unused");
    },
    forgetMemory: async () => ({ removed: false, candidates: [], message: "none" }),
    searchMemories: async () => [],
    searchExperiences: async () => [],
    listFacts: async () => [],
    listExperiences: async () => [],
    saveFact: async () => {
      throw new Error("unused");
    },
    requestPrivateMemory: async () => ({ ok: true }),
    editFact: async () => null,
    deleteFact: async () => null,
    saveExperience: async () => {
      throw new Error("unused");
    },
    deleteExperience: async () => false,
    createCandidate: async () => {
      throw new Error("unused");
    },
    listCandidates: async () => [],
    listMemoryHistory: async () => [],
    requestHumanInput: async () => ({ ok: true }),
    proposeAction: async (_ctx, input) => ({
      id: "off_1",
      kind: input.kind,
      title: input.title,
      summary: input.summary ?? "",
      payload: input.payload ?? {},
      channelId: "ch_1",
      botId: "bot_1",
      status: "pending",
      result: {},
      decisionNote: "",
      decidedAt: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
    sendArtifact: async () => ({ ok: true }),
    listItems: async () => [],
    getItem: async () => null,
    createItem: async () => {
      throw new Error("unused");
    },
    updateItem: async () => {
      throw new Error("unused");
    },
    commentItem: async () => {
      throw new Error("unused");
    },
    closeItem: async () => {
      throw new Error("unused");
    },
    listAutomations: async () => [],
    createAutomation: async () => {
      throw new Error("unused");
    },
    updateAutomation: async () => null,
    deleteAutomation: async () => ({ deleted: true }),
  };
}

const callerCtx: HubCallerContext = {
  botId: "bot_1",
  channelId: "ch_1",
  traceId: "trc_1",
  hopDepth: 0,
  issuedAt: Date.now(),
};

it("advertises dispatch.before on validate_hook and returns hook rule validation", async () => {
  const handler = new HubMcpHandler({
    ...makeBridge(() => "en-US"),
    validateHook: async (_ctx, rule) => {
      const parsed = UserHookRuleSchema.safeParse(rule);
      return parsed.success ? { ok: true, rule: parsed.data, riskLevel: "medium", warnings: [] } : { ok: false, error: "event" };
    },
  });
  const list = await handler.handleJsonRpc(callerCtx, { id: 1, method: "tools/list" }) as {
    result: { tools: typeof HUB_MCP_TOOLS };
  };
  expect(list.result.tools.find(tool => tool.name === "validate_hook")).toMatchObject({
    description: expect.stringContaining("dispatch.before"),
    inputSchema: { properties: { rule: { properties: { event: { enum: expect.arrayContaining(["dispatch.before"]) } } } } },
  });
  const validate = async (event: string) => {
    const result = await handler.handleJsonRpc(callerCtx, {
      id: 1, method: "tools/call", params: { name: "validate_hook", arguments: { rule: { event, command: "node" } } },
    }) as { result: { content: Array<{ text: string }> } };
    return JSON.parse(result.result.content[0].text);
  };
  await expect(validate("dispatch.before")).resolves.toMatchObject({ ok: true, rule: { event: "dispatch.before" } });
  await expect(validate("dispatch.invalid")).resolves.toEqual({ ok: false, error: "event" });
});

it.each(["send_to_bot", "dispatch_subsession"] as const)("reports a dispatch hook rejection from %s as a tool error", async name => {
  const denial = { code: "hooks.dispatchBlocked", status: "error", error: "Blocked by dispatch.before hook h1" };
  const handler = new HubMcpHandler({
    ...makeBridge(() => "en-US"),
    sendToBot: async () => denial,
    dispatchSubsession: async () => denial,
  });
  const argumentsForTool = name === "send_to_bot"
    ? { target_bot_id: "bot_2", message: "test" }
    : { title: "test", task: "test" };
  const result = await handler.handleJsonRpc(callerCtx, {
    id: 1, method: "tools/call", params: { name, arguments: argumentsForTool },
  });
  expect(result).toMatchObject({
    result: { isError: true, content: [{ type: "text", text: JSON.stringify(denial, null, 2) }] },
  });
});

describe("send_to_bot runtime/model override parameters", () => {
  it("maps runtime_type, model, reasoning_effort and approval_policy to camelCase bridge params", async () => {
    const sendToBot = vi.fn<HubBackendBridge["sendToBot"]>(async () => ({ status: "dispatched" }));
    const handler = new HubMcpHandler({ ...makeBridge(() => "zh-CN"), sendToBot });

    const result = await handler.handleJsonRpc(callerCtx, {
      id: 1,
      method: "tools/call",
      params: {
        name: "send_to_bot",
        arguments: {
          target_bot_id: "bot_2",
          message: "实现新特性",
          runtime_type: " claude-sdk ",
          model: " claude-sonnet-4-6 ",
          reasoning_effort: "high",
          approval_policy: "full-auto",
        },
      },
    }) as { result: { isError?: boolean; content: Array<{ text: string }> } };

    expect(result.result.isError).toBeUndefined();
    expect(sendToBot).toHaveBeenCalledTimes(1);
    expect(sendToBot.mock.calls[0]?.[1]).toMatchObject({
      targetBotId: "bot_2",
      message: "实现新特性",
      runtimeType: "claude-sdk",
      model: "claude-sonnet-4-6",
      reasoningEffort: "high",
      approvalPolicy: "full-auto",
    });
  });

  it("treats blank model as undefined and supports reasoning_effort aliases", async () => {
    const sendToBot = vi.fn<HubBackendBridge["sendToBot"]>(async () => ({ status: "dispatched" }));
    const handler = new HubMcpHandler({ ...makeBridge(() => "en-US"), sendToBot });

    await handler.handleJsonRpc(callerCtx, {
      id: 2,
      method: "tools/call",
      params: {
        name: "send_to_bot",
        arguments: { target_bot_id: "bot_2", message: "go", model: "   ", reasoning_effort: "extra_high" },
      },
    });

    expect(sendToBot.mock.calls[0]?.[1]).toMatchObject({
      model: undefined,
      reasoningEffort: "xhigh",
      runtimeType: undefined,
      approvalPolicy: undefined,
    });
  });

  it("rejects an unsupported runtime_type without calling bridge.sendToBot", async () => {
    const sendToBot = vi.fn<HubBackendBridge["sendToBot"]>(async () => ({ status: "dispatched" }));
    const handler = new HubMcpHandler({ ...makeBridge(() => "zh-CN"), sendToBot });

    const result = await handler.handleJsonRpc(callerCtx, {
      id: 3,
      method: "tools/call",
      params: {
        name: "send_to_bot",
        arguments: { target_bot_id: "bot_2", message: "go", runtime_type: "not-a-runtime" },
      },
    }) as { result: { isError?: boolean; content: Array<{ text: string }> } };

    expect(result.result.isError).toBe(true);
    expect(JSON.parse(result.result.content[0]!.text).error).toContain("不支持的 runtime_type");
    expect(sendToBot).not.toHaveBeenCalled();
  });
});

describe("report_task_progress", () => {
  const call = (handler: HubMcpHandler, args: unknown) => handler.handleJsonRpc(callerCtx, {
    id: 1,
    method: "tools/call",
    params: { name: "report_task_progress", arguments: args },
  });
  const step = { title: "Review", status: "pending" };

  it("advertises a bounded checklist scoped to the current turn", async () => {
    const handler = new HubMcpHandler(makeBridge(() => "en-US"));
    const response = await handler.handleJsonRpc(callerCtx, { id: 1, method: "tools/list" });
    expect(response).toMatchObject({ result: { tools: expect.arrayContaining([
      expect.objectContaining({
        name: "report_task_progress",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["steps"],
          properties: {
            steps: {
              type: "array", minItems: 1, maxItems: 30, description: expect.any(String),
              items: {
                type: "object",
                additionalProperties: false,
                required: ["title", "status"],
                properties: {
                  title: { type: "string", minLength: 1, maxLength: 200 },
                  status: { type: "string", minLength: 1 },
                },
              },
            },
          },
        },
      }),
    ]) } });
  });

  it.each([
    ["missing steps", {}],
    ["non-object arguments", []],
    ["non-array steps", { steps: "Review" }],
    ["empty steps", { steps: [] }],
    ["too many steps", { steps: Array(31).fill(step) }],
    ["non-object step", { steps: [null] }],
    ["missing title", { steps: [{ status: "pending" }] }],
    ["blank title", { steps: [{ ...step, title: " \t" }] }],
    ["long title", { steps: [{ ...step, title: "a".repeat(201) }] }],
    ["missing status", { steps: [{ title: "Review" }] }],
    ["non-string status", { steps: [{ ...step, status: 1 }] }],
    ["unknown status", { steps: [{ ...step, status: "unrecognized" }] }],
    ["self-selected channel", { steps: [step], channelId: "other" }],
    ["self-selected bot", { steps: [step], botId: "other" }],
    ["self-selected trace", { steps: [step], traceId: "other" }],
    ["extra step field", { steps: [{ ...step, id: "other" }] }],
  ])("rejects %s before invoking the bridge", async (_name, args) => {
    const reportTaskProgress = vi.fn<NonNullable<HubBackendBridge["reportTaskProgress"]>>();
    const handler = new HubMcpHandler({ ...makeBridge(() => "en-US"), reportTaskProgress });
    const response = await call(handler, args);
    expect(response).toMatchObject({ result: { isError: true } });
    expect(reportTaskProgress).not.toHaveBeenCalled();
  });

  it("normalizes statuses and forwards the authenticated caller context", async () => {
    const reportTaskProgress = vi.fn<NonNullable<HubBackendBridge["reportTaskProgress"]>>().mockResolvedValue({ ok: true });
    const handler = new HubMcpHandler({ ...makeBridge(() => "en-US"), reportTaskProgress });
    const titles = [" Review ", "Implement", "Test", "Commit", "Failed", "Unused", "Wrap up"];
    const statuses = ["pending", "inProgress", "IN-PROGRESS", "done", "failed", "cancelled", "completed"];
    const response = await call(handler, {
      steps: titles.map((title, index) => ({ title, status: statuses[index] })),
    });
    expect(reportTaskProgress).toHaveBeenCalledExactlyOnceWith(callerCtx, [
      { title: "Review", status: "pending" },
      { title: "Implement", status: "in_progress" },
      { title: "Test", status: "in_progress" },
      { title: "Commit", status: "completed" },
      { title: "Failed", status: "failed" },
      { title: "Unused", status: "skipped" },
      { title: "Wrap up", status: "completed" },
    ]);
    expect(response).toMatchObject({ result: { content: [{ text: JSON.stringify({ ok: true }, null, 2) }] } });
  });

  it.each([
    ["en-US", "This backend does not support task progress reporting."],
    ["zh-CN", "当前后端不支持任务进度上报。"],
  ] as const)("reports unsupported backends in %s", async (locale, error) => {
    const response = await call(new HubMcpHandler(makeBridge(() => locale)), { steps: [step] });
    expect(response).toMatchObject({ result: { isError: true, content: [{ text: JSON.stringify({ error }) }] } });
  });
});

describe("workspace file tools", () => {
  it("advertises silent focus=false defaults and forwards explicit focus", async () => {
    const openWorkspaceFile = vi.fn<NonNullable<HubBackendBridge["openWorkspaceFile"]>>().mockResolvedValue({ queued: true });
    const handler = new HubMcpHandler({ ...makeBridge(() => "en-US"), openWorkspaceFile });
    const list = await handler.handleJsonRpc(callerCtx, { id: 1, method: "tools/list" }) as { result: { tools: Array<{ name: string; inputSchema: { properties?: Record<string, { default?: unknown }> } }> } };
    expect(list.result.tools.find(tool => tool.name === "open_file")?.inputSchema.properties?.focus?.default).toBe(false);
    expect(list.result.tools.find(tool => tool.name === "file_diff")?.inputSchema.properties?.focus?.default).toBe(false);
    expect(list.result.tools.find(tool => tool.name === "open_changed_files")?.inputSchema.properties?.focus?.default).toBe(false);
    await handler.handleJsonRpc(callerCtx, { id: 2, method: "tools/call", params: { name: "open_file", arguments: { path: "src/app.ts" } } });
    expect(openWorkspaceFile).toHaveBeenCalledWith(callerCtx, expect.objectContaining({ action: "open", path: "src/app.ts", focus: false }));
    await handler.handleJsonRpc(callerCtx, { id: 3, method: "tools/call", params: { name: "file_diff", arguments: { path: "src/app.ts", focus: true } } });
    expect(openWorkspaceFile).toHaveBeenCalledWith(callerCtx, expect.objectContaining({ action: "diff", path: "src/app.ts", focus: true }));
    await handler.handleJsonRpc(callerCtx, { id: 4, method: "tools/call", params: { name: "open_changed_files", arguments: {} } });
    expect(openWorkspaceFile).toHaveBeenCalledWith(callerCtx, expect.objectContaining({ action: "changed", focus: false }));
  });
});

describe("Hub MCP bilingual tool definitions and outputs", () => {
  it("covers every Hub and remote tool in en-US with identical schemas and zero Han characters", () => {
    const zhTools = [...HUB_MCP_TOOLS, ...HUB_REMOTE_WORKSPACE_TOOLS];
    const enTools = [...getHubMcpTools("en-US"), ...getHubRemoteWorkspaceTools("en-US")];

    expect(enTools.length).toBe(zhTools.length);
    for (let i = 0; i < zhTools.length; i++) {
      const zh = zhTools[i]!;
      const en = enTools[i]!;
      expect(HUB_TOOL_DESCRIPTIONS_EN[zh.name], `missing EN description for ${zh.name}`).toBeDefined();
      expect(collectSchemaStructure(en)).toEqual(collectSchemaStructure(zh));
      expect(en.description, `Han leaked in EN description for ${en.name}`).not.toMatch(HAN_RE);
      const props = (en.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      for (const [propName, propVal] of Object.entries(props)) {
        if (typeof propVal.description === "string") {
          expect(
            propVal.description,
            `Han leaked in EN property description ${en.name}.${propName}`
          ).not.toMatch(HAN_RE);
        }
      }
    }
  });

  it("switches tools/list and tools/call output language dynamically via getAgentLocale", async () => {
    let locale: HubAgentLocale = "zh-CN";
    const handler = new HubMcpHandler(makeBridge(() => locale));

    const zhList = (await handler.handleJsonRpc(callerCtx, {
      id: 1,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string; description: string }> } };
    expect(zhList.result.tools.find((t) => t.name === "list_bots")?.description).toMatch(HAN_RE);

    const zhFacts = (await handler.handleJsonRpc(callerCtx, {
      id: 2,
      method: "tools/call",
      params: { name: "list_facts", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    expect(zhFacts.result.content[0]?.text).toBe("暂无长期事实。");

    locale = "en-US";
    const enList = (await handler.handleJsonRpc(callerCtx, {
      id: 3,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string; description: string }> } };
    expect(enList.result.tools.find((t) => t.name === "list_bots")?.description).not.toMatch(HAN_RE);

    const enFacts = (await handler.handleJsonRpc(callerCtx, {
      id: 4,
      method: "tools/call",
      params: { name: "list_facts", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    expect(enFacts.result.content[0]?.text).toBe("No long-term facts recorded.");

    const enSearch = (await handler.handleJsonRpc(callerCtx, {
      id: 5,
      method: "tools/call",
      params: { name: "search_conversations", arguments: { query: "school" } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(enSearch.result.content[0]?.text).not.toMatch(HAN_RE);
    expect(enSearch.result.content[0]?.text).toContain("Reference facts only");

    const enOffer = (await handler.handleJsonRpc(callerCtx, {
      id: 6,
      method: "tools/call",
      params: { name: "propose_action", arguments: { kind: "add_mcp_server", title: "Demo" } },
    })) as { result: { content: Array<{ text: string }> } };
    expect(enOffer.result.content[0]?.text).toContain("Pending confirmation card created");
    expect(enOffer.result.content[0]?.text).not.toMatch(HAN_RE);
  });

  it("validates control_desktop arguments and delegates to bridge", async () => {
    const calls: Array<{ action: string; delayMs?: number; force?: boolean; deferUntilIdle?: boolean }> = [];
    const bridge = {
      ...makeBridge(() => "en-US"),
      controlDesktop: async (
        _ctx: HubCallerContext,
        params: {
          action: "reload_ui" | "restart_app" | "status";
          delayMs?: number;
          force?: boolean;
          deferUntilIdle?: boolean;
        }
      ) => {
        calls.push(params);
        return { ok: true, action: params.action, message: "ok" };
      },
    };
    const handler = new HubMcpHandler(bridge);

    const invalidAction = (await handler.handleJsonRpc(callerCtx, {
      id: 1,
      method: "tools/call",
      params: { name: "control_desktop", arguments: { action: "reboot" } },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(invalidAction.result.isError).toBe(true);

    const invalidDelay = (await handler.handleJsonRpc(callerCtx, {
      id: 2,
      method: "tools/call",
      params: { name: "control_desktop", arguments: { action: "restart_app", delay_ms: "soon" } },
    })) as { result: { isError?: boolean } };
    expect(invalidDelay.result.isError).toBe(true);

    const invalidForce = (await handler.handleJsonRpc(callerCtx, {
      id: 3,
      method: "tools/call",
      params: { name: "control_desktop", arguments: { action: "restart_app", force: "yes" } },
    })) as { result: { isError?: boolean } };
    expect(invalidForce.result.isError).toBe(true);

    const invalidDefer = (await handler.handleJsonRpc(callerCtx, {
      id: 4,
      method: "tools/call",
      params: { name: "control_desktop", arguments: { action: "restart_app", defer_until_idle: "later" } },
    })) as { result: { isError?: boolean } };
    expect(invalidDefer.result.isError).toBe(true);

    const valid = (await handler.handleJsonRpc(callerCtx, {
      id: 5,
      method: "tools/call",
      params: {
        name: "control_desktop",
        arguments: { action: "restart_app", delay_ms: 1500, force: true, defer_until_idle: false },
      },
    })) as { result: { isError?: boolean } };
    expect(valid.result.isError).toBeFalsy();
    expect(calls).toEqual([{ action: "restart_app", delayMs: 1500, force: true, deferUntilIdle: false }]);

    const unavailableHandler = new HubMcpHandler(makeBridge(() => "en-US"));
    const unavailable = (await unavailableHandler.handleJsonRpc(callerCtx, {
      id: 6,
      method: "tools/call",
      params: { name: "control_desktop", arguments: { action: "status" } },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(unavailable.result.isError).toBe(true);
    expect(unavailable.result.content[0]?.text).toContain("unavailable");
  });

  it("registers browser_batch with bilingual descriptions and validates/forwards batch, scope, and Task Space args", async () => {
    const calls: Array<{ tabId?: string; payload: Record<string, unknown> }> = [];
    const bridge = makeBridge(() => "en-US");
    bridge.operateBrowser = async (_ctx, params) => {
      calls.push({ tabId: params.tabId, payload: params.payload as unknown as Record<string, unknown> });
      return { ok: true };
    };
    const handler = new HubMcpHandler(bridge);

    const listRes = (await handler.handleJsonRpc(callerCtx, {
      id: 1,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string; description: string }> } };
    const batchTool = listRes.result.tools.find((t) => t.name === "browser_batch");
    expect(batchTool).toBeDefined();
    expect(batchTool?.description).toContain("20 steps");

    // Rejects > 20 steps
    const tooMany = (await handler.handleJsonRpc(callerCtx, {
      id: 2,
      method: "tools/call",
      params: {
        name: "browser_batch",
        arguments: { steps: Array.from({ length: 21 }, () => ({ op: "wait", ms: 10 })) },
      },
    })) as { result: { isError?: boolean } };
    expect(tooMany.result.isError).toBe(true);

    // Valid batch forwards camelCase fields
    const okBatch = (await handler.handleJsonRpc(callerCtx, {
      id: 3,
      method: "tools/call",
      params: {
        name: "browser_batch",
        arguments: {
          space_id: "research",
          stop_on_error: true,
          final_snapshot: false,
          steps: [
            { op: "navigate", url: "https://example.com" },
            { op: "type", target: "@e1", text: "hi", press_key: "Enter" },
            { op: "snapshot", scope: "subtree", root: "@e2" },
          ],
        },
      },
    })) as { result: { isError?: boolean } };
    expect(okBatch.result.isError).toBeFalsy();
    expect(calls[0]?.payload).toMatchObject({
      action: "batch",
      spaceId: "research",
      stopOnError: true,
      finalSnapshot: false,
    });

    // browser_snapshot forwards scope & root; browser_tabs forwards finish & keep_tab_ids
    await handler.handleJsonRpc(callerCtx, {
      id: 4,
      method: "tools/call",
      params: { name: "browser_snapshot", arguments: { scope: "viewport", root: "@e5" } },
    });
    expect(calls[1]?.payload).toMatchObject({ action: "snapshot", scope: "viewport", root: "@e5" });

    await handler.handleJsonRpc(callerCtx, {
      id: 5,
      method: "tools/call",
      params: { name: "browser_batch", arguments: { steps: [{ op: "click", selector: "#search_icon" }, { op: "type", selector: "#sb_form_q", text: "q", press_key: "Enter" }, { op: "wait", selector: ".b_algo" }] } },
    });
    expect(calls[2]?.payload).toMatchObject({
      action: "batch",
      steps: [
        { op: "click", target: "#search_icon", selector: "#search_icon" },
        { op: "type", target: "#sb_form_q", selector: "#sb_form_q", text: "q", pressKey: "Enter" },
        { op: "wait", selector: ".b_algo" },
      ],
    });
    expect((calls[2]?.payload.steps as Array<{ target?: string }>)[2]?.target).toBeUndefined();

    await handler.handleJsonRpc(callerCtx, {
      id: 6,
      method: "tools/call",
      params: { name: "browser_click", arguments: { selector: "#go" } },
    });
    expect(calls[3]?.payload).toMatchObject({ action: "click", target: "#go" });

    await handler.handleJsonRpc(callerCtx, {
      id: 7,
      method: "tools/call",
      params: { name: "browser_tabs", arguments: { action: "finish", space_id: "research", keep_tab_ids: ["t1"] } },
    });
    expect(calls[4]?.payload).toMatchObject({
      action: "finish_space",
      spaceId: "research",
      keepTabIds: ["t1"],
    });
  });

  it("validates and forwards code_host_* tools with bilingual support", async () => {
    const createCalls: Array<Record<string, unknown>> = [];
    const commentCalls: Array<Record<string, unknown>> = [];
    const viewCalls: Array<Record<string, unknown>> = [];
    const issueCalls: Array<Record<string, unknown>> = [];
    let locale: HubAgentLocale = "en-US";
    const handler = new HubMcpHandler({
      ...makeBridge(() => locale),
      codeHostPrCreate: async (_ctx, params) => {
        createCalls.push(params as unknown as Record<string, unknown>);
        return { ok: true, executed: true, url: "https://gitee.com/o/r/pulls/1" };
      },
      codeHostPrComment: async (_ctx, params) => {
        commentCalls.push(params as unknown as Record<string, unknown>);
        return { ok: true, executed: true };
      },
      codeHostPrView: async (_ctx, params) => {
        viewCalls.push(params as unknown as Record<string, unknown>);
        return { ok: true, pull: { key: "1" } };
      },
      codeHostIssueView: async (_ctx, params) => {
        issueCalls.push(params as unknown as Record<string, unknown>);
        return { ok: true, issue: { key: "IL36BW" } };
      },
    });

    const callTool = (name: string, args: Record<string, unknown>) =>
      handler.handleJsonRpc(callerCtx, {
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }) as Promise<{ result: { isError?: boolean; content: Array<{ text: string }> } }>;

    expect((await callTool("code_host_pr_create", { cwd: "/repo" })).result.isError).toBe(true);
    expect((await callTool("code_host_pr_create", { cwd: "/repo", title: "t", draft: "yes" })).result.isError).toBe(true);
    expect((await callTool("code_host_pr_create", { cwd: "/repo", title: "t", prune_source_branch: 1 })).result.isError).toBe(true);
    expect((await callTool("code_host_pr_comment", { url: "https://gitee.com/o/r/pulls/1", body: "   " })).result.isError).toBe(true);
    expect((await callTool("code_host_pr_view", {})).result.isError).toBe(true);
    expect((await callTool("code_host_issue_view", {})).result.isError).toBe(true);

    const created = await callTool("code_host_pr_create", {
      cwd: "/repo",
      title: "Add G6",
      body: "Summary",
      base: "main",
      head: "feat/g6",
      head_repo: "fork/repo",
      draft: true,
      issue: "il36bw",
      prune_source_branch: true,
      close_related_issue: false,
    });
    expect(created.result.isError).toBeFalsy();
    expect(createCalls[0]).toEqual({
      cwd: "/repo",
      title: "Add G6",
      body: "Summary",
      base: "main",
      head: "feat/g6",
      headRepo: "fork/repo",
      draft: true,
      issue: "il36bw",
      pruneSourceBranch: true,
      closeRelatedIssue: false,
    });

    await callTool("code_host_pr_comment", { url: "https://gitee.com/o/r/pulls/1", body: "LGTM" });
    expect(commentCalls[0]).toEqual({ url: "https://gitee.com/o/r/pulls/1", body: "LGTM" });

    await callTool("code_host_pr_view", { cwd: "/repo" });
    expect(viewCalls[0]).toEqual({ url: undefined, cwd: "/repo" });

    await callTool("code_host_issue_view", { url: "https://gitee.com/o/r/issues/il36bw" });
    expect(issueCalls[0]).toEqual({ url: "https://gitee.com/o/r/issues/il36bw" });

    const unsupportedEn = new HubMcpHandler(makeBridge(() => "en-US"));
    const enErr = (await unsupportedEn.handleJsonRpc(callerCtx, {
      id: 2,
      method: "tools/call",
      params: { name: "code_host_pr_view", arguments: { url: "https://gitee.com/o/r/pulls/1" } },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(enErr.result.isError).toBe(true);
    expect(enErr.result.content[0]?.text).toContain("Code host tools");

    locale = "zh-CN";
    const unsupportedZh = new HubMcpHandler(makeBridge(() => "zh-CN"));
    const zhErr = (await unsupportedZh.handleJsonRpc(callerCtx, {
      id: 3,
      method: "tools/call",
      params: { name: "code_host_pr_view", arguments: { url: "https://gitee.com/o/r/pulls/1" } },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(zhErr.result.isError).toBe(true);
    expect(zhErr.result.content[0]?.text).toContain("代码托管工具");
  });
});

describe("send_to_bot / dispatch_subsession formation params", () => {
  it("localizes the 4 new optional properties in en-US with zero Han characters and preserves schema", () => {
    const enTools = getHubMcpTools("en-US");
    for (const name of ["send_to_bot", "dispatch_subsession"]) {
      const tool = enTools.find((t) => t.name === name)!;
      const props = tool.inputSchema.properties as Record<string, { enum?: string[]; minimum?: number; description?: string }>;
      expect(props.formation?.enum).toEqual(["relay", "pincer", "race", "cover"]);
      expect(props.formation_role?.enum).toEqual(["implementer", "reviewer"]);
      expect(props.formation_step?.minimum).toBe(1);
      for (const key of ["formation", "formation_id", "formation_role", "formation_step"]) {
        expect(props[key]?.description, `${name}.${key} EN description`).toBeTruthy();
        expect(props[key]!.description!).not.toMatch(HAN_RE);
      }
    }
  });

  it("parses and passes formation arguments to bridge and rejects invalid values", async () => {
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const bridge = {
      ...makeBridge(() => "en-US"),
      sendToBot: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        seen.push({ method: "sendToBot", params });
        return { ok: true, formation_id: "fmt_1" };
      },
      dispatchSubsession: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        seen.push({ method: "dispatchSubsession", params });
        return { ok: true, formation_id: "fmt_2" };
      },
    } as unknown as HubBackendBridge;
    const handler = new HubMcpHandler(bridge);
    const ctx: HubCallerContext = { botId: "b_master", channelId: "ch_grp_1", traceId: "t_1", hopDepth: 0, issuedAt: Date.now() };

    const call = (name: string, args: Record<string, unknown>) =>
      handler.handleJsonRpc(ctx, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }) as Promise<{ result: { isError?: boolean; content: Array<{ text: string }> } }>;

    const ok1 = await call("send_to_bot", {
      target_bot_id: "b2",
      message: "do part 1",
      formation: "pincer",
      formation_id: "fmt_abc",
      formation_role: "implementer",
      formation_step: 2,
    });
    expect(ok1.result.isError).toBeFalsy();
    expect(seen[0]).toEqual({
      method: "sendToBot",
      params: expect.objectContaining({
        formation: "pincer",
        formationId: "fmt_abc",
        formationRole: "implementer",
        formationStep: 2,
      }),
    });

    const ok2 = await call("dispatch_subsession", {
      title: "review",
      task: "review code",
      formation_id: "fmt_abc",
      formation_role: "reviewer",
    });
    expect(ok2.result.isError).toBeFalsy();
    expect(seen[1]!.params).toMatchObject({ formationId: "fmt_abc", formationRole: "reviewer" });
    expect(seen[1]!.params.formation).toBeUndefined();

    // Non-formation calls do not pass formation keys
    await call("send_to_bot", { target_bot_id: "b2", message: "plain" });
    expect("formation" in seen[2]!.params).toBe(false);
    expect("formationId" in seen[2]!.params).toBe(false);

    // Invalid enum / invalid step rejected with isError
    for (const badArgs of [
      { target_bot_id: "b2", message: "x", formation: "bogus" },
      { target_bot_id: "b2", message: "x", formation_role: "boss" },
      { target_bot_id: "b2", message: "x", formation_step: 0 },
    ]) {
      const bad = await call("send_to_bot", badArgs);
      expect(bad.result.isError).toBe(true);
    }
  });
});

describe("Phase 2 formation tools (create/list/submit_review/cancel/complete)", () => {
  it("exposes English descriptions with zero Han characters on all new tools and their properties", async () => {
    const bridge = makeBridge(() => "en-US");
    const handler = new HubMcpHandler(bridge);
    const ctx: HubCallerContext = { botId: "b_master", channelId: "ch_grp_1", traceId: "t_p2_tools", hopDepth: 0, issuedAt: Date.now() };
    const res = (await handler.handleJsonRpc(ctx, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    })) as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, { description?: string }> } }> } };
    const names = ["create_formation", "list_formations", "submit_formation_review", "cancel_formation", "complete_formation"];
    for (const name of names) {
      const tool = res.result.tools.find((t) => t.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool!.description).toBeTruthy();
      expect(tool!.description).not.toMatch(HAN_RE);
      for (const [key, prop] of Object.entries(tool!.inputSchema.properties ?? {})) {
        expect(prop.description, `${name}.${key} EN description`).toBeTruthy();
        expect(prop.description!).not.toMatch(HAN_RE);
      }
    }
  });

  it("parses, validates, and forwards all 5 tools to bridge; rejects invalid inputs and surfaces CodedError codes", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const bridge = {
      ...makeBridge(() => "zh-CN"),
      createFormation: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        calls.push({ method: "createFormation", params });
        return { formation_id: "fmt_1", status: "active" };
      },
      listFormations: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        calls.push({ method: "listFormations", params });
        return { formations: [] };
      },
      submitFormationReview: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        calls.push({ method: "submitFormationReview", params });
        return { formation_id: "fmt_1", status: "merging" };
      },
      cancelFormation: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        calls.push({ method: "cancelFormation", params });
        return { formation_id: "fmt_1", status: "cancelled", already_terminal: false };
      },
      completeFormation: async (_ctx: HubCallerContext, params: Record<string, unknown>) => {
        calls.push({ method: "completeFormation", params });
        return { formation_id: "fmt_1", status: "completed" };
      },
    } as unknown as HubBackendBridge;
    const handler = new HubMcpHandler(bridge);
    const ctx: HubCallerContext = { botId: "b_master", channelId: "ch_grp_1", traceId: "t_p2_pass", hopDepth: 0, issuedAt: Date.now() };
    const call = (name: string, args: Record<string, unknown>) =>
      handler.handleJsonRpc(ctx, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }) as Promise<{ result: { isError?: boolean; content: Array<{ text: string }> } }>;

    const c = await call("create_formation", {
      template: "cover",
      goal: "里程碑任务",
      title: "封面编队",
      max_review_rounds: 3,
      members: [{ bot_id: "b1", role: "implementer", step: 1 }, { bot_id: "b2", role: "reviewer", step: 1 }],
    });
    expect(c.result.isError).toBeFalsy();
    expect(calls[0]!.method).toBe("createFormation");
    expect(calls[0]!.params).toMatchObject({ template: "cover", goal: "里程碑任务", maxReviewRounds: 3 });

    await call("list_formations", { formation_id: "fmt_1" });
    expect(calls[1]).toEqual({ method: "listFormations", params: { formationId: "fmt_1" } });

    const sr = await call("submit_formation_review", {
      formation_id: "fmt_1",
      verdict: "winner",
      winner_member_id: "fmm_2",
      notes: "选 B",
    });
    expect(sr.result.isError).toBeFalsy();
    expect(calls[2]!.params).toEqual({ formationId: "fmt_1", verdict: "winner", winnerMemberId: "fmm_2", notes: "选 B" });

    await call("cancel_formation", { formation_id: "fmt_1", reason: "停" });
    expect(calls[3]!.params).toEqual({ formationId: "fmt_1", reason: "停" });

    await call("complete_formation", { formation_id: "fmt_1", merge_ref: "abc" });
    expect(calls[4]!.params).toEqual({ formationId: "fmt_1", mergeRef: "abc" });

    const invalidCalls: Array<[string, Record<string, unknown>]> = [
      ["create_formation", { template: "bad", goal: "g", members: [] }],
      ["create_formation", { template: "pincer", goal: "g", members: [{ bot_id: "b1", role: "boss" }] }],
      ["submit_formation_review", { formation_id: "fmt_1", verdict: "maybe" }],
      ["submit_formation_review", { verdict: "passed" }],
      ["cancel_formation", {}],
      ["complete_formation", {}],
    ];
    for (const [name, args] of invalidCalls) {
      const r = await call(name, args);
      expect(r.result.isError, name).toBe(true);
    }
    expect(calls.length).toBe(5);
  });
});
