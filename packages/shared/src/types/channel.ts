import { z } from "zod";
import { ApprovalPolicySchema, type ApprovalPolicy, type RuntimeType } from "./bot.js";

export const CreateBotSessionInputSchema = z.object({
  runtimeType: z.enum(["codex-app", "claude-sdk"]),
  name: z.string().trim().min(1).max(80).optional(),
  reuseEmpty: z.boolean().optional(),
});
export type CreateBotSessionInput = z.infer<typeof CreateBotSessionInputSchema>;
export const UpdateSessionPermissionsInputSchema = z.object({ approvalPolicy: ApprovalPolicySchema });

export const ChannelTypeSchema = z.enum(["dm", "group"]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export interface ChannelRecord {
  id: string;
  type: ChannelType;
  name: string;
  masterBotId: string | null;
  memberBotIds: string[];
  workspaceRoot: string;
  maxHops: number;
  /** Direct chats use the channel ID as the application session ID. */
  session?: { runtimeType: RuntimeType; approvalPolicy: ApprovalPolicy; primary: boolean; busy: boolean };
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export const CreateChannelInputSchema = z.object({
  type: ChannelTypeSchema,
  name: z.string().min(1).max(80),
  masterBotId: z.string().nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional().default([]),
  workspaceRoot: z.string().optional().default(""),
  maxHops: z.number().int().min(1).max(12).optional().default(4),
});
export type CreateChannelInput = z.infer<typeof CreateChannelInputSchema>;

export const UpdateChannelInputSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  masterBotId: z.string().nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional(),
  workspaceRoot: z.string().optional(),
  maxHops: z.number().int().min(1).max(12).optional(),
});
export type UpdateChannelInput = z.infer<typeof UpdateChannelInputSchema>;

export interface ToolCallSnapshot {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "pending" | "running" | "completed" | "error";
  resultPreview?: string;
  /** Offset in MessageRecord.thought when this tool call started, used for interleaved timeline rendering. */
  thoughtOffset?: number;
}

export interface AttachmentRecord {
  type: "image" | "file";
  path: string;
  name?: string;
  mimeType?: string;
}

export type MessageStatus = "streaming" | "done" | "cancelled" | "error";
export type SenderType = "user" | "bot" | "system";
export type GatewaySource = "desktop" | "mobile" | "feishu" | "wechat" | "api";

export interface MessageRecord {
  id: string;
  channelId: string;
  traceId: string;
  parentMessageId: string | null;
  senderType: SenderType;
  senderBotId: string | null;
  targetBotId: string | null;
  hopDepth: number;
  content: string;
  thought: string;
  toolCalls: ToolCallSnapshot[];
  attachments: AttachmentRecord[];
  status: MessageStatus;
  sourceGateway: GatewaySource;
  createdAt: string;
  updatedAt: string;
}

export const SendMessageInputSchema = z.object({
  content: z.string().min(1),
  mentions: z.array(z.string()).optional(),
  attachments: z
    .array(
      z.object({
        type: z.enum(["image", "file"]),
        path: z.string().min(1),
        name: z.string().optional(),
        mimeType: z.string().optional(),
      })
    )
    .optional()
    .default([]),
  sourceGateway: z.enum(["desktop", "mobile", "feishu", "wechat", "api"]).optional().default("desktop"),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;
