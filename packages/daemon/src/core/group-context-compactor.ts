import { CodedError } from "@haoagent/shared";
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  GroupContextDigest,
  GroupDigestDecision,
  GroupDigestMilestone,
  GroupEpochArchive,
} from "@haoagent/shared";
import type { BotRegistry } from "./bot-registry.js";
import type { DaemonEventBus } from "./event-bus.js";

const AUTO_COMPACT_MESSAGE_THRESHOLD = 20;
const AUTO_COMPACT_CHAR_THRESHOLD = 18_000;
const AUTO_EPOCH_ARCHIVE_MESSAGE_THRESHOLD = 60;
const DEFAULT_TAIL_MESSAGES = 6;
const MAX_DIGEST_MARKDOWN_CHARS = 2500;

export class EpochEmptyError extends Error {
  readonly statusCode = 409;
  readonly code = "EPOCH_EMPTY";
  constructor(message = "本阶段没有新消息，无需再次归档") {
    super(message);
    this.name = "EpochEmptyError";
  }
}

interface DigestRow {
  channel_id: string;
  epoch: number;
  digest_json: string;
  digest_markdown: string;
  covered_until_message_id: string | null;
  covered_message_count: number;
  token_estimate: number;
  updated_by: "system" | "user";
  updated_at: string;
}

interface EpochArchiveRow {
  id: string;
  channel_id: string;
  epoch: number;
  title: string;
  summary_markdown: string;
  from_message_id: string | null;
  to_message_id: string | null;
  divider_message_id: string | null;
  trigger_reason: GroupEpochArchive["triggerReason"];
  created_at: string;
}

interface DigestPayload {
  currentGoal: string;
  decisions: GroupDigestDecision[];
  milestones: GroupDigestMilestone[];
  openQuestions: string[];
}

export interface GroupMessageSample {
  id: string;
  senderType: string;
  senderBotId: string | null;
  senderLabel: string;
  content: string;
  createdAt: string;
}

export type GroupDigestSummarizer = (input: {
  existing: DigestPayload;
  messages: GroupMessageSample[];
}) => Promise<Partial<DigestPayload> | null>;

export function estimateDigestTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 1.45 + other * 0.28);
}

export function formatDigestMarkdown(payload: DigestPayload): string {
  const sections: string[] = [];
  if (payload.currentGoal.trim()) {
    sections.push(`### 当前目标\n${payload.currentGoal.trim()}`);
  }
  if (payload.decisions.length > 0) {
    const lines = payload.decisions.slice(-12).map((d) => `- ${d.summary}${d.messageId ? ` (\`${d.messageId}\`)` : ""}`);
    sections.push(`### 已敲定决策\n${lines.join("\n")}`);
  }
  if (payload.milestones.length > 0) {
    const lines = payload.milestones
      .slice(-10)
      .map((m) => `- **${m.title}**${m.branch ? ` (${m.branch})` : ""}：${m.outcome}`);
    sections.push(`### 已完成里程碑\n${lines.join("\n")}`);
  }
  if (payload.openQuestions.length > 0) {
    const lines = payload.openQuestions.slice(-10).map((q) => `- ${q}`);
    sections.push(`### 未决项 / 阻塞\n${lines.join("\n")}`);
  }
  const combined = sections.join("\n\n").trim();
  return combined.length > MAX_DIGEST_MARKDOWN_CHARS
    ? `${combined.slice(0, MAX_DIGEST_MARKDOWN_CHARS).trim()}…`
    : combined;
}

function normalizeDecision(raw: unknown): GroupDigestDecision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
  if (!summary) return null;
  return {
    summary,
    ...(typeof rec.messageId === "string" && rec.messageId.trim() ? { messageId: rec.messageId.trim() } : {}),
    ...(typeof rec.decidedAt === "string" && rec.decidedAt.trim() ? { decidedAt: rec.decidedAt.trim() } : {}),
  };
}

