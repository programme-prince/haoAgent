import type { ImGatewayPlatformStatus, ImOfferCardPayload, UserQuestion } from "@haoagent/shared";

export type ImPlatform = "telegram" | "feishu";

export interface ImChannelMapping {
  id: string;
  platform: ImPlatform;
  accountId: string;
  externalId: string;
  botId: string;
  channelId: string;
  chatKind: "group" | "p2p";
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
  getSegmentReceipt?: (index: number) => string | undefined;
  saveSegmentReceipt?: (index: number, messageId: string) => void;
}

export interface ImOutboundAttachment {
  name: string;
  mimeType?: string;
  /** Local file path (opened read-only by the adapter). */
  filePath?: string;
  /** In-memory payload (optional alternative to `filePath`, useful for tests). */
  bytes?: Buffer;
  /** Hint from AttachmentRecord (`image` | `file`); non-raster formats such as SVG are sent as files. */
  kind?: "image" | "file";
  /** Known byte size for early limit checks before reading disk. */
  size?: number;
}

export interface ImSendAttachmentResult {
  messageId: string;
  msgType: "file" | "image";
  fileKey?: string;
  imageKey?: string;
}

export interface ImGatewayAdapter {
  readonly platform: ImPlatform;
  readonly accountId?: string;
  readonly providerId?: string;
  readonly mode: ImGatewayPlatformStatus["mode"];
  start(): Promise<void>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getLastError(): string | undefined;
  sendMessage(externalId: string, text: string, options?: ImSendMessageOptions): Promise<{ messageId: string }>;
  sendAttachment?(
    externalId: string,
    attachment: ImOutboundAttachment,
    options?: ImSendMessageOptions
  ): Promise<ImSendAttachmentResult>;
  editMessage(externalId: string, messageId: string, text: string): Promise<void>;
  sendApprovalCard(externalId: string, card: ImApprovalCardPayload, options?: ImSendMessageOptions): Promise<{ messageId?: string } | void>;
  restoreApprovalCard?(externalId: string, messageId: string, card: ImApprovalCardPayload): void;
  sendOfferCard?(externalId: string, card: ImOfferCardPayload, options?: ImSendMessageOptions): Promise<{ messageId: string }>;
  updateOfferCard?(externalId: string, messageId: string, card: ImOfferCardPayload): Promise<void>;
}
