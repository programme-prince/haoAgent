import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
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
}

export class ApprovalHub {
  private readonly waiters = new Map<string, (res: ApprovalResolution) => void>();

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

    this.bus.emit(record.channelId, record.traceId, {
      type: "approval.requested",
      approval: record,
    });

    const timeoutMs = (params.timeoutSec ?? 600) * 1000;
    const promise = new Promise<ApprovalResolution>((resolve) => {
      const expire = (note: string) => {
        const waiter = this.waiters.get(id);
        if (!waiter) return;
        this.waiters.delete(id);
        this.markResolved(id, "expired", "system", note);
        waiter({ status: "expired", decidedBy: "system", decisionNote: note });
      };
      const onAbort = () => expire("轮次已结束");
      const timer = setTimeout(() => expire("审批超时"), timeoutMs);
      this.waiters.set(id, (res) => {
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
        resolve(res);
      });
      if (params.signal?.aborted) onAbort();
      else params.signal?.addEventListener("abort", onAbort, { once: true });
    });

    return { record, promise };
  }

  decide(
    approvalId: string,
    decision: "allow" | "deny",
    decidedBy = "desktop",
    decisionNote = ""
  ): ApprovalRecord | null {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE id = ?")
      .get(approvalId) as ApprovalRow | undefined;
    if (!row || row.status !== "pending") return null;

    const status: "allowed" | "denied" = decision === "allow" ? "allowed" : "denied";
    this.markResolved(approvalId, status, decidedBy, decisionNote);

    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      this.waiters.delete(approvalId);
      waiter({ status, decidedBy, decisionNote });
    }

    const updated = this.db
      .prepare("SELECT * FROM approvals WHERE id = ?")
      .get(approvalId) as unknown as ApprovalRow;
    return this.rowToRecord(updated);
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
