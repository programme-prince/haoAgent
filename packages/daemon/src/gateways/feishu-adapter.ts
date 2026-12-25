import type { ImApprovalCardPayload, ImGatewayAdapter } from "./types.js";

export interface FeishuAdapterOptions {
  appId: string;
  appSecret: string;
  fetchImpl?: typeof fetch;
}

/**
 * Outbound Feishu (Lark) adapter supporting interactive approval cards without public webhook URLs.
 */
export class FeishuGatewayAdapter implements ImGatewayAdapter {
  readonly platform = "feishu" as const;
  private readonly fetchImpl: typeof fetch;
  private running = false;
  private tenantToken = "";
  private tokenExpiresAt = 0;

  constructor(private readonly options: FeishuAdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  private async getTenantAccessToken(): Promise<string> {
    if (this.tenantToken && Date.now() < this.tokenExpiresAt) return this.tenantToken;
    const res = await this.fetchImpl(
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
    if (!res.ok) throw new Error(`Feishu token HTTP ${res.status}`);
    const data = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string; expire?: number };
    if ((data.code !== undefined && data.code !== 0) || !data.tenant_access_token) {
      throw new Error(`Feishu token error: ${data.msg || data.code || "missing token"}`);
    }
    this.tenantToken = data.tenant_access_token;
    this.tokenExpiresAt = Date.now() + Math.max(60, (data.expire ?? 7200) - 120) * 1000;
    return this.tenantToken;
  }

  async sendMessage(chatId: string, text: string): Promise<{ messageId: string }> {
    const token = await this.getTenantAccessToken();
    const res = await this.fetchImpl(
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
    if (!res.ok) throw new Error(`Feishu sendMessage HTTP ${res.status}`);
    const data = (await res.json()) as { code?: number; msg?: string; data?: { message_id?: string } };
    if (data.code !== undefined && data.code !== 0) {
      throw new Error(`Feishu sendMessage error: ${data.msg || data.code}`);
    }
    return { messageId: data.data?.message_id ?? "" };
  }

  async editMessage(_chatId: string, messageId: string, text: string): Promise<void> {
    const token = await this.getTenantAccessToken();
    const res = await this.fetchImpl(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        content: JSON.stringify({ text }),
      }),
    });
    if (!res.ok) throw new Error(`Feishu editMessage HTTP ${res.status}`);
  }

  async sendApprovalCard(chatId: string, card: ImApprovalCardPayload): Promise<void> {
    const token = await this.getTenantAccessToken();
    const res = await this.fetchImpl(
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
          msg_type: "interactive",
          content: JSON.stringify({
            header: {
              title: { tag: "plain_text", content: "haoAgent Approval" },
              template: card.danger ? "red" : "orange",
            },
            elements: [
              { tag: "markdown", content: card.summary },
              {
                tag: "action",
                actions: [
                  {
                    tag: "button",
                    type: "primary",
                    text: { tag: "plain_text", content: "Approve" },
                    value: { approvalId: card.approvalId, decision: "allow" },
                  },
                  {
                    tag: "button",
                    type: "default",
                    text: { tag: "plain_text", content: "Deny" },
                    value: { approvalId: card.approvalId, decision: "deny" },
                  },
                ],
              },
            ],
          }),
        }),
      }
    );
    if (!res.ok) throw new Error(`Feishu sendApprovalCard HTTP ${res.status}`);
  }
}
