import crypto from "node:crypto";
import { telegramChatKind } from "./im-text.js";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_FEISHU_ACCOUNT_ID,
  NO_REPLY_TOKEN,
  formatMessage,
  type AttachmentRecord,
  type DecideOfferInput,
  type ImGatewayAccountStatus,
  type ImGatewayPlatformStatus,
  type ImOfferDecisionEvent,
  type ImOfferDecisionResult,
  type OfferRecord,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import type { DispatchNotification, DispatchResultNotification, DispatchStartedNotification } from "../core/dispatch-notification.js";
import { extractMarkedGroupResultSummary } from "../core/group-execution-helpers.js";
import { OutboundSecretGuard } from "../core/outbound-secret-guard.js";
import {
  resolveAttachmentFilePath,
  type AttachmentRootCandidates,
} from "./attachment-resolver.js";
import { canShowImOfferOption, getImOfferStatus, readImOfferOptions, readImOfferSecrets, renderImOfferCard } from "./im-offer-card.js";
import type {
  ImApprovalCardPayload,
  ImChannelMapping,
  ImGatewayAdapter,
  ImPlatform,
} from "./types.js";

export interface SendAttachmentsResult {
  sent: number;
  skipped: number;
  failed: number;
  failures: Array<{
    platform: ImPlatform;
    accountId: string;
    externalId: string;
    name: string;
    reason: string;
  }>;
}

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
  chat_kind?: "group" | "p2p";
  provider_id?: string;
  created_at: string;
}

type ImOutboxKind = "dispatch" | "reply" | "approval" | "offer" | "approval_edit" | "offer_edit"
  | "artifact_caption" | "attachment_notice";

interface ImOutboxRow {
  dedupe_key: string;
  mapping_id: string;
  channel_id: string;
  kind: ImOutboxKind;
  ref_id: string;
  payload_json: string;
  attempts: number;
}

interface ImOutboxPayload {
  text?: string;
  card?: ImApprovalCardPayload;
  locale?: ResolvedUiLocale;
  dispatchId?: string;
  messageId?: string;
}

interface SentMessage {
  platform: ImPlatform;
  accountId?: string;
  externalId: string;
  messageId: string;
  hookPrivate?: boolean;
  kind: string;
  refId: string;
}

interface ImOfferStore {
  getOffer(id: string): OfferRecord | null;
  decideOffer(id: string, input: DecideOfferInput, source: ImPlatform): OfferRecord;
}

const OUTBOX_SHUTDOWN_GRACE_MS = 1_000;
const OUTBOX_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];

function sentMessageKey(params: Omit<SentMessage, "messageId">, accountId: string): string {
  return `${params.kind}:${params.refId}:${params.platform}:${accountId}:${params.externalId}`;
}

