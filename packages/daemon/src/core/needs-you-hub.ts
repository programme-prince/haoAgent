import type { DatabaseSync } from "node:sqlite";
import { CodedError, readUserQuestions } from "@haoagent/shared";
import type {
  ApprovalRecord,
  NeedsYouAnswerInput,
  NeedsYouAnswerResponse,
  PendingAsk,
} from "@haoagent/shared";
import type { ApprovalHub } from "./approval-hub.js";

export interface CiFailureAlertInput {
  channelId: string;
  botId: string;
  title: string;
  summary: string;
  prUrl: string;
  attempts: number;
  maxRetries: number;
  detail?: Record<string, unknown>;
}

interface CiFailureEntry extends PendingAsk {
  source: "ci_failed";
  dismissed?: boolean;
}

function toPublicAsk(entry: CiFailureEntry): PendingAsk {
  return {
    askId: entry.askId,
    source: "ci_failed",
    channelId: entry.channelId,
    ...(entry.originChannelId ? { originChannelId: entry.originChannelId } : {}),
    botId: entry.botId,
    title: entry.title,
    summary: entry.summary,
    prUrl: entry.prUrl,
    ciAttempts: entry.ciAttempts,
    ciMaxRetries: entry.ciMaxRetries,
    ...(entry.detail ? { detail: entry.detail } : {}),
    danger: true,
    createdAt: entry.createdAt,
  };
}

function isDangerApproval(approval: ApprovalRecord): boolean {
  if (approval.actionType === "command") return true;
  if (approval.actionType === "terminal_access") return true;
  if (approval.actionType === "private_memory") return true;
  if (approval.actionType === "browser_security_guard") return true;
  if (approval.actionType === "browser_download_guard") return true;
  return false;
}

function approvalToPendingAsk(approval: ApprovalRecord): PendingAsk {
  const isQuestion =
    approval.actionType === "human_input" ||
    approval.detail?.toolName === "AskUserQuestion";
  const questions = isQuestion ? readUserQuestions(approval.detail?.input) : [];
  return {
    askId: approval.id,
    source: isQuestion ? "question" : "approval",
    channelId: approval.channelId,
    ...(approval.originGroupChannelId
      ? { originChannelId: approval.originGroupChannelId }
      : {}),
    ...(approval.dispatchId ? { dispatchId: approval.dispatchId } : {}),
    botId: approval.botId,
    title: approval.summary,
    summary: approval.summary,
    detail: approval.detail,
    actionType: approval.actionType,
    danger: !isQuestion && isDangerApproval(approval),
    ...(questions.length > 0 ? { questions } : {}),
    createdAt: approval.createdAt,
  };
}

/**
 * Aggregates pending approvals, user questions, and exhausted PR CI failures
 * across a channel and its active dispatched sub-sessions into a single unified
 * `PendingAsk` list with strict `askId` verification (409 on stale/mismatch).
 */
