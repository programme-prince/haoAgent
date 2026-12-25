import * as lark from "@larksuiteoapi/node-sdk";
import { DEFAULT_FEISHU_ACCOUNT_ID, type FeishuChatSummary } from "@haoagent/shared";
import type {
  ImApprovalCardPayload,
  ImApprovalDecisionEvent,
  ImGatewayAdapter,
  ImInboundMessageEvent,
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
  onApprovalDecision?: (event: ImApprovalDecisionEvent) => Promise<{ ok: boolean; message?: string }>;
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
const MAX_DISCOVERED_CHATS = 500;
const MAX_CACHED_CARDS = 200;
const MAX_INBOUND_TEXT_LENGTH = 8000;
const MAX_CHAT_LIST_PAGES = 5;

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

function parseCardActionValue(raw: unknown): { approvalId: string; decision: "allow" | "deny" } | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as { approvalId?: unknown; decision?: unknown };
  const approvalId = typeof rec.approvalId === "string" ? rec.approvalId.trim() : "";
  const decision = rec.decision;
  if (!approvalId || (decision !== "allow" && decision !== "deny")) return null;
  return { approvalId, decision };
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
  private running = false;
  private tenantToken = "";
  private tokenExpiresAt = 0;
  private tokenInFlight: Promise<string> | null = null;
  private lastError?: string;
  private wsError?: string;
  private wsClient: FeishuWsClientLike | null = null;
  private readonly seenMessageIds = new Set<string>();
  private readonly discoveredChats = new Map<string, FeishuChatSummary>();
  private readonly approvalCardsById = new Map<string, ImApprovalCardPayload>();
  private readonly approvalCardsByMessageId = new Map<string, ImApprovalCardPayload>();

  constructor(private readonly options: FeishuAdapterOptions) {
    this.accountId = options.accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://open.feishu.cn").replace(/\/+$/, "");
    this.enableWs = options.enableWs ?? true;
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
        try {
          await this.processMessageEvent(data);
        } catch (err) {
          const safe = this.redactError(err);
          this.lastError = safe.message;
          console.warn(`[FeishuGatewayAdapter:${this.accountId}] Failed to handle inbound message:`, safe.message);
        }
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

  private recordDiscoveredChat(chatId: string, kind?: "group" | "p2p", name?: string): void {
    const existing = this.discoveredChats.get(chatId);
    const entry: FeishuChatSummary = {
      chatId,
      kind: kind ?? existing?.kind ?? "group",
      ...(name || existing?.name ? { name: name || existing?.name } : {}),
      ...(existing?.description ? { description: existing.description } : {}),
      lastSeenAt: new Date().toISOString(),
      discovered: true,
    };
    setBounded(this.discoveredChats, chatId, entry, MAX_DISCOVERED_CHATS);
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
        setBounded(
          this.discoveredChats,
          chatId,
          {
            ...existing,
            ...(name ? { name } : {}),
            ...(description ? { description } : {}),
          },
          MAX_DISCOVERED_CHATS
        );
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

    if (message.message_type !== "text") return false;
    if (typeof message.content !== "string") return false;

    let rawText = "";
    try {
      const parsed = JSON.parse(message.content) as { text?: unknown };
      if (typeof parsed.text !== "string") return false;
      rawText = parsed.text;
    } catch {
      return false;
    }

    let text = rawText;
    if (Array.isArray(message.mentions)) {
      for (const mention of message.mentions) {
        if (typeof mention?.key === "string" && mention.key) {
          text = text.split(mention.key).join("");
        }
      }
    }
    text = text.replace(/@_user_\d+/g, "").trim();
    if (!text) return false;

    await this.options.onInboundMessage?.({
      platform: "feishu",
      accountId: this.accountId,
      externalId: chatId,
      externalMessageId: messageId,
      text: text.slice(0, MAX_INBOUND_TEXT_LENGTH),
    });
    return true;
  }

  /** Exposed for deterministic unit testing of `card.action.trigger`. */
  async processCardActionEvent(event: FeishuCardActionEvent): Promise<FeishuCardCallbackResponse> {
    const parsed = parseCardActionValue(event?.action?.value);
    if (!parsed) {
      return {
        toast: {
          type: "error",
          content: "Invalid approval payload",
          i18n: {
            zh_cn: "无效的审批参数",
            en_us: "Invalid approval payload",
          },
        },
      };
    }

    const chatId = (event.context?.open_chat_id || event.open_chat_id || "").trim();
    const messageId = (event.context?.open_message_id || event.open_message_id || "").trim();
    const senderId = event.operator?.open_id || event.operator?.user_id || event.open_id || event.user_id;
    const senderName = event.operator?.name;

    if (!chatId) {
      return {
        toast: {
          type: "error",
          content: "Missing chat context",
          i18n: {
            zh_cn: "缺少会话上下文",
            en_us: "Missing chat context",
          },
        },
      };
    }

    this.recordDiscoveredChat(chatId);

    if (!this.options.onApprovalDecision) {
      return {
        toast: {
          type: "warning",
          content: "Approval handler unavailable",
          i18n: {
            zh_cn: "审批处理器不可用",
            en_us: "Approval handler unavailable",
          },
        },
      };
    }

    let outcome: { ok: boolean; message?: string };
    try {
      outcome = await this.options.onApprovalDecision({
        platform: "feishu",
        accountId: this.accountId,
        externalId: chatId,
        approvalId: parsed.approvalId,
        decision: parsed.decision,
        ...(messageId ? { messageId } : {}),
        ...(senderId ? { senderId } : {}),
        ...(senderName ? { senderName } : {}),
      });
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

    const cachedCard =
      (messageId ? this.approvalCardsByMessageId.get(messageId) : undefined) ??
      this.approvalCardsById.get(parsed.approvalId);

    if (outcome.ok) {
      const defaultMsg = parsed.decision === "allow" ? "Approved" : "Denied";
      const feedback = outcome.message || defaultMsg;
      const zhMsg = parsed.decision === "allow" ? "已批准" : "已拒绝";
      const statusCard = this.buildResolvedApprovalCard(
        parsed.decision === "allow" ? "[Approval allowed]" : "[Approval denied]",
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

  buildApprovalCardPayload(card: ImApprovalCardPayload): Record<string, unknown> {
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

  private async sendRawMessage(chatId: string, msgType: string, content: string): Promise<{ messageId: string }> {
    const token = await this.getTenantAccessToken();
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          receive_id: chatId,
          msg_type: msgType,
          content,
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

  async sendMessage(chatId: string, text: string): Promise<{ messageId: string }> {
    return this.sendRawMessage(chatId, "text", JSON.stringify({ text }));
  }

  async editMessage(_chatId: string, messageId: string, text: string): Promise<void> {
    const token = await this.getTenantAccessToken();
    const originalCard = this.approvalCardsByMessageId.get(messageId);
    const updatedCard = this.buildResolvedApprovalCard(text, originalCard);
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

  async sendApprovalCard(chatId: string, card: ImApprovalCardPayload): Promise<{ messageId: string }> {
    const cardPayload = this.buildApprovalCardPayload(card);
    const sent = await this.sendRawMessage(chatId, "interactive", JSON.stringify(cardPayload));
    setBounded(this.approvalCardsById, card.approvalId, card, MAX_CACHED_CARDS);
    if (sent.messageId) {
      setBounded(this.approvalCardsByMessageId, sent.messageId, card, MAX_CACHED_CARDS);
    }
    return sent;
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
          ...(disc.lastSeenAt ? { lastSeenAt: disc.lastSeenAt } : {}),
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
