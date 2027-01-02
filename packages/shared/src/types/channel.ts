import { z } from "zod";
import { AntigravityOrchestratorSchema, type AntigravityOrchestrator } from "../antigravity-orchestrator.js";
import type { ExternalAgentName } from "./agent-history.js";
import type { CodeHostProviderId } from "./code-host.js";
import {
  ApprovalPolicySchema,
  InteractiveRuntimeTypeSchema,
  ReasoningEffortSchema,
  type ApprovalPolicy,
  type InteractiveRuntimeType,
  type ReasoningEffort,
  type RuntimeType,
} from "./bot.js";
import {
  FormationRoleSchema,
  FormationStatusSchema,
  FormationVerdictSchema,
  type FormationRole,
  type FormationStatus,
  type FormationVerdict,
} from "./formation.js";
import { FormationTemplateSchema, type FormationTemplate } from "./swarm-settings.js";
import {
  SubsessionProfileSchema,
  type SubsessionProfile,
} from "./subsession-routing.js";

export const RemoteExecutionModeSchema = z.enum(["local-proxy", "remote-cli"]);
export type RemoteExecutionMode = z.infer<typeof RemoteExecutionModeSchema>;

export const CreateBotSessionInputSchema = z.object({
  projectId: z.string().min(1).optional(),
  sourceChannelId: z.string().min(1).optional(),
  worktree: z.union([
    z.object({ branch: z.string().trim().min(1).max(160), initializeWith: z.string().uuid().optional() }),
    z.object({ path: z.string().min(1) }),
  ]).optional(),
  runtimeType: InteractiveRuntimeTypeSchema,
  remoteExecutionMode: RemoteExecutionModeSchema.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  parentSessionId: z.string().min(1).optional(),
  reuseEmpty: z.boolean().optional(),
  model: z.string().trim().max(120).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
});
export type CreateBotSessionInput = z.infer<typeof CreateBotSessionInputSchema>;
export const DispatchTaskSchema = CreateBotSessionInputSchema.pick({ model: true, reasoningEffort: true, approvalPolicy: true }).extend({
  title: z.string().trim().min(1).max(200), task: z.string().trim().min(1),
  runtimeType: CreateBotSessionInputSchema.shape.runtimeType.optional(), sessionId: z.string().min(1).optional(),
  workspaceRoot: z.string().optional(),
  profile: SubsessionProfileSchema.optional(),
  selectionReason: z.string().trim().max(300).optional(),
}).strict();
export interface SubsessionProgress { taskId?: string; activity: string; createdAt?: string; updatedAt: string; state: string }
export const UpdateSessionPermissionsInputSchema = z.object({ approvalPolicy: ApprovalPolicySchema });
export const UpdateSessionConfigInputSchema = z.object({
  runtimeType: InteractiveRuntimeTypeSchema.optional(),
  remoteExecutionMode: RemoteExecutionModeSchema.nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  orchestrator: AntigravityOrchestratorSchema.nullable().optional(),
  approvalPolicy: ApprovalPolicySchema.optional(),
});
export type UpdateSessionConfigInput = z.infer<typeof UpdateSessionConfigInputSchema>;

export const ChannelTypeSchema = z.enum(["dm", "group"]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export interface RuntimeContextUsage {
  tokens: number | null;
  /** Window declared by the recorded model tag, if available. */
  window: number | null;
  lastCompaction: { automatic: boolean; tokens: number | null } | null;
}

/** @deprecated Use `RuntimeContextUsage` instead. Kept as alias for backwards compatibility. */
export type ClaudeContextUsage = RuntimeContextUsage;

export const ProjectActionSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(64),
  command: z.string().trim().min(1).max(4096).regex(/^[^\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+$/),
  previewUrl: z.string().trim().max(2048).url().regex(/^https?:\/\//i).optional(),
}).strict();
export type ProjectAction = z.infer<typeof ProjectActionSchema>;
export type ProjectRun = {
  id: string; channelId: string; projectId: string; cwd: string; action: ProjectAction;
  initialization?: boolean;
  status: "pending" | "skipped" | "running" | "cancelling" | "cancelled" | "failed" | "succeeded";
  code?: number; error?: string;
};
export const ProjectRunRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), channelId: z.string(), projectId: z.string(), cwd: z.string(), action: ProjectActionSchema, initializationId: z.string().uuid().optional() }),
  z.object({ type: z.literal("skip"), id: z.string().uuid() }),
  z.object({ type: z.literal("cancel"), id: z.string().uuid() }),
  z.object({ type: z.literal("exit"), id: z.string().uuid(), code: z.number().int(), error: z.string().max(1024).optional() }),
]);
export type ProjectRunRequest = z.infer<typeof ProjectRunRequestSchema>;