export class NeedsYouHub {
  private readonly ciFailures = new Map<string, CiFailureEntry>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly approvalHub: Pick<ApprovalHub, "listPending" | "decide">
  ) {}

  private resolveChildChannels(channelId: string): Map<string, string | undefined> {
    const related = new Map<string, string | undefined>();
    try {
      const dispatchRows = this.db
        .prepare(
          `SELECT target_channel_id, id
           FROM bot_dispatches
           WHERE channel_id = ? AND terminal_json IS NULL AND target_channel_id IS NOT NULL`
        )
        .all(channelId) as Array<{ target_channel_id: string; id: string }>;
      for (const row of dispatchRows) {
        if (row.target_channel_id) {
          related.set(row.target_channel_id, row.id);
        }
      }
    } catch {
      // Schema may not have bot_dispatches in minimal unit test DBs.
    }
    try {
      const subRows = this.db
        .prepare(
          `SELECT id FROM channels
           WHERE parent_session_id = ? AND archived = 0 AND coalesce(archived_at, '') = ''`
        )
        .all(channelId) as Array<{ id: string }>;
      for (const row of subRows) {
        if (row.id && !related.has(row.id)) {
          related.set(row.id, undefined);
        }
      }
    } catch (err) {
      console.warn("[NeedsYouHub] Failed to resolve child channels:", err);
    }
    return related;
  }

  private resolveParentChannelId(channelId: string): string | undefined {
    try {
      const row = this.db
        .prepare("SELECT parent_session_id FROM channels WHERE id = ?")
        .get(channelId) as { parent_session_id?: string | null } | undefined;
      return row?.parent_session_id || undefined;
    } catch (err) {
      console.warn("[NeedsYouHub] Failed to resolve parent channel:", err);
      return undefined;
    }
  }

  upsertCiFailure(input: CiFailureAlertInput): PendingAsk {
    const askId = `ci_${input.channelId}`;
    const existing = this.ciFailures.get(askId);
    const parentId = this.resolveParentChannelId(input.channelId);
    const entry: CiFailureEntry = {
      askId,
      source: "ci_failed",
      channelId: input.channelId,
      ...(parentId ? { originChannelId: parentId } : {}),
      botId: input.botId,
      title: input.title,
      summary: input.summary,
      prUrl: input.prUrl,
      ciAttempts: input.attempts,
      ciMaxRetries: input.maxRetries,
      ...(input.detail ? { detail: input.detail } : {}),
      danger: true,
      createdAt:
        existing && existing.prUrl === input.prUrl && existing.ciAttempts === input.attempts
          ? existing.createdAt
          : new Date().toISOString(),
      dismissed:
        existing &&
        existing.prUrl === input.prUrl &&
        existing.summary === input.summary &&
        existing.dismissed === true
          ? true
          : false,
    };
    this.ciFailures.set(askId, entry);
    return toPublicAsk(entry);
  }

  clearCiFailure(channelId: string): void {
    this.ciFailures.delete(`ci_${channelId}`);
  }

  listForChannel(channelId: string): PendingAsk[] {
    const childMap = this.resolveChildChannels(channelId);
    const scopeChannels = new Set<string>([channelId, ...childMap.keys()]);
    const asks: PendingAsk[] = [];

    for (const apr of this.approvalHub.listPending()) {
      const matchesScope =
        scopeChannels.has(apr.channelId) ||
        apr.originGroupChannelId === channelId;
      if (!matchesScope) continue;
      const ask = approvalToPendingAsk(apr);
      if (apr.channelId !== channelId && !ask.originChannelId) {
        ask.originChannelId = channelId;
      }
      if (!ask.dispatchId && childMap.get(apr.channelId)) {
        ask.dispatchId = childMap.get(apr.channelId);
      }
      asks.push(ask);
    }

    for (const entry of this.ciFailures.values()) {
      if (entry.dismissed) continue;
      const matchesScope =
        scopeChannels.has(entry.channelId) ||
        entry.originChannelId === channelId;
      if (!matchesScope) continue;
      asks.push(toPublicAsk(entry));
    }

    return asks.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  findPendingAsk(askId: string): PendingAsk | null {
    const ci = this.ciFailures.get(askId);
    if (ci && !ci.dismissed) {
      return toPublicAsk(ci);
    }
    const apr = this.approvalHub.listPending().find((item) => item.id === askId);
    if (apr) {
      return approvalToPendingAsk(apr);
    }
    return null;
  }

  async answer(
    askId: string,
    input: NeedsYouAnswerInput
  ): Promise<NeedsYouAnswerResponse> {
    const ci = this.ciFailures.get(askId);
    if (ci) {
      if (ci.dismissed) {
        throw new CodedError("core.askExpiredOrResolved", undefined, 409);
      }
      if (input.decision !== "dismiss" && input.decision !== "deny") {
        throw new CodedError("core.askInvalidDecision", undefined, 400);
      }
      ci.dismissed = true;
      return {
        ok: true,
        askId,
        source: "ci_failed",
        status: "dismissed",
      };
    }

    const pending = this.approvalHub.listPending().find((item) => item.id === askId);
    if (!pending) {
      throw new CodedError("core.askExpiredOrResolved", undefined, 409);
    }

    if (input.decision !== "allow" && input.decision !== "deny") {
      throw new CodedError("core.askInvalidDecision", undefined, 400);
    }

    const decided = await this.approvalHub.decide(
      askId,
      input.decision,
      input.decidedBy || "desktop",
      input.note || "",
      input.answers
    );
    if (!decided) {
      throw new CodedError("core.askExpiredOrResolved", undefined, 409);
    }

    const isQuestion =
      pending.actionType === "human_input" ||
      pending.detail?.toolName === "AskUserQuestion";
    return {
      ok: true,
      askId,
      source: isQuestion ? "question" : "approval",
      status: input.decision === "allow" ? "allowed" : "denied",
    };
  }
}
