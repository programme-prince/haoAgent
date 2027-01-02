import type { ChannelRecord, FormationTimelineBlock, MessageRecord, MessageTimelineBlock, QueuedMessageRecord, RuntimeNoticeMeta, ToolCallSnapshot } from "./channel.js";
import type { BotConfig, InteractiveRuntimeType, ReasoningEffort, RuntimeType } from "./bot.js";
import type { RuntimeCapabilities } from "../runtime-capabilities.js";
import type { WorkItemComment, WorkItemRecord } from "./item.js";
import type { OfferRecord } from "./offer.js";
import type { AutomationRecord, AutomationRunRecord } from "./automation.js";
import type { NotificationRecord } from "./notification.js";

import type {
  TerminalBotOperationRequest,
  TerminalControlOwner,
  TerminalGrantRecord,
} from "./terminal.js";
import type {
  BrowserAgentOpRequest,
  BrowserControlOwner,
  BrowserCursorEvent,
  BrowserTabDescriptor,
} from "./browser.js";

export type ApprovalActionType =
  | "command"
  | "file_write"
  | "mcp_tool"
  | "human_input"
  | "private_memory"
  | "terminal_access"
  | "browser_human_takeover"
  | "browser_security_guard"
  | "browser_download_guard"
  | "other";
export type ApprovalStatus = "pending" | "allowed" | "denied" | "expired";

export interface ApprovalRecord {
  id: string;
  traceId: string;
  channelId: string;
  botId: string;
  /** 若该审批发生在群聊派发的项目主会话中，记录冒泡目标群聊与派活 ID */
  originGroupChannelId?: string;
  dispatchId?: string;
  actionType: ApprovalActionType;
  summary: string;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
  decidedBy: string;
  decisionNote: string;
  createdAt: string;
  decidedAt: string;
}

export type RuntimeActivityPhase = "thinking" | "compacting" | "background_wait";

export type BackgroundTaskState =
  | "started"
  | "progress"
  | "completed"
  | "failed"
  | "stopped";

export interface BackgroundTaskUsage {
  totalTokens: number;
  toolUses: number;
  durationMs: number;
}

export interface BackgroundTaskSnapshot {
  taskId: string;
  runId?: string;
  toolUseId?: string;
  state: BackgroundTaskState;
  description: string;
  taskType?: string;
  subagentType?: string;
  parentTaskId?: string;
  spawnDepth?: number;
  lastToolName?: string;
  summary?: string;
  error?: string;
  reason?: string;
  outputFile?: string;
  durationMs?: number;
  usage?: BackgroundTaskUsage;
}

export type ToolOutputStatus = "running" | "completed" | "error" | "cancelled";

