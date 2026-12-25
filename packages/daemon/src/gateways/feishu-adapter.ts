import type { ImApprovalCardPayload, ImGatewayAdapter } from "./types.js";

export interface FeishuAdapterOptions {
  appId: string;
  appSecret: string;
  fetchImpl?: typeof fetch;
}

/**
 * Outbound-only Feishu (Lark) notification adapter.
 *
 * Note: Because no Lark WebSocket SDK is bundled in v1, inbound events and
 * interactive button callbacks are intentionally omitted. Approval notifications
 * are delivered as plain-text cards instructing the user to review inside haoAgent.
 */
export class FeishuGatewayAdapter implements ImGatewayAdapter {
  readonly platform = "feishu" as const;
  readonly mode = "outbound_only" as const;
  private readonly fetchImpl: typeof fetch;
  private running = false;
  private tenantToken = "";
  private tokenExpiresAt = 0;
  private tokenInFlight: Promise<string> | null = null;
  private lastError?: string;

  constructor(private readonly options: FeishuAdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private redactError(err: unknown): Error {
    let msg = err instanceof Error ? err.message : String(err);
    if (this.options.appSecret) msg = msg.split(this.options.appSecret).join("[REDACTED]");
    if (this.tenantToken) msg = msg.split(this.tenantToken).join("[REDACTED]");
    return new Error(msg);
  }

  async start(): Promise<void> {
    this.running = true;
    this.lastError = undefined;
  }

  async stop(): Promise<void> {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }

  getLastError(): string | undefined {
    return this.lastError;
  }

  private async getTenantAccessToken(): Promise<string> {
    if (this.tenantToken && Date.now() < this.tokenExpiresAt) return this.tenantToken;
    if (this.tokenInFlight) return this.tokenInFlight;
    const task = this.fetchTenantAccessToken().finally(() => {
      if (this.tokenInFlight === task) this.tokenInFlight = null;
    });
    this.tokenInFlight = task;
    return task;
  }

  private async fetchTenantAccessToken(): Promise<string> {
    let res: Response;
    try {
      res = await this.fetchImpl(
        "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            app_id: this.options.appId,
            app_secret: this.options.appSecret,
          }),
        }
      );
    } catch (err) {
      const safe = this.redactError(err);
      this.lastError = safe.message;
      throw safe;
    }
    if (!res.ok) {
      const err = new Error(`Feishu token HTTP ${res.status}`);
      this.lastError = err.message;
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
      this.lastError = err.message;
      throw err;
    }
    this.tenantToken = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (data.expire ?? 7200) - 120) * 1000;
    this.lastError = undefined;
    return this.tenantToken;
  }

  async sendMessage(chatId: string, text: string): Promise<{ messageId: string }> {
    const token = await this.getTenantAccessToken();
    let res: Response;
    try {
      res = await this.fetchImpl(
        "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            receive_id: chatId,
            msg_type: "text",
            content: JSON.stringify({ text }),
          }),
        }
      );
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
    this.lastError = undefined;
    return { messageId: data.data?.message_id ?? "" };
  }

  async editMessage(_chatId: string, messageId: string, text: string): Promise<void> {
    const token = await this.getTenantAccessToken();
    let res: Response;
    try {
      res = await this.fetchImpl(
        `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
        {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({
            content: JSON.stringify({ text }),
          }),
        }
      );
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
    this.lastError = undefined;
  }

  async sendApprovalCard(chatId: string, card: ImApprovalCardPayload): Promise<{ messageId: string }> {
    const header = card.danger ? "[haoAgent 紧急审批 / Urgent Approval]" : "[haoAgent 审批提醒 / Needs Approval]";
    const text = `${header}\n${card.summary}\n请在 haoAgent 桌面端处理此审批。\nPlease review and decide in haoAgent.`;
    return this.sendMessage(chatId, text);
  }
}
