import type { ImGatewayPlatformStatus } from "@haoagent/shared";

export type ImPlatform = "telegram" | "feishu";

export interface ImChannelMapping {
  id: string;
  platform: ImPlatform;
  externalId: string;
  botId: string;
  channelId: string;
  createdAt: string;
}

export interface ImApprovalCardPayload {
  approvalId: string;
  summary: string;
  danger?: boolean;
}

export interface ImInboundMessageEvent {
  platform: ImPlatform;
  externalId: string;
  externalMessageId: string;
  text: string;
  senderName?: string;
}

export interface ImApprovalDecisionEvent {
  platform: ImPlatform;
  externalId: string;
  approvalId: string;
  decision: "allow" | "deny";
  messageId?: string;
  senderId?: string;
  senderName?: string;
}

export interface ImGatewayAdapter {
  readonly platform: ImPlatform;
  readonly mode: ImGatewayPlatformStatus["mode"];
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getLastError(): string | undefined;
  sendMessage(externalId: string, text: string): Promise<{ messageId: string }>;
  editMessage(externalId: string, messageId: string, text: string): Promise<void>;
  sendApprovalCard(externalId: string, card: ImApprovalCardPayload): Promise<{ messageId?: string } | void>;
}
