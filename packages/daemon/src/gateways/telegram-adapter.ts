import { splitImText, telegramProviderId } from "./im-text.js";
import {
  formatMessage,
  type ImOfferCardPayload,
  type ImOfferDecisionEvent,
  type ImOfferDecisionResult,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import { IM_OFFER_ACTION_PREFIX, parseImOfferAction } from "./im-offer-card.js";
import type {
  ImApprovalCardPayload,
  ImApprovalDecisionEvent,
  ImGatewayAdapter,
  ImInboundMessageEvent,
  ImSendMessageOptions,
} from "./types.js";

export interface TelegramAdapterOptions {
  botToken: string;
  fetchImpl?: typeof fetch;
  enablePolling?: boolean;
  loadOffset?: () => number;
  saveOffset?: (offset: number) => void;
  onInboundMessage?: (event: ImInboundMessageEvent) => Promise<void> | void;
  onApprovalDecision?: (event: ImApprovalDecisionEvent) => Promise<{ ok: boolean; message?: string }>;
  getLocale?: () => ResolvedUiLocale;
  onReconnected?: () => void;
  onOfferDecision?: (event: ImOfferDecisionEvent) => ImOfferDecisionResult;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat?: { id: number };
    message_thread_id?: number;
    text?: string;
    from?: { first_name?: string; username?: string; is_bot?: boolean };
  };
  callback_query?: {
    id: string;
    data?: string;
    from?: { id?: number; username?: string; first_name?: string; is_bot?: boolean };
    message?: { message_id: number; chat?: { id: number }; message_thread_id?: number };
  };
}

function parseTargetChatId(externalId: string): { chatId: string; threadId?: number } {
  const [chatId, threadPart] = externalId.split(":");
  const numThread = threadPart ? Number(threadPart) : NaN;
  return {
    chatId: chatId.trim(),
    ...(Number.isInteger(numThread) && numThread > 0 ? { threadId: numThread } : {}),
  };
}

/**
 * Bidirectional Telegram Bot adapter using long polling (`getUpdates`),
 * requiring no public domain or inbound webhook port.
 */
export class TelegramGatewayAdapter implements ImGatewayAdapter {
  get providerId(): string | undefined {
    return telegramProviderId(this.options.botToken);
  }

  readonly platform = "telegram" as const;
  readonly mode = "bidirectional" as const;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly botToken: string;
  private readonly enablePolling: boolean;
  private running = false;
  private lastError?: string;
  private pollAbort: AbortController | null = null;
  private pollLoopPromise: Promise<void> | null = null;
  private offset = 0;

