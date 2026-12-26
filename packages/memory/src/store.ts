import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  USER_MEMORY_SCOPE,
  botMemoryScope,
  parseBotIdFromScope,
  type CreateCandidateInput,
  type DeleteSelectedMemoryInput,
  type EditFactInput,
  type ForgetMemoryInput,
  type ForgetMemoryResult,
  type MemoryBackupPayload,
  type MemoryCandidate,
  type MemoryCategory,
  type MemoryExperience,
  type MemoryFact,
  type MemoryHistoryEvent,
  type MemoryImportPreview,
  type MemoryImportResult,
  type MemoryItem,
  type MemoryPrivacyAuditEntry,
  type MemoryPrivacyGrant,
  type MemoryScopeFilter,
  type MemorySearchHit,
  type MemorySearchResult,
  type MemorySnapshotResponse,
  type MemoryVaultStatus,
  type PrivacyGrantMode,
  type SaveExperienceInput,
  type SaveFactInput,
  type SaveMemoryInput,
  type SearchMemoriesInput,
  type SearchMemoryInput,
  type UpdateFactQualityInput,
} from "@haoagent/shared";
import { detectContradictingFact } from "./contradiction.js";
import {
  bufferToFloat32,
  cosineSimilarity,
  fetchEmbedding,
  float32ToBuffer,
  type EmbeddingConfig,
} from "./embeddings.js";
import {
  assembleMemoryInjection,
  decayFactScore,
  isFactInjectable,
  type BuiltMemoryInjection,
} from "./injection.js";
import { hashMemoryContent, parseMemoryMarkdown } from "./markdown.js";
import {
  buildDshBackupPayload,
  detectDshMemorySource,
  normalizeMemoryCategory,
  parseDshBackupPayload,
  renderReadableMarkdownExport,
} from "./migration.js";
import {
  FULL_MASK_PLACEHOLDER,
  MemoryPrivacyVault,
  inferPrivacyLabel,
  initNodePrivacyVault,
} from "./privacy.js";
import {
  extractLocalQueries,
  rankMemoryCandidates,
  rankMemoryQueries,
  type SearchableMemoryDoc,
} from "./search.js";
import { tokenizeForFts, type SqliteDatabaseLike } from "./tokenizer.js";

const DEFAULT_MAX_FACTS_PER_SCOPE = 500;
const MAX_EXPERIENCES_PER_SCOPE = 100;
const MAX_CANDIDATES_PER_SCOPE = 100;
const MAX_HISTORY_PER_SCOPE = 300;
const CATEGORY_DEFAULT_IMPORTANCE: Record<MemoryCategory, number> = {
  identity: 0.8,
  preference: 0.6,
  decision: 0.6,
  lesson: 0.6,
  general: 0.5,
};

