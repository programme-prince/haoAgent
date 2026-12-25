import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import type { ImApprovalCardPayload, ImChannelMapping, ImGatewayAdapter, ImPlatform } from "./types.js";

/**
 * Coordinates outbound-only IM gateway adapters (no public callback URL needed),
 * persists `external chat <-> internal channel` mappings in SQLite, and redacts
 * outbound secrets deterministically before any text leaves the machine.
 */
export class ImGatewayManager {
  private readonly adapters = new Map<ImPlatform, ImGatewayAdapter>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly secretGuard?: OutboundSecretGuard
  ) {}

  registerAdapter(adapter: ImGatewayAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  async startAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.start();
    }
  }

  async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }
  }

  bindChannel(platform: ImPlatform, externalId: string, botId: string, channelId: string): ImChannelMapping {
    const id = `im_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO im_channel_mappings (id, platform, external_id, bot_id, channel_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform, external_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           channel_id = excluded.channel_id`
      )
      .run(id, platform, externalId, botId, channelId, createdAt);
    return this.getMapping(platform, externalId)!;
  }

  getMapping(platform: ImPlatform, externalId: string): ImChannelMapping | null {
    const row = this.db
      .prepare("SELECT * FROM im_channel_mappings WHERE platform = ? AND external_id = ?")
      .get(platform, externalId) as
      | {
          id: string;
          platform: ImPlatform;
          external_id: string;
          bot_id: string;
          channel_id: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      platform: row.platform,
      externalId: row.external_id,
      botId: row.bot_id,
      channelId: row.channel_id,
      createdAt: row.created_at,
    };
  }

  listMappingsForChannel(channelId: string): ImChannelMapping[] {
    const rows = this.db
      .prepare("SELECT * FROM im_channel_mappings WHERE channel_id = ? ORDER BY created_at ASC")
      .all(channelId) as Array<{
        id: string;
        platform: ImPlatform;
        external_id: string;
        bot_id: string;
        channel_id: string;
        created_at: string;
      }>;
    return rows.map((row) => ({
      id: row.id,
      platform: row.platform,
      externalId: row.external_id,
      botId: row.bot_id,
      channelId: row.channel_id,
      createdAt: row.created_at,
    }));
  }

  private sanitize(text: string): string {
    return this.secretGuard ? this.secretGuard.redact(text) : text;
  }

  async sendToChannel(channelId: string, text: string): Promise<number> {
    const mappings = this.listMappingsForChannel(channelId);
    const safeText = this.sanitize(text);
    let sent = 0;
    for (const m of mappings) {
      const adapter = this.adapters.get(m.platform);
      if (!adapter) continue;
      try {
        await adapter.sendMessage(m.externalId, safeText);
        sent++;
      } catch (err) {
        console.warn(`[ImGatewayManager] Failed to send message to ${m.platform}:${m.externalId}:`, err);
      }
    }
    return sent;
  }

  async broadcastApproval(channelId: string, card: ImApprovalCardPayload): Promise<number> {
    const mappings = this.listMappingsForChannel(channelId);
    const safeCard: ImApprovalCardPayload = {
      ...card,
      summary: this.sanitize(card.summary),
    };
    let sent = 0;
    for (const m of mappings) {
      const adapter = this.adapters.get(m.platform);
      if (!adapter) continue;
      try {
        await adapter.sendApprovalCard(m.externalId, safeCard);
        sent++;
      } catch (err) {
        console.warn(`[ImGatewayManager] Failed to send approval card to ${m.platform}:${m.externalId}:`, err);
      }
    }
    return sent;
  }
}
