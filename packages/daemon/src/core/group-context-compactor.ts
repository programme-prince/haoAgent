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
const DEFAULT_TAIL_MESSAGES = 6;
const MAX_DIGEST_MARKDOWN_CHARS = 2500;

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

function safeParsePayload(raw: string): DigestPayload {
  try {
    const parsed = JSON.parse(raw) as Partial<DigestPayload>;
    return {
      currentGoal: typeof parsed.currentGoal === "string" ? parsed.currentGoal : "",
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
      milestones: Array.isArray(parsed.milestones) ? parsed.milestones : [],
      openQuestions: Array.isArray(parsed.openQuestions) ? parsed.openQuestions : [],
    };
  } catch {
    return { currentGoal: "", decisions: [], milestones: [], openQuestions: [] };
  }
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
  constructor(
    private readonly db: DatabaseSync,
    private readonly botRegistry: BotRegistry,
    private readonly eventBus: DaemonEventBus,
    private summarizer?: GroupDigestSummarizer
  ) {}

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

  async compactGroupChannel(
    channelId: string,
    options?: { keepTail?: number; force?: boolean }
  ): Promise<GroupContextDigest | null> {
    const keepTail = Math.max(0, options?.keepTail ?? DEFAULT_TAIL_MESSAGES);
    const existingRow = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    const existingPayload = existingRow
      ? safeParsePayload(existingRow.digest_json)
      : { currentGoal: "", decisions: [], milestones: [], openQuestions: [] };

    const pendingRows = this.listDoneMessagesAfter(channelId, existingRow?.covered_until_message_id ?? null);
    const archivable = pendingRows.length > keepTail ? pendingRows.slice(0, pendingRows.length - keepTail) : [];
    if (archivable.length === 0 && !options?.force) {
      return existingRow ? this.rowToDigest(existingRow) : null;
    }

    const userLocked = existingRow?.updated_by === "user" && !options?.force;
    let nextPayload: DigestPayload = existingPayload;
    if (archivable.length > 0) {
      if (this.summarizer) {
        try {
          const summarized = await this.summarizer({ existing: existingPayload, messages: archivable });
          if (summarized) {
            nextPayload = {
              currentGoal: userLocked
                ? existingPayload.currentGoal
                : typeof summarized.currentGoal === "string"
                  ? summarized.currentGoal
                  : existingPayload.currentGoal,
              decisions: userLocked
                ? existingPayload.decisions
                : Array.isArray(summarized.decisions)
                  ? summarized.decisions
                  : existingPayload.decisions,
              milestones: Array.isArray(summarized.milestones)
                ? summarized.milestones
                : existingPayload.milestones,
              openQuestions: userLocked
                ? existingPayload.openQuestions
                : Array.isArray(summarized.openQuestions)
                  ? summarized.openQuestions
                  : existingPayload.openQuestions,
            };
          } else {
            const fallback = buildDeterministicFallbackDigest(existingPayload, archivable);
            nextPayload = userLocked
              ? { ...existingPayload, milestones: fallback.milestones }
              : fallback;
          }
        } catch {
          const fallback = buildDeterministicFallbackDigest(existingPayload, archivable);
          nextPayload = userLocked
            ? { ...existingPayload, milestones: fallback.milestones }
            : fallback;
        }
      } else {
        const fallback = buildDeterministicFallbackDigest(existingPayload, archivable);
        nextPayload = userLocked
          ? { ...existingPayload, milestones: fallback.milestones }
          : fallback;
      }
    }

    const markdown =
      userLocked && existingRow?.digest_markdown
        ? existingRow.digest_markdown
        : formatDigestMarkdown(nextPayload);
    const coveredUntil =
      archivable.length > 0
        ? archivable[archivable.length - 1].id
        : existingRow?.covered_until_message_id ?? null;
    const coveredCount = (existingRow?.covered_message_count ?? 0) + archivable.length;
    const epoch = existingRow?.epoch ?? 1;
    const updatedBy: "system" | "user" = userLocked ? "user" : "system";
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
        JSON.stringify(nextPayload),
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

  updateDigestByUser(
    channelId: string,
    patch: Partial<{
      currentGoal: string;
      decisions: GroupDigestDecision[];
      milestones: GroupDigestMilestone[];
      openQuestions: string[];
      digestMarkdown: string;
    }>
  ): GroupContextDigest {
    const existingRow = this.db
      .prepare("SELECT * FROM group_context_digests WHERE channel_id = ?")
      .get(channelId) as DigestRow | undefined;
    const basePayload = existingRow
      ? safeParsePayload(existingRow.digest_json)
      : { currentGoal: "", decisions: [], milestones: [], openQuestions: [] };

    const nextPayload: DigestPayload = {
      currentGoal: typeof patch.currentGoal === "string" ? patch.currentGoal : basePayload.currentGoal,
      decisions: Array.isArray(patch.decisions) ? patch.decisions : basePayload.decisions,
      milestones: Array.isArray(patch.milestones) ? patch.milestones : basePayload.milestones,
      openQuestions: Array.isArray(patch.openQuestions) ? patch.openQuestions : basePayload.openQuestions,
    };
    const markdown =
      typeof patch.digestMarkdown === "string"
        ? patch.digestMarkdown.trim().slice(0, MAX_DIGEST_MARKDOWN_CHARS)
        : formatDigestMarkdown(nextPayload);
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
    const digestAfterCompact =
      (await this.compactGroupChannel(channelId, { keepTail: options.keepTail ?? DEFAULT_TAIL_MESSAGES, force: true })) ??
      this.updateDigestByUser(channelId, {});
    const archivedMessageCount = Math.max(
      0,
      digestAfterCompact.coveredMessageCount - (before?.coveredMessageCount ?? 0)
    );
    const currentEpoch = digestAfterCompact.epoch;
    const archiveId = `ep_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const title = options.title?.trim() || `第 ${currentEpoch} 阶段归档`;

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
        digestAfterCompact.digestMarkdown || "（本阶段暂无摘要内容）",
        before?.coveredUntilMessageId ?? null,
        digestAfterCompact.coveredUntilMessageId ?? null,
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
      summaryMarkdown: digestAfterCompact.digestMarkdown || "（本阶段暂无摘要内容）",
      fromMessageId: before?.coveredUntilMessageId ?? null,
      toMessageId: digestAfterCompact.coveredUntilMessageId ?? null,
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
    return {
      channelId: row.channel_id,
      epoch: row.epoch,
      currentGoal: payload.currentGoal,
      decisions: payload.decisions,
      milestones: payload.milestones,
      openQuestions: payload.openQuestions,
      digestMarkdown: row.digest_markdown,
      coveredUntilMessageId: row.covered_until_message_id,
      coveredMessageCount: row.covered_message_count,
      tokenEstimate: row.token_estimate,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at,
    };
  }
}
