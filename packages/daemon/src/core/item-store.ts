import { CodedError } from "@haoagent/shared";
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AnswerWorkItemInput,
  AttachmentRecord,
  CloseWorkItemInput,
  CommentWorkItemInput,
  CreateWorkItemInput,
  UpdateWorkItemInput,
  GitHubIssueAction,
  WorkItemComment,
  WorkItemQuestion,
  WorkItemRecord,
  WorkItemStatus,
} from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

interface WorkItemRow {
  id: string;
  channel_id: string;
  owner_bot_id: string | null;
  title: string;
  description: string;
  done_means: string;
  status: WorkItemStatus;
  waiting_note: string;
  questions_json: string;
  linked_dispatches: string;
  linked_urls: string;
  github_issue_url: string | null;
  version: number;
  close_reason: string;
  created_at: string;
  updated_at: string;
  closed_at: string;
}

interface WorkItemCommentRow {
  id: string;
  item_id: string;
  author_type: "user" | "bot" | "system";
  author_id: string;
  content: string;
  attachments_json: string;
  created_at: string;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class WorkItemStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bus: DaemonEventBus
  ) {}

  applyIssue(input: GitHubIssueAction, title: string) {
    const source = input.url;
    if (input.action !== "unlink") {
      const match = this.db.prepare("SELECT id FROM work_items WHERE github_issue_url=?").get(source);
      if (match) return { item: this.getItem(String(match.id), false)!, duplicate: true };
    }
    if (input.action === "create") {
      const item = this.createItem({
        channelId: input.channelId, ownerBotId: input.ownerBotId,
        title: title.slice(0, 160), description: "", doneMeans: input.doneMeans, linkedUrls: [],
      }, source);
      return { item, duplicate: false };
    }
    const existing = this.getItem(input.itemId, false);
    if (!existing || existing.channelId !== input.channelId) throw new CodedError("core.itemNotInChannel", undefined, 403);
    if (input.action === "link" ? !!existing.githubIssueUrl : existing.githubIssueUrl !== source)
      throw new CodedError("core.itemIssueLinkChanged", undefined, 409);
    const updated = this.db.prepare(`UPDATE work_items SET github_issue_url=?, updated_at=?, version=version+1
      WHERE id=? AND version=?`).run(input.action === "link" ? source : null,
      new Date().toISOString(), existing.id, input.expectedVersion);
    if (!updated.changes) throw new CodedError("core.itemVersionConflict", undefined, 409);
    const item = this.getItem(existing.id, false)!;
    this.bus.emit(item.channelId, item.id, { type: "item.updated", item });
    return { item, duplicate: false };
  }

  createItem(
    input: CreateWorkItemInput & { channelId: string; ownerBotId?: string | null },
    githubIssueUrl?: string
  ): WorkItemRecord {
    const id = makeId("itm");
    const now = new Date().toISOString();
    const linkedUrls = Array.from(new Set(input.linkedUrls ?? []));

    this.db
      .prepare(
        `INSERT INTO work_items
         (id, channel_id, owner_bot_id, title, description, done_means, status, waiting_note,
          questions_json, linked_dispatches, linked_urls, version, close_reason, created_at, updated_at, closed_at, github_issue_url)
         VALUES (?, ?, ?, ?, ?, ?, 'in_progress', '', '[]', '[]', ?, 1, '', ?, ?, '', ?)`
      )
      .run(
        id,
        input.channelId,
        input.ownerBotId ?? null,
        input.title.trim(),
        (input.description ?? "").trim(),
        (input.doneMeans ?? "").trim(),
        JSON.stringify(linkedUrls),
        now,
        now,
        githubIssueUrl ?? null
      );

    const item = this.getItem(id, true)!;
    this.bus.emit(item.channelId, id, { type: "item.created", item });
    return item;
  }

  listItems(filters?: {
    channelId?: string;
    ownerBotId?: string;
    status?: WorkItemStatus;
    includeClosed?: boolean;
    limit?: number;
  }): WorkItemRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters?.ownerBotId) {
      clauses.push("owner_bot_id = ?");
      params.push(filters.ownerBotId);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    } else if (!filters?.includeClosed) {
      clauses.push("status NOT IN ('done', 'cancelled')");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filters?.limit ?? 50));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM work_items ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params) as unknown as WorkItemRow[];

    return rows.map((r) => this.rowToItem(r, false));
  }

  getItem(itemId: string, includeComments = true): WorkItemRecord | null {
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(itemId) as WorkItemRow | undefined;
    if (!row) return null;
    return this.rowToItem(row, includeComments);
  }

  updateItem(
    itemId: string,
    patch: UpdateWorkItemInput,
    actor?: { authorType: "user" | "bot" | "system"; authorId: string }
  ): WorkItemRecord {
    const existing = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(itemId) as WorkItemRow | undefined;
    if (!existing) {
      throw new CodedError("core.itemNotFound", { id: itemId }, 404);
    }

    if (patch.expectedVersion !== undefined && existing.version !== patch.expectedVersion) {
      throw new CodedError(
        "collab.itemVersionConflictWithId",
        { id: itemId, current: existing.version, expected: patch.expectedVersion },
        409
      );
    }

    const now = new Date().toISOString();
    const nextStatus: WorkItemStatus = patch.status ?? existing.status;
    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    const nextDesc = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextDoneMeans = patch.doneMeans !== undefined ? patch.doneMeans.trim() : existing.done_means;
    const nextWaitingNote =
      patch.waitingNote !== undefined
        ? patch.waitingNote.trim()
        : nextStatus !== "waiting" && patch.status !== undefined
          ? ""
          : existing.waiting_note;

    const currentQuestions = safeJsonParse<WorkItemQuestion[]>(existing.questions_json, []);
    let nextQuestions = currentQuestions;
    if (patch.questions !== undefined) {
      nextQuestions = patch.questions.map((q) => ({
        id: q.id?.trim() || makeId("q"),
        prompt: q.prompt.trim(),
        options: q.options ?? [],
        recommendedIndex: q.recommendedIndex,
      }));
    } else if (patch.status && patch.status !== "needs_you" && existing.status === "needs_you") {
      // 状态离开 needs_you 时保留已回答问题记录，但不再强制清空
      nextQuestions = currentQuestions;
    }

    const currentDispatches = safeJsonParse<string[]>(existing.linked_dispatches, []);
    const nextDispatches =
      patch.linkedDispatches !== undefined
        ? Array.from(new Set([...currentDispatches, ...patch.linkedDispatches]))
        : currentDispatches;

    const currentUrls = safeJsonParse<string[]>(existing.linked_urls, []);
    const nextUrls =
      patch.linkedUrls !== undefined
        ? Array.from(new Set([...currentUrls, ...patch.linkedUrls]))
        : currentUrls;

    const closedAt =
      nextStatus === "done" || nextStatus === "cancelled"
        ? existing.closed_at || now
        : "";
    const nextVersion = existing.version + 1;

    this.db
      .prepare(
        `UPDATE work_items
         SET title = ?, description = ?, done_means = ?, status = ?, waiting_note = ?,
             questions_json = ?, linked_dispatches = ?, linked_urls = ?,
             version = ?, updated_at = ?, closed_at = ?
         WHERE id = ?`
      )
      .run(
        nextTitle,
        nextDesc,
        nextDoneMeans,
        nextStatus,
        nextWaitingNote,
        JSON.stringify(nextQuestions),
        JSON.stringify(nextDispatches),
        JSON.stringify(nextUrls),
        nextVersion,
        now,
        closedAt,
        itemId
      );

    if (patch.comment?.trim()) {
      this.addComment(itemId, {
        content: patch.comment.trim(),
        authorType: actor?.authorType ?? "bot",
        authorId: actor?.authorId ?? existing.owner_bot_id ?? "",
        attachments: [],
      });
    }

    const updated = this.getItem(itemId, true)!;
    this.bus.emit(updated.channelId, itemId, { type: "item.updated", item: updated });
    return updated;
  }

  addComment(itemId: string, input: CommentWorkItemInput): WorkItemComment {
    const existing = this.db
      .prepare("SELECT id, channel_id FROM work_items WHERE id = ?")
      .get(itemId) as { id: string; channel_id: string } | undefined;
    if (!existing) {
      throw new CodedError("core.itemNotFound", { id: itemId }, 404);
    }

    const id = makeId("icm");
    const now = new Date().toISOString();
    const attachments = input.attachments ?? [];

    this.db
      .prepare(
        `INSERT INTO work_item_comments (id, item_id, author_type, author_id, content, attachments_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        itemId,
        input.authorType ?? "user",
        input.authorId ?? "",
        input.content.trim(),
        JSON.stringify(attachments),
        now
      );

    this.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(now, itemId);

    const comment: WorkItemComment = {
      id,
      itemId,
      authorType: input.authorType ?? "user",
      authorId: input.authorId ?? "",
      content: input.content.trim(),
      attachments,
      createdAt: now,
    };

    this.bus.emit(existing.channel_id, itemId, {
      type: "item.commented",
      itemId,
      comment,
    });
    return comment;
  }

  answerQuestion(
    itemId: string,
    input: AnswerWorkItemInput
  ): { item: WorkItemRecord; comment: WorkItemComment; allAnswered: boolean } {
    const existing = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(itemId) as WorkItemRow | undefined;
    if (!existing) {
      throw new CodedError("core.itemNotFound", { id: itemId }, 404);
    }

    const now = new Date().toISOString();
    const questions = safeJsonParse<WorkItemQuestion[]>(existing.questions_json, []);
    let answeredPrompt = "";

    if (questions.length > 0) {
      const target = input.questionId
        ? questions.find((q) => q.id === input.questionId)
        : questions.find((q) => !q.answer);
      if (target) {
        target.answer = input.answer.trim();
        target.answeredAt = now;
        answeredPrompt = target.prompt;
      }
    }

    const allAnswered = questions.every((q) => Boolean(q.answer));
    const nextStatus: WorkItemStatus =
      existing.status === "needs_you" && allAnswered ? "in_progress" : existing.status;

    const commentText = answeredPrompt
      ? `**回答「${answeredPrompt}」**：${input.answer.trim()}`
      : input.answer.trim();

    const comment = this.addComment(itemId, {
      content: commentText,
      authorType: "user",
      authorId: "owner",
      attachments: [],
    });

    this.db
      .prepare(
        `UPDATE work_items
         SET status = ?, questions_json = ?, version = version + 1, updated_at = ?
         WHERE id = ?`
      )
      .run(nextStatus, JSON.stringify(questions), now, itemId);

    const updated = this.getItem(itemId, true)!;
    this.bus.emit(updated.channelId, itemId, { type: "item.updated", item: updated });
    return { item: updated, comment, allAnswered };
  }

  closeItem(
    itemId: string,
    input: CloseWorkItemInput,
    actor?: { authorType: "user" | "bot" | "system"; authorId: string }
  ): WorkItemRecord {
    const existing = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(itemId) as WorkItemRow | undefined;
    if (!existing) {
      throw new CodedError("core.itemNotFound", { id: itemId }, 404);
    }
    if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
      throw new CodedError(
        "collab.itemVersionConflictClose",
        { id: itemId, current: existing.version, expected: input.expectedVersion },
        409
      );
    }

    const now = new Date().toISOString();
    const reason = (input.reason ?? "").trim();

    this.db
      .prepare(
        `UPDATE work_items
         SET status = ?, close_reason = ?, waiting_note = '', version = version + 1, updated_at = ?, closed_at = ?
         WHERE id = ?`
      )
      .run(input.status, reason, now, now, itemId);

    if (reason) {
      this.addComment(itemId, {
        content: `[${input.status === "done" ? "已完成" : "已取消"}] ${reason}`,
        authorType: actor?.authorType ?? "bot",
        authorId: actor?.authorId ?? existing.owner_bot_id ?? "",
        attachments: [],
      });
    }

    const updated = this.getItem(itemId, true)!;
    this.bus.emit(updated.channelId, itemId, { type: "item.updated", item: updated });
    return updated;
  }

  linkDispatch(itemId: string, dispatchId: string): WorkItemRecord | null {
    const existing = this.db
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(itemId) as WorkItemRow | undefined;
    if (!existing) return null;

    const current = safeJsonParse<string[]>(existing.linked_dispatches, []);
    if (!current.includes(dispatchId)) {
      current.push(dispatchId);
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE work_items
           SET linked_dispatches = ?, version = version + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(JSON.stringify(current), now, itemId);
    }
    const updated = this.getItem(itemId, true)!;
    this.bus.emit(updated.channelId, itemId, { type: "item.updated", item: updated });
    return updated;
  }

  private listComments(itemId: string): WorkItemComment[] {
    const rows = this.db
      .prepare("SELECT * FROM work_item_comments WHERE item_id = ? ORDER BY created_at ASC")
      .all(itemId) as unknown as WorkItemCommentRow[];
    return rows.map((r) => ({
      id: r.id,
      itemId: r.item_id,
      authorType: r.author_type,
      authorId: r.author_id,
      content: r.content,
      attachments: safeJsonParse<AttachmentRecord[]>(r.attachments_json, []),
      createdAt: r.created_at,
    }));
  }

  private rowToItem(row: WorkItemRow, includeComments: boolean): WorkItemRecord {
    const record: WorkItemRecord = {
      id: row.id,
      channelId: row.channel_id,
      ownerBotId: row.owner_bot_id,
      title: row.title,
      description: row.description,
      doneMeans: row.done_means,
      status: row.status,
      waitingNote: row.waiting_note,
      questions: safeJsonParse<WorkItemQuestion[]>(row.questions_json, []),
      linkedDispatches: safeJsonParse<string[]>(row.linked_dispatches, []),
      linkedUrls: safeJsonParse<string[]>(row.linked_urls, []),
      ...(row.github_issue_url ? { githubIssueUrl: row.github_issue_url } : {}),
      version: row.version,
      closeReason: row.close_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
    };
    if (includeComments) {
      record.comments = this.listComments(row.id);
    }
    return record;
  }
}