  constructor(private readonly options: TelegramAdapterOptions) {
    this.botToken = options.botToken;
    this.apiBase = `https://api.telegram.org/bot${options.botToken}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.enablePolling = options.enablePolling ?? true;
    this.offset = options.loadOffset?.() ?? 0;
  }

  private redactError(err: unknown): Error {
    let msg = err instanceof Error ? err.message : String(err);
    if (this.botToken) {
      msg = msg.split(this.botToken).join("[REDACTED]");
      const encoded = encodeURIComponent(this.botToken);
      if (encoded !== this.botToken) msg = msg.split(encoded).join("[REDACTED]");
    }
    return new Error(msg);
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.lastError = undefined;
    if (this.enablePolling) {
      this.pollAbort = new AbortController();
      this.pollLoopPromise = this.runPollLoop(this.pollAbort.signal);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
    if (this.pollLoopPromise) {
      await this.pollLoopPromise.catch(() => {});
      this.pollLoopPromise = null;
    }
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 1000;
    while (this.running && !signal.aborted) {
      try {
        const res = await this.fetchImpl(
          `${this.apiBase}/getUpdates`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
            body: JSON.stringify({
              offset: this.offset,
              timeout: 25,
              allowed_updates: ["message", "callback_query"],
            }),
          }
        );
        if (!res.ok) {
          throw new Error(`Telegram getUpdates HTTP ${res.status}`);
        }
        const data = (await res.json()) as { ok?: boolean; description?: string; result?: TelegramUpdate[] };
        if (data.ok === false) {
          throw new Error(`Telegram getUpdates error: ${data.description || "request failed"}`);
        }
        if (backoffMs > 1000) this.options.onReconnected?.();
        backoffMs = 1000;
        this.lastError = undefined;
        for (const update of data.result ?? []) {
          await this.processUpdate(update);
        }
      } catch (err) {
        if (signal.aborted || !this.running) break;
        const safe = this.redactError(err);
        this.lastError = safe.message;
        await new Promise<void>((resolve) => {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          }, backoffMs);
          timer.unref?.();
          signal.addEventListener("abort", onAbort, { once: true });
        });
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }

  /** Exposed for deterministic unit testing of update handling. */
  async processUpdate(update: TelegramUpdate): Promise<void> {
    const advanceOffset = () => {
      if (update.update_id >= this.offset) {
        this.offset = update.update_id + 1;
        try {
          this.options.saveOffset?.(this.offset);
        } catch {
          // Non-fatal persistence error.
        }
      }
    };

    if (update.message && update.message.chat && typeof update.message.text === "string") {
      if (update.message.from?.is_bot) {
        advanceOffset();
        return;
      }
      const text = update.message.text.trim();
      if (!text) {
        advanceOffset();
        return;
      }
      const externalId = update.message.message_thread_id
        ? `${update.message.chat.id}:${update.message.message_thread_id}`
        : String(update.message.chat.id);
      const senderName = update.message.from?.first_name || update.message.from?.username;
      await this.options.onInboundMessage?.({
        platform: "telegram",
        externalId,
        externalMessageId: String(update.message.message_id),
        text: text.slice(0, 8000),
        ...(senderName ? { senderName } : {}),
      });
      advanceOffset();
      return;
    }

    if (update.callback_query?.data?.startsWith(IM_OFFER_ACTION_PREFIX)) {
      await this.processOfferCallback(update.callback_query);
      advanceOffset();
      return;
    }

    if (update.callback_query?.data && update.callback_query.message?.chat) {
      const match = update.callback_query.data.match(/^apr:(allow|deny):(.+)$/);
      if (!match) {
        advanceOffset();
        return;
      }
      const decision = match[1] as "allow" | "deny";
      const approvalId = match[2];
      const msg = update.callback_query.message;
      const externalId = msg.message_thread_id
        ? `${msg.chat!.id}:${msg.message_thread_id}`
        : String(msg.chat!.id);
      const fromUser = update.callback_query.from;
      let feedback = decision === "allow" ? "Approved" : "Denied";
      let settled = true;
      if (this.options.onApprovalDecision) {
        try {
          const outcome = await this.options.onApprovalDecision({
            platform: "telegram",
            externalId,
            approvalId,
            decision,
            messageId: String(msg.message_id),
            ...(fromUser?.id !== undefined ? { senderId: String(fromUser.id) } : {}),
            ...(fromUser?.username || fromUser?.first_name
              ? { senderName: fromUser.username || fromUser.first_name }
              : {}),
          });
          feedback = outcome.message || (outcome.ok ? feedback : "Already resolved");
        } catch (err) {
          settled = false;
          feedback = this.redactError(err).message;
        }
      }
      await this.postJson("answerCallbackQuery", {
        callback_query_id: update.callback_query.id,
        text: feedback.slice(0, 180),
      }).catch(() => {});
      if (settled) {
        await this.editMessage(externalId, String(msg.message_id), `[Approval ${feedback}]`).catch(() => {});
        advanceOffset();
      }
      return;
    }

    advanceOffset();
  }

  private async processOfferCallback(query: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    const action = parseImOfferAction(query.data ?? "");
    const msg = query.message;
    let result: ImOfferDecisionResult;
    try {
      if (!action) result = "invalidChoice";
      else if (!msg?.chat || !msg.message_id || !query.from?.id || query.from.is_bot) result = "notInChat";
      else {
        const externalId = msg.message_thread_id ? `${msg.chat.id}:${msg.message_thread_id}` : String(msg.chat.id);
        result = this.options.onOfferDecision?.({
          ...action, platform: "telegram", externalId, messageId: String(msg.message_id), senderId: String(query.from.id),
        }) ?? "unavailable";
      }
    } catch {
      result = "failed";
    }
    await this.postJson("answerCallbackQuery", {
      callback_query_id: query.id,
      text: formatMessage(`imOffer.feedback.${result}`, this.options.getLocale?.()),
      show_alert: result !== "accepted" && result !== "rejected",
    }).catch(() => console.warn("[TelegramGatewayAdapter] Failed to acknowledge proposal decision"));
  }

  private async postJson<T>(method: string, payload: Record<string, unknown>, abort?: AbortSignal): Promise<T> {
    let res: Response;
    const timeout = AbortSignal.timeout(15_000);
    try {
      res = await this.fetchImpl(`${this.apiBase}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: abort ? AbortSignal.any([abort, timeout]) : timeout,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      if (method === "editMessageText" && payload.reply_markup) {
        const data = await res.json().catch(() => null) as { description?: string } | null;
        if (data?.description?.includes("message is not modified")) return { ok: true } as T;
      }
      const err = new Error(`Telegram ${method} HTTP ${res.status}`);
      this.lastError = err.message;
      throw err;
    }
    const data = (await res.json()) as { ok?: boolean; description?: string } & T;
    if (data.ok === false) {
      const err = this.redactError(new Error(`Telegram ${method} error: ${data.description || "request failed"}`));
      this.lastError = err.message;
      throw err;
    }
    return data;
  }

  async sendMessage(externalId: string, text: string, options?: ImSendMessageOptions): Promise<{ messageId: string }> {
    const { chatId, threadId } = parseTargetChatId(externalId);
    let messageId = "";
    for (const [index, chunk] of splitImText(text, 4096, (part) => part.length).entries()) {
      const confirmed = options?.getSegmentReceipt?.(index);
      if (confirmed) { messageId = confirmed; continue; }
      const data = await this.postJson<{ result?: { message_id?: number } }>("sendMessage", {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        text: chunk,
      }, options?.signal);
      messageId = String(data.result?.message_id ?? "");
      if (!messageId) throw new Error("Telegram did not return a message ID");
      options?.saveSegmentReceipt?.(index, messageId);
    }
    return { messageId };
  }

  async editMessage(externalId: string, messageId: string, text: string): Promise<void> {
    await this.editText(externalId, messageId, text, true);
  }

  private async editText(externalId: string, messageId: string, text: string, clearKeyboard = false): Promise<void> {
    const { chatId } = parseTargetChatId(externalId);
    const numId = Number(messageId);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw new Error("Invalid Telegram messageId");
    }
    await this.postJson("editMessageText", {
      chat_id: chatId, message_id: numId, text,
      ...(clearKeyboard ? { reply_markup: { inline_keyboard: [] } } : {}),
    });
  }

  private formatOfferText(card: ImOfferCardPayload): string {
    return [card.heading, card.title, card.summary === card.title ? "" : card.summary, card.footer].filter(Boolean).join("\n\n");
  }

  async sendOfferCard(externalId: string, card: ImOfferCardPayload, options?: ImSendMessageOptions): Promise<{ messageId: string }> {
    const { chatId, threadId } = parseTargetChatId(externalId);
    const data = await this.postJson<{ result?: { message_id?: number } }>("sendMessage", {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: this.formatOfferText(card),
      reply_markup: { inline_keyboard: card.actions.map(({ label, data }) => [{ text: label, callback_data: data }]) },
    }, options?.signal);
    return { messageId: String(data.result?.message_id ?? "") };
  }

  async updateOfferCard(externalId: string, messageId: string, card: ImOfferCardPayload): Promise<void> {
    await this.editText(externalId, messageId, this.formatOfferText(card), true);
  }

  async sendApprovalCard(externalId: string, card: ImApprovalCardPayload, options?: ImSendMessageOptions): Promise<{ messageId: string }> {
    const { chatId, threadId } = parseTargetChatId(externalId);
    const allowData = `apr:allow:${card.approvalId}`;
    const denyData = `apr:deny:${card.approvalId}`;
    if (Buffer.byteLength(allowData, "utf8") > 64 || Buffer.byteLength(denyData, "utf8") > 64) {
      throw new Error("Telegram callback_data exceeds 64-byte limit");
    }
    const data = await this.postJson<{ result?: { message_id?: number } }>("sendMessage", {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `[Needs Approval] ${card.summary}`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: allowData },
            { text: "Deny", callback_data: denyData },
          ],
        ],
      },
    }, options?.signal);
    return { messageId: String(data.result?.message_id ?? "") };
  }
}
