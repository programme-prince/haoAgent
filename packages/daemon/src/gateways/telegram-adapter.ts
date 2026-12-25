import type { ImApprovalCardPayload, ImGatewayAdapter } from "./types.js";

export interface TelegramAdapterOptions {
  botToken: string;
  fetchImpl?: typeof fetch;
}

/**
 * Outbound long-polling Telegram Bot adapter (no public domain or inbound port required).
 */
export class TelegramGatewayAdapter implements ImGatewayAdapter {
  readonly platform = "telegram" as const;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private running = false;

  private readonly botToken: string;

  constructor(options: TelegramAdapterOptions) {
    this.botToken = options.botToken;
    this.apiBase = `https://api.telegram.org/bot${options.botToken}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private redactError(err: unknown): Error {
    const msg = err instanceof Error ? err.message : String(err);
    const safe = this.botToken ? msg.split(this.botToken).join("[REDACTED]") : msg;
    return new Error(safe);
  }

  async start(): Promise<void> {
    this.running = true;
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  private async postJson<T>(method: string, payload: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiBase}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw this.redactError(err);
    }
    if (!res.ok) throw new Error(`Telegram ${method} HTTP ${res.status}`);
    const data = (await res.json()) as { ok?: boolean; description?: string } & T;
    if (data.ok === false) {
      throw new Error(`Telegram ${method} error: ${data.description || "request failed"}`);
    }
    return data;
  }

  async sendMessage(chatId: string, text: string): Promise<{ messageId: string }> {
    const data = await this.postJson<{ result?: { message_id?: number } }>("sendMessage", {
      chat_id: chatId,
      text,
    });
    return { messageId: String(data.result?.message_id ?? "") };
  }

  async editMessage(chatId: string, messageId: string, text: string): Promise<void> {
    const numId = Number(messageId);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw new Error("Invalid Telegram messageId");
    }
    await this.postJson("editMessageText", { chat_id: chatId, message_id: numId, text });
  }

  async sendApprovalCard(chatId: string, card: ImApprovalCardPayload): Promise<void> {
    const allowData = `apr:allow:${card.approvalId}`;
    const denyData = `apr:deny:${card.approvalId}`;
    if (Buffer.byteLength(allowData, "utf8") > 64 || Buffer.byteLength(denyData, "utf8") > 64) {
      throw new Error("Telegram callback_data exceeds 64-byte limit");
    }
    await this.postJson("sendMessage", {
      chat_id: chatId,
      text: `[Needs Approval] ${card.summary}`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: allowData },
            { text: "Deny", callback_data: denyData },
          ],
        ],
      },
    });
  }
}
