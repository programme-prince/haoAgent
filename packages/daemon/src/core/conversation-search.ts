import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  bufferToFloat32,
  buildFtsMatchQuery,
  cosineSimilarity,
  fetchEmbedding,
  float32ToBuffer,
  redactSensitiveText,
  tokenizeForFts,
  type EmbeddingConfig,
} from "@haoagent/memory";
import type {
  ChannelType,
  ConversationSearchHit,
  ConversationSearchInput,
  ConversationSearchResult,
  MessageHit,
  MessageSearch,
} from "@haoagent/shared";
import {
  SearchTelemetry,
  type SearchStatsResponse,
  type SearchTelemetryRecord,
} from "./search-telemetry.js";

const FTS_INDEX_VERSION = "v2";
const FTS_VERSION_KEY = "messages_fts_version";
const FTS_ROWID_KEY = "messages_fts_last_rowid";
const MAX_INDEXABLE_CHARS = 8000;
const MAX_SNIPPET_CHARS = 280;
const MAX_TURN_EMBEDDING_CHARS = 800;
const EMBEDDING_MIN_SIMILARITY = 0.35;
const EMBEDDING_CANDIDATE_SCAN_LIMIT = 2000;
const QUERY_EMBEDDING_CACHE_MAX = 64;
const MAX_EMBEDDING_QUEUE_SIZE = 256;

export type TurnEmbedder = (text: string) => Promise<Float32Array | null>;

export interface ConversationSearchOptions {
  embeddingConfig?: EmbeddingConfig;
  embedder?: TurnEmbedder;
  embeddingModel?: string;
  slowQueryThresholdMs?: number;
  telemetryWindowSize?: number;
  onSlowQuery?: (record: SearchTelemetryRecord, thresholdMs: number) => void;
}

interface MessageIndexCandidate {
  id: string;
  channelId: string;
  senderType: string;
  content: string;
  status?: string;
}

interface RawSearchRow {
  id: string;
  channel_id: string;
  channel_name: string;
  channel_type: ChannelType;
  archived: number;
  project_id: string | null;
  sender_type: "user" | "bot";
  sender_bot_id: string | null;
  sender_bot_name: string | null;
  content: string;
  created_at: string;
  fts_rank?: number;
}

interface EmbeddingScanRow {
  message_id: string;
  channel_id: string;
  sender_type: "user" | "bot";
  vector_blob: Uint8Array;
}

/**
 * Normalizes message content for SQLite FTS5 indexing: strips markdown fence markers
 * while preserving prose and code identifiers, and caps massive log pastes.
 */
export function prepareIndexableText(raw: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed === "NO_REPLY") return "";

  const normalized = trimmed
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/~~~[^\n]*\n?/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.length <= MAX_INDEXABLE_CHARS) return normalized;
  const head = Math.floor(MAX_INDEXABLE_CHARS * 0.7);
  const tail = MAX_INDEXABLE_CHARS - head;
  return `${normalized.slice(0, head)} ${normalized.slice(-tail)}`;
}

const CJK_SINGLE_CHAR_RE = /^[\u4e00-\u9fff\u3400-\u4dbf]$/;

function hasSingleCjkRun(query: string): boolean {
  const runs = query.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g);
  return Boolean(runs?.some((r) => r.length === 1));
}

function formatFtsToken(tok: string, allowPrefix: boolean): string {
  const escaped = tok.replace(/"/g, '""');
  if (allowPrefix && (/^[a-z0-9_]+$/.test(tok) || CJK_SINGLE_CHAR_RE.test(tok))) {
    return `"${escaped}"*`;
  }
  return `"${escaped}"`;
}

function buildStrictFtsAndQuery(query: string): string {
  const tokens = tokenizeForFts(query)
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  const unique = Array.from(new Set(tokens)).slice(0, 16);
  return unique.map((tok) => formatFtsToken(tok, true)).join(" AND ");
}

function buildPrefixFtsOrQuery(query: string): string {
  const tokens = tokenizeForFts(query)
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) return "";
  const unique = Array.from(new Set(tokens)).slice(0, 24);
  return unique.map((tok) => formatFtsToken(tok, tok.length >= 2 || CJK_SINGLE_CHAR_RE.test(tok))).join(" OR ");
}

