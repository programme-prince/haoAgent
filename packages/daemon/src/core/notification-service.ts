import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  NotificationKind,
  NotificationPriority,
  NotificationRecord,
  WsServerEnvelope,
} from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";
import type { SettingsStore } from "./settings-store.js";

interface NotificationRow {
  id: string;
  kind: NotificationKind;
  priority: NotificationPriority;
  channel_id: string;
  bot_id: string;
  title: string;
  body: string;
  ref_id: string;
  actionable: number;
  meta_json: string;
  created_at: string;
  read_at: string;
  resolved_at: string;
}

interface TurnBuffer {
  channelId: string;
  botIds: Set<string>;
  anyError: boolean;
  lastPreview: string;
  lastMessageId: string;
  startedAtMs: number;
  finishedAtMs: number;
  busyAgain: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const RETENTION_DAYS = 30;
const MAX_STORED_NOTIFICATIONS = 500;
const TURN_FALLBACK_MS = 2000;
const PREVIEW_MAX_LEN = 140;

function collapsePreview(text: string, maxLen = PREVIEW_MAX_LEN): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function makeNotificationId(): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = crypto.randomBytes(4).toString("hex");
  return `notif_${ts}_${rand}`;
}

export class NotificationService {
  private readonly unsubscribe: () => void;
  private readonly turnBuffers = new Map<string, TurnBuffer>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly bus: DaemonEventBus,
    private readonly settings: SettingsStore
  ) {
    this.cleanupOnStartup();
    this.unsubscribe = this.bus.subscribe((envelope) => {
      try {
        this.handleEnvelope(envelope);
      } catch {
        // Never break event bus delivery if notification handling fails.
      }
    });
  }

  private cleanupOnStartup(): void {
    const now = new Date();
    const nowIso = now.toISOString();
    const cutoffIso = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();

    this.db.prepare("DELETE FROM notifications WHERE created_at < ?").run(cutoffIso);
    this.db
      .prepare(
        `DELETE FROM notifications
         WHERE id NOT IN (
           SELECT id FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?
         )`
      )
      .run(MAX_STORED_NOTIFICATIONS);

    // ApprovalHub expires pending approvals on startup, so resolve dangling approval notifications.
    this.db
      .prepare(
        `UPDATE notifications
         SET actionable = 0,
             resolved_at = ?,
             read_at = CASE WHEN read_at = '' THEN ? ELSE read_at END
         WHERE kind = 'approval_requested' AND resolved_at = ''`
      )
      .run(nowIso, nowIso);
  }

  dispose(): void {
    this.unsubscribe();
    for (const buf of this.turnBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.turnBuffers.clear();
  }

  list(options?: { limit?: number; unreadOnly?: boolean }): {
    notifications: NotificationRecord[];
    unreadCount: number;
  } {
    const rawLimit = options?.limit ?? 100;
    const limit = Math.max(1, Math.min(MAX_STORED_NOTIFICATIONS, Math.floor(rawLimit)));
    const rows = (
      options?.unreadOnly
        ? this.db
            .prepare(
              "SELECT * FROM notifications WHERE read_at = '' ORDER BY created_at DESC, id DESC LIMIT ?"
            )
            .all(limit)
        : this.db
            .prepare("SELECT * FROM notifications ORDER BY created_at DESC, id DESC LIMIT ?")
            .all(limit)
    ) as unknown as NotificationRow[];

    const unreadRow = this.db
      .prepare("SELECT COUNT(*) as cnt FROM notifications WHERE read_at = ''")
      .get() as { cnt: number };

    return {
      notifications: rows.map((row) => this.rowToRecord(row)),
      unreadCount: Number(unreadRow?.cnt ?? 0),
    };
  }

  markRead(id: string): NotificationRecord | null {
    const existing = this.db
      .prepare("SELECT * FROM notifications WHERE id = ?")
      .get(id) as NotificationRow | undefined;
    if (!existing) return null;

    if (!existing.read_at) {
      const now = new Date().toISOString();
      this.db.prepare("UPDATE notifications SET read_at = ? WHERE id = ?").run(now, id);
      const updated = this.db
        .prepare("SELECT * FROM notifications WHERE id = ?")
        .get(id) as unknown as NotificationRow;
      const record = this.rowToRecord(updated);
      this.bus.emit(record.channelId, record.id, {
        type: "notification.updated",
        notification: record,
      });
      return record;
    }

    return this.rowToRecord(existing);
  }

  markAllRead(channelId?: string): number {
    const now = new Date().toISOString();
    const res =
      channelId !== undefined && channelId !== ""
        ? this.db
            .prepare("UPDATE notifications SET read_at = ? WHERE read_at = '' AND channel_id = ?")
            .run(now, channelId)
        : this.db.prepare("UPDATE notifications SET read_at = ? WHERE read_at = ''").run(now);
    const count = Number(res.changes ?? 0);
    this.bus.emit(channelId ?? "", "notif_read_all", {
      type: "notification.read_all",
      ...(channelId !== undefined && channelId !== "" ? { channelId } : {}),
      readAt: now,
    });
    return count;
  }

  clearRead(): number {
    const res = this.db
      .prepare("DELETE FROM notifications WHERE read_at <> '' AND actionable = 0")
      .run();
    const count = Number(res.changes ?? 0);
    this.bus.emit("", "notif_clear", { type: "notification.cleared" });
    return count;
  }

  pullChanged(channelId: string, refId: string, repo: string, number: number): void {
    this.create({
      kind: "github_pull", priority: "normal", channelId, refId, botId: "", actionable: false,
      title: `PR 有新动态 · ${repo}#${number}`,
      body: "检查、审查或活动已更新。打开原会话查看详情。",
      meta: {
        titleCode: "notifications.events.githubPull.title",
        bodyCode: "notifications.events.githubPull.body",
        params: { repo, number },
      },
    });
  }

  private create(input: {
    kind: NotificationKind;
    priority: NotificationPriority;
    channelId: string;
    botId: string;
    title: string;
    body: string;
    refId: string;
    actionable: boolean;
    meta?: Record<string, unknown>;
  }): NotificationRecord | null {
    const prefs = this.settings.getSettings().notifications;
    if (!input.actionable) {
      if (prefs.kinds[input.kind]?.inApp === false) return null;
      if (input.channelId && prefs.mutedChannelIds.includes(input.channelId)) return null;
    }

    const meta = input.meta ?? {};
    const titleCode = typeof meta.titleCode === "string" ? meta.titleCode : undefined;
    const bodyCode = typeof meta.bodyCode === "string" ? meta.bodyCode : undefined;
    const params = meta.params && typeof meta.params === "object" && !Array.isArray(meta.params)
      ? (meta.params as Record<string, string | number>)
      : undefined;

    const record: NotificationRecord = {
      id: makeNotificationId(),
      kind: input.kind,
      priority: input.priority,
      channelId: input.channelId,
      botId: input.botId,
      title: input.title,
      body: input.body,
      ...(titleCode ? { titleCode } : {}),
      ...(bodyCode ? { bodyCode } : {}),
      ...(params ? { params } : {}),
      refId: input.refId,
      actionable: input.actionable,
      meta,
      createdAt: new Date().toISOString(),
      readAt: "",
      resolvedAt: "",
    };

    this.db
      .prepare(
        `INSERT INTO notifications
         (id, kind, priority, channel_id, bot_id, title, body, ref_id, actionable, meta_json, created_at, read_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '')`
      )
      .run(
        record.id,
        record.kind,
        record.priority,
        record.channelId,
        record.botId,
        record.title,
        record.body,
        record.refId,
        record.actionable ? 1 : 0,
        JSON.stringify(record.meta),
        record.createdAt
      );

    this.bus.emit(record.channelId, record.id, {
      type: "notification.created",
      notification: record,
    });
    return record;
  }

  private resolveByRef(kind: NotificationKind, refId: string): void {
    const rows = this.db
      .prepare("SELECT * FROM notifications WHERE kind = ? AND ref_id = ? AND resolved_at = ''")
      .all(kind, refId) as unknown as NotificationRow[];
    if (rows.length === 0) return;

    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE notifications
       SET actionable = 0,
           resolved_at = ?,
           read_at = CASE WHEN read_at = '' THEN ? ELSE read_at END
       WHERE id = ?`
    );

    for (const row of rows) {
      stmt.run(now, now, row.id);
      const updated = this.db
        .prepare("SELECT * FROM notifications WHERE id = ?")
        .get(row.id) as unknown as NotificationRow | undefined;
      if (updated) {
        const record = this.rowToRecord(updated);
        this.bus.emit(record.channelId, record.id, {
          type: "notification.updated",
          notification: record,
        });
      }
    }
  }

  private handleEnvelope(envelope: WsServerEnvelope): void {
    const ev = envelope.event;
    if (ev.type.startsWith("notification.")) return;

    switch (ev.type) {
      case "approval.requested": {
        const botName = this.getBotName(ev.approval.botId);
        const isQuestion = ev.approval.detail.toolName === "AskUserQuestion";
        this.create({
          kind: "approval_requested",
          priority: "high",
          channelId: ev.approval.channelId,
          botId: ev.approval.botId,
          title: isQuestion ? `${botName} 等你回答` : `${botName} 请求审批`,
          body: collapsePreview(ev.approval.summary),
          refId: ev.approval.id,
          actionable: true,
          meta: {
            actionType: ev.approval.actionType,
            ...(isQuestion && { question: true }),
            titleCode: isQuestion
              ? "notifications.events.questionRequested.title"
              : "notifications.events.approvalRequested.title",
            params: { botName },
          },
        });
        break;
      }

      case "approval.resolved": {
        this.resolveByRef("approval_requested", ev.approvalId);
        break;
      }

      case "offer.created": {
        if (ev.offer.status !== "pending") break;
        const botName = this.getBotName(ev.offer.botId);
        this.create({
          kind: "offer_requested",
          priority: "high",
          channelId: ev.offer.channelId,
          botId: ev.offer.botId,
          title: `${botName} 提交了提议：${ev.offer.title}`,
          body: collapsePreview(ev.offer.summary),
          refId: ev.offer.id,
          actionable: true,
          meta: {
            offerKind: ev.offer.kind,
            titleCode: "notifications.events.offerRequested.title",
            params: { botName, title: ev.offer.title },
          },
        });
        break;
      }

      case "offer.resolved": {
        this.resolveByRef("offer_requested", ev.offer.id);
        break;
      }

      case "message.done": {
        if (ev.status === "cancelled") break;
        const msgRow = this.db
          .prepare(
            "SELECT channel_id, sender_type, sender_bot_id, created_at, trace_id FROM messages WHERE id = ?"
          )
          .get(ev.messageId) as
          | {
              channel_id: string;
              sender_type: string;
              sender_bot_id: string | null;
              created_at: string;
              trace_id: string;
            }
          | undefined;
        if (!msgRow || msgRow.sender_type !== "bot") break;
        if (msgRow.trace_id.startsWith("trcauto_")) break;

        const botId = msgRow.sender_bot_id ?? "";
        const startedAtMs = Date.parse(msgRow.created_at) || Date.now();
        const finishedAtMs = Date.parse(ev.finishedAt || "") || Date.now();
        const preview = collapsePreview(ev.finalContent ?? "");
        const existing = this.turnBuffers.get(msgRow.channel_id);

        if (existing) {
          if (botId) existing.botIds.add(botId);
          if (ev.status === "error") existing.anyError = true;
          if (preview) existing.lastPreview = preview;
          existing.lastMessageId = ev.messageId;
          existing.startedAtMs = Math.min(existing.startedAtMs, startedAtMs);
          existing.finishedAtMs = Math.max(existing.finishedAtMs, finishedAtMs);
          existing.busyAgain = false;
          if (existing.timer) clearTimeout(existing.timer);
          existing.timer = setTimeout(() => {
            if (!existing.busyAgain) {
              this.flushTurnBuffer(msgRow.channel_id);
            }
          }, TURN_FALLBACK_MS);
        } else {
          const buf: TurnBuffer = {
            channelId: msgRow.channel_id,
            botIds: new Set(botId ? [botId] : []),
            anyError: ev.status === "error",
            lastPreview: preview || (ev.status === "error" ? "运行出现错误" : ""),
            lastMessageId: ev.messageId,
            startedAtMs,
            finishedAtMs,
            busyAgain: false,
            timer: null,
          };
          buf.timer = setTimeout(() => {
            if (!buf.busyAgain) {
              this.flushTurnBuffer(msgRow.channel_id);
            }
          }, TURN_FALLBACK_MS);
          this.turnBuffers.set(msgRow.channel_id, buf);
        }
        break;
      }

      case "session.busy": {
        const buf = this.turnBuffers.get(envelope.channelId);
        if (!buf) break;
        if (ev.busy) {
          buf.busyAgain = true;
        } else {
          this.flushTurnBuffer(envelope.channelId);
        }
        break;
      }

      case "automation.triggered": {
        if (ev.run.status === "suppressed") break;
        const autoRow = this.db
          .prepare("SELECT name, bot_id FROM automations WHERE id = ?")
          .get(ev.automationId) as { name: string; bot_id: string } | undefined;
        const autoName = autoRow?.name || "定时任务";
        const isError = ev.run.status === "error";
        this.create({
          kind: isError ? "automation_failed" : "automation_completed",
          priority: isError ? "high" : "normal",
          channelId: ev.run.channelId || envelope.channelId,
          botId: autoRow?.bot_id ?? "",
          title: isError ? `自动化「${autoName}」运行失败` : `自动化「${autoName}」已完成`,
          body: collapsePreview(ev.run.summary),
          refId: ev.run.id,
          actionable: false,
          meta: {
            automationId: ev.automationId,
            status: ev.run.status,
            ...(ev.run.channelId ? { runChannelId: ev.run.channelId } : {}),
            titleCode: isError
              ? "notifications.events.automationFailed.title"
              : "notifications.events.automationCompleted.title",
            params: { name: autoName },
          },
        });
        break;
      }

      case "item.commented": {
        if (ev.comment.authorType !== "bot") break;
        const itemRow = this.db
          .prepare("SELECT title FROM work_items WHERE id = ?")
          .get(ev.itemId) as { title: string } | undefined;
        const botName = this.getBotName(ev.comment.authorId);
        const itemTitle = itemRow?.title || "工作项";
        this.create({
          kind: "item_commented",
          priority: "low",
          channelId: envelope.channelId,
          botId: ev.comment.authorId,
          title: `${botName} 评论了「${itemTitle}」`,
          body: collapsePreview(ev.comment.content),
          refId: ev.comment.id,
          actionable: false,
          meta: {
            itemId: ev.itemId,
            titleCode: "notifications.events.itemCommented.title",
            params: { botName, itemTitle },
          },
        });
        break;
      }

      default:
        break;
    }
  }

  private flushTurnBuffer(channelId: string): void {
    const buf = this.turnBuffers.get(channelId);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    this.turnBuffers.delete(channelId);

    const botIds = Array.from(buf.botIds);
    const primaryBotId = botIds[0] ?? "";
    const channelInfo = this.getChannelInfo(channelId);
    const kind: NotificationKind = buf.anyError ? "turn_failed" : "turn_completed";
    const priority: NotificationPriority = buf.anyError ? "high" : "normal";

    let title: string;
    let titleCode: string;
    let params: Record<string, string | number>;
    if (channelInfo?.type === "group" && botIds.length > 1) {
      const chName = channelInfo.name || "群聊";
      title = buf.anyError
        ? `${chName}：${botIds.length} 个 Bot 已回复（含出错）`
        : `${chName}：${botIds.length} 个 Bot 已回复`;
      titleCode = buf.anyError
        ? "notifications.events.groupTurnFailed.title"
        : "notifications.events.groupTurnCompleted.title";
      params = { channelName: chName, count: botIds.length };
    } else {
      const botName = primaryBotId ? this.getBotName(primaryBotId) : "Bot";
      title = buf.anyError ? `${botName} 运行出错` : `${botName} 已完成`;
      titleCode = buf.anyError
        ? "notifications.events.turnFailed.title"
        : "notifications.events.turnCompleted.title";
      params = { botName };
    }

    const durationMs = Math.max(0, buf.finishedAtMs - buf.startedAtMs);
    this.create({
      kind,
      priority,
      channelId,
      botId: primaryBotId,
      title,
      body: buf.lastPreview,
      refId: buf.lastMessageId,
      actionable: false,
      meta: {
        durationMs,
        botIds,
        messageId: buf.lastMessageId,
        channelName: channelInfo?.name ?? "",
        channelType: channelInfo?.type ?? "dm",
        titleCode,
        params,
      },
    });
  }

  private getBotName(botId: string): string {
    if (!botId) return "Bot";
    const row = this.db.prepare("SELECT name FROM bots WHERE id = ?").get(botId) as
      | { name: string }
      | undefined;
    return row?.name || botId;
  }

  private getChannelInfo(channelId: string): { name: string; type: string } | undefined {
    if (!channelId) return undefined;
    return this.db
      .prepare("SELECT name, type FROM channels WHERE id = ?")
      .get(channelId) as { name: string; type: string } | undefined;
  }

  private rowToRecord(row: NotificationRow): NotificationRecord {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(row.meta_json) as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const titleCode = typeof meta.titleCode === "string" ? meta.titleCode : undefined;
    const bodyCode = typeof meta.bodyCode === "string" ? meta.bodyCode : undefined;
    const params = meta.params && typeof meta.params === "object" && !Array.isArray(meta.params)
      ? (meta.params as Record<string, string | number>)
      : undefined;
    return {
      id: row.id,
      kind: row.kind,
      priority: row.priority,
      channelId: row.channel_id,
      botId: row.bot_id,
      title: row.title,
      body: row.body,
      ...(titleCode ? { titleCode } : {}),
      ...(bodyCode ? { bodyCode } : {}),
      ...(params ? { params } : {}),
      refId: row.ref_id,
      actionable: Boolean(row.actionable),
      meta,
      createdAt: row.created_at,
      readAt: row.read_at,
      resolvedAt: row.resolved_at,
    };
  }
}
