import { CodedError, HOOK_OFFER_VALID_MS } from "@haoagent/shared";
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OfferKind, OfferRecord, OfferStatus } from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

interface OfferRow {
  id: string;
  channel_id: string;
  bot_id: string;
  kind: OfferKind;
  title: string;
  summary: string;
  payload_json: string;
  status: OfferStatus;
  decision_note: string;
  result_json: string;
  created_at: string;
  decided_at: string;
}

function safeJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class OfferHub {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bus: DaemonEventBus
  ) {}

  createOffer(params: {
    channelId: string;
    botId: string;
    kind: OfferKind;
    title: string;
    summary?: string;
    payload?: Record<string, unknown>;
  }): OfferRecord {
    const id = `ofr_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO offers
         (id, channel_id, bot_id, kind, title, summary, payload_json, status, decision_note, result_json, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', '{}', ?, '')`
      )
      .run(
        id,
        params.channelId,
        params.botId,
        params.kind,
        params.title.trim(),
        (params.summary ?? "").trim(),
        JSON.stringify(params.payload ?? {}),
        now
      );

    const record = this.getOffer(id)!;
    this.bus.emit(record.channelId, id, { type: "offer.created", offer: record });
    return record;
  }

  getOffer(offerId: string): OfferRecord | null {
    const row = this.db.prepare("SELECT * FROM offers WHERE id = ?").get(offerId) as OfferRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  listOffers(filters?: { channelId?: string; status?: OfferStatus; limit?: number; allPending?: boolean; excludeHookChanges?: boolean }): OfferRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    if (filters?.excludeHookChanges) {
      clauses.push("kind <> 'hook_change'");
    } else if (filters?.status === "pending") {
      clauses.push("(kind <> 'hook_change' OR created_at > ?)");
      params.push(new Date(Date.now() - HOOK_OFFER_VALID_MS).toISOString());
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const allPending = filters?.status === "pending" && filters.allPending;
    if (!allPending) params.push(Math.max(1, Math.min(200, filters?.limit ?? 50)));

    const rows = this.db
      .prepare(`SELECT * FROM offers ${where} ORDER BY created_at DESC${allPending ? "" : " LIMIT ?"}`)
      .all(...params) as unknown as OfferRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  resolveOffer(
    offerId: string,
    params: {
      status: "accepted" | "rejected" | "cancelled";
      decisionNote?: string;
      result?: Record<string, unknown>;
    }
  ): OfferRecord {
    const existing = this.getOffer(offerId);
    if (!existing) throw new CodedError("core.offerNotFound", { id: offerId }, 404);
    if (existing.status !== "pending") {
      throw new CodedError("core.offerAlreadyHandled", { id: offerId, status: existing.status }, 409);
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE offers
         SET status = ?, decision_note = ?, result_json = ?, decided_at = ?
         WHERE id = ?`
      )
      .run(
        params.status,
        (params.decisionNote ?? "").trim(),
        JSON.stringify(params.result ?? {}),
        now,
        offerId
      );

    const updated = this.getOffer(offerId)!;
    this.bus.emit(updated.channelId, offerId, { type: "offer.resolved", offer: updated });
    return updated;
  }

  private rowToRecord(row: OfferRow): OfferRecord {
    return {
      id: row.id,
      channelId: row.channel_id,
      botId: row.bot_id,
      kind: row.kind,
      title: row.title,
      summary: row.summary,
      payload: safeJson(row.payload_json),
      status: row.status,
      decisionNote: row.decision_note,
      result: safeJson(row.result_json),
      createdAt: row.created_at,
      decidedAt: row.decided_at,
    };
  }
}
