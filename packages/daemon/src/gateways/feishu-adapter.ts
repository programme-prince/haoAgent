import fs from "node:fs/promises";
import { win32 as windowsPath } from "node:path";
import { toUSVString } from "node:util";
import * as lark from "@larksuiteoapi/node-sdk";
import {
  CodedError,
  DEFAULT_FEISHU_ACCOUNT_ID,
  formatMessage,
  type FeishuChatSummary,
  type ImOfferCardPayload,
  type ImOfferDecisionEvent,
  type ImOfferDecisionResult,
  type ResolvedUiLocale,
  type UserQuestion,
} from "@haoagent/shared";
import {
  renderFeishuQuestionCard,
  type FeishuQuestionAction,
  type FeishuQuestionDraft,
} from "./feishu-question-card.js";
import { parseDesktopControlCommand } from "./desktop-control-command.js";
import { parseImOfferAction } from "./im-offer-card.js";
import { MAX_DISCOVERED_CHATS, type FeishuDiscoveredChat } from "./feishu-discovered-chats.js";
import type {
  ImApprovalCardPayload,
  ImApprovalDecisionEvent,
  ImGatewayAdapter,
  ImInboundAttachment,
  ImInboundMessageEvent,
  ImOutboundAttachment,
  ImSendAttachmentResult,
  ImSendMessageOptions,
} from "./types.js";

export interface FeishuWsClientLike {
  start(params: { eventDispatcher: lark.EventDispatcher }): Promise<void>;
  close(params?: { force?: boolean }): void;
}

export interface FeishuAdapterOptions {
  /** Stable account ID distinguishing multiple Feishu apps/bots. */
  accountId?: string;
  appId: string;
  appSecret: string;
  discoveredChats?: {
    load: () => FeishuDiscoveredChat[];
    save: (chat: FeishuDiscoveredChat) => void;
  };
  fetchImpl?: typeof fetch;
  /** Optional API base override (defaults to https://open.feishu.cn). */
  apiBaseUrl?: string;
  /** Set false in deterministic unit tests to skip launching WSClient. */
  enableWs?: boolean;
  /** Optional WSClient factory for unit tests. */
  createWsClient?: (params: {
    appId: string;
    appSecret: string;
    onReady: () => void;
    onError: (err: unknown) => void;
    onReconnecting: () => void;
    onReconnected: () => void;
  }) => FeishuWsClientLike;
  onInboundMessage?: (event: ImInboundMessageEvent) => Promise<void> | void;
  onDesktopControlCommand?: (event: {
    platform: "feishu";
    accountId?: string;
    externalId: string;
    externalMessageId: string;
    action: "reload-ui" | "restart" | "status";
    force: boolean;
  }) => Promise<{ handled: boolean; message?: string }>;
  acceptsInboundAttachment?: (chatId: string) => boolean;
  getLocale?: () => ResolvedUiLocale;
  onApprovalDecision?: (event: ImApprovalDecisionEvent) => Promise<{ ok: boolean; message?: string }>;
  onOfferDecision?: (event: ImOfferDecisionEvent) => ImOfferDecisionResult;
  redactQuestionText?: (text: string) => string;
  /** Maximum outbound file upload size in bytes (defaults to 30 MiB). */
  maxOutboundFileBytes?: number;
  /** Maximum outbound image upload size in bytes (defaults to 10 MiB). */
  maxOutboundImageBytes?: number;
}

export interface FeishuMessageEvent {
  sender?: {
    sender_type?: string;
    sender_id?: {
      open_id?: string;
      user_id?: string;
      union_id?: string;
    };
  };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    mentions?: Array<{
      key?: string;
      name?: string;
    }>;
  };
}

export interface FeishuCardActionEvent {
  context?: {
    open_message_id?: string;
    open_chat_id?: string;
  };
  open_message_id?: string;
  open_chat_id?: string;
  open_id?: string;
  user_id?: string;
  operator?: {
    open_id?: string;
    user_id?: string;
    union_id?: string;
    name?: string;
  };
  action?: {
    value?: unknown;
    tag?: string;
    name?: string;
  };
}

export interface FeishuCardCallbackResponse {
  toast?: {
    type: "info" | "success" | "error" | "warning";
    content: string;
    i18n?: {
      zh_cn?: string;
      en_us?: string;
    };
  };
  card?: {
    type: "raw";
    data: Record<string, unknown>;
  };
}

const MAX_SEEN_MESSAGES = 500;
const MAX_CACHED_CARDS = 200;
const MAX_INBOUND_TEXT_LENGTH = 8000;
const MAX_CHAT_LIST_PAGES = 5;
const MAX_INBOUND_RESOURCE_MIB = 25;
const MAX_INBOUND_RESOURCE_BYTES = MAX_INBOUND_RESOURCE_MIB * 1024 * 1024;
/** Default Feishu `im/v1/files` upload limit (30 MiB). */
export const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
/** Default Feishu `im/v1/images` upload limit (10 MiB). */
export const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const OUTBOUND_UPLOAD_TIMEOUT_MS = 60_000;
/** Conservative per-message text limit in bytes, below Feishu's documented cap. */
export const FEISHU_MAX_TEXT_BYTES = 4_000;
// Fit the channel upload name limit and leave room for its collision suffix on disk.
const MAX_INBOUND_FILE_NAME_BYTES = 120;

export type FeishuFileType = "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream";

const OUTBOUND_FILE_TYPE_BY_EXT = new Map<string, FeishuFileType>([
  [".opus", "opus"],
  [".mp4", "mp4"],
  [".pdf", "pdf"],
  [".doc", "doc"],
  [".docx", "doc"],
  [".xls", "xls"],
  [".xlsx", "xls"],
  [".ppt", "ppt"],
  [".pptx", "ppt"],
]);

const BITMAP_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const BITMAP_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);

/** Maps a file extension to the `file_type` accepted by Feishu `POST /open-apis/im/v1/files`. */
export function resolveFeishuFileType(fileName: string): FeishuFileType {
  const ext = windowsPath.extname(fileName.trim()).toLowerCase();
  return OUTBOUND_FILE_TYPE_BY_EXT.get(ext) ?? "stream";
}

/**
 * Returns true only for raster bitmap formats supported by Feishu `im/v1/images`.
 * Vector formats such as SVG are intentionally sent as file messages instead.
 */
export function isFeishuBitmapImage(fileName: string, mimeType?: string): boolean {
  const ext = windowsPath.extname(fileName.trim()).toLowerCase();
  const normalizedMime = mimeType?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (ext === ".svg" || normalizedMime === "image/svg+xml") return false;
  if (BITMAP_IMAGE_EXTS.has(ext)) return true;
  if (normalizedMime && BITMAP_IMAGE_MIMES.has(normalizedMime)) {
    return !ext || BITMAP_IMAGE_EXTS.has(ext);
  }
  return false;
}

type InboundAttachmentType = "image" | "file" | "media" | "audio";

function isInboundAttachmentType(type: unknown): type is InboundAttachmentType {
  return type === "image" || type === "file" || type === "media" || type === "audio";
}

