import { describe, expect, it } from "vitest";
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
});
