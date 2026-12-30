import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export interface SkillCandidateDraft {
  id: string;
  channelId: string;
  botId?: string;
  name: string;
  description: string;
  markdown: string;
  toolCallCount: number;
  createdAt: string;
  status: "pending" | "accepted" | "dismissed";
  resolvedAt?: string;
  skillPath?: string;
}

export interface ThreadBrief {
  channelId: string;
  summary: string;
  updatedAt: string;
}

export interface AfterTurnPipelineDeps {
  db?: DatabaseSync;
  toolCallThreshold?: number;
  isEnabled?: () => boolean;
  getThreshold?: () => number;
  summarize?: (input: { channelId: string; userPrompt: string; reply: string }) => Promise<string | null>;
  extractSkill?: (input: {
    channelId: string;
    botId?: string;
    userPrompt: string;
    reply: string;
    toolCallCount: number;
  }) => Promise<{ name: string; description: string; markdown: string } | null>;
  onCandidateUpdated?: (candidate: SkillCandidateDraft) => void;
}

/**
 * Non-blocking after-turn self-evolution pipeline:
 * - maintains compact incremental thread briefs for list previews & context recall
 * - proposes `SkillCandidate` drafts once a thread crosses the tool-call threshold
 *   (never silently writes or overwrites user skills on disk)
 * - persists briefs, counters, and candidates to SQLite when `db` is supplied
 */
export class AfterTurnPipeline {
  private readonly toolCallCounts = new Map<string, number>();
  private readonly lastExtractedAtCount = new Map<string, number>();
  private readonly briefs = new Map<string, ThreadBrief>();
  private readonly candidates = new Map<string, SkillCandidateDraft>();
  private readonly defaultThreshold: number;
  private readonly db?: DatabaseSync;

  constructor(private readonly deps: AfterTurnPipelineDeps = {}) {
    this.db = deps.db;
    this.defaultThreshold = Math.max(1, deps.toolCallThreshold ?? 8);
    this.loadFromDb();
  }

  private loadFromDb(): void {
    if (!this.db) return;
    try {
      const briefRows = this.db
        .prepare("SELECT channel_id, summary, updated_at FROM thread_briefs")
        .all() as Array<{ channel_id: string; summary: string; updated_at: string }>;
      for (const row of briefRows) {
        this.briefs.set(row.channel_id, {
          channelId: row.channel_id,
          summary: row.summary,
          updatedAt: row.updated_at,
        });
      }
      const counterRows = this.db
        .prepare("SELECT channel_id, total_count, last_extracted FROM after_turn_counters")
        .all() as Array<{ channel_id: string; total_count: number; last_extracted: number }>;
      for (const row of counterRows) {
        this.toolCallCounts.set(row.channel_id, row.total_count);
        this.lastExtractedAtCount.set(row.channel_id, row.last_extracted);
      }
      const skcRows = this.db
        .prepare("SELECT * FROM skill_candidates ORDER BY created_at DESC")
        .all() as Array<{
          id: string;
          channel_id: string;
          bot_id: string | null;
          name: string;
          description: string;
          markdown: string;
          tool_call_count: number;
          status: "pending" | "accepted" | "dismissed";
          created_at: string;
          resolved_at: string | null;
          skill_path: string | null;
        }>;
      for (const row of skcRows) {
        this.candidates.set(row.id, {
          id: row.id,
          channelId: row.channel_id,
          ...(row.bot_id ? { botId: row.bot_id } : {}),
          name: row.name,
          description: row.description,
          markdown: row.markdown,
          toolCallCount: row.tool_call_count,
          status: row.status,
          createdAt: row.created_at,
          ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
          ...(row.skill_path ? { skillPath: row.skill_path } : {}),
        });
      }
    } catch {
      // Ignore if tables do not exist in minimal unit-test DBs.
    }
  }

