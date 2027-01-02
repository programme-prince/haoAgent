import type http from "node:http";
import { getHubMcpTools, getHubRemoteWorkspaceTools } from "@haoagent/hub-mcp";
import type { HubMcpToolsResponse } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import { createHubMcpRouteHandler, handleHubMcpRoute } from "./hub-mcp.js";
import type { AlmaRouteContext, AlmaRouteHandler } from "./types.js";

function callRoute(
  opts: {
    method?: string;
    url?: string;
    local?: boolean;
    trusted?: boolean;
    fallbackLocale?: "zh-CN" | "en-US";
  },
  handler: AlmaRouteHandler = handleHubMcpRoute
) {
  let status = 0;
  let body: unknown;
  const ctx = {
    localRequest: () => opts.local !== false,
    isTrustedLocalOrigin: () => opts.trusted !== false,
    resolveLocale: () => opts.fallbackLocale ?? "zh-CN",
    sendJson: (_res: http.ServerResponse, code: number, payload: unknown) => {
      status = code;
      body = payload;
    },
  } as unknown as AlmaRouteContext;

  const url = new URL(opts.url ?? "http://127.0.0.1/api/v1/hub-mcp/tools");
  const req = { method: opts.method ?? "GET", headers: {} } as http.IncomingMessage;
  return handler(ctx, req, {} as http.ServerResponse, url, url.pathname).then((handled) => ({
    handled,
    status,
    body,
  }));
}

