import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ForgetMemoryInput,
  ForgetMemoryResult,
  MemoryItem,
  MemorySearchResult,
  SaveMemoryInput,
  SearchMemoryInput,
} from "@haoagent/shared";
import {
  bufferToFloat32,
  cosineSimilarity,
  fetchEmbedding,
  float32ToBuffer,
  type EmbeddingConfig,
} from "./embeddings.js";
import {
  formatMemoryEntry,
  hashMemoryContent,
  parseMemoryMarkdown,
  removeMemoryEntryFromMarkdown,
} from "./markdown.js";
import {
  buildFtsMatchQuery,
  tokenizeForFts,
  type SqliteDatabaseLike,
} from "./tokenizer.js";

export const MEMORY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memory_items (
    id                  TEXT PRIMARY KEY,
    bot_id              TEXT NOT NULL,
    category            TEXT NOT NULL,
    content             TEXT NOT NULL,
    tokenized_content   TEXT NOT NULL,
    tags_json           TEXT NOT NULL DEFAULT '[]',
    importance          INTEGER NOT NULL DEFAULT 3,
    content_hash        TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_bot_cat ON memory_items(bot_id, category);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    memory_id UNINDEXED,
    bot_id UNINDEXED,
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
`;

export interface MemoryStoreOptions {
  db: SqliteDatabaseLike;
  resolveMemoryPath: (botId: string) => string;
  embeddingConfig?: EmbeddingConfig;
}

interface MemoryRow {
  id: string;
  bot_id: string;
  category: MemoryItem["category"];
  content: string;
  tags_json: string;
  importance: number;
  created_at: string;
  updated_at: string;
}

export class BotMemoryStore {
  private readonly db: SqliteDatabaseLike;
  private readonly resolveMemoryPath: (botId: string) => string;
  private embeddingConfig?: EmbeddingConfig;

  constructor(options: MemoryStoreOptions) {
    this.db = options.db;
    this.resolveMemoryPath = options.resolveMemoryPath;
    this.embeddingConfig = options.embeddingConfig;
    this.db.exec(MEMORY_SCHEMA_SQL);
  }

  setEmbeddingConfig(config?: EmbeddingConfig): void {
    this.embeddingConfig = config;
  }

  ensureMemoryFile(botId: string, botName?: string): string {
    const filePath = this.resolveMemoryPath(botId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fs.existsSync(filePath)) {
      const header = `# ${botName || botId} 长期记忆\n\n> 该文件由 haoAgent 自动维护，你也可以随时手动编辑，保存后会自动同步检索索引。\n\n`;
      fs.writeFileSync(filePath, header, "utf-8");
    }
    return filePath;
  }

  readRawMarkdown(botId: string): string {
    const filePath = this.ensureMemoryFile(botId);
    return fs.readFileSync(filePath, "utf-8");
  }

  writeRawMarkdown(botId: string, markdown: string): { synced: number } {
    const filePath = this.ensureMemoryFile(botId);
    fs.writeFileSync(filePath, markdown, "utf-8");
    return this.syncFromMarkdown(botId);
  }

  /**
   * 写入单条 Bot 专属记忆：原子追加 MEMORY.md + 同步写入 SQLite & FTS5
   */
  async saveMemory(botId: string, input: SaveMemoryInput): Promise<MemoryItem> {
    const now = new Date().toISOString();
    const category = input.category ?? "fact";
    const importance = input.importance ?? 3;
    const tags = input.tags ?? [];
    const content = input.content.trim();
    const contentHash = hashMemoryContent(category, content);

    // 去重检查：同一 bot 同内容直接返回已有记录
    const existing = this.db
      .prepare("SELECT * FROM memory_items WHERE bot_id = ? AND content_hash = ? LIMIT 1")
      .get(botId, contentHash) as MemoryRow | undefined;
    if (existing) {
      return this.rowToItem(existing);
    }

    const id = `mem_${crypto.randomBytes(6).toString("hex")}`;
    const filePath = this.ensureMemoryFile(botId);
    const block = formatMemoryEntry({
      id,
      category,
      importance,
      tags,
      content,
      createdAt: now,
    });
    fs.appendFileSync(filePath, `\n${block}`, "utf-8");

    this.upsertIndexRow({
      id,
      botId,
      category,
      content,
      tags,
      importance,
      contentHash,
      createdAt: now,
      updatedAt: now,
    });

    if (this.embeddingConfig) {
      void this.tryIndexEmbedding(id, botId, content);
    }

    return {
      id,
      botId,
      category,
      content,
      tags,
      importance,
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * 从 MEMORY.md 全量差量同步到 SQLite（支持用户手工编辑后实时生效）
   */
  syncFromMarkdown(botId: string): { synced: number } {
    const filePath = this.resolveMemoryPath(botId);
    if (!fs.existsSync(filePath)) return { synced: 0 };

    const raw = fs.readFileSync(filePath, "utf-8");
    const entries = parseMemoryMarkdown(raw);
    const keepIds = new Set(entries.map((e) => e.id));

    const existingRows = this.db
      .prepare("SELECT id, content_hash FROM memory_items WHERE bot_id = ?")
      .all(botId) as Array<{ id: string; content_hash: string }>;

    const existingMap = new Map(existingRows.map((r) => [r.id, r.content_hash]));

    // 删除文件中已被人工移除的记忆
    for (const row of existingRows) {
      if (!keepIds.has(row.id)) {
        this.db.prepare("DELETE FROM memory_items WHERE id = ? AND bot_id = ?").run(row.id, botId);
        this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ? AND bot_id = ?").run(row.id, botId);
        this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ? AND bot_id = ?").run(row.id, botId);
      }
    }

    const now = new Date().toISOString();
    let synced = 0;
    for (const entry of entries) {
      if (existingMap.get(entry.id) === entry.contentHash) continue;
      this.upsertIndexRow({
        id: entry.id,
        botId,
        category: entry.category,
        content: entry.content,
        tags: entry.tags,
        importance: entry.importance,
        contentHash: entry.contentHash,
        createdAt: entry.createdAt,
        updatedAt: now,
      });
      synced++;
      if (this.embeddingConfig) {
        void this.tryIndexEmbedding(entry.id, botId, entry.content);
      }
    }

    return { synced };
  }

  listMemories(botId: string, limit = 50): MemoryItem[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_items WHERE bot_id = ? ORDER BY importance DESC, updated_at DESC LIMIT ?")
      .all(botId, limit) as MemoryRow[];
    return rows.map((r) => this.rowToItem(r));
  }

  /**
   * 遗忘/删除当前 Bot 的指定记忆：同步更新 MEMORY.md 与 SQLite/FTS5/向量索引
   */
  async forgetMemory(botId: string, input: ForgetMemoryInput): Promise<ForgetMemoryResult> {
    const id = input.id?.trim();
    const query = input.query?.trim();
    if (!id && !query) {
      return { removed: false, message: "请提供要遗忘的记忆 id 或检索关键词 query" };
    }

    let targetRow: MemoryRow | undefined;
    if (id) {
      targetRow = this.db
        .prepare("SELECT * FROM memory_items WHERE id = ? AND bot_id = ? LIMIT 1")
        .get(id, botId) as MemoryRow | undefined;
      if (!targetRow) {
        return { removed: false, message: `未找到属于当前 Bot 的记忆条目: ${id}` };
      }
    } else if (query) {
      // 先尝试精确包含匹配，再走 FTS 检索
      const allRows = this.db
        .prepare("SELECT * FROM memory_items WHERE bot_id = ? ORDER BY updated_at DESC")
        .all(botId) as MemoryRow[];
      const qLower = query.toLowerCase();
      const exactMatches = allRows.filter((r) => r.content.toLowerCase().includes(qLower));
      let candidates: MemoryItem[] = exactMatches.map((r) => this.rowToItem(r));

      if (candidates.length === 0) {
        const searched = await this.searchMemory(botId, { query, limit: 5, category: "all" });
        candidates = searched.map((s) => s.item);
      }

      if (candidates.length === 0) {
        return { removed: false, message: `未找到与「${query}」匹配的记忆条目` };
      }

      if (candidates.length > 1) {
        const exactSame = candidates.find((c) => c.content.trim().toLowerCase() === qLower);
        if (!exactSame) {
          return {
            removed: false,
            candidates: candidates.slice(0, 5),
            message: `找到 ${candidates.length} 条相关记忆，请指定具体 id 进行精确遗忘`,
          };
        }
        targetRow = allRows.find((r) => r.id === exactSame.id);
      } else {
        targetRow = allRows.find((r) => r.id === candidates[0].id);
      }
    }

    if (!targetRow) {
      return { removed: false, message: "未找到可删除的目标记忆" };
    }

    const removedItem = this.rowToItem(targetRow);
    const filePath = this.resolveMemoryPath(botId);
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf-8");
      const { markdown, removed } = removeMemoryEntryFromMarkdown(raw, removedItem.id, removedItem.content);
      if (removed) {
        fs.writeFileSync(filePath, markdown, "utf-8");
      }
    }

    this.db.prepare("DELETE FROM memory_items WHERE id = ? AND bot_id = ?").run(removedItem.id, botId);
    this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ? AND bot_id = ?").run(removedItem.id, botId);
    this.db.prepare("DELETE FROM memory_embeddings WHERE memory_id = ? AND bot_id = ?").run(removedItem.id, botId);

    return {
      removed: true,
      removedItem,
      message: `已遗忘记忆 ${removedItem.id}`,
    };
  }

  /**
   * 混合检索当前 Bot 的专属记忆：FTS5 BM25 + 可选语义向量 + 重要度加权
   */
  async searchMemory(botId: string, input: SearchMemoryInput): Promise<MemorySearchResult[]> {
    const limit = input.limit ?? 6;
    const category = input.category ?? "all";
    const ftsQuery = buildFtsMatchQuery(input.query);

    const scoreMap = new Map<
      string,
      { item: MemoryItem; ftsScore: number; vecScore: number; matchedBy: Set<"fts" | "vector"> }
    >();

    // 1. SQLite FTS5 BM25 检索（严格按 bot_id 隔离）
    if (ftsQuery) {
      const sql =
        category === "all"
          ? `SELECT m.*, bm25(memory_fts) AS rank
             FROM memory_fts f
             JOIN memory_items m ON m.id = f.memory_id
             WHERE f.bot_id = ? AND memory_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?`
          : `SELECT m.*, bm25(memory_fts) AS rank
             FROM memory_fts f
             JOIN memory_items m ON m.id = f.memory_id
             WHERE f.bot_id = ? AND m.category = ? AND memory_fts MATCH ?
             ORDER BY rank ASC
             LIMIT ?`;

      const params =
        category === "all"
          ? [botId, ftsQuery, limit * 3]
          : [botId, category, ftsQuery, limit * 3];

      const rows = this.db.prepare(sql).all(...params) as Array<MemoryRow & { rank: number }>;
      for (const row of rows) {
        // SQLite bm25() 越小越相关（通常为负值），归一化到 (0, 1]
        const rawRank = typeof row.rank === "number" ? Math.abs(row.rank) : 0;
        const norm = 1 / (1 + rawRank);
        scoreMap.set(row.id, {
          item: this.rowToItem(row),
          ftsScore: norm,
          vecScore: 0,
          matchedBy: new Set(["fts"]),
        });
      }
    }

    // 2. 可选语义向量检索
    let hasVector = false;
    if (this.embeddingConfig) {
      const qVec = await fetchEmbedding(input.query, this.embeddingConfig).catch(() => null);
      if (qVec) {
        hasVector = true;
        const embRows = this.db
          .prepare(
            category === "all"
              ? `SELECT e.memory_id, e.vector_blob, m.*
                 FROM memory_embeddings e
                 JOIN memory_items m ON m.id = e.memory_id
                 WHERE e.bot_id = ?`
              : `SELECT e.memory_id, e.vector_blob, m.*
                 FROM memory_embeddings e
                 JOIN memory_items m ON m.id = e.memory_id
                 WHERE e.bot_id = ? AND m.category = ?`
          )
          .all(...(category === "all" ? [botId] : [botId, category])) as Array<
          MemoryRow & { vector_blob: Uint8Array }
        >;

        for (const row of embRows) {
          const sim = cosineSimilarity(qVec, bufferToFloat32(row.vector_blob));
          if (sim <= 0.15) continue;
          const prev = scoreMap.get(row.id);
          if (prev) {
            prev.vecScore = sim;
            prev.matchedBy.add("vector");
          } else {
            scoreMap.set(row.id, {
              item: this.rowToItem(row),
              ftsScore: 0,
              vecScore: sim,
              matchedBy: new Set(["vector"]),
            });
          }
        }
      }
    }

    // 3. 融合打分
    const results: MemorySearchResult[] = [];
    for (const entry of scoreMap.values()) {
      const impNorm = entry.item.importance / 5;
      const finalScore = hasVector
        ? 0.55 * entry.ftsScore + 0.35 * entry.vecScore + 0.1 * impNorm
        : 0.85 * entry.ftsScore + 0.15 * impNorm;
      results.push({
        item: entry.item,
        score: Number(finalScore.toFixed(4)),
        matchedBy: Array.from(entry.matchedBy),
      });
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit);
  }

  private upsertIndexRow(params: {
    id: string;
    botId: string;
    category: string;
    content: string;
    tags: string[];
    importance: number;
    contentHash: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    const tokenized = tokenizeForFts(`${params.content} ${params.tags.join(" ")}`);
    const tagsStr = params.tags.join(" ");

    this.db
      .prepare(
        `INSERT INTO memory_items
         (id, bot_id, category, content, tokenized_content, tags_json, importance, content_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           content = excluded.content,
           tokenized_content = excluded.tokenized_content,
           tags_json = excluded.tags_json,
           importance = excluded.importance,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`
      )
      .run(
        params.id,
        params.botId,
        params.category,
        params.content,
        tokenized,
        JSON.stringify(params.tags),
        params.importance,
        params.contentHash,
        params.createdAt,
        params.updatedAt
      );

    this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ? AND bot_id = ?").run(params.id, params.botId);
    this.db
      .prepare("INSERT INTO memory_fts (memory_id, bot_id, tokenized_content, tags) VALUES (?, ?, ?, ?)")
      .run(params.id, params.botId, tokenized, tagsStr);
  }

  private async tryIndexEmbedding(memoryId: string, botId: string, content: string): Promise<void> {
    if (!this.embeddingConfig) return;
    try {
      const vec = await fetchEmbedding(content, this.embeddingConfig);
      if (!vec) return;
      this.db
        .prepare(
          `INSERT INTO memory_embeddings (memory_id, bot_id, model, dims, vector_blob, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(memory_id) DO UPDATE SET
             model = excluded.model,
             dims = excluded.dims,
             vector_blob = excluded.vector_blob,
             updated_at = excluded.updated_at`
        )
        .run(
          memoryId,
          botId,
          this.embeddingConfig.model,
          vec.length,
          float32ToBuffer(vec),
          new Date().toISOString()
        );
    } catch {
      // Embedding 为可选增强，失败不阻塞核心记忆写入
    }
  }

  private rowToItem(row: MemoryRow): MemoryItem {
    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tags_json) as string[];
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      botId: row.bot_id,
      category: row.category,
      content: row.content,
      tags,
      importance: row.importance,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
