import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ImGatewayPlatformStatus } from "@haoagent/shared";
import type { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import type {
  ImApprovalCardPayload,
  ImChannelMapping,
  ImGatewayAdapter,
  ImPlatform,
} from "./types.js";

/**
 * Coordinates IM gateway adapters, persists `external chat <-> internal channel`
 * mappings in SQLite, tracks sent approval cards, and redacts outbound secrets
 * deterministically before any text leaves the machine.
 */
export class ImGatewayManager {
  private readonly adapters = new Map<ImPlatform, ImGatewayAdapter>();
  private readonly sentReplyIds = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly secretGuard?: OutboundSecretGuard
  ) {}

  registerAdapter(adapter: ImGatewayAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  unregisterAdapter(platform: ImPlatform): ImGatewayAdapter | undefined {
    const existing = this.adapters.get(platform);
    this.adapters.delete(platform);
    return existing;
  }

  getAdapter(platform: ImPlatform): ImGatewayAdapter | undefined {
    return this.adapters.get(platform);
  }

  async startAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      try {
        await adapter.start();
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to start ${adapter.platform} adapter:`,
          err instanceof Error ? err.message : "error"
        );
      }
    }
  }

  async stopAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.stop();
    }
    this.adapters.clear();
  }

  getStatus(configFlags?: {
    telegram?: { enabled: boolean; configured: boolean };
    feishu?: { enabled: boolean; configured: boolean };
  }): ImGatewayPlatformStatus[] {
    const platforms: ImPlatform[] = ["telegram", "feishu"];
    return platforms.map((platform) => {
      const adapter = this.adapters.get(platform);
      const flags = configFlags?.[platform];
      const lastError = adapter?.getLastError();
      return {
        platform,
        enabled: flags?.enabled ?? Boolean(adapter),
        configured: flags?.configured ?? Boolean(adapter),
        running: adapter?.isRunning() ?? false,
        mode: adapter?.mode ?? "bidirectional",
        ...(lastError ? { lastError } : {}),
      };
    });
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
      .run(id, platform, externalId.trim(), botId, channelId, createdAt);
    return this.getMapping(platform, externalId.trim())!;
  }

  deleteMapping(id: string): boolean {
    const res = this.db.prepare("DELETE FROM im_channel_mappings WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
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

  listAllMappings(channelId?: string): ImChannelMapping[] {
    const rows = (channelId
      ? this.db
          .prepare("SELECT * FROM im_channel_mappings WHERE channel_id = ? ORDER BY created_at ASC")
          .all(channelId)
      : this.db
          .prepare("SELECT * FROM im_channel_mappings ORDER BY created_at ASC")
          .all()) as Array<{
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

  listMappingsForChannel(channelId: string): ImChannelMapping[] {
    return this.listAllMappings(channelId);
  }

  getKvState(key: string): string | null {
    try {
      const row = this.db
        .prepare("SELECT value FROM im_telegram_state WHERE key = ?")
        .get(key) as { value: string } | undefined;
      return row?.value ?? null;
    } catch {
      return null;
    }
  }

  setKvState(key: string, value: string): void {
    try {
      this.db
        .prepare(
          `INSERT INTO im_telegram_state (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .run(key, value, new Date().toISOString());
    } catch {
      // Ignore if table unavailable in minimal test DB.
    }
  }

  recordSentMessage(params: {
    platform: ImPlatform;
    externalId: string;
    messageId: string;
    kind: string;
    refId: string;
  }): void {
    if (!params.messageId) return;
    const refKey = `${params.kind}:${params.refId}:${params.platform}:${params.externalId}`;
    try {
      this.db
        .prepare(
          `INSERT INTO im_sent_messages (ref_key, platform, external_id, message_id, kind, ref_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (ref_key) DO UPDATE SET message_id = excluded.message_id, created_at = excluded.created_at`
        )
        .run(refKey, params.platform, params.externalId, params.messageId, params.kind, params.refId, new Date().toISOString());
    } catch {
      // Ignore optional tracking write errors.
    }
  }

  listSentMessagesForRef(kind: string, refId: string): Array<{
    platform: ImPlatform;
    externalId: string;
    messageId: string;
  }> {
    try {
      const rows = this.db
        .prepare("SELECT platform, external_id, message_id FROM im_sent_messages WHERE kind = ? AND ref_id = ?")
        .all(kind, refId) as Array<{ platform: ImPlatform; external_id: string; message_id: string }>;
      return rows.map((r) => ({
        platform: r.platform,
        externalId: r.external_id,
        messageId: r.message_id,
      }));
    } catch {
      return [];
    }
  }

  private sanitize(text: string): string {
    return this.secretGuard ? this.secretGuard.redact(text) : text;
  }

  async sendToChannel(channelId: string, text: string, dedupeKey?: string): Promise<number> {
    if (dedupeKey && this.sentReplyIds.has(dedupeKey)) {
      return 0;
    }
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
        console.warn(`[ImGatewayManager] Failed to send message to ${m.platform}:${m.externalId}:`, err instanceof Error ? err.message : "error");
      }
    }
    if (dedupeKey && sent > 0) {
      this.sentReplyIds.add(dedupeKey);
      if (this.sentReplyIds.size > 500) {
        const first = this.sentReplyIds.values().next().value;
        if (first) this.sentReplyIds.delete(first);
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
        const res = await adapter.sendApprovalCard(m.externalId, safeCard);
        if (res && typeof res.messageId === "string" && res.messageId) {
          this.recordSentMessage({
            platform: m.platform,
            externalId: m.externalId,
            messageId: res.messageId,
            kind: "approval",
            refId: card.approvalId,
          });
        }
        sent++;
      } catch (err) {
        console.warn(`[ImGatewayManager] Failed to send approval card to ${m.platform}:${m.externalId}:`, err instanceof Error ? err.message : "error");
      }
    }
    return sent;
  }

  async updateApprovalStatus(approvalId: string, text: string): Promise<void> {
    const safeText = this.sanitize(text);
    const records = this.listSentMessagesForRef("approval", approvalId);
    for (const rec of records) {
      const adapter = this.adapters.get(rec.platform);
      if (!adapter) continue;
      await adapter.editMessage(rec.externalId, rec.messageId, safeText).catch(() => {});
    }
  }
}