describe("GET /api/v1/hub-mcp/tools", () => {
  it("ignores unrelated paths", async () => {
    const r = await callRoute({ url: "http://127.0.0.1/api/v1/hub-mcp/other" });
    expect(r.handled).toBe(false);
    expect(r.status).toBe(0);
  });

  it("returns 403 when request is non-local or origin is untrusted", async () => {
    for (const flags of [
      { local: false, trusted: true },
      { local: true, trusted: false },
      { local: false, trusted: false },
    ]) {
      const r = await callRoute(flags);
      expect(r.handled).toBe(true);
      expect(r.status).toBe(403);
      expect(r.body).toEqual({ error: "Forbidden" });
    }
  });

  it("returns 405 for non-GET methods", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await callRoute({ method });
      expect(r.handled).toBe(true);
      expect(r.status).toBe(405);
    }
  });

  it("returns all built-in and remote workspace tools matching hub-mcp definitions without sensitive fields", async () => {
    const expectedBuiltin = getHubMcpTools("zh-CN");
    const expectedRemote = getHubRemoteWorkspaceTools("zh-CN");
    const r = await callRoute({ fallbackLocale: "zh-CN" });

    expect(r.handled).toBe(true);
    expect(r.status).toBe(200);

    const payload = r.body as HubMcpToolsResponse;
    expect(payload.locale).toBe("zh-CN");
    expect(payload.builtinCount).toBe(expectedBuiltin.length);
    expect(payload.remoteWorkspaceCount).toBe(expectedRemote.length);
    expect(payload.totalCount).toBe(expectedBuiltin.length + expectedRemote.length);
    expect(payload.tools.map((t) => t.name).sort()).toEqual(expectedBuiltin.map((t) => t.name).sort());
    expect(payload.remoteWorkspaceTools.map((t) => t.name).sort()).toEqual(
      expectedRemote.map((t) => t.name).sort()
    );
    expect(payload.tools.every((t) => t.scope === "builtin" && t.category !== "other")).toBe(true);
    expect(
      payload.remoteWorkspaceTools.every(
        (t) => t.scope === "remote-workspace" && t.category === "remoteWorkspace"
      )
    ).toBe(true);

    // Ensure no internal/sensitive keys leak into response objects
    for (const tool of [...payload.tools, ...payload.remoteWorkspaceTools]) {
      const keys = Object.keys(tool);
      expect(keys).not.toContain("token");
      expect(keys).not.toContain("command");
      expect(keys).not.toContain("url");
      expect(keys).not.toContain("headers");
      expect(keys).not.toContain("env");
      expect(tool.params.every((p) => typeof p.name === "string" && typeof p.required === "boolean" && typeof p.type === "string")).toBe(true);
    }

    // Verify required params are sorted first and enum/default metadata are preserved
    const sendToBot = payload.tools.find((t) => t.name === "send_to_bot");
    expect(sendToBot).toBeDefined();
    expect(sendToBot!.params.length).toBeGreaterThan(0);
    const firstOptionalIdx = sendToBot!.params.findIndex((p) => !p.required);
    if (firstOptionalIdx >= 0) {
      expect(sendToBot!.params.slice(firstOptionalIdx).every((p) => !p.required)).toBe(true);
    }
  });

  it("switches descriptions based on ?locale= query param and falls back to request locale", async () => {
    const zh = (await callRoute({ url: "http://127.0.0.1/api/v1/hub-mcp/tools?locale=zh-CN", fallbackLocale: "en-US" }))
      .body as HubMcpToolsResponse;
    const en = (await callRoute({ url: "http://127.0.0.1/api/v1/hub-mcp/tools?locale=en-US", fallbackLocale: "zh-CN" }))
      .body as HubMcpToolsResponse;
    const fallbackEn = (await callRoute({ url: "http://127.0.0.1/api/v1/hub-mcp/tools?locale=invalid", fallbackLocale: "en-US" }))
      .body as HubMcpToolsResponse;

    expect(zh.locale).toBe("zh-CN");
    expect(en.locale).toBe("en-US");
    expect(fallbackEn.locale).toBe("en-US");

    const zhTool = zh.tools.find((t) => t.name === "list_bots")!;
    const enTool = en.tools.find((t) => t.name === "list_bots")!;
    const fallbackEnTool = fallbackEn.tools.find((t) => t.name === "list_bots")!;
    expect(zhTool.description).not.toBe(enTool.description);
    expect(fallbackEnTool.description).toBe(enTool.description);

    const zhRemote = zh.remoteWorkspaceTools.find((t) => t.name === "remote_read_file")!;
    const enRemote = en.remoteWorkspaceTools.find((t) => t.name === "remote_read_file")!;
    expect(zhRemote.description).not.toBe(enRemote.description);
  });

  it("dynamically reflects newly added tools with unregistered prefixes without caching and normalizes builtin categories", async () => {
    const dynamicBuiltin: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
    }> = [
      {
        name: "list_bots",
        description: "List bots",
        inputSchema: { type: "object", properties: {} },
      },
    ];
    const handler = createHubMcpRouteHandler({
      getBuiltinTools: () => dynamicBuiltin,
      getRemoteWorkspaceTools: () => [],
    });

    const first = (await callRoute({}, handler)).body as HubMcpToolsResponse;
    expect(first.builtinCount).toBe(1);
    expect(first.totalCount).toBe(1);

    // Simulate adding future tools (unregistered prefix + remote_-prefixed builtin tool)
    dynamicBuiltin.push(
      {
        name: "quantum_sync_graph",
        description: "Future tool with unregistered prefix",
        inputSchema: {
          type: "object",
          required: ["matrix"],
          properties: {
            matrix: {
              type: "array",
              items: { type: "array", items: { type: "string" } },
            },
          },
        },
      },
      {
        name: "remote_future_builtin",
        description: "Built-in tool starting with remote_",
        inputSchema: { type: "object", properties: {} },
      }
    );

    const second = (await callRoute({}, handler)).body as HubMcpToolsResponse;
    expect(second.builtinCount).toBe(3);
    expect(second.totalCount).toBe(3);

    const quantum = second.tools.find((t) => t.name === "quantum_sync_graph");
    expect(quantum).toBeDefined();
    expect(quantum!.category).toBe("other");
    expect(quantum!.scope).toBe("builtin");
    expect(quantum!.params[0]).toMatchObject({
      name: "matrix",
      required: true,
      type: "array<array<string>>",
    });

    const remoteBuiltin = second.tools.find((t) => t.name === "remote_future_builtin");
    expect(remoteBuiltin).toBeDefined();
    expect(remoteBuiltin!.category).toBe("other");
  });

  it("handles nested/union/cyclic parameter schemas, enum filtering, and default edge cases safely", async () => {
    const cyclicSchema: Record<string, unknown> = { type: "array" };
    cyclicSchema.items = cyclicSchema;

    const handler = createHubMcpRouteHandler({
      getBuiltinTools: () => [
        {
          name: "schema_edge_tool",
          description: "Edge case schema tool",
          inputSchema: {
            type: "object",
            required: ["union_val"],
            properties: {
              union_val: {
                oneOf: [{ type: "string" }, { type: "integer" }],
                default: 0,
              },
              nullable_arr: {
                type: "array",
                items: { type: ["string", "number"] },
              },
              dirty_enum: {
                type: "string",
                enum: ["ok", 42, true, null, { bad: 1 }],
              },
              null_only_enum: {
                type: "string",
                enum: [null, undefined],
              },
              non_finite_default: {
                type: "number",
                default: Number.NaN,
              },
              null_default: {
                type: "string",
                default: null,
              },
              cyclic_arr: cyclicSchema,
            },
          },
        },
      ],
      getRemoteWorkspaceTools: () => [],
    });

    const res = (await callRoute({}, handler)).body as HubMcpToolsResponse;
    const tool = res.tools[0]!;
    const byName = new Map(tool.params.map((p) => [p.name, p]));

    expect(tool.params[0]!.name).toBe("union_val");
    expect(byName.get("union_val")).toMatchObject({
      required: true,
      type: "string | integer",
      defaultValue: 0,
    });
    expect(byName.get("nullable_arr")?.type).toBe("array<string | number>");
    expect(byName.get("dirty_enum")?.enumValues).toEqual(["ok", "42", "true"]);
    expect(byName.get("null_only_enum")?.enumValues).toBeUndefined();
    expect(byName.get("non_finite_default")?.defaultValue).toBeUndefined();
    expect(byName.get("null_default")?.defaultValue).toBeNull();
    expect(byName.get("cyclic_arr")?.type).toContain("array");
  });
});
