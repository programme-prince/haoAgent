import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hasQuestionAnswers, readUserQuestions } from "@haoagent/shared";
import type { ApprovalActionType, ApprovalRecord, ApprovalStatus } from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

interface ApprovalRow {
  id: string;
  trace_id: string;
  channel_id: string;
  bot_id: string;
  action_type: ApprovalActionType;
  summary: string;
  detail_json: string;
  status: ApprovalStatus;
  decided_by: string;
  decision_note: string;
  created_at: string;
  decided_at: string;
}

export interface ApprovalResolution {
  status: "allowed" | "denied" | "expired";
  decidedBy: string;
  decisionNote: string;
  answers?: Record<string, string>;
  timedOut?: boolean;
}

interface ApprovalWaiter {
  deciding: boolean;
  applyDecision?: (resolution: ApprovalResolution) => Promise<void>;
  finish: (resolution: ApprovalResolution) => void;
}

export class ApprovalHub {
  private readonly waiters = new Map<string, ApprovalWaiter>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly bus: DaemonEventBus
  ) {
    this.db.prepare("UPDATE approvals SET status = 'expired', decided_by = 'system', decided_at = ? WHERE status = 'pending'")
      .run(new Date().toISOString());
  }

  requestApproval(params: {
    id?: string;
    signal?: AbortSignal;
    traceId: string;
    channelId: string;
    botId: string;
    actionType: ApprovalActionType;
    summary: string;
    detail?: Record<string, unknown>;
    timeoutSec?: number;
    applyDecision?: (resolution: ApprovalResolution) => Promise<void>;
  }): { record: ApprovalRecord; promise: Promise<ApprovalResolution> } {
    const id = params.id || `apr_${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const record: ApprovalRecord = {
      id,
      traceId: params.traceId,
      channelId: params.channelId,
      botId: params.botId,
      actionType: params.actionType,
      summary: params.summary,
      detail: params.detail ?? {},
      status: "pending",
      decidedBy: "",
      decisionNote: "",
      createdAt: now,
      decidedAt: "",
    };

    this.db
      .prepare(
        `INSERT INTO approvals
         (id, trace_id, channel_id, bot_id, action_type, summary, detail_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        record.id,
        record.traceId,
        record.channelId,
        record.botId,
        record.actionType,
        record.summary,
        JSON.stringify(record.detail),
        record.createdAt
      );

    const timeoutMs = (params.timeoutSec ?? 600) * 1000;
    const promise = new Promise<ApprovalResolution>((resolve) => {
      const expire = (note: string, timedOut = false) => {
        const waiter = this.waiters.get(id);
        if (!waiter || waiter.deciding) return;
        this.finishApproval(id, waiter, { status: "expired", decidedBy: "system", decisionNote: note, timedOut });
      };
      const onAbort = () => expire("轮次已结束");
      const timer = setTimeout(() => expire("审批超时", true), timeoutMs);
      this.waiters.set(id, {
        deciding: false,
        applyDecision: params.applyDecision,
        finish: (res) => {
          clearTimeout(timer);
          params.signal?.removeEventListener("abort", onAbort);
          resolve(res);
        },
      });
      params.signal?.addEventListener("abort", onAbort, { once: true });
      this.bus.emit(record.channelId, record.traceId, { type: "approval.requested", approval: record });
      if (params.signal?.aborted) onAbort();
    });

    return { record, promise };
  }

  async decide(
    approvalId: string,
    decision: "allow" | "deny",
    decidedBy = "desktop",
    decisionNote = "",
    answers?: Record<string, string>
  ): Promise<ApprovalRecord | null> {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE id = ?")
      .get(approvalId) as ApprovalRow | undefined;
    const waiter = this.waiters.get(approvalId);
    if (!row || row.status !== "pending" || !waiter || waiter.deciding) return null;
    const { detail } = this.rowToRecord(row);
    if (decision === "allow" && detail.toolName === "AskUserQuestion") {
      if (!hasQuestionAnswers(readUserQuestions(detail.input), answers)) throw new Error("请先回答每个问题");
      decisionNote = JSON.stringify(answers);
    }

    const resolution: ApprovalResolution = {
      status: decision === "allow" ? "allowed" : "denied", decidedBy, decisionNote,
      ...(detail.toolName === "AskUserQuestion" && decision === "allow" && { answers }),
    };
    if (waiter.applyDecision) {
      waiter.deciding = true;
      try {
        await waiter.applyDecision(resolution);
      } catch {
        this.finishApproval(approvalId, waiter, {
          status: "expired", decidedBy: "system", decisionNote: "运行时已无法接收审批决定",
        });
        return null;
      }
    }
    this.finishApproval(approvalId, waiter, resolution);

    const updated = this.db
      .prepare("SELECT * FROM approvals WHERE id = ?")
      .get(approvalId) as unknown as ApprovalRow;
    return this.rowToRecord(updated);
  }

  private finishApproval(approvalId: string, waiter: ApprovalWaiter, resolution: ApprovalResolution): void {
    this.waiters.delete(approvalId);
    this.markResolved(approvalId, resolution.status, resolution.decidedBy, resolution.decisionNote);
    waiter.finish(resolution);
  }

  listPending(): ApprovalRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC")
      .all() as unknown as ApprovalRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  private markResolved(
    approvalId: string,
    status: "allowed" | "denied" | "expired",
    decidedBy: string,
    decisionNote: string
  ): void {
    const now = new Date().toISOString();
    const row = this.db.prepare("SELECT channel_id, trace_id FROM approvals WHERE id = ?").get(approvalId) as
      | { channel_id: string; trace_id: string }
      | undefined;
    this.db
      .prepare(
        `UPDATE approvals
         SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
         WHERE id = ?`
      )
      .run(status, decidedBy, decisionNote, now, approvalId);

    if (row) {
      this.bus.emit(row.channel_id, row.trace_id, {
        type: "approval.resolved",
        approvalId,
        status,
        decidedBy,
        decisionNote,
      });
    }
  }

  private rowToRecord(row: ApprovalRow): ApprovalRecord {
    let detail: Record<string, unknown> = {};
    try {
      detail = JSON.parse(row.detail_json) as Record<string, unknown>;
    } catch {
      detail = {};
    }
    return {
      id: row.id,
      traceId: row.trace_id,
      channelId: row.channel_id,
      botId: row.bot_id,
      actionType: row.action_type,
      summary: row.summary,
      detail,
      status: row.status,
      decidedBy: row.decided_by,
      decisionNote: row.decision_note,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }
}
