import crypto from "node:crypto";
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
  created_at: string;
}

interface DispatchOutboxRow {
  dedupe_key: string;
  mapping_id: string;
  channel_id: string;
  dispatch_id: string;
  body: string;
  attempts: number;
}

interface ImOutboxRow {
  dedupe_key: string;
  mapping_id: string;
  channel_id: string;
  kind: "reply" | "approval" | "offer" | "artifact_caption" | "attachment_notice";
  ref_id: string;
  payload_json: string;
  attempts: number;
}

interface SentMessage {
  platform: ImPlatform;
  accountId?: string;
  externalId: string;
  messageId: string;
  kind: string;
  refId: string;
}

interface ImOfferStore {
  getOffer(id: string): OfferRecord | null;
  decideOffer(id: string, input: DecideOfferInput): OfferRecord;
}

const DISPATCH_RETRY_DELAYS_MS = [1_000, 5_000, 30_000, 120_000];
const DISPATCH_SHUTDOWN_GRACE_MS = 1_000;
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
  private readonly offerSends = new Map<string, Promise<void>>();
  private readonly offerEdits = new Map<string, Promise<void>>();
  private readonly dispatchResultAbort = new AbortController();
  private dispatchResultsPaused = true;
  private dispatchResultTimer?: NodeJS.Timeout;
  private dispatchResultFlush?: Promise<void>;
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
    this.pauseDispatchResults();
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
        "SELECT COUNT(*) AS pending, SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS retrying, SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS failed, (SELECT last_error FROM im_outbox WHERE last_error <> '' ORDER BY created_at DESC LIMIT 1) AS recent_error FROM im_outbox"
      ).get(OUTBOX_RETRY_DELAYS_MS.length) as { pending?: number; retrying?: number; failed?: number; recent_error?: string } | undefined;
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
    accountId?: string
  ): ImChannelMapping {
    const id = `im_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const trimmedExternalId = externalId.trim();
    const effectiveAccountId =
      platform === "feishu" ? accountId?.trim() || DEFAULT_FEISHU_ACCOUNT_ID : accountId?.trim() || "";
    const chatKind = this.inferChatKind(platform, trimmedExternalId, effectiveAccountId);
    try {
      this.db
        .prepare(
          `INSERT INTO im_channel_mappings (id, platform, account_id, external_id, bot_id, channel_id, chat_kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (platform, account_id, external_id) DO UPDATE SET
             bot_id = excluded.bot_id,
             channel_id = excluded.channel_id,
             chat_kind = excluded.chat_kind`
        )
        .run(id, platform, effectiveAccountId, trimmedExternalId, botId, channelId, chatKind, createdAt);
    } catch (err) {
      if (!(err instanceof Error) || !/chat_kind|no such column/i.test(err.message)) throw err;
      this.db
        .prepare(
          `INSERT INTO im_channel_mappings (id, platform, account_id, external_id, bot_id, channel_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (platform, account_id, external_id) DO UPDATE SET bot_id = excluded.bot_id, channel_id = excluded.channel_id`
        )
        .run(id, platform, effectiveAccountId, trimmedExternalId, botId, channelId, createdAt);
    }
    return this.getMapping(platform, trimmedExternalId, effectiveAccountId)!;
  }

  private inferChatKind(platform: ImPlatform, externalId: string, accountId: string): "group" | "p2p" {
    if (platform === "telegram") {
      const chatId = externalId.split(":", 1)[0]?.trim() ?? "";
      return /^-\d+$/.test(chatId) ? "group" : /^\d+$/.test(chatId) ? "p2p" : "group";
    }
    try {
      const row = this.db.prepare(
        "SELECT kind FROM im_feishu_discovered_chats WHERE account_id = ? AND chat_id = ? ORDER BY last_seen_at DESC LIMIT 1"
      ).get(accountId, externalId) as { kind?: string } | undefined;
      return row?.kind === "p2p" ? "p2p" : "group";
    } catch {
      return "group";
    }
  }

  recordChatKind(platform: ImPlatform, externalId: string, accountId = "", chatKind?: "group" | "p2p"): void {
    const kind = chatKind ?? this.inferChatKind(platform, externalId, accountId);
    this.db.prepare(
      "UPDATE im_channel_mappings SET chat_kind = ? WHERE platform = ? AND account_id = ? AND external_id = ?"
    ).run(kind, platform, platform === "feishu" ? accountId || DEFAULT_FEISHU_ACCOUNT_ID : "", externalId.trim());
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
    this.db.prepare(
      `INSERT INTO im_sent_messages (ref_key, platform, account_id, external_id, message_id, kind, ref_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (ref_key) DO UPDATE SET message_id = excluded.message_id, created_at = excluded.created_at`
    ).run(
      sentMessageKey(params, accountId), params.platform, accountId, params.externalId,
      params.messageId, params.kind, params.refId, new Date().toISOString()
    );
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
    const summary = extractMarkedGroupResultSummary(safeDetail) || safeDetail;
    const detail = event.interrupted
      ? formatMessage("imDispatch.interrupted", locale)
      : summary === NO_REPLY_TOKEN ? "" : (extractMarkedGroupResultSummary(safeDetail) ? summary : truncate(summary, 1200));
    return detail ? `${heading}\n\n${detail}` : heading;
  }

  async sendDispatchStarted(event: DispatchStartedNotification, botName: string, locale: ResolvedUiLocale): Promise<void> {
    if (this.dispatchResultsPaused || !this.listMappingsForChannel(event.channelId).length) return;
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
    if (!this.db.prepare("SELECT 1 FROM im_channel_mappings WHERE channel_id = ?").get(event.channelId)) return;
    const inserted = this.db.prepare(
      `INSERT INTO im_dispatch_outbox (dedupe_key, mapping_id, channel_id, dispatch_id, body, next_attempt_at_ms)
       SELECT ?, id, channel_id, ?, ?, ? FROM im_channel_mappings WHERE channel_id = ?
       ON CONFLICT (dedupe_key, mapping_id) DO NOTHING`
    ).run(
      `dispatch:${event.id}:result`, event.id, this.formatDispatchNotification(event, botName, locale),
      Date.now(), event.channelId
    );
    // The timer cannot run until the synchronous transaction has committed.
    if (inserted.changes) this.scheduleDispatchResults(0);
  }

  resumeDispatchResults(): void {
    if (this.dispatchResultAbort.signal.aborted) return;
    this.dispatchResultsPaused = false;
    this.scheduleDispatchResults(0);
  }

  pauseDispatchResults(): void {
    this.dispatchResultsPaused = true;
    clearTimeout(this.dispatchResultTimer);
    this.dispatchResultTimer = undefined;
  }

  async closeDispatchResults(): Promise<void> {
    if (this.dispatchResultAbort.signal.aborted) return;
    this.pauseDispatchResults();
    // Give already-issued requests a short chance to persist their receipts.
    const timeout = new AbortController();
    try {
      if (this.dispatchResultFlush) {
        await Promise.race([this.dispatchResultFlush, delay(DISPATCH_SHUTDOWN_GRACE_MS, undefined, { signal: timeout.signal })]);
      }
    } finally {
      this.dispatchResultAbort.abort();
      timeout.abort();
    }
  }

  private scheduleDispatchResults(waitMs: number): void {
    if (this.dispatchResultsPaused || this.dispatchResultFlush) return;
    clearTimeout(this.dispatchResultTimer);
    this.dispatchResultTimer = setTimeout(() => {
      this.dispatchResultTimer = undefined;
      this.dispatchResultFlush = this.flushDispatchResults()
        .then(() => {
          this.dispatchResultFlush = undefined;
          if (this.dispatchResultsPaused) return;
          const next = this.db.prepare("SELECT MIN(next_attempt_at_ms) AS due FROM im_dispatch_outbox").get()?.due;
          if (typeof next === "number") this.scheduleDispatchResults(Math.max(0, next - Date.now()));
        })
        .catch(() => {
          this.dispatchResultFlush = undefined;
          console.warn("[ImGatewayManager] Could not process the dispatch notification outbox.");
          this.scheduleDispatchResults(DISPATCH_RETRY_DELAYS_MS[0]);
        });
    }, waitMs);
    this.dispatchResultTimer.unref();
  }

  private async flushDispatchResults(): Promise<void> {
    const rows = this.db.prepare(
      `SELECT * FROM im_dispatch_outbox WHERE next_attempt_at_ms <= ?
       ORDER BY next_attempt_at_ms, rowid LIMIT 16`
    ).all(Date.now()) as unknown as DispatchOutboxRow[];
    // A failing adapter must not block delivery to a different binding.
    const results = await Promise.allSettled(rows.map((row) => this.deliverDispatchResult(row)));
    if (results.some((result) => result.status === "rejected")) throw new Error("Dispatch outbox write failed");
  }

  private async deliverDispatchResult(row: DispatchOutboxRow): Promise<void> {
    const assignment = this.dispatchSends.get(row.dispatch_id);
    if (assignment) await assignment.catch(() => {});
    if (this.dispatchResultsPaused) return;

    const mapping = this.db.prepare("SELECT * FROM im_channel_mappings WHERE id = ? AND channel_id = ?")
      .get(row.mapping_id, row.channel_id) as unknown as ImChannelMappingRow | undefined;
    const remove = () => this.db.prepare("DELETE FROM im_dispatch_outbox WHERE dedupe_key = ? AND mapping_id = ?")
      .run(row.dedupe_key, row.mapping_id);
    if (!mapping) {
      remove();
      return;
    }
    const accountId = mapping.account_id || (mapping.platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "");
    const receipt = {
      platform: mapping.platform, externalId: mapping.external_id, accountId, kind: "dispatch", refId: row.dedupe_key,
    };
    const alreadySent = this.db.prepare(
      `SELECT 1 FROM im_sent_messages WHERE kind = ? AND ref_id = ? AND platform = ? AND account_id = ? AND external_id = ?`
    ).get(receipt.kind, receipt.refId, receipt.platform, receipt.accountId, receipt.externalId);
    if (alreadySent) {
      remove();
      return;
    }

    const adapter = this.resolveAdapterForRecord(mapping.platform, mapping.account_id);
    let messageId: string | undefined;
    try {
      if (adapter) {
        const text = this.sanitize(row.body);
        const idempotencyKey = mapping.platform === "feishu"
          ? crypto.createHash("sha256").update(sentMessageKey(receipt, accountId)).digest("base64url")
          : undefined;
        const sent = await adapter.sendMessage(mapping.external_id, text, {
          signal: this.dispatchResultAbort.signal, idempotencyKey,
        });
        messageId = sent?.messageId;
      }
    } catch {
      // The adapter tracks the provider error. Only the retry state is persisted here.
    }
    if (this.dispatchResultAbort.signal.aborted) return;
    if (messageId) {
      this.writeSentMessage({ ...receipt, messageId });
      remove();
      return;
    }
    const retryDelay = DISPATCH_RETRY_DELAYS_MS[row.attempts];
    this.db.prepare(
      `UPDATE im_dispatch_outbox SET attempts = attempts + 1, next_attempt_at_ms = ?, body = ?
       WHERE dedupe_key = ? AND mapping_id = ?`
    ).run(
      retryDelay === undefined ? null : Date.now() + retryDelay,
      retryDelay === undefined ? "" : row.body,
      row.dedupe_key, row.mapping_id
    );
  }

  async sendToChannel(
    channelId: string,
    text: string,
    dedupeKey?: string,
    options?: { persistDedupe?: boolean; dedupeKind?: string }
  ): Promise<number> {
    const persistedRef = options?.persistDedupe ? dedupeKey : undefined;
    const dedupeKind = options?.dedupeKind ?? "dispatch";
    const durableKind = dedupeKind === "dispatch" ? undefined : dedupeKind as ImOutboxRow["kind"];
    if (persistedRef && durableKind) {
      try {
        this.enqueueTextOutbox(channelId, persistedRef, durableKind, text);
        await this.flushOutbox();
        this.scheduleOutbox(0);
        return this.listSentMessagesForRef(durableKind, persistedRef).filter((record) =>
          this.listMappingsForChannel(channelId).some((mapping) => mapping.platform === record.platform && mapping.accountId === record.accountId && mapping.externalId === record.externalId)
        ).length;
      } catch (err) {
        if (!(err instanceof Error) || !/im_outbox|no such table/i.test(err.message)) throw err;
      }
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
      if (!adapter) continue;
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

  private enqueueTextOutbox(channelId: string, dedupeKey: string, kind: ImOutboxRow["kind"], text: string): void {
    const refId = dedupeKey;
    this.db.prepare(
      `INSERT INTO im_outbox (dedupe_key, mapping_id, channel_id, kind, ref_id, payload_json, next_attempt_at_ms, created_at)
       SELECT ?, id, channel_id, ?, ?, ?, ?, ? FROM im_channel_mappings WHERE channel_id = ?
       ON CONFLICT (dedupe_key, mapping_id) DO NOTHING`
    ).run(dedupeKey, kind, refId, JSON.stringify({ text }), Date.now(), new Date().toISOString(), channelId);
  }

  private enqueueApprovalOutbox(channelId: string, card: ImApprovalCardPayload): void {
    const dedupeKey = `approval:${card.approvalId}`;
    this.db.prepare(
      `INSERT INTO im_outbox (dedupe_key, mapping_id, channel_id, kind, ref_id, payload_json, next_attempt_at_ms, created_at)
       SELECT ?, id, channel_id, 'approval', ?, ?, ?, ? FROM im_channel_mappings WHERE channel_id = ?
       ON CONFLICT (dedupe_key, mapping_id) DO NOTHING`
    ).run(dedupeKey, card.approvalId, JSON.stringify({ card }), Date.now(), new Date().toISOString(), channelId);
  }

  private enqueueOfferOutbox(offer: OfferRecord, locale: ResolvedUiLocale): void {
    const dedupeKey = `offer:${offer.id}`;
    this.db.prepare(
      `INSERT INTO im_outbox (dedupe_key, mapping_id, channel_id, kind, ref_id, payload_json, next_attempt_at_ms, created_at)
       SELECT ?, id, channel_id, 'offer', ?, ?, ?, ? FROM im_channel_mappings WHERE channel_id = ?
       ON CONFLICT (dedupe_key, mapping_id) DO NOTHING`
    ).run(dedupeKey, offer.id, JSON.stringify({ offerId: offer.id, locale }), Date.now(), new Date().toISOString(), offer.channelId);
  }

  private scheduleOutbox(waitMs: number): void {
    if (this.outboxFlush) return;
    clearTimeout(this.outboxTimer);
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = undefined;
      this.outboxFlush = this.flushOutboxInternal().catch(() => {}).finally(() => {
        this.outboxFlush = undefined;
        try {
          const due = this.db.prepare("SELECT MIN(next_attempt_at_ms) AS due FROM im_outbox").get()?.due;
          if (typeof due === "number") this.scheduleOutbox(Math.max(0, due - Date.now()));
        } catch {
          // The daemon may close the database while a best-effort timer is unwinding.
        }
      });
    }, waitMs);
    this.outboxTimer.unref();
  }

  private async flushOutbox(): Promise<void> {
    if (this.outboxFlush) {
      await this.outboxFlush;
      return;
    }
    const current = this.flushOutboxInternal();
    this.outboxFlush = current;
    try {
      await current;
    } finally {
      if (this.outboxFlush === current) this.outboxFlush = undefined;
    }
  }

  private async flushOutboxInternal(): Promise<void> {
    const rows = this.db.prepare(
      "SELECT * FROM im_outbox WHERE next_attempt_at_ms <= ? ORDER BY created_at, rowid LIMIT 32"
    ).all(Date.now()) as unknown as ImOutboxRow[];
    await Promise.all(rows.map((row) => this.deliverOutbox(row)));
  }

  private async deliverOutbox(row: ImOutboxRow): Promise<void> {
    const mapping = this.db.prepare("SELECT * FROM im_channel_mappings WHERE id = ? AND channel_id = ?")
      .get(row.mapping_id, row.channel_id) as unknown as ImChannelMappingRow | undefined;
    const remove = () => this.db.prepare("DELETE FROM im_outbox WHERE dedupe_key = ? AND mapping_id = ?").run(row.dedupe_key, row.mapping_id);
    if (!mapping) { remove(); return; }
    const accountId = mapping.account_id || (mapping.platform === "feishu" ? DEFAULT_FEISHU_ACCOUNT_ID : "");
    if (this.hasSentMessage({ platform: mapping.platform, externalId: mapping.external_id, kind: row.kind, refId: row.ref_id }, accountId)) {
      remove();
      return;
    }
    const adapter = this.resolveAdapterForRecord(mapping.platform, mapping.account_id);
    if (!adapter) return;
    try {
      const payload = JSON.parse(row.payload_json) as { text?: string; card?: ImApprovalCardPayload; offerId?: string; locale?: ResolvedUiLocale };
      let messageId = "";
      if (row.kind === "approval" && payload.card) {
        const sent = await adapter.sendApprovalCard(mapping.external_id, { ...payload.card, summary: this.sanitize(payload.card.summary) });
        messageId = sent?.messageId ?? "";
      } else if (row.kind === "offer" && payload.offerId && adapter.sendOfferCard) {
        const offer = this.db.prepare("SELECT * FROM offers WHERE id = ?").get(payload.offerId) as Record<string, unknown> | undefined;
        if (!offer) { remove(); return; }
        const current: OfferRecord = {
          id: String(offer.id), channelId: String(offer.channel_id), botId: String(offer.bot_id), kind: offer.kind as OfferRecord["kind"],
          title: String(offer.title), summary: String(offer.summary), payload: JSON.parse(String(offer.payload_json)), status: offer.status as OfferRecord["status"],
          decisionNote: String(offer.decision_note ?? ""), result: JSON.parse(String(offer.result_json ?? "{}")), createdAt: String(offer.created_at), decidedAt: String(offer.decided_at ?? ""),
        };
        if (getImOfferStatus(current) !== "pending") { remove(); return; }
        if (readImOfferSecrets(current) === null) { remove(); return; }
        const card = this.renderOffer(current, mapping.id, payload.locale ?? "zh-CN", mapping.chat_kind === "group" && current.kind === "hook_change");
        const sent = await adapter.sendOfferCard(mapping.external_id, card);
        messageId = sent.messageId;
      } else if (payload.text !== undefined) {
        const sent = await adapter.sendMessage(mapping.external_id, this.sanitize(payload.text), {
          idempotencyKey: mapping.platform === "feishu" ? crypto.createHash("sha256").update(row.dedupe_key + mapping.id).digest("base64url") : undefined,
        });
        messageId = sent.messageId;
      }
      if (!messageId) throw new Error("Provider did not return a message ID");
      this.writeSentMessage({ platform: mapping.platform, accountId, externalId: mapping.external_id, messageId, kind: row.kind, refId: row.ref_id });
      remove();
    } catch (err) {
      const delayMs = OUTBOX_RETRY_DELAYS_MS[row.attempts];
      const safeError = this.sanitize(err instanceof Error ? err.message : String(err));
      this.db.prepare("UPDATE im_outbox SET attempts = attempts + 1, next_attempt_at_ms = ?, last_error = ? WHERE dedupe_key = ? AND mapping_id = ?")
        .run(delayMs === undefined ? Date.now() + OUTBOX_RETRY_DELAYS_MS.at(-1)! : Date.now() + delayMs, safeError, row.dedupe_key, row.mapping_id);
      console.warn(`[ImGatewayManager] Outbox delivery failed for ${row.kind}:`, safeError);
    }
  }

  resumeOutbox(): void {
    this.scheduleOutbox(0);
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
      if (!adapter || typeof adapter.sendAttachment !== "function") {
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
        if (!this.hasSentMessage(noticeReceipt, accountId)) {
          const items = mappingFailures.map((f) => `${f.name} (${f.reason})`).join("; ");
          const noticeText = this.sanitize(formatMessage("imAttachment.sendFailed", locale, { items }));
          try {
            const noticeSent = await adapter.sendMessage(m.externalId, noticeText, { signal: options.signal });
            this.sentReplyIds.add(sentMessageKey(noticeReceipt, accountId));
            if (this.sentReplyIds.size > 500) {
              const first = this.sentReplyIds.values().next().value;
              if (first) this.sentReplyIds.delete(first);
            }
            if (noticeSent?.messageId) {
              this.recordSentMessage({ ...noticeReceipt, messageId: noticeSent.messageId });
            }
          } catch (err) {
            console.warn(
              `[ImGatewayManager] Failed to send attachment failure notice to ${m.platform}:${accountId}:${m.externalId}:`,
              this.sanitize(err instanceof Error ? err.message : "error")
            );
          }
        }
      }
    }

    return result;
  }

  async broadcastApproval(channelId: string, card: ImApprovalCardPayload): Promise<number> {
    try {
      this.enqueueApprovalOutbox(channelId, card);
      await this.flushOutbox();
      this.scheduleOutbox(0);
      return this.listSentMessagesForRef("approval", card.approvalId).filter((record) =>
        this.listMappingsForChannel(channelId).some((mapping) => mapping.platform === record.platform && mapping.accountId === record.accountId && mapping.externalId === record.externalId)
      ).length;
    } catch (err) {
      if (!(err instanceof Error) || !/im_outbox|no such table/i.test(err.message)) throw err;
    }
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

  async broadcastOffer(offer: OfferRecord, locale: ResolvedUiLocale, store: ImOfferStore): Promise<void> {
    if (getImOfferStatus(offer) !== "pending") return;
    try {
      this.enqueueOfferOutbox(offer, locale);
      await this.flushOutbox();
      this.scheduleOutbox(0);
      return;
    } catch (err) {
      if (!(err instanceof Error) || !/im_outbox|no such table/i.test(err.message)) throw err;
    }
    await Promise.all(this.listMappingsForChannel(offer.channelId).map((mapping) => {
      const key = `${offer.id}:${mapping.id}`;
      const inFlight = this.offerSends.get(key);
      if (inFlight) return inFlight;
      const send = this.sendOffer(mapping, offer, locale, store).finally(() => this.offerSends.delete(key));
      this.offerSends.set(key, send);
      return send;
    }));
  }

  private async sendOffer(mapping: ImChannelMapping, offer: OfferRecord, locale: ResolvedUiLocale, store: ImOfferStore): Promise<void> {
    const { platform, accountId, externalId } = mapping;
    const adapter = this.resolveAdapterForRecord(platform, accountId);
    const receipt = { platform, accountId, externalId, kind: "offer", refId: offer.id };
    if (!adapter?.sendOfferCard || this.hasSentMessage(receipt, accountId)) return;
    const current = store.getOffer(offer.id);
    if (!current || getImOfferStatus(current) !== "pending") return;
    if (readImOfferSecrets(current) === null) {
      console.warn(`[ImGatewayManager] Skipping ${platform} proposal card with unparseable credential fields`);
      return;
    }
    try {
      const card = this.renderOffer(current, mapping.id, locale, current.kind === "hook_change" && mapping.chatKind === "group");
      const { messageId } = await adapter.sendOfferCard(externalId, card);
      if (!messageId) throw new Error("Provider did not return a message ID");
      this.writeSentMessage({ ...receipt, messageId });
      // The desktop may resolve the proposal while the provider is acknowledging the send.
      const latest = store.getOffer(offer.id);
      if (latest && latest.status !== "pending") await this.updateOfferStatus(latest, locale);
    } catch {
      console.warn(`[ImGatewayManager] Failed to send or track ${platform} proposal card`);
    }
  }

  decideImOffer(event: ImOfferDecisionEvent, locale: ResolvedUiLocale, store: ImOfferStore): ImOfferDecisionResult {
    const accountId = event.accountId ?? "";
    const mapping = this.getMapping(event.platform, event.externalId, accountId);
    if (!event.senderId || !event.messageId || !mapping || mapping.id !== event.mappingId) return "notInChat";

    const sent = this.db.prepare(
      `SELECT 1 FROM im_sent_messages WHERE kind IN ('offer', 'offer_resolved') AND ref_id = ?
       AND platform = ? AND account_id = ? AND external_id = ? AND message_id = ?`
    ).get(event.offerId, event.platform, accountId, mapping.externalId, event.messageId);
    if (!sent) return "notInChat";
    const offer = store.getOffer(event.offerId);
    if (!offer || offer.channelId !== mapping.channelId) return "notInChat";
    if (offer.kind === "hook_change" && mapping.chatKind !== "p2p") return "notInChat";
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
    const resolved = store.decideOffer(offer.id, { decision: event.decision, note: "", selectedOption });
    return resolved.status === "accepted" ? "accepted" : "rejected";
  }

  async updateOfferStatus(offer: OfferRecord, locale: ResolvedUiLocale): Promise<void> {
    if (offer.status === "pending") return;
    await Promise.all(this.listSentMessagesForRef("offer", offer.id).map(async (record) => {
      const { platform, accountId, externalId, messageId } = record;
      const mapping = this.getMapping(platform, externalId, accountId);
      if (mapping?.channelId !== offer.channelId) return;
      const adapter = this.resolveAdapterForRecord(platform, accountId);
      if (!adapter?.updateOfferCard) return;
      const card = this.renderOffer(offer, "", locale, offer.kind === "hook_change" && mapping.chatKind === "group");
      const receiptKey = sentMessageKey({ ...record, kind: "offer", refId: offer.id }, accountId);
      const inFlight = this.offerEdits.get(receiptKey);
      if (inFlight) return inFlight;
      const edit = adapter.updateOfferCard(externalId, messageId, card).then(() => {
        this.db.prepare("UPDATE im_sent_messages SET kind = 'offer_resolved' WHERE ref_key = ? AND message_id = ?")
          .run(receiptKey, messageId);
      }).catch(() => {
        console.warn(`[ImGatewayManager] Failed to update ${platform} proposal card`);
      }).finally(() => this.offerEdits.delete(receiptKey));
      this.offerEdits.set(receiptKey, edit);
      return edit;
    }));
  }

  async resyncOfferStatuses(locale: ResolvedUiLocale, store: ImOfferStore): Promise<void> {
    const rows = this.db.prepare(
      `SELECT DISTINCT offers.id FROM im_sent_messages JOIN offers ON im_sent_messages.ref_id = offers.id
       WHERE im_sent_messages.kind = 'offer' AND offers.status <> 'pending'`
    ).all() as Array<{ id: string }>;
    for (const { id } of rows) {
      const offer = store.getOffer(id);
      if (offer) await this.updateOfferStatus(offer, locale);
    }
  }

  async resyncPendingOffers(locale: ResolvedUiLocale, store: ImOfferStore): Promise<void> {
    const rows = this.db.prepare("SELECT id FROM offers WHERE status = 'pending' ORDER BY created_at ASC").all() as Array<{ id: string }>;
    for (const row of rows) {
      const offer = store.getOffer(row.id);
      if (offer) await this.broadcastOffer(offer, locale, store);
    }
  }

  async resyncPendingApprovals(cards: ReadonlyArray<{ channelId: string; card: ImApprovalCardPayload }>): Promise<void> {
    for (const entry of cards) {
      await this.broadcastApproval(entry.channelId, entry.card);
    }
  }

  private renderOffer(offer: OfferRecord, mappingId: string, locale: ResolvedUiLocale, readOnly = false) {
    const guard = this.secretGuard ?? new OutboundSecretGuard();
    const secrets = readImOfferSecrets(offer);
    return renderImOfferCard(offer, mappingId, locale, (text) => secrets ? guard.redact(text, secrets) : "", { readOnly });
  }
}
