import { getHubMcpTools, getHubRemoteWorkspaceTools } from "@haoagent/hub-mcp";
import {
  classifyHubMcpToolCategory,
  HUB_MCP_TOOL_CATEGORY_ORDER,
  type HubMcpBuiltinCategory,
  type HubMcpToolInfo,
  type HubMcpToolParamSummary,
  type HubMcpToolScope,
  type HubMcpToolsResponse,
} from "@haoagent/shared";
import type { AlmaRouteHandler } from "./types.js";

interface RawToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

const CATEGORY_RANK = new Map<string, number>(
  HUB_MCP_TOOL_CATEGORY_ORDER.map((category, index) => [category, index])
);

function formatSchemaType(schema: Record<string, unknown>): string {
  const rawType = schema.type;
  if (Array.isArray(rawType)) {
    const parts = rawType.filter((t): t is string => typeof t === "string");
    if (parts.length > 0) return parts.join(" | ");
  }
  if (rawType === "array") {
    const items = schema.items;
    if (items && typeof items === "object" && !Array.isArray(items)) {
      const itemType = (items as Record<string, unknown>).type;
      if (typeof itemType === "string" && itemType) {
        return `array<${itemType}>`;
      }
    }
    return "array";
  }
  if (typeof rawType === "string" && rawType) return rawType;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return "enum";
  return "any";
}

function summarizeToolParams(inputSchema: Record<string, unknown> | undefined): HubMcpToolParamSummary[] {
  if (!inputSchema || typeof inputSchema !== "object") return [];
  const rawProps = inputSchema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return [];
  const requiredSet = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((entry): entry is string => typeof entry === "string")
      : []
  );

  const params: HubMcpToolParamSummary[] = [];
  for (const [paramName, rawDef] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const summary: HubMcpToolParamSummary = {
      name: paramName,
      required: requiredSet.has(paramName),
      type: formatSchemaType(def),
    };
    if (typeof def.description === "string" && def.description.trim()) {
      summary.description = def.description.trim();
    }
    if (Array.isArray(def.enum) && def.enum.length > 0) {
      summary.enumValues = def.enum
        .filter((v) => v !== null && v !== undefined)
        .map((v) => String(v));
    }
    if (
      def.default === null ||
      typeof def.default === "string" ||
      typeof def.default === "number" ||
      typeof def.default === "boolean"
    ) {
      summary.defaultValue = def.default;
    }
    params.push(summary);
  }

  return params.sort((a, b) => {
    if (a.required !== b.required) return a.required ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function toToolInfo(tool: RawToolDefinition, scope: HubMcpToolScope): HubMcpToolInfo {
  const info: HubMcpToolInfo = {
    name: tool.name,
    description: tool.description,
    category: classifyHubMcpToolCategory(tool.name, scope),
    scope,
    params: summarizeToolParams(tool.inputSchema),
  };
  if (typeof tool.title === "string" && tool.title.trim()) {
    info.title = tool.title.trim();
  }
  return info;
}

function compareBuiltinTools(a: HubMcpToolInfo, b: HubMcpToolInfo): number {
  const rankA = CATEGORY_RANK.get(a.category as HubMcpBuiltinCategory) ?? HUB_MCP_TOOL_CATEGORY_ORDER.length;
  const rankB = CATEGORY_RANK.get(b.category as HubMcpBuiltinCategory) ?? HUB_MCP_TOOL_CATEGORY_ORDER.length;
  if (rankA !== rankB) return rankA - rankB;
  return a.name.localeCompare(b.name);
}

function resolveCatalogLocale(
  url: URL,
  fallback: () => "zh-CN" | "en-US"
): "zh-CN" | "en-US" {
  const queryLocale = url.searchParams.get("locale")?.trim();
  if (queryLocale === "zh-CN" || queryLocale === "en-US") return queryLocale;
  return fallback();
}

export const handleHubMcpRoute: AlmaRouteHandler = async (ctx, req, res, url, pathname) => {
  if (pathname !== "/api/v1/hub-mcp/tools") return false;
  if (!ctx.localRequest(req) || !ctx.isTrustedLocalOrigin(req)) {
    ctx.sendJson(res, 403, { error: "Forbidden" });
    return true;
  }
  if (req.method !== "GET") {
    ctx.sendJson(res, 405, { error: "Method Not Allowed" });
    return true;
  }

  const locale = resolveCatalogLocale(url, () => ctx.resolveLocale(req));
  const tools = (getHubMcpTools(locale) as readonly RawToolDefinition[])
    .map((tool) => toToolInfo(tool, "builtin"))
    .sort(compareBuiltinTools);
  const remoteWorkspaceTools = (getHubRemoteWorkspaceTools(locale) as readonly RawToolDefinition[])
    .map((tool) => toToolInfo(tool, "remote-workspace"))
    .sort((a, b) => a.name.localeCompare(b.name));

  const payload: HubMcpToolsResponse = {
    locale,
    builtinCount: tools.length,
    remoteWorkspaceCount: remoteWorkspaceTools.length,
    totalCount: tools.length + remoteWorkspaceTools.length,
    tools,
    remoteWorkspaceTools,
  };
  ctx.sendJson(res, 200, payload);
  return true;
};