export const ProjectPreferencesSchema = z.object({
  actions: z.array(ProjectActionSchema).max(24).refine(items => new Set(items.map(a => a.id)).size === items.length).optional(),
  initials: z.string().trim().max(2).optional(),
  color: z.enum(["teal", "amber", "rose", "green", "blue", "violet"]).optional(),
  hidden: z.boolean().optional(),
  botId: z.string().min(1).max(128).optional(),
  runtime: InteractiveRuntimeTypeSchema.optional(),
  directory: z.enum(["current", "new"]).optional(),
  // "bot" is a legacy value from when project sessions could be grouped by Bot; it now renders flat.
  sessionGrouping: z.enum(["bot", "flat", "worktree"]).optional(),
}).strict();
export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).max(100), preferences: ProjectPreferencesSchema,
}).strict();
export type ProjectPreferences = z.infer<typeof ProjectPreferencesSchema>;
export const ReorderDirectionSchema = z.enum(["up", "down"]);
export type ReorderDirection = z.infer<typeof ReorderDirectionSchema>;
export const ReorderInputSchema = z.object({
  id: z.string().min(1).max(128),
  direction: ReorderDirectionSchema,
}).strict();
export type ReorderInput = z.infer<typeof ReorderInputSchema>;
export const ReorderIdsSchema = z.object({
  ids: z.array(z.string().min(1).max(128)).max(500),
}).strict();
export type ReorderIds = z.infer<typeof ReorderIdsSchema>;

export interface ProjectRecord {
  id: string;
  name: string;
  root: string;
  hostId?: string | null;
  sortOrder?: number;
  preferences?: ProjectPreferences;
}

export const MessageSearchSchema = z.object({
  query: z.string().trim().min(1).max(128),
  channelId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  before: z.string().min(1).optional(),
  /** 默认包含已归档会话；显式传 false 才排除。 */
  includeArchived: z.boolean().optional(),
});
export type MessageSearch = z.infer<typeof MessageSearchSchema>;
export interface MessageHit {
  id: string;
  channelId: string;
  senderType: "user" | "bot";
  senderBotId: string | null;
  createdAt: string;
  snippet: string;
  archived?: boolean;
}

export interface ConversationSearchInput {
  queries: string[];
  sender?: "all" | "user" | "bot";
  includeArchived?: boolean;
  channelId?: string;
  projectId?: string;
  since?: string;
  until?: string;
  limit?: number;
}

export interface ConversationSearchHit {
  messageId: string;
  channelId: string;
  channelName: string;
  channelType: ChannelType;
  archived: boolean;
  projectId?: string;
  senderType: "user" | "bot";
  senderBotId: string | null;
  senderName: string;
  createdAt: string;
  snippet: string;
  score: number;
  matchedBy: Array<"fts" | "vector">;
  redacted: boolean;
}

export interface ConversationSearchResult {
  queries: string[];
  scope: "all_bots" | "own_channels";
  totalFound: number;
  hits: ConversationSearchHit[];
}

export interface GitChange {
  path: string;
  originalPath?: string;
  status: "M" | "U" | "A" | "D" | "R" | "C" | "!" | "conflict";
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
  stagedAdditions?: number;
  stagedDeletions?: number;
  unstagedAdditions?: number;
  unstagedDeletions?: number;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
  refs: string[];
}