export const MEMORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_facts (
    id                  TEXT PRIMARY KEY,
    scope               TEXT NOT NULL,
    category            TEXT NOT NULL DEFAULT 'general',
    text                TEXT NOT NULL,
    tokenized_content   TEXT NOT NULL DEFAULT '',
    tags_json           TEXT NOT NULL DEFAULT '[]',
    importance          REAL NOT NULL DEFAULT 0.5,
    confidence          REAL NOT NULL DEFAULT 1.0,
    source              TEXT NOT NULL DEFAULT 'manual',
    proactive           INTEGER NOT NULL DEFAULT 1,
    always_inject       INTEGER NOT NULL DEFAULT 0,
    is_private          INTEGER NOT NULL DEFAULT 0,
    private_label       TEXT NOT NULL DEFAULT '',
    recall_count        INTEGER NOT NULL DEFAULT 0,
    last_confirmed_at   TEXT NOT NULL,
    superseded_by       TEXT DEFAULT NULL,
    superseded_at       TEXT DEFAULT NULL,
    content_hash        TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_facts_scope_cat ON memory_facts(scope, category);
CREATE INDEX IF NOT EXISTS idx_memory_facts_scope_hash ON memory_facts(scope, content_hash);

CREATE TABLE IF NOT EXISTS memory_experiences (
    id                  TEXT PRIMARY KEY,
    scope               TEXT NOT NULL,
    title               TEXT NOT NULL,
    summary             TEXT NOT NULL DEFAULT '',
    details_json        TEXT NOT NULL DEFAULT '[]',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(scope, title)
);

CREATE INDEX IF NOT EXISTS idx_memory_experiences_scope ON memory_experiences(scope, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_candidates (
    id                  TEXT PRIMARY KEY,
    scope               TEXT NOT NULL,
    text                TEXT NOT NULL,
    category            TEXT NOT NULL DEFAULT 'general',
    reason              TEXT NOT NULL DEFAULT '',
    source_turn         TEXT NOT NULL DEFAULT '',
    suggested_private   INTEGER NOT NULL DEFAULT 0,
    private_label       TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_candidates_scope ON memory_candidates(scope, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_history (
    id                  TEXT PRIMARY KEY,
    scope               TEXT NOT NULL,
    action              TEXT NOT NULL,
    at                  TEXT NOT NULL,
    fact_json           TEXT DEFAULT NULL,
    experience_id       TEXT DEFAULT NULL,
    new_text            TEXT DEFAULT NULL,
    replaced_by         TEXT DEFAULT NULL,
    restored            INTEGER NOT NULL DEFAULT 0,
    count               INTEGER DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_history_scope ON memory_history(scope, at DESC);

CREATE TABLE IF NOT EXISTS memory_meta (
    key                 TEXT PRIMARY KEY,
    value               TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_v2 USING fts5(
    entity_id UNINDEXED,
    entity_type UNINDEXED,
    scope UNINDEXED,
    tokenized_content,
    tags,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
    memory_id           TEXT PRIMARY KEY,
    bot_id              TEXT NOT NULL,
    model               TEXT NOT NULL,
    dims                INTEGER NOT NULL,
    vector_blob         BLOB NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_privacy_grants (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL,
    bot_id              TEXT NOT NULL,
    fact_id             TEXT NOT NULL,
    grant_mode          TEXT NOT NULL DEFAULT 'session',
    expires_at          TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    revoked_at          TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_privacy_grants_chan_bot ON memory_privacy_grants(channel_id, bot_id, revoked_at);

CREATE TABLE IF NOT EXISTS memory_privacy_audit (
    id                  TEXT PRIMARY KEY,
    channel_id          TEXT NOT NULL,
    bot_id              TEXT NOT NULL,
    fact_id             TEXT DEFAULT NULL,
    private_label       TEXT NOT NULL DEFAULT '',
    reason              TEXT NOT NULL DEFAULT '',
    decision            TEXT NOT NULL,
    grant_mode          TEXT DEFAULT NULL,
    at                  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_privacy_audit_at ON memory_privacy_audit(at DESC);
`;

export interface MemoryStoreOptions {
  db: SqliteDatabaseLike;
  dataDir?: string;
  privacyVault?: MemoryPrivacyVault;
  resolveMemoryPath?: (botId: string) => string;
  embeddingConfig?: EmbeddingConfig;
  maxFactsPerScope?: number;
  dshMemoryPath?: string;
}

interface FactRow {
  id: string;
  scope: string;
  category: string;
  text: string;
  tags_json: string;
  importance: number;
  confidence: number;
  source: string;
  proactive: number;
  always_inject: number;
  is_private?: number;
  private_label?: string;
  recall_count: number;
  last_confirmed_at: string;
  superseded_by: string | null;
  superseded_at: string | null;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

interface ExperienceRow {
  id: string;
  scope: string;
  title: string;
  summary: string;
  details_json: string;
  created_at: string;
  updated_at: string;
}

interface CandidateRow {
  id: string;
  scope: string;
  text: string;
  category: string;
  reason: string;
  source_turn: string;
  suggested_private?: number;
  private_label?: string;
  created_at: string;
}

interface PrivacyGrantRow {
  id: string;
  channel_id: string;
  bot_id: string;
  fact_id: string;
  private_label?: string;
  grant_mode: string;
  expires_at: string;
  created_at: string;
  revoked_at: string | null;
}

interface PrivacyAuditRow {
  id: string;
  channel_id: string;
  bot_id: string;
  fact_id: string | null;
  private_label: string;
  reason: string;
  decision: string;
  grant_mode: string | null;
  at: string;
}

interface HistoryRow {
  id: string;
  scope: string;
  action: string;
  at: string;
  fact_json: string | null;
  experience_id: string | null;
  new_text: string | null;
  replaced_by: string | null;
  restored: number;
  count: number | null;
}

interface LegacyMemoryRow {
  id: string;
  bot_id: string;
  category: string;
  content: string;
  tags_json: string;
  importance: number;
  content_hash: string;
  created_at: string;
  updated_at: string;
}

function normalizeTextKey(text: string): string {
  return text.trim();
}

function hashScopedText(text: string): string {
  return crypto.createHash("sha256").update(normalizeTextKey(text)).digest("hex").slice(0, 16);
}

export class BotMemoryStore {
  private readonly db: SqliteDatabaseLike;
  private readonly privacyVault: MemoryPrivacyVault;
  private readonly resolveMemoryPath?: (botId: string) => string;
  private readonly maxFactsPerScope: number;
  private readonly dshMemoryPath?: string;
  private embeddingConfig?: EmbeddingConfig;

  constructor(options: MemoryStoreOptions) {
    this.db = options.db;
    this.privacyVault = options.privacyVault ?? initNodePrivacyVault(options.dataDir);
    this.resolveMemoryPath = options.resolveMemoryPath;
    this.embeddingConfig = options.embeddingConfig;
    this.maxFactsPerScope = options.maxFactsPerScope ?? DEFAULT_MAX_FACTS_PER_SCOPE;
    this.dshMemoryPath = options.dshMemoryPath;
    this.db.exec(MEMORY_SCHEMA_SQL);
    this.ensurePrivacyColumns();
    this.migrateLegacySqliteTableIfPresent();
  }

  getPrivacyVault(): MemoryPrivacyVault {
    return this.privacyVault;
  }

  setPrivacyKey(key: Buffer, mode: Exclude<MemoryVaultStatus["encryptionMode"], "locked">): void {
    this.privacyVault.setKey(key, mode);
  }

  getVaultStatus(): MemoryVaultStatus {
    return this.privacyVault.getStatus();
  }

  private ensurePrivacyColumns(): void {
    const factCols = (this.db.prepare("PRAGMA table_info(memory_facts)").all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!factCols.includes("is_private")) {
      this.db.exec("ALTER TABLE memory_facts ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0");
    }
    if (!factCols.includes("private_label")) {
      this.db.exec("ALTER TABLE memory_facts ADD COLUMN private_label TEXT NOT NULL DEFAULT ''");
    }
    const candCols = (this.db.prepare("PRAGMA table_info(memory_candidates)").all() as Array<{ name: string }>).map(
      (c) => c.name
    );
    if (!candCols.includes("suggested_private")) {
      this.db.exec("ALTER TABLE memory_candidates ADD COLUMN suggested_private INTEGER NOT NULL DEFAULT 0");
    }
    if (!candCols.includes("private_label")) {
      this.db.exec("ALTER TABLE memory_candidates ADD COLUMN private_label TEXT NOT NULL DEFAULT ''");
    }
  }

  setEmbeddingConfig(config?: EmbeddingConfig): void {
    this.embeddingConfig = config;
  }

  /**
   * One-time idempotent migration from legacy `memory_items` table into `memory_facts`.
   */
  private migrateLegacySqliteTableIfPresent(): void {
    const marker = this.getMeta("migrated_legacy_memory_items");
    if (marker) return;

    const tableExists = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'")
      .get() as { name: string } | undefined;
    if (!tableExists) {
      this.setMeta("migrated_legacy_memory_items", "1");
      return;
    }

    const legacyRows = this.db
      .prepare("SELECT * FROM memory_items ORDER BY created_at ASC")
      .all() as LegacyMemoryRow[];

    for (const row of legacyRows) {
      const scope = botMemoryScope(row.bot_id);
      const text = (row.content || "").trim();
      if (!text) continue;
      const existing = this.db
        .prepare("SELECT id FROM memory_facts WHERE id = ? OR (scope = ? AND text = ? AND superseded_by IS NULL) LIMIT 1")
        .get(row.id, scope, text) as { id: string } | undefined;
      if (existing) continue;

      const category = normalizeMemoryCategory(row.category);
      const imp = Math.max(0, Math.min(1, (Number(row.importance) || 3) / 5));
      let tags: string[] = [];
      try {
        tags = JSON.parse(row.tags_json || "[]") as string[];
      } catch {
        tags = [];
      }

      this.insertFactRow({
        id: row.id,
        scope,
        category,
        text,
        tags,
        importance: Number(imp.toFixed(4)),
        confidence: 1.0,
        source: "legacy_sqlite",
        proactive: true,
        alwaysInject: false,
        recallCount: 0,
        lastConfirmedAt: row.updated_at || row.created_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at || row.created_at,
      });
    }

    this.setMeta("migrated_legacy_memory_items", "1");
  }

  /**
   * Idempotently migrate a bot's legacy MEMORY.md file into SQLite `bot:<botId>`.
   */
  migrateLegacyMarkdownForBot(botId: string, explicitPath?: string): { migrated: number } {
    const metaKey = `migrated_md:${botId}`;
    if (this.getMeta(metaKey)) return { migrated: 0 };

    const filePath = explicitPath ?? this.resolveMemoryPath?.(botId);
    if (!filePath || !fs.existsSync(filePath)) {
      this.setMeta(metaKey, "0");
      return { migrated: 0 };
    }

    const raw = fs.readFileSync(filePath, "utf-8");
    const entries = parseMemoryMarkdown(raw);
    const scope = botMemoryScope(botId);
    let migrated = 0;

    for (const entry of entries) {
      const text = entry.content.trim();
      if (!text) continue;
      const exists = this.db
        .prepare("SELECT id FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL LIMIT 1")
        .get(scope, text) as { id: string } | undefined;
      if (exists) continue;

      const idExists = this.db
        .prepare("SELECT id FROM memory_facts WHERE id = ? LIMIT 1")
        .get(entry.id) as { id: string } | undefined;
      const id = idExists ? `mem_${crypto.randomBytes(6).toString("hex")}` : entry.id;
      const category = normalizeMemoryCategory(entry.category);
      const importance = Number(Math.max(0.1, Math.min(1.0, entry.importance / 5)).toFixed(4));

      this.insertFactRow({
        id,
        scope,
        category,
        text,
        tags: entry.tags,
        importance,
        confidence: 1.0,
        source: "migrated_markdown",
        proactive: true,
        alwaysInject: false,
        recallCount: 0,
        lastConfirmedAt: entry.createdAt,
        createdAt: entry.createdAt,
        updatedAt: entry.createdAt,
      });
      migrated++;
    }

    this.setMeta(metaKey, String(migrated));
    return { migrated };
  }

  migrateAllLegacyMarkdown(botIds: string[]): { totalMigrated: number } {
    let totalMigrated = 0;
    for (const botId of botIds) {
      totalMigrated += this.migrateLegacyMarkdownForBot(botId).migrated;
    }
    return { totalMigrated };
  }

  getScopeVersion(scope: string): string {
    const factMax = this.db
      .prepare("SELECT MAX(updated_at) AS ts, COUNT(*) AS cnt FROM memory_facts WHERE scope = ? AND superseded_by IS NULL")
      .get(scope) as { ts: string | null; cnt: number };
    const expMax = this.db
      .prepare("SELECT MAX(updated_at) AS ts, COUNT(*) AS cnt FROM memory_experiences WHERE scope = ?")
      .get(scope) as { ts: string | null; cnt: number };
    return `${factMax.cnt}:${factMax.ts || ""}|${expMax.cnt}:${expMax.ts || ""}`;
  }

  // ── Scope Helpers ────────────────────────────────────────────────────────

  resolveTargetScopes(botId: string | null | undefined, filter: MemoryScopeFilter = "all"): string[] {
    if (filter === "user" || !botId) return [USER_MEMORY_SCOPE];
    if (filter === "bot") return [botMemoryScope(botId)];
    return [USER_MEMORY_SCOPE, botMemoryScope(botId)];
  }

  resolveWriteScope(
    botId: string | null | undefined,
    explicit?: "user" | "bot",
    category?: string
  ): string {
    if (explicit === "user" || !botId) return USER_MEMORY_SCOPE;
    if (explicit === "bot") return botMemoryScope(botId);
    // Default routing when unspecified: personal identity goes to user, bot lessons stay with bot
    if (category === "identity") return USER_MEMORY_SCOPE;
    return botMemoryScope(botId);
  }

  // ── Snapshot (For UI Panel) ──────────────────────────────────────────────

  getSnapshot(scope = USER_MEMORY_SCOPE): MemorySnapshotResponse {
    const facts = this.listFacts(scope, { includePrivate: scope === USER_MEMORY_SCOPE });
    const experiences = this.listExperiences(scope);
    const candidates = this.listCandidates(scope);
    const history = this.listHistory(scope, 100);

    const byCategory: Record<string, number> = {
      identity: 0,
      preference: 0,
      decision: 0,
      general: 0,
      lesson: 0,
    };
    let privateFacts = 0;
    for (const f of facts) {
      if (f.isPrivate) {
        privateFacts++;
      } else {
        byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
      }
    }

    let dshMigrationAvailable =
      scope === USER_MEMORY_SCOPE ? detectDshMemorySource(this.dshMemoryPath) : null;
    if (dshMigrationAvailable) {
      const sig = this.computeFileSignature(dshMigrationAvailable.path);
      if (sig && this.getMeta("dsh_migrated_signature") === sig) {
        dshMigrationAvailable = null;
      } else if (
        (facts.length > 0 || experiences.length > 0) &&
        this.isDshFileAlreadyMigrated(dshMigrationAvailable.path, facts, experiences)
      ) {
        if (sig) this.setMeta("dsh_migrated_signature", sig);
        dshMigrationAvailable = null;
      }
    }

    return {
      scope,
      facts,
      experiences,
      candidates,
      history,
      counts: {
        facts: facts.length - privateFacts,
        privateFacts,
        experiences: experiences.length,
        candidates: candidates.length,
        history: history.length,
        byCategory,
      },
      vaultStatus: this.getVaultStatus(),
      dshMigrationAvailable,
    };
  }

  // ── Facts CRUD & Governance ──────────────────────────────────────────────

  async saveFact(scope: string, input: SaveFactInput): Promise<MemoryFact> {
    const now = new Date().toISOString();
    const text = normalizeTextKey(input.text);
    if (!text) throw new Error("事实内容不能为空");
    const isPrivate = Boolean(input.isPrivate);
    if (isPrivate && scope !== USER_MEMORY_SCOPE) {
      throw new Error("隐私信息仅允许保存在全局个人记忆中");
    }
    const category = normalizeMemoryCategory(input.category);
    const importance = Number(
      Math.max(0, Math.min(1, input.importance ?? CATEGORY_DEFAULT_IMPORTANCE[category] ?? 0.5)).toFixed(4)
    );
    const confidence = Number(Math.max(0, Math.min(1, input.confidence ?? 1.0)).toFixed(4));
    const source = (input.source || "manual").slice(0, 300);
    const tags = Array.isArray(input.tags) ? input.tags.map((t) => t.trim()).filter(Boolean) : [];
    const proactive = isPrivate ? false : input.proactive !== false;
    const alwaysInject = isPrivate ? false : category === "identity" && Boolean(input.alwaysInject);

    if (isPrivate) {
      const privateLabel = (input.privateLabel || "").trim().slice(0, 80) || inferPrivacyLabel(text);
      const contentHash = hashScopedText(text);
      const existing = this.db
        .prepare(
          "SELECT * FROM memory_facts WHERE scope = ? AND is_private = 1 AND content_hash = ? AND superseded_by IS NULL LIMIT 1"
        )
        .get(USER_MEMORY_SCOPE, contentHash) as FactRow | undefined;
      if (existing) {
        this.db
          .prepare("UPDATE memory_facts SET private_label = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
          .run(privateLabel, now, now, existing.id);
        return this.getFactById(existing.id)!;
      }

      const encryptedText = this.privacyVault.encrypt(text);
      const id = `mem_${crypto.randomBytes(6).toString("hex")}`;
      this.insertFactRow({
        id,
        scope: USER_MEMORY_SCOPE,
        category,
        text: encryptedText,
        plainContentHash: contentHash,
        tags,
        importance,
        confidence,
        source,
        proactive: false,
        alwaysInject: false,
        isPrivate: true,
        privateLabel,
        recallCount: 0,
        lastConfirmedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const created = this.getFactById(id)!;
      this.recordHistory(USER_MEMORY_SCOPE, "created", { fact: this.factToSnapshot(created) });
      return created;
    }

    const activeFacts = this.listFacts(scope);

    // 1. Exact duplicate -> bump importance & updatedAt
    const exact = activeFacts.find((f) => f.text === text);
    if (exact) {
      const nextImp = Number(Math.min(1.0, exact.importance + 0.05).toFixed(4));
      this.db
        .prepare("UPDATE memory_facts SET importance = ?, updated_at = ?, last_confirmed_at = ? WHERE id = ?")
        .run(nextImp, now, now, exact.id);
      return this.getFactById(exact.id)!;
    }

    // 2. Prefix/suffix contradiction detection -> mark old fact superseded
    const contradicting = detectContradictingFact(text, activeFacts);
    if (contradicting) {
      this.recordHistory(scope, "superseded", {
        fact: this.factToSnapshot(contradicting),
        replacedBy: text,
      });
      this.db
        .prepare("UPDATE memory_facts SET superseded_by = ?, superseded_at = ?, updated_at = ? WHERE id = ?")
        .run(text, now, now, contradicting.id);
      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(contradicting.id);
    }

    // 3. Optional semantic dedup (cos >= 0.85) when embedding API is configured
    let newVec: Float32Array | null = null;
    if (this.embeddingConfig) {
      newVec = await fetchEmbedding(text, this.embeddingConfig).catch(() => null);
      if (newVec) {
        const embMap = this.loadEmbeddingsForIds(activeFacts.map((f) => f.id));
        for (const existing of activeFacts) {
          if (contradicting && existing.id === contradicting.id) continue;
          const oldVec = embMap.get(existing.id);
          if (!oldVec) continue;
          if (cosineSimilarity(newVec, oldVec) >= 0.85) {
            const nextImp = Number(Math.min(1.0, existing.importance + 0.05).toFixed(4));
            this.db
              .prepare("UPDATE memory_facts SET importance = ?, updated_at = ? WHERE id = ?")
              .run(nextImp, now, existing.id);
            return this.getFactById(existing.id)!;
          }
        }
      }
    }

    // 4. Insert new fact
    const id = `mem_${crypto.randomBytes(6).toString("hex")}`;
    this.insertFactRow({
      id,
      scope,
      category,
      text,
      tags,
      importance,
      confidence,
      source,
      proactive,
      alwaysInject,
      isPrivate: false,
      privateLabel: "",
      recallCount: 0,
      lastConfirmedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (newVec && this.embeddingConfig) {
      this.saveEmbedding(id, scope, this.embeddingConfig.model, newVec);
    } else if (this.embeddingConfig) {
      void this.tryIndexEmbedding(id, scope, text);
    }

    const created = this.getFactById(id)!;
    this.recordHistory(scope, "created", { fact: this.factToSnapshot(created) });

    // 5. Maintenance: purge superseded if >= 20, evict if over cap
    this.runAutoGovernance(scope);
    return created;
  }

  getFactById(id: string): MemoryFact | null {
    const row = this.db
      .prepare("SELECT * FROM memory_facts WHERE id = ? LIMIT 1")
      .get(id) as FactRow | undefined;
    return row ? this.rowToFact(row) : null;
  }

  listFacts(
    scope = USER_MEMORY_SCOPE,
    options: { includeSuperseded?: boolean; category?: string; includePrivate?: boolean } = {}
  ): MemoryFact[] {
    const clauses = ["scope = ?"];
    const params: unknown[] = [scope];
    if (!options.includeSuperseded) {
      clauses.push("superseded_by IS NULL");
    }
    if (!options.includePrivate) {
      clauses.push("COALESCE(is_private, 0) = 0");
    }
    if (options.category && options.category !== "all") {
      clauses.push("category = ?");
      params.push(normalizeMemoryCategory(options.category));
    }
    const rows = this.db
      .prepare(`SELECT * FROM memory_facts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, rowid DESC`)
      .all(...params) as FactRow[];
    return rows.map((r) => this.rowToFact(r));
  }

  listFactsAcrossScopes(scopes: string[], category?: string): MemoryFact[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const params: unknown[] = [...scopes];
    let catClause = "";
    if (category && category !== "all") {
      catClause = " AND category = ?";
      params.push(normalizeMemoryCategory(category));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_facts WHERE scope IN (${placeholders}) AND superseded_by IS NULL AND COALESCE(is_private, 0) = 0${catClause} ORDER BY updated_at DESC, rowid DESC`
      )
      .all(...params) as FactRow[];
    return rows.map((r) => this.rowToFact(r));
  }

  getTopFacts(scopes: string[], topK = 5): MemoryFact[] {
    const nowMs = Date.now();
    const facts = this.listFactsAcrossScopes(scopes).filter((f) => isFactInjectable(f, nowMs));
    return facts
      .sort((a, b) => decayFactScore(b, nowMs) - decayFactScore(a, nowMs))
      .slice(0, topK);
  }

  async editFact(
    scope: string,
    input: EditFactInput,
    options: { allowPrivate?: boolean } = {}
  ): Promise<MemoryFact | null> {
    const newText = normalizeTextKey(input.text);
    if (!newText) throw new Error("事实内容不能为空");

    let targetRow: FactRow | undefined;
    if (input.id) {
      const row = this.db
        .prepare("SELECT * FROM memory_facts WHERE id = ? AND scope = ? AND superseded_by IS NULL LIMIT 1")
        .get(input.id, scope) as FactRow | undefined;
      targetRow = row;
    } else if (input.oldText) {
      targetRow = this.db
        .prepare(
          "SELECT * FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL AND COALESCE(is_private, 0) = 0 LIMIT 1"
        )
        .get(scope, input.oldText.trim()) as FactRow | undefined;
    }
    if (!targetRow) return null;

    const target = this.rowToFact(targetRow);
    if (target.isPrivate && !options.allowPrivate) {
      throw new Error("隐私信息仅支持用户在记忆面板中手动编辑");
    }

    const nextCategory = input.category ? normalizeMemoryCategory(input.category) : target.category;
    const nextTags = input.tags ?? target.tags;
    const now = new Date().toISOString();

    if (target.isPrivate) {
      const nextLabel =
        input.privateLabel !== undefined
          ? input.privateLabel.trim().slice(0, 80) || target.privateLabel || inferPrivacyLabel(newText)
          : target.privateLabel || inferPrivacyLabel(newText);
      const contentHash = hashScopedText(newText);
      const dup = this.db
        .prepare(
          "SELECT id FROM memory_facts WHERE scope = ? AND is_private = 1 AND content_hash = ? AND superseded_by IS NULL AND id != ? LIMIT 1"
        )
        .get(scope, contentHash, target.id) as { id: string } | undefined;
      if (dup) throw new Error("隐私信息中已存在相同内容");

      const encrypted = this.privacyVault.encrypt(newText);
      this.recordHistory(scope, "edited", {
        fact: this.factToSnapshot(target),
        newText: FULL_MASK_PLACEHOLDER,
      });
      this.db
        .prepare(
          `UPDATE memory_facts
           SET text = ?, category = ?, tags_json = ?, private_label = ?, tokenized_content = '', content_hash = ?,
               proactive = 0, always_inject = 0, updated_at = ?, last_confirmed_at = ?
           WHERE id = ?`
        )
        .run(
          encrypted,
          nextCategory,
          JSON.stringify(nextTags),
          nextLabel,
          contentHash,
          now,
          now,
          target.id
        );
      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(target.id);
      this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(target.id);
      return this.getFactById(target.id);
    }

    // Prevent duplicate text within scope
    if (newText !== target.text) {
      const dup = this.db
        .prepare(
          "SELECT id FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL AND COALESCE(is_private, 0) = 0 AND id != ? LIMIT 1"
        )
        .get(scope, newText, target.id) as { id: string } | undefined;
      if (dup) throw new Error("已存在相同内容的事实");
    }

    const tokenized = tokenizeForFts(`${newText} ${nextTags.join(" ")}`);
    const contentHash = hashScopedText(newText);

    this.recordHistory(scope, "edited", {
      fact: this.factToSnapshot(target),
      newText,
    });

    this.db
      .prepare(
        `UPDATE memory_facts
         SET text = ?, category = ?, tags_json = ?, tokenized_content = ?, content_hash = ?,
             updated_at = ?, last_confirmed_at = ?
         WHERE id = ?`
      )
      .run(
        newText,
        nextCategory,
        JSON.stringify(nextTags),
        tokenized,
        contentHash,
        now,
        now,
        target.id
      );

    this.upsertFtsRow(target.id, "fact", scope, tokenized, nextTags.join(" "));
    if (this.embeddingConfig) {
      void this.tryIndexEmbedding(target.id, scope, newText);
    }

    return this.getFactById(target.id);
  }

  updateFactQuality(
    scope: string,
    factId: string,
    input: UpdateFactQualityInput
  ): MemoryFact | null {
    const target = this.getFactById(factId);
    if (!target || target.scope !== scope || target.supersededBy) return null;

    this.recordHistory(scope, "quality_changed", { fact: this.factToSnapshot(target) });

    const now = new Date().toISOString();
    const source = input.source !== undefined ? input.source.slice(0, 300) : target.source;
    const confidence =
      input.confidence !== undefined
        ? Number(Math.max(0, Math.min(1, input.confidence)).toFixed(4))
        : target.confidence;
    const importance =
      input.importance !== undefined
        ? Number(Math.max(0, Math.min(1, input.importance)).toFixed(4))
        : target.importance;
    const proactive = target.isPrivate
      ? false
      : input.proactive !== undefined
        ? input.proactive
        : target.proactive;
    const alwaysInject = target.isPrivate
      ? false
      : input.alwaysInject !== undefined
        ? target.category === "identity" && input.alwaysInject
        : target.alwaysInject;
    const lastConfirmedAt = input.confirmed ? now : target.lastConfirmedAt;

    this.db
      .prepare(
        `UPDATE memory_facts
         SET source = ?, confidence = ?, importance = ?, proactive = ?, always_inject = ?,
             last_confirmed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        source,
        confidence,
        importance,
        proactive ? 1 : 0,
        alwaysInject ? 1 : 0,
        lastConfirmedAt,
        now,
        target.id
      );

    return this.getFactById(target.id);
  }

  deleteFact(
    scope: string,
    target: { id?: string; text?: string },
    options: { allowPrivate?: boolean } = {}
  ): MemoryFact | null {
    let found: MemoryFact | null = null;
    if (target.id) {
      const f = this.getFactById(target.id);
      if (f && f.scope === scope && !f.supersededBy) found = f;
    } else if (target.text) {
      const row = this.db
        .prepare(
          "SELECT * FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL AND COALESCE(is_private, 0) = 0 LIMIT 1"
        )
        .get(scope, target.text.trim()) as FactRow | undefined;
      if (row) found = this.rowToFact(row);
    }
    if (!found) return null;
    if (found.isPrivate && !options.allowPrivate) {
      throw new Error("隐私信息不允许通过工具删除，请由用户在记忆面板中手动删除");
    }

    this.recordHistory(scope, "deleted", { fact: this.factToSnapshot(found) });
    this.db.prepare("DELETE FROM memory_facts WHERE id = ?").run(found.id);
    this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(found.id);
    this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(found.id);
    if (found.isPrivate) {
      this.db.prepare("DELETE FROM memory_privacy_grants WHERE fact_id = ?").run(found.id);
    }
    return found;
  }

  // ── Privacy Vault Operations (Global `user` scope only) ──────────────────

  setFactPrivacy(
    sourceScope: string,
    factId: string,
    input: { isPrivate: boolean; privateLabel?: string }
  ): MemoryFact | null {
    const row = this.db
      .prepare("SELECT * FROM memory_facts WHERE id = ? AND scope = ? AND superseded_by IS NULL LIMIT 1")
      .get(factId, sourceScope) as FactRow | undefined;
    if (!row) return null;

    const now = new Date().toISOString();
    const currentlyPrivate = Boolean(row.is_private);

    if (input.isPrivate) {
      const plaintext = currentlyPrivate ? this.privacyVault.decrypt(row.text) : row.text;
      const label =
        (input.privateLabel || "").trim().slice(0, 80) ||
        row.private_label ||
        inferPrivacyLabel(plaintext);
      const contentHash = hashScopedText(plaintext);
      const encrypted = this.privacyVault.encrypt(plaintext);

      this.db
        .prepare(
          `UPDATE memory_facts
           SET scope = ?, is_private = 1, private_label = ?, text = ?, tokenized_content = '',
               content_hash = ?, proactive = 0, always_inject = 0, updated_at = ?
           WHERE id = ?`
        )
        .run(USER_MEMORY_SCOPE, label, encrypted, contentHash, now, factId);

      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(factId);
      this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(factId);
      this.redactHistoryForFact(factId, label);

      const updated = this.getFactById(factId)!;
      this.recordHistory(USER_MEMORY_SCOPE, "privatized", {
        fact: this.factToSnapshot(updated),
      });
      return updated;
    }

    if (!currentlyPrivate) {
      return this.rowToFact(row);
    }

    const plaintext = this.privacyVault.decrypt(row.text);
    const dup = this.db
      .prepare(
        "SELECT id FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL AND COALESCE(is_private, 0) = 0 AND id != ? LIMIT 1"
      )
      .get(USER_MEMORY_SCOPE, plaintext, factId) as { id: string } | undefined;
    if (dup) {
      throw new Error("普通记忆中已存在相同内容，无法直接移出隐私");
    }

    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tags_json || "[]") as string[];
    } catch {
      tags = [];
    }
    const tokenized = tokenizeForFts(`${plaintext} ${tags.join(" ")}`);
    const contentHash = hashScopedText(plaintext);

    this.db
      .prepare(
        `UPDATE memory_facts
         SET is_private = 0, private_label = '', text = ?, tokenized_content = ?, content_hash = ?,
             proactive = 1, updated_at = ?
         WHERE id = ?`
      )
      .run(plaintext, tokenized, contentHash, now, factId);

    this.upsertFtsRow(factId, "fact", USER_MEMORY_SCOPE, tokenized, tags.join(" "));
    if (this.embeddingConfig) {
      void this.tryIndexEmbedding(factId, USER_MEMORY_SCOPE, plaintext);
    }
    this.db
      .prepare("UPDATE memory_privacy_grants SET revoked_at = ? WHERE fact_id = ? AND revoked_at IS NULL")
      .run(now, factId);

    const restored = this.getFactById(factId)!;
    this.recordHistory(USER_MEMORY_SCOPE, "unprivatized", {
      fact: this.factToSnapshot(restored),
    });
    return restored;
  }

  batchPrivatize(sourceScope: string, factIds: string[]): MemoryFact[] {
    const uniqueIds = Array.from(new Set(factIds));
    const results: MemoryFact[] = [];
    for (const id of uniqueIds) {
      const updated = this.setFactPrivacy(sourceScope, id, { isPrivate: true });
      if (updated) results.push(updated);
    }
    return results;
  }

  revealPrivateFact(factId: string): {
    id: string;
    privateLabel: string;
    category: MemoryCategory;
    text: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT * FROM memory_facts WHERE id = ? AND scope = ? AND is_private = 1 AND superseded_by IS NULL LIMIT 1"
      )
      .get(factId, USER_MEMORY_SCOPE) as FactRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      privateLabel: row.private_label || "隐私信息",
      category: normalizeMemoryCategory(row.category),
      text: this.privacyVault.decrypt(row.text),
    };
  }

  revealPrivateCandidate(candidateId: string): {
    id: string;
    privateLabel: string;
    category: MemoryCategory;
    text: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT * FROM memory_candidates WHERE id = ? AND scope = ? AND COALESCE(suggested_private, 0) = 1 LIMIT 1"
      )
      .get(candidateId, USER_MEMORY_SCOPE) as CandidateRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      privateLabel: row.private_label || "隐私信息",
      category: normalizeMemoryCategory(row.category),
      text: this.privacyVault.decrypt(row.text),
    };
  }

  listPrivateMeta(): Array<{
    id: string;
    privateLabel: string;
    category: MemoryCategory;
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, private_label, category, updated_at
         FROM memory_facts
         WHERE scope = ? AND is_private = 1 AND superseded_by IS NULL
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(USER_MEMORY_SCOPE) as Array<{
      id: string;
      private_label: string;
      category: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      privateLabel: r.private_label || "隐私信息",
      category: normalizeMemoryCategory(r.category),
      updatedAt: r.updated_at,
    }));
  }

  decryptPrivateFactsByIds(factIds: string[]): Array<{
    id: string;
    privateLabel: string;
    category: MemoryCategory;
    text: string;
  }> {
    const uniqueIds = Array.from(new Set(factIds.map((id) => id.trim()).filter(Boolean)));
    const out: Array<{ id: string; privateLabel: string; category: MemoryCategory; text: string }> = [];
    for (const id of uniqueIds) {
      const revealed = this.revealPrivateFact(id);
      if (revealed) out.push(revealed);
    }
    return out;
  }

  createPrivacyGrants(params: {
    channelId: string;
    botId: string;
    factIds: string[];
    grantMode: PrivacyGrantMode;
    ttlMinutes?: number;
  }): MemoryPrivacyGrant[] {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const ttlMin = Math.max(1, Math.min(240, params.ttlMinutes ?? 30));
    const expiresAt = new Date(
      nowMs + (params.grantMode === "once" ? 60_000 : ttlMin * 60_000)
    ).toISOString();

    const metaMap = new Map(this.listPrivateMeta().map((m) => [m.id, m]));
    const created: MemoryPrivacyGrant[] = [];
    for (const factId of Array.from(new Set(params.factIds))) {
      const meta = metaMap.get(factId);
      if (!meta) continue;
      // Supersede any existing active grant for the same triple
      this.db
        .prepare(
          `UPDATE memory_privacy_grants
           SET revoked_at = ?
           WHERE channel_id = ? AND bot_id = ? AND fact_id = ? AND revoked_at IS NULL`
        )
        .run(now, params.channelId, params.botId, factId);

      const id = `pgr_${crypto.randomBytes(6).toString("hex")}`;
      this.db
        .prepare(
          `INSERT INTO memory_privacy_grants
           (id, channel_id, bot_id, fact_id, grant_mode, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, params.channelId, params.botId, factId, params.grantMode, expiresAt, now);

      created.push({
        id,
        channelId: params.channelId,
        botId: params.botId,
        factId,
        privateLabel: meta.privateLabel,
        grantMode: params.grantMode,
        expiresAt,
        createdAt: now,
      });
    }
    return created;
  }

  listActivePrivacyGrants(channelId: string, botId?: string): MemoryPrivacyGrant[] {
    const now = new Date().toISOString();
    const clauses = [
      "g.channel_id = ?",
      "g.grant_mode = 'session'",
      "g.revoked_at IS NULL",
      "g.expires_at > ?",
      "f.scope = ?",
      "f.is_private = 1",
      "f.superseded_by IS NULL",
    ];
    const params: unknown[] = [channelId, now, USER_MEMORY_SCOPE];
    if (botId) {
      clauses.push("g.bot_id = ?");
      params.push(botId);
    }
    const rows = this.db
      .prepare(
        `SELECT g.*, f.private_label
         FROM memory_privacy_grants g
         INNER JOIN memory_facts f ON f.id = g.fact_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY g.created_at DESC`
      )
      .all(...params) as PrivacyGrantRow[];

    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      botId: r.bot_id,
      factId: r.fact_id,
      privateLabel: r.private_label || "隐私信息",
      grantMode: r.grant_mode === "once" ? "once" : "session",
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      revokedAt: r.revoked_at ?? undefined,
    }));
  }

  revokePrivacyGrants(params: { channelId: string; botId?: string; factId?: string }): number {
    const now = new Date().toISOString();
    const clauses = ["channel_id = ?", "revoked_at IS NULL"];
    const args: unknown[] = [now, params.channelId];
    if (params.botId) {
      clauses.push("bot_id = ?");
      args.push(params.botId);
    }
    if (params.factId) {
      clauses.push("fact_id = ?");
      args.push(params.factId);
    }
    const res = this.db
      .prepare(`UPDATE memory_privacy_grants SET revoked_at = ? WHERE ${clauses.join(" AND ")}`)
      .run(...args) as { changes?: number };
    const revoked = Number(res?.changes ?? 0);
    if (revoked > 0) {
      this.recordPrivacyAudit({
        channelId: params.channelId,
        botId: params.botId || "*",
        factId: params.factId,
        privateLabel: params.factId ? this.listPrivateMeta().find((m) => m.id === params.factId)?.privateLabel || "隐私信息" : "全部已授权项",
        reason: "用户手动收回授权",
        decision: "revoked",
      });
    }
    return revoked;
  }

  recordPrivacyAudit(entry: Omit<MemoryPrivacyAuditEntry, "id" | "at">): MemoryPrivacyAuditEntry {
    const id = `paud_${crypto.randomBytes(6).toString("hex")}`;
    const at = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_privacy_audit
         (id, channel_id, bot_id, fact_id, private_label, reason, decision, grant_mode, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        entry.channelId,
        entry.botId,
        entry.factId ?? null,
        entry.privateLabel.slice(0, 80),
        entry.reason.slice(0, 300),
        entry.decision,
        entry.grantMode ?? null,
        at
      );
    // Keep most recent 500 audit records
    this.db
      .prepare(
        `DELETE FROM memory_privacy_audit
         WHERE id NOT IN (SELECT id FROM memory_privacy_audit ORDER BY at DESC, rowid DESC LIMIT 500)`
      )
      .run();
    return { id, at, ...entry };
  }

  listPrivacyAudit(limit = 50): MemoryPrivacyAuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_privacy_audit ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as PrivacyAuditRow[];
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      botId: r.bot_id,
      factId: r.fact_id ?? undefined,
      privateLabel: r.private_label,
      reason: r.reason,
      decision: r.decision as MemoryPrivacyAuditEntry["decision"],
      grantMode: r.grant_mode === "once" || r.grant_mode === "session" ? r.grant_mode : undefined,
      at: r.at,
    }));
  }

  private redactHistoryForFact(factId: string, label: string): void {
    const rows = this.db
      .prepare("SELECT id, fact_json, new_text, replaced_by FROM memory_history WHERE fact_json LIKE ?")
      .all(`%${factId}%`) as Array<{
      id: string;
      fact_json: string | null;
      new_text: string | null;
      replaced_by: string | null;
    }>;
    for (const row of rows) {
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = row.fact_json ? (JSON.parse(row.fact_json) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.id !== factId) continue;
      parsed.text = FULL_MASK_PLACEHOLDER;
      parsed.isPrivate = true;
      parsed.privateLabel = label;
      this.db
        .prepare("UPDATE memory_history SET fact_json = ?, new_text = ?, replaced_by = ? WHERE id = ?")
        .run(
          JSON.stringify(parsed),
          row.new_text ? FULL_MASK_PLACEHOLDER : null,
          row.replaced_by ? FULL_MASK_PLACEHOLDER : null,
          row.id
        );
    }
  }

  // ── Experiences CRUD ─────────────────────────────────────────────────────

  listExperiences(scope = USER_MEMORY_SCOPE): MemoryExperience[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_experiences WHERE scope = ? ORDER BY updated_at DESC, rowid DESC")
      .all(scope) as ExperienceRow[];
    return rows.map((r) => this.rowToExperience(r));
  }

  listExperiencesAcrossScopes(scopes: string[]): MemoryExperience[] {
    if (scopes.length === 0) return [];
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM memory_experiences WHERE scope IN (${placeholders}) ORDER BY updated_at DESC, rowid DESC`)
      .all(...scopes) as ExperienceRow[];
    return rows.map((r) => this.rowToExperience(r));
  }

  getExperienceById(id: string): MemoryExperience | null {
    const row = this.db
      .prepare("SELECT * FROM memory_experiences WHERE id = ? LIMIT 1")
      .get(id) as ExperienceRow | undefined;
    return row ? this.rowToExperience(row) : null;
  }

  saveExperience(scope: string, input: SaveExperienceInput): MemoryExperience {
    const title = input.title.trim().slice(0, 100);
    if (!title) throw new Error("经历名称不能为空");

    const existingFactTexts = input.existingFacts ?? [];
    if (new Set(existingFactTexts).size !== existingFactTexts.length) {
      throw new Error("待归组的事实不可重复");
    }

    const activeFacts = this.listFacts(scope);
    const groupedFacts: MemoryFact[] = [];
    for (const ft of existingFactTexts) {
      const match = activeFacts.find((f) => f.text === ft || f.id === ft);
      if (!match) throw new Error(`未找到待归组的事实: ${ft.slice(0, 50)}`);
      groupedFacts.push(match);
    }

    const existingExperiences = this.listExperiences(scope);
    let target: MemoryExperience | undefined;
    if (input.id) {
      target = existingExperiences.find((e) => e.id === input.id);
      if (!target) throw new Error("经历不存在");
    } else {
      target = existingExperiences.find((e) => e.title === title);
    }

    const titleCollision = existingExperiences.find((e) => e.title === title && e.id !== target?.id);
    if (titleCollision) {
      throw new Error("该标题已属于另一段经历");
    }

    const previousDetails = !target || input.id ? [] : target.details;
    const incomingDetails = (input.details ?? [])
      .map((d) => d.trim().slice(0, 400))
      .filter(Boolean);
    const mergedDetails = Array.from(
      new Set([...previousDetails, ...incomingDetails, ...groupedFacts.map((f) => f.text)])
    );
    if (mergedDetails.length === 0) {
      throw new Error("经历至少需要 1 条细节");
    }
    if (mergedDetails.length > 40) {
      throw new Error("保存后超过 40 条细节；请先查询经历并按 id 提交修订版覆盖旧细节");
    }

    const now = new Date().toISOString();
    let expId = target?.id ?? "";
    const summary = input.summary !== undefined ? input.summary.trim().slice(0, 200) : (target?.summary ?? "");

    if (!target) {
      if (existingExperiences.length >= MAX_EXPERIENCES_PER_SCOPE) {
        throw new Error(`经历数量已达上限 (${MAX_EXPERIENCES_PER_SCOPE})`);
      }
      expId = crypto.randomBytes(16).toString("hex");
      this.db
        .prepare(
          `INSERT INTO memory_experiences (id, scope, title, summary, details_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(expId, scope, title, summary, JSON.stringify(mergedDetails), now, now);
    } else {
      this.db
        .prepare(
          `UPDATE memory_experiences
           SET title = ?, summary = ?, details_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(title, summary, JSON.stringify(mergedDetails), now, expId);
    }

    // Remove grouped facts from memory_facts
    for (const f of groupedFacts) {
      this.recordHistory(scope, "experience_grouped", {
        fact: this.factToSnapshot(f),
        experienceId: expId,
      });
      this.db.prepare("DELETE FROM memory_facts WHERE id = ?").run(f.id);
      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(f.id);
      this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(f.id);
    }

    const fullText = [title, summary, ...mergedDetails].filter(Boolean).join("\n");
    this.upsertFtsRow(expId, "experience", scope, tokenizeForFts(fullText), "");
    if (this.embeddingConfig) {
      void this.tryIndexEmbedding(expId, scope, fullText.slice(0, 2000));
    }

    this.recordHistory(scope, "experience_saved", {
      fact: { text: title },
      experienceId: expId,
    });

    return this.getExperienceById(expId)!;
  }

  deleteExperience(scope: string, experienceId: string): boolean {
    const exp = this.getExperienceById(experienceId);
    if (!exp || exp.scope !== scope) return false;

    this.recordHistory(scope, "experience_deleted", {
      fact: { text: exp.title },
      experienceId,
    });
    this.db.prepare("DELETE FROM memory_experiences WHERE id = ?").run(experienceId);
    this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(experienceId);
    this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(experienceId);
    return true;
  }

  // ── Candidates (Pending Review Queue) ────────────────────────────────────

  listCandidates(scope = USER_MEMORY_SCOPE): MemoryCandidate[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_candidates WHERE scope = ? ORDER BY created_at DESC, rowid DESC")
      .all(scope) as CandidateRow[];
    return rows.map((r) => this.rowToCandidate(r));
  }

  addCandidate(scope: string, input: CreateCandidateInput): MemoryCandidate {
    const text = normalizeTextKey(input.text).slice(0, 500);
    if (!text) throw new Error("候选事实内容不能为空");

    const suggestedPrivate = Boolean(input.suggestedPrivate);
    const targetScope = suggestedPrivate ? USER_MEMORY_SCOPE : scope;
    const existingRows = this.db
      .prepare("SELECT * FROM memory_candidates WHERE scope = ? ORDER BY created_at DESC, rowid DESC")
      .all(targetScope) as CandidateRow[];

    for (const row of existingRows) {
      let existingPlain = row.text;
      if (row.suggested_private) {
        try {
          existingPlain = this.privacyVault.decrypt(row.text);
        } catch {
          existingPlain = "";
        }
      }
      if (existingPlain === text) {
        throw new Error("候选事实已存在");
      }
    }
    if (existingRows.length >= MAX_CANDIDATES_PER_SCOPE) {
      throw new Error("候选箱已满，请先处理现有候选");
    }

    const id = crypto.randomBytes(16).toString("hex");
    const category = normalizeMemoryCategory(input.category);
    const now = new Date().toISOString();
    const privateLabel = suggestedPrivate
      ? (input.privateLabel || "").trim().slice(0, 80) || inferPrivacyLabel(text)
      : "";
    const storedText = suggestedPrivate ? this.privacyVault.encrypt(text) : text;
    const reason = (input.reason || "").trim().slice(0, 300);
    const sourceTurn = (input.sourceTurn || "").trim().slice(0, 500);

    this.db
      .prepare(
        `INSERT INTO memory_candidates
         (id, scope, text, category, reason, source_turn, suggested_private, private_label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        targetScope,
        storedText,
        category,
        reason,
        sourceTurn,
        suggestedPrivate ? 1 : 0,
        privateLabel,
        now
      );

    return {
      id,
      scope: targetScope,
      text: suggestedPrivate ? FULL_MASK_PLACEHOLDER : text,
      category,
      reason,
      sourceTurn,
      suggestedPrivate: suggestedPrivate || undefined,
      privateLabel: privateLabel || undefined,
      masked: suggestedPrivate || undefined,
      createdAt: now,
    };
  }

  async resolveCandidate(
    scope: string,
    candidateId: string,
    options: {
      accept: boolean;
      editedText?: string;
      category?: MemoryCategory;
      asPrivate?: boolean;
      privateLabel?: string;
    }
  ): Promise<{ resolved: boolean; fact?: MemoryFact }> {
    const row = this.db
      .prepare("SELECT * FROM memory_candidates WHERE id = ? AND scope = ? LIMIT 1")
      .get(candidateId, scope) as CandidateRow | undefined;
    if (!row) return { resolved: false };

    const isSuggestedPrivate = Boolean(row.suggested_private);
    const plainText = isSuggestedPrivate ? this.privacyVault.decrypt(row.text) : row.text;
    const candidate = this.rowToCandidate(row);
    let savedFact: MemoryFact | undefined;

    if (options.accept) {
      const text = (options.editedText || plainText).trim();
      const category = options.category ?? candidate.category;
      const saveAsPrivate = options.asPrivate ?? isSuggestedPrivate;
      const targetScope = saveAsPrivate ? USER_MEMORY_SCOPE : scope;
      const privateLabel = saveAsPrivate
        ? (options.privateLabel || row.private_label || "").trim() || inferPrivacyLabel(text)
        : "";
      savedFact = await this.saveFact(targetScope, {
        text,
        category,
        confidence: 1.0,
        source: candidate.sourceTurn || "conversation",
        tags: [],
        proactive: !saveAsPrivate,
        alwaysInject: false,
        isPrivate: saveAsPrivate,
        privateLabel,
      });
    } else {
      this.recordHistory(scope, "candidate_rejected", {
        fact: {
          text: isSuggestedPrivate ? FULL_MASK_PLACEHOLDER : candidate.text,
          category: candidate.category,
          reason: candidate.reason,
          ...(isSuggestedPrivate ? { isPrivate: true, privateLabel: row.private_label || "隐私信息" } : {}),
        },
      });
    }

    this.db.prepare("DELETE FROM memory_candidates WHERE id = ?").run(candidateId);
    return { resolved: true, fact: savedFact };
  }

  // ── History & Undo ───────────────────────────────────────────────────────

  listHistory(scope = USER_MEMORY_SCOPE, limit = 100): MemoryHistoryEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_history WHERE scope = ? ORDER BY rowid DESC LIMIT ?")
      .all(scope, limit) as HistoryRow[];
    return rows.map((r) => this.rowToHistory(r));
  }

  restoreDeleted(scope: string, eventId: string): MemoryFact | null {
    const row = this.db
      .prepare(
        "SELECT * FROM memory_history WHERE id = ? AND scope = ? AND action = 'deleted' AND restored = 0 LIMIT 1"
      )
      .get(eventId, scope) as HistoryRow | undefined;
    if (!row || !row.fact_json) return null;

    let snap: Record<string, unknown>;
    try {
      snap = JSON.parse(row.fact_json) as Record<string, unknown>;
    } catch {
      return null;
    }

    const snapIsPrivate = Boolean(snap.isPrivate);
    if (snapIsPrivate) {
      // Private facts do not store plaintext in history snapshots, so they cannot be restored from history.
      return null;
    }

    const text = String(snap.text ?? "").trim();
    if (!text) return null;

    const dup = this.db
      .prepare("SELECT id FROM memory_facts WHERE scope = ? AND text = ? AND superseded_by IS NULL LIMIT 1")
      .get(scope, text) as { id: string } | undefined;
    if (dup) return null;

    const now = new Date().toISOString();
    const id = `mem_${crypto.randomBytes(6).toString("hex")}`;
    const category = normalizeMemoryCategory(snap.category);
    const importance = Number.isFinite(Number(snap.importance))
      ? Math.max(0, Math.min(1, Number(snap.importance)))
      : 0.5;
    const confidence = Number.isFinite(Number(snap.confidence))
      ? Math.max(0, Math.min(1, Number(snap.confidence)))
      : 1.0;
    const tags = Array.isArray(snap.tags) ? snap.tags.map(String) : [];

    this.insertFactRow({
      id,
      scope,
      category,
      text,
      tags,
      importance,
      confidence,
      source: String(snap.source ?? "restored").slice(0, 300),
      proactive: snap.proactive !== false,
      alwaysInject: Boolean(snap.alwaysInject ?? snap.always_inject),
      recallCount: Math.max(0, Math.floor(Number(snap.recallCount ?? snap.recall_count) || 0)),
      lastConfirmedAt: String(snap.lastConfirmedAt ?? snap.last_confirmed ?? now),
      createdAt: String(snap.createdAt ?? snap.created_at ?? now),
      updatedAt: now,
    });

    this.db.prepare("UPDATE memory_history SET restored = 1 WHERE id = ?").run(eventId);
    const restored = this.getFactById(id)!;
    this.recordHistory(scope, "restored", { fact: this.factToSnapshot(restored) });
    if (this.embeddingConfig) {
      void this.tryIndexEmbedding(id, scope, text);
    }
    return restored;
  }

  clearHistory(scope: string): number {
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_history WHERE scope = ?")
      .get(scope) as { cnt: number };
    this.db.prepare("DELETE FROM memory_history WHERE scope = ?").run(scope);
    return countRow.cnt;
  }

  // ── Batch Delete & Clear Scope ───────────────────────────────────────────

  deleteSelected(input: DeleteSelectedMemoryInput): { deletedFacts: number; deletedExperiences: number } {
    const scope = input.scope || USER_MEMORY_SCOPE;
    const factIds = Array.from(new Set(input.factIds ?? []));
    const experienceIds = Array.from(new Set(input.experienceIds ?? []));

    // Validate all targets before mutating
    const targetFacts: MemoryFact[] = [];
    for (const id of factIds) {
      const f = this.getFactById(id);
      if (!f || f.scope !== scope || f.supersededBy) {
        throw new Error("选中的事实已变更，请刷新后重新选择");
      }
      targetFacts.push(f);
    }

    const targetExperiences: MemoryExperience[] = [];
    for (const id of experienceIds) {
      const e = this.getExperienceById(id);
      if (!e || e.scope !== scope) {
        throw new Error("选中的经历已变更，请刷新后重新选择");
      }
      targetExperiences.push(e);
    }

    for (const f of targetFacts) {
      this.recordHistory(scope, "deleted", { fact: this.factToSnapshot(f) });
      this.db.prepare("DELETE FROM memory_facts WHERE id = ?").run(f.id);
      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(f.id);
      this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(f.id);
      if (f.isPrivate) {
        this.db.prepare("DELETE FROM memory_privacy_grants WHERE fact_id = ?").run(f.id);
      }
    }

    for (const e of targetExperiences) {
      this.recordHistory(scope, "experience_deleted", {
        fact: { text: e.title },
        experienceId: e.id,
      });
      this.db.prepare("DELETE FROM memory_experiences WHERE id = ?").run(e.id);
      this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(e.id);
      this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(e.id);
    }

    return { deletedFacts: targetFacts.length, deletedExperiences: targetExperiences.length };
  }

  clearScope(scope: string): void {
    this.db.prepare("DELETE FROM memory_facts WHERE scope = ?").run(scope);
    this.db.prepare("DELETE FROM memory_experiences WHERE scope = ?").run(scope);
    this.db.prepare("DELETE FROM memory_candidates WHERE scope = ?").run(scope);
    this.db.prepare("DELETE FROM memory_history WHERE scope = ?").run(scope);
    this.db.prepare("DELETE FROM memory_fts_v2 WHERE scope = ?").run(scope);
    this.db.prepare("DELETE FROM memory_embeddings WHERE bot_id = ?").run(scope);
    if (scope === USER_MEMORY_SCOPE) {
      this.db.prepare("DELETE FROM memory_privacy_grants").run();
    }
  }

  // ── Search & Auto-Injection ──────────────────────────────────────────────

  async searchMemories(
    scopes: string[],
    input: Partial<SearchMemoriesInput> & { query: string; updateRecall?: boolean }
  ): Promise<MemorySearchHit[]> {
    const query = (input.query || "").trim();
    if (!query || scopes.length === 0) return [];

    const topK = input.topK ?? 5;
    const category = input.category ?? "all";
    const includeExperiences = input.includeExperiences !== false && category === "all";

    const facts = this.listFactsAcrossScopes(scopes, category);
    const experiences = includeExperiences ? this.listExperiencesAcrossScopes(scopes) : [];
    if (facts.length === 0 && experiences.length === 0) return [];

    const allIds = [...facts.map((f) => f.id), ...experiences.map((e) => e.id)];
    const embMap = this.embeddingConfig ? this.loadEmbeddingsForIds(allIds) : new Map<string, Float32Array>();

    const docs: Array<SearchableMemoryDoc & { fact?: MemoryFact; experience?: MemoryExperience }> = [];
    for (const f of facts) {
      docs.push({
        type: "fact",
        id: f.id,
        scope: f.scope,
        category: f.category,
        text: f.text,
        importance: f.importance,
        updatedAt: f.updatedAt,
        supersededBy: f.supersededBy,
        embedding: embMap.get(f.id) ?? null,
        fact: f,
      });
    }
    for (const e of experiences) {
      const combinedText = [e.title, e.summary, ...e.details].filter(Boolean).join("\n");
      docs.push({
        type: "experience",
        id: e.id,
        scope: e.scope,
        category: "general",
        text: combinedText,
        importance: 0.6,
        updatedAt: e.updatedAt,
        embedding: embMap.get(e.id) ?? null,
        title: e.title,
        summary: e.summary,
        details: e.details,
        experience: e,
      });
    }

    const subQueries = extractLocalQueries(query);
    const queries = subQueries.length > 0 ? subQueries : [query];
    const queryEmbeddings = new Map<string, Float32Array | null>();
    if (this.embeddingConfig && embMap.size > 0) {
      for (const q of queries) {
        const qVec = await fetchEmbedding(q, this.embeddingConfig).catch(() => null);
        queryEmbeddings.set(q, qVec);
      }
    }

    const ranked =
      queries.length > 1
        ? rankMemoryQueries(queries, docs, { topK, queryEmbeddings })
        : rankMemoryCandidates(queries[0], docs, {
            topK,
            queryEmbedding: queryEmbeddings.get(queries[0]) ?? null,
          });

    // Bump recall_count for matched facts on explicit searches
    if (input.updateRecall !== false) {
      for (const hit of ranked) {
        if (hit.doc.type === "fact") {
          this.db
            .prepare("UPDATE memory_facts SET recall_count = recall_count + 1 WHERE id = ?")
            .run(hit.doc.id);
        }
      }
    }

    return ranked.map((r) => ({
      type: r.doc.type,
      id: r.doc.id,
      scope: r.doc.scope,
      category: r.doc.type === "fact" ? r.doc.category : undefined,
      text: r.doc.type === "fact" ? r.doc.text : r.doc.title || r.doc.text,
      title: r.doc.title,
      summary: r.doc.summary,
      details: r.doc.details,
      matchedDetail: r.matchedDetail,
      score: r.score,
      matchedBy: r.matchedBy,
      fact: r.doc.fact,
      experience: r.doc.experience,
    }));
  }

  async searchExperiences(scopes: string[], query: string, topK = 5): Promise<MemorySearchHit[]> {
    const experiences = this.listExperiencesAcrossScopes(scopes);
    if (experiences.length === 0 || !query.trim()) return [];

    const embMap = this.embeddingConfig
      ? this.loadEmbeddingsForIds(experiences.map((e) => e.id))
      : new Map<string, Float32Array>();

    const docs = experiences.map((e) => ({
      type: "experience" as const,
      id: e.id,
      scope: e.scope,
      category: "general" as MemoryCategory,
      text: [e.title, e.summary, ...e.details].filter(Boolean).join("\n"),
      importance: 0.6,
      updatedAt: e.updatedAt,
      embedding: embMap.get(e.id) ?? null,
      title: e.title,
      summary: e.summary,
      details: e.details,
      experience: e,
    }));

    const queryEmbedding =
      this.embeddingConfig && embMap.size > 0
        ? await fetchEmbedding(query, this.embeddingConfig).catch(() => null)
        : null;

    const ranked = rankMemoryCandidates(query, docs, { topK, queryEmbedding });
    return ranked.map((r) => ({
      type: "experience",
      id: r.doc.id,
      scope: r.doc.scope,
      text: r.doc.title || r.doc.text,
      title: r.doc.title,
      summary: r.doc.summary,
      details: r.doc.details,
      matchedDetail: r.matchedDetail,
      score: r.score,
      matchedBy: r.matchedBy,
      experience: r.doc.experience,
    }));
  }

  async buildInjectionContext(params: {
    botId: string;
    query: string;
    locale?: "zh-CN" | "en-US";
    nowMs?: number;
  }): Promise<BuiltMemoryInjection> {
    const nowMs = params.nowMs ?? Date.now();
    const scopes = this.resolveTargetScopes(params.botId, "all");
    const allFacts = this.listFactsAcrossScopes(scopes).filter((f) => isFactInjectable(f, nowMs));
    const allExperiences = this.listExperiencesAcrossScopes(scopes);
    const lockedPrivateLabels = this.listPrivateMeta().map((m) => m.privateLabel);

    if (allFacts.length === 0 && allExperiences.length === 0 && lockedPrivateLabels.length === 0) {
      return { text: "", inventoryMode: false, units: [], chars: 0, estimatedTokens: 0 };
    }

    // Only run relevance search if the query actually has content units
    const subQueries = extractLocalQueries(params.query);
    let searchHits: MemorySearchHit[] = [];
    if (subQueries.length > 0) {
      const embMap = this.embeddingConfig
        ? this.loadEmbeddingsForIds([...allFacts.map((f) => f.id), ...allExperiences.map((e) => e.id)])
        : new Map<string, Float32Array>();

      const docs: Array<SearchableMemoryDoc & { fact?: MemoryFact; experience?: MemoryExperience }> = [
        ...allFacts.map((f) => ({
          type: "fact" as const,
          id: f.id,
          scope: f.scope,
          category: f.category,
          text: f.text,
          importance: f.importance,
          updatedAt: f.updatedAt,
          embedding: embMap.get(f.id) ?? null,
          fact: f,
        })),
        ...allExperiences.map((e) => ({
          type: "experience" as const,
          id: e.id,
          scope: e.scope,
          category: "general" as MemoryCategory,
          text: [e.title, e.summary, ...e.details].filter(Boolean).join("\n"),
          importance: 0.6,
          updatedAt: e.updatedAt,
          embedding: embMap.get(e.id) ?? null,
          title: e.title,
          summary: e.summary,
          details: e.details,
          experience: e,
        })),
      ];

      const queryEmbeddings = new Map<string, Float32Array | null>();
      if (this.embeddingConfig && embMap.size > 0) {
        for (const q of subQueries) {
          const qVec = await fetchEmbedding(q, this.embeddingConfig).catch(() => null);
          queryEmbeddings.set(q, qVec);
        }
      }

      const ranked = rankMemoryQueries(subQueries, docs, {
        topK: 5,
        queryEmbeddings,
        nowMs,
      });

      searchHits = ranked.map((r) => ({
        type: r.doc.type,
        id: r.doc.id,
        scope: r.doc.scope,
        category: r.doc.type === "fact" ? r.doc.category : undefined,
        text: r.doc.type === "fact" ? r.doc.text : r.doc.title || r.doc.text,
        title: r.doc.title,
        summary: r.doc.summary,
        details: r.doc.details,
        matchedDetail: r.matchedDetail,
        score: r.score,
        matchedBy: r.matchedBy,
        fact: r.doc.fact,
        experience: r.doc.experience,
      }));
    }

    return assembleMemoryInjection({
      query: params.query,
      allInjectableFacts: allFacts,
      allExperiences,
      searchHits,
      lockedPrivateLabels,
      locale: params.locale,
      nowMs,
    });
  }

  // ── Export / Import / DSH Migration ──────────────────────────────────────

  exportBackup(
    scope = USER_MEMORY_SCOPE,
    options: { includePrivate?: boolean } = {}
  ): MemoryBackupPayload {
    const facts = this.listFacts(scope, { includeSuperseded: false, includePrivate: false });
    if (options.includePrivate && scope === USER_MEMORY_SCOPE) {
      const privateRows = this.db
        .prepare(
          "SELECT * FROM memory_facts WHERE scope = ? AND is_private = 1 AND superseded_by IS NULL ORDER BY updated_at DESC, rowid DESC"
        )
        .all(USER_MEMORY_SCOPE) as FactRow[];
      for (const r of privateRows) {
        facts.push(this.rowToFact(r, { unmaskPrivate: true }));
      }
    }
    return buildDshBackupPayload({
      facts,
      experiences: this.listExperiences(scope),
      candidates: this.listCandidates(scope).filter((c) => !c.suggestedPrivate),
      history: this.listHistory(scope, MAX_HISTORY_PER_SCOPE).reverse(),
    });
  }

  exportMarkdown(scope = USER_MEMORY_SCOPE, title?: string): string {
    const resolvedTitle =
      title || (scope === USER_MEMORY_SCOPE ? "个人长期记忆" : `${parseBotIdFromScope(scope) || scope} 长期记忆`);
    return renderReadableMarkdownExport({
      title: resolvedTitle,
      facts: this.listFacts(scope),
      experiences: this.listExperiences(scope),
    });
  }

  previewImport(
    rawPayload: unknown,
    options: { scope?: string; mode?: "merge" | "replace"; sourceLabel?: string } = {}
  ): MemoryImportPreview {
    const scope = options.scope || USER_MEMORY_SCOPE;
    const mode = options.mode || "merge";
    const parsed = parseDshBackupPayload(rawPayload);
    const activeFacts = parsed.facts.filter((f) => !f.supersededBy);

    return {
      mode,
      scope,
      factCount: activeFacts.length,
      experienceCount: parsed.experiences.length,
      candidateCount: parsed.candidates.length,
      historyCount: parsed.history.length,
      currentFactCount: this.listFacts(scope).length,
      currentExperienceCount: this.listExperiences(scope).length,
      sample: activeFacts.slice(0, 6).map((f) => f.text),
      sourceLabel: options.sourceLabel,
    };
  }

  importBackup(
    rawPayload: unknown,
    options: { scope?: string; mode?: "merge" | "replace"; sourceLabel?: string } = {}
  ): MemoryImportResult {
    const scope = options.scope || USER_MEMORY_SCOPE;
    const mode = options.mode || "merge";
    const parsed = parseDshBackupPayload(rawPayload);
    const preview = this.previewImport(rawPayload, { scope, mode, sourceLabel: options.sourceLabel });

    if (mode === "replace") {
      this.clearScope(scope);
    }

    const existingFactTexts = new Set(this.listFacts(scope).map((f) => f.text));
    const existingExpTitles = new Set(this.listExperiences(scope).map((e) => e.title));
    const existingCandTexts = new Set(this.listCandidates(scope).map((c) => c.text));
    const existingHistoryIds = new Set(this.listHistory(scope, MAX_HISTORY_PER_SCOPE).map((h) => h.id));

    let importedFacts = 0;
    let skippedFacts = 0;
    for (const f of parsed.facts) {
      if (f.supersededBy) continue;
      if (existingFactTexts.has(f.text)) {
        skippedFacts++;
        continue;
      }
      const idTaken = this.db
        .prepare("SELECT id FROM memory_facts WHERE id = ? LIMIT 1")
        .get(f.id) as { id: string } | undefined;
      const finalId = idTaken ? `mem_${crypto.randomBytes(6).toString("hex")}` : f.id;
      this.insertFactRow({
        id: finalId,
        scope,
        category: f.category,
        text: f.text,
        tags: f.tags,
        importance: f.importance,
        confidence: f.confidence,
        source: f.source,
        proactive: f.proactive,
        alwaysInject: f.alwaysInject,
        recallCount: f.recallCount,
        lastConfirmedAt: f.lastConfirmedAt,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
      });
      existingFactTexts.add(f.text);
      importedFacts++;
    }

    let importedExperiences = 0;
    let skippedExperiences = 0;
    for (const e of parsed.experiences) {
      if (existingExpTitles.has(e.title)) {
        skippedExperiences++;
        continue;
      }
      const idTaken = this.db
        .prepare("SELECT id FROM memory_experiences WHERE id = ? LIMIT 1")
        .get(e.id) as { id: string } | undefined;
      const finalId = idTaken ? crypto.randomBytes(16).toString("hex") : e.id;
      this.db
        .prepare(
          `INSERT INTO memory_experiences (id, scope, title, summary, details_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(finalId, scope, e.title, e.summary, JSON.stringify(e.details), e.createdAt, e.updatedAt);
      const fullText = [e.title, e.summary, ...e.details].filter(Boolean).join("\n");
      this.upsertFtsRow(finalId, "experience", scope, tokenizeForFts(fullText), "");
      existingExpTitles.add(e.title);
      importedExperiences++;
    }

    let importedCandidates = 0;
    for (const c of parsed.candidates) {
      if (existingCandTexts.has(c.text)) continue;
      const idTaken = this.db
        .prepare("SELECT id FROM memory_candidates WHERE id = ? LIMIT 1")
        .get(c.id) as { id: string } | undefined;
      const finalId = idTaken ? crypto.randomBytes(16).toString("hex") : c.id;
      this.db
        .prepare(
          `INSERT INTO memory_candidates (id, scope, text, category, reason, source_turn, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(finalId, scope, c.text, c.category, c.reason, c.sourceTurn, c.createdAt);
      existingCandTexts.add(c.text);
      importedCandidates++;
    }

    let importedHistory = 0;
    for (const h of parsed.history) {
      if (existingHistoryIds.has(h.id)) continue;
      const idTaken = this.db
        .prepare("SELECT id FROM memory_history WHERE id = ? LIMIT 1")
        .get(h.id) as { id: string } | undefined;
      const finalId = idTaken ? crypto.randomBytes(16).toString("hex") : h.id;
      this.db
        .prepare(
          `INSERT INTO memory_history (id, scope, action, at, fact_json, experience_id, new_text, replaced_by, restored, count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          finalId,
          scope,
          h.action,
          h.at,
          h.fact ? JSON.stringify(h.fact) : null,
          h.experienceId ?? null,
          h.newText ?? null,
          h.replacedBy ?? null,
          h.restored ? 1 : 0,
          h.count ?? null
        );
      existingHistoryIds.add(finalId);
      importedHistory++;
    }

    this.recordHistory(scope, "imported", {
      count: importedFacts + importedExperiences,
    });
    this.trimHistory(scope);

    return {
      ...preview,
      importedFacts,
      skippedFacts,
      importedExperiences,
      skippedExperiences,
      importedCandidates,
      importedHistory,
    };
  }

  importFromDshFile(options: {
    filePath?: string;
    scope?: string;
    mode?: "merge" | "replace";
    previewOnly?: boolean;
  } = {}): MemoryImportPreview | MemoryImportResult {
    const info = detectDshMemorySource(options.filePath ?? this.dshMemoryPath);
    if (!info) {
      throw new Error("未检测到可导入的 DSH 记忆文件（memory_custom.json）");
    }
    const raw = JSON.parse(fs.readFileSync(info.path, "utf-8")) as unknown;
    const opts = {
      scope: options.scope || USER_MEMORY_SCOPE,
      mode: options.mode || "merge",
      sourceLabel: path.basename(info.path),
    };
    if (options.previewOnly) {
      return this.previewImport(raw, opts);
    }
    const result = this.importBackup(raw, opts);
    const sig = this.computeFileSignature(info.path);
    if (sig) {
      this.setMeta("dsh_migrated_signature", sig);
    }
    return result;
  }

  private computeFileSignature(filePath: string): string | null {
    try {
      const st = fs.statSync(filePath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  private isDshFileAlreadyMigrated(
    filePath: string,
    existingFacts: MemoryFact[],
    existingExperiences: MemoryExperience[]
  ): boolean {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
      const parsed = parseDshBackupPayload(raw);
      const factSet = new Set(existingFacts.map((f) => f.text));
      const expSet = new Set(existingExperiences.map((e) => e.title));
      const activeFacts = parsed.facts.filter((f) => !f.supersededBy);
      const allFactsPresent = activeFacts.every((f) => factSet.has(f.text));
      const allExpsPresent = parsed.experiences.every((e) => expSet.has(e.title));
      return allFactsPresent && allExpsPresent;
    } catch {
      return false;
    }
  }

  // ── Legacy Compatibility Methods (Preserved for Existing Callers & Tests) ─

  ensureMemoryFile(botId: string, botName?: string): string {
    const filePath = this.resolveMemoryPath?.(botId) ?? "";
    if (!filePath) return "";
    // Do not create new MEMORY.md files as source of truth if not requested by legacy markdown calls;
    // keep directory present for compatibility.
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fs.existsSync(filePath)) {
      const header = `# ${botName || botId} 长期记忆\n\n> 该文件已迁移至 haoAgent SQLite 记忆库，此文件仅作只读导出快照。\n\n`;
      fs.writeFileSync(filePath, header, "utf-8");
    }
    return filePath;
  }

  readRawMarkdown(botId: string): string {
    return this.exportMarkdown(botMemoryScope(botId), `${botId} 长期记忆`);
  }

  writeRawMarkdown(botId: string, markdown: string): { synced: number } {
    const entries = parseMemoryMarkdown(markdown);
    const scope = botMemoryScope(botId);
    const keepTexts = new Set(entries.map((e) => e.content.trim()));
    const existing = this.listFacts(scope);

    for (const f of existing) {
      if (!keepTexts.has(f.text)) {
        this.deleteFact(scope, { id: f.id });
      }
    }

    let synced = 0;
    const currentTexts = new Set(this.listFacts(scope).map((f) => f.text));
    for (const entry of entries) {
      const text = entry.content.trim();
      if (!text || currentTexts.has(text)) continue;
      const id = `mem_${crypto.randomBytes(6).toString("hex")}`;
      this.insertFactRow({
        id,
        scope,
        category: normalizeMemoryCategory(entry.category),
        text,
        tags: entry.tags,
        importance: Number(Math.max(0.1, Math.min(1, entry.importance / 5)).toFixed(4)),
        confidence: 1.0,
        source: "markdown_import",
        proactive: true,
        alwaysInject: false,
        recallCount: 0,
        lastConfirmedAt: entry.createdAt,
        createdAt: entry.createdAt,
        updatedAt: new Date().toISOString(),
      });
      currentTexts.add(text);
      synced++;
    }
    return { synced };
  }

  syncFromMarkdown(botId: string): { synced: number } {
    const filePath = this.resolveMemoryPath?.(botId);
    if (!filePath || !fs.existsSync(filePath)) return { synced: 0 };
    const raw = fs.readFileSync(filePath, "utf-8");
    return this.writeRawMarkdown(botId, raw);
  }

  async saveMemory(botId: string, input: SaveMemoryInput): Promise<MemoryItem> {
    const category = normalizeMemoryCategory(input.category);
    const scope = this.resolveWriteScope(botId, input.scope, category);
    const impRaw = input.importance ?? 3;
    const importance = impRaw > 1 ? Math.min(1, impRaw / 5) : Math.max(0, impRaw);
    const saved = await this.saveFact(scope, {
      text: input.content,
      category,
      importance,
      confidence: 1.0,
      source: "agent",
      tags: input.tags ?? [],
      proactive: true,
      alwaysInject: false,
    });
    return this.factToLegacyItem(saved, botId);
  }

  listMemories(botId: string, limit = 50): MemoryItem[] {
    const facts = this.listFacts(botMemoryScope(botId)).slice(0, limit);
    return facts.map((f) => this.factToLegacyItem(f, botId));
  }

  async searchMemory(botId: string, input: SearchMemoryInput): Promise<MemorySearchResult[]> {
    const scopes = this.resolveTargetScopes(botId, input.scope ?? "bot");
    const hits = await this.searchMemories(scopes, {
      query: input.query,
      topK: input.limit ?? 6,
      category: input.category ?? "all",
      includeExperiences: false,
    });
    return hits
      .filter((h) => h.type === "fact" && h.fact)
      .map((h) => ({
        item: this.factToLegacyItem(h.fact!, botId),
        score: h.score,
        matchedBy: h.matchedBy.map((m) => (m === "lexical" ? "fts" : "vector")),
      }));
  }

  async forgetMemory(botId: string, input: ForgetMemoryInput): Promise<ForgetMemoryResult> {
    const id = input.id?.trim();
    const query = input.query?.trim();
    if (!id && !query) {
      return { removed: false, message: "请提供要遗忘的记忆 id 或检索关键词 query" };
    }

    const scopes = this.resolveTargetScopes(botId, input.scope ?? "bot");

    if (id) {
      const fact = this.getFactById(id);
      if (!fact || !scopes.includes(fact.scope) || fact.supersededBy) {
        return { removed: false, message: `未找到属于当前作用域的记忆条目: ${id}` };
      }
      if (fact.isPrivate) {
        return { removed: false, message: "隐私信息不允许通过工具遗忘，请由用户在记忆面板中手动管理" };
      }
      this.deleteFact(fact.scope, { id: fact.id });
      return {
        removed: true,
        removedItem: this.factToLegacyItem(fact, botId),
        message: `已遗忘记忆 ${fact.id}`,
      };
    }

    if (query) {
      const allFacts = this.listFactsAcrossScopes(scopes);
      const qLower = query.toLowerCase();
      let candidates = allFacts.filter((f) => f.text.toLowerCase().includes(qLower));
      if (candidates.length === 0) {
        const searched = await this.searchMemories(scopes, {
          query,
          topK: 5,
          category: "all",
          includeExperiences: false,
          updateRecall: false,
        });
        candidates = searched.map((s) => s.fact).filter((f): f is MemoryFact => Boolean(f));
      }

      if (candidates.length === 0) {
        return { removed: false, message: `未找到与「${query}」匹配的记忆条目` };
      }

      if (candidates.length > 1) {
        const exactSame = candidates.find((c) => c.text.toLowerCase() === qLower);
        if (!exactSame) {
          return {
            removed: false,
            candidates: candidates.slice(0, 5).map((f) => this.factToLegacyItem(f, botId)),
            message: `找到 ${candidates.length} 条相关记忆，请指定具体 id 进行精确遗忘`,
          };
        }
        this.deleteFact(exactSame.scope, { id: exactSame.id });
        return {
          removed: true,
          removedItem: this.factToLegacyItem(exactSame, botId),
          message: `已遗忘记忆 ${exactSame.id}`,
        };
      }

      const only = candidates[0];
      this.deleteFact(only.scope, { id: only.id });
      return {
        removed: true,
        removedItem: this.factToLegacyItem(only, botId),
        message: `已遗忘记忆 ${only.id}`,
      };
    }

    return { removed: false, message: "未找到可删除的目标记忆" };
  }

  // ── Internal Governance & SQLite Helpers ─────────────────────────────────

  private runAutoGovernance(scope: string): void {
    // 1. Purge superseded facts once >= 20 accumulate
    const supCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM memory_facts WHERE scope = ? AND superseded_by IS NOT NULL")
      .get(scope) as { cnt: number };
    if (supCount.cnt >= 20) {
      this.db
        .prepare("DELETE FROM memory_facts WHERE scope = ? AND superseded_by IS NOT NULL")
        .run(scope);
    }

    // 2. Evict lowest-value facts if over cap (identity exempted via +1.0 bonus)
    const active = this.listFacts(scope);
    if (active.length > this.maxFactsPerScope) {
      const ranked = [...active].sort((a, b) => {
        const scoreA = a.importance + (a.category === "identity" ? 1.0 : 0);
        const scoreB = b.importance + (b.category === "identity" ? 1.0 : 0);
        if (scoreA !== scoreB) return scoreA - scoreB;
        return a.updatedAt.localeCompare(b.updatedAt);
      });
      const overflow = ranked.slice(0, active.length - this.maxFactsPerScope);
      for (const f of overflow) {
        this.db.prepare("DELETE FROM memory_facts WHERE id = ?").run(f.id);
        this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(f.id);
        this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ?").run(f.id);
      }
    }
  }

  private insertFactRow(params: {
    id: string;
    scope: string;
    category: MemoryCategory;
    text: string;
    plainContentHash?: string;
    tags: string[];
    importance: number;
    confidence: number;
    source: string;
    proactive: boolean;
    alwaysInject: boolean;
    isPrivate?: boolean;
    privateLabel?: string;
    recallCount: number;
    lastConfirmedAt: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    const isPrivate = Boolean(params.isPrivate);
    const tokenized = isPrivate ? "" : tokenizeForFts(`${params.text} ${params.tags.join(" ")}`);
    const contentHash = params.plainContentHash ?? hashScopedText(params.text);
    this.db
      .prepare(
        `INSERT INTO memory_facts
         (id, scope, category, text, tokenized_content, tags_json, importance, confidence, source,
          proactive, always_inject, is_private, private_label, recall_count, last_confirmed_at, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.id,
        params.scope,
        params.category,
        params.text,
        tokenized,
        JSON.stringify(params.tags),
        params.importance,
        params.confidence,
        params.source,
        isPrivate ? 0 : params.proactive ? 1 : 0,
        isPrivate ? 0 : params.alwaysInject ? 1 : 0,
        isPrivate ? 1 : 0,
        isPrivate ? params.privateLabel || "隐私信息" : "",
        params.recallCount,
        params.lastConfirmedAt,
        contentHash,
        params.createdAt,
        params.updatedAt
      );
    if (!isPrivate) {
      this.upsertFtsRow(params.id, "fact", params.scope, tokenized, params.tags.join(" "));
    }
  }

  private upsertFtsRow(
    entityId: string,
    entityType: "fact" | "experience",
    scope: string,
    tokenized: string,
    tags: string
  ): void {
    this.db.prepare("DELETE FROM memory_fts_v2 WHERE entity_id = ?").run(entityId);
    this.db
      .prepare(
        "INSERT INTO memory_fts_v2 (entity_id, entity_type, scope, tokenized_content, tags) VALUES (?, ?, ?, ?, ?)"
      )
      .run(entityId, entityType, scope, tokenized, tags);
  }

  private loadEmbeddingsForIds(ids: string[]): Map<string, Float32Array> {
    const result = new Map<string, Float32Array>();
    if (ids.length === 0) return result;
    const placeholders = ids.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT memory_id, vector_blob FROM memory_embeddings WHERE memory_id IN (${placeholders})`)
      .all(...ids) as Array<{ memory_id: string; vector_blob: Uint8Array }>;
    for (const row of rows) {
      result.set(row.memory_id, bufferToFloat32(row.vector_blob));
    }
    return result;
  }

  private saveEmbedding(id: string, scope: string, model: string, vec: Float32Array): void {
    this.db
      .prepare(
        `INSERT INTO memory_embeddings (memory_id, bot_id, model, dims, vector_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           model = excluded.model,
           dims = excluded.dims,
           vector_blob = excluded.vector_blob,
           updated_at = excluded.updated_at`
      )
      .run(id, scope, model, vec.length, float32ToBuffer(vec), new Date().toISOString());
  }

  private async tryIndexEmbedding(id: string, scope: string, text: string): Promise<void> {
    if (!this.embeddingConfig) return;
    try {
      const vec = await fetchEmbedding(text, this.embeddingConfig);
      if (!vec) return;
      this.saveEmbedding(id, scope, this.embeddingConfig.model, vec);
    } catch {
      // Optional semantic enhancement; never block core writes.
    }
  }

  private recordHistory(
    scope: string,
    action: string,
    details: {
      fact?: Record<string, unknown>;
      experienceId?: string;
      newText?: string;
      replacedBy?: string;
      count?: number;
    } = {}
  ): string {
    const id = crypto.randomBytes(16).toString("hex");
    const at = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_history (id, scope, action, at, fact_json, experience_id, new_text, replaced_by, restored, count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        id,
        scope,
        action,
        at,
        details.fact ? JSON.stringify(details.fact) : null,
        details.experienceId ?? null,
        details.newText ?? null,
        details.replacedBy ?? null,
        details.count ?? null
      );
    this.trimHistory(scope);
    return id;
  }

  private trimHistory(scope: string): void {
    this.db
      .prepare(
        `DELETE FROM memory_history
         WHERE scope = ? AND rowid NOT IN (
           SELECT rowid FROM memory_history WHERE scope = ? ORDER BY rowid DESC LIMIT ?
         )`
      )
      .run(scope, scope, MAX_HISTORY_PER_SCOPE);
  }

  private getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM memory_meta WHERE key = ? LIMIT 1")
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, value, new Date().toISOString());
  }

  private factToSnapshot(fact: MemoryFact): Record<string, unknown> {
    return {
      id: fact.id,
      text: fact.isPrivate ? FULL_MASK_PLACEHOLDER : fact.text,
      category: fact.category,
      importance: fact.importance,
      confidence: fact.confidence,
      source: fact.source,
      tags: fact.tags,
      proactive: fact.proactive,
      alwaysInject: fact.alwaysInject,
      ...(fact.isPrivate ? { isPrivate: true, privateLabel: fact.privateLabel || "隐私信息" } : {}),
      recallCount: fact.recallCount,
      lastConfirmedAt: fact.lastConfirmedAt,
      createdAt: fact.createdAt,
      updatedAt: fact.updatedAt,
    };
  }

  private rowToFact(row: FactRow, options: { unmaskPrivate?: boolean } = {}): MemoryFact {
    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tags_json || "[]") as string[];
    } catch {
      tags = [];
    }
    const isPrivate = Boolean(row.is_private);
    let text = row.text;
    let masked = false;
    if (isPrivate) {
      if (options.unmaskPrivate) {
        text = this.privacyVault.decrypt(row.text);
      } else {
        text = FULL_MASK_PLACEHOLDER;
        masked = true;
      }
    }
    return {
      id: row.id,
      scope: row.scope,
      botId: parseBotIdFromScope(row.scope) ?? "",
      category: normalizeMemoryCategory(row.category),
      text,
      importance: Number(row.importance),
      confidence: Number(row.confidence),
      source: row.source,
      tags,
      proactive: isPrivate ? false : Boolean(row.proactive),
      alwaysInject: isPrivate ? false : Boolean(row.always_inject),
      ...(isPrivate
        ? {
            isPrivate: true,
            privateLabel: row.private_label || "隐私信息",
            masked,
          }
        : {}),
      recallCount: Number(row.recall_count || 0),
      lastConfirmedAt: row.last_confirmed_at,
      supersededBy: row.superseded_by ?? undefined,
      supersededAt: row.superseded_at ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToExperience(row: ExperienceRow): MemoryExperience {
    let details: string[] = [];
    try {
      details = JSON.parse(row.details_json || "[]") as string[];
    } catch {
      details = [];
    }
    return {
      id: row.id,
      scope: row.scope,
      title: row.title,
      summary: row.summary,
      details,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToCandidate(row: CandidateRow): MemoryCandidate {
    const suggestedPrivate = Boolean(row.suggested_private);
    return {
      id: row.id,
      scope: row.scope,
      text: suggestedPrivate ? FULL_MASK_PLACEHOLDER : row.text,
      category: normalizeMemoryCategory(row.category),
      reason: row.reason,
      sourceTurn: row.source_turn,
      ...(suggestedPrivate
        ? {
            suggestedPrivate: true,
            privateLabel: row.private_label || "隐私信息",
            masked: true,
          }
        : {}),
      createdAt: row.created_at,
    };
  }

  private rowToHistory(row: HistoryRow): MemoryHistoryEvent {
    let fact: Record<string, unknown> | undefined;
    if (row.fact_json) {
      try {
        fact = JSON.parse(row.fact_json) as Record<string, unknown>;
      } catch {
        fact = undefined;
      }
    }
    return {
      id: row.id,
      scope: row.scope,
      action: row.action,
      at: row.at,
      fact,
      experienceId: row.experience_id ?? undefined,
      newText: row.new_text ?? undefined,
      replacedBy: row.replaced_by ?? undefined,
      restored: Boolean(row.restored),
      count: row.count ?? undefined,
    };
  }

  private factToLegacyItem(fact: MemoryFact, fallbackBotId: string): MemoryItem {
    return {
      id: fact.id,
      botId: fact.botId || fallbackBotId,
      scope: fact.scope,
      category: fact.category,
      content: fact.text,
      tags: fact.tags,
      importance: Math.max(1, Math.min(5, Math.round(fact.importance * 5))),
      createdAt: fact.createdAt,
      updatedAt: fact.updatedAt,
    };
  }
}

export { hashMemoryContent };
