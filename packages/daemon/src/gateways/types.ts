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

export interface ImGatewayAdapter {
  readonly platform: ImPlatform;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendMessage(externalId: string, text: string): Promise<{ messageId: string }>;
  editMessage(externalId: string, messageId: string, text: string): Promise<void>;
  sendApprovalCard(externalId: string, card: ImApprovalCardPayload): Promise<void>;
}