export interface GitRefList {
  current: string;
  branches: string[];
  remoteBranches: string[];
  tags: string[];
}

export interface GitCompareResult {
  baseRef: string;
  headRef: string;
  ahead: number;
  behind: number;
  changes: GitChange[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface RegisteredWorktree {
  path: string;
  branch: string;
  main: boolean;
  current?: boolean;
  locked: boolean;
  missing: boolean;
  detached: boolean;
}

export interface GitWorkspace {
  directory: string;
  /** False when Git status is unavailable or the directory is not a repository. */
  hasGit?: boolean;
  /** True when the Git executable itself is missing from the host environment. */
  gitMissing?: boolean;
  mainWorktree?: boolean;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  baseBranch?: string;
  compareUrl?: string;
  /** Legacy GitHub-only repo slug ("owner/name"); undefined for non-GitHub remotes. */
  githubRepo?: string;
  /** Detected non-GitHub code host provider (e.g. `gitee`). */
  codeHostProvider?: CodeHostProviderId;
  /** "owner/name" slug on the detected code host. */
  codeHostRepo?: string;
  worktrees: { path: string; branch: string }[];
  registeredWorktrees?: RegisteredWorktree[];
  changes: GitChange[];
  totalAdditions?: number;
  totalDeletions?: number;
}

export interface ChannelRecord {
  projectId?: string;
  hostId?: string | null;
  worktreeBranch?: string;
  /** 若该 DM 主会话由某个群聊派发创建，则指向来源群聊 ID */
  sourceGroupId?: string;
  /** 联表填充的来源群聊名称，便于项目主会话顶部显示返回面包屑 */
  sourceGroupName?: string;
  /** 创建该会话的首个 dispatch ID */
  sourceDispatchId?: string;
  /** Group channels have no DM session settings. */
  busy?: boolean;
  id: string;
  type: ChannelType;
  name: string;
  masterBotId: string | null;
  memberBotIds: string[];
  workspaceRoot: string;
  maxHops: number;
  /** Direct chats use the channel ID as the application session ID. */
  session?: {
    runtimeType: RuntimeType;
    remoteExecutionMode?: RemoteExecutionMode;
    approvalPolicy: ApprovalPolicy;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    /** Effective model resolved identically to daemon execution (session override -> Bot default when same local runtime). */
    effectiveModel?: string;
    /** Effective reasoning effort resolved identically to daemon execution. */
    effectiveReasoningEffort?: ReasoningEffort;
    orchestrator?: AntigravityOrchestrator;
    primary: boolean;
    parentSessionId?: string;
    taskProgress?: SubsessionProgress;
    pendingTasks?: number;
    finishedPendingTasks?: number;
    busy: boolean;
    /** Active underlying runtime thread/session ID if already established for this channel. */
    externalSessionId?: string;
    externalSessionRuntime?: RuntimeType;
    externalSessionCwd?: string;
    /** Present when this session was resumed from an external Harness transcript. */
    linkedHistory?: {
      id: string;
      agent: ExternalAgentName;
      providerSessionId: string;
      linkedAt: string;
      /** External transcript message count captured at link time; undefined for legacy links. */
      cutoffMessageCount?: number;
    };
  };
  archived: boolean;
  /** ISO timestamp when the channel was archived; cleared on restore. */
  archivedAt?: string;
  /** ISO timestamp when the channel was pinned in sidebar; null/undefined when unpinned. */
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const CreateChannelInputSchema = z.object({
  type: ChannelTypeSchema,
  name: z.string().min(1).max(80),
  masterBotId: z.string().nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional().default([]),
  projectId: z.string().min(1).nullable().optional(),
  workspaceRoot: z.string().optional().default(""),
  maxHops: z.number().int().min(1).max(12).optional().default(4),
});
export type CreateChannelInput = z.infer<typeof CreateChannelInputSchema>;

export const UpdateChannelInputSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  masterBotId: z.string().nullable().optional(),
  memberBotIds: z.array(z.string().min(1)).optional(),
  projectId: z.string().min(1).nullable().optional(),
  workspaceRoot: z.string().optional(),
  maxHops: z.number().int().min(1).max(12).optional(),
  pinned: z.boolean().optional(),
});
export type UpdateChannelInput = z.infer<typeof UpdateChannelInputSchema>;

export interface ToolCallSnapshot {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "pending" | "running" | "completed" | "error";
  resultPreview?: string;
  /** Whether the runtime natively streams live output deltas for this tool call. */
  supportsLiveOutput?: boolean;
  /** Command exit code when reported by the runtime. */
  exitCode?: number | null;
  /** Command duration in milliseconds when reported by the runtime. */
  durationMs?: number | null;
  /** The native tool's actual patch, when available. Each line includes its diff marker. */
  filePatch?: { path: string; lines: string[]; kind: "create" | "update"; staged?: boolean };
  /** Offset in MessageRecord.thought when this tool call started, used for interleaved timeline rendering. */
  thoughtOffset?: number;
  /** Associated background task ID when this tool call spawns/runs a background task. */
  backgroundTaskId?: string;
  /** Lifecycle state of an associated background task. */
  backgroundState?: "running" | "completed" | "failed" | "stopped";
  /** Error or stop reason reported for an associated background task. */
  backgroundError?: string;
  /** Latest progress summary or active tool hint for an associated background task. */
  backgroundSummary?: string;
  /** Subagent/background task usage telemetry (tokens / tool uses / duration). */
  backgroundUsage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
  /** Parent tool call ID when this tool call was invoked inside a subagent. */
  parentCallId?: string;
}

export type SubsessionEventKind = "dispatched" | "reused" | "report" | "blocker";

export interface SubsessionTimelineBlock {
  type: "subsession";
  kind: SubsessionEventKind;
  sessionId: string;
  taskId?: string;
  title: string;
  runtimeType?: RuntimeType;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  profile?: SubsessionProfile;
  selectionReason?: string;
  routingNote?: string;
  state?: string;
  summary?: string;
  durationMs?: number;
}

export type BotDispatchEventKind = "sent" | "reply" | "failed";

export type BotDispatchSessionMode =
  | "inline"
  | "new_project_session"
  | "reused_project_session";

export type BotDispatchStatus =
  | "dispatched"
  | "running"
  | "waiting_approval"
  | "completed"
  | "error"
  | "timeout"
  | "cancelled";

export interface BotDispatchGitSummary {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface BotDispatchTimelineBlock {
  type: "bot_dispatch";
  kind: BotDispatchEventKind;
  dispatchId: string;
  fromBotId: string;
  targetBotId: string;
  waitReply: boolean;
  notifyOnComplete?: boolean;
  mirrorToChannel?: boolean;
  status?: BotDispatchStatus;
  /** 简洁任务标题（同项目主会话名称） */
  title?: string;
  /** 主 Bot 派发指令摘要（收起态 / 卡片副标题） */
  summary?: string;
  /** 主 Bot 派发指令完整预览（点击胶囊展开可见，限 2000 字符） */
  promptPreview?: string;
  /** 实际执行的项目主会话 ID（点击胶囊跳转的目标） */
  targetChannelId?: string;
  /** 项目主会话名称快照 */
  targetChannelName?: string;
  /** 会话创建/复用模式 */
  sessionMode?: BotDispatchSessionMode;
  /** 实际执行目录与 Worktree 分支 */
  workspaceRoot?: string;
  worktreeBranch?: string;
  /** 执行中实时活动摘要（如“正在运行 pnpm test”） */
  activity?: string;
  /** 冒泡到群聊的待审批数量 / 人类提问标志 */
  pendingApprovals?: number;
  needsHumanInput?: boolean;
  /** 遵循防刷屏契约提取的精炼交付摘要 */
  resultSummary?: string;
  /** 来源群聊 ID（用于项目主会话任务卡反向跳回群聊原消息） */
  sourceGroupId?: string;
  /** 群聊中派发消息 ID（配合 sourceGroupId 精准定位） */
  originMessageId?: string;
  /** 同步回群聊的结果回执消息 ID */
  groupReceiptMessageId?: string;
  /** 完成后附带的轻量 Git 变更统计 */
  gitSummary?: BotDispatchGitSummary;
  error?: string;
  durationMs?: number;
  targetMessageId?: string;
  itemId?: string;
  /** 可选：所属编队 ID / 角色 / 步骤（携带 formation 的派发填充，用于胶囊徽标展示） */
  formationId?: string;
  formationRole?: FormationRole;
  formationStep?: number;
}

export interface FormationMemberSummary {
  memberId: string;
  botId: string;
  role: FormationRole;
  step: number;
  status: string;
  runtimeType?: string;
  model?: string;
  worktreeBranch?: string;
  verdict?: string;
  round?: number;
  targetChannelId?: string;
  workspaceRoot?: string;
  summary?: string;
}

export interface FormationTimelineBlock {
  type: "formation";
  formationId: string;
  template: FormationTemplate;
  title?: string;
  status: FormationStatus;
  members: FormationMemberSummary[];
  winnerMemberId?: string;
  itemId?: string;
  goal?: string;
  mergeRef?: string;
  maxReviewRounds?: number;
  blockedBy?: string;
}

export interface BotDispatchDetail {
  id: string;
  channelId: string;
  fromBotId: string;
  targetBotId: string;
  originMessageId: string | null;
  targetMessageId: string | null;
  targetChannelId: string | null;
  targetChannelName?: string;
  sessionMode: BotDispatchSessionMode;
  workspaceRoot: string;
  worktreeBranch?: string;
  expectedWrite: boolean;
  taskTitle: string;
  promptText: string;
  resultSummary: string;
  itemId?: string;
  groupReceiptMessageId?: string;
  status: BotDispatchStatus;
  activity?: string;
  pendingApprovals: number;
  needsHumanInput: boolean;
  gitSummary?: BotDispatchGitSummary;
  error?: string;
  startedAtMs: number;
  finishedAtMs?: number;
  durationMs?: number;
}

export interface GroupDigestDecision {
  summary: string;
  messageId?: string;
  decidedAt?: string;
}

export interface GroupDigestMilestone {
  title: string;
  botId?: string;
  sessionId?: string;
  branch?: string;
  outcome: string;
}

export interface GroupContextDigest {
  channelId: string;
  epoch: number;
  currentGoal: string;
  decisions: GroupDigestDecision[];
  milestones: GroupDigestMilestone[];
  openQuestions: string[];
  digestMarkdown: string;
  coveredUntilMessageId: string | null;
  coveredMessageCount: number;
  tokenEstimate: number;
  updatedBy: "system" | "user";
  updatedAt: string;
}

export interface GroupEpochArchive {
  id: string;
  channelId: string;
  epoch: number;
  title: string;
  summaryMarkdown: string;
  fromMessageId: string | null;
  toMessageId: string | null;
  dividerMessageId: string | null;
  triggerReason: "auto_watermark" | "manual_milestone" | "project_switch";
  createdAt: string;
}

export interface GroupMilestoneTimelineBlock {
  type: "group_milestone";
  epochId: string;
  epoch: number;
  title: string;
  summary: string;
  archivedMessageCount: number;
  triggerReason: "auto_watermark" | "manual_milestone" | "project_switch";
  createdAt: string;
}

export type CompactionBlock = { type: "compaction"; before?: number; after?: number };

export interface TokenUsage {
  /** Input includes cache reads and writes. Output includes reasoning. */
  input: number;
  output: number;
  cached: number | null;
  /** Cache creation / write tokens when reported separately by the runtime. */
  cacheWrite?: number | null;
  /** Upstream-reported official cost in USD when provided by the runtime. */
  costUsd?: number | null;
  model?: string;
}

export type CostCurrency = "CNY" | "USD";
export type CostSource = "reported" | "catalog" | "builtin" | "unknown";

export type UsageScope = "all" | "internal" | "external";

export interface UsageRow extends TokenUsage {
  botId: string;
  channelId: string;
  runtime: string;
  model: string;
  at: string;
  records: number;
  /** Computed official cost in USD (null when official pricing is unavailable). */
  costUsd?: number | null;
  costSource?: CostSource;
  /** Data source: "haoagent" for internal token_usage rows, or external CLI source name. */
  source?: string;
  /** Normalized project key (lowercase forward-slash cwd). */
  projectKey?: string;
  /** Resolved project display name (matched project name, cwd basename, or raw remote path). */
  projectName?: string;
  /** Raw cwd when available. */
  cwd?: string;
  /** Origin bucket distinguishing haoAgent internal sessions from external CLI logs. */
  origin?: "internal" | "external";
  /** Optional metadata (e.g. "fold" or "ledger" for DSH daily aggregated rows). */
  meta?: string;
}

export interface UsageProjectFacet {
  key: string;
  name: string;
}

export interface UsageFacets {
  bots: string[];
  models: string[];
  sources?: string[];
  projects?: UsageProjectFacet[];
}

export interface ExternalUsageScanSourceStatus {
  records: number;
  sessions: number;
  files: number;
  reused: number;
  failed: number;
  torn?: number;
  error?: string;
}

export interface ExternalUsageScanStatus {
  scanning: boolean;
  lastScannedAt: string | null;
  lastDurationMs: number | null;
  error: string | null;
  sources: Record<string, ExternalUsageScanSourceStatus>;
}

export interface UsageSessionCounts {
  /** Distinct internal haoAgent channel IDs in the filtered time range. */
  internal: number;
  /** Distinct external CLI session IDs (excluding synthetic daily aggregates like "dsh:daily"). */
  external: number;
  /** Distinct data sources present in the filtered rows. */
  sources: number;
  /** True when external rows include synthetic daily aggregates (e.g. DSH) excluded from the session count. */
  hasDailyAggregates?: boolean;
}

export interface UsageResponse {
  rows: UsageRow[];
  details: UsageRow[];
  usdToCnyRate?: number;
  facets?: UsageFacets;
  total?: number;
  externalScan?: ExternalUsageScanStatus;
  sessionCounts?: UsageSessionCounts;
}

export interface ModelCostBreakdown {
  model: string;
  runtime: string;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
  costUsd: number | null;
  costSource: CostSource;
}

export interface ChannelSessionStats {
  channelId: string;
  /** Accumulated active turn execution duration in ms (excluding approval waits). */
  totalDurationMs: number;
  /** Effective start epoch ms for an in-flight turn (shifted forward by completed pause time), or null if idle. */
  activeTurnStartedAtMs: number | null;
  /** True when the in-flight turn is currently paused waiting on user approval. */
  activeTurnPaused: boolean;
  /** Average Time-To-First-Token in ms across recorded turns/steps. */
  avgTtftMs: number | null;
  /** Weighted output generation speed in tokens per second. */
  outputTps: number | null;
  /** Accumulated model generation duration across recorded turns/steps (ms). */
  genMs: number;
  /** Accumulated tool execution duration (derived from totalDurationMs - genMs, ms). */
  toolMs: number;
  /** Accumulated human approval wait time excluded from totalDurationMs (ms). */
  approvalWaitMs: number;
  /** Total accumulated input tokens across the session. */
  totalInputTokens: number;
  /** Total accumulated output tokens across the session. */
  totalOutputTokens: number;
  /** Total cache-read tokens across records that reported cache, or null. */
  totalCachedTokens: number | null;
  /** Cache hit ratio (0..1) computed over records that reported cache. */
  cacheHitRate: number | null;
  /** Total official cost in USD (null if no records could be priced). */
  totalCostUsd: number | null;
  /** True when at least one usage record could not be matched to official pricing. */
  hasUnpricedModels: boolean;
  /** Distinct model names in this session with unknown official pricing. */
  unpricedModels: string[];
  /** Current USD -> CNY conversion rate. */
  usdToCnyRate: number;
  /** Per-model usage & official cost breakdown. */
  byModel: ModelCostBreakdown[];
  /** Number of usage records stored for this channel. */
  usageRecords: number;
}

export interface SteeringTimelineBlock {
  type: "steering";
  id: string;
  content: string;
  attachments?: AttachmentRecord[];
  createdAt: string;
}

export type ContextInjectionSectionKind =
  | "base_rules"
  | "task_progress"
  | "browser_rules"
  | "persona"
  | "workspace"
  | "session_role"
  | "mcp_config"
  | "remote_env"
  | "hot_reload"
  | "memory"
  | "work_items"
  | "other_channels"
  | "history_context"
  | "references"
  | "revisions";

export type ContextInjectionDelivery =
  | "native_system"
  | "prompt_prefix"
  | "mixed";

export interface ContextInjectionSection {
  /** Machine-readable category for localization and icons. */
  kind: ContextInjectionSectionKind;
  /** Optional subtitle or context detail (e.g. bot name, channel name). */
  title?: string;
  /** Whether this section belongs to the stable session prefix or turn-specific dynamic context. */
  layer: "static" | "dynamic";
  /** Optional item count (e.g. recalled memory units, open work items, other channels). */
  count?: number;
  /** Full character count of the injected text before any UI storage truncation. */
  chars: number;
  /** Estimated token count for this section. */
  estimatedTokens: number;
  /** Injected text content shown when the user expands this section. */
  content: string;
  /** True when `content` was bounded for persistence/UI payload safety. */
  truncated?: boolean;
}

export interface ContextInjectionTimelineBlock {
  type: "context_injection";
  /** "initial" when establishing a fresh/reset session context; "delta" for turn-specific dynamic injections on resumed sessions. */
  mode: "initial" | "delta";
  /** How the prompt context was delivered to the runtime adapter. */
  delivery: ContextInjectionDelivery;
  /** Total estimated tokens across all sections in this block. */
  totalTokens: number;
  /** Total character count across all sections in this block. */
  totalChars: number;
  /** Ordered list of injected sections for this turn. */
  sections: ContextInjectionSection[];
}

export type MessageTimelineBlock =
  | ContextInjectionTimelineBlock
  | CompactionBlock
  | { type: "plan"; steps: Array<{ title: string; status: string }> }
  | { type: "thought"; text: string }
  | { type: "text"; text: string }
  | { type: "tool"; callId: string }
  | SteeringTimelineBlock
  | SubsessionTimelineBlock
  | BotDispatchTimelineBlock
  | FormationTimelineBlock
  | GroupMilestoneTimelineBlock;

export interface AttachmentRecord {
  type: "image" | "file";
  path: string;
  name?: string;
  mimeType?: string;
  size?: number;
  /**
   * 为 `"workspace"` 时表示 `path` 相对于当前频道绑定的工作区根目录（直连原文件，不复制到 artifacts/）；
   * 省略时表示位于 botDir / groupDir 下的附件或快照。
   */
  scope?: "workspace";
}

export type MessageStatus = "queued" | "streaming" | "done" | "cancelled" | "error" | "blocked";
export type SenderType = "user" | "bot" | "system";
export type GatewaySource = "desktop" | "mobile" | "feishu" | "telegram" | "wechat" | "api";

const GroupReplyInputSchema = z.object({
  mode: z.enum(["parallel", "sequential"]),
  order: z.array(z.string()).optional(),
});
export type GroupReplyInput = z.infer<typeof GroupReplyInputSchema>;

export type RuntimeNoticeKind =
  | "upstream_retry"
  | "stall_model"
  | "stall_tool"
  | "thinking"
  | "compacting"
  | "background_wait";

export interface RuntimeNoticeMeta {
  kind: RuntimeNoticeKind;
  /** ISO timestamp when waiting / silence began, used for live elapsed display. */
  sinceAt?: string;
  /** Short label of the currently running tool when kind === "stall_tool". */
  toolName?: string;
  /** Number of active background tasks when kind === "background_wait". */
  backgroundTaskCount?: number;
}

export interface MessageRevisionPatch {
  originalMarkdown: string;
  revisedMarkdown: string;
  originalText: string;
  revisedText: string;
  prefixContext: string;
  suffixContext: string;
}

export interface MessageRevisionRecord {
  id: string;
  messageId: string;
  channelId: string;
  selectedText: string;
  userInstruction: string;
  assistantNote: string;
  patches: MessageRevisionPatch[];
  status: "applied" | "reverted";
  syncedToRuntime: boolean;
  createdAt: string;
  revertedAt?: string;
}

export const ReviseMessageInputSchema = z.object({
  selectedText: z.string().trim().min(1).max(4000),
  prefixContext: z.string().max(400).optional().default(""),
  suffixContext: z.string().max(400).optional().default(""),
  instruction: z.string().trim().min(1).max(4000),
});
export type ReviseMessageInput = z.infer<typeof ReviseMessageInputSchema>;

export interface ReviseMessageResult {
  mode: "revise" | "answer";
  reply: string;
  message: MessageRecord;
  revision?: MessageRevisionRecord;
}

export interface MessageErrorInfo {
  /** Stable error code rendered in the UI with locale-specific copy. */
  code: string;
  /** Structured params substituted into the localized error template. */
  params?: Record<string, string | number | boolean>;
  /** Raw upstream/runtime detail appended verbatim (may be English or technical text). */
  detail?: string;
}

export interface MessageRecord {
  /** Live upstream status, available while the runtime is waiting or retrying. */
  runtimeNotice?: string;
  /** Optional structured metadata for runtimeNotice (stall detection / tool vs model waiting). */
  runtimeNoticeMeta?: RuntimeNoticeMeta;
  /** Structured error for failed turns, rendered by web-ui in the current language. */
  error?: MessageErrorInfo;
  id: string;
  channelId: string;
  traceId: string;
  parentMessageId: string | null;
  senderType: SenderType;
  senderBotId: string | null;
  targetBotId: string | null;
  hopDepth: number;
  groupReplyMode?: GroupReplyInput["mode"];
  content: string;
  thought: string;
  toolCalls: ToolCallSnapshot[];
  /** Chronological timeline of thought, text, and tool call blocks emitted during the turn. */
  blocks?: MessageTimelineBlock[];
  /** Inline revisions applied to (or reverted from) this message. */
  revisions?: MessageRevisionRecord[];
  attachments: AttachmentRecord[];
  status: MessageStatus;
  sourceGateway: GatewaySource;
  createdAt: string;
  updatedAt: string;
}

export interface QueuedMessageRecord {
  id: string;
  channelId: string;
  content: string;
  mentions?: string[];
  groupReply?: GroupReplyInput;
  attachments: AttachmentRecord[];
  sourceGateway?: GatewaySource;
  createdAt: string;
}

export const SendMessageInputSchema = z.object({
  content: z.string().min(1),
  mentions: z.array(z.string()).optional(),
  groupReply: GroupReplyInputSchema.optional(),
  attachments: z
    .array(
      z.object({
        type: z.enum(["image", "file"]),
        path: z.string().min(1),
        name: z.string().optional(),
        mimeType: z.string().optional(),
        size: z.number().int().nonnegative().optional(),
        scope: z.literal("workspace").optional(),
      })
    )
    .optional()
    .default([]),
  sourceGateway: z.enum(["desktop", "mobile", "feishu", "telegram", "wechat", "api"]).optional().default("desktop"),
  mode: z.enum(["normal", "queue", "steer"]).optional().default("normal"),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;