function normalizeMilestone(raw: unknown): GroupDigestMilestone | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim() : "";
  if (!title) return null;
  return {
    title,
    outcome: typeof rec.outcome === "string" ? rec.outcome.trim() : "",
    ...(typeof rec.botId === "string" && rec.botId.trim() ? { botId: rec.botId.trim() } : {}),
    ...(typeof rec.sessionId === "string" && rec.sessionId.trim() ? { sessionId: rec.sessionId.trim() } : {}),
    ...(typeof rec.branch === "string" && rec.branch.trim() ? { branch: rec.branch.trim() } : {}),
  };
}

function normalizeOpenQuestion(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function emptyDigestPayload(): DigestPayload {
  return { currentGoal: "", decisions: [], milestones: [], openQuestions: [] };
}

function safeParsePayload(raw: string): DigestPayload {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyDigestPayload();
    const rec = parsed as Record<string, unknown>;
    return {
      currentGoal: typeof rec.currentGoal === "string" ? rec.currentGoal : "",
      decisions: Array.isArray(rec.decisions)
        ? rec.decisions.map(normalizeDecision).filter((item): item is GroupDigestDecision => item !== null)
        : [],
      milestones: Array.isArray(rec.milestones)
        ? rec.milestones.map(normalizeMilestone).filter((item): item is GroupDigestMilestone => item !== null)
        : [],
      openQuestions: Array.isArray(rec.openQuestions)
        ? rec.openQuestions.map(normalizeOpenQuestion).filter((item): item is string => item !== null)
        : [],
    };
  } catch {
    return emptyDigestPayload();
  }
}

type DigestPatchInput = Partial<{
  currentGoal: string;
  decisions: GroupDigestDecision[];
  milestones: GroupDigestMilestone[];
  openQuestions: string[];
  digestMarkdown: string;
}>;

/**
 * Validate a user digest PATCH before it can touch storage. Empty bodies, wrong field
 * types and malformed list items are rejected so an invalid PATCH never locks or wipes
 * a good status card.
 */
export function validateDigestPatch(rawPatch: unknown): DigestPatchInput {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    throw new CodedError("core.statusCardObjectRequired", undefined, 400);
  }
  const rec = rawPatch as Record<string, unknown>;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(rec, key);
  const patch: DigestPatchInput = {};
  let fields = 0;

  if (has("currentGoal")) {
    if (typeof rec.currentGoal !== "string") throw new CodedError("core.statusCardGoalString", undefined, 400);
    patch.currentGoal = rec.currentGoal;
    fields++;
  }
  if (has("digestMarkdown")) {
    if (typeof rec.digestMarkdown !== "string" || !rec.digestMarkdown.trim()) {
      throw new CodedError("core.statusCardMarkdownEmpty", undefined, 400);
    }
    patch.digestMarkdown = rec.digestMarkdown;
    fields++;
  }
  if (has("decisions")) {
    if (!Array.isArray(rec.decisions)) throw new CodedError("core.statusCardDecisionsArray", undefined, 400);
    const normalized: GroupDigestDecision[] = [];
    for (const item of rec.decisions) {
      const value = normalizeDecision(item);
      if (!value) throw new CodedError("core.statusCardDecisionsInvalid", undefined, 400);
      normalized.push(value);
    }
    patch.decisions = normalized;
    fields++;
  }
  if (has("milestones")) {
    if (!Array.isArray(rec.milestones)) throw new CodedError("core.statusCardMilestonesArray", undefined, 400);
    const normalized: GroupDigestMilestone[] = [];
    for (const item of rec.milestones) {
      const value = normalizeMilestone(item);
      if (!value) throw new CodedError("core.statusCardMilestonesInvalid", undefined, 400);
      normalized.push(value);
    }
    patch.milestones = normalized;
    fields++;
  }
  if (has("openQuestions")) {
    if (!Array.isArray(rec.openQuestions)) throw new CodedError("core.statusCardQuestionsArray", undefined, 400);
    const normalized: string[] = [];
    for (const item of rec.openQuestions) {
      const value = normalizeOpenQuestion(item);
      if (!value) throw new CodedError("core.statusCardQuestionsInvalid", undefined, 400);
      normalized.push(value);
    }
    patch.openQuestions = normalized;
    fields++;
  }
  if (fields === 0) throw new CodedError("core.statusCardEmpty", undefined, 400);
  return patch;
}

