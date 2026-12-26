import type { ImGatewayPlatformStatus, UserQuestion } from "@haoagent/shared";

export type ImPlatform = "telegram" | "feishu";

export interface ImChannelMapping {
  id: string;
  platform: ImPlatform;
  accountId: string;
  externalId: string;
  botId: string;
  channelId: string;
  createdAt: string;
}

export interface ImApprovalCardPayload {
  approvalId: string;
  summary: string;
  danger?: boolean;
  questions?: UserQuestion[];
}

export interface ImInboundAttachment {
  name: string;
  mimeType: string;
  bytes: Buffer;
}

export interface ImInboundMessageEvent {
  platform: ImPlatform;
  accountId?: string;
  externalId: string;
  externalMessageId: string;
  text: string;
  attachments?: ImInboundAttachment[];
  senderName?: string;
}

export interface ImApprovalDecisionEvent {
  platform: ImPlatform;
  accountId?: string;
  externalId: string;
  approvalId: string;
  decision: "allow" | "deny";
  answers?: Record<string, string>;
  messageId?: string;
  senderId?: string;
  senderName?: string;
}

export interface ImSendMessageOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
}

export interface ImGatewayAdapter {
  readonly platform: ImPlatform;
  readonly accountId?: string;
  readonly mode: ImGatewayPlatformStatus["mode"];
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getLastError(): string | undefined;
  sendMessage(externalId: string, text: string, options?: ImSendMessageOptions): Promise<{ messageId: string }>;
  editMessage(externalId: string, messageId: string, text: string): Promise<void>;
  sendApprovalCard(externalId: string, card: ImApprovalCardPayload): Promise<{ messageId?: string } | void>;
}
