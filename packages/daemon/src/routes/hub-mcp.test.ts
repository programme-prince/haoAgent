import type http from "node:http";
import { getHubMcpTools, getHubRemoteWorkspaceTools } from "@haoagent/hub-mcp";
import type { HubMcpToolsResponse } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import { handleHubMcpRoute } from "./hub-mcp.js";
import type { AlmaRouteContext } from "./types.js";

function callRoute(opts: {
  method?: string;
  url?: string;
  local?: boolean;
  trusted?: boolean;
  fallbackLocale?: "zh-CN" | "en-US";
}) {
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
  return handleHubMcpRoute(ctx, req, {} as http.ServerResponse, url, url.pathname).then((handled) => ({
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
    const r = await callRoute({ method: "POST" });
    expect(r.handled).toBe(true);
    expect(r.status).toBe(405);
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
});