function extractSnippet(content: string, queries: string[], maxChars = MAX_SNIPPET_CHARS): string {
  const normalized = (content || "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;

  const lower = normalized.toLowerCase();
  let bestPos = -1;
  for (const q of queries) {
    const clean = q.trim().toLowerCase();
    if (!clean) continue;
    const exactIdx = lower.indexOf(clean);
    if (exactIdx >= 0) {
      bestPos = exactIdx;
      break;
    }
    // Try sub-terms (space-separated or CJK bigrams) to center the window nicely
    const parts = clean.split(/\s+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      const idx = lower.indexOf(part);
      if (idx >= 0) {
        bestPos = idx;
        break;
      }
    }
    if (bestPos >= 0) break;
    const cjk = clean.replace(/[^\u4e00-\u9fff]/g, "");
    for (let i = 0; i + 2 <= cjk.length; i++) {
      const idx = lower.indexOf(cjk.slice(i, i + 2));
      if (idx >= 0) {
        bestPos = idx;
        break;
      }
    }
    if (bestPos >= 0) break;
  }

  if (bestPos < 0) {
    return `${normalized.slice(0, maxChars - 1)}…`;
  }

  const lead = Math.min(36, Math.floor(maxChars * 0.28));
  const start = Math.max(0, bestPos - lead);
  const end = Math.min(normalized.length, start + maxChars);
  const adjustedStart = Math.max(0, end - maxChars);
  const prefix = adjustedStart > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(adjustedStart, end)}${suffix}`;
}

export class ConversationSearchIndex {
  private readonly embeddingConfig?: EmbeddingConfig;
  private readonly embedder?: TurnEmbedder;
  private readonly embeddingModel: string;
  private readonly queryEmbeddingCache = new Map<string, Float32Array>();
  private readonly embeddingQueue: string[] = [];
  private readonly embeddingQueuedSet = new Set<string>();
  private embeddingDrainPromise: Promise<void> | null = null;
  private embeddingScanRowid = 0;
  private embeddingScanPending = false;
  private stopped = false;
  private backfillTimer: ReturnType<typeof setTimeout> | null = null;
  private lastIndexedRowid = 0;
  readonly telemetry: SearchTelemetry;

  constructor(
    private readonly db: DatabaseSync,
    options: ConversationSearchOptions = {}
  ) {
    this.embeddingConfig = options.embeddingConfig;
    this.embedder = options.embedder;
    this.embeddingModel =
      options.embeddingModel ?? options.embeddingConfig?.model ?? (options.embedder ? "custom-embedder" : "");
    this.telemetry = new SearchTelemetry({
      slowThresholdMs: options.slowQueryThresholdMs,
      windowSize: options.telemetryWindowSize,
      onSlowQuery: options.onSlowQuery,
    });
    this.loadSyncState();
  }

  hasEmbeddingsEnabled(): boolean {
    return Boolean(this.embedder || (this.embeddingConfig?.baseUrl && this.embeddingConfig?.apiKey && this.embeddingConfig?.model));
  }

  private loadSyncState(): void {
    try {
      const verRow = this.db
        .prepare("SELECT value_json FROM app_settings WHERE key = ?")
        .get(FTS_VERSION_KEY) as { value_json: string } | undefined;
      const version = verRow ? JSON.parse(verRow.value_json) : null;
      if (version !== FTS_INDEX_VERSION) {
        // v1 allocated unrelated FTS rowids. Rebuild the derived table before using message rowids.
        this.db.exec("DELETE FROM messages_fts");
        this.persistSyncState(0);
        return;
      }
      const rowidRow = this.db
        .prepare("SELECT value_json FROM app_settings WHERE key = ?")
        .get(FTS_ROWID_KEY) as { value_json: string } | undefined;
      const parsed = rowidRow ? Number(JSON.parse(rowidRow.value_json)) : 0;
      this.lastIndexedRowid = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch {
      this.lastIndexedRowid = 0;
    }
  }

  private persistSyncState(rowid: number): void {
    this.lastIndexedRowid = Math.max(this.lastIndexedRowid, rowid);
    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?), (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
        )
        .run(FTS_VERSION_KEY, JSON.stringify(FTS_INDEX_VERSION), now,
             FTS_ROWID_KEY, JSON.stringify(this.lastIndexedRowid), now);
    } catch {
      // ignore persistence errors on closed/readonly db
    }
  }

  /**
   * Upserts a single message into `messages_fts` and schedules an async turn embedding if configured.
   */
  indexMessage(msg: MessageIndexCandidate): void {
    if (this.stopped) return;
    if (msg.senderType !== "user" && msg.senderType !== "bot") {
      this.removeMessage(msg.id);
      return;
    }
    if (msg.status === "streaming" || msg.status === "queued") {
      return;
    }

    const indexable = prepareIndexableText(msg.content);
    const tokenized = indexable ? tokenizeForFts(indexable) : "";
    try {
      const row = this.db.prepare("SELECT rowid FROM messages WHERE id = ?").get(msg.id);
      if (!row) return;
      if (tokenized) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO messages_fts (rowid, message_id, channel_id, sender_type, tokenized_content)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(row.rowid, msg.id, msg.channelId, msg.senderType, tokenized);
      } else {
        this.db.prepare("DELETE FROM messages_fts WHERE rowid = ?").run(row.rowid);
      }
    } catch {
      // Never break primary message write path if FTS update fails
    }

    if (tokenized && this.hasEmbeddingsEnabled() && (msg.status === undefined || msg.status === "done")) {
      this.scheduleTurnEmbedding(msg.id);
    }
  }

  removeMessage(messageId: string): void {
    try {
      this.db.prepare("DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id = ?)").run(messageId);
      this.db.prepare("DELETE FROM conversation_turn_embeddings WHERE message_id = ?").run(messageId);
    } catch {
      // ignore
    }
  }

  removeChannel(channelId: string): void {
    try {
      this.db.prepare("DELETE FROM messages_fts WHERE channel_id = ?").run(channelId);
      this.db.prepare("DELETE FROM conversation_turn_embeddings WHERE channel_id = ?").run(channelId);
    } catch {
      // ignore
    }
  }

  /**
   * Synchronously indexes up to `batchSize` messages whose SQLite rowid is ahead of our cursor.
   * This is O(1) when already caught up, and guarantees direct DB inserts (e.g. imports/tests) are indexed.
   */
  syncUnindexedBatch(batchSize = 500): { indexed: number; hasMore: boolean } {
    if (this.stopped) return { indexed: 0, hasMore: false };
    if (this.hasEmbeddingsEnabled()) {
      this.embeddingScanPending = true;
      this.startEmbeddingDrain();
    }
    const rows = this.db
      .prepare(
        `SELECT rowid, id, channel_id, sender_type, content, status
         FROM messages
         WHERE rowid > ?
         ORDER BY rowid ASC
         LIMIT ?`
      )
      .all(this.lastIndexedRowid, batchSize) as Array<{
      rowid: number;
      id: string;
      channel_id: string;
      sender_type: string;
      content: string;
      status: string;
    }>;

    if (rows.length === 0) {
      return { indexed: 0, hasMore: false };
    }

    let indexed = 0;
    let maxRowid = this.lastIndexedRowid;
    const delStmt = this.db.prepare("DELETE FROM messages_fts WHERE rowid = ?");
    const insStmt = this.db.prepare(
      `INSERT OR REPLACE INTO messages_fts (rowid, message_id, channel_id, sender_type, tokenized_content)
       VALUES (?, ?, ?, ?, ?)`
    );

    this.db.exec("BEGIN");
    try {
      for (const row of rows) {
        maxRowid = Math.max(maxRowid, row.rowid);
        if (row.sender_type !== "user" && row.sender_type !== "bot") continue;
        if (row.status === "streaming" || row.status === "queued") continue;
        const indexable = prepareIndexableText(row.content);
        const tokenized = indexable ? tokenizeForFts(indexable) : "";
        if (tokenized) {
          insStmt.run(row.rowid, row.id, row.channel_id, row.sender_type, tokenized);
          indexed++;
        } else {
          delStmt.run(row.rowid);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.persistSyncState(maxRowid);

    return { indexed, hasMore: rows.length === batchSize };
  }

  /**
   * Starts non-blocking background backfill on daemon startup.
   */
  startBackgroundBackfill(batchSize = 500): void {
    if (this.stopped || this.backfillTimer) return;
    const step = () => {
      this.backfillTimer = null;
      if (this.stopped) return;
      try {
        const { hasMore } = this.syncUnindexedBatch(batchSize);
        if (hasMore && !this.stopped) {
          this.backfillTimer = setTimeout(step, 25);
          this.backfillTimer.unref?.();
        }
      } catch {
        // Ignore transient backfill errors; searches will catch up lazily
      }
    };
    this.backfillTimer = setTimeout(step, 10);
    this.backfillTimer.unref?.();
  }

  backfillAllSync(batchSize = 500): number {
    let total = 0;
    while (!this.stopped) {
      const { indexed, hasMore } = this.syncUnindexedBatch(batchSize);
      total += indexed;
      if (!hasMore) break;
    }
    return total;
  }

  stop(): void {
    this.stopped = true;
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    this.embeddingQueue.length = 0;
    this.embeddingQueuedSet.clear();
  }

  // ── Phase 2: Turn-level Vector Embeddings ────────────────────

  private async computeEmbedding(text: string): Promise<Float32Array | null> {
    if (!text.trim()) return null;
    if (this.embedder) {
      return this.embedder(text);
    }
    if (this.embeddingConfig) {
      return fetchEmbedding(text, this.embeddingConfig);
    }
    return null;
  }

  private async getQueryEmbedding(query: string): Promise<Float32Array | null> {
    if (!this.hasEmbeddingsEnabled()) return null;
    const key = query.trim().toLowerCase();
    if (!key) return null;
    if (this.queryEmbeddingCache.has(key)) {
      return this.queryEmbeddingCache.get(key) ?? null;
    }
    const vec = await this.computeEmbedding(query).catch(() => null);
    if (!vec?.length) return null;
    if (this.queryEmbeddingCache.size >= QUERY_EMBEDDING_CACHE_MAX) {
      const firstKey = this.queryEmbeddingCache.keys().next().value;
      if (firstKey !== undefined) this.queryEmbeddingCache.delete(firstKey);
    }
    this.queryEmbeddingCache.set(key, vec);
    return vec;
  }

  private buildRedactedTurnText(messageId: string): {
    channelId: string;
    senderType: "user" | "bot";
    turnText: string;
    createdAt: string;
  } | null {
    const row = this.db
      .prepare("SELECT id, channel_id, parent_message_id, sender_type, content, status, created_at FROM messages WHERE id = ?")
      .get(messageId) as
      | {
          id: string;
          channel_id: string;
          parent_message_id: string | null;
          sender_type: string;
          content: string;
          status: string;
          created_at: string;
        }
      | undefined;
    if (!row || (row.sender_type !== "user" && row.sender_type !== "bot")) return null;
    if (row.status !== "done") return null;

    const mainText = prepareIndexableText(row.content);
    if (!mainText) return null;

    let combined = mainText;
    if (row.sender_type === "user") {
      // Include brief previous bot question if available so short replies ("交大") carry context
      const prev = this.db
        .prepare(
          `SELECT content FROM messages
           WHERE channel_id = ? AND id < ? AND sender_type = 'bot' AND status = 'done'
           ORDER BY id DESC LIMIT 1`
        )
        .get(row.channel_id, row.id) as { content: string } | undefined;
      const prevClean = prev ? prepareIndexableText(prev.content).slice(0, 160) : "";
      combined = prevClean
        ? `问: ${prevClean}\n用户: ${mainText.slice(0, 620)}`
        : `用户: ${mainText.slice(0, 760)}`;
    } else {
      const parent = row.parent_message_id
        ? (this.db
            .prepare("SELECT content FROM messages WHERE id = ? AND sender_type = 'user'")
            .get(row.parent_message_id) as { content: string } | undefined)
        : (this.db
            .prepare(
              `SELECT content FROM messages
               WHERE channel_id = ? AND id < ? AND sender_type = 'user'
               ORDER BY id DESC LIMIT 1`
            )
            .get(row.channel_id, row.id) as { content: string } | undefined);
      const userClean = parent ? prepareIndexableText(parent.content).slice(0, 220) : "";
      combined = userClean
        ? `用户: ${userClean}\n回复: ${mainText.slice(0, 540)}`
        : `回复: ${mainText.slice(0, 760)}`;
    }

    // Critical privacy boundary: redact sensitive patterns BEFORE sending to any external embedding API
    const redacted = redactSensitiveText(combined).text.slice(0, MAX_TURN_EMBEDDING_CHARS).trim();
    if (!redacted) return null;

    return {
      channelId: row.channel_id,
      senderType: row.sender_type,
      turnText: redacted,
      createdAt: row.created_at,
    };
  }

  scheduleTurnEmbedding(messageId: string): void {
    if (this.stopped || !this.hasEmbeddingsEnabled()) return;
    if (this.embeddingQueuedSet.has(messageId)) return;
    if (this.embeddingQueue.length >= MAX_EMBEDDING_QUEUE_SIZE) {
      // A burst of live edits may include older rowids. Recover them from the DB after draining.
      this.embeddingScanRowid = 0;
      this.embeddingScanPending = true;
    } else {
      this.embeddingQueue.push(messageId);
      this.embeddingQueuedSet.add(messageId);
    }
    this.startEmbeddingDrain();
  }

  private startEmbeddingDrain(): void {
    if (!this.embeddingDrainPromise) {
      this.embeddingDrainPromise = Promise.resolve().then(() => this.drainEmbeddingQueue());
    }
  }

  // Only pull another bounded page when the queue is empty. Completed model rows are the durable
  // checkpoint, so a restart, late opt-in or model change never depends on the FTS cursor.
  private refillEmbeddingQueue(): void {
    const rows = this.db.prepare(
      `SELECT m.rowid, m.id, m.status, m.sender_type, e.model
       FROM messages m LEFT JOIN conversation_turn_embeddings e ON e.message_id = m.id
       WHERE m.rowid > ? ORDER BY m.rowid LIMIT ?`
    ).all(this.embeddingScanRowid, MAX_EMBEDDING_QUEUE_SIZE);
    this.embeddingScanPending = rows.length === MAX_EMBEDDING_QUEUE_SIZE;
    for (const row of rows) {
      this.embeddingScanRowid = Number(row.rowid);
      if (row.model === this.embeddingModel || row.status !== "done") continue;
      if (row.sender_type !== "user" && row.sender_type !== "bot") continue;
      this.embeddingQueue.push(String(row.id));
      this.embeddingQueuedSet.add(String(row.id));
    }
  }

  private async embedSingleMessage(messageId: string): Promise<void> {
    if (this.stopped || !this.hasEmbeddingsEnabled()) return;
    const built = this.buildRedactedTurnText(messageId);
    if (!built) return;
    const contentHash = crypto
      .createHash("sha256")
      .update(`${this.embeddingModel}\n${built.turnText}`)
      .digest("hex");

    const existing = this.db
      .prepare("SELECT content_hash FROM conversation_turn_embeddings WHERE message_id = ?")
      .get(messageId) as { content_hash: string } | undefined;
    if (existing?.content_hash === contentHash) return;

    const vec = await this.computeEmbedding(built.turnText).catch(() => null);
    if (!vec || vec.length === 0 || this.stopped) return;
    // A revision or deletion may have invalidated this request while the provider was running.
    if (this.buildRedactedTurnText(messageId)?.turnText !== built.turnText) return;

    const now = new Date().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO conversation_turn_embeddings
           (message_id, channel_id, sender_type, turn_text, content_hash, model, dims, vector_blob, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET
             turn_text = excluded.turn_text,
             content_hash = excluded.content_hash,
             model = excluded.model,
             dims = excluded.dims,
             vector_blob = excluded.vector_blob,
             updated_at = excluded.updated_at`
        )
        .run(
          messageId,
          built.channelId,
          built.senderType,
          built.turnText,
          contentHash,
          this.embeddingModel,
          vec.length,
          float32ToBuffer(vec),
          built.createdAt,
          now
        );
    } catch {
      // Ignore if message was deleted concurrently
    }
  }

  private async drainEmbeddingQueue(): Promise<void> {
    try {
      while (!this.stopped && (this.embeddingQueue.length || this.embeddingScanPending)) {
        if (!this.embeddingQueue.length) {
          this.refillEmbeddingQueue();
          if (this.embeddingScanPending) await new Promise<void>(resolve => setImmediate(resolve));
          continue;
        }
        const nextId = this.embeddingQueue.shift()!;
        this.embeddingQueuedSet.delete(nextId);
        await this.embedSingleMessage(nextId);
      }
    } finally {
      this.embeddingDrainPromise = null;
    }
  }

  /** Awaits all queued embeddings — useful for deterministic tests. */
  async flushEmbeddings(): Promise<void> {
    while (!this.stopped && this.embeddingDrainPromise) {
      await this.embeddingDrainPromise;
    }
  }

  // ── Shared Filter Helper ─────────────────────────────────────

  private buildScopeFilters(params: {
    accessibleChannelIds: string[] | null;
    includeArchived: boolean;
    sender: "all" | "user" | "bot";
    channelId?: string;
    projectId?: string;
    since?: string;
    until?: string;
  }): { clauses: string[]; values: Array<string | number>; impossible: boolean } {
    const clauses: string[] = [];
    const values: Array<string | number> = [];

    if (params.accessibleChannelIds !== null) {
      if (params.accessibleChannelIds.length === 0) {
        return { clauses, values, impossible: true };
      }
      const placeholders = params.accessibleChannelIds.map(() => "?").join(", ");
      clauses.push(`m.channel_id IN (${placeholders})`);
      values.push(...params.accessibleChannelIds);
    }

    if (!params.includeArchived) {
      clauses.push("c.archived = 0");
    }

    if (params.sender === "user") {
      clauses.push("m.sender_type = 'user'");
    } else if (params.sender === "bot") {
      clauses.push("m.sender_type = 'bot'");
    } else {
      clauses.push("m.sender_type IN ('user', 'bot')");
    }

    clauses.push("m.status NOT IN ('streaming', 'queued')");

    if (params.channelId) {
      clauses.push("m.channel_id = ?");
      values.push(params.channelId);
    }
    if (params.projectId) {
      clauses.push("c.project_id = ?");
      values.push(params.projectId);
    }
    if (params.since) {
      clauses.push("julianday(m.created_at) >= julianday(?)");
      values.push(params.since);
    }
    if (params.until) {
      clauses.push("julianday(m.created_at) <= julianday(?)");
      values.push(params.until);
    }

    return { clauses, values, impossible: false };
  }

  // ── Bot Conversation Search (FTS5 + Optional Vector Hybrid RRF) ──

  async searchForBot(params: {
    accessibleChannelIds: string[] | null;
    scope: "all_bots" | "own_channels";
    input: ConversationSearchInput;
  }): Promise<ConversationSearchResult> {
    const queries = Array.from(
      new Set(
        (params.input.queries ?? [])
          .map((q) => String(q || "").trim())
          .filter(Boolean)
      )
    ).slice(0, 6);

    if (queries.length === 0) {
      return { queries: [], scope: params.scope, totalFound: 0, hits: [] };
    }

    // Ensure any newly inserted messages are reflected in FTS5 before querying
    this.syncUnindexedBatch(1000);

    const sender = params.input.sender ?? "all";
    const includeArchived = params.input.includeArchived !== false;
    const limit = Math.max(1, Math.min(20, Number(params.input.limit) || 8));

    const filter = this.buildScopeFilters({
      accessibleChannelIds: params.accessibleChannelIds,
      includeArchived,
      sender,
      channelId: params.input.channelId,
      projectId: params.input.projectId,
      since: params.input.since,
      until: params.input.until,
    });

    if (filter.impossible) {
      return { queries, scope: params.scope, totalFound: 0, hits: [] };
    }

    const whereSql = filter.clauses.join(" AND ");

    // 1. FTS5 + exact substring recall across expanded queries
    interface LexicalAcc {
      row: RawSearchRow;
      bestBm25: number;
      matchedQueryCount: number;
      exactMatches: number;
    }
    const lexicalMap = new Map<string, LexicalAcc>();

    for (const q of queries) {
      const seenInThisQuery = new Set<string>();
      const matchExpr = buildPrefixFtsOrQuery(q) || buildFtsMatchQuery(q);
      if (matchExpr) {
        try {
          const rows = this.db
            .prepare(
              `SELECT m.id, m.channel_id, c.name AS channel_name, c.type AS channel_type,
                      c.archived, c.project_id, m.sender_type, m.sender_bot_id,
                      b.name AS sender_bot_name, m.content, m.created_at,
                      bm25(messages_fts) AS fts_rank
               FROM messages_fts
               JOIN messages m ON m.id = messages_fts.message_id
               JOIN channels c ON c.id = m.channel_id
               LEFT JOIN bots b ON b.id = m.sender_bot_id
               WHERE messages_fts MATCH ? AND ${whereSql}
               ORDER BY fts_rank ASC, m.id DESC
               LIMIT 50`
            )
            .all(matchExpr, ...filter.values) as unknown as RawSearchRow[];

          for (const r of rows) {
            const rank = typeof r.fts_rank === "number" && Number.isFinite(r.fts_rank) ? r.fts_rank : 0;
            const prev = lexicalMap.get(r.id);
            const isExact = r.content.toLowerCase().includes(q.toLowerCase());
            if (!prev) {
              lexicalMap.set(r.id, {
                row: r,
                bestBm25: rank,
                matchedQueryCount: 1,
                exactMatches: isExact ? 1 : 0,
              });
            } else {
              prev.bestBm25 = Math.min(prev.bestBm25, rank);
              if (!seenInThisQuery.has(r.id)) prev.matchedQueryCount++;
              if (isExact) prev.exactMatches++;
            }
            seenInThisQuery.add(r.id);
          }
        } catch {
          // Malformed FTS query fallback handled below
        }
      }

      // Exact literal substring fallback (catches 1-char CJK or punctuation/identifiers)
      const literalRows = this.db
        .prepare(
          `SELECT m.id, m.channel_id, c.name AS channel_name, c.type AS channel_type,
                  c.archived, c.project_id, m.sender_type, m.sender_bot_id,
                  b.name AS sender_bot_name, m.content, m.created_at
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           LEFT JOIN bots b ON b.id = m.sender_bot_id
           WHERE ${whereSql} AND instr(lower(m.content), lower(?)) > 0
           ORDER BY m.id DESC
           LIMIT 25`
        )
        .all(...filter.values, q) as unknown as RawSearchRow[];

      for (const r of literalRows) {
        const prev = lexicalMap.get(r.id);
        if (!prev) {
          lexicalMap.set(r.id, {
            row: r,
            bestBm25: -0.5,
            matchedQueryCount: 1,
            exactMatches: 1,
          });
        } else {
          if (!seenInThisQuery.has(r.id)) prev.matchedQueryCount++;
          prev.exactMatches++;
        }
        seenInThisQuery.add(r.id);
      }
    }

    const lexicalRanked = Array.from(lexicalMap.values()).sort((a, b) => {
      if (b.exactMatches !== a.exactMatches) return b.exactMatches - a.exactMatches;
      if (b.matchedQueryCount !== a.matchedQueryCount) return b.matchedQueryCount - a.matchedQueryCount;
      if (a.bestBm25 !== b.bestBm25) return a.bestBm25 - b.bestBm25; // lower BM25 is better in SQLite FTS5
      return b.row.id.localeCompare(a.row.id);
    });

    // 2. Phase 2: Optional Turn-level Vector Search
    const vectorRanked: Array<{ messageId: string; sim: number }> = [];
    if (this.hasEmbeddingsEnabled()) {
      const combinedQuery = queries.join(" ");
      const queryVec = await this.getQueryEmbedding(combinedQuery);
      if (queryVec) {
        const embRows = this.db
          .prepare(
            `SELECT e.message_id, e.channel_id, e.sender_type, e.vector_blob
             FROM conversation_turn_embeddings e
             JOIN messages m ON m.id = e.message_id
             JOIN channels c ON c.id = m.channel_id
             WHERE ${whereSql} AND e.model = ?
             ORDER BY m.id DESC
             LIMIT ?`
          )
          .all(...filter.values, this.embeddingModel, EMBEDDING_CANDIDATE_SCAN_LIMIT) as unknown as EmbeddingScanRow[];

        for (const row of embRows) {
          const vec = bufferToFloat32(row.vector_blob);
          const sim = cosineSimilarity(queryVec, vec);
          if (sim >= EMBEDDING_MIN_SIMILARITY) {
            vectorRanked.push({ messageId: row.message_id, sim });
          }
        }
        vectorRanked.sort((a, b) => b.sim - a.sim);
        vectorRanked.splice(40);
      }
    }

    // 3. Hydrate any vector-only hits that weren't in lexicalMap
    const rowById = new Map<string, RawSearchRow>();
    for (const item of lexicalRanked) {
      rowById.set(item.row.id, item.row);
    }
    const missingVecIds = vectorRanked
      .map((v) => v.messageId)
      .filter((id) => !rowById.has(id));
    if (missingVecIds.length > 0) {
      const placeholders = missingVecIds.map(() => "?").join(", ");
      const hydrated = this.db
        .prepare(
          `SELECT m.id, m.channel_id, c.name AS channel_name, c.type AS channel_type,
                  c.archived, c.project_id, m.sender_type, m.sender_bot_id,
                  b.name AS sender_bot_name, m.content, m.created_at
           FROM messages m
           JOIN channels c ON c.id = m.channel_id
           LEFT JOIN bots b ON b.id = m.sender_bot_id
           WHERE m.id IN (${placeholders})`
        )
        .all(...missingVecIds) as unknown as RawSearchRow[];
      for (const r of hydrated) {
        rowById.set(r.id, r);
      }
    }

    // 4. Reciprocal Rank Fusion (RRF) + Role Boost + Mild Recency
    const RRF_K = 60;
    const nowMs = Date.now();
    interface FusedEntry {
      row: RawSearchRow;
      score: number;
      matchedBy: Set<"fts" | "vector">;
    }
    const fused = new Map<string, FusedEntry>();

    lexicalRanked.forEach((item, idx) => {
      const base = 1 / (RRF_K + idx + 1);
      const multiBoost = 1 + Math.min(0.45, (item.matchedQueryCount - 1) * 0.15 + Math.min(2, item.exactMatches) * 0.1);
      fused.set(item.row.id, {
        row: item.row,
        score: base * multiBoost,
        matchedBy: new Set(["fts"]),
      });
    });

    vectorRanked.forEach((item, idx) => {
      const row = rowById.get(item.messageId);
      if (!row) return;
      const vecContribution = (1 / (RRF_K + idx + 1)) * (0.85 + Math.min(0.4, item.sim * 0.4));
      const existing = fused.get(item.messageId);
      if (existing) {
        existing.score += vecContribution;
        existing.matchedBy.add("vector");
      } else {
        fused.set(item.messageId, {
          row,
          score: vecContribution,
          matchedBy: new Set(["vector"]),
        });
      }
    });

    const scored = Array.from(fused.values()).map((entry) => {
      let score = entry.score;
      if (sender === "all" && entry.row.sender_type === "user") {
        score *= 1.12;
      }
      // Mild recency preference (up to +8% for very recent turns) while keeping archived/older matches strong
      const createdMs = Date.parse(entry.row.created_at);
      if (Number.isFinite(createdMs)) {
        const ageDays = Math.max(0, (nowMs - createdMs) / 86_400_000);
        score *= 1 + 0.08 * Math.exp(-ageDays / 45);
      }
      return { ...entry, score };
    });

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.row.id.localeCompare(a.row.id);
    });

    const maxScore = scored[0]?.score || 1;
    const perChannelCap = params.input.channelId ? limit : 3;
    const channelCounts = new Map<string, number>();
    const hits: ConversationSearchHit[] = [];

    for (const item of scored) {
      const chCount = channelCounts.get(item.row.channel_id) ?? 0;
      if (chCount >= perChannelCap) continue;
      channelCounts.set(item.row.channel_id, chCount + 1);

      const rawSnippet = extractSnippet(item.row.content, queries);
      const redaction = redactSensitiveText(rawSnippet);

      hits.push({
        messageId: item.row.id,
        channelId: item.row.channel_id,
        channelName: item.row.channel_name,
        channelType: item.row.channel_type,
        archived: item.row.archived === 1,
        projectId: item.row.project_id ?? undefined,
        senderType: item.row.sender_type,
        senderBotId: item.row.sender_bot_id,
        senderName:
          item.row.sender_type === "user"
            ? "用户"
            : item.row.sender_bot_name || item.row.sender_bot_id || "Bot",
        createdAt: item.row.created_at,
        snippet: redaction.text,
        score: Number(Math.min(1, item.score / maxScore).toFixed(4)),
        matchedBy: Array.from(item.matchedBy),
        redacted: redaction.redacted,
      });

      if (hits.length >= limit) break;
    }

    return {
      queries,
      scope: params.scope,
      totalFound: scored.length,
      hits,
    };
  }

  // ── Sidebar User Search (Shared FTS5 Accelerated + Literal Wildcard Safe) ──

  getSearchStats(options?: { recentLimit?: number }): SearchStatsResponse {
    let messageCount: number | null = null;
    try {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n?: number } | undefined;
      if (typeof row?.n === "number" && Number.isFinite(row.n)) messageCount = row.n;
    } catch {
      messageCount = null;
    }
    return {
      ...this.telemetry.snapshot(options),
      index: {
        messageCount,
        ftsVersion: FTS_INDEX_VERSION,
        lastIndexedRowid: this.lastIndexedRowid,
      },
    };
  }

  searchForUser(input: MessageSearch): { hits: MessageHit[]; more: boolean } {
    const start = this.telemetry.startTimer();
    const query = input.query.trim();
    const hasChannelFilter = Boolean(input.channelId);
    const hasProjectFilter = Boolean(input.projectId);
    const paginated = Boolean(input.before);
    const includeArchived = input.includeArchived !== false;

    if (!query) {
      this.telemetry.record({
        durationMs: this.telemetry.elapsedMs(start),
        syncMs: 0,
        syncIndexed: 0,
        queryLength: 0,
        termCount: 0,
        hasWhitespace: false,
        hasSingleCjk: false,
        hitCount: 0,
        hasMore: false,
        paginated,
        ftsBoundaryAttempted: false,
        usedFtsBoundary: false,
        ftsBoundaryError: false,
        usedMultiTermFallback: false,
        includeArchived,
        hasChannelFilter,
        hasProjectFilter,
      });
      return { hits: [], more: false };
    }

    const hasWhitespace = /\s/.test(query);
    const hasSingleCjk = hasSingleCjkRun(query);
    const termCount = hasWhitespace ? query.split(/\s+/).filter(Boolean).length : 1;

    // Catch up any directly inserted rows so FTS5 never lags behind messages
    const syncStart = this.telemetry.startTimer();
    const syncResult = this.syncUnindexedBatch(1000);
    const syncMs = this.telemetry.elapsedMs(syncStart);

    const filters = ["m.sender_type IN ('user', 'bot')"];
    if (input.includeArchived === false) filters.push("c.archived = 0");
    const values: string[] = [];
    if (input.projectId) {
      filters.push("c.project_id = ?");
      values.push(input.projectId);
    }
    if (input.channelId) {
      filters.push("m.channel_id = ?");
      values.push(input.channelId);
    }
    if (input.before) {
      filters.push("m.id < ?");
      values.push(input.before);
    }
    const whereBase = filters.join(" AND ");

    const formatRows = (
      rows: Array<Omit<MessageHit, "snippet"> & { fullContent: string }>,
      highlightTerms: string[]
    ): { hits: MessageHit[]; more: boolean } => ({
      hits: rows.slice(0, 30).map(({ fullContent, archived, ...rest }) => ({
        ...rest,
        archived: Boolean(archived),
        snippet: extractSnippet(fullContent, highlightTerms, 180),
      })),
      more: rows.length > 30,
    });

    const strictMatch = buildStrictFtsAndQuery(query);
    const needsInfixFallback = /[a-zA-Z0-9_]/.test(query) || hasSingleCjk;
    let ftsBoundaryAttempted = false;
    let usedFtsBoundary = false;
    let ftsBoundaryError = false;
    let usedMultiTermFallback = false;

    const searchPage = (terms: string[]) => {
      const checks = terms.map(() => "instr(lower(m.content), lower(?)) > 0").join(" AND ");
      const args = [...values, ...terms];
      // An exact 31st FTS hit bounds the oldest possible result. Even a full FTS page
      // can omit newer matches inside truncated text, so page on the original messages.
      let oldest: string | undefined;
      if (strictMatch && !needsInfixFallback) {
        ftsBoundaryAttempted = true;
        try {
          const boundary = this.db.prepare(
            `SELECT m.id FROM messages_fts
             JOIN messages m ON m.id = messages_fts.message_id
             JOIN channels c ON c.id = m.channel_id
             WHERE messages_fts MATCH ? AND ${whereBase} AND ${checks}
             ORDER BY m.id DESC LIMIT 1 OFFSET 30`
          ).get(strictMatch, ...args);
          if (typeof boundary?.id === "string") {
            oldest = boundary.id;
            usedFtsBoundary = true;
          }
        } catch {
          ftsBoundaryError = true;
          // Malformed FTS tokens must not prevent literal search.
        }
      }

      if (oldest) args.push(oldest);
      return this.db.prepare(
        `SELECT m.id, m.channel_id AS channelId, m.created_at AS createdAt,
                m.sender_type AS senderType, m.sender_bot_id AS senderBotId,
                c.archived AS archived, m.content AS fullContent
         FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE ${whereBase} AND ${checks}${oldest ? " AND m.id >= ?" : ""}
         ORDER BY m.id DESC LIMIT 31`
      ).all(...args) as unknown as Array<Omit<MessageHit, "snippet"> & { fullContent: string }>;
    };

    const literalRows = searchPage([query]);
    let result: { hits: MessageHit[]; more: boolean };
    if (literalRows.length || !strictMatch || !hasWhitespace) {
      result = formatRows(literalRows, [query]);
    } else {
      usedMultiTermFallback = true;
      const terms = query.split(/\s+/).filter(Boolean);
      result = formatRows(searchPage(terms), terms);
    }

    this.telemetry.record({
      durationMs: this.telemetry.elapsedMs(start),
      syncMs,
      syncIndexed: syncResult.indexed,
      queryLength: query.length,
      termCount,
      hasWhitespace,
      hasSingleCjk,
      hitCount: result.hits.length,
      hasMore: result.more,
      paginated,
      ftsBoundaryAttempted,
      usedFtsBoundary,
      ftsBoundaryError,
      usedMultiTermFallback,
      includeArchived,
      hasChannelFilter,
      hasProjectFilter,
    });

    return result;
  }
}