function rowToMapping(row: ImChannelMappingRow): ImChannelMapping {
  return {
    id: row.id,
    platform: row.platform,
    accountId: typeof row.account_id === "string" ? row.account_id : "",
    externalId: row.external_id,
    botId: row.bot_id,
    channelId: row.channel_id,
    chatKind: row.chat_kind === "p2p" ? "p2p" : "group",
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
  private readonly outboxAbort = new AbortController();
  private outboxPaused = false;
  private outboxTimer?: NodeJS.Timeout;
  private outboxFlush?: Promise<void>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly secretGuard?: OutboundSecretGuard
  ) {}

  registerAdapter(adapter: ImGatewayAdapter): void {
    const key = adapterKey(adapter.platform, adapter.accountId ?? "");
    const existing = this.adapters.get(key);
    this.adapters.set(key, adapter);
    if (adapter.providerId) this.refreshBindingIdentity(adapter);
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
    this.pauseOutbox();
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

  getOutboxStatus(): { pending: number; retrying: number; failed: number; recentError?: string } {
    try {
      const row = this.db.prepare(
        "SELECT COUNT(*) AS pending, SUM(CASE WHEN attempts BETWEEN 1 AND ? THEN 1 ELSE 0 END) AS retrying, SUM(CASE WHEN attempts > ? THEN 1 ELSE 0 END) AS failed, (SELECT last_error FROM im_outbox WHERE last_error <> '' ORDER BY last_error_at_ms DESC, rowid DESC LIMIT 1) AS recent_error FROM im_outbox"
      ).get(OUTBOX_RETRY_DELAYS_MS.length, OUTBOX_RETRY_DELAYS_MS.length) as { pending?: number; retrying?: number; failed?: number; recent_error?: string } | undefined;
      return {
        pending: Number(row?.pending ?? 0),
        retrying: Number(row?.retrying ?? 0),
        failed: Number(row?.failed ?? 0),
        ...(row?.recent_error ? { recentError: row.recent_error } : {}),
      };
    } catch {
      return { pending: 0, retrying: 0, failed: 0 };
    }
  }

  bindChannel(
    platform: ImPlatform,
    externalId: string,
    botId: string,
    channelId: string,
    accountId?: string,
    configuredProviderId?: string,
  ): ImChannelMapping {
    const id = `im_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const trimmedExternalId = externalId.trim();
    const effectiveAccountId =
      platform === "feishu" ? accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID : accountId?.trim() || "";
    const providerId = configuredProviderId ?? this.getAdapter(platform, effectiveAccountId)?.providerId ?? "";
    const chatKind = platform === "telegram" ? telegramChatKind(trimmedExternalId)
      : this.feishuChatKind(effectiveAccountId, providerId, trimmedExternalId);
    this.db.prepare(
      `INSERT INTO im_channel_mappings (id, platform, account_id, external_id, bot_id, channel_id, chat_kind, provider_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (platform, account_id, external_id) DO UPDATE SET
         bot_id = excluded.bot_id, channel_id = excluded.channel_id,
         chat_kind = CASE WHEN im_channel_mappings.provider_id = excluded.provider_id THEN excluded.chat_kind ELSE 'group' END`
    ).run(id, platform, effectiveAccountId, trimmedExternalId, botId, channelId, chatKind, providerId, createdAt);
    return this.getMapping(platform, trimmedExternalId, effectiveAccountId)!;
  }

  private feishuChatKind(accountId: string, appId: string, externalId: string): "group" | "p2p" {
    if (!appId) return "group";
    const row = this.db.prepare(
      "SELECT kind FROM im_feishu_discovered_chats WHERE account_id = ? AND app_id = ? AND chat_id = ?"
    ).get(accountId, appId, externalId);
    return row?.kind === "p2p" ? "p2p" : "group";
  }

  refreshBindingIdentity(adapter: ImGatewayAdapter): void {
    const accountId = adapter.accountId ?? "";
    for (const mapping of this.listMappingsForAccount(adapter.platform, accountId)) {
      const providerId = adapter.providerId ?? "";
      const identity = this.db.prepare("SELECT provider_id FROM im_channel_mappings WHERE id = ?").get(mapping.id)?.provider_id;
      if (identity && identity !== providerId) continue;
      const kind = adapter.platform === "telegram" ? telegramChatKind(mapping.externalId)
        : this.feishuChatKind(accountId, providerId, mapping.externalId);
      this.db.prepare("UPDATE im_channel_mappings SET provider_id = ?, chat_kind = ? WHERE id = ?")
        .run(providerId, kind, mapping.id);
    }
  }

  getInboundMapping(platform: ImPlatform, externalId: string, accountId = ""): ImChannelMapping | null {
    const mapping = this.getMapping(platform, externalId, accountId);
    if (!mapping) return null;
    const provider = this.db.prepare("SELECT provider_id FROM im_channel_mappings WHERE id = ?").get(mapping.id)?.provider_id;
    const adapter = this.getAdapter(platform, accountId);
    return provider && provider !== adapter?.providerId ? null : mapping;
  }

  recordFeishuChatKind(accountId: string, appId: string, externalId: string, kind: "group" | "p2p"): void {
    if (this.getAdapter("feishu", accountId)?.providerId !== appId) return;
    this.db.prepare(
      "UPDATE im_channel_mappings SET chat_kind = ? WHERE platform = 'feishu' AND account_id = ? AND provider_id = ? AND external_id = ?"
    ).run(kind, accountId, appId, externalId);
  }

  private isCurrentProvider(mapping: ImChannelMapping, adapter: ImGatewayAdapter): boolean {
    const provider = this.db.prepare("SELECT provider_id FROM im_channel_mappings WHERE id = ?").get(mapping.id)?.provider_id;
    return !provider || provider === adapter.providerId;
  }

  private isPrivateBinding(mapping: ImChannelMapping): boolean {
    if (mapping.chatKind !== "p2p") return false;
    if (mapping.platform === "telegram") return telegramChatKind(mapping.externalId) === "p2p";
    const providerId = this.getAdapter("feishu", mapping.accountId)?.providerId;
    return Boolean(providerId && this.getInboundMapping(mapping.platform, mapping.externalId, mapping.accountId));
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

  recordSentMessage(params: SentMessage): void {
    if (!params.messageId) return;
    try {
      this.writeSentMessage(params);
    } catch {
      // Ignore optional tracking write errors.
    }
  }

  private hasSentMessage(params: Omit<SentMessage, "messageId">, accountId: string): boolean {
    try {
      const row = this.db
        .prepare(
          `SELECT 1 FROM im_sent_messages WHERE kind = ? AND ref_id = ? AND platform = ? AND account_id = ? AND external_id = ?`
        )
        .get(params.kind, params.refId, params.platform, accountId, params.externalId);
      if (row) return true;
    } catch {
      // Fall back to in-memory dedupe set when im_sent_messages is unavailable.
    }
    return this.sentReplyIds.has(sentMessageKey(params, accountId));
  }

  private writeSentMessage(params: SentMessage): void {
    const accountId =
      params.platform === "feishu" ? params.accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID : params.accountId?.trim() || "";
    try {
      this.db.prepare(
        `INSERT INTO im_sent_messages (ref_key, platform, account_id, external_id, message_id, kind, ref_id, created_at, hook_private)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (ref_key) DO UPDATE SET message_id = excluded.message_id, created_at = excluded.created_at, hook_private = excluded.hook_private`
      ).run(
        sentMessageKey(params, accountId), params.platform, accountId, params.externalId,
        params.messageId, params.kind, params.refId, new Date().toISOString(), params.hookPrivate ? 1 : 0
      );
    } catch (err) {
      if (!(err instanceof Error) || !/hook_private|no such column/i.test(err.message)) throw err;
      this.db.prepare(
        `INSERT INTO im_sent_messages (ref_key, platform, account_id, external_id, message_id, kind, ref_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (ref_key) DO UPDATE SET message_id = excluded.message_id, created_at = excluded.created_at`
      ).run(
        sentMessageKey(params, accountId), params.platform, accountId, params.externalId,
        params.messageId, params.kind, params.refId, new Date().toISOString()
      );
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

  private formatDispatchNotification(event: DispatchNotification, botName: string, locale: ResolvedUiLocale): string {
    // Redact the original text before shortening it so a limit cannot split a credential.
    const title = truncate(this.sanitize(event.title).replace(/\s+/g, " ").trim(), 120)
      || formatMessage("imDispatch.untitled", locale);
    const bot = truncate(this.sanitize(botName).replace(/\s+/g, " ").trim(), 80);
    const started = event.status === "started";
    const status = started ? "" : formatMessage(`imDispatch.${event.status}`, locale);
    const heading = formatMessage(started ? "imDispatch.started" : "imDispatch.result", locale, { title, bot, status });
    const safeDetail = this.sanitize(event.detail ?? "").trim();
    // A silent worker (NO_REPLY) has no user-facing result; never forward the internal sentinel.
    const summary = extractMarkedGroupResultSummary(safeDetail);
    const detail = event.interrupted
      ? formatMessage("imDispatch.interrupted", locale)
      : safeDetail === NO_REPLY_TOKEN ? "" : summary || truncate(safeDetail, 1200);
    return detail ? `${heading}\n\n${detail}` : heading;
  }

  async sendDispatchStarted(event: DispatchStartedNotification, botName: string, locale: ResolvedUiLocale): Promise<void> {
    if (this.outboxPaused || !this.listMappingsForChannel(event.channelId).length) return;
    const text = this.formatDispatchNotification(event, botName, locale);
    // A fast task can finish while its assignment is still being sent.
    const sending = this.sendToChannel(event.channelId, text, `dispatch:${event.id}:started`, { persistDedupe: true });
    this.dispatchSends.set(event.id, sending);
    try {
      await sending;
    } finally {
      if (this.dispatchSends.get(event.id) === sending) this.dispatchSends.delete(event.id);
    }
  }

  /** Called synchronously inside the collaboration settlement transaction. */
  enqueueDispatchResult(event: DispatchResultNotification, botName: string, locale: ResolvedUiLocale): void {
    const refId = `dispatch:${event.id}:result`;
    this.enqueueOutbox(event.channelId, "dispatch", refId, {
      text: this.formatDispatchNotification(event, botName, locale), dispatchId: event.id,
    });
  }

  pauseDispatchResults(): void {
    this.pauseOutbox();
  }

  resumeDispatchResults(wakeDeferred = false): void {
    this.resumeOutbox(wakeDeferred);
  }

  async closeDispatchResults(): Promise<void> {
    await this.closeOutbox();
  }

  pauseOutbox(): void {
    this.outboxPaused = true;
    clearTimeout(this.outboxTimer);
    this.outboxTimer = undefined;
  }

  async closeOutbox(): Promise<void> {
    this.pauseOutbox();
    const timeout = new AbortController();
    try {
      if (this.outboxFlush) {
        await Promise.race([this.outboxFlush, delay(OUTBOX_SHUTDOWN_GRACE_MS, undefined, { signal: timeout.signal })]);
      }
    } finally {
      this.outboxAbort.abort();
      timeout.abort();
    }
  }

  async sendToChannel(
    channelId: string,
    text: string,
    dedupeKey?: string,
    options?: { persistDedupe?: boolean; dedupeKind?: "reply" | "artifact_caption" }
  ): Promise<number> {
    const persistedRef = options?.persistDedupe ? dedupeKey : undefined;
    const dedupeKind = options?.dedupeKind ?? "dispatch";
    if (persistedRef && options?.dedupeKind) {
      this.enqueueOutbox(channelId, options.dedupeKind, persistedRef, { text: this.sanitize(text) });
      await this.flushOutbox();
      return this.countSentToChannel(channelId, options.dedupeKind, persistedRef);
    }
    if (!persistedRef && dedupeKey && this.sentReplyIds.has(dedupeKey)) {
      return 0;
    }
    const mappings = this.listMappingsForChannel(channelId);
    if (mappings.length === 0) return 0;
    const alreadySent = persistedRef ? this.listSentMessagesForRef(dedupeKind, persistedRef) : [];
    const safeText = this.sanitize(text);
    let sent = 0;
    for (const m of mappings) {
      const accountId = m.accountId || (m.platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "");
      if (alreadySent.some((record) =>
        record.platform === m.platform && record.accountId === accountId && record.externalId === m.externalId
      )) continue;
      const adapter = this.resolveAdapterForRecord(m.platform, m.accountId);
      if (!adapter || !this.isCurrentProvider(m, adapter)) continue;
      try {
        const result = await adapter.sendMessage(m.externalId, safeText);
        if (persistedRef && result?.messageId) {
          this.recordSentMessage({
            platform: m.platform, accountId, externalId: m.externalId, messageId: result.messageId,
            kind: dedupeKind, refId: persistedRef,
          });
        }
        sent++;
      } catch (err) {
        console.warn(
          `[ImGatewayManager] Failed to send message to ${m.platform}:${m.accountId}:${m.externalId}:`,
          this.sanitize(err instanceof Error ? err.message : "error")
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

  private enqueueOutbox(channelId: string, kind: ImOutboxKind, refId: string, payload: ImOutboxPayload, mappingId?: string): void {
    const inserted = this.db.prepare(
      `INSERT INTO im_outbox (dedupe_key, mapping_id, channel_id, kind, ref_id, payload_json, next_attempt_at_ms, created_at)
       SELECT ?, m.id, m.channel_id, ?, ?, ?, ?, ? FROM im_channel_mappings m
       WHERE m.channel_id = ? AND (? IS NULL OR m.id = ?)
         AND NOT EXISTS (SELECT 1 FROM im_sent_messages s
           WHERE s.platform = m.platform AND s.account_id = m.account_id AND s.external_id = m.external_id
             AND s.ref_id = ? AND (s.kind = ? OR (? = 'offer' AND s.kind = 'offer_resolved')))
       ON CONFLICT (dedupe_key, mapping_id) DO NOTHING`
    ).run(`${kind}:${refId}`, kind, refId, JSON.stringify(payload), Date.now(), new Date().toISOString(),
      channelId, mappingId ?? null, mappingId ?? null, refId, kind, kind);
    if (inserted.changes) this.scheduleOutbox(0);
  }

  private scheduleOutbox(waitMs: number): void {
    if (this.outboxPaused || this.outboxAbort.signal.aborted || this.outboxFlush) return;
    clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = undefined;
      void this.flushOutbox();
    }, waitMs);
    this.outboxTimer.unref();
  }

  // Preserve insertion order for every destination so a terminal dispatch result
  // cannot overtake the user-facing reply that was queued before or after it.
  private static readonly outboxHeads = `FROM im_outbox q
    WHERE NOT EXISTS (
      SELECT 1 FROM im_outbox older WHERE older.mapping_id = q.mapping_id AND older.channel_id = q.channel_id
        AND older.rowid < q.rowid
    )`;

  private async flushOutbox(): Promise<void> {
    if (this.outboxFlush) return this.outboxFlush;
    if (this.outboxPaused || this.outboxAbort.signal.aborted) return;
    let next: number | undefined;
    const current = Promise.resolve().then(async () => {
      const rows = this.db.prepare(
        `SELECT q.* ${ImGatewayManager.outboxHeads} AND q.next_attempt_at_ms <= ? ORDER BY q.rowid LIMIT 32`
      ).all(Date.now()) as unknown as ImOutboxRow[];
      const results = await Promise.allSettled(rows.map((row) => this.deliverOutbox(row)));
      if (results.some((result) => result.status === "rejected")) throw new Error("IM outbox database write failed");
      if (this.outboxPaused || this.outboxAbort.signal.aborted) return;
      const due = this.db.prepare(`SELECT MIN(q.next_attempt_at_ms) AS due ${ImGatewayManager.outboxHeads}`).get()?.due;
      if (typeof due === "number") next = Math.max(0, due - Date.now());
    }).catch((err: unknown) => {
      console.warn("[ImGatewayManager] Failed to process IM outbox:", this.sanitize(String(err)));
      next = OUTBOX_RETRY_DELAYS_MS[0];
    }).finally(() => {
      this.outboxFlush = undefined;
      if (next !== undefined) this.scheduleOutbox(next);
    });
    this.outboxFlush = current;
    await current;
  }

  private async deliverOutbox(row: ImOutboxRow): Promise<void> {
    const signal = this.outboxAbort.signal;
    if (this.outboxPaused || signal.aborted) return;
    const payload = JSON.parse(row.payload_json) as ImOutboxPayload;
    if (payload.dispatchId) {
      await this.dispatchSends.get(payload.dispatchId)?.catch(() => {});
      if (this.outboxPaused || signal.aborted) return;
    }
    const record = this.db.prepare("SELECT * FROM im_channel_mappings WHERE id = ? AND channel_id = ?")
      .get(row.mapping_id, row.channel_id) as unknown as ImChannelMappingRow | undefined;
    const remove = () => this.db.prepare("DELETE FROM im_outbox WHERE dedupe_key = ? AND mapping_id = ?").run(row.dedupe_key, row.mapping_id);
    if (!record) { remove(); return; }
    const mapping = rowToMapping(record);
    const receipt = { platform: mapping.platform, accountId: mapping.accountId, externalId: mapping.externalId, kind: row.kind, refId: row.ref_id };
    if (this.hasSentMessage(receipt, mapping.accountId) ||
      (row.kind === "offer" && this.hasSentMessage({ ...receipt, kind: "offer_resolved" }, mapping.accountId))) {
      remove();
      return;
    }

    const offer = row.kind === "offer" || row.kind === "offer_edit" ? this.readOutboxOffer(row.ref_id) : undefined;
    const approval = row.kind === "approval" || row.kind === "approval_edit"
      ? this.db.prepare("SELECT status FROM approvals WHERE id = ? AND channel_id = ?").get(row.ref_id, row.channel_id)
      : undefined;
    if ((row.kind === "offer" && (!offer || offer.channelId !== row.channel_id || getImOfferStatus(offer) !== "pending" || readImOfferSecrets(offer) === null)) ||
        (row.kind === "approval" && approval?.status !== "pending")) {
      remove();
      return;
    }

    const adapter = this.resolveAdapterForRecord(mapping.platform, mapping.accountId);
    if (record.provider_id && adapter && record.provider_id !== adapter.providerId) {
      this.db.prepare("UPDATE im_outbox SET attempts = MAX(attempts, ?), last_error = ?, last_error_at_ms = ?, next_attempt_at_ms = ? WHERE dedupe_key = ? AND mapping_id = ?")
        .run(OUTBOX_RETRY_DELAYS_MS.length + 1, "IM_ACCOUNT_CHANGED", Date.now(), Date.now() + OUTBOX_RETRY_DELAYS_MS.at(-1)!, row.dedupe_key, row.mapping_id);
      return;
    }
    if (!adapter) {
      // Keep offline rows pending without running a timer loop or using a different account.
      this.db.prepare("UPDATE im_outbox SET next_attempt_at_ms = ? WHERE dedupe_key = ? AND mapping_id = ?")
        .run(Date.now() + OUTBOX_RETRY_DELAYS_MS.at(-1)!, row.dedupe_key, row.mapping_id);
      return;
    }
    const locale = payload.locale ?? "zh-CN";
    const idempotencyKey = mapping.platform === "feishu"
      ? crypto.createHash("sha256").update(sentMessageKey(receipt, mapping.accountId)).digest("base64url")
      : undefined;
    const options = { signal, idempotencyKey };
    try {
      let messageId = "";
      let hookPrivate = false;
      if (row.kind === "approval" && payload.card) {
        messageId = (await adapter.sendApprovalCard(mapping.externalId, payload.card, options))?.messageId ?? "";
      } else if (row.kind === "offer" && offer && adapter.sendOfferCard) {
        const card = this.renderOffer(offer, mapping.id, locale, offer.kind === "hook_change" && !this.isPrivateBinding(mapping));
        hookPrivate = offer.kind === "hook_change" && card.actions.length > 0;
        messageId = (await adapter.sendOfferCard(mapping.externalId, card, options)).messageId;
      } else if (row.kind === "offer_edit" && offer && payload.messageId && adapter.updateOfferCard) {
        await adapter.updateOfferCard(mapping.externalId, payload.messageId, this.renderOffer(offer, "", locale));
        messageId = payload.messageId;
      } else if (row.kind === "approval_edit" && payload.messageId && payload.text) {
        await adapter.editMessage(mapping.externalId, payload.messageId, payload.text);
        messageId = payload.messageId;
      } else if (payload.text !== undefined) {
        const sent = await adapter.sendMessage(mapping.externalId, payload.text, {
          ...options,
          getSegmentReceipt: (index) => this.readSegmentReceipt(row, index),
          saveSegmentReceipt: (index, id) => {
            if (!signal.aborted) this.saveSegmentReceipt(row, index, id);
          },
        });
        messageId = sent.messageId;
      }
      if (signal.aborted) return;
      if (!messageId) throw new Error("Provider did not return a message ID");
      this.writeSentMessage({ ...receipt, messageId, hookPrivate });
      if (row.kind === "offer_edit") {
        this.db.prepare("UPDATE im_sent_messages SET kind = 'offer_resolved' WHERE ref_key = ? AND message_id = ?")
          .run(sentMessageKey({ ...receipt, kind: "offer" }, mapping.accountId), messageId);
      }
      remove();

      // A desktop decision can arrive while the initial card is in flight.
      if (row.kind === "offer") {
        const latest = this.readOutboxOffer(row.ref_id);
        if (latest && latest.status !== "pending") this.enqueueOfferStatus(latest, locale);
      } else if (row.kind === "approval") {
        const latest = this.db.prepare("SELECT status FROM approvals WHERE id = ?").get(row.ref_id)?.status;
        if (latest && latest !== "pending") this.enqueueApprovalStatus(row.ref_id, String(latest), locale);
      }
    } catch (err) {
      if (signal.aborted) return;
      const delayMs = OUTBOX_RETRY_DELAYS_MS[Math.min(row.attempts, OUTBOX_RETRY_DELAYS_MS.length - 1)];
      const safeError = truncate(this.sanitize(err instanceof Error ? err.message : String(err)), 300);
      this.db.prepare("UPDATE im_outbox SET attempts = attempts + 1, next_attempt_at_ms = ?, last_error = ?, last_error_at_ms = ? WHERE dedupe_key = ? AND mapping_id = ?")
        .run(Date.now() + delayMs, safeError, Date.now(), row.dedupe_key, row.mapping_id);
      if (row.attempts < OUTBOX_RETRY_DELAYS_MS.length) {
        console.warn(`[ImGatewayManager] Outbox delivery failed for ${row.kind}:`, safeError);
      }
    }
  }

  private readSegmentReceipt(row: ImOutboxRow, index: number): string | undefined {
    return this.db.prepare("SELECT message_id FROM im_outbox_segments WHERE dedupe_key = ? AND mapping_id = ? AND segment = ?")
      .get(row.dedupe_key, row.mapping_id, index)?.message_id as string | undefined;
  }

  private saveSegmentReceipt(row: ImOutboxRow, index: number, id: string): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO im_outbox_segments (dedupe_key, mapping_id, segment, message_id)
       SELECT dedupe_key, mapping_id, ?, ? FROM im_outbox WHERE dedupe_key = ? AND mapping_id = ?`
    ).run(index, id, row.dedupe_key, row.mapping_id);
  }

  resumeOutbox(wakeDeferred = false): void {
    if (this.outboxAbort.signal.aborted) return;
    this.outboxPaused = false;
    if (wakeDeferred) {
      this.db.prepare("UPDATE im_outbox SET next_attempt_at_ms = ? WHERE attempts = 0 OR last_error = 'IM_ACCOUNT_CHANGED' OR kind IN ('approval', 'offer', 'approval_edit', 'offer_edit')")
        .run(Date.now());
    }
    this.scheduleOutbox(0);
  }

  private readOutboxOffer(id: string): OfferRecord | undefined {
    const offer = this.db.prepare("SELECT * FROM offers WHERE id = ?").get(id);
    if (!offer) return;
    return {
      id: String(offer.id), channelId: String(offer.channel_id), botId: String(offer.bot_id), kind: offer.kind as OfferRecord["kind"],
      title: String(offer.title), summary: String(offer.summary), payload: JSON.parse(String(offer.payload_json)),
      status: offer.status as OfferRecord["status"], decisionNote: String(offer.decision_note ?? ""),
      result: JSON.parse(String(offer.result_json ?? "{}")), createdAt: String(offer.created_at), decidedAt: String(offer.decided_at ?? ""),
    };
  }

  /**
   * Sends a message's attachments sequentially to every mapped IM chat for the channel.
   * Each (mapping, attachment) pair is idempotent via `im_sent_messages`, isolated from
   * failures in other attachments or adapters, and resolved safely against channel roots.
   */
  async sendAttachmentsToChannel(
    channelId: string,
    attachments: ReadonlyArray<AttachmentRecord>,
    options: {
      messageId: string;
      resolveRoots: () => AttachmentRootCandidates;
      kind?: "reply_attachment" | "artifact";
      notifyFailure?: boolean;
      locale?: ResolvedUiLocale;
      signal?: AbortSignal;
    }
  ): Promise<SendAttachmentsResult> {
    const result: SendAttachmentsResult = { sent: 0, skipped: 0, failed: 0, failures: [] };
    if (attachments.length === 0) return result;
    const mappings = this.listMappingsForChannel(channelId);
    if (mappings.length === 0) return result;

    const kind = options.kind ?? "reply_attachment";
    const locale: ResolvedUiLocale = options.locale ?? "zh-CN";
    const roots = options.resolveRoots();

    for (const m of mappings) {
      const accountId = m.accountId || (m.platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "");
      const adapter = this.resolveAdapterForRecord(m.platform, m.accountId);
      if (!adapter || !this.isCurrentProvider(m, adapter) || typeof adapter.sendAttachment !== "function") {
        result.skipped += attachments.length;
        continue;
      }

      const mappingFailures: Array<{ name: string; reason: string }> = [];

      for (let index = 0; index < attachments.length; index++) {
        if (options.signal?.aborted) {
          result.skipped += attachments.length - index;
          break;
        }
        const att = attachments[index];
        const pathHash = crypto
          .createHash("sha256")
          .update(`${att.scope ?? ""}:${att.path}`)
          .digest("hex")
          .slice(0, 12);
        const refId = `${options.messageId}:${index}:${pathHash}`;
        const receipt = {
          platform: m.platform,
          accountId,
          externalId: m.externalId,
          kind,
          refId,
        };
        if (this.hasSentMessage(receipt, accountId)) {
          result.skipped++;
          continue;
        }

        const displayName = this.sanitize(
          att.name?.trim() || att.path.split(/[\\/]/).pop() || `attachment-${index + 1}`
        );
        const resolved = resolveAttachmentFilePath(att, roots);
        if (!resolved.ok) {
          const reasonText = formatMessage(`imAttachment.reason.${resolved.reason}`, locale);
          console.warn(
            `[ImGatewayManager] Skipped outbound attachment (${resolved.reason}) for ${m.platform}:${accountId}:${m.externalId}: ${displayName}`
          );
          mappingFailures.push({ name: displayName, reason: reasonText });
          result.failures.push({
            platform: m.platform,
            accountId,
            externalId: m.externalId,
            name: displayName,
            reason: resolved.reason,
          });
          result.failed++;
          continue;
        }

        const idempotencyKey =
          m.platform === "feishu"
            ? crypto.createHash("sha256").update(sentMessageKey(receipt, accountId)).digest("base64url")
            : undefined;

        try {
          const sent = await adapter.sendAttachment(
            m.externalId,
            {
              name: resolved.name,
              mimeType: resolved.mimeType,
              filePath: resolved.filePath,
              size: resolved.size,
              kind: resolved.kind,
            },
            { signal: options.signal, idempotencyKey }
          );
          const sentKey = sentMessageKey(receipt, accountId);
          this.sentReplyIds.add(sentKey);
          if (this.sentReplyIds.size > 500) {
            const first = this.sentReplyIds.values().next().value;
            if (first) this.sentReplyIds.delete(first);
          }
          if (sent?.messageId) {
            this.recordSentMessage({ ...receipt, messageId: sent.messageId });
          }
          result.sent++;
        } catch (err) {
          const safeError = this.sanitize(err instanceof Error ? err.message : String(err));
          console.warn(
            `[ImGatewayManager] Failed to send attachment "${displayName}" to ${m.platform}:${accountId}:${m.externalId}: ${safeError}`
          );
          const shortReason = safeError
            ? truncate(safeError, 120)
            : formatMessage("imAttachment.reason.upload_error", locale);
          mappingFailures.push({ name: displayName, reason: shortReason });
          result.failures.push({
            platform: m.platform,
            accountId,
            externalId: m.externalId,
            name: displayName,
            reason: shortReason,
          });
          result.failed++;
        }
      }

      if (options.notifyFailure !== false && mappingFailures.length > 0 && !options.signal?.aborted) {
        const noticeHash = crypto
          .createHash("sha256")
          .update(mappingFailures.map((f) => `${f.name}:${f.reason}`).join("|"))
          .digest("hex")
          .slice(0, 12);
        const noticeReceipt = {
          platform: m.platform,
          accountId,
          externalId: m.externalId,
          kind: "attachment_notice",
          refId: `${options.messageId}:${noticeHash}`,
        };
        const items = mappingFailures.map((failure) => `${failure.name} (${failure.reason})`).join("; ");
        const text = this.sanitize(formatMessage("imAttachment.sendFailed", locale, { items }));
        try {
          this.enqueueOutbox(channelId, "attachment_notice", noticeReceipt.refId, { text }, m.id);
          await this.flushOutbox();
        } catch (err) {
          if (!(err instanceof Error) || !/im_outbox|no such table|FOREIGN KEY constraint/i.test(err.message)) throw err;
          try {
            await adapter.sendMessage(m.externalId, text);
          } catch {
            // The attachment result already records the original failure.
          }
        }
      }
    }

    return result;
  }

  private countSentToChannel(channelId: string, kind: ImOutboxKind, refId: string): number {
    return this.db.prepare(
      `SELECT COUNT(*) AS count FROM im_sent_messages s JOIN im_channel_mappings m
       ON s.platform = m.platform AND s.account_id = m.account_id AND s.external_id = m.external_id
       WHERE m.channel_id = ? AND s.kind = ? AND s.ref_id = ?`
    ).get(channelId, kind, refId)?.count as number;
  }

  async broadcastApproval(channelId: string, card: ImApprovalCardPayload, locale: ResolvedUiLocale = "zh-CN"): Promise<number> {
    this.enqueueOutbox(channelId, "approval", card.approvalId, {
      locale, card: { ...card, summary: truncate(this.sanitize(card.summary), 240) },
    });
    await this.flushOutbox();
    return this.countSentToChannel(channelId, "approval", card.approvalId);
  }

  private enqueueApprovalStatus(approvalId: string, status: string, locale: ResolvedUiLocale): void {
    const approval = this.db.prepare("SELECT channel_id FROM approvals WHERE id = ?").get(approvalId);
    if (!approval) return;
    for (const { platform, accountId, externalId, messageId } of this.listSentMessagesForRef("approval", approvalId)) {
      const mapping = this.getMapping(platform, externalId, accountId);
      if (mapping?.channelId !== approval.channel_id) continue;
      const text = status === "allowed" ? formatMessage("imApproval.allowed", locale)
        : status === "denied" ? formatMessage("imApproval.denied", locale) : formatMessage("imApproval.expired", locale);
      this.enqueueOutbox(mapping.channelId, "approval_edit", approvalId, { messageId, text }, mapping.id);
    }
  }

  async updateApprovalStatus(approvalId: string, status: string, locale: ResolvedUiLocale): Promise<void> {
    this.enqueueApprovalStatus(approvalId, status, locale);
    await this.flushOutbox();
  }

  async broadcastOffer(offer: OfferRecord, locale: ResolvedUiLocale): Promise<void> {
    if (getImOfferStatus(offer) !== "pending" || readImOfferSecrets(offer) === null) return;
    this.enqueueOutbox(offer.channelId, "offer", offer.id, { locale });
    await this.flushOutbox();
  }

  decideImOffer(event: ImOfferDecisionEvent, locale: ResolvedUiLocale, store: ImOfferStore): ImOfferDecisionResult {
    const accountId = event.accountId ?? "";
    const mapping = this.getInboundMapping(event.platform, event.externalId, accountId);
    if (!event.senderId || !event.messageId || !mapping || mapping.id !== event.mappingId) return "notInChat";

    const sent = this.db.prepare(
      `SELECT hook_private FROM im_sent_messages WHERE kind IN ('offer', 'offer_resolved') AND ref_id = ?
       AND platform = ? AND account_id = ? AND external_id = ? AND message_id = ?`
    ).get(event.offerId, event.platform, accountId, mapping.externalId, event.messageId);
    if (!sent) return "notInChat";
    const offer = store.getOffer(event.offerId);
    if (!offer || offer.channelId !== mapping.channelId) return "notInChat";
    if (offer.kind === "hook_change" && (!this.isPrivateBinding(mapping) || sent.hook_private !== 1 ||
      (event.platform === "telegram" && event.senderId !== mapping.externalId))) return "notInChat";
    if (offer.status !== "pending") {
      // Retry a card edit that may have failed when the proposal was settled.
      void this.updateOfferStatus(offer, locale).catch(() => {});
      return "alreadyHandled";
    }
    if (getImOfferStatus(offer) === "expired") return "expired";

    const options = readImOfferOptions(offer);
    const selectedOption = event.optionIndex === undefined ? undefined : options[event.optionIndex];
    if (event.decision === "accept" && options.length > 0) {
      if (event.optionIndex === undefined || selectedOption === undefined || !canShowImOfferOption(selectedOption, event.optionIndex)) {
        return "invalidChoice";
      }
    } else if (event.optionIndex !== undefined) {
      return "invalidChoice";
    }
    // Keeping the pending-state check and decision synchronous prevents concurrent callbacks from running the action twice.
    const resolved = store.decideOffer(offer.id, { decision: event.decision, note: "", selectedOption }, event.platform);
    return resolved.status === "accepted" ? "accepted" : "rejected";
  }

  private enqueueOfferStatus(offer: OfferRecord, locale: ResolvedUiLocale): void {
    if (offer.status === "pending") return;
    for (const { platform, accountId, externalId, messageId } of this.listSentMessagesForRef("offer", offer.id)) {
      const mapping = this.getMapping(platform, externalId, accountId);
      if (mapping?.channelId !== offer.channelId) continue;
      this.enqueueOutbox(mapping.channelId, "offer_edit", offer.id, { locale, messageId }, mapping.id);
    }
  }

  async updateOfferStatus(offer: OfferRecord, locale: ResolvedUiLocale): Promise<void> {
    this.enqueueOfferStatus(offer, locale);
    await this.flushOutbox();
  }

  async resyncPending(locale: ResolvedUiLocale, approvals: ReadonlyArray<{ channelId: string; card: ImApprovalCardPayload }>, channelId?: string): Promise<void> {
    const channel = channelId ?? null;
    const pending = this.db.prepare(
      "SELECT id, channel_id FROM offers WHERE status = 'pending' AND (? IS NULL OR channel_id = ?) ORDER BY created_at"
    ).all(channel, channel);
    for (const row of pending) {
      this.enqueueOutbox(String(row.channel_id), "offer", String(row.id), { locale });
    }
    for (const entry of approvals) {
      if (channelId && entry.channelId !== channelId) continue;
      const card = { ...entry.card, summary: truncate(this.sanitize(entry.card.summary), 240) };
      this.enqueueOutbox(entry.channelId, "approval", card.approvalId, { locale, card });
      for (const receipt of this.listSentMessagesForRef("approval", card.approvalId)) {
        const { platform, accountId, externalId, messageId } = receipt;
        if (this.getInboundMapping(platform, externalId, accountId)?.channelId === entry.channelId) {
          this.getAdapter(platform, accountId)?.restoreApprovalCard?.(externalId, messageId, card);
        }
      }
    }
    const resolved = this.db.prepare(
      `SELECT DISTINCT o.id FROM im_sent_messages s JOIN offers o ON s.ref_id = o.id
       WHERE s.kind = 'offer' AND o.status <> 'pending' AND (? IS NULL OR o.channel_id = ?)`
    ).all(channel, channel);
    for (const row of resolved) {
      const offer = this.readOutboxOffer(String(row.id));
      if (offer) this.enqueueOfferStatus(offer, locale);
    }
    const resolvedApprovals = this.db.prepare(
      `SELECT DISTINCT a.id, a.status FROM im_sent_messages s JOIN approvals a ON s.ref_id = a.id
       WHERE s.kind = 'approval' AND a.status <> 'pending' AND (? IS NULL OR a.channel_id = ?)`
    ).all(channel, channel);
    for (const row of resolvedApprovals) this.enqueueApprovalStatus(String(row.id), String(row.status), locale);
    await this.flushOutbox();
  }

  private renderOffer(offer: OfferRecord, mappingId: string, locale: ResolvedUiLocale, readOnly = false) {
    const guard = this.secretGuard ?? new OutboundSecretGuard();
    const secrets = readImOfferSecrets(offer);
    return renderImOfferCard(offer, mappingId, locale, (text) => secrets ? guard.redact(text, secrets) : "", { readOnly });
  }
}
