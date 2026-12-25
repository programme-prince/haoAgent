import type { ApprovalActionType } from "./events.js";
import type { UserQuestion } from "./user-question.js";

export type NeedsYouSource = "approval" | "question" | "ci_failed";

export interface PendingAsk {
  /** Globally unique identifier verified before applying any answer (409 on stale/mismatch). */
  askId: string;
  source: NeedsYouSource;
  /** Channel where the ask originated (often a dispatched sub-session). */
  channelId: string;
  /** Parent/origin channel if this ask bubbled up from a dispatched sub-session. */
  originChannelId?: string;
  dispatchId?: string;
  botId: string;
  title: string;
  summary: string;
  detail?: Record<string, unknown>;
  actionType?: ApprovalActionType;
  danger?: boolean;
  questions?: UserQuestion[];
  prUrl?: string;
  ciAttempts?: number;
  ciMaxRetries?: number;
  createdAt: string;
}

export interface NeedsYouListResponse {
  asks: PendingAsk[];
}

export interface NeedsYouAnswerInput {
  decision?: "allow" | "deny" | "dismiss";
  answers?: Record<string, string>;
  note?: string;
  decidedBy?: string;
}

export interface NeedsYouAnswerResponse {
  ok: boolean;
  askId: string;
  source: NeedsYouSource;
  status: "allowed" | "denied" | "dismissed";
}