  private persistCounter(channelId: string, totalCount: number, lastExtracted: number): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO after_turn_counters (channel_id, total_count, last_extracted, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET
           total_count = excluded.total_count,
           last_extracted = excluded.last_extracted,
           updated_at = excluded.updated_at`
      )
      .run(channelId, totalCount, lastExtracted, new Date().toISOString());
  }

  private persistBrief(brief: ThreadBrief): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO thread_briefs (channel_id, summary, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT (channel_id) DO UPDATE SET
           summary = excluded.summary,
           updated_at = excluded.updated_at`
      )
      .run(brief.channelId, brief.summary, brief.updatedAt);
  }

  private persistCandidate(c: SkillCandidateDraft): void {
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO skill_candidates
         (id, channel_id, bot_id, name, description, markdown, tool_call_count, status, created_at, resolved_at, skill_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           status = excluded.status,
           resolved_at = excluded.resolved_at,
           skill_path = excluded.skill_path`
      )
      .run(
        c.id,
        c.channelId,
        c.botId ?? null,
        c.name,
        c.description,
        c.markdown,
        c.toolCallCount,
        c.status,
        c.createdAt,
        c.resolvedAt ?? null,
        c.skillPath ?? null
      );
  }

  private getThreshold(): number {
    const raw = this.deps.getThreshold?.() ?? this.defaultThreshold;
    return Number.isFinite(raw) ? Math.max(1, Math.round(raw)) : this.defaultThreshold;
  }

  getBrief(channelId: string): ThreadBrief | null {
    return this.briefs.get(channelId) ?? null;
  }

  getCandidate(id: string): SkillCandidateDraft | null {
    const existing = this.candidates.get(id);
    return existing ? { ...existing } : null;
  }

  listCandidates(status?: SkillCandidateDraft["status"]): SkillCandidateDraft[] {
    const all = [...this.candidates.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return status ? all.filter((c) => c.status === status) : all;
  }

  /**
   * Record a pending skill candidate directly (e.g. from a redacted browser workflow).
   * Deduplicates against existing pending candidates with the same channelId + name.
   */
  recordCandidate(input: {
    channelId: string;
    botId?: string;
    name: string;
    description: string;
    markdown: string;
    toolCallCount: number;
  }): SkillCandidateDraft | null {
    const cleanName = input.name.trim();
    const cleanMarkdown = input.markdown.trim();
    if (!cleanName || !cleanMarkdown) return null;
    for (const existing of this.candidates.values()) {
      if (
        existing.status === "pending" &&
        existing.channelId === input.channelId &&
        existing.name === cleanName
      ) {
        return { ...existing };
      }
    }
    const candidate: SkillCandidateDraft = {
      id: `skc_${crypto.randomBytes(5).toString("hex")}`,
      channelId: input.channelId,
      ...(input.botId ? { botId: input.botId } : {}),
      name: cleanName,
      description: input.description.trim(),
      markdown: input.markdown,
      toolCallCount: Math.max(1, Math.round(input.toolCallCount)),
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    this.candidates.set(candidate.id, candidate);
    this.persistCandidate(candidate);
    const snapshot = { ...candidate };
    try {
      this.deps.onCandidateUpdated?.(snapshot);
    } catch {
      // Non-fatal observer error.
    }
    return snapshot;
  }

  resolveCandidate(
    id: string,
    status: "accepted" | "dismissed",
    extra?: { skillPath?: string }
  ): SkillCandidateDraft | null {
    const existing = this.candidates.get(id);
    if (!existing) return null;
    existing.status = status;
    existing.resolvedAt = new Date().toISOString();
    if (extra?.skillPath) existing.skillPath = extra.skillPath;
    this.persistCandidate(existing);
    const snapshot = { ...existing };
    try {
      this.deps.onCandidateUpdated?.(snapshot);
    } catch {
      // Non-fatal observer error.
    }
    return snapshot;
  }

  async processTurn(input: {
    channelId: string;
    botId?: string;
    userPrompt: string;
    reply: string;
    toolCallsInTurn: number;
  }): Promise<{ brief?: ThreadBrief; candidate?: SkillCandidateDraft }> {
    if (this.deps.isEnabled && !this.deps.isEnabled()) {
      return {};
    }
    const result: { brief?: ThreadBrief; candidate?: SkillCandidateDraft } = {};

    const nextCount = (this.toolCallCounts.get(input.channelId) ?? 0) + Math.max(0, input.toolCallsInTurn);
    this.toolCallCounts.set(input.channelId, nextCount);
    let lastAt = this.lastExtractedAtCount.get(input.channelId) ?? 0;
    this.persistCounter(input.channelId, nextCount, lastAt);

    if (this.deps.summarize) {
      const summary = await this.deps.summarize({
        channelId: input.channelId,
        userPrompt: input.userPrompt,
        reply: input.reply,
      });
      if (summary?.trim()) {
        const brief: ThreadBrief = {
          channelId: input.channelId,
          summary: summary.trim().slice(0, 240),
          updatedAt: new Date().toISOString(),
        };
        this.briefs.set(input.channelId, brief);
        this.persistBrief(brief);
        result.brief = brief;
      }
    }

    const threshold = this.getThreshold();
    const latestLastAt = this.lastExtractedAtCount.get(input.channelId) ?? lastAt;
    if (this.deps.extractSkill && nextCount - latestLastAt >= threshold) {
      lastAt = nextCount;
      this.lastExtractedAtCount.set(input.channelId, lastAt);
      this.persistCounter(input.channelId, nextCount, lastAt);
      const draft = await this.deps.extractSkill({
        channelId: input.channelId,
        botId: input.botId,
        userPrompt: input.userPrompt,
        reply: input.reply,
        toolCallCount: nextCount,
      });
      if (draft?.name?.trim() && draft.markdown?.trim()) {
        const candidate: SkillCandidateDraft = {
          id: `skc_${crypto.randomBytes(5).toString("hex")}`,
          channelId: input.channelId,
          ...(input.botId ? { botId: input.botId } : {}),
          name: draft.name.trim(),
          description: draft.description.trim(),
          markdown: draft.markdown,
          toolCallCount: nextCount,
          createdAt: new Date().toISOString(),
          status: "pending",
        };
        this.candidates.set(candidate.id, candidate);
        this.persistCandidate(candidate);
        result.candidate = candidate;
        try {
          this.deps.onCandidateUpdated?.({ ...candidate });
        } catch {
          // Non-fatal observer error.
        }
      }
    }

    return result;
  }
}