const audioExtensions = new Map([
  ["audio/opus", ".opus"],
  ["audio/ogg", ".ogg"],
  ["audio/amr", ".amr"],
  ["audio/amr-wb", ".awb"],
  ["audio/aac", ".aac"],
  ["audio/mpeg", ".mp3"],
  ["audio/mp4", ".m4a"],
  ["audio/wav", ".wav"],
  ["audio/x-wav", ".wav"],
  ["audio/webm", ".webm"],
  ["audio/flac", ".flac"],
]);

const videoExtensions = new Map([
  ["video/mp4", ".mp4"],
  ["video/quicktime", ".mov"],
  ["video/webm", ".webm"],
  ["video/x-matroska", ".mkv"],
  ["video/x-msvideo", ".avi"],
  ["video/mpeg", ".mpeg"],
  ["video/3gpp", ".3gp"],
]);

interface QuestionCardState extends FeishuQuestionDraft {
  chatId: string;
  card: ImApprovalCardPayload & { questions: UserQuestion[] };
  submitting: boolean;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBounded(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) return;
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function parseApprovalStatusText(statusText: string): {
  title: string;
  label: string;
  template: "green" | "red" | "grey" | "blue";
} {
  const normalized = statusText.trim();
  const lower = normalized.toLowerCase();
  if (/\ballow(ed)?\b|\bapprove(d)?\b|已批准|已允许/.test(lower)) {
    return {
      title: "haoAgent 审批已完成 / Approval Allowed",
      label: "已批准 / Approved",
      template: "green",
    };
  }
  if (/\bden(y|ied)\b|\breject(ed)?\b|已拒绝/.test(lower)) {
    return {
      title: "haoAgent 审批已拒绝 / Approval Denied",
      label: "已拒绝 / Denied",
      template: "red",
    };
  }
  if (/\bexpire(d)?\b|已过期|已超时/.test(lower)) {
    return {
      title: "haoAgent 审批已过期 / Approval Expired",
      label: "已过期 / Expired",
      template: "grey",
    };
  }
  if (/already resolved|已处理/.test(lower)) {
    return {
      title: "haoAgent 审批已处理 / Already Resolved",
      label: "已处理 / Already Resolved",
      template: "grey",
    };
  }
  return {
    title: "haoAgent 审批状态 / Approval Status",
    label: normalized.replace(/^\[|\]$/g, "") || "Updated",
    template: "blue",
  };
}

type CardAction = { approvalId: string; decision: "allow" | "deny" } | FeishuQuestionAction | { offerAction: string };

function parseCardActionValue(raw: unknown): CardAction | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if ("offerAction" in rec) return { offerAction: typeof rec.offerAction === "string" ? rec.offerAction : "" };
  const approvalId = typeof rec.approvalId === "string" ? rec.approvalId.trim() : "";
  if (!approvalId) return null;
  if (rec.questionAction !== undefined) {
    const { questionAction, questionIndex, optionIndex, revision } = rec;
    if (typeof questionIndex !== "number" || !Number.isSafeInteger(questionIndex) || questionIndex < 0 ||
        typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return null;
    if (questionAction === "skip" || questionAction === "submit") return { approvalId, questionAction, questionIndex, revision };
    if (questionAction === "select" && typeof optionIndex === "number" && Number.isSafeInteger(optionIndex) && optionIndex >= 0) {
      return { approvalId, questionAction, questionIndex, revision, optionIndex };
    }
    return null;
  }
  const decision = rec.decision;
  if (decision !== "allow" && decision !== "deny") return null;
  return { approvalId, decision };
}

function toast(type: NonNullable<FeishuCardCallbackResponse["toast"]>["type"], zh: string, en: string): FeishuCardCallbackResponse {
  return { toast: { type, content: en, i18n: { zh_cn: zh, en_us: en } } };
}

function identifyImage(bytes: Buffer): { extension: string; mimeType: string } | undefined {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return { extension: "png", mimeType: "image/png" };
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return { extension: "jpg", mimeType: "image/jpeg" };
  const gif = bytes.toString("ascii", 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return { extension: "gif", mimeType: "image/gif" };
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return { extension: "webp", mimeType: "image/webp" };
  }
  if (bytes.toString("ascii", 0, 2) === "BM") return { extension: "bmp", mimeType: "image/bmp" };
  if (bytes.toString("ascii", 4, 12) === "ftypavif") return { extension: "avif", mimeType: "image/avif" };
  return undefined;
}

function sanitizeInboundFileName(value: unknown, fallbackStem: string, defaultExtension = ""): string {
  const fallback = `${fallbackStem}${defaultExtension}`;
  const original = typeof value === "string" ? toUSVString(value) : "";
  // Windows basename also recognizes forward slashes, regardless of the daemon's platform.
  const name = windowsPath.basename(original).replace(/[<>:"|?*\x00-\x1f\x7f]/g, "_").trim().replace(/[. ]+$/, "");
  if (!name) return fallback;

  const extension = windowsPath.extname(name);
  // Allow space for a four-byte stem character and a possible device-name prefix.
  const preserveExtension = extension && Buffer.byteLength(extension) <= MAX_INBOUND_FILE_NAME_BYTES - 5;
  const suffix = preserveExtension ? extension : defaultExtension;
  const stem = preserveExtension ? name.slice(0, -extension.length) : name;
  let safeStem = "";
  let remaining = MAX_INBOUND_FILE_NAME_BYTES - Buffer.byteLength(suffix) - 1;
  for (const character of stem) {
    const width = Buffer.byteLength(character);
    if (width > remaining) break;
    safeStem += character;
    remaining -= width;
  }
  const safeName = `${safeStem}${suffix}`.replace(/[. ]+$/, "");
  if (!safeName) return fallback;
  // Check the truncated name too: trimming can leave a reserved device name.
  return /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.| *$)/i.test(safeName) ? `_${safeName}` : safeName;
}

/**
 * Bidirectional Feishu (Lark) Bot adapter using the official WebSocket long-connection
 * SDK (`@larksuiteoapi/node-sdk`), requiring no public callback URL.
 */
export class FeishuGatewayAdapter implements ImGatewayAdapter {
  readonly platform = "feishu" as const;
  readonly accountId: string;
  readonly mode = "bidirectional" as const;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly enableWs: boolean;
  private readonly maxOutboundFileBytes: number;
  private readonly maxOutboundImageBytes: number;
  private running = false;
  private tenantToken = "";
  private tokenExpiresAt = 0;
  private tokenInFlight: Promise<string> | null = null;
  private lastError?: string;
  private wsError?: string;
  private wsClient: FeishuWsClientLike | null = null;
  private readonly seenMessageIds = new Set<string>();
  private readonly discoveredChats = new Map<string, FeishuDiscoveredChat>();
  private readonly approvalCardsById = new Map<string, ImApprovalCardPayload>();
  private readonly approvalCardsByMessageId = new Map<string, ImApprovalCardPayload>();
  private readonly questionCards = new Map<string, QuestionCardState>();

  constructor(private readonly options: FeishuAdapterOptions) {
    this.accountId = options.accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://open.feishu.cn").replace(/\/+$/, "");
    this.enableWs = options.enableWs ?? true;
    this.maxOutboundFileBytes = options.maxOutboundFileBytes ?? MAX_OUTBOUND_FILE_BYTES;
    this.maxOutboundImageBytes = options.maxOutboundImageBytes ?? MAX_OUTBOUND_IMAGE_BYTES;
    try {
      const stored = options.discoveredChats?.load() ?? [];
      for (const chat of stored.reverse()) this.discoveredChats.set(chat.chatId, chat);
    } catch {
      console.warn("[FeishuGatewayAdapter] Failed to load discovered chats");
    }
  }

  private redactString(input: string): string {
    let msg = input;
    if (this.options.appSecret) {
      msg = msg.split(this.options.appSecret).join("[REDACTED]");
      const encoded = encodeURIComponent(this.options.appSecret);
      if (encoded !== this.options.appSecret) msg = msg.split(encoded).join("[REDACTED]");
    }
    if (this.tenantToken) {
      msg = msg.split(this.tenantToken).join("[REDACTED]");
      const encoded = encodeURIComponent(this.tenantToken);
      if (encoded !== this.tenantToken) msg = msg.split(encoded).join("[REDACTED]");
    }
    return msg;
  }

  private redactError(err: unknown): Error {
    const raw = err instanceof Error ? err.message : String(err);
    return new Error(this.redactString(raw));
  }

  private createSafeLogger(): lark.Logger {
    const format = (args: unknown[]) =>
      args
        .map((arg) => {
          if (arg instanceof Error) return this.redactString(arg.message);
          if (typeof arg === "string") return this.redactString(arg);
          try {
            return this.redactString(JSON.stringify(arg));
          } catch {
            return "[unserializable]";
          }
        })
        .join(" ");
    return {
      error: (...msg: unknown[]) => {
        const line = format(msg);
        if (line) console.warn(`[FeishuWS:${this.accountId}] ${line}`);
      },
      warn: (...msg: unknown[]) => {
        const line = format(msg);
        if (line) console.warn(`[FeishuWS:${this.accountId}] ${line}`);
      },
      info: () => {},
      debug: () => {},
      trace: () => {},
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.lastError = undefined;
    this.wsError = undefined;

    if (!this.enableWs) {
      this.running = true;
      return;
    }

    const appId = this.options.appId.trim();
    if (!this.options.createWsClient && !/^cli_[0-9a-fA-F]{16}$/.test(appId)) {
      const err = new Error("Invalid Feishu App ID format (expected cli_ followed by 16 hex characters)");
      this.wsError = err.message;
      this.lastError = err.message;
      throw err;
    }

    this.running = true;

    const eventDispatcher = new lark.EventDispatcher({
      logger: this.createSafeLogger(),
      loggerLevel: lark.LoggerLevel.warn,
    }).register({
      "im.message.receive_v1": async (data: FeishuMessageEvent) => {
        const handling = this.processMessageEvent(data).catch((err) => {
          const safe = this.redactError(err);
          this.lastError = safe.message;
          console.warn(`[FeishuGatewayAdapter:${this.accountId}] Failed to handle inbound message:`, safe.message);
        });
        // Acknowledge attachment events before waiting on network and disk I/O.
        if (!isInboundAttachmentType(data.message?.message_type)) await handling;
      },
      "card.action.trigger": async (data: FeishuCardActionEvent) => {
        return await this.processCardActionEvent(data);
      },
    });

    let client: FeishuWsClientLike | null = null;
    const isCurrentClient = () => client !== null && this.wsClient === client;
    const onReady = () => {
      if (!isCurrentClient() || !this.running) return;
      this.wsError = undefined;
      this.lastError = undefined;
    };
    const onError = (err: unknown) => {
      if (!isCurrentClient()) return;
      const safe = this.redactError(err);
      this.wsError = safe.message;
      this.lastError = safe.message;
      this.running = false;
      const deadClient = this.wsClient;
      this.wsClient = null;
      if (deadClient) {
        try {
          deadClient.close({ force: true });
        } catch {
          // Ignore close errors after terminal WS error.
        }
      }
      console.warn(`[FeishuGatewayAdapter:${this.accountId}] WebSocket error:`, safe.message);
    };
    const onReconnecting = () => {
      // Keep running flag true while SDK reconnects automatically.
    };
    const onReconnected = () => {
      if (!isCurrentClient() || !this.running) return;
      this.wsError = undefined;
      this.lastError = undefined;
    };

    client = this.options.createWsClient
      ? this.options.createWsClient({
          appId,
          appSecret: this.options.appSecret,
          onReady,
          onError,
          onReconnecting,
          onReconnected,
        })
      : new lark.WSClient({
          appId,
          appSecret: this.options.appSecret,
          domain: this.apiBaseUrl,
          autoReconnect: true,
          loggerLevel: lark.LoggerLevel.warn,
          logger: this.createSafeLogger(),
          onReady,
          onError,
          onReconnecting,
          onReconnected,
        });

    this.wsClient = client;
    try {
      await client.start({ eventDispatcher });
    } catch (err) {
      const safe = this.redactError(err);
      this.wsError = safe.message;
      this.lastError = safe.message;
      try {
        client.close({ force: true });
      } catch {
        // Ignore close errors after failed start.
      }
      if (this.wsClient === client) this.wsClient = null;
      this.running = false;
      throw safe;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wsError = undefined;
    const client = this.wsClient;
    this.wsClient = null;
    if (client) {
      try {
        client.close({ force: true });
      } catch {
        // Ignore close errors during shutdown.
      }
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  private saveDiscoveredChat(chat: FeishuDiscoveredChat): void {
    setBounded(this.discoveredChats, chat.chatId, chat, MAX_DISCOVERED_CHATS);
    try {
      this.options.discoveredChats?.save(chat);
    } catch {
      console.warn("[FeishuGatewayAdapter] Failed to save a discovered chat");
    }
  }

  private recordDiscoveredChat(chatId: string, kind?: "group" | "p2p"): void {
    const existing = this.discoveredChats.get(chatId);
    this.saveDiscoveredChat({
      ...existing,
      chatId,
      kind: kind ?? existing?.kind ?? "group",
      lastSeenAt: new Date().toISOString(),
      discovered: true,
    });
  }

  private async fetchChatNameSilently(chatId: string): Promise<void> {
    try {
      const token = await this.getTenantAccessToken({ updateLastError: false });
      const res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        code?: number;
        data?: { name?: string; description?: string };
      };
      if (data.code !== undefined && data.code !== 0) return;
      const existing = this.discoveredChats.get(chatId);
      if (!existing) return;
      const name = typeof data.data?.name === "string" && data.data.name.trim() ? data.data.name.trim() : undefined;
      const description =
        typeof data.data?.description === "string" && data.data.description.trim()
          ? data.data.description.trim()
          : undefined;
      if (name || description) {
        this.saveDiscoveredChat({
          ...existing,
          ...(name ? { name } : {}),
          ...(description ? { description } : {}),
        });
      }
    } catch {
      // Best-effort metadata lookup; do not disturb message handling or lastError.
    }
  }

  /** Exposed for deterministic unit testing of `im.message.receive_v1`. */
  async processMessageEvent(data: FeishuMessageEvent): Promise<boolean> {
    const message = data?.message;
    const chatId = typeof message?.chat_id === "string" ? message.chat_id.trim() : "";
    const messageId = typeof message?.message_id === "string" ? message.message_id.trim() : "";
    if (!message || !chatId || !messageId) return false;

    // Ignore bot/app messages to prevent echo loops.
    if (data.sender?.sender_type === "app") return false;

    // Record discovered chat even if the message itself is non-text, so users can bind p2p/group chats easily.
    const kind: "group" | "p2p" = message.chat_type === "p2p" ? "p2p" : "group";
    this.recordDiscoveredChat(chatId, kind);
    if (kind === "group" && !this.discoveredChats.get(chatId)?.name) {
      void this.fetchChatNameSilently(chatId);
    }

    // Deduplicate by message_id (bounded FIFO set).
    if (this.seenMessageIds.has(messageId)) return false;
    addBounded(this.seenMessageIds, messageId, MAX_SEEN_MESSAGES);

    const type = message.message_type;
    if (type !== "text" && !isInboundAttachmentType(type)) return false;
    if (typeof message.content !== "string") return false;

    let content: { text?: unknown; image_key?: unknown; file_key?: unknown; file_name?: unknown; file_size?: unknown } | null;
    try {
      content = JSON.parse(message.content);
    } catch {
      return false;
    }

    const context = {
      platform: "feishu" as const,
      accountId: this.accountId,
      externalId: chatId,
      externalMessageId: messageId,
      chatKind: kind,
    };
    if (type !== "text") {
      const resourceKey = type === "image" ? content?.image_key : content?.file_key;
      const key = typeof resourceKey === "string" ? resourceKey.trim() : "";
      if (!key || !this.options.onInboundMessage) return false;
      const acceptsAttachment = this.options.acceptsInboundAttachment?.(chatId);
      if (acceptsAttachment === false || (type !== "image" && acceptsAttachment !== true)) return false;

      let attachment: ImInboundAttachment;
      try {
        const stem = `feishu-${messageId.replace(/[^\w-]/g, "_").slice(0, 80)}`;
        const fileSize = content?.file_size;
        const declaredBytes = typeof fileSize === "number" || typeof fileSize === "string" ? Number(fileSize) : undefined;
        const { bytes, mimeType } = await this.downloadMessageResource(messageId, key, type, declaredBytes);
        if (type === "image") {
          const image = identifyImage(bytes);
          if (!image) throw new Error("无法识别飞书图片格式 / Unsupported Feishu image format");
          attachment = { name: `${stem}.${image.extension}`, mimeType: image.mimeType, bytes };
        } else if (type === "media") {
          const videoMime = mimeType.startsWith("video/") ? mimeType : "video/mp4";
          const name = sanitizeInboundFileName(content?.file_name, stem, videoExtensions.get(videoMime) ?? ".mp4");
          attachment = { name, mimeType: videoMime, bytes };
        } else if (type === "audio") {
          // Feishu voice messages use Opus, even if the download has a generic Content-Type.
          const audioMime = mimeType === "application/ogg" ? "audio/ogg" : mimeType;
          const extension = audioExtensions.get(audioMime);
          attachment = { name: `${stem}${extension ?? ".opus"}`, mimeType: extension ? audioMime : "audio/ogg", bytes };
        } else {
          attachment = { name: sanitizeInboundFileName(content?.file_name, stem), mimeType, bytes };
        }
      } catch (err) {
        const safe = this.redactError(err);
        this.lastError = safe.message;
        if (type !== "image" && !(err instanceof CodedError)) {
          const locale = this.options.getLocale?.();
          const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
          this.lastError = timedOut ? formatMessage("feishu.fileDownloadTimeout", locale)
            : formatMessage("feishu.fileDownloadFailed", locale, { reason: safe.message });
        }
        this.seenMessageIds.delete(messageId);
        return false;
      }
      await this.options.onInboundMessage({ ...context, text: "", attachments: [attachment] });
      if (!this.wsError) this.lastError = undefined;
      return true;
    }

    if (typeof content?.text !== "string") return false;
    let text = content.text;
    if (Array.isArray(message.mentions)) {
      for (const mention of message.mentions) {
        if (typeof mention?.key === "string" && mention.key) {
          text = text.split(mention.key).join("");
        }
      }
    }
    text = text.replace(/@_user_\d+/g, "").trim();
    if (!text) return false;

    const controlCommand = parseDesktopControlCommand(text);
    if (controlCommand && this.options.onDesktopControlCommand) {
      const outcome = await this.options.onDesktopControlCommand({
        platform: "feishu",
        accountId: this.accountId,
        externalId: chatId,
        externalMessageId: messageId,
        action: controlCommand.action,
        force: controlCommand.force,
      });
      if (outcome.handled) {
        if (outcome.message) {
          try {
            await this.sendMessage(chatId, outcome.message, {
              idempotencyKey: `desktop-control:${messageId}`.slice(0, 50),
            });
          } catch (err) {
            this.lastError = this.redactError(err).message;
          }
        }
        return true;
      }
      return false;
    }

    await this.options.onInboundMessage?.({
      ...context,
      text: text.slice(0, MAX_INBOUND_TEXT_LENGTH),
    });
    return true;
  }

  private async downloadMessageResource(
    messageId: string, key: string, type: InboundAttachmentType, declaredBytes?: number
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    const locale = this.options.getLocale?.();
    const tooLarge = () => type === "image"
      ? new Error("飞书图片超过 25 MB / Feishu image exceeds 25 MB")
      : new CodedError("feishu.fileTooLarge", { limit: MAX_INBOUND_RESOURCE_MIB }, 413, locale);
    if (type !== "image" && declaredBytes !== undefined && declaredBytes > MAX_INBOUND_RESOURCE_BYTES) throw tooLarge();

    const token = await this.getTenantAccessToken({ updateLastError: false });
    const resource = `${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}`;
    const resourceType = type === "image" ? "image" : "file";
    const res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/messages/${resource}?type=${resourceType}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok || Number(res.headers.get("content-length")) > MAX_INBOUND_RESOURCE_BYTES) {
      await res.body?.cancel().catch(() => {});
      if (res.ok) throw tooLarge();
      const reason = `HTTP ${res.status}`;
      if (type === "image") throw new Error(`飞书图片下载失败 / Feishu image download failed (${reason})`);
      throw new CodedError("feishu.fileDownloadFailed", { reason }, 502, locale);
    }
    const mimeType = res.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() || "application/octet-stream";
    if ((type === "media" || type === "audio") && (mimeType === "application/json" || mimeType === "text/html")) {
      await res.body?.cancel().catch(() => {});
      throw new CodedError("feishu.invalidMediaResponse", undefined, 502, locale);
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_INBOUND_RESOURCE_BYTES) {
            await reader.cancel().catch(() => {});
            throw tooLarge();
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (type !== "image" && size === 0) throw new CodedError("feishu.fileDownloadEmpty", undefined, 502, locale);
    return { bytes: Buffer.concat(chunks, size), mimeType };
  }

  /** Exposed for deterministic unit testing of `card.action.trigger`. */
  async processCardActionEvent(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse> {
    const parsed = parseCardActionValue(event?.action?.value);
    if (!parsed) return toast("error", "无效的审批参数", "Invalid approval payload");

    const chatId = (event.context?.open_chat_id || event.open_chat_id || "").trim();
    const messageId = (event.context?.open_message_id || event.open_message_id || "").trim();
    const senderId = event.operator?.open_id || event.operator?.user_id || event.open_id || event.user_id;
    const senderName = event.operator?.name;

    if ("offerAction" in parsed) {
      const action = parseImOfferAction(parsed.offerAction);
      let result: ImOfferDecisionResult;
      try {
        result = !action ? "invalidChoice" : !chatId || !messageId || !senderId ? "notInChat"
          : this.options.onOfferDecision?.({
              ...action, platform: "feishu", accountId: this.accountId, externalId: chatId, messageId, senderId,
            }) ?? "unavailable";
      } catch {
        result = "failed";
      }
      const message = `imOffer.feedback.${result}` as const;
      const response = toast(result === "accepted" || result === "rejected" ? "success" : result === "failed" ? "error" : "warning",
        formatMessage(message, "zh-CN"), formatMessage(message, "en-US"));
      if (response.toast) response.toast.content = formatMessage(message, this.options.getLocale?.());
      return response;
    }

    if (!chatId) return toast("error", "缺少会话上下文", "Missing chat context");

    this.recordDiscoveredChat(chatId);

    const context = {
      platform: "feishu" as const,
      accountId: this.accountId,
      externalId: chatId,
      approvalId: parsed.approvalId,
      ...(messageId ? { messageId } : {}),
      ...(senderId ? { senderId } : {}),
      ...(senderName ? { senderName } : {}),
    };
    if ("questionAction" in parsed) return this.processQuestionAction(parsed, context);
    return this.resolveApproval({ ...context, decision: parsed.decision });
  }

  private async processQuestionAction(
    action: FeishuQuestionAction,
    context: Omit<ImApprovalDecisionEvent, "decision" | "answers">
  ): Promise<FeishuCardCallbackResponse> {
    const messageId = context.messageId ?? "";
    const state = this.questionCards.get(messageId);
    if (!state || state.chatId !== context.externalId || state.card.approvalId !== action.approvalId) {
      return toast("warning", "此提问卡片已不可用，请在 haoAgent 中查看", "This question card is unavailable. Open haoAgent to view it.");
    }
    if (state.submitting) return toast("info", "正在提交", "Submitting");

    const { approvalId, questions } = state.card;
    const current = () => ({ card: { type: "raw" as const, data: this.renderQuestionCard(approvalId, questions, state) } });
    const questionIndex = state.answers.length;
    const question = questions[questionIndex];
    if (action.questionIndex !== questionIndex || action.revision !== state.revision) return current();

    let answer = "";
    if (action.questionAction === "select") {
      const option = question.options[action.optionIndex];
      if (!option) return toast("error", "无效选项", "Invalid option");
      if (question.multiSelect) {
        if (!state.selected.delete(action.optionIndex)) state.selected.add(action.optionIndex);
        state.revision++;
        return current();
      }
      answer = option.label;
    } else if (action.questionAction === "submit") {
      if (!question.multiSelect || !state.selected.size) return toast("warning", "请至少选择一项", "Select at least one option");
      answer = [...state.selected].map((index) => question.options[index].label).join(", ");
    }

    const skip = action.questionAction === "skip";
    if (!skip && questionIndex + 1 < questions.length) {
      state.answers.push(answer);
      state.selected.clear();
      state.revision++;
      return current();
    }

    const answers = skip ? undefined : Object.fromEntries(questions.map(({ question }, index) => [
      question, index === questionIndex ? answer : state.answers[index],
    ]));
    state.submitting = true;
    try {
      const result = await this.resolveApproval({ ...context, decision: skip ? "deny" : "allow", ...(answers && { answers }) }, state.card);
      if (result.card) this.questionCards.delete(messageId);
      return result;
    } finally {
      state.submitting = false;
    }
  }

  private async resolveApproval(event: ImApprovalDecisionEvent, questionCard?: ImApprovalCardPayload): Promise<FeishuCardCallbackResponse> {
    if (!this.options.onApprovalDecision) return toast("warning", "审批处理器不可用", "Approval handler unavailable");

    let outcome: { ok: boolean; message?: string };
    try {
      outcome = await this.options.onApprovalDecision(event);
    } catch (err) {
      const safe = this.redactError(err);
      return {
        toast: {
          type: "error",
          content: safe.message.slice(0, 120),
          i18n: {
            zh_cn: `审批失败：${safe.message.slice(0, 80)}`,
            en_us: `Approval failed: ${safe.message.slice(0, 80)}`,
          },
        },
      };
    }

    const { approvalId, decision, messageId } = event;
    const cachedCard = questionCard ?? (messageId ? this.approvalCardsByMessageId.get(messageId) : undefined) ??
      this.approvalCardsById.get(approvalId);

    if (outcome.ok) {
      const allowed = decision === "allow";
      const isQuestion = Boolean(cachedCard?.questions?.length);
      const defaultMsg = allowed ? "Approved" : "Denied";
      const feedback = isQuestion ? (allowed ? "Answers submitted" : "Question skipped") : outcome.message || defaultMsg;
      const zhMsg = isQuestion ? (allowed ? "已提交答案" : "已跳过提问") : (allowed ? "已批准" : "已拒绝");
      const statusCard = this.buildResolvedApprovalCard(
        allowed ? "[Approval allowed]" : "[Approval denied]",
        cachedCard
      );
      return {
        toast: {
          type: "success",
          content: feedback,
          i18n: {
            zh_cn: zhMsg,
            en_us: feedback,
          },
        },
        card: {
          type: "raw",
          data: statusCard,
        },
      };
    }

    const feedback = outcome.message || "Already resolved";
    const isExpired = /expired/i.test(feedback);
    const isResolved = /already resolved/i.test(feedback) || isExpired;
    const zhFeedback =
      feedback === "Unmapped chat"
        ? "该会话未绑定 haoAgent 频道"
        : feedback === "Not found in this channel"
          ? "当前频道未找到该审批"
          : isExpired
            ? "该审批已过期"
            : isResolved
              ? "该审批已处理"
              : feedback;

    return {
      toast: {
        type: "warning",
        content: feedback,
        i18n: {
          zh_cn: zhFeedback,
          en_us: feedback,
        },
      },
      ...(isResolved
        ? {
            card: {
              type: "raw" as const,
              data: this.buildResolvedApprovalCard(`[Approval ${feedback}]`, cachedCard),
            },
          }
        : {}),
    };
  }

  private renderQuestionCard(approvalId: string, questions: UserQuestion[], draft?: FeishuQuestionDraft) {
    return renderFeishuQuestionCard(approvalId, questions, draft, this.options.redactQuestionText ?? ((text) => text));
  }

  buildApprovalCardPayload(card: ImApprovalCardPayload): Record<string, unknown> {
    if (card.questions?.length) return this.renderQuestionCard(card.approvalId, card.questions);
    const headerTitle = card.danger
      ? "haoAgent 紧急审批 / Urgent Approval"
      : "haoAgent 审批提醒 / Needs Approval";
    return {
      config: {
        wide_screen_mode: true,
        update_multi: true,
      },
      header: {
        template: card.danger ? "red" : "orange",
        title: {
          tag: "plain_text",
          content: headerTitle,
        },
      },
      elements: [
        {
          tag: "markdown",
          content: card.summary || "请确认此操作 / Please review this request.",
        },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              type: "primary",
              text: {
                tag: "plain_text",
                content: "批准 Approve",
              },
              value: {
                approvalId: card.approvalId,
                decision: "allow",
              },
            },
            {
              tag: "button",
              type: "danger",
              text: {
                tag: "plain_text",
                content: "拒绝 Deny",
              },
              value: {
                approvalId: card.approvalId,
                decision: "deny",
              },
            },
          ],
        },
      ],
    };
  }

  buildResolvedApprovalCard(statusText: string, original?: ImApprovalCardPayload): Record<string, unknown> {
    const meta = parseApprovalStatusText(statusText);
    if (original?.questions?.length) {
      meta.title = "haoAgent 提问 / Question";
      if (meta.template === "green") meta.label = "已提交答案 / Answers submitted";
      if (meta.template === "red") meta.label = "已跳过提问 / Question skipped";
    }
    const elements: Array<Record<string, unknown>> = [];
    if (original?.summary) {
      elements.push({
        tag: "markdown",
        content: original.summary,
      });
    }
    elements.push({
      tag: "note",
      elements: [
        {
          tag: "plain_text",
          content: meta.label,
        },
      ],
    });
    return {
      config: {
        wide_screen_mode: true,
        update_multi: true,
      },
      header: {
        template: meta.template,
        title: {
          tag: "plain_text",
          content: meta.title,
        },
      },
      elements,
    };
  }

  private async getTenantAccessToken(options?: { updateLastError?: boolean }): Promise<string> {
    if (this.tenantToken && Date.now() < this.tokenExpiresAt) return this.tenantToken;
    if (this.tokenInFlight) return this.tokenInFlight;
    const updateLastError = options?.updateLastError ?? true;
    const task = this.fetchTenantAccessToken(updateLastError).finally(() => {
      if (this.tokenInFlight === task) this.tokenInFlight = null;
    });
    this.tokenInFlight = task;
    return task;
  }

  private async fetchTenantAccessToken(updateLastError = true): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          app_id: this.options.appId,
          app_secret: this.options.appSecret,
        }),
      });
    } catch (err) {
      const safe = this.redactError(err);
      if (updateLastError) this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const err = new Error(`Feishu token HTTP ${res.status}`);
      if (updateLastError) this.lastError = err.message;
      throw err;
    }
    const data = (await res.json()) as {
      code?: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
    };
    if ((data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
      const err = this.redactError(new Error(`Feishu token error: ${data.msg || data.code || "missing token"}`));
      if (updateLastError) this.lastError = err.message;
      throw err;
    }
    this.tenantToken = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (data.expire ?? 7200) - 120) * 1000;
    if (updateLastError && !this.wsError) this.lastError = undefined;
    return this.tenantToken;
  }

  private async sendRawMessage(
    chatId: string, msgType: string, content: string, options?: ImSendMessageOptions
  ): Promise<{ messageId: string }> {
    const token = await this.getTenantAccessToken();
    const timeout = AbortSignal.timeout(15_000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal,
        body: JSON.stringify({
          receive_id: chatId,
          msg_type: msgType,
          content,
          ...(options?.idempotencyKey ? { uuid: options.idempotencyKey } : {}),
        }),
      });
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const err = new Error(`Feishu sendMessage HTTP ${res.status}`);
      this.lastError = err.message;
      throw err;
    }
    const data = (await res.json()) as { code?: number; msg?: string; data?: { message_id?: string } };
    if (data.code !== undefined && data.code !== 0) {
      const err = this.redactError(new Error(`Feishu sendMessage error: ${data.msg || data.code}`));
      this.lastError = err.message;
      throw err;
    }
    if (!this.wsError) this.lastError = undefined;
    return { messageId: data.data?.message_id ?? "" };
  }

  private createRequestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async extractApiErrorReason(res: Response): Promise<string> {
    const fallback = `HTTP ${res.status}`;
    try {
      const payload = (await res.json()) as { code?: number; msg?: string };
      if (payload?.msg || payload?.code !== undefined) {
        const parts = [`HTTP ${res.status}`];
        if (payload.code !== undefined) parts.push(`code ${payload.code}`);
        if (payload.msg) parts.push(payload.msg);
        return this.redactString(parts.join(": "));
      }
    } catch {
      // Ignore non-JSON error bodies.
    }
    return fallback;
  }

  private async readLocalFileChecked(
    filePath: string,
    maxBytes: number,
    locale?: ResolvedUiLocale,
    signal?: AbortSignal
  ): Promise<{ bytes: Buffer; size: number }> {
    if (signal?.aborted) {
      throw this.redactError(signal.reason ?? new Error("Upload aborted"));
    }
    const readErrorMessage = formatMessage("imAttachment.reason.read_error", locale ?? "zh-CN");
    const toSafeReadError = (err: unknown): Error => {
      const code = (err as NodeJS.ErrnoException)?.code;
      const safe = new Error(
        typeof code === "string" && code ? `${readErrorMessage} (${code})` : readErrorMessage
      );
      this.lastError = safe.message;
      return safe;
    };
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(filePath, "r");
    } catch (err) {
      throw toSafeReadError(err);
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new Error("Attachment target is not a regular file");
      }
      if (stat.size === 0) {
        throw new CodedError("feishu.outboundFileEmpty", undefined, 400, locale);
      }
      if (stat.size > maxBytes) {
        const limit = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
        throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
      }
      const bytes = await handle.readFile();
      if (bytes.byteLength === 0) {
        throw new CodedError("feishu.outboundFileEmpty", undefined, 400, locale);
      }
      if (bytes.byteLength > maxBytes) {
        const limit = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
        throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
      }
      return { bytes, size: bytes.byteLength };
    } catch (err) {
      if (err instanceof CodedError) throw err;
      if (err instanceof Error && err.message === "Attachment target is not a regular file") throw err;
      throw toSafeReadError(err);
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /** Uploads a file to Feishu `POST /open-apis/im/v1/files` and returns its `file_key`. */
  async uploadFile(
    input: { fileName: string; bytes: Buffer; mimeType?: string },
    options?: ImSendMessageOptions
  ): Promise<{ fileKey: string; fileType: FeishuFileType }> {
    const locale = this.options.getLocale?.();
    if (options?.signal?.aborted) {
      throw this.redactError(options.signal.reason ?? new Error("Upload aborted"));
    }
    if (input.bytes.byteLength === 0) {
      throw new CodedError("feishu.outboundFileEmpty", undefined, 400, locale);
    }
    if (input.bytes.byteLength > this.maxOutboundFileBytes) {
      const limit = Math.max(1, Math.round(this.maxOutboundFileBytes / (1024 * 1024)));
      throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
    }

    const safeName = sanitizeInboundFileName(input.fileName, "file");
    const fileType = resolveFeishuFileType(safeName);
    const token = await this.getTenantAccessToken();
    const form = new FormData();
    form.append("file_type", fileType);
    form.append("file_name", safeName);
    form.append(
      "file",
      new Blob([new Uint8Array(input.bytes)], { type: input.mimeType || "application/octet-stream" }),
      safeName
    );

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/files`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: this.createRequestSignal(OUTBOUND_UPLOAD_TIMEOUT_MS, options?.signal),
        body: form,
      });
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const reason = await this.extractApiErrorReason(res);
      const err = new CodedError("feishu.outboundUploadFailed", { reason }, res.status, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    let data: {
      code?: number;
      msg?: string;
      data?: { file_key?: string };
    };
    try {
      data = (await res.json()) as {
        code?: number;
        msg?: string;
        data?: { file_key?: string };
      };
    } catch {
      const err = new CodedError("feishu.outboundUploadFailed", { reason: "invalid JSON response" }, 502, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    if ((data.code !== undefined && data.code !== 0) || !data.data?.file_key) {
      const reason = this.redactString(String(data.msg || data.code || "missing file_key"));
      const err = new CodedError("feishu.outboundUploadFailed", { reason }, 502, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    if (!this.wsError) this.lastError = undefined;
    return { fileKey: data.data.file_key, fileType };
  }

  /** Uploads a bitmap image to Feishu `POST /open-apis/im/v1/images` and returns its `image_key`. */
  async uploadImage(
    input: { fileName: string; bytes: Buffer; mimeType?: string },
    options?: ImSendMessageOptions
  ): Promise<{ imageKey: string }> {
    const locale = this.options.getLocale?.();
    if (options?.signal?.aborted) {
      throw this.redactError(options.signal.reason ?? new Error("Upload aborted"));
    }
    if (input.bytes.byteLength === 0) {
      throw new CodedError("feishu.outboundFileEmpty", undefined, 400, locale);
    }
    if (input.bytes.byteLength > this.maxOutboundImageBytes) {
      const limit = Math.max(1, Math.round(this.maxOutboundImageBytes / (1024 * 1024)));
      throw new CodedError("feishu.outboundImageTooLarge", { limit }, 413, locale);
    }

    const safeName = sanitizeInboundFileName(input.fileName, "image", ".png");
    const token = await this.getTenantAccessToken();
    const form = new FormData();
    form.append("image_type", "message");
    form.append(
      "image",
      new Blob([new Uint8Array(input.bytes)], { type: input.mimeType || "application/octet-stream" }),
      safeName
    );

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/images`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: this.createRequestSignal(OUTBOUND_UPLOAD_TIMEOUT_MS, options?.signal),
        body: form,
      });
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const reason = await this.extractApiErrorReason(res);
      const err = new CodedError("feishu.outboundUploadFailed", { reason }, res.status, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    let data: {
      code?: number;
      msg?: string;
      data?: { image_key?: string };
    };
    try {
      data = (await res.json()) as {
        code?: number;
        msg?: string;
        data?: { image_key?: string };
      };
    } catch {
      const err = new CodedError("feishu.outboundUploadFailed", { reason: "invalid JSON response" }, 502, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    if ((data.code !== undefined && data.code !== 0) || !data.data?.image_key) {
      const reason = this.redactString(String(data.msg || data.code || "missing image_key"));
      const err = new CodedError("feishu.outboundUploadFailed", { reason }, 502, locale);
      this.lastError = this.redactString(err.message);
      throw err;
    }
    if (!this.wsError) this.lastError = undefined;
    return { imageKey: data.data.image_key };
  }

  async sendFileMessage(
    chatId: string,
    fileKey: string,
    options?: ImSendMessageOptions
  ): Promise<{ messageId: string }> {
    return this.sendRawMessage(chatId, "file", JSON.stringify({ file_key: fileKey }), options);
  }

  async sendImageMessage(
    chatId: string,
    imageKey: string,
    options?: ImSendMessageOptions
  ): Promise<{ messageId: string }> {
    return this.sendRawMessage(chatId, "image", JSON.stringify({ image_key: imageKey }), options);
  }

  async sendAttachment(
    chatId: string,
    attachment: ImOutboundAttachment,
    options?: ImSendMessageOptions
  ): Promise<ImSendAttachmentResult> {
    const locale = this.options.getLocale?.();
    if (options?.signal?.aborted) {
      throw this.redactError(options.signal.reason ?? new Error("Upload aborted"));
    }

    const safeName = sanitizeInboundFileName(attachment.name, attachment.kind === "image" ? "image" : "file");
    let sendAsImage = attachment.kind !== "file" && isFeishuBitmapImage(safeName, attachment.mimeType);

    if (sendAsImage && attachment.size !== undefined && attachment.size > this.maxOutboundImageBytes) {
      if (attachment.size <= this.maxOutboundFileBytes) {
        sendAsImage = false;
      } else {
        const limit = Math.max(1, Math.round(this.maxOutboundFileBytes / (1024 * 1024)));
        throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
      }
    }

    let bytes: Buffer;
    if (attachment.bytes) {
      bytes = attachment.bytes;
    } else if (attachment.filePath) {
      const loaded = await this.readLocalFileChecked(
        attachment.filePath,
        this.maxOutboundFileBytes,
        locale,
        options?.signal
      );
      bytes = loaded.bytes;
    } else {
      throw new Error("Attachment is missing both filePath and bytes");
    }

    if (bytes.byteLength === 0) {
      throw new CodedError("feishu.outboundFileEmpty", undefined, 400, locale);
    }
    if (sendAsImage && bytes.byteLength > this.maxOutboundImageBytes) {
      if (bytes.byteLength <= this.maxOutboundFileBytes) {
        sendAsImage = false;
      } else {
        const limit = Math.max(1, Math.round(this.maxOutboundFileBytes / (1024 * 1024)));
        throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
      }
    }
    if (!sendAsImage && bytes.byteLength > this.maxOutboundFileBytes) {
      const limit = Math.max(1, Math.round(this.maxOutboundFileBytes / (1024 * 1024)));
      throw new CodedError("feishu.outboundFileTooLarge", { limit }, 413, locale);
    }

    if (sendAsImage) {
      const { imageKey } = await this.uploadImage(
        { fileName: safeName, bytes, mimeType: attachment.mimeType },
        options
      );
      const sent = await this.sendImageMessage(chatId, imageKey, options);
      return { messageId: sent.messageId, msgType: "image", imageKey };
    }

    const { fileKey } = await this.uploadFile(
      { fileName: safeName, bytes, mimeType: attachment.mimeType },
      options
    );
    const sent = await this.sendFileMessage(chatId, fileKey, options);
    return { messageId: sent.messageId, msgType: "file", fileKey };
  }

  async sendMessage(chatId: string, text: string, options?: ImSendMessageOptions): Promise<{ messageId: string }> {
    const chunks: string[] = [];
    let current = "";
    for (const line of text.split(/(?<=\n)/)) {
      const candidate = current + line;
      if (Buffer.byteLength(candidate, "utf8") <= FEISHU_MAX_TEXT_BYTES || !current) {
        if (Buffer.byteLength(candidate, "utf8") <= FEISHU_MAX_TEXT_BYTES) {
          current = candidate;
          continue;
        }
      }
      if (current) chunks.push(current);
      current = "";
      let rest = line;
      while (Buffer.byteLength(rest, "utf8") > FEISHU_MAX_TEXT_BYTES) {
        let cut = Math.min(rest.length, FEISHU_MAX_TEXT_BYTES);
        while (cut > 0 && Buffer.byteLength(rest.slice(0, cut), "utf8") > FEISHU_MAX_TEXT_BYTES) cut--;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
    }
    if (current || chunks.length === 0) chunks.push(current);
    let last = "";
    for (let index = 0; index < chunks.length; index++) {
      const idempotencyKey = options?.idempotencyKey ? `${options.idempotencyKey}:${index}` : undefined;
      const sent = await this.sendRawMessage(chatId, "text", JSON.stringify({ text: chunks[index] }), {
        ...options,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      last = sent.messageId;
    }
    return { messageId: last };
  }

  async editMessage(_chatId: string, messageId: string, text: string): Promise<void> {
    this.questionCards.delete(messageId);
    const originalCard = this.approvalCardsByMessageId.get(messageId);
    await this.patchInteractiveCard(messageId, this.buildResolvedApprovalCard(text, originalCard));
  }

  private async patchInteractiveCard(messageId: string, updatedCard: Record<string, unknown>): Promise<void> {
    const token = await this.getTenantAccessToken();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          content: JSON.stringify(updatedCard),
        }),
      });
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const err = new Error(`Feishu editMessage HTTP ${res.status}`);
      this.lastError = err.message;
      throw err;
    }
    try {
      const data = (await res.json()) as { code?: number; msg?: string };
      if (data.code !== undefined && data.code !== 0) {
        const err = this.redactError(new Error(`Feishu editMessage error: ${data.msg || data.code}`));
        this.lastError = err.message;
        throw err;
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Feishu editMessage error:")) throw err;
    }
    if (!this.wsError) this.lastError = undefined;
  }

  private buildOfferCard(card: ImOfferCardPayload): Record<string, unknown> {
    const template = card.status === "pending" ? "orange" : card.status === "accepted" ? "green"
      : card.status === "rejected" ? "red" : "grey";
    const textPart = (content: string) => ({ tag: "plain_text", content });
    return {
      config: { wide_screen_mode: true, update_multi: true },
      header: { template, title: textPart(card.heading) },
      elements: [
        ...[card.title, card.summary === card.title ? "" : card.summary].filter(Boolean)
          .map((content) => ({ tag: "div", text: textPart(content) })),
        ...card.actions.map(({ label, style, data }) => ({
          tag: "action",
          actions: [{ tag: "button", type: style, text: textPart(label), value: { offerAction: data } }],
        })),
        { tag: "note", elements: [textPart(card.footer)] },
      ],
    };
  }

  async sendOfferCard(chatId: string, card: ImOfferCardPayload): Promise<{ messageId: string }> {
    return this.sendRawMessage(chatId, "interactive", JSON.stringify(this.buildOfferCard(card)));
  }

  async updateOfferCard(_chatId: string, messageId: string, card: ImOfferCardPayload): Promise<void> {
    await this.patchInteractiveCard(messageId, this.buildOfferCard(card));
  }

  async sendApprovalCard(chatId: string, card: ImApprovalCardPayload): Promise<{ messageId: string }> {
    const cardPayload = this.buildApprovalCardPayload(card);
    const sent = await this.sendRawMessage(chatId, "interactive", JSON.stringify(cardPayload));
    setBounded(this.approvalCardsById, card.approvalId, card, MAX_CACHED_CARDS);
    if (sent.messageId) {
      setBounded(this.approvalCardsByMessageId, sent.messageId, card, MAX_CACHED_CARDS);
      if (card.questions?.length) {
        setBounded(this.questionCards, sent.messageId, {
          chatId,
          card: { ...card, questions: card.questions },
          answers: [],
          selected: new Set<number>(),
          revision: 0,
          submitting: false,
        }, MAX_CACHED_CARDS);
      }
    }
    return sent;
  }

  listDiscoveredChats(): FeishuDiscoveredChat[] {
    return Array.from(this.discoveredChats.values()).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  async listChats(): Promise<FeishuChatSummary[]> {
    const merged = new Map<string, FeishuChatSummary>();
    let apiError: Error | null = null;

    try {
      const token = await this.getTenantAccessToken();
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_CHAT_LIST_PAGES; page++) {
        const params = new URLSearchParams({ page_size: "100" });
        if (pageToken) params.set("page_token", pageToken);
        const res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/chats?${params.toString()}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          throw new Error(`Feishu listChats HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          code?: number;
          msg?: string;
          data?: {
            items?: Array<{ chat_id?: string; name?: string; description?: string }>;
            has_more?: boolean;
            page_token?: string;
          };
        };
        if (data.code !== undefined && data.code !== 0) {
          throw this.redactError(new Error(`Feishu listChats error: ${data.msg || data.code}`));
        }
        for (const item of data.data?.items ?? []) {
          const chatId = typeof item.chat_id === "string" ? item.chat_id.trim() : "";
          if (!chatId) continue;
          const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
          const description =
            typeof item.description === "string" && item.description.trim() ? item.description.trim() : undefined;
          merged.set(chatId, {
            chatId,
            kind: "group",
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
            discovered: false,
          });
        }
        if (!data.data?.has_more || !data.data?.page_token) break;
        pageToken = data.data.page_token;
      }
      if (!this.wsError) this.lastError = undefined;
    } catch (err) {
      apiError = this.redactError(err);
      this.lastError = apiError.message;
    }

    for (const [chatId, disc] of this.discoveredChats.entries()) {
      const existing = merged.get(chatId);
      if (existing) {
        merged.set(chatId, {
          ...existing,
          lastSeenAt: disc.lastSeenAt,
          ...(!existing.name && disc.name ? { name: disc.name } : {}),
        });
      } else {
        merged.set(chatId, { ...disc, discovered: true });
      }
    }

    if (apiError && merged.size === 0) {
      throw apiError;
    }

    return Array.from(merged.values()).sort((a, b) => {
      if (a.lastSeenAt && b.lastSeenAt) return b.lastSeenAt.localeCompare(a.lastSeenAt);
      if (a.lastSeenAt) return -1;
      if (b.lastSeenAt) return 1;
      return (a.name ?? a.chatId).localeCompare(b.name ?? b.chatId);
    });
  }
}