export interface ToolOutputSnapshot {
  channelId: string;
  messageId: string;
  traceId: string;
  botId: string;
  callId: string;
  toolName: string;
  command: string;
  cwd?: string;
  status: ToolOutputStatus;
  exitCode?: number | null;
  /** Bounded live output currently held in daemon memory (never persisted to DB/memory). */
  output: string;
  /** Characters trimmed from the head due to buffer cap. */
  droppedChars: number;
  /** Total characters received since command start. */
  totalChars: number;
  /** Monotonic batch sequence number for WS/HTTP deduplication. */
  seq: number;
  /** True when output came from real live streaming deltas (not preview fallback). */
  live: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export type RuntimeEvent =
  | import("./channel.js").CompactionBlock
  | {
      type: "usage";
      usage: import("./channel.js").TokenUsage;
      key?: string;
      /**
       * Provisional per-request usage streamed mid-turn. The host shows it while the turn
       * runs and replaces it with the authoritative roll-up reported at turn end.
       */
      live?: boolean;
      /**
       * True when this usage event is a turn-level aggregate across multiple model
       * requests (so >200K long-context pricing tiers must not be applied per-row blindly).
       */
      aggregated?: boolean;
      /**
       * Completed requests from this turn only. The same id replaces a prior sample.
       * Only paired output and generation time may contribute to TPS. A missing
       * duration or a turn-only bill still counts towards usage and cost.
       */
      requests?: Array<{ id: string; usage: import("./channel.js").TokenUsage; genMs?: number }>;
    }
  | { type: "runtime_notice"; message: string; meta?: RuntimeNoticeMeta }
  | { type: "runtime_activity"; phase?: RuntimeActivityPhase; message?: string }
  | { type: "task_update"; task: BackgroundTaskSnapshot; activeCount?: number }
  | { type: "session_ready"; externalSessionId: string }
  | { type: "text_delta"; text: string }
  | { type: "thought_delta"; text: string }
  | { type: "plan_update"; steps: Array<{ title: string; status: string }> }
  | { type: "tool_call"; toolCall: ToolCallSnapshot }
  | { type: "tool_output"; callId: string; delta: string; stream?: "stdout" | "stderr" | "combined" }
  | {
      type: "approval_request";
      approvalId: string;
      signal?: AbortSignal;
      actionType: ApprovalActionType;
      summary: string;
      detail: Record<string, unknown>;
    }
  | { type: "pty_data"; chunk: string }
  | {
      type: "turn_complete";
      stopReason: "end_turn" | "cancelled" | "max_tokens" | "error";
      nativeStopReason?: string;
      nativeTurns?: number;
      finalText: string;
    }
  | {
      type: "error";
      code: string;
      message: string;
      /** Structured parameters used to localize the error in the UI. */
      params?: Record<string, string | number | boolean>;
    };

export interface RuntimeReasoningEffortOption {
  /** Native effort/mode value sent to the runtime (e.g. `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`). */
  id: ReasoningEffort;
  /** Optional upstream display label when reported by the runtime. */
  label?: string;
  /** Optional upstream description (e.g. Codex `Keep working on long-running tasks`). */
  description?: string;
}

export interface RuntimeModelOption {
  id: string;
  label: string;
  description?: string;
  descriptionCode?: string;
  descriptionParams?: Record<string, string | number>;
  isDefault?: boolean;
  /** Upstream provider/aggregator that actually serves the model (e.g. `opencode`, `deepseek`, `openrouter`). */
  providerId?: string;
  /** Human-readable provider name used to disambiguate same-named models across providers. */
  providerLabel?: string;
  /**
   * Native reasoning modes supported by this model in display order.
   * `[]` means the model explicitly does not support configurable reasoning effort;
   * `undefined` means the runtime did not report per-model reasoning capability.
   */
  reasoningEfforts?: ReasoningEffort[];
  /** Exact CLI IDs for folded Antigravity effort variants. */
  antigravityVariants?: Record<string, string>;
  /** Optional rich per-effort metadata (labels/descriptions) corresponding to `reasoningEfforts`. */
  reasoningEffortOptions?: RuntimeReasoningEffortOption[];
  defaultReasoningEffort?: ReasoningEffort;
  /** Context window in tokens when reported by the runtime/catalog. */
  contextWindow?: number;
  /** True when the runtime/catalog marks this model as free to call. */
  isFree?: boolean;
  /** Compact price summary from runtime metadata (e.g. `$0.5/$1.5` per 1M tokens). */
  costLabel?: string;
  /** Upstream-declared successor model ID when an adapter reports an upgrade path. */
  upgradeTarget?: string;
}

export type RuntimeAuthStatus =
  | "authenticated"
  | "configured"
  | "free"
  | "unauthenticated"
  | "unknown";

export interface RuntimeHealthInfo {
  automaticApproval?: { available: boolean; reason?: string };
  backgroundTasksSupport?: { available: boolean; reason?: string; version?: string };
  type: RuntimeType;
  available: boolean;
  displayName?: string;
  description?: string;
  version?: string;
  latestVersion?: string;
  hasUpdate?: boolean;
  canInstall?: boolean;
  canUpdate?: boolean;
  canLogin?: boolean;
  loginPreferTerminal?: boolean;
  authStatus?: RuntimeAuthStatus;
  authLabel?: string;
  /** Structured locale key for `authLabel`; the UI renders this before the legacy string. */
  authLabelCode?: string;
  authLabelParams?: Record<string, string | number>;
  authDetail?: string;
  /** Structured locale key for `authDetail`, with optional substitutions. */
  authDetailCode?: string;
  authDetailParams?: Record<string, string | number>;
  /** Optional structured suffix locale key appended to `authDetail` (e.g. built-in free models). */
  authDetailSuffixCode?: string;
  binaryPath?: string;
  hint?: string;
  hintCode?: string;
  hintParams?: Record<string, string | number>;
  installCommand?: string;
  updateCommand?: string;
  loginCommand?: string;
  docsUrl?: string;
  isDebug?: boolean;
  capabilities?: RuntimeCapabilities;
  models?: RuntimeModelOption[];
}

export interface BootRuntimeProgressItem {
  type: InteractiveRuntimeType;
  status: "pending" | "checking" | "available" | "unavailable";
  version?: string;
  /** Reuses RuntimeHealthInfo.authStatus instead of inventing a separate boolean. */
  authStatus?: RuntimeAuthStatus;
  elapsedMs?: number;
}

export interface BootStatusSummary {
  total: number;
  completed: number;
  available: number;
}

export interface BootStatusResponse {
  startedAt: number;
  daemonReady: true;
  runtimesWarmupStatus: "idle" | "running" | "done";
  runtimes: BootRuntimeProgressItem[];
  summary: BootStatusSummary;
}

export type WsServerEvent =
  | { type: "message.runtime_notice"; messageId: string; notice?: string; meta?: RuntimeNoticeMeta }
  | { type: "message.created"; message: MessageRecord }
  | { type: "message.delta"; messageId: string; botId: string; delta: string }
  | { type: "message.thought"; messageId: string; botId: string; delta: string }
  | { type: "message.tool"; messageId: string; botId: string; toolCall: ToolCallSnapshot }
  | {
      type: "message.tool_output";
      messageId: string;
      botId: string;
      callId: string;
      delta: string;
      seq: number;
      totalChars: number;
      droppedChars: number;
    }
  | { type: "message.block"; messageId: string; botId: string; block: MessageTimelineBlock }
  | { type: "message.done"; messageId: string; finishedAt?: string; status: MessageRecord["status"]; finalContent?: string; blocks?: MessageTimelineBlock[]; error?: import("./channel.js").MessageErrorInfo; reason?: "completed" | "aborted" | "error" | "reset"; dispatchId?: string }
  | { type: "message.suppressed"; messageId: string; botId: string; reason: string }
  | { type: "message.updated"; message: MessageRecord }
  | { type: "bot.status"; botId: string; status: "idle" | "busy"; activeChannelId?: string }
  | { type: "bot.updated"; bot: BotConfig }
  | { type: "session.busy"; busy: boolean; reason?: "completed" | "aborted" | "error" | "reset" }
  | { type: "channel.created"; channel: ChannelRecord }
  | { type: "channel.updated"; channel: ChannelRecord }
  | { type: "channel.stats_updated"; stats: import("./channel.js").ChannelSessionStats }
  | {
      type: "dispatch.progress";
      dispatchId: string;
      originMessageId?: string;
      targetChannelId: string;
      targetBotId: string;
      status: import("./channel.js").BotDispatchStatus;
      activity?: string;
      pendingApprovals?: number;
      needsHumanInput?: boolean;
    }
  | {
      type: "group.digest.updated";
      channelId: string;
      digest: import("./channel.js").GroupContextDigest;
    }
  | { type: "queue.updated"; queue: QueuedMessageRecord[] }
  | { type: "approval.requested"; approval: ApprovalRecord }
  | { type: "approval.resolved"; approvalId: string; status: ApprovalStatus; decidedBy: string; decisionNote?: string }
  | { type: "item.created"; item: WorkItemRecord }
  | { type: "item.updated"; item: WorkItemRecord }
  | { type: "item.commented"; itemId: string; comment: WorkItemComment }
  | { type: "offer.created"; offer: OfferRecord }
  | { type: "offer.resolved"; offer: OfferRecord }
  | { type: "automation.updated"; automation: AutomationRecord }
  | { type: "formation.updated"; formation: FormationTimelineBlock }
  | { type: "automation.triggered"; automationId: string; run: AutomationRunRecord }
  | { type: "notification.created"; notification: NotificationRecord }
  | { type: "notification.updated"; notification: NotificationRecord }
  | { type: "notification.read_all"; channelId?: string; readAt: string }
  | { type: "notification.cleared" }
  | { type: "terminal.grants_updated"; terminalId: string; grants: TerminalGrantRecord[] }
  | { type: "terminal.op_requested"; op: TerminalBotOperationRequest }
  | { type: "terminal.control_updated"; terminalId: string; controlOwner: TerminalControlOwner; updatedBy: string }
  | { type: "browser.op_requested"; op: BrowserAgentOpRequest }
  | { type: "browser.op_fallback_requested"; op: BrowserAgentOpRequest }
  | { type: "browser.tabs_updated"; channelId: string; tabs: BrowserTabDescriptor[] }
  | { type: "browser.control_updated"; tabId: string; controlOwner: BrowserControlOwner; updatedBy: string }
  | { type: "browser.cursor_event"; cursor: BrowserCursorEvent }
  | { type: "accounts.updated"; provider?: import("./ai-accounts.js").AiAccountProvider; activeAccountId?: string | null; reason?: string }
  | { type: "runtimes.updated"; reason?: "warmup" | "revalidated" | "updates" | "refresh" | "account-switch"; types?: RuntimeType[] }
  | {
      type: "boot.progress";
      runtimesWarmupStatus: "running" | "done";
      runtime?: BootRuntimeProgressItem;
      summary: BootStatusSummary;
    }
  | { type: "skill_candidate.updated"; candidate: import("./after-turn.js").SkillCandidateRecord }
  | { type: "workspace.files_changed"; paths: string[]; dirs: string[]; truncated?: boolean; source: "watch" }
  | {
      type: "workspace.file_open_requested";
      action: "open" | "diff" | "changed";
      path?: string;
      line?: number;
      column?: number;
      focus: boolean;
    };

export interface WsServerEnvelope {
  seq: number;
  timestamp: string;
  channelId: string;
  traceId: string;
  event: WsServerEvent;
}

export type WsClientMessage =
  | { type: "subscribe"; channelIds: string[]; globalEvents?: string[] }
  | { type: "ping" };