export function buildDeterministicFallbackDigest(
  existing: DigestPayload,
  messages: GroupMessageSample[]
): DigestPayload {
  const next: DigestPayload = {
    currentGoal: existing.currentGoal,
    decisions: [...existing.decisions],
    milestones: [...existing.milestones],
    openQuestions: [...existing.openQuestions],
  };

  for (const msg of messages) {
    const compact = msg.content.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    const snippet = compact.length > 140 ? `${compact.slice(0, 140).trim()}…` : compact;
    if (msg.senderType === "user" && !next.currentGoal) {
      next.currentGoal = snippet;
    }
    if (/(?:决定|敲定|确认|采用|方案为|统一使用|就按)/.test(compact)) {
      if (!next.decisions.some((d) => d.messageId === msg.id)) {
        next.decisions.push({ summary: `[${msg.senderLabel}] ${snippet}`, messageId: msg.id, decidedAt: msg.createdAt });
      }
    }
    if (/(?:已完成|已实现|已修复|验证通过|测试通过|status.*completed)/i.test(compact)) {
      next.milestones.push({
        title: `${msg.senderLabel} 阶段进展`,
        botId: msg.senderBotId ?? undefined,
        outcome: snippet,
      });
    }
    if (/(?:待确认|未决|阻塞|blocker|需要你确认|请问)/i.test(compact)) {
      if (!next.openQuestions.includes(snippet)) {
        next.openQuestions.push(snippet);
      }
    }
  }

  // Fallback goal if still empty
  if (!next.currentGoal) {
    const lastUser = [...messages].reverse().find((m) => m.senderType === "user");
    if (lastUser) {
      const s = lastUser.content.replace(/\s+/g, " ").trim();
      next.currentGoal = s.length > 140 ? `${s.slice(0, 140).trim()}…` : s;
    }
  }

  next.decisions = next.decisions.slice(-15);
  next.milestones = next.milestones.slice(-12);
  next.openQuestions = next.openQuestions.slice(-10);
  return next;
}

