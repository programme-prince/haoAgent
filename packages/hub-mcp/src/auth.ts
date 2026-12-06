import crypto from "node:crypto";

export interface HubCallerContext {
  botId: string;
  channelId: string;
  traceId: string;
  hopDepth: number;
  issuedAt: number;
}

/**
 * 为每次 Bot 运行会话签发短期一次性 Bearer Token，
 * 服务端强制从 Token 解析调用方 botId，杜绝 Bot 跨权读取/篡改他人记忆。
 */
export class HubTokenRegistry {
  private readonly tokens = new Map<string, HubCallerContext>();

  issue(ctx: Omit<HubCallerContext, "issuedAt">): string {
    const token = `hb_${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, { ...ctx, issuedAt: Date.now() });
    return token;
  }

  verify(token: string | undefined): HubCallerContext | null {
    if (!token) return null;
    const clean = token.replace(/^Bearer\s+/i, "").trim();
    return this.tokens.get(clean) ?? null;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }
}
