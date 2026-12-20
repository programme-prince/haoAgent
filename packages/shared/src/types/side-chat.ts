import type { RuntimeType } from "./bot.js";
import { supportsRuntimeReviewOnly } from "../runtime-capabilities.js";

/** Engines without an enforceable tool-free mode keep the original isolated Claude Q&A route. */
export function sideChatEngine(runtime: RuntimeType): RuntimeType {
  return supportsRuntimeReviewOnly(runtime) ? runtime : "claude-sdk";
}

export interface SideChatTurn {
  id: string;
  runtimeType?: RuntimeType;
  question: string;
  status: "running" | "done" | "cancelled" | "error";
  answer?: string;
  error?: string;
}

/** Separate from ChannelRecord: no queue, approvals, Hub token or writable session. */
export interface SideChat {
  id: string;
  parentSessionId: string;
  sourceMessageId: string;
  sourceTime: string;
  workspaceRoot: string;
  projectId?: string;
  worktreeBranch?: string;
  quote: string;
  draft: string;
  turns: SideChatTurn[];
  revision: number;
}

export type SideChatAction =
  | { action: "open"; messageId: string; selection?: string }
  | { action: "draft"; id: string; draft: string; revision: number }
  | { action: "ask"; id: string; question: string; revision: number }
  | { action: "wait"; id: string }
  | { action: "stop"; id: string; turnId: string };
