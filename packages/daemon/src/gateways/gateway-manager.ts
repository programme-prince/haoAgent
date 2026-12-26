import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_FEISHU_ACCOUNT_ID,
  NO_REPLY_TOKEN,
  formatMessage,
  type ImGatewayAccountStatus,
  type ImGatewayPlatformStatus,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import type { DispatchNotification } from "../core/dispatch-notification.js";
import { extractMarkedGroupResultSummary } from "../core/group-execution-helpers.js";
import type { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import type {
  ImApprovalCardPayload,
  ImChannelMapping,
  ImGatewayAdapter,
  ImPlatform,
} from "./types.js";

function adapterKey(platform: ImPlatform, accountId = ""): string {
  return `${platform}:${accountId}`;
}

function truncate(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("").trimEnd()}…` : text;
}

interface ImChannelMappingRow {
  id: string;
  platform: ImPlatform;
  account_id?: string;
  external_id: string;
  bot_id: string;
  channel_id: string;
  created_at: string;
}

function rowToMapping(row: ImChannelMappingRow): ImChannelMapping {
  return {
    id: row.id,
    platform: row.platform,
    accountId: typeof row.account_id === "string" ? row.account_id : "",
    externalId: row.external_id,
    botId: row.bot_id,
    channelId: row.channel_id,
    createdAt: row.created_at,
  };
}

/**
 * Coordinates IM gateway adapters (supporting multiple Feishu app accounts),
 * persists `external chat <-> internal channel` mappings in SQLite, tracks sent
 * approval cards per account, and redacts outbound secrets deterministically
 * before any text leaves the machine.
 */
export class ImGatewayManager {
  private readonly adapters = new Map<string, ImGatewayAdapter>();
  private readonly sentReplyIds = new Set<string>();
  private readonly dispatchSends = new Map<string, Promise<number>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly secretGuard?: OutboundSecretGuard
  ) {}

  registerAdapter(adapter: ImGatewayAdapter): void {
    const key = adapterKey(adapter.platform, adapter.accountId ?? "");
    const existing = this.adapters.get(key);
    this.adapters.set(key, adapter);
    if (existing && existing !== adapter) {
      // A duplicate registration replaces the previous adapter; make sure the
      // superseded one cannot keep a long connection open in the background.
      void existing.stop().catch(() => {});
    }
  }

  unregisterAdapter(platform: ImPlatform, accountId = ""): ImGatewayAdapter | undefined {
    const key = adapterKey(platform, accountId);
    const existing = this.adapters.get(key);
    this.adapters.delete(key);
    return existing;
  }

  listAdapters(platform?: ImPlatform): ImGatewayAdapter[] {
    const all = Array.from(this.adapters.values());
    return platform ? all.filter((a) => a.platform === platform) : all;
  }

  getAdapter(platform: ImPlatform, accountId?: string): ImGatewayAdapter | undefined {
    if (accountId !== undefined) {
      return this.adapters.get(adapterKey(platform, accountId));
    }
    const direct = this.adapters.get(adapterKey(platform, ""));
    if (direct) return direct;
    const candidates = this.listAdapters(platform);
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /**
   * Resolves the adapter for a persisted mapping or sent-message record.
   * Strictly isolates explicit account IDs; only legacy empty-accountId Feishu
   * records may fall back to `feishu_default` or a sole registered Feishu adapter.
   */
  private resolveAdapterForRecord(platform: ImPlatform, accountId = ""): ImGatewayAdapter | undefined {
    const exact = this.adapters.get(adapterKey(platform, accountId));
    if (exact) return exact;
    if (platform === "feishu" && !accountId) {
      const def = this.adapters.get(adapterKey("feishu", DEFAULT_FEISHU_ACCOUNT_ID));
      if (def) return def;
      const candidates = this.listAdapters("feishu");
      if (candidates.length === 1) return candidates[0];
    }
    return undefined;
  }

  async startAll(): Promise<void> {
    for (const adapter of this.listAdapters()) {
      const key = adapterKey(adapter.platform, adapter.accountId ?? "");
      // A concurrent stopAll/reconfigure may have cleared or replaced this
      // adapter before its turn; never start stale adapters.
      if (this.adapters.get(key) !== adapter) continue;
      try {
        await adapter.start();
        // If the adapter was stopped or replaced while start() was awaiting,
        // shut it down again so no untracked connection survives.
        if (this.adapters.get(key) !== adapter) {
          await adapter.stop().catch(() => {});
        }
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to start ${adapter.platform}${adapter.accountId ? `:${adapter.accountId}` : ""} adapter:`,
          err instanceof Error ? err.message : "error"
        );
      }
    }
  }

  async stopAll(): Promise<void> {
    const list = Array.from(this.adapters.values());
    this.adapters.clear();
    for (const adapter of list) {
      try {
        await adapter.stop();
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to stop ${adapter.platform}${adapter.accountId ? `:${adapter.accountId}` : ""} adapter:`,
          err instanceof Error ? err.message : "error"
        );
      }
    }
  }

  getStatus(configFlags?: {
    telegram?: { enabled: boolean; configured: boolean };
    feishu?: { enabled: boolean; configured: boolean };
    feishuApps?: Array<{
      id: string;
      name?: string;
      appId?: string;
      enabled: boolean;
      configured: boolean;
    }>;
  }): ImGatewayPlatformStatus[] {
    const tgAdapter = this.getAdapter("telegram");
    const tgFlags = configFlags?.telegram;
    const tgLastError = tgAdapter?.getLastError();
    const telegramStatus: ImGatewayPlatformStatus = {
      platform: "telegram",
      enabled: tgFlags?.enabled ?? Boolean(tgAdapter),
      configured: tgFlags?.configured ?? Boolean(tgAdapter),
      running: tgAdapter?.isRunning() ?? false,
      mode: tgAdapter?.mode ?? "bidirectional",
      ...(tgLastError ? { lastError: tgLastError } : {}),
    };

    const feishuAdapters = this.listAdapters("feishu");
    let feishuStatus: ImGatewayPlatformStatus;

    if (configFlags?.feishuApps) {
      const seen = new Set<string>();
      const accounts: ImGatewayAccountStatus[] = [];
      for (const app of configFlags.feishuApps) {
        seen.add(app.id);
        const adapter = this.adapters.get(adapterKey("feishu", app.id));
        const lastError = adapter?.getLastError();
        accounts.push({
          accountId: app.id,
          ...(app.name ? { name: app.name } : {}),
          ...(app.appId ? { appId: app.appId } : {}),
          enabled: app.enabled,
          configured: app.configured,
          running: adapter?.isRunning() ?? false,
          mode: adapter?.mode ?? "bidirectional",
          ...(lastError ? { lastError } : {}),
        });
      }
      for (const adapter of feishuAdapters) {
        const id = adapter.accountId ?? "";
        if (!id || seen.has(id)) continue;
        const lastError = adapter.getLastError();
        accounts.push({
          accountId: id,
          enabled: true,
          configured: true,
          running: adapter.isRunning(),
          mode: adapter.mode,
          ...(lastError ? { lastError } : {}),
        });
      }
      const firstError = accounts.find((a) => a.lastError)?.lastError;
      feishuStatus = {
        platform: "feishu",
        enabled: accounts.some((a) => a.enabled),
        configured: accounts.some((a) => a.configured),
        running: accounts.some((a) => a.running),
        mode: "bidirectional",
        ...(firstError ? { lastError: firstError } : {}),
        accounts,
      };
    } else {
      const accounts: ImGatewayAccountStatus[] = feishuAdapters
        .filter((a) => Boolean(a.accountId))
        .map((adapter) => {
          const lastError = adapter.getLastError();
          return {
            accountId: adapter.accountId!,
            enabled: configFlags?.feishu?.enabled ?? true,
            configured: configFlags?.feishu?.configured ?? true,
            running: adapter.isRunning(),
            mode: adapter.mode,
            ...(lastError ? { lastError } : {}),
          };
        });
      const firstAdapter = feishuAdapters[0];
      const firstError = feishuAdapters.map((a) => a.getLastError()).find(Boolean);
      feishuStatus = {
        platform: "feishu",
        enabled: configFlags?.feishu?.enabled ?? feishuAdapters.length > 0,
        configured: configFlags?.feishu?.configured ?? feishuAdapters.length > 0,
        running: feishuAdapters.some((a) => a.isRunning()),
        mode: firstAdapter?.mode ?? "bidirectional",
        ...(firstError ? { lastError: firstError } : {}),
        ...(accounts.length > 0 ? { accounts } : {}),
      };
    }

    return [telegramStatus, feishuStatus];
  }

  bindChannel(
    platform: ImPlatform,
    externalId: string,
    botId: string,
    channelId: string,
    accountId?: string
  ): ImChannelMapping {
    const id = `im_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const trimmedExternalId = externalId.trim();
    const effectiveAccountId =
      platform === "feishu" ? accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID : accountId?.trim() || "";
    this.db
      .prepare(
        `INSERT INTO im_channel_mappings (id, platform, account_id, external_id, bot_id, channel_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (platform, account_id, external_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           channel_id = excluded.channel_id`
      )
      .run(id, platform, effectiveAccountId, trimmedExternalId, botId, channelId, createdAt);
    return this.getMapping(platform, trimmedExternalId, effectiveAccountId)!;
  }

  deleteMapping(id: string): boolean {
    const res = this.db.prepare("DELETE FROM im_channel_mappings WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  getMapping(platform: ImPlatform, externalId: string, accountId?: string): ImChannelMapping | null {
    const trimmedExternalId = externalId.trim();
    if (accountId !== undefined) {
      const row = this.db
        .prepare("SELECT * FROM im_channel_mappings WHERE platform = ? AND account_id = ? AND external_id = ?")
        .get(platform, accountId, trimmedExternalId) as ImChannelMappingRow | undefined;
      return row ? rowToMapping(row) : null;
    }

    const defaultAcct = platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "";
    const exact = this.db
      .prepare("SELECT * FROM im_channel_mappings WHERE platform = ? AND account_id = ? AND external_id = ?")
      .get(platform, defaultAcct, trimmedExternalId) as ImChannelMappingRow | undefined;
    if (exact) return rowToMapping(exact);

    if (platform === "feishu") {
      const legacy = this.db
        .prepare("SELECT * FROM im_channel_mappings WHERE platform = ? AND account_id = '' AND external_id = ?")
        .get(platform, trimmedExternalId) as ImChannelMappingRow | undefined;
      if (legacy) return rowToMapping(legacy);
    }
    return null;
  }

  listMappingsForAccount(platform: ImPlatform, accountId: string): ImChannelMapping[] {
    const rows = this.db
      .prepare("SELECT * FROM im_channel_mappings WHERE platform = ? AND account_id = ? ORDER BY created_at ASC")
      .all(platform, accountId) as unknown as ImChannelMappingRow[];
    return rows.map(rowToMapping);
  }

  listAllMappings(channelId?: string): ImChannelMapping[] {
    const rows = (channelId
      ? this.db
          .prepare("SELECT * FROM im_channel_mappings WHERE channel_id = ? ORDER BY created_at ASC")
          .all(channelId)
      : this.db
          .prepare("SELECT * FROM im_channel_mappings ORDER BY created_at ASC")
          .all()) as unknown as ImChannelMappingRow[];
    return rows.map(rowToMapping);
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
    accountId?: string;
    externalId: string;
    messageId: string;
    kind: string;
    refId: string;
  }): void {
    if (!params.messageId) return;
    const accountId =
      params.platform === "feishu" ? params.accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID : params.accountId?.trim() || "";
    const refKey = `${params.kind}:${params.refId}:${params.platform}:${accountId}:${params.externalId}`;
    try {
      this.db
        .prepare(
          `INSERT INTO im_sent_messages (ref_key, platform, account_id, external_id, message_id, kind, ref_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (ref_key) DO UPDATE SET message_id = excluded.message_id, created_at = excluded.created_at`
        )
        .run(
          refKey,
          params.platform,
          accountId,
          params.externalId,
          params.messageId,
          params.kind,
          params.refId,
          new Date().toISOString()
        );
    } catch {
      // Ignore optional tracking write errors.
    }
  }

  listSentMessagesForRef(kind: string, refId: string): Array<{
    platform: ImPlatform;
    accountId: string;
    externalId: string;
    messageId: string;
  }> {
    try {
      const rows = this.db
        .prepare("SELECT platform, account_id, external_id, message_id FROM im_sent_messages WHERE kind = ? AND ref_id = ?")
        .all(kind, refId) as Array<{
        platform: ImPlatform;
        account_id?: string;
        external_id: string;
        message_id: string;
      }>;
      return rows.map((r) => ({
        platform: r.platform,
        accountId: typeof r.account_id === "string" ? r.account_id : "",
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

  async sendDispatchNotification(event: DispatchNotification, botName: string, locale: ResolvedUiLocale): Promise<void> {
    if (!this.listMappingsForChannel(event.channelId).length) return;

    // Redact the original text before shortening it so a limit cannot split a credential.
    const title = truncate(this.sanitize(event.title).replace(/\s+/g, " ").trim(), 120)
      || formatMessage("imDispatch.untitled", locale);
    const bot = truncate(this.sanitize(botName).replace(/\s+/g, " ").trim(), 80);
    const started = event.status === "started";
    const status = started ? "" : formatMessage(`imDispatch.${event.status}`, locale);
    const heading = formatMessage(started ? "imDispatch.started" : "imDispatch.result", locale, { title, bot, status });
    const safeDetail = this.sanitize(event.detail ?? "").trim();
    // A silent worker (NO_REPLY) has no user-facing result; never forward the internal sentinel.
    const summary = extractMarkedGroupResultSummary(safeDetail) || safeDetail;
    const detail = event.interrupted
      ? formatMessage("imDispatch.interrupted", locale)
      : summary === NO_REPLY_TOKEN ? "" : truncate(summary, 1200);
    const text = detail ? `${heading}\n\n${detail}` : heading;
    const dedupeKey = `dispatch:${event.id}:${started ? "started" : "result"}`;
    // A fast task can finish while its assignment is still being sent.
    const previous = this.dispatchSends.get(event.id);
    const sending = (previous ?? Promise.resolve(0))
      .catch(() => 0)
      .then(() => this.sendToChannel(event.channelId, text, dedupeKey, { persistDedupe: true }));
    this.dispatchSends.set(event.id, sending);
    try {
      await sending;
    } finally {
      if (this.dispatchSends.get(event.id) === sending) this.dispatchSends.delete(event.id);
    }
  }

  async sendToChannel(
    channelId: string,
    text: string,
    dedupeKey?: string,
    options?: { persistDedupe?: boolean }
  ): Promise<number> {
    const persistedRef = options?.persistDedupe ? dedupeKey : undefined;
    if (!persistedRef && dedupeKey && this.sentReplyIds.has(dedupeKey)) {
      return 0;
    }
    const mappings = this.listMappingsForChannel(channelId);
    if (mappings.length === 0) return 0;
    const alreadySent = persistedRef ? this.listSentMessagesForRef("dispatch", persistedRef) : [];
    const safeText = this.sanitize(text);
    let sent = 0;
    for (const m of mappings) {
      const accountId = m.accountId || (m.platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "");
      if (alreadySent.some((record) =>
        record.platform === m.platform && record.accountId === accountId && record.externalId === m.externalId
      )) continue;
      const adapter = this.resolveAdapterForRecord(m.platform, m.accountId);
      if (!adapter) continue;
      try {
        const result = await adapter.sendMessage(m.externalId, safeText);
        if (persistedRef && result?.messageId) {
          this.recordSentMessage({
            platform: m.platform, accountId, externalId: m.externalId, messageId: result.messageId,
            kind: "dispatch", refId: persistedRef,
          });
        }
        sent++;
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to send message to ${m.platform}:${m.accountId}:${m.externalId}:`,
          err instanceof Error ? err.message : "error"
        );
      }
    }
    if (!persistedRef && dedupeKey && sent > 0) {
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
      const adapter = this.resolveAdapterForRecord(m.platform, m.accountId);
      if (!adapter) continue;
      try {
        const res = await adapter.sendApprovalCard(m.externalId, safeCard);
        if (res && typeof res.messageId === "string" && res.messageId) {
          this.recordSentMessage({
            platform: m.platform,
            accountId: m.accountId,
            externalId: m.externalId,
            messageId: res.messageId,
            kind: "approval",
            refId: card.approvalId,
          });
        }
        sent++;
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to send approval card to ${m.platform}:${m.accountId}:${m.externalId}:`,
          err instanceof Error ? err.message : "error"
        );
      }
    }
    return sent;
  }

  async updateApprovalStatus(approvalId: string, text: string): Promise<void> {
    const safeText = this.sanitize(text);
    const records = this.listSentMessagesForRef("approval", approvalId);
    for (const rec of records) {
      const adapter = this.resolveAdapterForRecord(rec.platform, rec.accountId);
      if (!adapter) continue;
      await adapter.editMessage(rec.externalId, rec.messageId, safeText).catch(() => {});
    }
  }
}