export class GroupContextCompactor {
  private readonly compactionChains = new Map<string, Promise<GroupContextDigest | null>>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly botRegistry: BotRegistry,
    private readonly eventBus: DaemonEventBus,
    private summarizer?: GroupDigestSummarizer
  ) {}

  hasPendingCompaction(channelId: string): boolean {
    return this.compactionChains.has(channelId);
  }

  setSummarizer(fn: GroupDigestSummarizer | undefined): void {
    this.summarizer = fn;
  }

  getDigest(channelId: string): GroupContextDigest | null {
    const row = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    return row ? this.rowToDigest(row) : null;
  }

  listArchives(channelId: string, limit = 20): GroupEpochArchive[] {
    const rows = this.db
      .prepare("SELECT * FROM group_epoch_archives WHERE channel_id = ? ORDER BY epoch DESC LIMIT ?")
      .all(channelId, Math.max(1, Math.min(100, limit))) as unknown as EpochArchiveRow[];
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      epoch: r.epoch,
      title: r.title,
      summaryMarkdown: r.summary_markdown,
      fromMessageId: r.from_message_id,
      toMessageId: r.to_message_id,
      dividerMessageId: r.divider_message_id,
      triggerReason: r.trigger_reason,
      createdAt: r.created_at,
    }));
  }

  shouldAutoCompact(channelId: string, keepTail = DEFAULT_TAIL_MESSAGES): boolean {
    const existing = this.getDigest(channelId);
    const rows = this.listDoneMessagesAfter(channelId, existing?.coveredUntilMessageId ?? null);
    if (rows.length <= keepTail) return false;
    const archivable = rows.slice(0, rows.length - keepTail);
    const totalChars = archivable.reduce((sum, r) => sum + r.content.length, 0);
    return archivable.length >= AUTO_COMPACT_MESSAGE_THRESHOLD || totalChars >= AUTO_COMPACT_CHAR_THRESHOLD;
  }

  shouldAutoArchiveEpoch(channelId: string): boolean {
    const digest = this.getDigest(channelId);
    if (!digest?.coveredUntilMessageId) return false;
    const lastArchive = this.db
      .prepare("SELECT to_message_id FROM group_epoch_archives WHERE channel_id = ? ORDER BY epoch DESC LIMIT 1")
      .get(channelId) as { to_message_id: string | null } | undefined;
    if (lastArchive?.to_message_id && lastArchive.to_message_id >= digest.coveredUntilMessageId) {
      return false;
    }
    const countRow = lastArchive?.to_message_id
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM messages
             WHERE channel_id = ? AND id > ? AND id <= ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')`
          )
          .get(channelId, lastArchive.to_message_id, digest.coveredUntilMessageId) as { n?: number } | undefined)
      : (this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM messages
             WHERE channel_id = ? AND id <= ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')`
          )
          .get(channelId, digest.coveredUntilMessageId) as { n?: number } | undefined);
    return Number(countRow?.n ?? 0) >= AUTO_EPOCH_ARCHIVE_MESSAGE_THRESHOLD;
  }

  async compactGroupChannel(
    channelId: string,
    options?: { keepTail?: number; force?: boolean }
  ): Promise<GroupContextDigest | null> {
    // Serialize compactions per channel so an auto-compaction cannot clobber a manual
    // PATCH (or another compaction) that ran while its summarizer was awaiting.
    const previous = this.compactionChains.get(channelId) ?? Promise.resolve(null);
    const next = previous
      .catch(() => null)
      .then(() => this.compactGroupChannelOnce(channelId, options));
    let tracked: Promise<GroupContextDigest | null>;
    const cleanup = () => {
      if (this.compactionChains.get(channelId) === tracked) {
        this.compactionChains.delete(channelId);
      }
    };
    tracked = next.then(
      (result) => {
        cleanup();
        return result;
      },
      (error) => {
        cleanup();
        throw error;
      }
    );
    this.compactionChains.set(channelId, tracked);
    return tracked;
  }

  private async compactGroupChannelOnce(
    channelId: string,
    options?: { keepTail?: number; force?: boolean }
  ): Promise<GroupContextDigest | null> {
    const keepTail = Math.max(0, options?.keepTail ?? DEFAULT_TAIL_MESSAGES);
    const existingRow = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    const existingPayload = existingRow
      ? safeParsePayload(existingRow.digest_json)
      : emptyDigestPayload();

    const pendingRows = this.listDoneMessagesAfter(channelId, existingRow?.covered_until_message_id ?? null);
    const archivable = pendingRows.length > keepTail ? pendingRows.slice(0, pendingRows.length - keepTail) : [];
    if (archivable.length === 0 && !options?.force) {
      return existingRow ? this.rowToDigest(existingRow) : null;
    }

    // A manual edit locks the card: neither auto-compaction nor a forced milestone
    // rollover may overwrite the user's Markdown/payload.
    const userLocked = existingRow?.updated_by === "user";
    let nextPayload: DigestPayload = existingPayload;
    if (archivable.length > 0 && !userLocked) {
      if (this.summarizer) {
        try {
          const summarized = await this.summarizer({ existing: existingPayload, messages: archivable });
          if (summarized) {
            nextPayload = {
              currentGoal:
                typeof summarized.currentGoal === "string"
                  ? summarized.currentGoal
                  : existingPayload.currentGoal,
              decisions: Array.isArray(summarized.decisions)
                ? summarized.decisions.map(normalizeDecision).filter((d): d is GroupDigestDecision => d !== null)
                : existingPayload.decisions,
              milestones: Array.isArray(summarized.milestones)
                ? summarized.milestones.map(normalizeMilestone).filter((m): m is GroupDigestMilestone => m !== null)
                : existingPayload.milestones,
              openQuestions: Array.isArray(summarized.openQuestions)
                ? summarized.openQuestions.map(normalizeOpenQuestion).filter((q): q is string => q !== null)
                : existingPayload.openQuestions,
            };
          } else {
            nextPayload = buildDeterministicFallbackDigest(existingPayload, archivable);
          }
        } catch {
          nextPayload = buildDeterministicFallbackDigest(existingPayload, archivable);
        }
      } else {
        nextPayload = buildDeterministicFallbackDigest(existingPayload, archivable);
      }
    }

    // Re-read after the async summarizer: a user PATCH may have landed while awaiting.
    const latestRow = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    const latestLocked = latestRow?.updated_by === "user" || userLocked;
    const lockedRow = latestRow?.updated_by === "user" ? latestRow : existingRow?.updated_by === "user" ? existingRow : undefined;
    let finalPayload: DigestPayload;
    let markdown: string;
    let updatedBy: "system" | "user";
    if (latestLocked && lockedRow) {
      finalPayload = safeParsePayload(lockedRow.digest_json);
      markdown = typeof lockedRow.digest_markdown === "string" ? lockedRow.digest_markdown : "";
      updatedBy = "user";
    } else {
      finalPayload = nextPayload;
      markdown = formatDigestMarkdown(nextPayload);
      updatedBy = "system";
    }

    const baseRow = latestRow ?? existingRow;
    let coveredUntil = baseRow?.covered_until_message_id ?? null;
    let newlyCovered = archivable.length;
    if (coveredUntil && archivable.length > 0 && coveredUntil >= archivable[archivable.length - 1].id) {
      // The base row already advanced past this batch (e.g. an overlapping run); keep its watermark.
      newlyCovered = 0;
    }
    if (newlyCovered > 0) coveredUntil = archivable[archivable.length - 1].id;
    const coveredCount = (baseRow?.covered_message_count ?? 0) + newlyCovered;
    const epoch = baseRow?.epoch ?? 1;
    const now = new Date().toISOString();
    const tokenEstimate = estimateDigestTokens(markdown);

    this.db
      .prepare(
        `INSERT INTO group_context_digests
           (channel_id, epoch, digest_json, digest_markdown, covered_until_message_id, covered_message_count, token_estimate, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET
           epoch = excluded.epoch,
           digest_json = excluded.digest_json,
           digest_markdown = excluded.digest_markdown,
           covered_until_message_id = excluded.covered_until_message_id,
           covered_message_count = excluded.covered_message_count,
           token_estimate = excluded.token_estimate,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .run(
        channelId,
        epoch,
        JSON.stringify(finalPayload),
        markdown,
        coveredUntil,
        coveredCount,
        tokenEstimate,
        updatedBy,
        now
      );

    const saved = this.getDigest(channelId)!;
    this.eventBus.emit(channelId, "group-digest", {
      type: "group.digest.updated",
      channelId,
      digest: saved,
    });
    return saved;
  }

  updateDigestByUser(channelId: string, patch: DigestPatchInput): GroupContextDigest {
    const validated = validateDigestPatch(patch);
    const existingRow = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    const basePayload = existingRow
      ? safeParsePayload(existingRow.digest_json)
      : emptyDigestPayload();

    const nextPayload: DigestPayload = {
      currentGoal: validated.currentGoal !== undefined ? validated.currentGoal : basePayload.currentGoal,
      decisions: validated.decisions !== undefined ? validated.decisions : basePayload.decisions,
      milestones: validated.milestones !== undefined ? validated.milestones : basePayload.milestones,
      openQuestions: validated.openQuestions !== undefined ? validated.openQuestions : basePayload.openQuestions,
    };
    const markdown =
      validated.digestMarkdown !== undefined
        ? validated.digestMarkdown.trim().slice(0, MAX_DIGEST_MARKDOWN_CHARS)
        : formatDigestMarkdown(nextPayload);
    if (!markdown.trim()) throw new CodedError("core.statusCardContentEmpty", undefined, 400);
    const now = new Date().toISOString();
    const epoch = existingRow?.epoch ?? 1;
    const coveredUntil = existingRow?.covered_until_message_id ?? null;
    const coveredCount = existingRow?.covered_message_count ?? 0;
    const tokenEstimate = estimateDigestTokens(markdown);

    this.db
      .prepare(
        `INSERT INTO group_context_digests
           (channel_id, epoch, digest_json, digest_markdown, covered_until_message_id, covered_message_count, token_estimate, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'user', ?)
         ON CONFLICT(channel_id) DO UPDATE SET
           digest_json = excluded.digest_json,
           digest_markdown = excluded.digest_markdown,
           token_estimate = excluded.token_estimate,
           updated_by = 'user',
           updated_at = excluded.updated_at`
      )
      .run(channelId, epoch, JSON.stringify(nextPayload), markdown, coveredUntil, coveredCount, tokenEstimate, now);

    const saved = this.getDigest(channelId)!;
    this.eventBus.emit(channelId, "group-digest", {
      type: "group.digest.updated",
      channelId,
      digest: saved,
    });
    return saved;
  }

  async performEpochRollover(
    channelId: string,
    options: {
      reason: GroupEpochArchive["triggerReason"];
      title?: string;
      masterBotId: string | null;
      dividerMessageId?: string | null;
      keepTail?: number;
    }
  ): Promise<{ archive: GroupEpochArchive; digest: GroupContextDigest; archivedSessions: number; archivedMessageCount: number }> {
    const before = this.getDigest(channelId);
    const lastArchive = this.db
      .prepare(
        "SELECT id, to_message_id, created_at FROM group_epoch_archives WHERE channel_id = ? ORDER BY epoch DESC LIMIT 1"
      )
      .get(channelId) as { id: string; to_message_id: string | null; created_at: string } | undefined;
    const hasNewDoneSinceArchive = (() => {
      if (lastArchive) {
        const sinceRow = lastArchive.to_message_id
          ? this.db
              .prepare(
                `SELECT 1 FROM messages
                 WHERE channel_id = ? AND id > ? AND created_at > ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')
                 LIMIT 1`
              )
              .get(channelId, lastArchive.to_message_id, lastArchive.created_at)
          : this.db
              .prepare(
                `SELECT 1 FROM messages
                 WHERE channel_id = ? AND created_at > ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')
                 LIMIT 1`
              )
              .get(channelId, lastArchive.created_at);
        return Boolean(sinceRow);
      }
      const anyRow = this.db
        .prepare(
          `SELECT 1 FROM messages
           WHERE channel_id = ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')
           LIMIT 1`
        )
        .get(channelId);
      return Boolean(anyRow);
    })();
    if (!hasNewDoneSinceArchive) {
      throw new EpochEmptyError();
    }
    const digestAfterCompact = await this.compactGroupChannel(channelId, {
      keepTail: options.keepTail ?? DEFAULT_TAIL_MESSAGES,
      force: true,
    });
    const effectiveDigest = digestAfterCompact ?? before;
    const archivedMessageCount = Math.max(
      0,
      (effectiveDigest?.coveredMessageCount ?? 0) - (before?.coveredMessageCount ?? 0)
    );
    const now = new Date().toISOString();
    const currentEpoch = effectiveDigest?.epoch ?? 1;
    const summaryMarkdown = effectiveDigest?.digestMarkdown || "（本阶段暂无摘要内容）";
    const toMessageId = effectiveDigest?.coveredUntilMessageId ?? null;
    if (!effectiveDigest) {
      this.db
        .prepare(
          `INSERT INTO group_context_digests
             (channel_id, epoch, digest_json, digest_markdown, covered_until_message_id, covered_message_count, token_estimate, updated_by, updated_at)
           VALUES (?, ?, ?, '', NULL, 0, 0, 'system', ?)
           ON CONFLICT(channel_id) DO NOTHING`
        )
        .run(channelId, currentEpoch, JSON.stringify(emptyDigestPayload()), now);
    }
    const archiveId = `ep_${crypto.randomBytes(6).toString("hex")}`;
    const title =
      options.title?.trim() ||
      (options.reason === "auto_watermark" ? `第 ${currentEpoch} 阶段自动归档` : `第 ${currentEpoch} 阶段归档`);

    this.db
      .prepare(
        `INSERT INTO group_epoch_archives
           (id, channel_id, epoch, title, summary_markdown, from_message_id, to_message_id, divider_message_id, trigger_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        archiveId,
        channelId,
        currentEpoch,
        title,
        summaryMarkdown,
        before?.coveredUntilMessageId ?? null,
        toMessageId,
        options.dividerMessageId ?? null,
        options.reason,
        now
      );

    // Advance epoch
    this.db
      .prepare("UPDATE group_context_digests SET epoch = ?, updated_at = ? WHERE channel_id = ?")
      .run(currentEpoch + 1, now, channelId);

    // Archive only the master bot's underlying runtime session (keep UI timeline intact)
    let archivedSessions = 0;
    if (options.masterBotId) {
      const res = this.db
        .prepare(
          "UPDATE runtime_sessions SET status = 'archived' WHERE channel_id = ? AND bot_id = ? AND status = 'active'"
        )
        .run(channelId, options.masterBotId) as { changes?: number };
      archivedSessions = Number(res.changes ?? 0);
    }

    const updatedDigest = this.getDigest(channelId)!;
    const archive: GroupEpochArchive = {
      id: archiveId,
      channelId,
      epoch: currentEpoch,
      title,
      summaryMarkdown,
      fromMessageId: before?.coveredUntilMessageId ?? null,
      toMessageId,
      dividerMessageId: options.dividerMessageId ?? null,
      triggerReason: options.reason,
      createdAt: now,
    };
    this.eventBus.emit(channelId, "group-digest", {
      type: "group.digest.updated",
      channelId,
      digest: updatedDigest,
    });
    return { archive, digest: updatedDigest, archivedSessions, archivedMessageCount };
  }

  private listDoneMessagesAfter(channelId: string, afterMessageId: string | null): GroupMessageSample[] {
    const rows = afterMessageId
      ? (this.db
          .prepare(
            `SELECT id, sender_type, sender_bot_id, content, created_at
             FROM messages
             WHERE channel_id = ? AND id > ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')
             ORDER BY id ASC`
          )
          .all(channelId, afterMessageId) as Array<{
          id: string;
          sender_type: string;
          sender_bot_id: string | null;
          content: string;
          created_at: string;
        }>)
      : (this.db
          .prepare(
            `SELECT id, sender_type, sender_bot_id, content, created_at
             FROM messages
             WHERE channel_id = ? AND status = 'done' AND content != '' AND sender_type IN ('user', 'bot')
             ORDER BY id ASC`
          )
          .all(channelId) as Array<{
          id: string;
          sender_type: string;
          sender_bot_id: string | null;
          content: string;
          created_at: string;
        }>);

    return rows.map((r) => ({
      id: r.id,
      senderType: r.sender_type,
      senderBotId: r.sender_bot_id,
      senderLabel:
        r.sender_type === "user"
          ? "用户"
          : this.botRegistry.getBot(r.sender_bot_id || "")?.name || r.sender_bot_id || "Bot",
      content: r.content,
      createdAt: r.created_at,
    }));
  }

  private rowToDigest(row: DigestRow): GroupContextDigest {
    const payload = safeParsePayload(row.digest_json);
    const markdown = typeof row.digest_markdown === "string" ? row.digest_markdown : "";
    const epoch = Number.isFinite(Number(row.epoch)) && Number(row.epoch) > 0 ? Number(row.epoch) : 1;
    const coveredMessageCount = Number.isFinite(Number(row.covered_message_count))
      ? Math.max(0, Number(row.covered_message_count))
      : 0;
    const tokenEstimate = Number.isFinite(Number(row.token_estimate))
      ? Math.max(0, Number(row.token_estimate))
      : estimateDigestTokens(markdown);
    return {
      channelId: row.channel_id,
      epoch,
      currentGoal: payload.currentGoal,
      decisions: payload.decisions,
      milestones: payload.milestones,
      openQuestions: payload.openQuestions,
      digestMarkdown: markdown,
      coveredUntilMessageId: typeof row.covered_until_message_id === "string" ? row.covered_until_message_id : null,
      coveredMessageCount,
      tokenEstimate,
      updatedBy: row.updated_by === "user" ? "user" : "system",
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
    };
  }
}
