import type {
  BotConfig,
  MemoryItem,
  MemorySearchResult,
  MessageRecord,
  SaveMemoryInput,
  SearchMemoryInput,
} from "@haoagent/shared";
import type { HubCallerContext } from "./auth.js";

export interface HubBackendBridge {
  listBots(ctx: HubCallerContext, channelOnly: boolean): Promise<BotConfig[]>;
  getChannelContext(ctx: HubCallerContext, limit: number): Promise<MessageRecord[]>;
  sendToBot(
    ctx: HubCallerContext,
    params: {
      targetBotId: string;
      message: string;
      waitReply: boolean;
      timeoutSec: number;
      mirrorToChannel: boolean;
    }
  ): Promise<Record<string, unknown>>;
  postToChannel(
    ctx: HubCallerContext,
    params: { content: string; mentions: string[] }
  ): Promise<Record<string, unknown>>;
  searchMemory(ctx: HubCallerContext, input: SearchMemoryInput): Promise<MemorySearchResult[]>;
  saveMemory(ctx: HubCallerContext, input: SaveMemoryInput): Promise<MemoryItem>;
  requestHumanInput(
    ctx: HubCallerContext,
    params: { question: string; options: string[]; timeoutSec: number }
  ): Promise<Record<string, unknown>>;
}

export const HUB_MCP_TOOLS = [
  {
    name: "list_bots",
    description: "列出当前 haoAgent 平台中所有可用 Bot 及其角色、擅长领域与在线状态。",
    inputSchema: {
      type: "object",
      properties: {
        channel_only: {
          type: "boolean",
          default: false,
          description: "为 true 时仅返回当前协作频道内的成员 Bot",
        },
      },
    },
  },
  {
    name: "send_to_bot",
    description: "向另一个 Bot 发送消息或委派任务。默认同步等待对方回复。",
    inputSchema: {
      type: "object",
      required: ["target_bot_id", "message"],
      properties: {
        target_bot_id: { type: "string", description: "目标 Bot ID" },
        message: { type: "string", description: "清晰的任务说明或协作消息" },
        wait_reply: { type: "boolean", default: true },
        timeout_sec: { type: "integer", default: 300 },
        mirror_to_channel: { type: "boolean", default: true },
      },
    },
  },
  {
    name: "post_to_channel",
    description: "在当前协作群聊频道发布进展、结论，或 @ 指定 Bot 接力处理。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "Markdown 格式消息正文" },
        mentions: {
          type: "array",
          items: { type: "string" },
          description: "需要唤醒接力的 Bot ID 列表",
        },
      },
    },
  },
  {
    name: "get_channel_context",
    description: "读取当前频道最近 N 条人机与多 Bot 协作记录，用于对齐背景信息。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", default: 20 },
      },
    },
  },
  {
    name: "search_memory",
    description: "仅检索属于当前 Bot 自己的长期记忆（自动按当前身份隔离）。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "integer", default: 6 },
        category: {
          type: "string",
          enum: ["all", "preference", "fact", "decision", "lesson"],
          default: "all",
        },
      },
    },
  },
  {
    name: "save_memory",
    description: "将重要偏好、长期事实、项目决策或踩坑经验写入当前 Bot 的 MEMORY.md 并建立索引。",
    inputSchema: {
      type: "object",
      required: ["content", "category"],
      properties: {
        content: { type: "string" },
        category: {
          type: "string",
          enum: ["preference", "fact", "decision", "lesson"],
        },
        importance: { type: "integer", minimum: 1, maximum: 5, default: 3 },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "request_human_input",
    description: "遇到关键歧义或需要人类拍板时，向用户的桌面端/手机端弹出选项卡片并等待回复。",
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: {
        question: { type: "string" },
        options: { type: "array", items: { type: "string" } },
        timeout_sec: { type: "integer", default: 600 },
      },
    },
  },
] as const;

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown>;
}

export class HubMcpHandler {
  constructor(private readonly bridge: HubBackendBridge) {}

  async handleJsonRpc(
    ctx: HubCallerContext,
    req: McpJsonRpcRequest
  ): Promise<Record<string, unknown> | null> {
    const id = req.id ?? null;

    if (req.method === "notifications/initialized") {
      return null;
    }

    if (req.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "haoagent-hub", version: "0.1.0" },
        },
      };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: HUB_MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      const params = req.params ?? {};
      const toolName = String(params.name || "");
      const args = (params.arguments as Record<string, unknown>) ?? {};

      try {
        const output = await this.dispatchTool(ctx, toolName, args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: message }) }],
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  private async dispatchTool(
    ctx: HubCallerContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case "list_bots": {
        const bots = await this.bridge.listBots(ctx, Boolean(args.channel_only));
        return {
          current_bot_id: ctx.botId,
          bots: bots.map((b) => ({
            id: b.id,
            name: b.name,
            role: b.role,
            runtime_type: b.runtimeType,
            is_master: b.isMaster,
            status: b.status ?? "idle",
          })),
        };
      }
      case "get_channel_context": {
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
        const messages = await this.bridge.getChannelContext(ctx, limit);
        return {
          channel_id: ctx.channelId,
          messages: messages.map((m) => ({
            id: m.id,
            sender_type: m.senderType,
            sender_bot_id: m.senderBotId,
            target_bot_id: m.targetBotId,
            content: m.content,
            created_at: m.createdAt,
          })),
        };
      }
      case "send_to_bot": {
        const targetBotId = String(args.target_bot_id || "").trim();
        const message = String(args.message || "").trim();
        if (!targetBotId || !message) {
          throw new Error("target_bot_id and message are required");
        }
        return this.bridge.sendToBot(ctx, {
          targetBotId,
          message,
          waitReply: args.wait_reply !== false,
          timeoutSec: Number(args.timeout_sec) || 300,
          mirrorToChannel: args.mirror_to_channel !== false,
        });
      }
      case "post_to_channel": {
        const content = String(args.content || "").trim();
        if (!content) throw new Error("content is required");
        const mentions = Array.isArray(args.mentions) ? args.mentions.map(String) : [];
        return this.bridge.postToChannel(ctx, { content, mentions });
      }
      case "search_memory": {
        const query = String(args.query || "").trim();
        if (!query) throw new Error("query is required");
        const results = await this.bridge.searchMemory(ctx, {
          query,
          limit: Math.max(1, Math.min(20, Number(args.limit) || 6)),
          category: (args.category as SearchMemoryInput["category"]) || "all",
        });
        return { bot_id: ctx.botId, results };
      }
      case "save_memory": {
        const content = String(args.content || "").trim();
        if (!content) throw new Error("content is required");
        const item = await this.bridge.saveMemory(ctx, {
          content,
          category: (args.category as SaveMemoryInput["category"]) || "fact",
          importance: Math.max(1, Math.min(5, Number(args.importance) || 3)),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
        });
        return { saved: true, item };
      }
      case "request_human_input": {
        const question = String(args.question || "").trim();
        if (!question) throw new Error("question is required");
        return this.bridge.requestHumanInput(ctx, {
          question,
          options: Array.isArray(args.options) ? args.options.map(String) : [],
          timeoutSec: Number(args.timeout_sec) || 600,
        });
      }
      default:
        throw new Error(`Unknown Hub MCP tool: ${toolName}`);
    }
  }
}
