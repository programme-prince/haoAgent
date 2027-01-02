import { WindowOccupancy } from "./core/window-occupancy.js";
import { WsBroadcastHub, type WsBroadcastMetrics } from "./core/ws-broadcast.js";
import { DaemonHttpGuard } from "./core/http-guard.js";
import { DaemonMemoryMonitor } from "./core/memory-monitor.js";
import {
  DesktopMetricsBridge,
  SystemMetricsCollector,
  isLoopbackRemoteAddress,
} from "./core/system-metrics.js";
import {
  evaluateChannelFileAccess,
  hasProtectedWorkspaceSegment,
  isStrictlyInsideDirectory,
  type ChannelFileReadonlyReason,
} from "./workspace-readonly.js";
import { localRequest, SshGateway } from "./core/ssh/ssh-gateway.js";
import { LOCAL_HISTORY_AGENTS, type AgentHistoryScope } from "@haoagent/shared";
import { AgentHistoryError, AgentHistoryService } from "./agent-history/service.js";
import { SshError } from "./core/ssh/ssh-errors.js";
import {
  applyRemoteFileTreeAction,
  applyRemoteFileTreeBatchAction,
  assertRemoteParentWithinRoot,
  assertRemotePathWithinRoot,
  buildRemoteFileTree,
  createRemoteWorkspaceFs,
  createLocalWorkspaceFs,
  resolveSafeRemotePath,
} from "./core/workspace-fs.js";
import { listWorkspaceFiles } from "./core/workspace-file-list.js";
import { checkWorkspacePathsExist } from "./core/workspace-paths-exist.js";
import { WorkspaceWatcherManager } from "./core/workspace-watcher.js";
import { searchWorkspaceFiles, WorkspaceSearchError, type WorkspaceSearchErrorCode } from "./core/workspace-file-search.js";
import {
  remoteAddWorktree,
  remoteGitCommit,
  remoteGitCompare,
  remoteGitDiff,
  remoteGitDiscard,
  remoteGitLog,
  remoteGitRefs,
  remoteGitStage,
  remoteGitSuggestCommitMessage,
  remoteGitSync,
  remoteGitUnstage,
  remoteGitWorkspace,
  remoteRemoveWorktree,
} from "./core/ssh/ssh-git.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AI_ACCOUNT_PROVIDERS,
  AiAccountProviderSchema,
  AnswerWorkItemInputSchema,
  BatchPrivatizeInputSchema,
  CelebrateTokenMilestoneInputSchema,
  CloseWorkItemInputSchema,
  CodedError,
  CommentWorkItemInputSchema,
  CreateAutomationInputSchema,
  expandHomePath,
  formatMessage,
  CreateBotInputSchema,
  CreateBotSessionInputSchema,
  CreateCandidateInputSchema,
  DeleteSelectedMemoryInputSchema,
  DispatchTaskSchema,
  EditFactInputSchema,
  GrantPrivateMemoryInputSchema,
  ResolveCandidateInputSchema,
  RevokePrivacyGrantsInputSchema,
  SaveExperienceInputSchema,
  SaveFactInputSchema,
  SearchMemoriesInputSchema,
  SetFactPrivacyInputSchema,
  UpdateFactQualityInputSchema,
  USER_MEMORY_SCOPE,
  botMemoryScope,
  UpdateSessionConfigInputSchema,
  UpdateSessionPermissionsInputSchema,
  CreateChannelInputSchema,
  CreateGlobalMcpInputSchema,
  CreateWorkItemInputSchema,
  DecideOfferInputSchema,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getModelReasoningEfforts,
  sideChatEngine,
  sortReasoningEfforts,
  getBotDir,
  getBotWorkspaceDir,
  getDataDir,
  getGroupDir,
  GROUP_SCAFFOLD_FILES,
  getGroupsDir,
  getGroupWorkspaceDir,
  INTERACTIVE_RUNTIME_TYPES,
  isAntigravityOrchestrator,
  isInteractiveRuntimeType,
  RuntimeTypeSchema,
  ReviseMessageInputSchema,
  SearchMemoryInputSchema,
  MessageSearchSchema,
  remoteProjectRoot,
  ReorderIdsSchema,
  ReorderInputSchema,
  UpdateProjectSchema,
  ProjectRunRequestSchema,
  readUserQuestions,
  NO_REPLY_TOKEN,
  SendMessageInputSchema,
  UpdateAppSettingsInputSchema,
  UpdateAutomationInputSchema,
  UpdateBotInputSchema,
  UpdateChannelInputSchema,
  UpdateGlobalMcpInputSchema,
  UpdateWorkItemInputSchema,
  WorkspaceFileListQuerySchema,
  WorkspaceFileSearchRequestSchema,
  WorkspacePathsExistRequestSchema,
  type WorkspaceFileSearchResult,
  type AiAccountProvider,
  type AiAccountsSnapshot,
  type AiProviderAccountGroup,
  type AttachmentRecord,
  type BootRuntimeProgressItem,
  type BootStatusResponse,
  type BootStatusSummary,
  type BotFileNode,
  type ChannelRecord,
  type OfferStatus,
  type DecideOfferInput,
  type ImOfferDecisionEvent,
  type ImOfferDecisionResult,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
  type RuntimeType,
  type TerminalControlOwner,
  type TerminalDescriptor,
  type BrowserAgentOpResult,
  type BrowserControlOwner,
  type BrowserTabDescriptor,
  type TerminalPermissionSet,
  type WorkItemStatus,
  type ResolvedUiLocale,
  type SharedMessageKey,
  buildGitAiAuthorTrailer,
  resolveUiLocale,
  type GitWorkspace,
  type WsClientMessage,
} from "@haoagent/shared";
import { HubMcpHandler, HubTokenRegistry, type McpJsonRpcRequest } from "@haoagent/hub-mcp";
import { BotMemoryStore, MemoryFileWatcher } from "@haoagent/memory";
import {
  AuthDetailCodes,
  AuthLabelCodes,
  getRuntimeQueueAggregateMetrics,
  launchDshDesktopApp,
  readAntigravitySubagentTrace,
  RuntimeManager,
} from "@haoagent/runtime";
import { ApprovalHub } from "./core/approval-hub.js";
import { AiAccountStore } from "./core/ai-account-store.js";
import { startAiAccountWatcher } from "./core/ai-account-watcher.js";
import type { AntigravityCredentialBackend } from "./core/antigravity-credential-bridge.js";
import type { TerminalAuthStore } from "./core/terminal-auth-store.js";
import type { BrowserControlStore } from "./core/browser-control-store.js";
import { AutomationEngine } from "./core/automation-engine.js";
import { BotRegistry, copyWorkspaceFiles } from "./core/bot-registry.js";
import { pruneOrphanUploads } from "./upload-gc.js";
import { CollabEngine, AUTO_ARCHIVE_SWEEP_INTERVAL_MS } from "./core/collab-engine.js";
import type { TurnEmbedder } from "./core/conversation-search.js";
import { DaemonEventBus } from "./core/event-bus.js";
import { applyFileTreeAction, applyFileTreeBatchAction } from "./core/file-tree-actions.js";
import { getTokenMilestones, markTokenMilestoneCelebrated } from "./core/usage-milestones.js";
import { isRoutingGroupModel, ModelPricingService } from "./core/model-pricing.js";
import { isUsageRecordAggregated, mergeCostSource } from "./core/session-stats.js";
import { MagpieUsageResolver } from "./core/magpie-usage.js";
import { AntigravityTranscriptUsageResolver } from "./core/antigravity-usage.js";
import { taskProject } from "./core/project-root.js";
import {
  containsDirectory,
  getGitUserIdentity,
  gitCommit,
  gitCompare,
  gitDiff,
  gitBlame,
  parseGitBlameOutput,
  gitFileContent,
  gitDiscard,
  gitLog,
  gitRefs,
  gitStage,
  gitSuggestCommitMessage,
  gitSync,
  gitUnstage,
  gitWorkspace,
  listRegisteredWorktrees,
  localDirectory,
  removeWorktree,
  resolveWorktree,
} from "./core/git-workspace.js";
import { generateReview, reviewInput } from "./core/review-guide.js";
import {
  buildComposerContext,
  generateEnhanced,
  generateSuggestions,
  isEnhanceDraft,
} from "./core/composer-assist.js";
import { isTranslation, translateThought } from "./core/thought-translation.js";
import { GitHubPulls } from "./core/github-pulls.js";
import { createGitHostService, redactGitHubTokens, type GitHostService } from "./core/git-hosts.js";
import { CredentialStore } from "./core/credential-store.js";
import {
  createDefaultCodeHostRegistry,
  redactGiteeSecrets,
  toCodeHostError,
  GITEE_HOST,
  type CodeHostProviderId,
  type CodeHostRegistry,
  type GiteeProvider,
} from "./core/code-hosts/index.js";
import { NeedsYouHub } from "./core/needs-you-hub.js";
import { PrCiWatcher } from "./core/pr-ci-watcher.js";
import { BoardEngine } from "./core/board-engine.js";
import { ReferenceService } from "./core/reference-service.js";
import { createDaemonReferenceResolver } from "./core/reference-resolver.js";
import { ChromeRelayHub } from "./core/chrome-relay.js";
import {
  DesktopControlService,
  formatDaemonStatusMessage,
  formatDesktopControlResult,
} from "./core/desktop-control.js";
import {
  DesktopRestartMarkerStore,
  deliverPendingRestartNotifications,
} from "./core/desktop-restart-notify.js";
import { RearviewLedger } from "./core/rearview-ledger.js";
import { OutboundSecretGuard } from "./core/outbound-secret-guard.js";
import { McpOAuthManager } from "./core/mcp-oauth-manager.js";
import { UserHooksRunner } from "./core/user-hooks.js";
import { AfterTurnPipeline } from "./core/after-turn-pipeline.js";
import { ImGatewayManager } from "./gateways/gateway-manager.js";
import { FeishuDiscoveredChatStore } from "./gateways/feishu-discovered-chats.js";
import type { AttachmentRootCandidates } from "./gateways/attachment-resolver.js";
import { TelegramGatewayAdapter } from "./gateways/telegram-adapter.js";
import { telegramProviderId } from "./gateways/im-text.js";
import { FeishuGatewayAdapter } from "./gateways/feishu-adapter.js";
import { SwarmStallSentinel, evaluateBudgetBreaker, computeTodaySpendUsd as computeSwarmTodaySpendUsd } from "./core/swarm-guard.js";
import { FormationOrchestrator } from "./core/formation-orchestrator.js";
import type { FormationEnginePort } from "./core/formation-orchestrator.js";
import { runToolFree } from "./core/tool-free.js";
import { maskImGatewayPreferences, sideChatEngine as sideChatRuntimePicker, type AppSettings } from "@haoagent/shared";
import { handleHooksRoute } from "./routes/hooks.js";
import { handleSkillCandidatesRoute } from "./routes/skill-candidates.js";
import { handlePlanWeaveRoute } from "./routes/plan-weave.js";
import { handleMcpOAuthRoute } from "./routes/mcp-oauth.js";
import { handleHubMcpRoute } from "./routes/hub-mcp.js";
import { handleImGatewaysRoute } from "./routes/im-gateways.js";
import { handleChromeRelayRoute } from "./routes/chrome-relay.js";
import { handleDesktopControlRoute } from "./routes/desktop-control.js";
import { handleReferencesRoute } from "./routes/references.js";
import { handleRearviewRoute } from "./routes/rearview.js";
import { computeTodaySpendUsd, handleSwarmRoute } from "./routes/swarm.js";
import type { AlmaRouteContext } from "./routes/types.js";
import {
  mergeGitHubPull,
  parseGitHub,
  postGitHubPullComment,
  readGitHub,
  readGitHubCheckLog,
  type GitHubReader,
} from "./core/github-read.js";
import { getGitHubIssueDetail, listGitHubIssues } from "./core/github-issues-read.js";
import { WorkItemStore } from "./core/item-store.js";
import { discoverLocalMcpServers } from "./core/mcp-discovery.js";
import { NotificationService } from "./core/notification-service.js";
import { OfferHub } from "./core/offer-hub.js";
import { SettingsStore } from "./core/settings-store.js";
import { PortsScanner, type WorkspaceTarget } from "./core/ports-scanner.js";
import { discoverLocalSkills, readLocalSkillContent, syncBotSkills } from "./core/skills-sync.js";
import {
  ExternalUsageService,
  buildChannelProjectMap,
  buildProjectAttributor,
  loadExternalUsageDetailRows,
  priceExternalUsageDetailRow,
  queryExternalUsageRows,
} from "./core/external-usage-service.js";
import { openDaemonDatabase } from "./db/schema.js";
import { CheckpointRecovery } from "./core/checkpoint-recovery.js";
import type { WindowProbeProvider } from "./core/recovery-windows.js";

function resolveActiveAccountDisplay(
  group: AiProviderAccountGroup | undefined,
  fallbackDetail?: string
): { label?: string; email?: string } {
  if (group) {
    if (group.isolationMode === "native-vault") {
      const live = group.currentNativeAccount;
      if (live) {
        const matched = live.matchedAccountId
          ? group.accounts.find((a) => a.id === live.matchedAccountId)
          : undefined;
        const email = live.email || matched?.email || undefined;
        const label = matched?.displayName?.trim() || email || undefined;
        return { label, email };
      }
      return {};
    }
    if (group.activeAccountId) {
      const active = group.accounts.find((a) => a.id === group.activeAccountId);
      if (active) {
        const email = active.email || undefined;
        const label = active.displayName?.trim() || email || undefined;
        return { label, email };
      }
    }
    const sysEmail = group.systemDefaultStatus?.email || undefined;
    if (sysEmail) {
      return { label: sysEmail, email: sysEmail };
    }
  }
  // Possessive-style quantifier emulation via explicit boundaries: the original
  // `[...]+@[...]+` lets both sides backtrack over repeated '（' separators
  // (CodeQL js/polynomial-redos). Bounding each run keeps matching linear.
  const emailMatch = fallbackDetail?.match(/([^\s（()）,，;；@]{1,254}@[^\s（()）,，;；。@]{1,254})/);
  if (emailMatch?.[1]) {
    return { label: emailMatch[1], email: emailMatch[1] };
  }
  return {};
}

export function enrichRuntimeHealthWithAccounts(
  runtimes: RuntimeHealthInfo[],
  accountsSnapshot: AiAccountsSnapshot | null
): RuntimeHealthInfo[] {
  const providerMap = new Map<string, AiProviderAccountGroup>(
    (accountsSnapshot?.providers ?? []).map((p) => [p.provider, p])
  );
  return runtimes.map((rt) => {
    if (!rt.available) return rt;
    const group = providerMap.get(rt.type);

    if (rt.type === "antigravity" && (!rt.authStatus || rt.authStatus === "unknown")) {
      const {
        authLabelParams: _dropLabelParams,
        authDetailParams: _dropDetailParams,
        authDetailSuffixCode: _dropDetailSuffix,
        ...baseRt
      } = rt;
      const live = group?.currentNativeAccount;
      if (live) {
        const { label, email } = resolveActiveAccountDisplay(group);
        const detailAccount =
          label && email && label !== email ? `${label} · ${email}` : label || email;
        return {
          ...baseRt,
          authStatus: "authenticated" as const,
          authLabel: label ? `已登录（${label}）` : "已登录",
          authLabelCode: label ? AuthLabelCodes.signedInWith : AuthLabelCodes.signedIn,
          ...(label ? { authLabelParams: { account: label } } : {}),
          authDetail: detailAccount ? `官方账号已登录（${detailAccount}）` : "官方账号已登录",
          authDetailCode: detailAccount
            ? AuthDetailCodes.officialSignedInWith
            : AuthDetailCodes.officialSignedIn,
          ...(detailAccount ? { authDetailParams: { account: detailAccount } } : {}),
        };
      }
      return {
        ...baseRt,
        authStatus: "unauthenticated" as const,
        authLabel: "未登录",
        authLabelCode: AuthLabelCodes.signedOut,
        authDetail: "尚未登录",
        authDetailCode: AuthDetailCodes.signedOut,
      };
    }

    const isGenericSignedInLabel =
      rt.authLabelCode === AuthLabelCodes.signedIn ||
      (!rt.authLabelCode && (!rt.authLabel || rt.authLabel === "已登录"));
    if (rt.authStatus === "authenticated" && isGenericSignedInLabel) {
      const { label, email } = resolveActiveAccountDisplay(group, rt.authDetail);
      if (label) {
        const detailAccount =
          email && label !== email ? `${label} · ${email}` : label;
        if (rt.authDetail && rt.authDetail.includes(label)) {
          return {
            ...rt,
            authLabel: `已登录（${label}）`,
            authLabelCode: AuthLabelCodes.signedInWith,
            authLabelParams: { account: label },
          };
        }
        const { authDetailSuffixCode: _dropDetailSuffix, ...baseRt } = rt;
        return {
          ...baseRt,
          authLabel: `已登录（${label}）`,
          authLabelCode: AuthLabelCodes.signedInWith,
          authLabelParams: { account: label },
          authDetail: `官方账号已登录（${detailAccount}）`,
          authDetailCode: AuthDetailCodes.officialSignedInWith,
          authDetailParams: { account: detailAccount },
        };
      }
      if (rt.authLabelParams !== undefined) {
        const { authLabelParams: _dropLabelParams, ...baseRt } = rt;
        return baseRt;
      }
    }

    return rt;
  });
}

export interface DaemonServerOptions {
  /** Allows isolated integration fixtures to supply their own read-only .ssh directory. */
  sshHome?: string;
  windowOccupancy?: WindowProbeProvider;
  desktopControl?: DesktopControlService;
  conversationEmbedder?: TurnEmbedder;
  antigravityBridge?: AntigravityCredentialBackend;
  /** Override the home directory / env used by AI account discovery (test isolation). */
  aiAccountHomeDir?: string;
  aiAccountEnv?: NodeJS.ProcessEnv;
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  seedDefaults?: boolean;
  watchMemoryFiles?: boolean;
  startAutomationScheduler?: boolean;
  warmupRuntimes?: boolean;
  githubReader?: GitHubReader;
  gitHostService?: GitHostService;
  credentialStore?: CredentialStore;
  giteeFetchImpl?: typeof fetch;
  giteeEnv?: NodeJS.ProcessEnv;
  giteeBaseUrl?: string;
  giteeRetryDelayMs?: number;
  /** Allows route tests to inject a deterministic listening-port scanner. */
  portsScanner?: PortsScanner;
  /** Allows route tests to inject a deterministic system-metrics collector. */
  systemMetricsCollector?: SystemMetricsCollector;
}

export interface DaemonInstance {
  readonly sshDesktop: import("@haoagent/shared").SshDesktopAccess;
  readonly windowOccupancy: WindowOccupancy;
  readonly desktopControl: DesktopControlService;
  readonly desktopMetricsBridge: DesktopMetricsBridge;
  readonly restartMarkerStore: DesktopRestartMarkerStore;
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  readonly previewBaseUrl: string;
  readonly botRegistry: BotRegistry;
  readonly memoryStore: BotMemoryStore;
  readonly collabEngine: CollabEngine;
  readonly eventBus: DaemonEventBus;
  readonly approvalHub: ApprovalHub;
  readonly needsYouHub: NeedsYouHub;
  readonly prCiWatcher: PrCiWatcher;
  readonly boardEngine: BoardEngine;
  readonly referenceService: ReferenceService;
  readonly chromeRelayHub: ChromeRelayHub;
  readonly rearviewLedger: RearviewLedger;
  readonly outboundSecretGuard: OutboundSecretGuard;
  readonly mcpOAuthManager: McpOAuthManager;
  readonly userHooksRunner: UserHooksRunner;
  readonly afterTurnPipeline: AfterTurnPipeline;
  readonly imGatewayManager: ImGatewayManager;
  readonly swarmStallSentinel: SwarmStallSentinel;
  readonly terminalAuthStore: TerminalAuthStore;
  readonly browserControlStore: BrowserControlStore;
  readonly workItemStore: WorkItemStore;
  readonly offerHub: OfferHub;
  readonly automationEngine: AutomationEngine;
  readonly tokenRegistry: HubTokenRegistry;
  readonly runtimeManager: RuntimeManager;
  readonly aiAccountStore: AiAccountStore;
  readonly settingsStore: SettingsStore;
  readonly notificationService: NotificationService;
  readonly externalUsage: ExternalUsageService;
  readonly gitHosts: GitHostService;
  readonly credentialStore: CredentialStore;
  readonly codeHostRegistry: CodeHostRegistry;
  close(): Promise<void>;
}

class HttpBodyError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpBodyError("Request body too large", 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpBodyError("Invalid JSON body", 400);
  }
}

/**
 * Extracts a user-safe message from a thrown value. Non-Error throws are
 * stringified without `String()`'s tag fallback so stack traces (which carry
 * source paths) never reach API responses (CodeQL js/stack-trace-exposure).
 */
function safeErrorMessage(error: unknown): string {
  let message: string;
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else return formatMessage("server.unknownErrorType", "zh-CN");
  // Defense in depth: drop stack-frame-looking lines ("    at ...") and control
  // characters so a stack accidentally embedded in .message never reaches an
  // API response. This codebase never composes .stack text into Error.message.
  message = message
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s/.test(line))
    .join("\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ")
    .trim();
  return message || "操作失败";
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Haoagent-Review, X-HaoAgent-Locale",
  });
  // All error strings reaching this sink pass through safeErrorMessage, which
  // strips stack-frame lines and control characters, so no stack trace text
  // can reach the response body.
  // codeql[js/stack-trace-exposure] — errors sanitized by safeErrorMessage
  res.end(body);
}

function getSystemLocaleHint(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || "";
  } catch {
    return "";
  }
}

function parseLocaleHeader(req?: IncomingMessage): ResolvedUiLocale | undefined {
  const raw = req?.headers["x-haoagent-locale"];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (val === "zh-CN" || val === "en-US") return val;
  return undefined;
}

function sendError(
  res: ServerResponse,
  req: IncomingMessage | undefined,
  statusCode: number,
  code: SharedMessageKey,
  params?: Record<string, string | number>,
  fallbackLocale?: ResolvedUiLocale
): void {
  const locale = parseLocaleHeader(req) ?? fallbackLocale ?? resolveUiLocale("system", getSystemLocaleHint());
  sendJson(res, statusCode, {
    code,
    ...(params ? { params } : {}),
    error: formatMessage(code, locale, params),
  });
}

/**
 * Normalizes CodeHostError into an HTTP failure payload (status + sanitized message).
 * Messages never contain tokens — provider clients already redact before throwing.
 */
function toCodeHostFailureResponse(
  err: unknown,
  locale: ResolvedUiLocale
): { status: number; code: SharedMessageKey | "server.unknownErrorType"; message: string } {
  const codeErr = toCodeHostError(err, undefined, locale);
  if (err && typeof err === "object" && (err as { name?: string }).name === "CodeHostError") {
    const message = codeErr.message || formatMessage("codeHost.genericReadFailed", locale);
    const statusByCode: Record<string, number> = {
      login: 401,
      rate: 429,
      offline: 502,
      forbidden: 403,
      invalid: 400,
      unknown: 500,
    };
    const status = codeErr.status && codeErr.status >= 400 && codeErr.status <= 599
      ? codeErr.status
      : statusByCode[codeErr.code] ?? 500;
    return { status, code: "server.unknownErrorType", message };
  }
  const rawMessage = err instanceof Error && err.message ? err.message : formatMessage("server.unknownErrorType", locale);
  return {
    status: 500,
    code: "server.unknownErrorType",
    message: redactGitHubTokens(redactGiteeSecrets(rawMessage)),
  };
}

/** 单次树请求递归的最大深度与节点总数，超出部分标记 lazy 由前端按需展开。 */
const TREE_MAX_DEPTH = 16;
const TREE_MAX_NODES = 8000;
/**
 * 根树与子树扫描时默认延迟展开的重型依赖/构建/缓存目录：
 * 保留目录本身可见，但不在首次扫描时消耗节点预算，避免饿死同级业务目录。
 */
const TREE_DEFAULT_LAZY_DIRS = new Set([
  "node_modules",
  ".pnpm-store",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
  ".cache",
]);

function sortFileTreeNodes(nodes: BotFileNode[]): void {
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

/**
 * 构建文件树（浅层优先 / BFS）：正常目录优先内联；重型依赖/构建目录或达到深度/节点预算
 * 的目录标记 `lazy`（children 不返回），前端展开该目录时再通过子树接口按需加载。
 */
export function buildFileTree(
  rootDir: string,
  relDir = "",
  maxDepth = TREE_MAX_DEPTH,
  maxNodes = TREE_MAX_NODES
): BotFileNode[] {
  const startAbs = relDir ? path.join(rootDir, relDir) : rootDir;
  if (!fs.existsSync(startAbs)) return [];

  const rootNodes: BotFileNode[] = [];
  let remainingNodes = maxNodes;
  type QueueItem = {
    absDir: string;
    relDir: string;
    depth: number;
    target: BotFileNode[];
    node?: BotFileNode;
  };
  const queue: QueueItem[] = [{ absDir: startAbs, relDir, depth: 0, target: rootNodes }];
  let queueHead = 0;

  while (queueHead < queue.length) {
    const current = queue[queueHead++]!;
    if (current.node && remainingNodes <= 0) {
      current.node.lazy = true;
      delete current.node.children;
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const dirEntries: Array<{ entry: fs.Dirent; relPath: string }> = [];
    const fileEntries: Array<{ entry: fs.Dirent; relPath: string }> = [];
    for (const entry of entries) {
      // 仅隐藏 .git：git 内部数据库，误操作可能损坏仓库历史；其余目录（含
      // node_modules / dist 等构建产物）照常展示，与系统资源管理器保持一致。
      if (entry.name === ".git" && entry.isDirectory()) continue;
      const relPath = current.relDir ? `${current.relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) dirEntries.push({ entry, relPath });
      else fileEntries.push({ entry, relPath });
    }

    for (const { entry, relPath } of fileEntries) {
      remainingNodes -= 1;
      current.target.push({ name: entry.name, path: relPath, type: "file" });
    }

    dirEntries.sort((a, b) => a.entry.name.localeCompare(b.entry.name, undefined, { sensitivity: "base" }));
    for (const { entry, relPath } of dirEntries) {
      remainingNodes -= 1;
      const shouldDefer =
        TREE_DEFAULT_LAZY_DIRS.has(entry.name) ||
        current.depth >= maxDepth ||
        remainingNodes <= 0;
      if (shouldDefer) {
        current.target.push({ name: entry.name, path: relPath, type: "dir", lazy: true });
      } else {
        const children: BotFileNode[] = [];
        const node: BotFileNode = { name: entry.name, path: relPath, type: "dir", children };
        current.target.push(node);
        queue.push({
          absDir: path.join(current.absDir, entry.name),
          relDir: relPath,
          depth: current.depth + 1,
          target: children,
          node,
        });
      }
    }
    sortFileTreeNodes(current.target);
  }
  return rootNodes;
}

function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(start, end);
}

/** 请求单个目录（含子树）的内容，供前端懒加载展开 lazy 目录。 */
export function buildLazySubtree(rootDir: string, dirRel: string): { dir: string; tree: BotFileNode[] } | null {
  const cleaned = trimSlashes(dirRel.replace(/\\/g, "/"));
  if (!cleaned || cleaned.split("/").some(part => part === "." || part === "..")) return null;
  const absDir = path.join(rootDir, cleaned);
  const resolvedRoot = path.resolve(rootDir);
  if (path.resolve(absDir) !== resolvedRoot && !path.resolve(absDir).startsWith(resolvedRoot + path.sep)) return null;
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return null;
  return { dir: cleaned, tree: buildFileTree(rootDir, cleaned) };
}

function resolveSafeBotPath(botDir: string, relPath: string): string | null {
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.split("/").some(part => part === "." || part === "..")) return null;
  const resolvedRoot = path.resolve(botDir);
  const resolvedTarget = path.resolve(botDir, cleaned);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

function getImageMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".bmp") return "image/bmp";
  if (ext === ".avif") return "image/avif";
  if (ext === ".ico") return "image/x-icon";
  return null;
}

async function saveChannelUpload(
  { targetDir, relPrefix }: { targetDir: string; relPrefix: string },
  name: string,
  bytes: Buffer,
  mimeType?: string
): Promise<AttachmentRecord> {
  const safeName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 120) || "upload";
  await fs.promises.mkdir(targetDir, { recursive: true });
  let finalName = safeName;
  try {
    await fs.promises.writeFile(path.join(targetDir, finalName), bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const { name: stem, ext } = path.parse(safeName);
    finalName = `${stem}-${randomUUID()}${ext}`;
    await fs.promises.writeFile(path.join(targetDir, finalName), bytes, { flag: "wx" });
  }
  const imageMime = getImageMime(finalName);
  return {
    type: mimeType?.startsWith("image/") || imageMime ? "image" : "file",
    path: `${relPrefix}/${finalName}`,
    name,
    mimeType: mimeType || imageMime || undefined,
    size: bytes.length,
  };
}

type Model3dFormat = "glb" | "gltf" | "stl" | "obj";

const MAX_WORKSPACE_FILE_BYTES = 12 * 1024 * 1024;
const MAX_PREVIEW_FILE_BYTES = 50 * 1024 * 1024;

const TRANSIENT_FILE_READ_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN", "ENOENT"]);

async function readFileBytesWithRetry(fullPath: string, retries = 3): Promise<Buffer> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fs.promises.readFile(fullPath);
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !TRANSIENT_FILE_READ_CODES.has(code) || attempt === retries - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function isTransientFileLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "EAGAIN";
}

function isBinaryOrUnsupportedText(bytes: Buffer, content: string): boolean {
  return !isUtf8(bytes) || content.includes("\0") || content.startsWith("%PDF-");
}

function getModel3dInfo(filePath: string): { format: Model3dFormat; mime: string } | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".glb") return { format: "glb", mime: "model/gltf-binary" };
  if (ext === ".gltf") return { format: "gltf", mime: "model/gltf+json" };
  if (ext === ".stl") return { format: "stl", mime: "model/stl" };
  if (ext === ".obj") return { format: "obj", mime: "model/obj" };
  return null;
}

const documentMimes = new Map([
  ["pdf", "application/pdf"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["xls", "application/vnd.ms-excel"],
]);

function documentFormat(filePath: string): string | undefined {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return documentMimes.has(ext) ? ext : undefined;
}

function setLocalFileCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin === "null" || (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
}

/**
 * Strict whitelist for names placed into Content-Disposition or native save
 * dialogs. ASCII-safe by construction: no control characters, separators,
 * Windows-reserved device names, or trailing dots/spaces.
 */
export function isValidDownloadFilename(name: string): boolean {
  if (!name || name.length > 200 || /^\.+$/.test(name)) return false;
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(name)) return false;
  if (/[/\\:]/.test(name) || name.includes("\0")) return false;
  // Windows reserved device names, with or without an extension ("CON", "CON.txt").
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^.]*)?$/i.test(name.replace(/[\s.]+$/, ""))) return false;
  return true;
}

/** RFC 6266/5987 attachment disposition with an ASCII fallback plus UTF-8 name. */
function contentDispositionAttachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function sendDocument(req: IncomingMessage, res: ServerResponse, root: string, fullPath: string, stat: fs.Stats, format: string) {
  if (!isWithinRealDir(root, fullPath, stat)) return sendError(res, req, 403, "workspace.outsideRoot");
  if (stat.size > MAX_PREVIEW_FILE_BYTES) return sendError(res, req, 413, "server.documentTooLarge");
  setLocalFileCors(req, res);
  res.setHeader("Content-Type", documentMimes.get(format)!);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(path.basename(fullPath))}`);
  const stream = fs.createReadStream(fullPath);
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.headersSent ? res.destroy() : sendError(res, req, 409, "server.documentReadFailed"));
  stream.pipe(res);
}

function getRawPreviewMime(filePath: string): string | null {
  const imageMime = getImageMime(filePath);
  if (imageMime) return imageMime;
  const model3d = getModel3dInfo(filePath);
  if (model3d) return model3d.mime;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".bin") return "application/octet-stream";
  if (ext === ".mtl") return "text/plain; charset=utf-8";
  return null;
}

function isWithinRealDir(baseDir: string, fullPath: string, stat: fs.Stats): boolean {
  const relative = path.relative(fs.realpathSync(baseDir), fs.realpathSync(fullPath));
  return !(relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative) || !stat.isFile());
}

function groupAttachmentDir(relPath: string): string | undefined {
  if (/[\\:]/.test(relPath) || relPath.split("/").some(segment => segment === "." || segment === "..")) return;
  return /^workspace\/(?:uploads|artifacts)(?=\/[^/])/.exec(relPath)?.[0];
}

function isWithinGroupAttachmentDir(groupDir: string, attachmentDir: string, file: string, stat: fs.Stats): boolean {
  const realUploadDir = path.join(fs.realpathSync(groupDir), attachmentDir);
  const relative = path.relative(realUploadDir, fs.realpathSync(file));
  return stat.isFile() && Boolean(relative) && relative !== ".." &&
    !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function isHtmlFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".html" || ext === ".htm";
}

function encodeRelPathSegments(relPath: string): string {
  return relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function decodeRelPathSegments(rawPath: string): string | null {
  try {
    return rawPath
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    return null;
  }
}

function getStaticWebMime(filePath: string): string {
  const imageMime = getImageMime(filePath);
  if (imageMime) return imageMime;
  const model3d = getModel3dInfo(filePath);
  if (model3d) return model3d.mime;
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
    case ".htm":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "text/javascript; charset=utf-8";
    case ".json":
    case ".map":
      return "application/json; charset=utf-8";
    case ".xml":
      return "application/xml; charset=utf-8";
    case ".txt":
    case ".md":
    case ".csv":
      return "text/plain; charset=utf-8";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    case ".wasm":
      return "application/wasm";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".ogg":
      return "audio/ogg";
    default:
      return "application/octet-stream";
  }
}

function sendPreviewError(res: ServerResponse, statusCode: number, message: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(message);
}

function serveStaticPreviewFile(res: ServerResponse, baseDir: string, relPath: string | null, fullPath: string | null, managed = false): void {
  if (!fullPath) {
    sendPreviewError(res, 400, "Invalid file path");
    return;
  }
  if (!fs.existsSync(fullPath)) {
    sendPreviewError(res, 404, `File not found: ${relPath}`);
    return;
  }
  const stat = fs.statSync(fullPath);
  if (stat.isDirectory()) {
    sendPreviewError(res, 400, "Target path is a directory");
    return;
  }
  if (!isWithinRealDir(baseDir, fullPath, stat) || (managed && !isRegularScaffoldFile(fullPath))) {
    sendPreviewError(res, 403, "文件位于当前工作区外");
    return;
  }
  if (stat.size > MAX_PREVIEW_FILE_BYTES) {
    sendPreviewError(res, 413, "文件过大，请在桌面端定位查看");
    return;
  }
  const content = fs.readFileSync(fullPath);
  res.statusCode = 200;
  res.setHeader("Content-Type", getStaticWebMime(fullPath));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.end(content);
}

const botJsonPatchSchema = UpdateBotInputSchema.pick({
  name: true,
  role: true,
  runtimeType: true,
  runtimeConfig: true,
  workspaceRoot: true,
  approvalPolicy: true,
  sessionApprovalPolicy: true,
  isMaster: true,
  allowCrossBotSearch: true,
  enabled: true,
}).strict();

function isBotJson(botDir: string, fullPath: string): boolean {
  const name = path.relative(botDir, fullPath);
  return (process.platform === "win32" ? name.toLowerCase() : name) === "bot.json";
}

function groupScaffoldFileName(relPath: string): string | undefined {
  const cleaned = trimSlashes(relPath.replace(/\\/g, "/"));
  // Only root-level files are group config; subdirectories named README.md are ordinary files.
  if (!cleaned || cleaned.includes("/")) return undefined;
  const normalized = (process.platform === "win32" ? cleaned.replace(/[. ]+$/, "") : cleaned).toLowerCase();
  return GROUP_SCAFFOLD_FILES.find(name => name.toLowerCase() === normalized);
}

function isRegularScaffoldFile(file: string): boolean {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1;
}

function isGroupScaffoldTarget(channelId: string, dataDir: string, fullPath: string): boolean {
  try {
    const groupDir = fs.realpathSync.native(getGroupDir(channelId, dataDir));
    return Boolean(groupScaffoldFileName(path.relative(groupDir, fs.realpathSync.native(fullPath))));
  } catch {
    return false;
  }
}

function resolveSafeGroupPath(root: string, relPath: string): string | null {
  if (relPath.includes("\0") || (process.platform === "win32" &&
      relPath.replace(/\\/g, "/").split("/").some(part => part.includes(":") || /^[. ]+$/.test(part)))) {
    return null;
  }
  return resolveSafeBotPath(root, relPath);
}

function resolveGroupFile(channel: ChannelRecord, dataDir: string, relPath: string, groupAttachment: boolean) {
  const groupDir = getGroupDir(channel.id, dataDir);
  const scaffoldName = !groupAttachment && groupScaffoldFileName(relPath);
  if (scaffoldName) {
    return { dir: groupDir, file: path.join(groupDir, scaffoldName), managed: true, fallback: false };
  }
  const useCustomDir = !groupAttachment && channel.workspaceRoot &&
    path.relative(getGroupWorkspaceDir(channel.id, dataDir), channel.workspaceRoot) !== "";
  const dir = useCustomDir ? channel.workspaceRoot : groupDir;
  const file = resolveSafeGroupPath(dir, relPath);
  if (useCustomDir && file && !fs.existsSync(file)) {
    const groupFile = resolveSafeGroupPath(groupDir, relPath);
    if (groupFile && fs.existsSync(groupFile)) {
      return { dir: groupDir, file: groupFile, managed: false, fallback: true };
    }
  }
  return { dir, file, managed: false, fallback: false };
}

function groupFileParentIsContained(dir: string, file: string): boolean {
  const root = fs.realpathSync(dir);
  let parent = path.dirname(file);
  while (!fs.existsSync(parent)) {
    if (fs.lstatSync(parent, { throwIfNoEntry: false })) return false;
    parent = path.dirname(parent);
  }
  const expected = path.resolve(root, path.relative(dir, parent));
  return path.relative(expected, fs.realpathSync(parent)) === "";
}

function saveBotJson(
  req: IncomingMessage,
  res: ServerResponse,
  botId: string,
  body: { content?: string; originalContent?: string } | null,
  botRegistry: BotRegistry,
  collabEngine: CollabEngine,
): void {
  const bot = botRegistry.getBot(botId);
  if (!bot) return sendError(res, req, 404, "bot.notFound");
  if (typeof body?.content !== "string") {
    return sendError(res, req, 400, "server.jsonContentRequired");
  }
  const currentContent = botRegistry.getBotJsonContent(bot);
  if (body.originalContent !== currentContent) {
    return sendError(res, req, 409, "server.botConfigConflict");
  }

  let next: unknown;
  try {
    next = JSON.parse(body.content);
  } catch {
    return sendError(res, req, 400, "server.jsonSyntaxInvalid");
  }
  if (!next || typeof next !== "object" || Array.isArray(next)) {
    return sendError(res, req, 400, "server.botConfigObjectRequired");
  }

  const current: Record<string, unknown> = JSON.parse(currentContent);
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    !Object.hasOwn(current, key) || !isDeepStrictEqual(current[key], value)
  ));
  const removed = Object.keys(current).filter(key => !Object.hasOwn(next, key));
  if (removed.length) {
    return sendError(res, req, 400, "server.botConfigFieldsRemoved", { fields: removed.join(", ") });
  }
  const parsed = botJsonPatchSchema.safeParse(changes);
  if (!parsed.success) {
    const unsupported = Object.keys(changes).filter(key => !Object.hasOwn(botJsonPatchSchema.shape, key));
    return unsupported.length
      ? sendError(res, req, 400, "server.botConfigUnsupportedFields", { fields: unsupported.join(", ") })
      : sendError(res, req, 400, "server.botConfigInvalidValues", { fields: parsed.error.issues.map(issue => issue.path.join(".")).join(", ") });
  }
  if (!isDeepStrictEqual(parsed.data, changes)) {
    return sendError(res, req, 400, "server.botConfigUnknownFields");
  }

  const patch = parsed.data;
  if (patch.workspaceRoot !== undefined) patch.workspaceRoot = patch.workspaceRoot.trim();
  const runtimeChanged = Boolean(patch.runtimeType && patch.runtimeType !== bot.runtimeType);
  const updated = Object.keys(patch).length ? botRegistry.updateBotFromJson(bot.id, patch)! : bot;
  if (runtimeChanged) collabEngine.syncBotHomeSessionToBotRuntime(bot.id);
  if (patch.enabled) collabEngine.resumePendingForBot(bot.id);
  return sendJson(res, 200, { ok: true, path: "bot.json", name: "bot.json", content: botRegistry.getBotJsonContent(updated) });
}

export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<DaemonInstance> {
  const host = options.host ?? DEFAULT_DAEMON_HOST;
  const requestedPort = options.port ?? DEFAULT_DAEMON_PORT;
  const dataDir = options.dataDir ?? getDataDir();
  const dbPath = options.dbPath ?? path.join(dataDir, "haoagent.db");

  const db = openDaemonDatabase(dbPath);
  const walCheckpointTimer = dbPath !== ":memory:"
    ? setInterval(() => {
        try {
          db.exec("PRAGMA wal_checkpoint(PASSIVE)");
        } catch {
          // ignore transient busy checkpoint errors during active writes
        }
      }, 30 * 60 * 1000)
    : null;
  walCheckpointTimer?.unref();
  const projectRecord = (row: Record<string, unknown>) => ({
    id: String(row.id),
    name: String(row.name),
    root: String(row.root),
    ...(row.host_id ? { hostId: String(row.host_id) } : {}),
    sortOrder: Number(row.sort_order ?? 0),
    preferences: JSON.parse(String(row.preferences)),
  });
  const listProjects = () => db.prepare("SELECT * FROM projects ORDER BY sort_order ASC, rowid DESC").all().map(projectRecord);
  const nextTopProjectOrder = () => {
    const row = db.prepare("SELECT COALESCE(MIN(sort_order), 1) AS min_order FROM projects").get() as { min_order: number } | undefined;
    return (row?.min_order ?? 1) - 1;
  };
  const reorderProject = (projectId: string, direction: "up" | "down") => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db.prepare("SELECT id FROM projects ORDER BY sort_order ASC, rowid DESC").all() as Array<{ id: string }>;
      const ids = rows.map((r) => r.id);
      const idx = ids.indexOf(projectId);
      if (idx < 0) {
        db.exec("ROLLBACK");
        return null;
      }
      const swapIdx = direction === "up" ? idx - 1 : idx + 1;
      if (swapIdx >= 0 && swapIdx < ids.length) {
        const tmp = ids[idx];
        ids[idx] = ids[swapIdx];
        ids[swapIdx] = tmp;
      }
      const updateStmt = db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
      ids.forEach((id, index) => updateStmt.run(index, id));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return listProjects();
  };
  const setProjectsOrder = (orderedIds: string[]) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows = db
        .prepare("SELECT id FROM projects ORDER BY sort_order ASC, rowid DESC")
        .all() as Array<{ id: string }>;
      const known = new Set(rows.map((r) => r.id));
      const seen = new Set<string>();
      const nextIds: string[] = [];
      for (const id of orderedIds) {
        if (known.has(id) && !seen.has(id)) {
          seen.add(id);
          nextIds.push(id);
        }
      }
      for (const row of rows) {
        if (!seen.has(row.id)) nextIds.push(row.id);
      }
      const updateStmt = db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?");
      nextIds.forEach((id, index) => updateStmt.run(index, id));
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    return listProjects();
  };
  const eventBus = new DaemonEventBus();
  const settingsStore = new SettingsStore(db);
  // Must run before any startup write to app_settings (e.g. chromeRelayToken)
  // and before botRegistry.seedDefaultsIfEmpty so upgrading users are detected accurately.
  settingsStore.ensureOnboardingState({ persistFreshState: options.seedDefaults === true });
  const notificationService = new NotificationService(db, eventBus, settingsStore);
  const envEmbeddingConfig =
    process.env.HAOAGENT_EMBEDDING_BASE_URL &&
    process.env.HAOAGENT_EMBEDDING_API_KEY &&
    process.env.HAOAGENT_EMBEDDING_MODEL
      ? {
          baseUrl: process.env.HAOAGENT_EMBEDDING_BASE_URL,
          apiKey: process.env.HAOAGENT_EMBEDDING_API_KEY,
          model: process.env.HAOAGENT_EMBEDDING_MODEL,
        }
      : undefined;
  const memoryStore = new BotMemoryStore({
    db,
    dataDir,
    resolveMemoryPath: (botId) => path.join(getBotDir(botId, dataDir), "MEMORY.md"),
    embeddingConfig: envEmbeddingConfig,
  });
  const botRegistry = new BotRegistry(db, dataDir, memoryStore);
  const runtimeManager = new RuntimeManager({ npmPrefix: path.resolve(dataDir, "runtime", "npm") });
  const bootStartedAt = Date.now();
  let runtimesWarmupStatus: BootStatusResponse["runtimesWarmupStatus"] = "idle";
  let startupWarmupPromise: Promise<RuntimeHealthInfo[]> | null = null;
  let startupWarmupDone = false;
  let nonInteractiveWarmupPromise: Promise<RuntimeHealthInfo[]> | null = null;
  let daemonClosing = false;
  const bootRuntimeItems = new Map<string, BootRuntimeProgressItem>(
    INTERACTIVE_RUNTIME_TYPES.map((type) => [type, { type, status: "pending" }])
  );
  const getBootSummary = (): BootStatusSummary => {
    let completed = 0;
    let available = 0;
    for (const item of bootRuntimeItems.values()) {
      if (item.status === "available" || item.status === "unavailable") {
        completed += 1;
        if (item.status === "available") available += 1;
      }
    }
    return { total: bootRuntimeItems.size, completed, available };
  };
  const getBootStatusSnapshot = (): BootStatusResponse => ({
    startedAt: bootStartedAt,
    daemonReady: true,
    runtimesWarmupStatus,
    runtimes: INTERACTIVE_RUNTIME_TYPES.map((type) => ({ ...bootRuntimeItems.get(type)! })),
    summary: getBootSummary(),
  });
  const emitBootProgress = (
    status: "running" | "done",
    runtime?: BootRuntimeProgressItem
  ): void => {
    if (daemonClosing) return;
    eventBus.emit("*", "boot", {
      type: "boot.progress",
      runtimesWarmupStatus: status,
      ...(runtime ? { runtime: { ...runtime } } : {}),
      summary: getBootSummary(),
    });
  };
  const markBootRuntimeStarted = (type: string): void => {
    if (!isInteractiveRuntimeType(type)) return;
    const prev = bootRuntimeItems.get(type);
    if (!prev || prev.status !== "pending") return;
    const next: BootRuntimeProgressItem = { ...prev, status: "checking" };
    bootRuntimeItems.set(type, next);
    emitBootProgress("running", next);
  };
  const markBootRuntimeChecked = (info: RuntimeHealthInfo, elapsedMs?: number): void => {
    if (!isInteractiveRuntimeType(info.type)) return;
    const nextStatus = info.available ? "available" : "unavailable";
    const next: BootRuntimeProgressItem = {
      type: info.type,
      status: nextStatus,
      ...(info.version ? { version: info.version } : {}),
      ...(info.authStatus ? { authStatus: info.authStatus } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    };
    bootRuntimeItems.set(info.type, next);
    if (runtimesWarmupStatus === "running") {
      emitBootProgress("running", next);
    }
  };
  const aiAccountStore = new AiAccountStore({
    dataDir,
    db,
    antigravityBridge: options.antigravityBridge,
    homeDir: options.aiAccountHomeDir,
    env: options.aiAccountEnv,
  });
  let aiAccountWatcher: ReturnType<typeof startAiAccountWatcher> | undefined;
  let sshGatewayRef: SshGateway | undefined;
  const agentHistory = new AgentHistoryService(
    db,
    () => undefined,
    { remoteSsh: () => sshGatewayRef },
  );
  const reviewing = new Set<string>();
  /** 建议与增强分开计数，避免自动生成的建议挡住用户手动触发的 Ctrl+J。 */
  const assistingSuggestions = new Set<string>();
  const assistingEnhance = new Set<string>();
  const approvalHub = new ApprovalHub(db, eventBus);
  const workItemStore = new WorkItemStore(db, eventBus);
  const offerHub = new OfferHub(db, eventBus);
  const automationEngine = new AutomationEngine(db, eventBus);
  const tokenRegistry = new HubTokenRegistry();
  const pricingService = new ModelPricingService({
    dataDir,
    disableNetworkSync: dbPath === ":memory:",
  });
  const magpieUsage = new MagpieUsageResolver(dbPath === ":memory:" ? "" : undefined);
  const antigravityUsage = new AntigravityTranscriptUsageResolver(
    dbPath === ":memory:" ? "" : undefined
  );
  const externalUsage = new ExternalUsageService({
    db,
    dataDir,
    disabled: dbPath === ":memory:",
  });

  let actualPort = requestedPort;
  let previewPort = 0;
  const getPreviewOrigin = () => `http://${host}:${previewPort}`;
  const isLoopbackRemote = (r: http.IncomingMessage): boolean =>
    isLoopbackRemoteAddress(r.socket.remoteAddress);
  const isTrustedLocalOrigin = (r: http.IncomingMessage): boolean => {
    const origin = r.headers.origin;
    if (!origin || origin === "null" || origin === "file://") return true;
    if (origin === getPreviewOrigin()) return false;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  };
  const collabEngine = new CollabEngine(
    db,
    botRegistry,
    memoryStore,
    runtimeManager,
    approvalHub,
    tokenRegistry,
    eventBus,
    () => `http://${host}:${actualPort}/mcp`,
    settingsStore,
    dataDir,
    workItemStore,
    offerHub,
    automationEngine,
    {
      embeddingConfig: envEmbeddingConfig,
      embedder: options.conversationEmbedder,
    },
    pricingService,
    magpieUsage,
    aiAccountStore,
    antigravityUsage
  );
  const previousAccountFingerprints = new Map<AiAccountProvider, string>();
  for (const p of AI_ACCOUNT_PROVIDERS) {
    previousAccountFingerprints.set(p, aiAccountStore.getActiveAccountModelHint(p).fingerprint);
  }
  collabEngine.conversationSearch.startBackgroundBackfill();
  externalUsage.warmInBackground();
  const isPreviewOrigin = (originHeader: string): boolean => {
    if (!previewPort) return false;
    return (
      originHeader === getPreviewOrigin() ||
      originHeader === `http://127.0.0.1:${previewPort}` ||
      originHeader === `http://localhost:${previewPort}`
    );
  };
  const isAllowedGitOrigin = (originHeader?: string): boolean => {
    if (!originHeader || originHeader === "file://") return true;
    if (originHeader === "null" || isPreviewOrigin(originHeader)) return false;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(originHeader);
  };
  const getCurrentUiLocale = () => resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint());
  const resolveLocalWorkspaces = async (): Promise<WorkspaceTarget[]> => {
    const targets: WorkspaceTarget[] = [];
    const allProjects = listProjects();
    const localProjects = allProjects.filter((project) => !project.hostId && project.root);
    const remoteProjectIds = new Set(
      allProjects
        .filter((project) => Boolean(project.hostId))
        .map((project) => project.id)
    );
    for (const project of localProjects) {
      targets.push({
        id: `project:${project.id}`,
        path: project.root,
        name: project.name || path.basename(project.root),
        kind: "project",
      });
    }
    const worktreeLookups = await Promise.allSettled(
      localProjects.map(async (project) => ({
        project,
        listed: await listRegisteredWorktrees(project.root),
      }))
    );
    for (const result of worktreeLookups) {
      if (result.status !== "fulfilled") continue;
      const { project, listed } = result.value;
      for (const tree of listed.worktrees) {
        if (tree.missing) continue;
        if (tree.main) {
          targets.push({
            id: `project:${project.id}`,
            path: tree.path,
            name: project.name || path.basename(tree.path),
            kind: "project",
          });
        } else {
          targets.push({
            id: `worktree:${tree.path}`,
            path: tree.path,
            name: path.basename(tree.path) || tree.branch || project.name,
            kind: "worktree",
          });
        }
      }
    }
    const channelRows = db
      .prepare("SELECT id, name, workspace_root, project_id, host_id FROM channels WHERE archived = 0 AND workspace_root IS NOT NULL AND workspace_root != ''")
      .all() as Array<{ id: string; name: string; workspace_root: string; project_id: string | null; host_id: string | null }>;
    for (const row of channelRows) {
      if (row.host_id) continue;
      if (row.project_id && remoteProjectIds.has(row.project_id)) continue;
      if (!path.isAbsolute(row.workspace_root)) continue;
      targets.push({
        id: `channel:${row.id}`,
        path: row.workspace_root,
        name: path.basename(row.workspace_root) || row.name,
        kind: "channel",
      });
    }
    return targets;
  };
  const portsScanner =
    options.portsScanner ??
    new PortsScanner({
      resolveWorkspaces: resolveLocalWorkspaces,
    });
  const desktopMetricsBridge = new DesktopMetricsBridge();
  const systemMetricsCollector =
    options.systemMetricsCollector ??
    new SystemMetricsCollector({
      resolveWorkspaces: resolveLocalWorkspaces,
      resolveActiveAgents: async () => collabEngine.listActiveAgentSessions(),
      resolveDesktopMetrics: () => desktopMetricsBridge.request(),
    });
  const githubReader = options.githubReader ?? readGitHub;
  const gitHosts = options.gitHostService ?? createGitHostService();
  const credentialStore = options.credentialStore ?? new CredentialStore(db, getCurrentUiLocale);
  const codeHostRegistry = createDefaultCodeHostRegistry({
    gitHosts,
    githubReader,
    credentialStore,
    giteeFetchImpl: options.giteeFetchImpl,
    giteeEnv: options.giteeEnv,
    giteeBaseUrl: options.giteeBaseUrl,
    giteeRetryDelayMs: options.giteeRetryDelayMs,
    getLocale: getCurrentUiLocale,
  });
  const giteeProvider = codeHostRegistry.get("gitee") as GiteeProvider | undefined;
  collabEngine.setCodeHostRegistry(codeHostRegistry);
  // Background polling must never run anonymously for providers with a tiny rate
  // limit (Gitee allows ~60 anonymous requests/hour): only poll when a credential
  // or env token is actually configured for that provider.
  const canPollProvider = (providerId: CodeHostProviderId): boolean => {
    if (providerId === "github") return true;
    const provider = codeHostRegistry.get(providerId);
    if (!provider) return false;
    if (provider.canPoll) return provider.canPoll();
    if (provider.id === "gitee" && giteeProvider) {
      return giteeProvider.getTokenSource() !== "none";
    }
    return true;
  };
  const pulls = new GitHubPulls(db, githubReader, notificationService, getCurrentUiLocale, {
    registry: codeHostRegistry,
    canPoll: canPollProvider,
  });
  const needsYouHub = new NeedsYouHub(db, approvalHub);
  const initialSettings = settingsStore.getSettings();
  const outboundSecretGuard = new OutboundSecretGuard({
    getConfiguredSecrets: () => {
      const settings = settingsStore.getSettings();
      const prefs = settings.imGateways;
      return [
        settings.browser?.chromeRelayToken,
        prefs?.telegram.botToken,
        ...(prefs?.feishuApps.map((app) => app.appSecret) ?? []),
      ].filter((secret): secret is string => Boolean(secret));
    },
  });
  const userHooksRunner = new UserHooksRunner({
    globalHooksPath: path.join(dataDir, "hooks.json"),
    trustedWorkspaces: initialSettings.hooks?.trustedWorkspaces ?? [],
    outputGuard: outboundSecretGuard,
    onEmit: (event, channelId, failed) => {
      // The guarded turn records its own waypoint after admission.
      if (event !== "dispatch.before") collabEngine.recordRearviewWaypoint(channelId, "hook", failed);
    },
  });
  const boardEngine = new BoardEngine({
    db,
    startCardRun: async (board, card, contextText) => {
      const swarm = settingsStore.getSettings().swarm;
      if (swarm?.budgetEnabled && swarm.budgetLimitUsd) {
        const spent = computeTodaySpendUsd(db);
        const breaker = evaluateBudgetBreaker(spent, swarm.budgetLimitUsd);
        if (breaker.tripped) {
          throw new Error(`Daily budget limit reached ($${spent.toFixed(2)} / $${swarm.budgetLimitUsd.toFixed(2)})`);
        }
      }
      const botId = board.defaultBotId || botRegistry.listBots()[0]?.id || "";
      const created = collabEngine.createChannel({
        name: `[Board] ${card.title}`,
        type: "dm",
        memberBotIds: botId ? [botId] : [],
        workspaceRoot: board.workspaceRoot || "",
        maxHops: 4,
        ...(board.projectId ? { projectId: board.projectId } : {}),
      });
      // 看板在后台创建会话，需广播 channel.created，否则前端频道列表与标签栏
      // 不会出现该会话，卡片“打开会话”和通知均无法跳转。
      eventBus.emit(created.id, "channel-create", {
        type: "channel.created",
        channel: created,
      });
      await collabEngine.handleUserMessage(created.id, {
        content: contextText,
        mode: "normal",
        attachments: [],
        sourceGateway: "api",
      });
      collabEngine.recordRearviewWaypoint(created.id, "board", false);
      return { channelId: created.id };
    },
    onCardMoved: (board, card, fromColumn, toColumn) => {
      const boardProject = board.projectId
        ? db.prepare("SELECT host_id FROM projects WHERE id = ?").get(board.projectId) as { host_id?: string } | undefined
        : undefined;
      void userHooksRunner
        .emit(
          "board.card_moved",
          {
            boardId: board.id,
            cardId: card.id,
            fromColumn,
            toColumn,
            ...(card.channelId ? { channelId: card.channelId } : {}),
          },
          { workspaceRoot: boardProject?.host_id ? undefined : board.workspaceRoot || undefined }
        )
        .catch(() => {});
      if (card.channelId) {
        collabEngine.recordRearviewWaypoint(card.channelId, "board", false);
      }
    },
  });
  const referenceService = new ReferenceService(
    db,
    createDaemonReferenceResolver({
      db,
      dataDir,
      botRegistry,
      collabEngine,
      settingsStore,
      listProjects,
    })
  );
  let persistedRelayToken = initialSettings.browser?.chromeRelayToken?.trim();
  const chromeRelayHub = new ChromeRelayHub({ token: persistedRelayToken });
  collabEngine.setChromeRelayHub(chromeRelayHub);
  if (!persistedRelayToken) {
    persistedRelayToken = chromeRelayHub.getToken();
    settingsStore.setChromeRelayToken(persistedRelayToken);
  }
  const rearviewLedger = new RearviewLedger(path.join(dataDir, "rearview"));
  const mcpOAuthManager = new McpOAuthManager(db);
  const runAfterTurnPrompt = async (
    channelId: string,
    systemPrompt: string,
    prompt: string
  ): Promise<string | null> => {
    if (dbPath === ":memory:") return null;
    const channel = collabEngine.getChannel(channelId);
    if (!channel) return null;
    const bot = channel.memberBotIds[0] ? botRegistry.getBot(channel.memberBotIds[0]) : botRegistry.listBots()[0];
    if (!bot) return null;
    const rt = sideChatRuntimePicker(channel?.session?.runtimeType ?? bot.runtimeType);
    if (!rt) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    timer.unref?.();
    try {
      return await runToolFree(
        runtimeManager,
        channelId,
        {
          ...(bot.runtimeType === rt ? bot.runtimeConfig : {}),
          binary: settingsStore.getSettings().runtimeBinaryOverrides?.[rt] || (bot.runtimeType === rt ? bot.runtimeConfig.binary : undefined),
        },
        systemPrompt,
        prompt,
        controller.signal,
        rt,
        collabEngine.toolFreeDispatchCheck(channel, bot)
      );
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const afterTurnPipeline = new AfterTurnPipeline({
    db,
    isEnabled: () => Boolean(settingsStore.getSettings().afterTurn?.enabled),
    getThreshold: () => settingsStore.getSettings().afterTurn?.toolCallThreshold ?? 8,
    summarize: async ({ channelId, userPrompt, reply }) => {
      if (!reply.trim()) return null;
      const out = await runAfterTurnPrompt(
        channelId,
        "Summarize this conversation turn in ONE concise sentence (max 120 characters). Match the language of the user message. Output only the summary.",
        `User: ${userPrompt.slice(0, 1000)}\n\nAssistant: ${reply.slice(0, 3000)}`
      );
      return out?.trim() ? out.trim().slice(0, 240) : null;
    },
    extractSkill: async ({ channelId, userPrompt, reply }) => {
      if (!reply.trim()) return null;
      const raw = await runAfterTurnPrompt(
        channelId,
        "You extract reusable workflow skills. If this turn shows a repeatable multi-step technique worth saving as a SKILL.md, return ONLY strict JSON: {\"name\":\"slug-name\",\"description\":\"short description\",\"markdown\":\"---\\nname: ...\\ndescription: ...\\n---\\n\\n...\"}. Otherwise return null.",
        `User: ${userPrompt.slice(0, 1500)}\n\nAssistant: ${reply.slice(0, 6000)}`
      );
      if (!raw) return null;
      const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
      if (!trimmed || trimmed === "null") return null;
      try {
        const parsed = JSON.parse(trimmed) as { name?: string; description?: string; markdown?: string };
        if (!parsed?.name?.trim() || !parsed?.markdown?.trim()) return null;
        return {
          name: parsed.name.trim(),
          description: (parsed.description ?? "").trim(),
          markdown: parsed.markdown,
        };
      } catch {
        return null;
      }
    },
    onCandidateUpdated: (candidate) => {
      eventBus.emit("*", "skill-candidates", {
        type: "skill_candidate.updated",
        candidate,
      });
    },
  });
  const imGatewayManager = new ImGatewayManager(db, outboundSecretGuard);
  const feishuDiscoveredChatStore = new FeishuDiscoveredChatStore(db);
  const getChannelUploadLocation = (channel: ChannelRecord) => {
    if (channel.type === "group") {
      collabEngine.ensureGroupScaffold(channel.id);
      const defaultWs = getGroupWorkspaceDir(channel.id, dataDir);
      const custom = !channel.hostId && channel.workspaceRoot && path.resolve(channel.workspaceRoot) !== path.resolve(defaultWs);
      return {
        targetDir: path.join(custom ? channel.workspaceRoot : defaultWs, "uploads"),
        relPrefix: custom ? "uploads" : "workspace/uploads",
      };
    }
    const botId = channel.memberBotIds[0];
    if (!botId) return undefined;
    botRegistry.ensureBotScaffold(botId);
    return {
      targetDir: path.join(getBotWorkspaceDir(botId, dataDir), "uploads"),
      relPrefix: "workspace/uploads",
    };
  };
  const readRemotePreview = (hostId: string, root: string, file: string, readBytes: boolean) =>
    ssh.withWorkspaceFs(hostId, async (rfs) => {
      await assertRemotePathWithinRoot(rfs, root, file);
      const stat = await rfs.stat(file);
      if (!stat.isFile) throw new CodedError("server.previewNotAFile", undefined, 400);
      if (stat.size > MAX_PREVIEW_FILE_BYTES) throw new CodedError("server.fileTooLargePreview", undefined, 413);
      const content = readBytes ? await rfs.readFile(file) : Buffer.alloc(0);
      return { stat, content };
    });
  const swarmPrefsInit = initialSettings.swarm;
  const swarmStallSentinel = new SwarmStallSentinel({
    stallThresholdMs: (swarmPrefsInit?.stallThresholdMinutes ?? 3) * 60_000,
    cooldownMs: (swarmPrefsInit?.cooldownMinutes ?? 10) * 60_000,
    maxWakes: swarmPrefsInit?.maxWakes ?? 3,
  });
  const maskSettingsForApi = (s: AppSettings): AppSettings => {
    const browser = s.browser ? { ...s.browser } : undefined;
    if (browser) delete browser.chromeRelayToken;
    return {
      ...s,
      ...(browser ? { browser } : {}),
      ...(s.imGateways ? { imGateways: maskImGatewayPreferences(s.imGateways) } : {}),
    };
  };
  let imConfigGeneration = 0;
  let imGatewaysClosing = false;
  let imReconfigureActive = 0;
  let restartNotificationsDispatched = false;
  const imReconfigureWaiters: Array<() => void> = [];
  let initialImGatewaySetup: Promise<void> | undefined;
  const getImLocale = () => resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint());
  const imOfferStore = {
    getOffer: (id: string) => offerHub.getOffer(id),
    decideOffer: (id: string, input: DecideOfferInput, source: "feishu" | "telegram") => collabEngine.decideOffer(id, input, source),
  };
  const decideImOffer = (gen: number, event: ImOfferDecisionEvent): ImOfferDecisionResult => {
    if (imGatewaysClosing || gen !== imConfigGeneration) return "unavailable";
    return imGatewayManager.decideImOffer(event, getImLocale(), imOfferStore);
  };
  const syncPendingIm = (channelId?: string) => imGatewayManager.resyncPending(
    getImLocale(),
    approvalHub.listPending().map((approval) => ({
      channelId: approval.channelId,
      card: {
        approvalId: approval.id,
        summary: approval.summary,
        danger: approval.actionType === "command",
        ...(approval.detail?.toolName === "AskUserQuestion" ? { questions: readUserQuestions(approval.detail.input) } : {}),
      },
    })),
    channelId,
  ).catch((err) => {
    console.warn("[ImGatewayManager] Failed to reconcile IM cards:", outboundSecretGuard.redact(String(err)));
  });
  const recoverImConnection = (gen: number) => {
    if (imGatewaysClosing || gen !== imConfigGeneration) return;
    imGatewayManager.resumeOutbox(true);
    void syncPendingIm();
  };
  const reconfigureImGateways = async (): Promise<void> => {
    if (imGatewaysClosing) return;
    imReconfigureActive++;
    try {
      const gen = ++imConfigGeneration;
      const prefs = settingsStore.getSettings().imGateways;
      try {
        feishuDiscoveredChatStore.retainApps(prefs?.feishuApps ?? []);
      } catch {
        console.warn("[FeishuGatewayAdapter] Failed to clean up discovered chats");
      }
      await imGatewayManager.stopAll().catch(() => {});
      if (gen !== imConfigGeneration) return;
    if (prefs?.telegram.enabled && prefs.telegram.botToken) {
      const tokenBotId = telegramProviderId(prefs.telegram.botToken);
      const offsetKey = tokenBotId ? `telegram_offset:${tokenBotId}` : "telegram_offset";
      imGatewayManager.registerAdapter(
        new TelegramGatewayAdapter({
          botToken: prefs.telegram.botToken,
          getLocale: getImLocale,
          onOfferDecision: (ev) => decideImOffer(gen, ev),
          onReconnected: () => recoverImConnection(gen),
          loadOffset: () => Number(imGatewayManager.getKvState(offsetKey) ?? "0") || 0,
          saveOffset: (offset) => imGatewayManager.setKvState(offsetKey, String(offset)),
          onInboundMessage: async (ev) => {
            if (gen !== imConfigGeneration) return;
            const mapping = imGatewayManager.getInboundMapping("telegram", ev.externalId);
            if (!mapping) return;
            await collabEngine.handleUserMessage(mapping.channelId, {
              content: ev.text,
              mode: "normal",
              attachments: [],
              sourceGateway: "telegram",
            });
          },
          onApprovalDecision: async (ev) => {
            if (gen !== imConfigGeneration) return { ok: false, message: "Unavailable" };
            const mapping = imGatewayManager.getInboundMapping("telegram", ev.externalId);
            if (!mapping) return { ok: false, message: "Unmapped chat" };
            const pending = approvalHub.listPending().find((a) => a.id === ev.approvalId);
            if (!pending || pending.channelId !== mapping.channelId) {
              return { ok: false, message: "Not found in this channel" };
            }
            const decided = await approvalHub.decide(ev.approvalId, ev.decision, "telegram", "");
            if (!decided) return { ok: false, message: "Already resolved" };
            return { ok: true, message: ev.decision === "allow" ? "Approved" : "Denied" };
          },
        })
      );
    }
    for (const app of prefs?.feishuApps ?? []) {
      const appId = app.appId;
      if (!app.enabled || !appId || !app.appSecret) continue;
      imGatewayManager.registerAdapter(
        new FeishuGatewayAdapter({
          accountId: app.id,
          appId,
          appSecret: app.appSecret,
          discoveredChats: {
            load: () => feishuDiscoveredChatStore.list(app.id, appId),
            save: (chat) => {
              if (gen !== imConfigGeneration) return;
              feishuDiscoveredChatStore.save(app.id, appId, chat);
              imGatewayManager.recordFeishuChatKind(app.id, appId, chat.chatId, chat.kind);
            },
          },
          acceptsInboundAttachment: (chatId) => gen === imConfigGeneration && Boolean(imGatewayManager.getInboundMapping("feishu", chatId, app.id)),
          getLocale: getImLocale,
          onOfferDecision: (ev) => decideImOffer(gen, ev),
          onReconnected: () => recoverImConnection(gen),
          redactQuestionText: (text) => outboundSecretGuard.redact(text),
          onInboundMessage: async (ev) => {
            if (gen !== imConfigGeneration) return;
            const mapping = imGatewayManager.getInboundMapping("feishu", ev.externalId, app.id);
            if (!mapping) return;
            const attachments: AttachmentRecord[] = [];
            if (ev.attachments?.length) {
              const channel = collabEngine.getChannel(mapping.channelId);
              const location = channel && getChannelUploadLocation(channel);
              if (!location) return;
              for (const file of ev.attachments) {
                attachments.push(await saveChannelUpload(location, file.name, file.bytes, file.mimeType));
              }
            }
            await collabEngine.handleUserMessage(mapping.channelId, {
              content: ev.text,
              mode: "normal",
              attachments,
              sourceGateway: "feishu",
            });
          },
          onDesktopControlCommand: async (ev) => {
            if (gen !== imConfigGeneration) return { handled: false };
            const mapping = imGatewayManager.getInboundMapping("feishu", ev.externalId, app.id);
            if (!mapping) return { handled: false };
            const locale = resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint());
            if (ev.action === "status") {
              return {
                handled: true,
                message: formatDaemonStatusMessage(
                  {
                    status: desktopControl.getStatus(),
                    uptimeMs: desktopControl.getUptimeMs(),
                  },
                  locale
                ),
              };
            }
            const result = await desktopControl.request(ev.action, {
              force: ev.force,
              source: "gateway",
              deferUntilIdle: false,
              origin: {
                source: "gateway",
                platform: "feishu",
                accountId: app.id,
                externalId: ev.externalId,
                channelId: mapping.channelId,
                command: ev.action === "restart" ? (ev.force ? "/restart force" : "/restart") : "/reload",
                locale,
              },
            });
            return {
              handled: true,
              message: formatDesktopControlResult(result, locale, { includeFeishuForceHint: true }),
            };
          },
          onApprovalDecision: async (ev) => {
            const mapping = imGatewayManager.getInboundMapping("feishu", ev.externalId, app.id);
            if (!mapping) return { ok: false, message: "Unmapped chat" };
            const pending = approvalHub.listPending().find((a) => a.id === ev.approvalId);
            if (!pending || pending.channelId !== mapping.channelId) {
              const row = db
                .prepare("SELECT channel_id, status FROM approvals WHERE id = ?")
                .get(ev.approvalId) as { channel_id: string; status: string } | undefined;
              if (row && row.channel_id === mapping.channelId && row.status !== "pending") {
                return { ok: false, message: row.status === "expired" ? "Expired" : "Already resolved" };
              }
              return { ok: false, message: "Not found in this channel" };
            }
            const decided = await approvalHub.decide(ev.approvalId, ev.decision, "feishu", "", ev.answers);
            if (!decided) return { ok: false, message: "Already resolved" };
            return { ok: true, message: ev.decision === "allow" ? "Approved" : "Denied" };
          },
        })
      );
    }
    if (gen === imConfigGeneration) {
      await imGatewayManager.startAll().catch(() => {});
      if (gen === imConfigGeneration) {
        recoverImConnection(gen);
      }
    }
    } finally {
      imReconfigureActive--;
      if (imReconfigureActive === 0) {
        const waiters = imReconfigureWaiters.splice(0);
        for (const resolve of waiters) resolve();
      }
    }
  };
  const stallInFlight = new Set<string>();
  const runSwarmStallTick = () => {
    const swarm = settingsStore.getSettings().swarm;
    if (swarm?.stallEnabled === false) return;
    swarmStallSentinel.setOptions({
      stallThresholdMs: (swarm?.stallThresholdMinutes ?? 3) * 60_000,
      cooldownMs: (swarm?.cooldownMinutes ?? 10) * 60_000,
      maxWakes: swarm?.maxWakes ?? 3,
    });
    if (swarm?.budgetEnabled && swarm.budgetLimitUsd) {
      const breaker = evaluateBudgetBreaker(computeTodaySpendUsd(db), swarm.budgetLimitUsd);
      if (breaker.tripped) return;
    }
    for (const ch of collabEngine.listChannels()) {
      if (ch.type !== "group" || ch.archived || stallInFlight.has(ch.id)) continue;
      const anyBusy = Boolean(ch.session?.busy) || collabEngine.hasOpenSubsession(ch.id);
      const pendingDeliveries = collabEngine.getPendingDeliveryCount(ch.id);
      const openItems = workItemStore
        .listItems({ channelId: ch.id })
        .some((item) => item.status !== "done" && item.status !== "cancelled");
      const hasOpenWork = openItems;
      const res = swarmStallSentinel.evaluate(ch.id, { anyBusy, pendingDeliveries, hasOpenWork });
      if (!res.shouldWake) continue;
      const masterBot = ch.memberBotIds
        .map((id) => botRegistry.getBot(id))
        .find((b) => b?.isMaster);
      if (!masterBot) continue;
      stallInFlight.add(ch.id);
      const thresholdMin = swarm?.stallThresholdMinutes ?? 3;
      const prompt = `[Swarm Sentinel] 检测到群聊已连续空闲约 ${thresholdMin} 分钟且仍有未完成工作项/子任务。请检查待办进展并推进下一步（第 ${res.wakeCount} 次提醒）。`;
      void collabEngine
        .handleUserMessage(ch.id, {
          content: prompt,
          mode: "normal",
          attachments: [],
          sourceGateway: "api",
        })
        .catch(() => {})
        .finally(() => stallInFlight.delete(ch.id));
    }
  };
  const swarmStallTimer = setInterval(runSwarmStallTick, 30_000);
  swarmStallTimer.unref();

  // Formation orchestrator + engine port adapter (Phase 2)
  const formationEnginePort: FormationEnginePort = {
    validateWorktreeBase: async (directory) => {
      try {
        await listRegisteredWorktrees(directory);
      } catch {
        throw new CodedError("collab.gitWorkspaceNotFound", { dir: directory }, 404);
      }
    },
    createWorktree: async (botId, channelId, branch, baseDirectory) => {
      const res = await collabEngine.createWorktree(
        { botId, channelId, traceId: `formation_wt_${branch}`, hopDepth: 0, issuedAt: Date.now() },
        { branch, baseDirectory }
      );
      return { path: String(res.path), branch: String(res.branch) };
    },
    sendToBotAsMaster: async (masterBotId, groupChannelId, params) => {
      const res = await collabEngine.sendToBot(
        { botId: masterBotId, channelId: groupChannelId, traceId: `formation_send_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, hopDepth: 0, issuedAt: Date.now() },
        {
          targetBotId: params.targetBotId,
          message: params.message,
          title: params.title,
          sessionMode: params.sessionMode,
          targetSessionId: params.targetSessionId,
          workspaceRoot: params.workspaceRoot,
          expectedWrite: params.expectedWrite,
          runtimeType: isInteractiveRuntimeType(params.runtimeType) ? params.runtimeType : undefined,
          model: params.model,
          reasoningEffort: params.reasoningEffort as never,
          approvalPolicy: params.approvalPolicy,
          waitReply: false,
          notifyOnComplete: true,
          timeoutSec: 300,
          formationId: params.formationId,
          formationRole: params.formationRole,
          formationStep: params.formationStep,
          formationManaged: {
            formationId: params.formationId,
            memberId: params.formationManagedSlot.memberId,
            role: params.formationRole,
            step: params.formationStep,
            isRework: params.formationManagedSlot.isRework,
          },
        } as Parameters<CollabEngine["sendToBot"]>[1]
      );
      return {
        dispatchId: res.dispatch_id ? String(res.dispatch_id) : undefined,
        targetChannelId: String(res.target_channel_id || res.message_id || ""),
        workspaceRoot: res.workspace_root ? String(res.workspace_root) : undefined,
        worktreeBranch: res.worktree_branch ? String(res.worktree_branch) : undefined,
        runtimeType: params.runtimeType || "",
        model: params.model || undefined,
      };
    },
    cancelDispatchById: async (dispatchId) => {
      await collabEngine.cancelDispatchByIdInternal(dispatchId);
    },
    cancelSessionTurn: async (channelId) => {
      await collabEngine.cancelChannel(channelId, { drainQueue: false });
    },
    postNotice: (channelId, traceId, content) => {
      collabEngine.postSystemNotice(channelId, traceId, content);
    },
    upsertFormationTimelineBlock: (groupChannelId, formation, members) => {
      const resolution = formation.resolution as { winnerMemberId?: string; mergeRef?: string };
      collabEngine.upsertFormationCard({
        id: formation.id,
        channelId: groupChannelId,
        template: formation.template,
        title: formation.title,
        status: formation.status,
        goal: formation.goal,
        itemId: formation.itemId,
        maxReviewRounds: formation.maxReviewRounds,
        winnerMemberId: resolution.winnerMemberId,
        mergeRef: resolution.mergeRef,
        ...(formation.resolution.blockedBy === "budget" ? { blockedBy: "budget" as const } : {}),
        members: members.map((m) => ({
          memberId: m.id,
          botId: m.botId,
          role: m.role,
          step: m.step,
          status: m.status,
          runtimeType: m.runtimeType || undefined,
          model: m.model || undefined,
          worktreeBranch: m.worktreeBranch || undefined,
          verdict: m.verdict || undefined,
          round: m.round,
          targetChannelId: m.targetChannelId || undefined,
          workspaceRoot: m.workspaceRoot || undefined,
          summary: m.summary ? m.summary.slice(0, 240) : undefined,
        })),
      });
    },
    emitFormationUpdated: () => {
      // Emitted by upsertFormationCard above (formation.updated + message.updated)
    },
    wakeMaster: ({ groupChannelId, masterBotId, prompt, traceId }) => {
      collabEngine.wakeMasterForFormation(groupChannelId, masterBotId, prompt, traceId);
    },
    getChannelRecord: (channelId) => {
      const ch = collabEngine.getChannel(channelId);
      if (!ch) return undefined;
      return { id: ch.id, type: ch.type, masterBotId: ch.masterBotId, projectId: ch.projectId, workspaceRoot: ch.workspaceRoot, hostId: ch.hostId, sourceGroupId: ch.sourceGroupId ?? null };
    },
    getBotInfo: (botId) => {
      const b = botRegistry.getBot(botId);
      if (!b) return undefined;
      return { id: b.id, enabled: b.enabled, isMaster: b.isMaster, runtimeType: b.runtimeType, model: b.runtimeConfig.model };
    },
    listEnabledBots: () =>
      botRegistry.listBots().map((b) => ({ id: b.id, enabled: b.enabled, isMaster: b.isMaster, runtimeType: b.runtimeType, model: b.runtimeConfig.model })),
    computeTodaySpendUsd: () => computeSwarmTodaySpendUsd(db),
    getBudgetLimitUsd: () => {
      const swarm = settingsStore.getSettings().swarm;
      return swarm?.budgetEnabled ? swarm.budgetLimitUsd : undefined;
    },
    getLocale: () => collabEngine.currentAgentLanguage(),
    getMessageContentByDispatch: (dispatchId) => collabEngine.getMessageTextForDispatch(dispatchId),
  };
  const formationOrchestrator = new FormationOrchestrator(collabEngine.getFormationStore(), formationEnginePort);
  collabEngine.setFormationOrchestrator(formationOrchestrator);
  const formationWatchdogTimer = setInterval(() => {
    void formationOrchestrator.tick().catch((err) => console.error("[formation] watchdog tick failed", err));
  }, 30_000);
  formationWatchdogTimer.unref();

  collabEngine.setAlmaExtensions({
    boardEngine,
    referenceService,
    afterTurnPipeline,
    rearviewLedger,
    userHooksRunner,
    mcpOAuthManager,
    onDispatchStarted: async (event) => {
      const settings = settingsStore.getSettings();
      if (settings.imGateways?.notifyOnDispatch === false) return;
      if (initialImGatewaySetup) await initialImGatewaySetup;
      const botName = botRegistry.getBot(event.botId)?.name || event.botId;
      const locale = resolveUiLocale(settings.uiLocale, getSystemLocaleHint());
      await imGatewayManager.sendDispatchStarted(event, botName, locale);
    },
    enqueueDispatchResult: (event) => {
      const settings = settingsStore.getSettings();
      const botName = botRegistry.getBot(event.botId)?.name || event.botId;
      const locale = resolveUiLocale(settings.uiLocale, getSystemLocaleHint());
      imGatewayManager.enqueueDispatchResult(event, botName, locale);
    },
    listProjects,
  });
  const prCiWatcher = new PrCiWatcher({
    db,
    registry: codeHostRegistry,
    getGitPreferences: () => {
      const git = settingsStore.getSettings().git;
      return {
        autoFixCi: Boolean(git?.autoFixCi),
        autoFixCiMaxRetries: git?.autoFixCiMaxRetries ?? 3,
      };
    },
    isChannelBusy: (channelId) => Boolean(collabEngine.getChannel(channelId)?.session?.busy),
    sendFixPrompt: async (channelId, prompt) => {
      await collabEngine.handleUserMessage(channelId, {
        content: prompt,
        mode: "normal",
        attachments: [],
        sourceGateway: "api",
      });
    },
    needsYouHub,
    getLocale: getCurrentUiLocale,
    getAgentLocale: () => collabEngine.currentAgentLanguage(),
  });
  const { projectRuns, checkpoints } = collabEngine;
  const windowOccupancy = new WindowOccupancy(
    () => resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint())
  );
  const restartMarkerStore = new DesktopRestartMarkerStore(db);
  const desktopControl = options.desktopControl ?? new DesktopControlService({
    hasActiveWork: () => collabEngine.hasActiveWork(),
    markerStore: restartMarkerStore,
  });
  desktopControl.setHasActiveWork(() => collabEngine.hasActiveWork(), { onlyIfUnset: true });
  desktopControl.setMarkerStore(restartMarkerStore, { onlyIfUnset: true });
  collabEngine.setDesktopControl(desktopControl);
  const recovery = new CheckpointRecovery(db, collabEngine,
    options.windowOccupancy ?? (async target => {
      const reasons = await windowOccupancy.verify(target);
      return { checkedAt: Date.now(), reasons };
    }),
    options.windowOccupancy ? undefined : target => windowOccupancy.reasons(target));
  const checkpointCleanup = setInterval(() => checkpoints.clean(), 60 * 60_000);
  checkpointCleanup.unref();
  // Auto-archive DM sessions (bot + project, never group chats) inactive for over 5 days.
  const runAutoArchiveSweep = () => {
    try {
      const archived = collabEngine.autoArchiveInactiveSessions();
      if (archived.length > 0) {
        console.log(`[auto-archive] 已自动归档 ${archived.length} 个 5 天未活跃的会话`);
      }
    } catch (err) {
      console.error("[auto-archive] 自动归档失败", err);
    }
  };
  const autoArchiveInitialTimer = setTimeout(runAutoArchiveSweep, 10_000);
  autoArchiveInitialTimer.unref();
  const autoArchiveTimer = setInterval(runAutoArchiveSweep, AUTO_ARCHIVE_SWEEP_INTERVAL_MS);
  autoArchiveTimer.unref();
  automationEngine.setExecutor((auto, options) => collabEngine.runAutomation(auto, options));
  if (options.startAutomationScheduler !== false) {
    automationEngine.start();
  }
  const hubMcpHandler = new HubMcpHandler(collabEngine);
  const ssh = new SshGateway(db, dataDir, id => collabEngine.getTerminalAuthStore().unregisterTerminal(id), options.sshHome);
  sshGatewayRef = ssh;
  collabEngine.setSshGateway(ssh);

  if (options.seedDefaults === true) {
    const initialLocale = resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint());
    botRegistry.seedDefaultsIfEmpty(initialLocale);
    botRegistry.syncBuiltinSeedsForLocale(initialLocale);
  }
  // 一次性幂等迁移旧版各 Bot 的 MEMORY.md 到 SQLite（SQLite 为唯一真相源）
  memoryStore.migrateAllLegacyMarkdown(botRegistry.listBots().map((b) => b.id));
  collabEngine.ensureAllGroupScaffolds();

  // 启动时清理历史遗留的未引用上传文件（只删超过保留期的孤儿文件）。
  // 删除不可逆，保留 HAOAGENT_DISABLE_UPLOAD_GC=1 作为逃生开关。
  if (process.env.HAOAGENT_DISABLE_UPLOAD_GC !== "1") {
    try {
      const gc = pruneOrphanUploads(db, dataDir);
      if (gc.removed.length > 0) {
        console.log(`[upload-gc] 已清理 ${gc.removed.length} 个未发送的上传文件`);
      }
    } catch (err) {
      console.error("[upload-gc] 清理孤儿上传文件失败", err);
    }
  }

  let watcher: MemoryFileWatcher | null = null;
  // SQLite 已作为唯一真相源，仅在显式开启 watchMemoryFiles === true 时兼容旧文件监听
  if (options.watchMemoryFiles === true) {
    watcher = new MemoryFileWatcher(path.join(dataDir, "bots"), memoryStore);
    watcher.start();
  }

  function reviewGuideConfig(channel: ChannelRecord) {
    const bot = channel.type === "dm" && botRegistry.getBot(channel.memberBotIds[0]);
    const config = bot && bot.runtimeType === "claude-sdk" ? bot.runtimeConfig : {};
    const binary = config.binary || settingsStore.getSettings().runtimeBinaryOverrides?.["claude-sdk"];
    const model = channel.session?.runtimeType === "claude-sdk" ? channel.session.model || config.model : config.model;
    return { binary, model, env: config.env };
  }

  /**
   * 输入框辅助（下一步建议 / 提示词增强）用的无工具旁路运行时。
   * 跟随会话所在引擎与模型，但强制最低思考档位——这类任务不需要推理，省钱也更快。
   * 只有当模型明确上报了支持的档位时才传 effort；否则不传，沿用模型默认，
   * 避免把一个模型并不认识的档位塞给它导致整次调用失败。
   */
  function composerAssistRuntime(channel: ChannelRecord) {
    const botId = channel.type === "dm" ? channel.memberBotIds[0] : channel.masterBotId || channel.memberBotIds[0];
    const bot = botId ? botRegistry.getBot(botId) : undefined;
    if (!bot || !bot.enabled) return null;
    const parentType = channel.session?.runtimeType ?? bot.runtimeType;
    const runtimeType = sideChatEngine(parentType);
    const base = runtimeType === bot.runtimeType ? bot.runtimeConfig : {};
    const session = parentType === runtimeType ? channel.session : undefined;
    const model = session?.model || base.model;
    const modelOption = runtimeManager.getCachedHealth().find((r) => r.type === runtimeType)?.models
      ?.find((m) => m.id === model);
    // 运行时上报的档位顺序不保证由弱到强（各 adapter 保留上游顺序），必须按强度排名后再取最弱档。
    const efforts = modelOption
      ? sortReasoningEfforts(getModelReasoningEfforts(modelOption, runtimeType))
      : [];
    const binary = base.binary || settingsStore.getSettings().runtimeBinaryOverrides?.[runtimeType];
    return {
      runtimeType,
      config: { binary, model, ...(efforts.length > 0 ? { reasoningEffort: efforts[0] } : {}), env: base.env },
      checkDispatchBefore: collabEngine.toolFreeDispatchCheck(channel, bot),
    };
  }

  function previewRoot(channel: ChannelRecord) {
    if (channel.type === "group") return channel.workspaceRoot || getGroupWorkspaceDir(channel.id, dataDir);
    const id = channel.memberBotIds[0];
    if (!id) return channel.workspaceRoot || getGroupWorkspaceDir(channel.id, dataDir);
    const fallback = getBotWorkspaceDir(id, dataDir);
    const cwd = channel.workspaceRoot || botRegistry.getBot(id)?.workspaceRoot || expandHomePath(settingsStore.getSettings().defaultWorkspaceRoot) || fallback;
    // Only legacy dispatched subsessions recover the project named by their task; normal DMs keep their bound cwd.
    if (!channel.projectId && channel.session?.parentSessionId && [fallback, getBotDir(id, dataDir)].some(root => !path.relative(root, cwd))) {
      const first = db.prepare(`SELECT content FROM messages WHERE channel_id = ? AND sender_type = 'user' ORDER BY id LIMIT 1`)
        .get(channel.id) as { content: string } | undefined;
      if (first) return taskProject(first.content) ?? cwd;
    }
    return cwd;
  }

  function resolveChannelAttachmentRoots(channelId: string): AttachmentRootCandidates {
    const channel = collabEngine.getChannel(channelId);
    if (!channel) return {};
    const wsRoot = previewRoot(channel);
    if (channel.type === "group") {
      const groupDir = getGroupDir(channel.id, dataDir);
      const defaultWs = getGroupWorkspaceDir(channel.id, dataDir);
      const useCustomDir =
        Boolean(channel.workspaceRoot) &&
        path.resolve(channel.workspaceRoot) !== path.resolve(defaultWs);
      return {
        workspaceRoot: wsRoot,
        baseRoot: groupDir,
        fallbackRoots: useCustomDir ? [channel.workspaceRoot] : [defaultWs],
      };
    }
    const botId = channel.memberBotIds[0];
    const botDir = botId ? getBotDir(botId, dataDir) : undefined;
    return {
      workspaceRoot: wsRoot,
      baseRoot: botDir ?? wsRoot,
      fallbackRoots: botDir ? [wsRoot] : [],
    };
  }

  function readMessageAttachments(messageId: string): AttachmentRecord[] {
    try {
      const row = db
        .prepare("SELECT attachments_json FROM messages WHERE id = ?")
        .get(messageId) as { attachments_json?: string } | undefined;
      if (!row?.attachments_json) return [];
      const parsed = JSON.parse(row.attachments_json);
      return Array.isArray(parsed) ? (parsed as AttachmentRecord[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * A DM workspace is editable only when it is explicitly bound: an archived
   * session or a dispatched task that merely mentioned another repository stays
   * preview-only, matching the file write route.
   */
  function isWorkspaceEditable(channel: ChannelRecord, browseDir: string): boolean {
    if (channel.type !== "dm" || channel.archived) return false;
    const parentId = channel.session?.parentSessionId;
    const parent = parentId ? collabEngine.getChannel(parentId) : null;
    const inferred = Boolean(parentId) && !channel.projectId && !channel.worktreeBranch &&
      (!parent || !parent.workspaceRoot || path.relative(parent.workspaceRoot, browseDir) !== "");
    return !inferred;
  }

  function normalizeAt(value: string | null, fallback: string): string | undefined {
    if (value == null || value === "") return fallback;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }

  function resolveRequestLocale(req: IncomingMessage): ResolvedUiLocale {
    const header = parseLocaleHeader(req);
    if (header) return header;
    try {
      return resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint());
    } catch {
      return resolveUiLocale("system", getSystemLocaleHint());
    }
  }

  /**
   * Respond to a caught error from a route-local try/catch. CodedError keeps its
   * status code, structured code, params and request locale; plain Error strings
   * retain the legacy `{ error: message }` shape.
   */
  function sendCaughtError(
    res: ServerResponse,
    req: IncomingMessage,
    statusCode: number,
    error: unknown,
    fallbackMessage?: string
  ): void {
    const locale = resolveRequestLocale(req);
    if (error instanceof CodedError) {
      sendError(res, req, error.statusCode, error.code, error.params, locale);
      return;
    }
    const message =
      error instanceof Error && error.message
        ? error.message
        : fallbackMessage ?? formatMessage("server.unknownErrorType", locale);
    const status =
      error && typeof error === "object" && "statusCode" in error && typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : statusCode;
    sendJson(res, status, { error: message });
  }

  let getWsMetrics: (() => WsBroadcastMetrics) | null = null;
  const memoryMonitor = new DaemonMemoryMonitor();
  const httpGuard = new DaemonHttpGuard({
    onOverload: (res, req) => {
      sendError(res, req, 503, "server.overloaded", undefined, resolveRequestLocale(req));
    },
    onTimeout: (res, req, timeoutMs) => {
      sendError(res, req, 504, "server.requestTimeout", { timeoutMs }, resolveRequestLocale(req));
    },
  });

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        // 必须包含前端实际会发送的自定义头，否则浏览器预检失败、请求直接被拦掉。
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Haoagent-Review, X-HaoAgent-Locale",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${host}:${actualPort}`);
    const pathname = url.pathname;

    await httpGuard.run(req, res, pathname, async () => {
    try {
      const side = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/side-chats$/);
      if (side) {
        const id = decodeURIComponent(side[1]);
        const channel = collabEngine.getChannel(id);
        if (!channel) return sendError(res, req, 404, "session.parentNotFound", undefined, resolveRequestLocale(req));
        const chats = collabEngine.sideChats;
        if (req.method === "GET") return sendJson(res, 200, { chats: chats.list(id) });
        if (req.method !== "POST") return sendError(res, req, 405, "method.notAllowed", undefined, resolveRequestLocale(req));
        const input = await readJsonBody(req) as Record<string, unknown> | null;
        if (!input || typeof input !== "object") return sendError(res, req, 400, "server.sideChatInvalidParams", undefined, resolveRequestLocale(req));
        try {
          const { action, id: child, messageId, selection, draft, revision, question, turnId } = input;
          if (action === "open" && typeof messageId === "string" && (selection === undefined || typeof selection === "string")) {
            const chat = collabEngine.openSideChat(id, previewRoot(channel), messageId, selection);
            return sendJson(res, 200, { chat });
          }
          if (typeof child === "string") {
            if (action === "wait") return sendJson(res, 200, { chat: await chats.wait(id, child) });
            if (action === "stop" && typeof turnId === "string") {
              return sendJson(res, 200, { chat: await chats.stop(id, child, turnId) });
            }
            if (action === "draft" && typeof draft === "string" && typeof revision === "number") {
              return sendJson(res, 200, { chat: chats.draft(id, child, draft, revision) });
            }
            if (action === "ask" && typeof question === "string" && typeof revision === "number") {
              if (req.headers["x-haoagent-review"] !== "confirm") return sendError(res, req, 403, "server.sideChatConfirmRequired", undefined, resolveRequestLocale(req));
              return sendJson(res, 202, { chat: chats.ask(id, child, question, revision,
                sourceId => collabEngine.sideChatRuntime(channel, sourceId)) });
            }
          }
          return sendError(res, req, 400, "server.sideChatInvalidAction", undefined, resolveRequestLocale(req));
        } catch (error) {
          return sendCaughtError(res, req, 409, error, "旁聊操作失败");
        }
      }
      const checkpointRoute = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/checkpoints(?:\/([^/]+))?$/);
      if (checkpointRoute && (req.method === "GET" || req.method === "POST")) {
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.checkpointLocalOnly", undefined, resolveRequestLocale(req));
        }
        const channelId = decodeURIComponent(checkpointRoute[1]);
        const id = checkpointRoute[2];
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "POST") {
          if (!id || req.headers.authorization !== "Confirm-Checkpoint" || !req.headers["content-type"]?.startsWith("application/json")) {
            return sendError(res, req, 403, "server.checkpointConfirmRequired", undefined, resolveRequestLocale(req));
          }
          const body = await readJsonBody(req) as Record<string, unknown> | null;
          if (!body || (body.action !== "restore" && body.action !== "undo") ||
              typeof body.confirmation !== "string" || typeof body.previewVersion !== "string") {
            return sendError(res, req, 400, "server.checkpointMissingVersion", undefined, resolveRequestLocale(req));
          }
          try {
            const record = await recovery.execute(channelId, decodeURIComponent(id), {
              action: body.action, confirmation: body.confirmation, previewVersion: body.previewVersion,
            });
            return sendJson(res, 200, { record });
          } catch (error) {
            return sendCaughtError(res, req, 409, error, "检查点已变化，请重新检查");
          }
        }
        if (!id) return sendJson(res, 200, { checkpoints: checkpoints.list(channelId, url.searchParams.get("turn") ?? "") });
        try { return sendJson(res, 200, await recovery.preview(channelId, decodeURIComponent(id))); }
        catch { return sendError(res, req, 404, "server.checkpointNotFound", undefined, resolveRequestLocale(req)); }
      }
      const review = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/review-guide$/);
      if (review && req.method === "POST") {
        const id = decodeURIComponent(review[1]);
        const channel = collabEngine.getChannel(id);
        if (!channel) return sendError(res, req, 404, "server.sessionNotFound", undefined, resolveRequestLocale(req));
        if (req.headers["x-haoagent-review"] !== "confirm") return sendError(res, req, 403, "server.reviewConfirmRequired", undefined, resolveRequestLocale(req));
        const files = reviewInput(await readJsonBody(req));
        if (!files) return sendError(res, req, 400, "server.reviewScopeInvalid", undefined, resolveRequestLocale(req));
        if (reviewing.has(id)) return sendError(res, req, 409, "server.reviewBusy", undefined, resolveRequestLocale(req));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60000);
        res.once("close", () => controller.abort());
        reviewing.add(id);
        try {
          const steps = await generateReview(runtimeManager, id, reviewGuideConfig(channel), files, controller.signal,
            collabEngine.toolFreeDispatchCheck(channel));
          if (!res.destroyed) sendJson(res, 200, { steps });
        } catch (error) {
          if (!res.destroyed && error instanceof CodedError && error.code === "hooks.dispatchBlocked") {
            return sendCaughtError(res, req, 403, error);
          }
          if (!res.destroyed) sendJson(res, 502, { error: controller.signal.aborted ? "导览生成超时" :
            "Claude SDK 不可用或导览格式不完整，请检查登录和模型设置后重试" });
        } finally {
          clearTimeout(timer);
          reviewing.delete(id);
        }
        return;
      }
      const assist = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/composer-(suggestions|enhance)$/);
      if (assist && req.method === "POST") {
        // 这两个接口会把最近对话与文件路径发给模型，必须只允许本机工作台调用。
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.composerAssistLocalOnly", undefined, resolveRequestLocale(req));
        }
        const id = decodeURIComponent(assist[1]);
        const channel = collabEngine.getChannel(id);
        if (!channel) return sendError(res, req, 404, "server.sessionNotFound", undefined, resolveRequestLocale(req));
        const runtime = composerAssistRuntime(channel);
        if (!runtime) return sendError(res, req, 409, "server.botUnavailable", undefined, resolveRequestLocale(req));
        const enhance = assist[2] === "enhance";
        // 同一会话同一时间只跑一次同类请求：建议会在每轮结束后自动触发，并发只会白花钱。
        // 建议与增强分开计数，否则自动生成的建议会挡住用户手动按的 Ctrl+J。
        const inflight = enhance ? assistingEnhance : assistingSuggestions;
        if (inflight.has(id)) {
          return sendJson(res, 409, { error: enhance ? "上一次提示词增强仍在生成，请稍后重试" :
            "上一条辅助请求仍在生成，请稍后重试" });
        }
        const body = await readJsonBody(req);
        const context = buildComposerContext(collabEngine.listMessages(id, 12));
        if (enhance && !isEnhanceDraft(body)) return sendError(res, req, 400, "server.draftInvalidLength", undefined, resolveRequestLocale(req));
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), enhance ? 60000 : 45000);
        res.once("close", () => controller.abort());
        inflight.add(id);
        try {
          if (enhance) {
            const text = await generateEnhanced(runtimeManager, id, runtime.config, runtime.runtimeType,
              context, (body as { draft: string }).draft, controller.signal, runtime.checkDispatchBefore);
            if (!res.destroyed) sendJson(res, 200, { text });
          } else {
            const suggestions = await generateSuggestions(runtimeManager, id, runtime.config, runtime.runtimeType,
              context, controller.signal, runtime.checkDispatchBefore);
            if (!res.destroyed) sendJson(res, 200, { suggestions });
          }
        } catch (error) {
          if (!res.destroyed && error instanceof CodedError && error.code === "hooks.dispatchBlocked") {
            return sendCaughtError(res, req, 403, error);
          }
          if (!res.destroyed) sendJson(res, 502, { error: controller.signal.aborted ? "生成超时" :
            "模型不可用或返回格式不完整，请检查登录和模型设置后重试" });
        } finally {
          clearTimeout(timer);
          inflight.delete(id);
        }
        return;
      }
      if (pathname === "/api/v1/thought-translation" && req.method === "POST") {
        const input = await readJsonBody(req);
        if (!isTranslation(input)) return sendError(res, req, 400, "server.translationInvalidParams", undefined, resolveRequestLocale(req));
        const controller = new AbortController();
        res.once("close", () => controller.abort());
        try {
          const text = await translateThought(input, controller.signal);
          if (!res.destroyed) sendJson(res, 200, { text });
        } catch {
          if (!res.destroyed) sendError(res, req, 502, "server.translationUnavailable", undefined, resolveRequestLocale(req));
        }
        return;
      }
      if (pathname === "/api/v1/usage" && req.method === "GET") {
        const from = normalizeAt(url.searchParams.get("from"), "");
        const to = normalizeAt(url.searchParams.get("to"), "9999");
        const page = Number(url.searchParams.get("page") ?? 0);
        const botFilter = url.searchParams.get("botId")?.trim() ?? "";
        const modelFilter = url.searchParams.get("model")?.trim() ?? "";
        const sourceFilter = url.searchParams.get("source")?.trim() ?? "";
        const projectFilter = url.searchParams.get("project")?.trim() ?? "";
        const hasScopeParam = url.searchParams.has("scope");
        const rawScope = url.searchParams.get("scope")?.trim() ?? "";
        const includeGlobalMeta = hasScopeParam || Boolean(sourceFilter) || Boolean(projectFilter);
        const scope: "internal" | "all" | "external" = hasScopeParam
          ? (rawScope as "internal" | "all" | "external")
          : includeGlobalMeta
            ? "all"
            : "internal";
        if (scope !== "internal" && scope !== "all" && scope !== "external") {
          return sendError(res, req, 400, "server.invalidUsageScope", undefined, resolveRequestLocale(req));
        }
        if (from === undefined || to === undefined) return sendError(res, req, 400, "server.invalidTimeRange", undefined, resolveRequestLocale(req));
        if (!Number.isSafeInteger(page) || page < 0 || page > 1e8) return sendError(res, req, 400, "server.invalidPage", undefined, resolveRequestLocale(req));
        if (includeGlobalMeta && scope !== "internal") {
          externalUsage.refreshIfStale();
        }
        const includeInternal = scope !== "external";
        const includeExternal = scope !== "internal";
        const attributeProject = includeGlobalMeta ? buildProjectAttributor(db) : null;
        const channelProjects = includeGlobalMeta && attributeProject
          ? buildChannelProjectMap(db, attributeProject)
          : null;
        const dimensions = "bot_id AS botId, channel_id AS channelId, runtime, model";
        const range = "FROM token_usage WHERE at >= ? AND at < ?";
        const routedUsage =
          "(LOWER(model) LIKE 'group/%' OR event_key GLOB 'magpie:*' OR event_key GLOB 'agy:*' OR (runtime = 'antigravity' AND LOWER(model) LIKE '%orchestrator%'))";
        const detailColumns = `${dimensions}, at, input, output, cached,
          cache_write AS cacheWrite, reported_cost_usd AS reportedCostUsd,
          aggregated, event_key AS eventKey, 1 AS records`;
        type RawUsageRow = {
          rowId?: number;
          botId: string;
          channelId: string;
          runtime: string;
          model: string;
          at: string;
          input: number;
          output: number;
          cached: number | null;
          cacheWrite: number | null;
          reportedCostUsd: number | null;
          aggregated: number | null;
          eventKey?: string;
          records: number;
        };
        type UsageResponseRow = {
          botId: string;
          channelId: string;
          runtime: string;
          model: string;
          at: string;
          input: number;
          output: number;
          cached: number | null;
          cacheWrite: number | null;
          records: number;
          costUsd: number | null;
          costSource: "reported" | "catalog" | "builtin" | "unknown";
          source?: string;
          origin?: "internal" | "external";
          projectKey?: string;
          projectName?: string;
          cwd?: string;
          meta?: string;
        };

        // Lazy-loaded session lookup for resolving historical `group/*` records via local Magpie usage.jsonl
        let sessionByChannelBot: Map<string, string[]> | null = null;
        let sessionByChannel: Map<string, string[]> | null = null;
        const getSessionIds = (channelId: string, botId: string): string[] => {
          if (!sessionByChannelBot) {
            sessionByChannelBot = new Map();
            sessionByChannel = new Map();
            const sRows = db
              .prepare("SELECT channel_id, bot_id, external_session_id FROM runtime_sessions")
              .all() as Array<{ channel_id: string; bot_id: string; external_session_id: string }>;
            for (const s of sRows) {
              if (!s.external_session_id) continue;
              const k = `${s.channel_id}\0${s.bot_id}`;
              const byBot = sessionByChannelBot.get(k) ?? [];
              byBot.push(s.external_session_id);
              sessionByChannelBot.set(k, byBot);
              const byCh = sessionByChannel.get(s.channel_id) ?? [];
              byCh.push(s.external_session_id);
              sessionByChannel.set(s.channel_id, byCh);
            }
          }
          return sessionByChannelBot.get(`${channelId}\0${botId}`) ?? sessionByChannel?.get(channelId) ?? [];
        };

        const enrichRow = (r: RawUsageRow, aggregated?: boolean): UsageResponseRow => {
          const records = Number(r.records) || 1;
          const resolved = pricingService.resolveUsageCost({
            model: r.model,
            runtime: r.runtime,
            input: Number(r.input) || 0,
            output: Number(r.output) || 0,
            cached: r.cached,
            cacheWrite: r.cacheWrite,
            reportedCostUsd: r.reportedCostUsd,
            records,
            aggregated: aggregated ??
              (records > 1 || isUsageRecordAggregated(r.runtime, r.aggregated, r.eventKey)),
          });
          const proj = channelProjects ? channelProjects.resolveChannelProject(r.channelId) : undefined;
          return {
            botId: r.botId,
            channelId: r.channelId,
            runtime: r.runtime,
            model: r.model,
            at: r.at,
            input: Number(r.input) || 0,
            output: Number(r.output) || 0,
            cached: r.cached,
            cacheWrite: r.cacheWrite,
            records: Number(r.records) || 0,
            costUsd: resolved.costUsd,
            costSource: resolved.source,
            ...(includeGlobalMeta
              ? {
                  source: "haoagent",
                  origin: "internal" as const,
                  projectKey: proj?.key ?? "",
                  projectName: proj?.name ?? "",
                }
              : {}),
          };
        };

        // Price routed requests individually before combining them into hourly buckets.
        const rawNonGroupRows = includeInternal
          ? (db.prepare(`SELECT ${dimensions}, strftime('%Y-%m-%dT%H:00:00Z',at) AS at,
              SUM(input) AS input, SUM(output) AS output, SUM(cached) AS cached,
              SUM(cache_write) AS cacheWrite, SUM(reported_cost_usd) AS reportedCostUsd,
              MAX(aggregated) AS aggregated,
              COUNT(*) AS records
              ${range} AND NOT ${routedUsage}
              GROUP BY 1,2,3,4,5, cached IS NULL, reported_cost_usd IS NULL ORDER BY 5`).all(from, to) as RawUsageRow[])
          : [];

        const rawRoutedRows = includeInternal
          ? (db.prepare(`SELECT rowid AS rowId, ${detailColumns}
              ${range} AND ${routedUsage} ORDER BY at DESC, rowid DESC`).all(from, to) as RawUsageRow[])
          : [];

        const bucketKey = (r: RawUsageRow) =>
          `${r.botId}\0${r.channelId}\0${r.runtime}\0${r.model}\0${r.at}\0${r.cached === null}\0${r.reportedCostUsd === null}`;
        const remoteCliChannels = new Set(db.prepare(
          "SELECT channel_id FROM dm_session_settings WHERE remote_execution_mode = 'remote-cli'"
        ).all().map(row => row.channel_id));
        const resolveVirtualUsage = (r: RawUsageRow) => {
          if (isRoutingGroupModel(r.model)) {
            if (remoteCliChannels.has(r.channelId) || /^(live:)?remote:/.test(r.eventKey ?? "")) return null;
            return magpieUsage.resolveGroupUsage({
              sessionIds: getSessionIds(r.channelId, r.botId),
              reqModel: r.model,
              atMs: Date.parse(r.at),
              input: Number(r.input) || 0,
              output: Number(r.output) || 0,
              cached: r.cached,
              cacheWrite: r.cacheWrite,
            });
          }
          if (r.runtime === "antigravity" && isAntigravityOrchestrator(r.model)) {
            return antigravityUsage.resolveOrchestratorUsage({
              sessionIds: getSessionIds(r.channelId, r.botId),
              reqModel: r.model,
              eventKey: r.eventKey,
              atMs: Date.parse(r.at),
              input: Number(r.input) || 0,
              output: Number(r.output) || 0,
              cached: r.cached,
              cacheWrite: r.cacheWrite,
            });
          }
          return null;
        };

        type ResolvedSegs = ReturnType<typeof resolveVirtualUsage>;
        const resolvedRouted = new Map<number, ResolvedSegs>();
        for (const r of rawRoutedRows) {
          const segs = resolveVirtualUsage(r);
          const normalized = segs && segs.length > 0 ? segs : null;
          if (typeof r.rowId === "number") resolvedRouted.set(r.rowId, normalized);
        }

        const addRoutedToBuckets = (
          target: Map<string, UsageResponseRow>,
          r: RawUsageRow,
          segs: ResolvedSegs,
          onlyModel?: string
        ) => {
          const hourIso = `${r.at.slice(0, 13)}:00:00Z`;
          const pieces = segs
            ? segs.map((s) => ({
                model: s.actualModel,
                input: s.input,
                output: s.output,
                cached: s.cached,
                cacheWrite: s.cacheWrite,
              }))
            : [{ model: r.model, input: Number(r.input) || 0, output: Number(r.output) || 0, cached: r.cached, cacheWrite: r.cacheWrite }];

          let assignedRecord = false;
          for (let i = 0; i < pieces.length; i++) {
            const p = pieces[i];
            if (onlyModel && p.model !== onlyModel) continue;
            // Keep record count aligned with original token_usage rows so pagination matches.
            const records = onlyModel ? (assignedRecord ? 0 : 1) : (i === 0 ? 1 : 0);
            assignedRecord = true;
            const row = {
              ...r,
              model: p.model,
              at: hourIso,
              input: p.input,
              output: p.output,
              cached: p.cached,
              cacheWrite: p.cacheWrite,
              reportedCostUsd: segs ? null : r.reportedCostUsd,
              records,
            };
            const enriched = enrichRow(row, segs ? false : undefined);
            const key = bucketKey(row);
            const existing = target.get(key);
            if (!existing) {
              target.set(key, enriched);
            } else {
              existing.input += enriched.input;
              existing.output += enriched.output;
              if (enriched.cached !== null) existing.cached = (existing.cached ?? 0) + enriched.cached;
              if (enriched.cacheWrite !== null) existing.cacheWrite = (existing.cacheWrite ?? 0) + enriched.cacheWrite;
              existing.records += enriched.records;
              if (enriched.costUsd !== null) {
                existing.costUsd = (existing.costUsd ?? 0) + enriched.costUsd;
                existing.costSource = mergeCostSource(existing.costSource, enriched.costSource);
              }
            }
          }
        };

        // Always build unfiltered buckets for the time range so facet options stay stable.
        const unfilteredBuckets = new Map<string, UsageResponseRow>();
        for (const r of rawNonGroupRows) unfilteredBuckets.set(bucketKey(r), enrichRow(r));
        for (const r of rawRoutedRows) {
          const segs = typeof r.rowId === "number" ? resolvedRouted.get(r.rowId) ?? null : null;
          addRoutedToBuckets(unfilteredBuckets, r, segs);
        }

        const externalRows: UsageResponseRow[] = includeExternal && attributeProject
          ? (queryExternalUsageRows({ db, from, to, pricingService, attribute: attributeProject }) as UsageResponseRow[])
          : [];

        const botTotals = new Map<string, number>();
        const modelTotals = new Map<string, number>();
        const sourceTotals = new Map<string, number>();
        const projectTotals = new Map<string, { name: string; total: number }>();
        for (const row of unfilteredBuckets.values()) {
          const tok = row.input + row.output;
          botTotals.set(row.botId, (botTotals.get(row.botId) ?? 0) + tok);
          modelTotals.set(row.model, (modelTotals.get(row.model) ?? 0) + tok);
          if (includeGlobalMeta) {
            sourceTotals.set("haoagent", (sourceTotals.get("haoagent") ?? 0) + tok);
            if (row.projectKey) {
              const prev = projectTotals.get(row.projectKey);
              projectTotals.set(row.projectKey, { name: row.projectName || row.projectKey, total: (prev?.total ?? 0) + tok });
            }
          }
        }
        for (const row of externalRows) {
          const tok = row.input + row.output;
          modelTotals.set(row.model, (modelTotals.get(row.model) ?? 0) + tok);
          const src = row.source || row.runtime;
          sourceTotals.set(src, (sourceTotals.get(src) ?? 0) + tok);
          if (row.projectKey) {
            const prev = projectTotals.get(row.projectKey);
            projectTotals.set(row.projectKey, { name: row.projectName || row.projectKey, total: (prev?.total ?? 0) + tok });
          }
        }
        const sortFacet = (sums: Map<string, number>) =>
          [...sums.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([key]) => key);
        const facets = includeGlobalMeta
          ? {
              bots: sortFacet(botTotals),
              models: sortFacet(modelTotals),
              sources: sortFacet(sourceTotals),
              projects: [...projectTotals.entries()]
                .sort((a, b) => b[1].total - a[1].total || a[1].name.localeCompare(b[1].name))
                .map(([key, v]) => ({ key, name: v.name })),
            }
          : {
              bots: sortFacet(botTotals),
              models: sortFacet(modelTotals),
            };

        const matchesInternalFilters = (row: UsageResponseRow) => {
          if (sourceFilter && sourceFilter !== "haoagent") return false;
          if (botFilter && row.botId !== botFilter) return false;
          if (projectFilter && row.projectKey !== projectFilter) return false;
          return true;
        };
        const matchesExternalFilters = (row: UsageResponseRow) => {
          if (botFilter) return false;
          if (sourceFilter && (row.source || row.runtime) !== sourceFilter) return false;
          if (modelFilter && row.model !== modelFilter) return false;
          if (projectFilter && row.projectKey !== projectFilter) return false;
          return true;
        };

        let internalRows: UsageResponseRow[];
        if (modelFilter && includeInternal && (!sourceFilter || sourceFilter === "haoagent")) {
          const filteredBuckets = new Map<string, UsageResponseRow>();
          for (const r of rawNonGroupRows) {
            if (botFilter && r.botId !== botFilter) continue;
            if (r.model !== modelFilter) continue;
            const enriched = enrichRow(r);
            if (projectFilter && enriched.projectKey !== projectFilter) continue;
            filteredBuckets.set(bucketKey(r), enriched);
          }
          for (const r of rawRoutedRows) {
            if (botFilter && r.botId !== botFilter) continue;
            if (projectFilter && channelProjects && channelProjects.resolveChannelProject(r.channelId).key !== projectFilter) continue;
            const segs = typeof r.rowId === "number" ? resolvedRouted.get(r.rowId) ?? null : null;
            addRoutedToBuckets(filteredBuckets, r, segs, modelFilter);
          }
          internalRows = [...filteredBuckets.values()];
        } else {
          internalRows = [...unfilteredBuckets.values()].filter(matchesInternalFilters);
        }
        const filteredExternalRows = externalRows.filter(matchesExternalFilters);
        const rows = [...internalRows, ...filteredExternalRows].sort((a, b) => a.at.localeCompare(b.at));

        const formatDetailRow = (r: RawUsageRow, preResolved?: ResolvedSegs): UsageResponseRow => {
          const segs = preResolved !== undefined ? preResolved : resolveVirtualUsage(r);
          if (!segs || segs.length === 0) return enrichRow(r);
          const distinctModels = [...new Set(segs.map((s) => s.actualModel))];
          let totalCost = 0;
          let anyPriced = false;
          let source: "reported" | "catalog" | "builtin" | "unknown" = "unknown";
          for (const s of segs) {
            const c = pricingService.resolveUsageCost({
              model: s.actualModel,
              runtime: r.runtime,
              input: s.input,
              output: s.output,
              cached: s.cached,
              cacheWrite: s.cacheWrite,
            });
            if (c.costUsd !== null) {
              totalCost += c.costUsd;
              anyPriced = true;
              source = mergeCostSource(source, c.source);
            }
          }
          const displayModel =
            distinctModels.length === 1
              ? `${distinctModels[0]} (${r.model.replace(/\[\d+[km]\]$/i, "")})`
              : `${distinctModels.join(" + ")} (${r.model.replace(/\[\d+[km]\]$/i, "")})`;
          const proj = channelProjects ? channelProjects.resolveChannelProject(r.channelId) : undefined;
          return {
            botId: r.botId,
            channelId: r.channelId,
            runtime: r.runtime,
            model: displayModel,
            at: r.at,
            input: Number(r.input) || 0,
            output: Number(r.output) || 0,
            cached: r.cached,
            cacheWrite: r.cacheWrite,
            records: 1,
            costUsd: anyPriced ? totalCost : null,
            costSource: anyPriced ? source : ("unknown" as const),
            ...(includeGlobalMeta
              ? {
                  source: "haoagent",
                  origin: "internal" as const,
                  projectKey: proj?.key ?? "",
                  projectName: proj?.name ?? "",
                }
              : {}),
          };
        };

        let details: UsageResponseRow[] = [];
        let total = rows.reduce((n, r) => n + r.records, 0);
        if (url.searchParams.has("page")) {
          if (!includeExternal && !projectFilter && (!sourceFilter || sourceFilter === "haoagent")) {
            if (modelFilter) {
              const allDetails = (botFilter
                ? db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} AND bot_id = ? ORDER BY at DESC, rowid DESC`).all(from, to, botFilter)
                : db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} ORDER BY at DESC, rowid DESC`).all(from, to)) as RawUsageRow[];
              const matchingDetails = allDetails.filter((r) => {
                if (typeof r.rowId === "number" && resolvedRouted.has(r.rowId)) {
                  const segs = resolvedRouted.get(r.rowId);
                  return segs && segs.length > 0
                    ? segs.some((s) => s.actualModel === modelFilter)
                    : r.model === modelFilter;
                }
                return r.model === modelFilter;
              });
              total = matchingDetails.length;
              details = matchingDetails.slice(page * 20, page * 20 + 20).map((r) => {
                const pre = typeof r.rowId === "number" && resolvedRouted.has(r.rowId)
                  ? resolvedRouted.get(r.rowId)
                  : undefined;
                return formatDetailRow(r, pre);
              });
            } else {
              const rawDetails = (botFilter
                ? db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} AND bot_id = ? ORDER BY at DESC, rowid DESC LIMIT 20 OFFSET ?`).all(from, to, botFilter, page * 20)
                : db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} ORDER BY at DESC, rowid DESC LIMIT 20 OFFSET ?`).all(from, to, page * 20)) as RawUsageRow[];
              details = rawDetails.map((r) => {
                const pre = typeof r.rowId === "number" && resolvedRouted.has(r.rowId)
                  ? resolvedRouted.get(r.rowId)
                  : undefined;
                return formatDetailRow(r, pre);
              });
            }
          } else {
            // Sort raw metadata first and slice the current page before pricing each row.
            const combinedRefs: Array<
              | { kind: "internal"; at: string; row: RawUsageRow }
              | { kind: "external"; at: string; row: ReturnType<typeof loadExternalUsageDetailRows>[number] }
            > = [];
            if (includeInternal && (!sourceFilter || sourceFilter === "haoagent")) {
              const allDetails = (botFilter
                ? db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} AND bot_id = ? ORDER BY at DESC, rowid DESC`).all(from, to, botFilter)
                : db.prepare(`SELECT rowid AS rowId, ${detailColumns}
                    ${range} ORDER BY at DESC, rowid DESC`).all(from, to)) as RawUsageRow[];
              for (const r of allDetails) {
                if (projectFilter && channelProjects && channelProjects.resolveChannelProject(r.channelId).key !== projectFilter) {
                  continue;
                }
                if (modelFilter) {
                  if (typeof r.rowId === "number" && resolvedRouted.has(r.rowId)) {
                    const segs = resolvedRouted.get(r.rowId);
                    const hit = segs && segs.length > 0
                      ? segs.some((s) => s.actualModel === modelFilter)
                      : r.model === modelFilter;
                    if (!hit) continue;
                  } else if (r.model !== modelFilter) {
                    continue;
                  }
                }
                combinedRefs.push({ kind: "internal", at: r.at, row: r });
              }
            }
            if (includeExternal && !botFilter && attributeProject && sourceFilter !== "haoagent") {
              const extRows = loadExternalUsageDetailRows({
                db,
                from,
                to,
                attribute: attributeProject,
                sourceFilter: sourceFilter || undefined,
                modelFilter: modelFilter || undefined,
                projectFilter: projectFilter || undefined,
              });
              for (const r of extRows) {
                combinedRefs.push({ kind: "external", at: r.at, row: r });
              }
            }
            combinedRefs.sort((a, b) => b.at.localeCompare(a.at));
            total = combinedRefs.length;
            details = combinedRefs.slice(page * 20, page * 20 + 20).map((entry) => {
              if (entry.kind === "internal") {
                const pre = typeof entry.row.rowId === "number" && resolvedRouted.has(entry.row.rowId)
                  ? resolvedRouted.get(entry.row.rowId)
                  : undefined;
                return formatDetailRow(entry.row, pre);
              }
              return priceExternalUsageDetailRow(entry.row, pricingService, attributeProject!) as UsageResponseRow;
            });
          }
        }
        let sessionCounts:
          | { internal: number; external: number; sources: number; hasDailyAggregates?: boolean }
          | undefined;
        if (includeGlobalMeta) {
          const internalSessionCount = new Set(
            internalRows.map((r) => r.channelId).filter(Boolean)
          ).size;
          let externalSessionCount = 0;
          let hasDailyAggregates = false;
          if (includeExternal && !botFilter && attributeProject && sourceFilter !== "haoagent") {
            const extClauses = ["at >= ?", "at < ?"];
            const extArgs: Array<string | number> = [from, to];
            if (sourceFilter) {
              extClauses.push("source = ?");
              extArgs.push(sourceFilter);
            }
            if (modelFilter) {
              extClauses.push("model = ?");
              extArgs.push(modelFilter);
            }
            const whereSql = extClauses.join(" AND ");
            if (!projectFilter) {
              const summary = db
                .prepare(
                  `SELECT
                     COUNT(DISTINCT CASE
                       WHEN session_id != '' AND session_id != 'dsh:daily' AND (day IS NULL OR day = '')
                       THEN source || ':' || session_id
                     END) AS externalCount,
                     MAX(CASE
                       WHEN session_id = 'dsh:daily' OR (day IS NOT NULL AND day != '')
                       THEN 1 ELSE 0
                     END) AS hasDaily
                   FROM usage_external
                   WHERE ${whereSql}`
                )
                .get(...extArgs) as { externalCount: number; hasDaily: number } | undefined;
              externalSessionCount = Number(summary?.externalCount) || 0;
              hasDailyAggregates = Boolean(summary?.hasDaily);
            } else {
              const grouped = db
                .prepare(
                  `SELECT source, session_id AS sessionId, cwd, project_key AS projectKey,
                          CASE WHEN session_id = 'dsh:daily' OR (day IS NOT NULL AND day != '') THEN 1 ELSE 0 END AS isDaily
                   FROM usage_external
                   WHERE ${whereSql}
                   GROUP BY source, session_id, cwd, project_key, isDaily`
                )
                .all(...extArgs) as Array<{
                  source: string;
                  sessionId: string;
                  cwd: string;
                  projectKey: string;
                  isDaily: number;
                }>;
              const distinctSessions = new Set<string>();
              for (const g of grouped) {
                if (attributeProject(g.cwd || "", g.projectKey || "").key !== projectFilter) continue;
                if (g.isDaily) {
                  hasDailyAggregates = true;
                } else if (g.sessionId) {
                  distinctSessions.add(`${g.source}:${g.sessionId}`);
                }
              }
              externalSessionCount = distinctSessions.size;
            }
          }
          const activeSources = new Set<string>();
          for (const r of internalRows) activeSources.add(r.source || "haoagent");
          for (const r of filteredExternalRows) activeSources.add(r.source || r.runtime);
          sessionCounts = {
            internal: internalSessionCount,
            external: externalSessionCount,
            sources: activeSources.size,
            ...(hasDailyAggregates ? { hasDailyAggregates: true } : {}),
          };
        }
        return sendJson(res, 200, {
          rows,
          details,
          total,
          facets,
          usdToCnyRate: pricingService.getUsdToCnyRate(),
          ...(includeGlobalMeta ? { externalScan: externalUsage.getStatus(), sessionCounts } : {}),
        });
      }
      if (pathname === "/api/v1/usage/external/status" && req.method === "GET") {
        return sendJson(res, 200, externalUsage.getStatus());
      }
      if (pathname === "/api/v1/usage/scan" && req.method === "POST") {
        const status = await externalUsage.scanNow();
        return sendJson(res, 200, status);
      }
      if (pathname === "/api/v1/usage/milestones" && req.method === "GET") {
        externalUsage.refreshIfStale();
        return sendJson(res, 200, getTokenMilestones(db));
      }
      if (pathname === "/api/v1/usage/milestones/celebrate" && req.method === "POST") {
        const body = CelebrateTokenMilestoneInputSchema.parse(await readJsonBody(req));
        const celebratedId = markTokenMilestoneCelebrated(db, body.milestoneId);
        return sendJson(res, 200, { celebratedId });
      }
      // ── 内置 Hub MCP Streamable HTTP 端点 ──
      if (pathname === "/mcp" && req.method === "POST") {
        const caller = tokenRegistry.verify(req.headers.authorization);
        if (!caller) {
          sendJson(res, 401, { error: "Invalid or expired Hub MCP session token" });
          return;
        }
        const rpcReq = (await readJsonBody(req)) as McpJsonRpcRequest;
        const toolName = rpcReq.method === "tools/call" ? rpcReq.params?.name : undefined;
        if (typeof toolName === "string" && ["create_formation", "list_formations", "submit_formation_review", "cancel_formation", "complete_formation"].includes(toolName) &&
            (!isLoopbackRemote(req) || !isTrustedLocalOrigin(req))) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const rpcRes = await hubMcpHandler.handleJsonRpc(caller, rpcReq);
        if (rpcRes === null) {
          res.writeHead(202);
          res.end();
        } else {
          sendJson(res, 200, rpcRes);
        }
        return;
      }

      // ── 健康检查 & 系统路径/设置 ──
      if (pathname === "/api/v1/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true, name: "haoAgent", version: "0.1.0", port: actualPort, activeWork: collabEngine.hasActiveWork() });
        return;
      }

      if (pathname === "/api/v1/boot/status" && req.method === "GET") {
        sendJson(res, 200, getBootStatusSnapshot());
        return;
      }

      if (pathname === "/api/v1/metrics" && req.method === "GET") {
        if (!localRequest(req)) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const memory = memoryMonitor.getSnapshot();
        sendJson(res, 200, {
          ok: true,
          timestamp: new Date().toISOString(),
          http: httpGuard.getMetrics(),
          turns: collabEngine.getTurnConcurrencyMetrics(),
          ws: getWsMetrics ? getWsMetrics() : null,
          runtimeQueues: getRuntimeQueueAggregateMetrics(),
          memory,
          process: {
            uptimeSec: Math.floor(process.uptime()),
            rssBytes: memory.rssBytes,
            heapUsedBytes: memory.heapUsedBytes,
            heapTotalBytes: memory.heapTotalBytes,
            externalBytes: memory.externalBytes,
            arrayBuffersBytes: memory.arrayBuffersBytes,
          },
        });
        return;
      }

      if (pathname === "/api/v1/system/info" && req.method === "GET") {
        sendJson(res, 200, {
          name: "haoAgent",
          version: "0.1.0",
          platform: process.platform,
          nodeVersion: process.version,
          dataDir,
          dbPath,
          botsDir: path.join(dataDir, "bots"),
          groupsDir: getGroupsDir(dataDir),
          hubMcpUrl: `http://${host}:${actualPort}/mcp`,
          daemonUrl: `http://${host}:${actualPort}`,
          settings: maskSettingsForApi(settingsStore.getSettings()),
        });
        return;
      }

      if (pathname === "/api/v1/system/ports" && req.method === "GET") {
        if (!isLoopbackRemote(req) || !isAllowedGitOrigin(req.headers.origin)) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const snapshot = await portsScanner.scan(forceRefresh);
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/v1/system/metrics" && req.method === "GET") {
        if (!isLoopbackRemote(req) || !isAllowedGitOrigin(req.headers.origin)) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const forceRefresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
        const snapshot = await systemMetricsCollector.collect(forceRefresh);
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/v1/settings" && req.method === "PATCH") {
        const rawPatch = (await readJsonBody(req)) as Record<string, unknown> | null;
        const touchesSensitive =
          rawPatch &&
          typeof rawPatch === "object" &&
          ("imGateways" in rawPatch || "hooks" in rawPatch || "swarm" in rawPatch || "afterTurn" in rawPatch ||
            (rawPatch.browser && typeof rawPatch.browser === "object" && "chromeRelayToken" in (rawPatch.browser as Record<string, unknown>)));
        if (touchesSensitive && !ssh.authorized(req)) {
          sendJson(res, 403, { error: "Forbidden" });
          return;
        }
        const patch = UpdateAppSettingsInputSchema.parse(rawPatch);
        if (patch.hooks?.trustedWorkspaces !== undefined) {
          throw new CodedError("hooks.useWorkspaceTrustSettings", undefined, 400);
        }
        const removeFeishuIds = patch.imGateways?.feishuApps?.remove ?? [];
        for (const accountId of removeFeishuIds) {
          const bound = imGatewayManager.listMappingsForAccount("feishu", accountId);
          if (bound.length > 0) {
            sendJson(res, 409, {
              error: `Cannot delete Feishu app "${accountId}" while ${bound.length} channel mapping(s) still reference it. Remove those mappings first.`,
              code: "FEISHU_ACCOUNT_IN_USE",
              params: { accountId, count: bound.length },
              accountId,
              mappingCount: bound.length,
            });
            return;
          }
        }
        const settings = settingsStore.updateSettings(patch);
        if (patch.uiLocale !== undefined) {
          const nextLocale = resolveUiLocale(settings.uiLocale, getSystemLocaleHint());
          botRegistry.syncBuiltinSeedsForLocale(nextLocale);
        }
        if (patch.imGateways) {
          void reconfigureImGateways().catch(() => {});
        }
        if (patch.swarm) {
          swarmStallSentinel.setOptions({
            stallThresholdMs: (settings.swarm?.stallThresholdMinutes ?? 3) * 60_000,
            cooldownMs: (settings.swarm?.cooldownMinutes ?? 10) * 60_000,
            maxWakes: settings.swarm?.maxWakes ?? 3,
          });
        }
        sendJson(res, 200, { settings: maskSettingsForApi(settings) });
        return;
      }

      if (pathname === "/api/v1/runtimes/health" && req.method === "GET") {
        const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
        const forceRefresh = url.searchParams.get("refresh") === "1";
        const typeParam = url.searchParams.get("type")?.trim();
        const typesParam = url.searchParams.get("types")?.trim();
        const requestedTypesRaw = typesParam
          ? typesParam.split(",").map((s) => s.trim()).filter(Boolean)
          : typeParam
            ? [typeParam]
            : [];
        const targetTypes: RuntimeType[] = requestedTypesRaw.map((raw) =>
          RuntimeTypeSchema.parse(raw)
        );
        const accountsPromise = aiAccountStore.getSnapshot().catch(() => null);

        if (targetTypes.length > 0) {
          const results = await Promise.all(
            Array.from(new Set(targetTypes)).map((rt) =>
              runtimeManager.refreshRuntimeHealth(rt, overrides[rt], {
                forceRefresh,
                checkUpdates: false,
                allowPendingQuickCache: !forceRefresh,
              })
            )
          );
          const freshByType = new Map<RuntimeType, RuntimeHealthInfo>();
          let anyStale = false;
          for (const resItem of results) {
            if (resItem.stale) {
              anyStale = true;
              continue;
            }
            freshByType.set(resItem.info.type, resItem.info);
          }
          const mergedMap = new Map<RuntimeType, RuntimeHealthInfo>();
          for (const cached of runtimeManager.getCachedHealth()) {
            mergedMap.set(cached.type, cached);
          }
          for (const [rt, info] of freshByType) {
            mergedMap.set(rt, info);
          }
          const accountsSnapshot = await accountsPromise;
          const enriched = enrichRuntimeHealthWithAccounts(
            Array.from(mergedMap.values()),
            accountsSnapshot
          );
          if (forceRefresh && !anyStale) {
            eventBus.emit("*", "runtimes", {
              type: "runtimes.updated",
              reason: "refresh",
              types: Array.from(new Set(targetTypes)),
            });
          }
          sendJson(res, 200, { runtimes: enriched });
          return;
        }

        let runtimes: RuntimeHealthInfo[];
        let skipVersionRefresh = false;
        if (!forceRefresh && startupWarmupPromise) {
          // Single-flight: reuse the active interactive warmup promise instead of
          // launching a duplicate checkAllHealth sweep during startup.
          skipVersionRefresh = true;
          try {
            runtimes = await startupWarmupPromise;
          } catch {
            runtimes = runtimeManager.getCachedHealth(INTERACTIVE_RUNTIME_TYPES);
          }
        } else if (!forceRefresh && startupWarmupDone && nonInteractiveWarmupPromise) {
          // Interactive warmup already completed; return cached health immediately
          // without blocking on the background non-interactive probe pass (e.g. acp).
          skipVersionRefresh = true;
          const cached = runtimeManager.getCachedHealth();
          const hasAllInteractive =
            cached.filter((info) => isInteractiveRuntimeType(info.type)).length >=
            INTERACTIVE_RUNTIME_TYPES.length;
          runtimes = hasAllInteractive
            ? cached
            : await runtimeManager.checkAllHealth(overrides, {
                checkUpdates: false,
                onlyTypes: INTERACTIVE_RUNTIME_TYPES,
                allowStale: true,
              });
        } else {
          runtimes = await runtimeManager.checkAllHealth(
            overrides,
            forceRefresh
              ? { forceRefresh: true, checkUpdates: true }
              : {
                  checkUpdates: false,
                  allowStale: true,
                  prioritizeTypes: INTERACTIVE_RUNTIME_TYPES,
                  onRevalidated: () => {
                    eventBus.emit("*", "runtimes", { type: "runtimes.updated", reason: "revalidated" });
                  },
                }
          );
        }
        const accountsSnapshot = await accountsPromise;
        // Refresh version metadata regardless of warmup mode so embedders that start
        // the daemon without warmupRuntimes still get hasUpdate/latestVersion after TTL expiry.
        if (!skipVersionRefresh) {
          void runtimeManager
            .refreshLatestVersions()
            .then((changed) => {
              if (changed) {
                eventBus.emit("*", "runtimes", { type: "runtimes.updated", reason: "updates" });
              }
            })
            .catch(() => {});
        }
        const enriched = enrichRuntimeHealthWithAccounts(runtimes, accountsSnapshot);
        if (runtimesWarmupStatus === "idle") {
          for (const info of enriched) {
            markBootRuntimeChecked(info);
          }
          runtimesWarmupStatus = "done";
          emitBootProgress("done");
        }
        if (forceRefresh) {
          // Let other connected clients pick up the forced re-detect result.
          eventBus.emit("*", "runtimes", { type: "runtimes.updated", reason: "refresh" });
        }
        sendJson(res, 200, { runtimes: enriched });
        return;
      }

      const agySubagentTraceMatch = pathname.match(
        /^\/api\/v1\/runtimes\/antigravity\/subagents\/([^/]+)\/trace$/
      );
      if (agySubagentTraceMatch && req.method === "GET") {
        let conversationId: string;
        try {
          conversationId = decodeURIComponent(agySubagentTraceMatch[1]);
        } catch {
          sendJson(res, 400, {
            available: false,
            reason: "invalid_conversation_id",
            conversationId: agySubagentTraceMatch[1],
            status: "unknown",
            steps: [],
            stepCount: 0,
          });
          return;
        }
        const logUri = url.searchParams.get("logUri") || undefined;
        const trace = await readAntigravitySubagentTrace(conversationId, { logUri });
        if (!trace.available) {
          const status =
            trace.reason === "invalid_conversation_id"
              ? 400
              : trace.reason === "path_out_of_bounds"
                ? 403
                : trace.reason === "transcript_not_found"
                  ? 404
                  : 500;
          sendJson(res, status, trace);
          return;
        }
        sendJson(res, 200, trace);
        return;
      }

      if (pathname === "/api/v1/runtimes/dsh/open-desktop-updater" && req.method === "POST") {
        const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
        let health = runtimeManager.getCachedHealth().find((item) => item.type === "dsh");
        if (!health) {
          health = await runtimeManager.checkHealth("dsh", overrides.dsh).catch(() => undefined);
        }
        const result = await launchDshDesktopApp({
          binaryPath: health?.binaryPath,
          binaryOverride: overrides.dsh,
        });
        sendJson(res, 200, result);
        return;
      }

      const rtLoginStatusMatch = pathname.match(/^\/api\/v1\/runtimes\/([^/]+)\/login\/status$/);
      if (rtLoginStatusMatch && req.method === "GET") {
        const rtType = RuntimeTypeSchema.parse(decodeURIComponent(rtLoginStatusMatch[1]));
        const login = runtimeManager.getLoginStatus(rtType);
        sendJson(res, 200, { login });
        return;
      }

      const rtLoginCancelMatch = pathname.match(/^\/api\/v1\/runtimes\/([^/]+)\/login\/cancel$/);
      if (rtLoginCancelMatch && req.method === "POST") {
        const rtType = RuntimeTypeSchema.parse(decodeURIComponent(rtLoginCancelMatch[1]));
        const result = runtimeManager.cancelLogin(rtType);
        sendJson(res, 200, result);
        return;
      }

      const rtActionMatch = pathname.match(/^\/api\/v1\/runtimes\/([^/]+)\/(install|update|login)$/);
      if (rtActionMatch && req.method === "POST") {
        const rtType = RuntimeTypeSchema.parse(decodeURIComponent(rtActionMatch[1]));
        const action = rtActionMatch[2];
        const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
        if (action === "login") {
          const body = await readJsonBody(req).catch(() => ({})) as { mode?: string };
          const mode =
            body?.mode === "device" || body?.mode === "terminal" || body?.mode === "link"
              ? body.mode
              : undefined;
          const result = await runtimeManager.launchLogin(rtType, overrides[rtType], { mode });
          sendJson(res, result.ok ? 200 : 500, result);
          return;
        }
        const result = await runtimeManager.installOrUpdate(rtType, overrides[rtType]);
        sendJson(res, 200, result);
        return;
      }

      // ── AI 账户只读查询与额度刷新 API（应用内切换/管理已禁用，统一由 cc-switch / magpie 切换）──
      if (pathname === "/api/v1/ai-accounts" && req.method === "GET") {
        const snapshot = await aiAccountStore.getSnapshot({ useCachedNative: url.searchParams.get("refresh") === "external" });
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/v1/ai-accounts/quota/refresh" && req.method === "POST") {
        const body = (await readJsonBody(req).catch(() => ({}))) as { force?: boolean };
        const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
        const snapshot = await aiAccountStore.refreshAllQuotas({
          force: body?.force === true,
          binaryOverrides: overrides,
        });
        eventBus.emit("*", "ai-accounts", { type: "accounts.updated", reason: "quota" });
        sendJson(res, 200, snapshot);
        return;
      }

      const accQuotaMatch = pathname.match(/^\/api\/v1\/ai-accounts\/([^/]+)\/quota$/);
      if (accQuotaMatch && req.method === "POST") {
        const provider = AiAccountProviderSchema.parse(decodeURIComponent(accQuotaMatch[1]));
        const body = await readJsonBody(req).catch(() => ({}));
        const parsedBody = (body && typeof body === "object" ? body : {}) as {
          accountId?: string | null;
          force?: boolean;
        };
        const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
        const snapshot = await aiAccountStore.refreshQuota(provider, {
          accountId: parsedBody.accountId,
          force: parsedBody.force !== false,
          binaryOverrides: overrides,
        });
        eventBus.emit("*", "ai-accounts", { type: "accounts.updated", provider, reason: "quota" });
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/api/v1/ai-accounts" || pathname.startsWith("/api/v1/ai-accounts/")) {
        throw new CodedError("core.aiAccountsReadOnly", undefined, 403);
      }

      // ── 本机 Skills 发现与内容查看 API ──
      if (pathname === "/api/v1/skills" && req.method === "GET") {
        const botsDir = path.join(dataDir, "bots");
        return sendJson(res, 200, discoverLocalSkills(botsDir));
      }
      if (pathname === "/api/v1/skills/content" && req.method === "GET") {
        const skillPath = url.searchParams.get("path") || "";
        const botsDir = path.join(dataDir, "bots");
        const result = readLocalSkillContent(skillPath, botsDir);
        if (!result) return sendJson(res, 404, { error: "Skill file not found or not allowed" });
        return sendJson(res, 200, result);
      }
      const botSkillsSyncMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/skills\/sync$/);
      if (botSkillsSyncMatch && req.method === "POST") {
        const botId = decodeURIComponent(botSkillsSyncMatch[1]);
        const bot = botRegistry.getBot(botId);
        if (!bot) return sendJson(res, 404, { error: "Bot not found" });
        const report = syncBotSkills(getBotDir(botId, dataDir));
        return sendJson(res, 200, { ok: true, report });
      }

      // ── 全局 MCP 服务器管理 API ──
      if (pathname === "/api/v1/mcp-servers/discovered" && req.method === "GET") {
        const existingNames = new Set(
          settingsStore.listMcpServers().map((s) => s.name.trim().toLowerCase())
        );
        sendJson(res, 200, discoverLocalMcpServers(existingNames));
        return;
      }
      if (pathname === "/api/v1/mcp-servers" && req.method === "GET") {
        sendJson(res, 200, { servers: settingsStore.listMcpServers() });
        return;
      }
      if (pathname === "/api/v1/mcp-servers" && req.method === "POST") {
        const body = CreateGlobalMcpInputSchema.parse(await readJsonBody(req));
        const serverRecord = settingsStore.createMcpServer(body);
        sendJson(res, 201, { server: serverRecord });
        return;
      }
      const mcpMatch = pathname.match(/^\/api\/v1\/mcp-servers\/([^/]+)$/);
      if (mcpMatch) {
        const mcpId = decodeURIComponent(mcpMatch[1]);
        if (req.method === "PATCH") {
          const patch = UpdateGlobalMcpInputSchema.parse(await readJsonBody(req));
          const updated = settingsStore.updateMcpServer(mcpId, patch);
          if (!updated) return sendJson(res, 404, { error: "MCP server not found" });
          return sendJson(res, 200, { server: updated });
        }
        if (req.method === "DELETE") {
          const deleted = settingsStore.deleteMcpServer(mcpId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      // ── Bots API ──
      if (pathname === "/api/v1/bots" && req.method === "GET") {
        sendJson(res, 200, { bots: botRegistry.listBots() });
        return;
      }
      if (pathname === "/api/v1/bots" && req.method === "POST") {
        const body = CreateBotInputSchema.parse(await readJsonBody(req));
        const bot = botRegistry.createBot(body);
        sendJson(res, 201, { bot });
        return;
      }
      if (pathname === "/api/v1/bots/reorder" && req.method === "POST") {
        const body = ReorderInputSchema.parse(await readJsonBody(req));
        try {
          const bots = botRegistry.reorderBot(body.id, body.direction);
          sendJson(res, 200, { bots });
        } catch (err) {
          if (err instanceof Error && err.message === "Bot 不存在") {
            sendJson(res, 404, { error: err.message });
            return;
          }
          throw err;
        }
        return;
      }
      if (pathname === "/api/v1/bots/order" && req.method === "PUT") {
        const body = ReorderIdsSchema.parse(await readJsonBody(req));
        sendJson(res, 200, { bots: botRegistry.setBotsOrder(body.ids) });
        return;
      }

      const dispatchMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/dispatch-subsession$/);
      if (dispatchMatch && req.method === "POST") {
        const channel = collabEngine.getChannel(decodeURIComponent(dispatchMatch[1]));
        if (!channel?.session?.primary) return sendError(res, req, 400, "server.dispatchPrimaryRequired", undefined, resolveRequestLocale(req));
        const caller = collabEngine.dispatchCaller(req.headers.authorization);
        if (!caller || caller.channelId !== channel.id) return sendError(res, req, 403, "server.dispatchCredentialRequired", undefined, resolveRequestLocale(req));
        const input = DispatchTaskSchema.parse(await readJsonBody(req));
        const result = await collabEngine.dispatchSubsession(caller, { ...input, waitResult: false, notifyOnComplete: true, timeoutSec: 600 });
        return sendJson(res, result.code === "hooks.dispatchBlocked" ? 403 : result.status === "cancelled" ? 409 : 202, result);
      }
      const homeMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/home$/);
      if (homeMatch && req.method === "POST") {
        const id = botRegistry.ensureHomeChannel(decodeURIComponent(homeMatch[1]));
        if (!id) return sendJson(res, 404, { error: "Bot not found" });
        return sendJson(res, 200, { channel: collabEngine.getChannel(id) });
      }
      if (pathname === "/api/v1/project-runs") {
        if (req.method === "GET") return sendJson(res, 200, { runs: projectRuns.list() });
        if (req.method === "POST") {
          const request = ProjectRunRequestSchema.parse(await readJsonBody(req));
          return sendJson(res, 200, { run: projectRuns.update(request) });
        }
      }
      const historyProject = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/agent-history(\/scan)?$/);
      const historySession = pathname.match(/^\/api\/v1\/agent-history\/(ahs_[0-9a-f]{64})(\/messages|\/restore)?$/);
      const historyCache = pathname.match(/^\/api\/v1\/agent-history\/cache\/(ahs_[0-9a-f]{64})$/);
      if (historyProject || historySession || historyCache) {
        if (!ssh.authorized(req)) return sendError(res, req, 403, "agentHistory.desktopOnly", undefined, resolveRequestLocale(req));
        res.setHeader("Cache-Control", "no-store");
        const param = (name: string, max: number) => {
          const value = url.searchParams.get(name) ?? undefined;
          if (value && value.length > max) throw AgentHistoryError.coded(400, "agentHistory.queryTooLong");
          return value;
        };
        const integer = (name: string, max: number) => {
          const raw = param(name, 10);
          if (raw === undefined) return;
          const value = Number(raw);
          if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
            throw AgentHistoryError.coded(400, "agentHistory.invalidPage");
          }
          return value;
        };
        const historyScope = (): AgentHistoryScope => {
          const scope = param("scope", 16) ?? "project";
          if (scope === "project" || scope === "worktree" || scope === "all") return scope;
          throw AgentHistoryError.coded(400, "agentHistory.invalidScope");
        };
        const historyLocation = () => {
          const projectId = param("projectId", 256);
          if (projectId) return { projectId, scope: historyScope(), worktreePath: param("worktreePath", 4096) };
        };
        try {
          if (historyProject && !historyProject[2] && req.method === "GET") {
            const scope = historyScope();
            const agents = param("agent", 80)?.split(",") ?? [];
            if (agents.some(agent => !LOCAL_HISTORY_AGENTS.some(known => known === agent))) {
              throw AgentHistoryError.coded(400, "agentHistory.invalidAgent");
            }
            const projectId = decodeURIComponent(historyProject[1]);
            if (param("freshness", 30) === "wait-until-current") await agentHistory.waitForCurrent(projectId);
            return sendJson(res, 200, await agentHistory.list(projectId, {
              scope, worktreePath: param("worktreePath", 4096),
              query: param("query", 500)?.trim() ?? "", agents: LOCAL_HISTORY_AGENTS.filter(agent => agents.includes(agent)),
              limit: integer("limit", 100) ?? 50, cursor: param("cursor", 300),
              restorable: param("restorable", 1) === "1", linked: param("linked", 1) === "1",
            }));
          }
          if (historyProject?.[2] && req.method === "POST") {
            const projectId = decodeURIComponent(historyProject[1]);
            const input = await readJsonBody(req) as Record<string, unknown> | null;
            if (input?.freshness === "wait-until-current") {
              return sendJson(res, 200, { scan: await agentHistory.waitForCurrent(projectId) });
            }
            const scan = await agentHistory.start(projectId);
            return sendJson(res, scan.remoteStatus ? 200 : 202, { scan });
          }
          if (historySession && !historySession[2] && req.method === "GET") {
            return sendJson(res, 200, { session: await agentHistory.detail(historySession[1], historyLocation()) });
          }
          if (historySession?.[2] === "/messages" && req.method === "GET") {
            return sendJson(res, 200, await agentHistory.messages(
              historySession[1], integer("before", 1e9), integer("limit", 100) ?? 40, historyLocation(),
            ));
          }
          if (historySession?.[2] === "/restore" && req.method === "POST") {
            const input = await readJsonBody(req) as Record<string, unknown> | null;
            if (typeof input?.projectId !== "string" || typeof input.botId !== "string"
              || (input.worktreePath !== undefined && (typeof input.worktreePath !== "string" || input.worktreePath.length > 4096))) {
              throw AgentHistoryError.coded(400, "agentHistory.selectTarget");
            }
            const history = await agentHistory.prepareRestore(historySession[1], input.projectId, input.worktreePath);
            try {
              const channel = collabEngine.linkAgentHistory(input.projectId, input.botId, history);
              return sendJson(res, 200, { channel });
            } catch (error) {
              if (error instanceof CodedError) throw error;
              throw new AgentHistoryError(409, safeErrorMessage(error));
            }
          }
          if (historyCache && req.method === "DELETE") {
            await agentHistory.clear(historyCache[1], historyLocation());
            return sendJson(res, 200, { deleted: true });
          }
          return sendError(res, req, 405, "agentHistory.invalidOperation", undefined, resolveRequestLocale(req));
        } catch (error) {
          if (res.destroyed) return;
          if (error instanceof CodedError) return sendError(res, req, error.statusCode, error.code, error.params, resolveRequestLocale(req));
          if (error instanceof AgentHistoryError) return error.code ? sendError(res, req, error.status, error.code, error.params, resolveRequestLocale(req)) : sendJson(res, error.status, { error: error.message });
          console.warn("Agent history request failed", (error as NodeJS.ErrnoException).code ?? "unknown");
          return sendError(res, req, 500, "agentHistory.requestFailed", undefined, resolveRequestLocale(req));
        }
      }

      if (pathname === "/api/v1/projects") {
        if (req.method === "GET") return sendJson(res, 200, { projects: listProjects() });
        if (req.method === "POST") {
          const body = await readJsonBody(req) as { root?: unknown; hostId?: unknown; createIfMissing?: unknown };
          const hostId = typeof body.hostId === "string" && body.hostId.trim() ? body.hostId.trim() : null;
          if (hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteProjectDesktopOnly", undefined, resolveRequestLocale(req));
            }
            const root = remoteProjectRoot(body.root);
            const createIfMissing = body.createIfMissing === true;
            const st = await ssh.withWorkspaceFs(hostId, async (rfs) => {
              try {
                return await rfs.stat(root);
              } catch (err) {
                if (createIfMissing && err instanceof Error && err.message.includes("不存在")) {
                  // SFTP mkdir is not recursive: create missing parents segment by segment.
                  const normRoot = root.replace(/\/+$/, "");
                  const segments = normRoot.split("/").filter(Boolean);
                  let acc = "";
                  for (const seg of segments) {
                    acc += `/${seg}`;
                    try {
                      const dirStat = await rfs.stat(acc);
                      if (!dirStat.isDirectory) throw new Error(`远程路径不是目录: ${acc}`);
                    } catch (statErr) {
                      if (!(statErr instanceof Error && statErr.message.includes("不存在"))) throw statErr;
                      await rfs.mkdir(acc);
                    }
                  }
                  return await rfs.stat(root);
                }
                throw err;
              }
            });
            if (!st.isDirectory) return sendError(res, req, 400, "server.remotePathNotDirectory", undefined, resolveRequestLocale(req));
            const existing = db
              .prepare("SELECT * FROM projects WHERE COALESCE(host_id, '') = ? AND root = ?")
              .get(hostId, root);
            if (existing) return sendJson(res, 200, { project: projectRecord(existing) });
            const sortOrder = nextTopProjectOrder();
            const project = { id: randomUUID(), name: path.posix.basename(root) || root, root, hostId, sortOrder, preferences: {} };
            db.prepare("INSERT INTO projects (id, name, root, host_id, sort_order) VALUES (?, ?, ?, ?, ?)").run(
              project.id,
              project.name,
              root,
              hostId,
              sortOrder
            );
            return sendJson(res, 201, { project });
          }
          const root = localDirectory(body.root);
          const existing = db.prepare("SELECT * FROM projects WHERE COALESCE(host_id, '') = '' AND root = ?").get(root);
          if (existing) return sendJson(res, 200, { project: projectRecord(existing) });
          const sortOrder = nextTopProjectOrder();
          const project = { id: randomUUID(), name: path.basename(root), root, sortOrder, preferences: {} };
          db.prepare("INSERT INTO projects (id, name, root, host_id, sort_order) VALUES (?, ?, ?, NULL, ?)").run(project.id, project.name, root, sortOrder);
          return sendJson(res, 201, { project });
        }
      }
      if (pathname === "/api/v1/projects/reorder" && req.method === "POST") {
        const body = ReorderInputSchema.parse(await readJsonBody(req));
        const reordered = reorderProject(body.id, body.direction);
        if (!reordered) return sendError(res, req, 404, "server.projectNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { projects: reordered });
      }
      if (pathname === "/api/v1/projects/order" && req.method === "PUT") {
        const body = ReorderIdsSchema.parse(await readJsonBody(req));
        return sendJson(res, 200, { projects: setProjectsOrder(body.ids) });
      }
      const projectMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
      if (projectMatch && req.method === "PATCH") {
        const input = UpdateProjectSchema.parse(await readJsonBody(req));
        const row = db.prepare("UPDATE projects SET name = ?, preferences = ? WHERE id = ? RETURNING *")
          .get(input.name, JSON.stringify(input.preferences), projectMatch[1]);
        if (!row) return sendError(res, req, 404, "server.projectNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { project: projectRecord(row) });
      }
      if (projectMatch && req.method === "DELETE") {
        if (projectRuns.protectsProject(projectMatch[1])) throw new Error("请先结束项目动作并完成或跳过初始化");
        const removed = db.prepare("DELETE FROM projects WHERE id = ?").run(projectMatch[1]);
        return sendJson(res, 200, { deleted: Boolean(removed.changes) });
      }
      if (pathname === "/api/v1/messages/search" && req.method === "POST") {
        const parsed = MessageSearchSchema.parse(await readJsonBody(req));
        return sendJson(res, 200, collabEngine.conversationSearch.searchForUser(parsed));
      }
      if (pathname === "/api/v1/messages/search/stats" && req.method === "GET") {
        if (!isLoopbackRemote(req) || !isTrustedLocalOrigin(req)) {
          return sendJson(res, 403, { error: "Forbidden" });
        }
        const rawLimit = Number(url.searchParams.get("limit") ?? 20);
        const recentLimit = Number.isFinite(rawLimit)
          ? Math.min(200, Math.max(0, Math.floor(rawLimit)))
          : 20;
        return sendJson(res, 200, collabEngine.conversationSearch.getSearchStats({ recentLimit }));
      }
      const addWorktreeMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/git\/worktrees\/add$/);
      if (addWorktreeMatch && req.method === "POST") {
        try {
          const project = db.prepare("SELECT root, host_id FROM projects WHERE id = ?").get(decodeURIComponent(addWorktreeMatch[1])) as
            | { root?: string; host_id?: string | null }
            | undefined;
          if (!project?.host_id || !project.root) throw new Error("仅远程项目支持此接口创建 Worktree");
          if (!ssh.authorized(req)) return sendError(res, req, 403, "server.remoteWorktreeDesktopOnly", undefined, resolveRequestLocale(req));
          const input = await readJsonBody(req) as { branch?: unknown } | null;
          if (typeof input?.branch !== "string" || !input.branch.trim()) throw new Error("请输入分支名称");
          const created = await ssh.withWorkspaceFs(project.host_id, (rfs) =>
            remoteAddWorktree(
              (args, options) => ssh.execGit(project.host_id!, project.root!, args, options),
              project.root!,
              input.branch as string,
              rfs
            )
          );
          return sendJson(res, 201, { worktree: created });
        } catch (error) {
          return sendCaughtError(res, req, 400, error, "无法创建远程 Worktree");
        }
      }
      const removeWorktreeMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/git\/worktrees\/remove$/);
      if (removeWorktreeMatch && req.method === "POST") {
        try {
          const project = db.prepare("SELECT root, host_id FROM projects WHERE id = ?").get(decodeURIComponent(removeWorktreeMatch[1])) as
            | { root?: string; host_id?: string | null }
            | undefined;
          if (project?.host_id && project.root) {
            if (!ssh.authorized(req)) return sendError(res, req, 403, "server.remoteWorktreeDesktopOnly", undefined, resolveRequestLocale(req));
            const input = await readJsonBody(req) as { path?: unknown; missing?: unknown } | null;
            if (typeof input?.path !== "string" || typeof input.missing !== "boolean") throw new Error("请选择有效的 Worktree");
            const hostId = project.host_id;
            const root = project.root;
            const targetPath = String(input.path).replace(/\/+$/, "") || "/";
            const linked = db.prepare("SELECT root FROM projects WHERE host_id = ?").all(hostId) as Array<{ root?: string }>;
            if (linked.some((item) => {
              const projectRoot = String(item.root || "").replace(/\/+$/, "") || "/";
              return projectRoot === targetPath || projectRoot.startsWith(`${targetPath}/`);
            })) {
              throw new Error("此 Worktree 仍是已添加项目的目录，请先从项目列表移除该项目");
            }
            await ssh.withWorkspaceFs(hostId, (rfs) =>
              remoteRemoveWorktree(
                (args, options) => ssh.execGit(hostId, root, args, options),
                root,
                input.path as string,
                input.missing as boolean,
                rfs
              )
            );
            return sendJson(res, 200, { removed: true });
          }
          const input = await readJsonBody(req) as { path?: unknown; missing?: unknown } | null;
          if (typeof input?.path !== "string" || typeof input.missing !== "boolean") throw new Error("请选择有效的 Worktree");
          await removeWorktree(localDirectory(project?.root), input.path, input.missing, (target, remove) => {
            const projects = db.prepare("SELECT root FROM projects").all();
            if (projects.some(({ root }) => typeof root === "string" && containsDirectory(target, root))) {
              throw new Error("此 Worktree 仍是已添加项目的目录，请先从项目列表移除该项目");
            }
            return collabEngine.withWorkspaceRemoval(target, remove);
          });
          return sendJson(res, 200, { removed: true });
        } catch (error) {
          return sendCaughtError(res, req, 400, error, "无法移除 Worktree");
        }
      }
      const gitMatch = pathname.match(/^\/api\/v1\/(projects|channels|bots)\/([^/]+)\/git(?:\/(diff|file-content|blame|refs|compare|log|stage|unstage|discard|commit|sync|suggest-message))?$/);
      if (gitMatch && (req.method === "GET" || req.method === "POST")) {
        const [, scope, key, action] = gitMatch;
        const id = decodeURIComponent(key);
        const isReadStatus = req.method === "GET" && !action;
        const emptyGitWorkspace = (
          directory: string,
          extra?: Partial<Pick<GitWorkspace, "gitMissing">>,
        ): GitWorkspace => ({
          hasGit: false,
          directory,
          branch: "",
          ahead: 0,
          behind: 0,
          worktrees: [],
          changes: [],
          ...extra,
        });
        let directory: string;
        let remoteGitTarget: { hostId: string; root: string } | null = null;
        if (scope === "channels") {
          const channel = collabEngine.getChannel(id);
          if (!channel) throw new Error("会话不存在");
          if (channel.hostId) remoteGitTarget = { hostId: channel.hostId, root: channel.workspaceRoot };
          directory = remoteGitTarget?.root ?? previewRoot(channel);
        } else if (scope === "projects") {
          const proj = db.prepare("SELECT root, host_id FROM projects WHERE id = ?").get(id) as
            | { root?: string; host_id?: string | null }
            | undefined;
          if (proj?.host_id) {
            remoteGitTarget = { hostId: proj.host_id, root: proj.root || "" };
            directory = proj.root || "";
          } else {
            try {
              directory = localDirectory(proj?.root);
            } catch (error) {
              if (isReadStatus && proj?.root && (error as NodeJS.ErrnoException).code === "ENOENT") {
                return sendJson(res, 200, emptyGitWorkspace(proj.root));
              }
              throw error;
            }
          }
        } else {
          const bot = botRegistry.getBot(id);
          if (!bot) throw new Error("Bot 不存在");
          directory = bot.workspaceRoot || expandHomePath(settingsStore.getSettings().defaultWorkspaceRoot) || getBotWorkspaceDir(id, dataDir);
        }
        if (remoteGitTarget) {
          if (!ssh.authorized(req)) {
            if (isReadStatus) return sendJson(res, 200, emptyGitWorkspace(""));
            return sendError(res, req, 403, "server.remoteGitDesktopOnly", undefined, resolveRequestLocale(req));
          }
          const { hostId, root } = remoteGitTarget;
          const runGit = (args: readonly string[], options?: { maxBuffer?: number; timeoutMs?: number }) =>
            ssh.execGit(hostId, root, args, options);
          const withRemoteFs = <T>(fn: (fsImpl: ReturnType<typeof createRemoteWorkspaceFs>) => Promise<T>): Promise<T> =>
            ssh.withWorkspaceFs(hostId, fn);
          const loadWorkspace = (includeRegistered = false) =>
            withRemoteFs((fsImpl) => remoteGitWorkspace(runGit, root, { includeRegistered, fs: fsImpl }));
          try {
            if (req.method === "GET") {
              if (!action) {
                try {
                  return sendJson(res, 200, await loadWorkspace(scope === "projects"));
                } catch (error) {
                  if (error instanceof CodedError && error.code === "remote.notGitRepository") {
                    return sendJson(res, 200, emptyGitWorkspace(root));
                  }
                  throw error;
                }
              }
              if (action === "diff") {
                const sectionParam = url.searchParams.get("section");
                const section = sectionParam === "staged" || sectionParam === "unstaged" ? sectionParam : "all";
                const base = url.searchParams.get("base") || undefined;
                const commit = url.searchParams.get("commit") || undefined;
                const diff = await withRemoteFs((fsImpl) =>
                  remoteGitDiff(
                    runGit,
                    url.searchParams.get("path") || "",
                    { section, base, commit },
                    { root, fs: fsImpl }
                  )
                );
                return sendJson(res, 200, { diff });
              }
              if (action === "blame") {
                const relPath = url.searchParams.get("path") || "";
                if (!resolveSafeRemotePath(root, relPath)) throw new Error("Path outside workspace");
                const output = await runGit(["blame", "--line-porcelain", "--", relPath], { maxBuffer: 2 * 1024 * 1024 }).catch((error) => {
                  const msg = error instanceof Error ? error.message : String(error);
                  if (/no such path|does not exist|not a git repository|ambiguous argument|unknown revision|bad revision|no commit/i.test(msg)) {
                    return "";
                  }
                  throw error;
                });
                return sendJson(res, 200, { rows: parseGitBlameOutput(output) });
              }
              if (action === "refs") return sendJson(res, 200, await remoteGitRefs(runGit));
              if (action === "compare") {
                return sendJson(res, 200, await remoteGitCompare(runGit, url.searchParams.get("base") || ""));
              }
              if (action === "log") {
                const limit = Number(url.searchParams.get("limit") || 50);
                return sendJson(res, 200, { commits: await remoteGitLog(runGit, limit) });
              }
              if (action === "suggest-message") {
                return sendJson(res, 200, { message: await remoteGitSuggestCommitMessage(runGit) });
              }
            } else if (req.method === "POST") {
              const body = (await readJsonBody(req)) as Record<string, unknown> | null;
              if (action === "stage") {
                await remoteGitStage(runGit, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
                return sendJson(res, 200, await loadWorkspace());
              }
              if (action === "unstage") {
                await remoteGitUnstage(runGit, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
                return sendJson(res, 200, await loadWorkspace());
              }
              if (action === "discard") {
                await remoteGitDiscard(runGit, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
                return sendJson(res, 200, await loadWorkspace());
              }
              if (action === "commit") {
                const result = await remoteGitCommit(runGit, {
                  message: typeof body?.message === "string" ? body.message : "",
                  stageAll: Boolean(body?.stageAll),
                  amend: Boolean(body?.amend),
                  push: Boolean(body?.push),
                });
                const workspace = await loadWorkspace();
                return sendJson(res, 200, { ...result, workspace });
              }
              if (action === "sync") {
                const syncAction = body?.action;
                if (syncAction !== "push" && syncAction !== "pull" && syncAction !== "fetch") {
                  throw new Error("不支持的 Git 同步操作");
                }
                const result = await remoteGitSync(runGit, syncAction);
                const workspace = await loadWorkspace();
                return sendJson(res, 200, { ...result, workspace });
              }
            }
            return sendError(res, req, 405, "server.remoteGitMethodNotAllowed", undefined, resolveRequestLocale(req));
          } catch (error) {
            return sendCaughtError(res, req, 400, error, "无法执行远程 Git 操作");
          }
        }
        try {
          if (req.method === "GET") {
            if (!action) {
              try {
                return sendJson(res, 200, await gitWorkspace(directory, scope === "projects"));
              } catch (error) {
                if (error instanceof CodedError) {
                  if (error.code === "core.gitBinaryNotFound") {
                    return sendJson(res, 200, emptyGitWorkspace(directory, { gitMissing: true }));
                  }
                  if (error.code === "remote.localNotGitRepository" ||
                      (error.code === "core.gitOrDirNotFound" && !fs.existsSync(directory))) {
                    return sendJson(res, 200, emptyGitWorkspace(directory));
                  }
                }
                throw error;
              }
            }
            if (action === "diff") {
              const sectionParam = url.searchParams.get("section");
              const section = sectionParam === "staged" || sectionParam === "unstaged" ? sectionParam : "all";
              const base = url.searchParams.get("base") || undefined;
              const commit = url.searchParams.get("commit") || undefined;
              return sendJson(res, 200, { diff: await gitDiff(directory, url.searchParams.get("path") || "", { section, base, commit }) });
            }
            if (action === "file-content") {
              const ref = url.searchParams.get("ref") || "HEAD";
              return sendJson(res, 200, await gitFileContent(directory, url.searchParams.get("path") || "", ref));
            }
            if (action === "blame") {
              return sendJson(res, 200, await gitBlame(directory, url.searchParams.get("path") || ""));
            }
            if (action === "refs") return sendJson(res, 200, await gitRefs(directory));
            if (action === "compare") return sendJson(res, 200, await gitCompare(directory, url.searchParams.get("base") || ""));
            if (action === "log") {
              const limit = Number(url.searchParams.get("limit") || 50);
              return sendJson(res, 200, { commits: await gitLog(directory, limit) });
            }
          } else if (req.method === "POST" && scope === "channels") {
            const body = (await readJsonBody(req)) as Record<string, unknown> | null;
            if (action === "stage") {
              await gitStage(directory, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
              return sendJson(res, 200, await gitWorkspace(directory));
            }
            if (action === "unstage") {
              await gitUnstage(directory, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
              return sendJson(res, 200, await gitWorkspace(directory));
            }
            if (action === "discard") {
              await gitDiscard(directory, Array.isArray(body?.paths) ? body.paths as string[] : undefined);
              return sendJson(res, 200, await gitWorkspace(directory));
            }
            if (action === "commit") {
              const gitPrefs = settingsStore.getSettings().git;
              const commitChannel = collabEngine.getChannel(id);
              const botName =
                commitChannel?.type === "dm"
                  ? botRegistry.getBot(commitChannel.memberBotIds[0])?.name || "haoAgent"
                  : "haoAgent";
              const aiAuthorTrailer = gitPrefs ? buildGitAiAuthorTrailer(gitPrefs, botName) : null;
              const result = await gitCommit(directory, {
                message: typeof body?.message === "string" ? body.message : "",
                stageAll: Boolean(body?.stageAll),
                amend: Boolean(body?.amend),
                push: Boolean(body?.push),
                aiAuthorTrailer,
              });
              const workspace = await gitWorkspace(directory);
              return sendJson(res, 200, { ...result, workspace });
            }
            if (action === "sync") {
              const syncAction = body?.action;
              if (syncAction !== "push" && syncAction !== "pull" && syncAction !== "fetch") {
                throw new Error("不支持的 Git 同步操作");
              }
              const result = await gitSync(directory, syncAction);
              const workspace = await gitWorkspace(directory);
              return sendJson(res, 200, { ...result, workspace });
            }
            if (action === "suggest-message") {
              const message = await gitSuggestCommitMessage(directory);
              return sendJson(res, 200, { message });
            }
          }
          return sendError(res, req, 405, "server.gitMethodNotAllowed", undefined, resolveRequestLocale(req));
        } catch (error) {
          return sendCaughtError(res, req, 400, error, "无法执行 Git 操作");
        }
      }
      const botSessionsMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/sessions$/);
      if (botSessionsMatch && req.method === "POST") {
        const botId = decodeURIComponent(botSessionsMatch[1]);
        const input = CreateBotSessionInputSchema.parse(await readJsonBody(req));
        const bot = botRegistry.getBot(botId);
        if (!bot?.enabled) throw new Error("Bot 不可用");
        if (input.parentSessionId && (input.worktree || input.projectId || input.sourceChannelId)) throw new Error("分会话沿用主会话目录");
        const source = input.sourceChannelId ? collabEngine.getChannel(input.sourceChannelId) : null;
        if (input.sourceChannelId && (!source || source.type !== "dm" || source.archived || source.memberBotIds[0] !== botId || input.projectId)) {
          throw new Error("来源会话不可用");
        }
        const projectId = source?.projectId ?? input.projectId;
        const projMeta = projectId
          ? (db.prepare("SELECT root, host_id FROM projects WHERE id = ?").get(projectId) as
              | { root?: string; host_id?: string | null }
              | undefined)
          : undefined;
        if (projMeta?.host_id) {
          if (!ssh.authorized(req)) {
            return sendError(res, req, 403, "server.remoteSessionDesktopOnly", undefined, resolveRequestLocale(req));
          }
          const hostId = projMeta.host_id;
          const remoteRoot = remoteProjectRoot(projMeta.root);
          let workspaceRoot = source?.workspaceRoot || remoteRoot;
          let worktreeBranch = source?.worktreeBranch;
          let createdWorktree = false;
          if (input.worktree) {
            if ("branch" in input.worktree) {
              const created = await ssh.withWorkspaceFs(hostId, (rfs) =>
                remoteAddWorktree(
                  (args, options) => ssh.execGit(hostId, remoteRoot, args, options),
                  remoteRoot,
                  input.worktree && "branch" in input.worktree ? input.worktree.branch : "",
                  rfs
                )
              );
              workspaceRoot = created.path;
              worktreeBranch = created.branch;
              createdWorktree = true;
            } else {
              const existingTree = remoteProjectRoot(input.worktree.path);
              const st = await ssh.withWorkspaceFs(hostId, (rfs) => rfs.stat(existingTree));
              if (!st.isDirectory) throw new Error("所选远程 Worktree 目录不存在");
              workspaceRoot = existingTree;
            }
          } else {
            const st = await ssh.withWorkspaceFs(hostId, (rfs) => rfs.stat(workspaceRoot));
            if (!st.isDirectory) throw new Error("远程项目目录不存在");
          }
          const binding = input.parentSessionId ? undefined : { projectId, workspaceRoot, worktreeBranch };
          const existingEmpty = input.reuseEmpty && !createdWorktree
            ? collabEngine.findReusableEmptyBotSession(botId, input.runtimeType, input.parentSessionId, binding, input.remoteExecutionMode)
            : null;
          const channel = existingEmpty ?? collabEngine.createBotSession(
            botId,
            createdWorktree ? { ...input, reuseEmpty: false } : input,
            binding
          );
          return sendJson(res, existingEmpty ? 200 : 201, {
            channel,
            reused: Boolean(existingEmpty),
          });
        }
        const projectRoot = projectId && (!source || (input.worktree && "branch" in input.worktree))
          ? localDirectory(projMeta?.root)
          : undefined;
        const base = source ? previewRoot(source) : projectRoot || bot.workspaceRoot ||
          expandHomePath(settingsStore.getSettings().defaultWorkspaceRoot) || getBotWorkspaceDir(botId, dataDir);
        const initializeWith = input.worktree && "branch" in input.worktree ? input.worktree.initializeWith : undefined;
        if (initializeWith && !projectId) throw new Error("只有项目 Worktree 可以选择初始化动作");
        const action = initializeWith && projectId ? projectRuns.action(projectId, initializeWith) : undefined;
        const gitSettings = settingsStore.getSettings().git;
        const tree = input.worktree
          ? await resolveWorktree(base, input.worktree, dataDir, projectRoot, {
              updateLocalBaseBranch: gitSettings?.updateLocalBaseBranch,
            })
          : undefined;
        const workspaceRoot = tree?.directory ?? base;
        collabEngine.assertWorkspaceAvailable(workspaceRoot);
        const worktreeBranch = tree?.branch ?? source?.worktreeBranch;
        const binding = input.parentSessionId ? undefined : { projectId, workspaceRoot, worktreeBranch };
        const existingEmpty = input.reuseEmpty && !tree?.created
          ? collabEngine.findReusableEmptyBotSession(botId, input.runtimeType, input.parentSessionId, binding)
          : null;
        const channel = existingEmpty ?? collabEngine.createBotSession(botId, tree?.created ? { ...input, reuseEmpty: false } : input, binding);
        const initialization = tree?.created && action ? projectRuns.initialize(channel, action) : undefined;
        return sendJson(res, existingEmpty ? 200 : 201, {
          channel,
          initialization,
          reused: Boolean(existingEmpty),
        });
      }
      const permissionMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/permissions$/);
      if (permissionMatch && req.method === "PATCH") {
        const input = UpdateSessionPermissionsInputSchema.parse(await readJsonBody(req));
        const channel = await collabEngine.updateSessionPermissions(decodeURIComponent(permissionMatch[1]), input.approvalPolicy);
        return sendJson(res, 200, { channel });
      }
      const sessionConfigMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/session$/);
      if (sessionConfigMatch && req.method === "PATCH") {
        const input = UpdateSessionConfigInputSchema.parse(await readJsonBody(req));
        const channel = await collabEngine.updateSessionConfig(decodeURIComponent(sessionConfigMatch[1]), input);
        return sendJson(res, 200, { channel });
      }

      const botWorkspaceMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/workspace$/);
      if (botWorkspaceMatch && req.method === "POST") {
        const botId = decodeURIComponent(botWorkspaceMatch[1]);
        const existing = botRegistry.getBot(botId);
        if (!existing) return sendJson(res, 404, { error: "Bot not found" });
        const body = (await readJsonBody(req)) as {
          workspaceRoot?: unknown;
          migrateFiles?: unknown;
          resetActiveSession?: unknown;
        };
        const nextWorkspaceRoot =
          typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
        const migrateFiles = body.migrateFiles === true;
        const resetActiveSession = body.resetActiveSession === true;

        const defaultGlobalWs = expandHomePath(settingsStore.getSettings().defaultWorkspaceRoot);
        const fallbackBotWs = getBotWorkspaceDir(botId, dataDir);
        const oldEffectiveWs = existing.workspaceRoot || defaultGlobalWs || fallbackBotWs;
        const newEffectiveWs = nextWorkspaceRoot || defaultGlobalWs || fallbackBotWs;
        const workspaceChanged =
          path.resolve(oldEffectiveWs).toLowerCase() !==
          path.resolve(newEffectiveWs).toLowerCase();

        let migration: { copied: number; skipped: number; skippedDirs: string[] } | undefined;
        if (migrateFiles && workspaceChanged) {
          migration = copyWorkspaceFiles(oldEffectiveWs, newEffectiveWs);
        }

        const updated = botRegistry.updateBot(botId, { workspaceRoot: nextWorkspaceRoot });
        if (!updated) return sendJson(res, 404, { error: "Bot not found" });

        let sessionReset = false;
        if (resetActiveSession && workspaceChanged) {
          const dmChannelId = `ch_dm_${botId}`;
          if (collabEngine.getChannel(dmChannelId)) {
            collabEngine.resetChannelSession(dmChannelId, {
              reason: "工作区目录已切换",
            });
            sessionReset = true;
          }
        }

        return sendJson(res, 200, {
          bot: updated,
          oldWorkspace: oldEffectiveWs,
          newWorkspace: newEffectiveWs,
          migration,
          sessionReset,
        });
      }

      const botMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)$/);
      if (botMatch) {
        const botId = decodeURIComponent(botMatch[1]);
        if (req.method === "GET") {
          const bot = botRegistry.getBot(botId);
          if (!bot) return sendJson(res, 404, { error: "Bot not found" });
          return sendJson(res, 200, { bot });
        }
        if (req.method === "PATCH") {
          const patch = UpdateBotInputSchema.parse(await readJsonBody(req));
          const existing = botRegistry.getBot(botId);
          const runtimeChanged = Boolean(
            patch.runtimeType && existing && patch.runtimeType !== existing.runtimeType
          );
          const bot = botRegistry.updateBot(botId, patch);
          if (bot && runtimeChanged) collabEngine.syncBotHomeSessionToBotRuntime(botId);
          if (bot && patch.enabled) collabEngine.resumePendingForBot(botId);
          if (!bot) return sendJson(res, 404, { error: "Bot not found" });
          return sendJson(res, 200, { bot });
        }
        if (req.method === "DELETE") {
          const deleted = botRegistry.deleteBot(botId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      // ── 双层长期记忆统一 API（SQLite 唯一真相源：全局 user + Bot 专属 bot:<botId>）──
      if (pathname === "/api/v1/memory" && req.method === "GET") {
        const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
        return sendJson(res, 200, memoryStore.getSnapshot(scope));
      }
      if (pathname === "/api/v1/memory" && req.method === "DELETE") {
        const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
        memoryStore.clearScope(scope);
        return sendJson(res, 200, { ok: true, scope });
      }
      if (pathname === "/api/v1/memory/facts" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const parsed = SaveFactInputSchema.parse({
          ...body,
          scope: body.scope === "user" || body.scope === "bot" ? body.scope : undefined,
        });
        const fact = await memoryStore.saveFact(scope, parsed);
        return sendJson(res, 201, { fact });
      }
      const memFactQualityMatch = pathname.match(/^\/api\/v1\/memory\/facts\/([^/]+)\/quality$/);
      if (memFactQualityMatch && req.method === "PATCH") {
        const factId = decodeURIComponent(memFactQualityMatch[1]);
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const parsed = UpdateFactQualityInputSchema.parse(body);
        const fact = memoryStore.updateFactQuality(scope, factId, parsed);
        if (!fact) return sendError(res, req, 404, "server.factNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { fact });
      }
      if (pathname === "/api/v1/memory/facts/batch-privatize" && req.method === "POST") {
        const parsed = BatchPrivatizeInputSchema.parse(await readJsonBody(req));
        const facts = memoryStore.batchPrivatize(parsed.scope, parsed.factIds);
        return sendJson(res, 200, { ok: true, count: facts.length, facts });
      }
      const memFactPrivacyMatch = pathname.match(/^\/api\/v1\/memory\/facts\/([^/]+)\/privacy$/);
      if (memFactPrivacyMatch && req.method === "POST") {
        const factId = decodeURIComponent(memFactPrivacyMatch[1]);
        const parsed = SetFactPrivacyInputSchema.parse(await readJsonBody(req));
        const fact = memoryStore.setFactPrivacy(parsed.scope, factId, {
          isPrivate: parsed.isPrivate,
          privateLabel: parsed.privateLabel,
        });
        if (!fact) return sendError(res, req, 404, "server.factNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { fact });
      }
      const memFactRevealMatch = pathname.match(/^\/api\/v1\/memory\/facts\/([^/]+)\/reveal$/);
      if (memFactRevealMatch && req.method === "POST") {
        const factId = decodeURIComponent(memFactRevealMatch[1]);
        const revealed = memoryStore.revealPrivateFact(factId);
        if (!revealed) return sendError(res, req, 404, "server.privateEntryNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, revealed);
      }
      const memCandRevealMatch = pathname.match(/^\/api\/v1\/memory\/candidates\/([^/]+)\/reveal$/);
      if (memCandRevealMatch && req.method === "POST") {
        const candId = decodeURIComponent(memCandRevealMatch[1]);
        const revealed = memoryStore.revealPrivateCandidate(candId);
        if (!revealed) return sendError(res, req, 404, "server.privateCandidateNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, revealed);
      }
      if (pathname === "/api/v1/memory/privacy/grants" && req.method === "GET") {
        const channelId = url.searchParams.get("channelId")?.trim() || "";
        const botId = url.searchParams.get("botId")?.trim() || undefined;
        const grants = channelId ? memoryStore.listActivePrivacyGrants(channelId, botId) : [];
        return sendJson(res, 200, { grants, vaultStatus: memoryStore.getVaultStatus() });
      }
      if (pathname === "/api/v1/memory/privacy/grants" && req.method === "POST") {
        const parsed = GrantPrivateMemoryInputSchema.parse(await readJsonBody(req));
        const grants = memoryStore.createPrivacyGrants({
          channelId: parsed.channelId,
          botId: parsed.botId,
          factIds: parsed.factIds,
          grantMode: "session",
          ttlMinutes: parsed.ttlMinutes,
        });
        for (const g of grants) {
          memoryStore.recordPrivacyAudit({
            channelId: parsed.channelId,
            botId: parsed.botId,
            factId: g.factId,
            privateLabel: g.privateLabel,
            reason: "用户在记忆面板手动临时授权",
            decision: "manual_grant",
            grantMode: "session",
          });
        }
        return sendJson(res, 201, { grants });
      }
      if (pathname === "/api/v1/memory/privacy/grants/revoke" && req.method === "POST") {
        const parsed = RevokePrivacyGrantsInputSchema.parse(await readJsonBody(req));
        const revoked = memoryStore.revokePrivacyGrants(parsed);
        return sendJson(res, 200, { ok: true, revoked });
      }
      if (pathname === "/api/v1/memory/privacy/audit" && req.method === "GET") {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || 50));
        return sendJson(res, 200, { entries: memoryStore.listPrivacyAudit(limit) });
      }
      const memFactMatch = pathname.match(/^\/api\/v1\/memory\/facts\/([^/]+)$/);
      if (memFactMatch) {
        const factId = decodeURIComponent(memFactMatch[1]);
        if (req.method === "PATCH") {
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const scope =
            typeof body.scope === "string" && body.scope.trim()
              ? body.scope.trim()
              : USER_MEMORY_SCOPE;
          const parsed = EditFactInputSchema.parse({ ...body, id: factId });
          const fact = await memoryStore.editFact(scope, parsed, { allowPrivate: true });
          if (!fact) return sendError(res, req, 404, "server.factNotFound", undefined, resolveRequestLocale(req));
          return sendJson(res, 200, { fact });
        }
        if (req.method === "DELETE") {
          const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
          const deleted = memoryStore.deleteFact(scope, { id: factId }, { allowPrivate: true });
          if (!deleted) return sendError(res, req, 404, "server.factNotFound", undefined, resolveRequestLocale(req));
          return sendJson(res, 200, { deleted: true, fact: deleted });
        }
      }
      if (pathname === "/api/v1/memory/experiences" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const parsed = SaveExperienceInputSchema.parse({
          ...body,
          scope: body.scope === "user" || body.scope === "bot" ? body.scope : undefined,
        });
        const experience = memoryStore.saveExperience(scope, parsed);
        return sendJson(res, 200, { experience });
      }
      const memExpMatch = pathname.match(/^\/api\/v1\/memory\/experiences\/([^/]+)$/);
      if (memExpMatch && req.method === "DELETE") {
        const expId = decodeURIComponent(memExpMatch[1]);
        const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
        const deleted = memoryStore.deleteExperience(scope, expId);
        return sendJson(res, deleted ? 200 : 404, { deleted });
      }
      if (pathname === "/api/v1/memory/candidates" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const parsed = CreateCandidateInputSchema.parse({
          ...body,
          scope: body.scope === "user" || body.scope === "bot" ? body.scope : undefined,
        });
        const candidate = memoryStore.addCandidate(scope, parsed);
        return sendJson(res, 201, { candidate });
      }
      const memCandResolveMatch = pathname.match(/^\/api\/v1\/memory\/candidates\/([^/]+)\/resolve$/);
      if (memCandResolveMatch && req.method === "POST") {
        const candId = decodeURIComponent(memCandResolveMatch[1]);
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const parsed = ResolveCandidateInputSchema.parse(body);
        const result = await memoryStore.resolveCandidate(scope, candId, parsed);
        if (!result.resolved) return sendError(res, req, 404, "server.candidateNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, result);
      }
      if (pathname === "/api/v1/memory/delete-selected" && req.method === "POST") {
        const parsed = DeleteSelectedMemoryInputSchema.parse(await readJsonBody(req));
        const result = memoryStore.deleteSelected(parsed);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const memRestoreMatch = pathname.match(/^\/api\/v1\/memory\/history\/([^/]+)\/restore$/);
      if (memRestoreMatch && req.method === "POST") {
        const eventId = decodeURIComponent(memRestoreMatch[1]);
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope =
          typeof body.scope === "string" && body.scope.trim()
            ? body.scope.trim()
            : USER_MEMORY_SCOPE;
        const fact = memoryStore.restoreDeleted(scope, eventId);
        if (!fact) return sendError(res, req, 404, "server.factRestoreFailed", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { restored: true, fact });
      }
      if (pathname === "/api/v1/memory/history" && req.method === "DELETE") {
        const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
        const cleared = memoryStore.clearHistory(scope);
        return sendJson(res, 200, { ok: true, cleared });
      }
      if (pathname === "/api/v1/memory/export" && req.method === "GET") {
        const scope = url.searchParams.get("scope")?.trim() || USER_MEMORY_SCOPE;
        const format = url.searchParams.get("format") || "json";
        const includePrivate = url.searchParams.get("includePrivate") === "1";
        if (format === "markdown") {
          const markdown = memoryStore.exportMarkdown(scope);
          return sendJson(res, 200, { format: "markdown", scope, markdown });
        }
        return sendJson(res, 200, {
          format: "json",
          scope,
          data: memoryStore.exportBackup(scope, { includePrivate }),
        });
      }
      if (pathname === "/api/v1/memory/import/preview" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          scope?: string;
          mode?: "merge" | "replace";
          source?: "dsh" | "upload";
          data?: unknown;
        };
        const scope = body.scope?.trim() || USER_MEMORY_SCOPE;
        const mode = body.mode === "replace" ? "replace" : "merge";
        const preview =
          body.source === "dsh"
            ? memoryStore.importFromDshFile({ scope, mode, previewOnly: true })
            : memoryStore.previewImport(body.data, { scope, mode });
        return sendJson(res, 200, { preview });
      }
      if (pathname === "/api/v1/memory/import" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          scope?: string;
          mode?: "merge" | "replace";
          source?: "dsh" | "upload";
          data?: unknown;
        };
        const scope = body.scope?.trim() || USER_MEMORY_SCOPE;
        const mode = body.mode === "replace" ? "replace" : "merge";
        const result =
          body.source === "dsh"
            ? memoryStore.importFromDshFile({ scope, mode, previewOnly: false })
            : memoryStore.importBackup(body.data, { scope, mode });
        return sendJson(res, 200, { ok: true, result });
      }
      if (pathname === "/api/v1/memory/open-folder" && req.method === "POST") {
        fs.mkdirSync(dataDir, { recursive: true });
        try {
          const cmd =
            process.platform === "win32"
              ? "explorer"
              : process.platform === "darwin"
                ? "open"
                : "xdg-open";
          const child = spawn(cmd, [dataDir], { detached: true, stdio: "ignore" });
          child.unref();
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 500, {
            error: err instanceof Error ? err.message : "无法打开记忆文件夹",
          });
        }
      }
      if (pathname === "/api/v1/memory/search" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const botId = typeof body.botId === "string" ? body.botId.trim() : undefined;
        const parsed = SearchMemoriesInputSchema.parse(body);
        const scopes = memoryStore.resolveTargetScopes(botId, parsed.scope);
        const results = await memoryStore.searchMemories(scopes, parsed);
        return sendJson(res, 200, { results });
      }

      // ── Bot 独立记忆 API（兼容保留） ──
      const memMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/memory(?:\/(raw|search))?$/);
      if (memMatch) {
        const botId = decodeURIComponent(memMatch[1]);
        const sub = memMatch[2];
        if (!sub && req.method === "GET") {
          return sendJson(res, 200, {
            botId,
            items: memoryStore.listMemories(botId),
            raw: memoryStore.readRawMarkdown(botId),
            snapshot: memoryStore.getSnapshot(botMemoryScope(botId)),
          });
        }
        if (sub === "raw" && req.method === "PUT") {
          const body = (await readJsonBody(req)) as { markdown?: string };
          const result = memoryStore.writeRawMarkdown(botId, String(body.markdown ?? ""));
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (sub === "search" && req.method === "POST") {
          const q = SearchMemoryInputSchema.parse(await readJsonBody(req));
          const results = await memoryStore.searchMemory(botId, q);
          return sendJson(res, 200, { results });
        }
      }

      // ── Bot 目录文件树浏览与任意相对路径文件读写 API ──
      if (pathname === "/api/v1/git/identity" && req.method === "GET") {
        // Git identity is sensitive: reject cross-origin readers (any website
        // can hit this localhost endpoint via sendJson's permissive CORS).
        if (!isAllowedGitOrigin(req.headers.origin)) {
          return sendError(res, req, 403, "server.gitIdentityDesktopOnly", undefined, resolveRequestLocale(req));
        }
        const cwdParam = url.searchParams.get("cwd") || undefined;
        const identity = await getGitUserIdentity(cwdParam);
        return sendJson(res, 200, identity);
      }

      if (pathname.startsWith("/api/v1/git-hosts/") || pathname.startsWith("/api/v1/code-hosts/")) {
        if (!isAllowedGitOrigin(req.headers.origin)) {
          return sendError(res, req, 403, "server.gitHostsDesktopOnly", undefined, resolveRequestLocale(req));
        }
        if ((pathname === "/api/v1/git-hosts/status" || pathname === "/api/v1/code-hosts/status") && req.method === "GET") {
          const hosts = await Promise.all(codeHostRegistry.list().map((provider) => provider.status(false)));
          return sendJson(res, 200, { hosts });
        }
        if ((pathname === "/api/v1/git-hosts/refresh" || pathname === "/api/v1/code-hosts/refresh") && req.method === "POST") {
          const hosts = await Promise.all(codeHostRegistry.list().map((provider) => provider.status(true)));
          return sendJson(res, 200, { hosts });
        }
        if (pathname === "/api/v1/git-hosts/github/login" && req.method === "POST") {
          if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
            return sendError(res, req, 415, "server.jsonRequestRequired", undefined, resolveRequestLocale(req));
          }
          const body = (await readJsonBody(req)) as { mode?: unknown } | null;
          const mode = body?.mode;
          if (mode !== "login" && mode !== "refresh-scopes") {
            return sendError(res, req, 400, "server.gitHostInvalidLoginMode", undefined, resolveRequestLocale(req));
          }
          if (gitHosts.isLoginInProgress()) {
            return sendError(res, req, 409, "server.gitHostLoginInProgress", undefined, resolveRequestLocale(req));
          }
          const allowedOrigin = req.headers.origin;
          const sseHeaders: Record<string, string> = {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Haoagent-Review, X-HaoAgent-Locale",
          };
          if (allowedOrigin) {
            sseHeaders["Access-Control-Allow-Origin"] = allowedOrigin;
            sseHeaders["Vary"] = "Origin";
          }
          res.writeHead(200, sseHeaders);
          res.flushHeaders?.();
          const onClose = () => {
            if (!res.writableEnded) {
              gitHosts.cancelLogin();
            }
          };
          res.once("close", onClose);
          try {
            await gitHosts.startGitHubLogin(mode, (event) => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(`data: ${JSON.stringify(event)}\n\n`);
              }
            });
          } catch (err) {
            if (!res.writableEnded && !res.destroyed) {
              const locale = resolveRequestLocale(req);
              const message = err instanceof CodedError
                ? formatMessage(err.code, locale, err.params)
                : err instanceof Error
                  ? redactGitHubTokens(err.message)
                  : formatMessage("server.unknownErrorType", locale);
              res.write(`data: ${JSON.stringify({ type: "error", message })}\n\n`);
            }
          } finally {
            res.off("close", onClose);
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          }
          return;
        }
        if (pathname === "/api/v1/git-hosts/github/login/cancel" && req.method === "POST") {
          const cancelled = gitHosts.cancelLogin();
          return sendJson(res, 200, { ok: true, cancelled });
        }
        if (pathname === "/api/v1/code-hosts/gitee/credential" && req.method === "PUT") {
          const locale = resolveRequestLocale(req);
          if (!isLoopbackRemote(req)) {
            return sendError(res, req, 403, "server.gitHostsDesktopOnly", undefined, locale);
          }
          if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
            return sendError(res, req, 415, "server.jsonRequestRequired", undefined, locale);
          }
          const body = (await readJsonBody(req, 16 * 1024)) as { host?: unknown; token?: unknown } | null;
          const rawHost =
            body?.host === undefined
              ? GITEE_HOST
              : typeof body.host === "string"
                ? body.host.trim().toLowerCase()
                : "";
          if (!rawHost || rawHost !== GITEE_HOST) {
            return sendError(res, req, 400, "codeHost.giteeInvalidHost", undefined, locale);
          }
          const rawToken = typeof body?.token === "string" ? body.token.trim() : "";
          if (!rawToken) {
            return sendError(res, req, 400, "codeHost.tokenRequired", undefined, locale);
          }
          if (rawToken.length > 512 || /[\s\u0000-\u001f\u007f]/.test(rawToken)) {
            return sendError(res, req, 400, "codeHost.tokenInvalid", undefined, locale);
          }
          if (!credentialStore.isKeyReady()) {
            return sendError(res, req, 503, "codeHost.credentialKeyNotReady", undefined, locale);
          }
          if (!giteeProvider) {
            return sendError(res, req, 501, "codeHost.notImplemented", undefined, locale);
          }
          const verified = await giteeProvider.verifyToken(rawToken, {
            tokenSource: "pat",
            insecureStorage: credentialStore.isInsecureStorage(),
          });
          if (!verified.ok) {
            if (verified.code === "login") {
              return sendError(res, req, 400, "codeHost.tokenInvalid", undefined, locale);
            }
            if (verified.code === "rate") {
              return sendError(res, req, 429, "codeHost.giteeRateLimited", undefined, locale);
            }
            if (verified.code === "offline") {
              return sendError(res, req, 502, "codeHost.giteeOffline", undefined, locale);
            }
            return sendError(res, req, 502, "codeHost.giteeReadFailed", undefined, locale);
          }
          credentialStore.saveCredential("gitee", GITEE_HOST, verified.login, rawToken, "pat");
          giteeProvider.clearCache();
          return sendJson(res, 200, verified.status);
        }
        if (pathname === "/api/v1/code-hosts/gitee/credential" && req.method === "DELETE") {
          const locale = resolveRequestLocale(req);
          if (!isLoopbackRemote(req)) {
            return sendError(res, req, 403, "server.gitHostsDesktopOnly", undefined, locale);
          }
          if (!giteeProvider) {
            return sendError(res, req, 501, "codeHost.notImplemented", undefined, locale);
          }
          const deleted = credentialStore.deleteCredential("gitee", GITEE_HOST);
          giteeProvider.clearCache();
          if (!deleted && giteeProvider.getTokenSource(GITEE_HOST) === "GITEE_TOKEN") {
            return sendError(res, req, 400, "codeHost.tokenFromEnv", undefined, locale);
          }
          const status = await giteeProvider.status(true);
          return sendJson(res, 200, status);
        }
      }

      const fileActionMatch = pathname.match(/^\/api\/v1\/(bots|channels)\/([^/]+)\/file-action$/);
      if (fileActionMatch && req.method === "POST") {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
          return sendError(res, req, 415, "server.jsonRequestRequired", undefined, resolveRequestLocale(req));
        }
        const id = decodeURIComponent(fileActionMatch[2]);
        const body = await readJsonBody(req);
        const workspaceScope = (body as { scope?: unknown } | null)?.scope === "workspace";
        let dir: string;
        let managed: string[];
        let groupDir: string | undefined;
        if (fileActionMatch[1] === "bots") {
          if (!botRegistry.getBot(id)) return sendError(res, req, 404, "bot.notFound", undefined, resolveRequestLocale(req));
          dir = getBotDir(id, dataDir);
          managed = ["bot.json", "memory.md", "persona.md", "sessions", "memory"];
        } else {
          const channel = collabEngine.getChannel(id);
          if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
          if (channel.hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteFilesDesktopOnly", undefined, resolveRequestLocale(req));
            }
            try {
              const result =
                body && typeof body === "object" && Array.isArray((body as { paths?: unknown }).paths)
                  ? await ssh.withWorkspaceFs(channel.hostId, (rfs) =>
                      applyRemoteFileTreeBatchAction(rfs, channel.workspaceRoot, body)
                    )
                  : await ssh.withWorkspaceFs(channel.hostId, (rfs) =>
                      applyRemoteFileTreeAction(rfs, channel.workspaceRoot, body)
                    );
              return sendJson(res, 200, result);
            } catch (error) {
              return sendCaughtError(res, req, 400, error, "远程文件操作失败");
            }
          }
          if (channel.type === "dm") {
            // The inspector's "会话工作区" tree is a real project folder, not the bot dir.
            if (!workspaceScope) return sendError(res, req, 400, "server.workspaceRequired", undefined, resolveRequestLocale(req));
            dir = previewRoot(channel);
            if (!isWorkspaceEditable(channel, dir)) {
              return sendError(res, req, 403, "server.workspaceReadOnly", undefined, resolveRequestLocale(req));
            }
            managed = [];
          } else {
            const custom = channel.workspaceRoot &&
              path.resolve(channel.workspaceRoot) !== path.resolve(getGroupWorkspaceDir(id, dataDir));
            groupDir = getGroupDir(id, dataDir);
            dir = custom ? channel.workspaceRoot : groupDir;
            managed = [];
          }
        }
        try {
          if (groupDir) {
            const realDir = fs.realpathSync(dir);
            const realGroupDir = fs.realpathSync(groupDir);
            const relativeGroupDir = path.relative(realDir, realGroupDir);
            if (!relativeGroupDir) {
              managed = GROUP_SCAFFOLD_FILES.map(name => name.toLowerCase());
            } else if (containsDirectory(realDir, realGroupDir)) {
              managed = [relativeGroupDir.split(path.sep).join("/").toLowerCase() + "/"];
            }
          }
          if (body && typeof body === "object" && Array.isArray((body as { paths?: unknown }).paths)) {
            return sendJson(res, 200, applyFileTreeBatchAction(dir, managed, body));
          }
          return sendJson(res, 200, applyFileTreeAction(dir, managed, body));
        } catch (error) {
          if (error instanceof CodedError) {
            sendError(res, req, error.statusCode, error.code, error.params, resolveRequestLocale(req));
            return;
          }
          const fsError = error as NodeJS.ErrnoException;
          const message = fsError.code === "EEXIST" ? "目标名称已存在" :
            fsError.code === "ENOENT" ? "文件或目录不存在，请刷新文件树" :
            error instanceof Error ? error.message : "文件操作失败";
          return sendJson(res, 400, { error: message });
        }
      }

      const fileUploadMatch = pathname.match(/^\/api\/v1\/(bots|channels)\/([^/]+)\/file-upload$/);
      if (fileUploadMatch && req.method === "POST") {
        if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
          return sendError(res, req, 415, "server.jsonRequestRequired", undefined, resolveRequestLocale(req));
        }
        const id = decodeURIComponent(fileUploadMatch[2]);
        // Up to 20 files; allow generous JSON/base64 envelope up to ~128 MiB while
        // enforcing the per-file 15 MiB decoded cap below.
        const body = (await readJsonBody(req, 128 * 1024 * 1024)) as {
          dir?: unknown;
          scope?: unknown;
          files?: Array<{ name?: unknown; dataBase64?: unknown }>;
        } | null;
        const rawDir = typeof body?.dir === "string" ? trimSlashes(body.dir) : "";
        const rawFiles = Array.isArray(body?.files) ? body.files : [];
        if (rawFiles.length === 0) return sendError(res, req, 400, "server.uploadFilesRequired", undefined, resolveRequestLocale(req));
        if (rawFiles.length > 20) return sendError(res, req, 400, "server.uploadFilesTooMany", undefined, resolveRequestLocale(req));
        const workspaceScope = body?.scope === "workspace";
        const MAX_TREE_UPLOAD_BYTES = 15 * 1024 * 1024;
        const sanitizeName = (value: unknown): string => {
          if (typeof value !== "string") throw new Error("文件名无效");
          const trimmed = value.trim();
          if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/:"*?<>|\x00-\x1f]/.test(trimmed)) {
            throw new Error(`文件名无效：${trimmed}`);
          }
          return trimmed;
        };

        if (fileUploadMatch[1] === "channels") {
          const channel = collabEngine.getChannel(id);
          if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
          if (channel.hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteFilesDesktopOnly", undefined, resolveRequestLocale(req));
            }
            try {
              const locale = resolveRequestLocale(req);
              if (rawDir.split("/").some(seg => !seg || seg === "." || seg === ".." || /[\x00-\x1f]/.test(seg))) {
                return sendError(res, req, 400, "server.targetOutsideWorkspace", undefined, locale);
              }
              const uploaded: string[] = [];
              await ssh.withWorkspaceFs(channel.hostId, async (fsImpl) => {
                for (const item of rawFiles) {
                  const name = sanitizeName(item.name);
                  const buf = Buffer.from(String(item.dataBase64 ?? ""), "base64");
                  if (buf.length > MAX_TREE_UPLOAD_BYTES) {
                    throw new Error(locale === "en-US"
                      ? `File "${name}" exceeds the 15 MB limit`
                      : `文件「${name}」超过 15MB 限制`);
                  }
                  let rel = rawDir ? `${rawDir}/${name}` : name;
                  let abs = resolveSafeRemotePath(channel.workspaceRoot, rel);
                  if (!abs) throw new Error(`路径无效：${rel}`);
                  // Defense-in-depth: sibling file-action routes enforce this too.
                  await assertRemoteParentWithinRoot(fsImpl, channel.workspaceRoot, abs);
                  let idx = 1;
                  while (await fsImpl.lstat(abs).then(() => true, () => false)) {
                    const dot = name.lastIndexOf(".");
                    const suffix = idx === 1 ? " 副本" : ` 副本 ${idx}`;
                    const nextName = dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
                    rel = rawDir ? `${rawDir}/${nextName}` : nextName;
                    abs = resolveSafeRemotePath(channel.workspaceRoot, rel);
                    if (!abs) throw new Error(`路径无效：${rel}`);
                    await assertRemoteParentWithinRoot(fsImpl, channel.workspaceRoot, abs);
                    idx++;
                  }
                  await fsImpl.writeFile(abs, buf);
                  uploaded.push(rel);
                }
              });
              return sendJson(res, 200, { paths: uploaded });
            } catch (error) {
              return sendJson(res, 400, { error: error instanceof Error ? error.message : "远程文件上传失败" });
            }
          }
        }

        let dir: string;
        if (fileUploadMatch[1] === "bots") {
          if (!botRegistry.getBot(id)) return sendError(res, req, 404, "bot.notFound", undefined, resolveRequestLocale(req));
          dir = getBotDir(id, dataDir);
        } else {
          const channel = collabEngine.getChannel(id);
          if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
          if (channel.type === "dm") {
            if (!workspaceScope) return sendError(res, req, 400, "server.workspaceRequired", undefined, resolveRequestLocale(req));
            dir = previewRoot(channel);
            if (!isWorkspaceEditable(channel, dir)) {
              return sendError(res, req, 403, "server.workspaceReadOnly", undefined, resolveRequestLocale(req));
            }
          } else {
            const custom = channel.workspaceRoot &&
              path.resolve(channel.workspaceRoot) !== path.resolve(getGroupWorkspaceDir(id, dataDir));
            dir = custom ? channel.workspaceRoot : getGroupDir(id, dataDir);
          }
        }
        try {
          const realRoot = fs.realpathSync(dir);
          const targetDirAbs = rawDir ? path.join(realRoot, ...rawDir.split("/")) : realRoot;
          const realTargetDir = fs.realpathSync(targetDirAbs);
          const relCheck = path.relative(realRoot, realTargetDir);
          if (relCheck === ".." || relCheck.startsWith(".." + path.sep) || path.isAbsolute(relCheck)) {
            return sendError(res, req, 400, "server.targetOutsideWorkspace", undefined, resolveRequestLocale(req));
          }
          const uploaded: string[] = [];
          for (const item of rawFiles) {
            const name = sanitizeName(item.name);
            const buf = Buffer.from(String(item.dataBase64 ?? ""), "base64");
            if (buf.length > MAX_TREE_UPLOAD_BYTES) throw new Error(`文件过大：${name}`);
            let finalName = name;
            let idx = 1;
            while (fs.lstatSync(path.join(realTargetDir, finalName), { throwIfNoEntry: false })) {
              const dot = name.lastIndexOf(".");
              const suffix = idx === 1 ? " 副本" : ` 副本 ${idx}`;
              finalName = dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
              idx++;
            }
            fs.writeFileSync(path.join(realTargetDir, finalName), buf, { flag: "wx" });
            uploaded.push(rawDir ? `${rawDir}/${finalName}` : finalName);
          }
          return sendJson(res, 200, { paths: uploaded });
        } catch (error) {
          return sendJson(res, 400, { error: error instanceof Error ? error.message : "上传文件失败" });
        }
      }

      const botFileRawMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/file\/raw$/);
      if (botFileRawMatch && req.method === "GET") {
        const botId = decodeURIComponent(botFileRawMatch[1]);
        const bot = botRegistry.getBot(botId);
        if (!bot) return sendJson(res, 404, { error: "Bot not found" });
        const relPath = url.searchParams.get("path") || "";
        const botDir = getBotDir(botId, dataDir);
        const fullPath = resolveSafeBotPath(botDir, relPath);
        if (!fullPath) return sendJson(res, 400, { error: "Invalid file path" });
        if (!fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: `File not found: ${relPath}` });
        }
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          return sendJson(res, 400, { error: "Target path is a directory" });
        }
        const format = documentFormat(fullPath);
        if (format) return sendDocument(req, res, botDir, fullPath, stat, format);
        if (!isWithinRealDir(botDir, fullPath, stat)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        if (stat.size > MAX_PREVIEW_FILE_BYTES) {
          return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
        }
        const mime = getRawPreviewMime(fullPath);
        const content = fs.readFileSync(fullPath);
        res.statusCode = 200;
        res.setHeader("Content-Type", mime ?? "application/octet-stream");
        if (mime) res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-store");
        res.end(content);
        return;
      }

      const botFileQueryMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/file$/);
      if (botFileQueryMatch) {
        const botId = decodeURIComponent(botFileQueryMatch[1]);
        const bot = botRegistry.getBot(botId);
        if (!bot) return sendJson(res, 404, { error: "Bot not found" });
        const relPath = url.searchParams.get("path") || "";
        const botDir = getBotDir(botId, dataDir);
        const fullPath = resolveSafeBotPath(botDir, relPath);
        if (!fullPath) return sendJson(res, 400, { error: "Invalid file path" });
        const format = documentFormat(fullPath);
        if (format && req.method === "PUT") return sendError(res, req, 403, "server.documentPreviewOnly", undefined, resolveRequestLocale(req));
        const managedConfig = isBotJson(botDir, fullPath);

        if (req.method === "GET") {
          if (!fs.existsSync(fullPath)) {
            return sendJson(res, 404, { error: `File not found: ${relPath}` });
          }
          const stat = fs.statSync(fullPath);
          if (stat.isDirectory()) {
            return sendJson(res, 400, { error: "Target path is a directory" });
          }
          const mime = getImageMime(fullPath);
          if (mime) {
            if (stat.size > MAX_PREVIEW_FILE_BYTES) {
              return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
            }
            const b64 = (await readFileBytesWithRetry(fullPath)).toString("base64");
            return sendJson(res, 200, {
              path: relPath,
              name: path.basename(fullPath),
              readonly: true,
              isImage: true,
              dataUrl: `data:${mime};base64,${b64}`,
              content: "",
            });
          }
          const model3d = getModel3dInfo(fullPath);
          if (model3d || format) {
            if (format && !isWithinRealDir(botDir, fullPath, stat)) {
              return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
            }
            if (stat.size > MAX_PREVIEW_FILE_BYTES) {
              return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
            }
            return sendJson(res, 200, {
              path: relPath,
              name: path.basename(fullPath),
              readonly: true,
              isImage: false,
              ...(model3d ? { isModel3d: true, modelFormat: model3d.format } : { documentFormat: format }),
              fileSize: stat.size,
              rawUrl: `/api/v1/bots/${encodeURIComponent(botId)}/file/raw?path=${encodeURIComponent(relPath)}`,
              content: "",
            });
          }
          let content: string;
          if (managedConfig) {
            content = botRegistry.getBotJsonContent(bot);
          } else {
            if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
              return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
            }
            let bytes: Buffer;
            try {
              bytes = await readFileBytesWithRetry(fullPath);
            } catch (err) {
              if (isTransientFileLockError(err)) {
                return sendError(res, req, 409, "server.fileBusy", undefined, resolveRequestLocale(req));
              }
              throw err;
            }
            content = bytes.toString("utf8");
            if (isBinaryOrUnsupportedText(bytes, content)) {
              return sendError(res, req, 415, "server.fileFormatDesktopOnly", undefined, resolveRequestLocale(req));
            }
          }
          const htmlFile = isHtmlFile(fullPath);
          return sendJson(res, 200, {
            path: relPath,
            name: path.basename(fullPath),
            readonly: false,
            isImage: false,
            ...(htmlFile
              ? {
                  isHtml: true,
                  previewUrl: `${getPreviewOrigin()}/preview/bots/${encodeURIComponent(botId)}/${encodeRelPathSegments(relPath)}`,
                  localFileUrl: pathToFileURL(fullPath).href,
                }
              : {}),
            content,
          });
        }

        if (req.method === "PUT") {
          const normRel = relPath.replace(/\\/g, "/");
          const body = (await readJsonBody(req)) as { content?: string; originalContent?: string };
          if (managedConfig) return saveBotJson(req, res, botId, body, botRegistry, collabEngine);
          const text = String(body.content ?? "");
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          if (normRel === "MEMORY.md") {
            memoryStore.writeRawMarkdown(botId, text);
          } else {
            fs.writeFileSync(fullPath, text, "utf-8");
          }
          return sendJson(res, 200, { ok: true, path: normRel });
        }
      }

      const botFilesMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/files(?:\/([^/]+))?$/);
      if (botFilesMatch) {
        const botId = decodeURIComponent(botFilesMatch[1]);
        const fileName = botFilesMatch[2] ? decodeURIComponent(botFilesMatch[2]) : null;
        const bot = botRegistry.getBot(botId);
        if (!bot) return sendJson(res, 404, { error: "Bot not found" });

        botRegistry.ensureBotScaffold(botId);
        const botDir = getBotDir(botId, dataDir);

        if (!fileName && req.method === "GET") {
          const lazyDir = url.searchParams.get("dir") || "";
          if (lazyDir) {
            const subtree = buildLazySubtree(botDir, lazyDir);
            if (!subtree) return sendJson(res, 400, { error: "Invalid directory" });
            return sendJson(res, 200, { botId, dir: botDir, dirPath: subtree.dir, tree: subtree.tree });
          }
          const tree = buildFileTree(botDir);
          const flat = tree.map((n) => ({ name: n.name, type: n.type }));
          return sendJson(res, 200, { botId, dir: botDir, tree, files: flat });
        }

        if (fileName) {
          const fullPath = resolveSafeBotPath(botDir, fileName);
          if (!fullPath) return sendJson(res, 400, { error: "Invalid file name" });
          const managedConfig = isBotJson(botDir, fullPath);
          if (req.method === "GET") {
            const content = managedConfig
              ? botRegistry.getBotJsonContent(bot)
              : fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf-8") : "";
            return sendJson(res, 200, {
              name: fileName,
              readonly: false,
              content,
            });
          }
          if (req.method === "PUT") {
            const body = (await readJsonBody(req)) as { content?: string; originalContent?: string };
            if (managedConfig) return saveBotJson(req, res, botId, body, botRegistry, collabEngine);
            const text = String(body.content ?? "");
            if (fileName === "MEMORY.md") {
              memoryStore.writeRawMarkdown(botId, text);
            } else {
              fs.writeFileSync(fullPath, text, "utf-8");
            }
            return sendJson(res, 200, { ok: true, name: fileName });
          }
        }
      }

      // ── Channels & Messages API ──
      if (pathname === "/api/v1/channels" && req.method === "GET") {
        sendJson(res, 200, { channels: collabEngine.listChannels(), projects: listProjects() });
        return;
      }
      if (pathname === "/api/v1/channels/archived" && req.method === "GET") {
        sendJson(res, 200, { channels: collabEngine.listArchivedChannels() });
        return;
      }
      if (pathname === "/api/v1/channels" && req.method === "POST") {
        const body = CreateChannelInputSchema.parse(await readJsonBody(req));
        const channel = collabEngine.createChannel(body);
        sendJson(res, 201, { channel });
        return;
      }

      const emptySessionMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/empty-session$/);
      if (emptySessionMatch && req.method === "DELETE") {
        const deleted = collabEngine.discardEmptyBotSession(decodeURIComponent(emptySessionMatch[1]));
        return sendJson(res, 200, { deleted });
      }

      const archiveMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/(archive|restore)$/);
      if (archiveMatch && req.method === "POST") {
        const channelId = decodeURIComponent(archiveMatch[1]);
        const changed = archiveMatch[2] === "archive"
          ? collabEngine.archiveChannel(channelId)
          : collabEngine.restoreChannel(channelId);
        return sendJson(res, changed ? 200 : 404, { changed });
      }

      const chSingleMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)$/);
      if (chSingleMatch) {
        const channelId = decodeURIComponent(chSingleMatch[1]);
        if (req.method === "PATCH") {
          const patch = UpdateChannelInputSchema.parse(await readJsonBody(req));
          const channel = collabEngine.updateChannel(channelId, patch);
          if (!channel) return sendJson(res, 404, { error: "Channel not found" });
          return sendJson(res, 200, { channel });
        }
        if (req.method === "DELETE") {
          const channel = collabEngine.getChannel(channelId);
          if (channel && channelId === `ch_dm_${channel.memberBotIds[0]}` &&
              (channel.session?.busy || channel.session?.pendingTasks || collabEngine.listChannelQueue(channelId).length)) {
            return sendError(res, req, 409, "server.deletePrimarySessionBusy", undefined, resolveRequestLocale(req));
          }
          const deleted = collabEngine.deleteChannel(channelId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      // Channel tree and session workspace previews
      const chFilesMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/files$/);
      if (chFilesMatch && req.method === "GET") {
        const channelId = decodeURIComponent(chFilesMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });
        if (channel.hostId) {
          if (!ssh.authorized(req)) {
            return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
          }
          const lazyDir = url.searchParams.get("dir") || "";
          try {
            const tree = await ssh.withWorkspaceFs(channel.hostId, (rfs) =>
              buildRemoteFileTree(rfs, channel.workspaceRoot, lazyDir)
            );
            if (lazyDir) {
              const cleaned = lazyDir.replace(/^\/+/, "").replace(/\/+$/, "");
              return sendJson(res, 200, { channelId, dir: channel.workspaceRoot, dirPath: cleaned, tree });
            }
            return sendJson(res, 200, {
              channelId,
              dir: channel.workspaceRoot,
              workspaceDir: channel.workspaceRoot,
              groupDir: getGroupDir(channelId, dataDir),
              hostId: channel.hostId,
              tree,
              writable: true,
            });
          } catch (error) {
            return sendJson(res, error instanceof SshError ? 409 : 400, {
              error: error instanceof Error ? error.message : "无法读取远程目录",
            });
          }
        }
        if (channel.type === "group") {
          collabEngine.ensureGroupScaffold(channelId);
        }
        const groupDir = getGroupDir(channelId, dataDir);
        const defaultWs = getGroupWorkspaceDir(channelId, dataDir);
        const useCustomDir =
          Boolean(channel.workspaceRoot) &&
          path.resolve(channel.workspaceRoot) !== path.resolve(defaultWs);
        const browseDir = channel.type === "dm" ? previewRoot(channel) : useCustomDir ? channel.workspaceRoot : groupDir;
        const lazyDir = url.searchParams.get("dir") || "";
        if (lazyDir) {
          const subtree = buildLazySubtree(browseDir, lazyDir);
          if (!subtree) return sendJson(res, 400, { error: "Invalid directory" });
          return sendJson(res, 200, { channelId, dir: browseDir, dirPath: subtree.dir, tree: subtree.tree });
        }
        const tree = buildFileTree(browseDir);
        return sendJson(res, 200, {
          channelId,
          dir: browseDir,
          workspaceDir: channel.type === "dm" ? browseDir : channel.workspaceRoot || defaultWs,
          groupDir,
          tree,
          writable: channel.type === "dm" ? isWorkspaceEditable(channel, browseDir) : true,
        });
      }

      // ── 工作区文件清单（Quick Open 数据源）：与 workspace 作用域读文件使用同一根目录 ──
      const chFilesListMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/files\/list$/);
      if (chFilesListMatch && req.method === "GET") {
        const channelId = decodeURIComponent(chFilesListMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });
        const parsed = WorkspaceFileListQuerySchema.safeParse(Object.fromEntries(url.searchParams.entries()));
        if (!parsed.success) return sendJson(res, 400, { error: "Invalid file list query" });
        try {
          let result;
          if (channel.hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
            }
            if (!channel.workspaceRoot) return sendJson(res, 200, { channelId, files: [], truncated: false });
            result = await ssh.withWorkspaceFs(channel.hostId, fsImpl =>
              listWorkspaceFiles(fsImpl, channel.workspaceRoot, parsed.data)
            );
          } else {
            result = await listWorkspaceFiles(createLocalWorkspaceFs(), previewRoot(channel), parsed.data);
          }
          return sendJson(res, 200, { channelId, ...result });
        } catch (error) {
          if (error instanceof SshError) return sendJson(res, 409, { error: error.localizedMessage(resolveRequestLocale(req)) });
          return sendJson(res, 400, { error: "Unable to list workspace files" });
        }
      }

      // ── 工作区全文搜索（ripgrep 优先，缺失时降级为 Node 扫描；与 files/list 共用工作区根与安全边界） ──
      const chFilesSearchMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/files\/search$/);
      if (chFilesSearchMatch && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.fileSearchLocalOnly", undefined, resolveRequestLocale(req));
        }
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          return sendError(res, req, 415, "server.submitJsonRequired", undefined, resolveRequestLocale(req));
        }
        const channelId = decodeURIComponent(chFilesSearchMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        const parsed = WorkspaceFileSearchRequestSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          return sendError(res, req, 400, "server.fileSearchInvalidQuery", undefined, resolveRequestLocale(req));
        }
        const controller = new AbortController();
        const onClose = () => controller.abort();
        res.on("close", onClose);
        try {
          let result: WorkspaceFileSearchResult;
          if (channel.hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
            }
            if (!channel.workspaceRoot) {
              return sendError(res, req, 400, "server.fileSearchUnsupported", undefined, resolveRequestLocale(req));
            }
            result = await ssh.withWorkspaceFs(channel.hostId, (fsImpl) =>
              searchWorkspaceFiles(fsImpl, channel.workspaceRoot, { ...parsed.data, signal: controller.signal })
            );
          } else {
            result = await searchWorkspaceFiles(createLocalWorkspaceFs(), previewRoot(channel), {
              ...parsed.data,
              signal: controller.signal,
            });
          }
          if (!controller.signal.aborted && !res.destroyed && !res.writableEnded) {
            return sendJson(res, 200, { channelId, ...result });
          }
        } catch (error) {
          if (controller.signal.aborted || res.destroyed) return;
          if (error instanceof WorkspaceSearchError) {
            if (error.code === "cancelled") return;
            const mapping: Record<Exclude<WorkspaceSearchErrorCode, "cancelled">, { status: number; key: SharedMessageKey }> = {
              empty_query: { status: 400, key: "server.fileSearchEmptyQuery" },
              invalid_query: { status: 400, key: "server.fileSearchInvalidQuery" },
              invalid_regex: { status: 400, key: "server.fileSearchInvalidRegex" },
              invalid_scope: { status: 400, key: "server.fileSearchInvalidScope" },
              unsupported: { status: 400, key: "server.fileSearchUnsupported" },
              failed: { status: 500, key: "server.fileSearchFailed" },
            };
            const mapped = mapping[error.code];
            return sendError(res, req, mapped.status, mapped.key, undefined, resolveRequestLocale(req));
          }
          if (error instanceof SshError) {
            return sendJson(res, 409, { error: error.localizedMessage(resolveRequestLocale(req)) });
          }
          return sendError(res, req, 500, "server.fileSearchFailed", undefined, resolveRequestLocale(req));
        } finally {
          res.off("close", onClose);
        }
      }

      // ── 批量路径存在性检测（代码导航模块解析，复用 workspace 根与安全边界） ──
      const chFilesExistsMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/files\/exists$/);
      if (chFilesExistsMatch && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.fileSearchLocalOnly", undefined, resolveRequestLocale(req));
        }
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          return sendError(res, req, 415, "server.submitJsonRequired", undefined, resolveRequestLocale(req));
        }
        const channelId = decodeURIComponent(chFilesExistsMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        const parsed = WorkspacePathsExistRequestSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          return sendError(res, req, 400, "server.fileSearchInvalidQuery", undefined, resolveRequestLocale(req));
        }
        try {
          let existing: string[];
          if (channel.hostId) {
            if (!ssh.authorized(req)) {
              return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
            }
            if (!channel.workspaceRoot) return sendJson(res, 200, { channelId, existing: [] });
            existing = await ssh.withWorkspaceFs(channel.hostId, (fsImpl) =>
              checkWorkspacePathsExist(fsImpl, channel.workspaceRoot, parsed.data.paths)
            );
          } else {
            existing = await checkWorkspacePathsExist(createLocalWorkspaceFs(), previewRoot(channel), parsed.data.paths);
          }
          return sendJson(res, 200, { channelId, existing });
        } catch (error) {
          if (error instanceof SshError) return sendJson(res, 409, { error: error.localizedMessage(resolveRequestLocale(req)) });
          return sendJson(res, 400, { error: "Unable to check workspace paths" });
        }
      }

      // ── 远程文件流式下载：仅限远程主机会话、桌面能力令牌与受控路径，按块转发不整读进内存 ──
      const chFileDownloadMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/file\/download$/);
      if (chFileDownloadMatch && req.method === "GET") {
        const channelId = decodeURIComponent(chFileDownloadMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        if (!channel.hostId) return sendError(res, req, 400, "server.workspaceRequired", undefined, resolveRequestLocale(req));
        if (!ssh.authorized(req)) {
          return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
        }
        const relPath = url.searchParams.get("path") || "";
        const remotePath = resolveSafeRemotePath(channel.workspaceRoot, relPath);
        if (!remotePath) return sendError(res, req, 400, "file.invalidPath", undefined, resolveRequestLocale(req));
        const downloadName = path.posix.basename(remotePath);
        // Content-Disposition 里的文件名永远只来自 basename，且经严格字符白名单校验。
        if (!downloadName || downloadName === "." || downloadName === ".." ||
            !isValidDownloadFilename(downloadName)) {
          return sendError(res, req, 400, "server.remoteDownloadNameInvalid", undefined, resolveRequestLocale(req));
        }
        try {
          if (ssh.isWslHost(channel.hostId)) {
            await ssh.withWorkspaceFs(channel.hostId, async (rfs) => {
              await assertRemotePathWithinRoot(rfs, channel.workspaceRoot, remotePath);
              const stat = await rfs.lstat(remotePath);
              if (stat.isSymbolicLink) throw new SshError("config", "WSL symlink download is not allowed", "wsl.operationFailed");
              if (!stat.isFile) throw new CodedError("server.previewNotAFile", undefined, 400);
              const buf = await rfs.readFile(remotePath);
              res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(buf.length),
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
                "Content-Disposition": contentDispositionAttachment(downloadName),
              });
              res.end(buf);
            });
          } else {
            await ssh.withSftp(channel.hostId, async (sftp) => {
              const rfs = createRemoteWorkspaceFs(sftp);
              // 与预览一致：真实路径必须留在远程工作区根内，拒绝符号链接逃逸。
              await assertRemotePathWithinRoot(rfs, channel.workspaceRoot, remotePath);
              const stat = await rfs.lstat(remotePath);
              if (stat.isSymbolicLink) throw new SshError("config", "无法直接下载符号链接");
              if (!stat.isFile) throw new CodedError("server.previewNotAFile", undefined, 400);
              res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(stat.size),
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
                "Content-Disposition": contentDispositionAttachment(downloadName),
              });
              // 客户端提前断开时立刻中止远端读取，避免悬挂的 SFTP 流。
              let upstream: import("node:stream").Readable | undefined;
              const abort = () => upstream?.destroy();
              res.on("close", abort);
              await new Promise<void>((resolve, reject) => {
                const fail = (error: unknown) => {
                  res.off("close", abort);
                  if (!res.headersSent) reject(error);
                  else { res.destroy(); resolve(); }
                };
                const stream = sftp.createReadStream(remotePath, { autoClose: true });
                upstream = stream;
                stream.on("error", fail);
                stream.on("end", () => { res.off("close", abort); resolve(); });
                stream.pipe(res);
              });
            });
          }
          return;
        } catch (error) {
          if (res.headersSent) { res.destroy(); return; }
          if (error instanceof CodedError) return sendError(res, req, error.statusCode, error.code, error.params, resolveRequestLocale(req));
          if (error instanceof SshError) return sendJson(res, 400, { error: error.localizedMessage(resolveRequestLocale(req)) });
          const detail = error instanceof Error ? error.message : "unknown";
          return sendError(res, req, 400, "server.remoteDownloadFailed", { detail }, resolveRequestLocale(req));
        }
      }

      const chFileRawMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/file\/raw$/);
      if (chFileRawMatch && req.method === "GET") {
        const channelId = decodeURIComponent(chFileRawMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });
        const relPath = url.searchParams.get("path") || "";
        const scope = url.searchParams.get("scope");
        const workspaceFile = scope === "workspace";
        const groupAttachment = channel.type === "group" && scope === "group";
        const localScaffold = channel.type === "group" && !workspaceFile && !groupAttachment && groupScaffoldFileName(relPath);
        const attachmentDir = groupAttachment ? groupAttachmentDir(relPath) : undefined;
        if (groupAttachment && !attachmentDir) return sendError(res, req, 403, "workspace.outsideRoot");
        if (url.searchParams.get("download") === "1") {
          const location = getChannelUploadLocation(channel);
          const name = path.posix.basename(relPath);
          if (!location || name.includes("\\") || relPath !== `${location.relPrefix}/${name}`) {
            return sendError(res, req, 403, "workspace.outsideRoot");
          }
          const fullPath = resolveSafeBotPath(location.targetDir, name);
          if (!fullPath) return sendError(res, req, 403, "workspace.outsideRoot");
          const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
          if (!stat?.isFile()) return sendError(res, req, 404, "file.notFound");
          if (!isWithinRealDir(location.targetDir, fullPath, stat) || !isWithinRealDir(path.dirname(location.targetDir), fullPath, stat)) {
            return sendError(res, req, 403, "workspace.outsideRoot");
          }
          if (stat.size > MAX_PREVIEW_FILE_BYTES) return sendError(res, req, 413, "server.fileTooLargePreview");
          setLocalFileCors(req, res);
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Cache-Control", "no-store");
          res.end(await fs.promises.readFile(fullPath));
          return;
        }
        if (channel.hostId && !groupAttachment && !localScaffold) {
          if (!ssh.authorized(req)) {
            return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
          }
          const remotePath = resolveSafeRemotePath(channel.workspaceRoot, relPath);
          if (!remotePath) return sendError(res, req, 400, "file.invalidPath", undefined, resolveRequestLocale(req));
          try {
            const { content } = await readRemotePreview(channel.hostId, channel.workspaceRoot, remotePath, true);
            const format = documentFormat(remotePath);
            const mime = getRawPreviewMime(remotePath) ?? (format ? documentMimes.get(format) ?? null : null);
            res.statusCode = 200;
            res.setHeader("Content-Type", mime ?? "application/octet-stream");
            res.setHeader("Content-Length", String(content.byteLength));
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Cache-Control", "no-store");
            res.end(content);
            return;
          } catch (error) {
            if (error instanceof CodedError) return sendError(res, req, error.statusCode, error.code, error.params, resolveRequestLocale(req));
            return sendError(res, req, 400, "server.remotePreviewReadFailed", undefined, resolveRequestLocale(req));
          }
        }
        let fullPath: string | null = null;
        let containmentDir: string | null = null;
        if (channel.type === "group" && !collabEngine.ensureGroupScaffold(channelId)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        if (workspaceFile) {
          containmentDir = previewRoot(channel);
          fullPath = channel.type === "group" ? resolveSafeGroupPath(containmentDir, relPath) : resolveSafeBotPath(containmentDir, relPath);
        } else if (channel.type === "group") {
          const resolved = resolveGroupFile(channel, dataDir, relPath, groupAttachment);
          fullPath = resolved.file;
          containmentDir = resolved.dir;
        } else {
          const botId = channel.memberBotIds[0];
          if (!botId) return sendJson(res, 400, { error: "Direct channel has no bot" });
          const botDir = getBotDir(botId, dataDir);
          const candidateBot = resolveSafeBotPath(botDir, relPath);
          if (candidateBot && fs.existsSync(candidateBot)) {
            fullPath = candidateBot;
            containmentDir = botDir;
          } else if (channel.workspaceRoot) {
            const candidateWs = resolveSafeBotPath(channel.workspaceRoot, relPath);
            if (candidateWs && fs.existsSync(candidateWs)) {
              fullPath = candidateWs;
              containmentDir = channel.workspaceRoot;
            }
          }
          if (!fullPath) fullPath = candidateBot;
        }
        if (!fullPath) return sendJson(res, 400, { error: "Invalid file path" });
        if (!fs.existsSync(fullPath)) {
          return sendJson(res, 404, { error: `File not found: ${relPath}` });
        }
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          return sendJson(res, 400, { error: "Target path is a directory" });
        }
        if (attachmentDir && containmentDir && !isWithinGroupAttachmentDir(containmentDir, attachmentDir, fullPath, stat)) {
          return sendError(res, req, 403, "workspace.outsideRoot");
        }
        if (localScaffold && !isRegularScaffoldFile(fullPath)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        const format = documentFormat(fullPath);
        if (format && containmentDir) return sendDocument(req, res, containmentDir, fullPath, stat, format);
        if ((workspaceFile || channel.type === "group") && containmentDir && !isWithinRealDir(containmentDir, fullPath, stat)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        if ((workspaceFile || groupAttachment) && stat.size > MAX_PREVIEW_FILE_BYTES) {
          return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
        }
        const mime = getRawPreviewMime(fullPath);
        const content = fs.readFileSync(fullPath);
        res.statusCode = 200;
        res.setHeader("Content-Type", mime ?? "application/octet-stream");
        // The renderer fetches original image and 3D model bytes for preview, clipboard, and download actions.
        if (mime) res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", workspaceFile ? "no-store" : "private, max-age=3600");
        res.end(content);
        return;
      }

      const chFileQueryMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/file$/);
      if (chFileQueryMatch) {
        const channelId = decodeURIComponent(chFileQueryMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });
        const relPath = url.searchParams.get("path") || "";
        const scope = url.searchParams.get("scope");
        const workspaceFile = scope === "workspace";
        const groupAttachment = channel.type === "group" && scope === "group";
        const localScaffold = channel.type === "group" && !workspaceFile && !groupAttachment && groupScaffoldFileName(relPath);
        const attachmentDir = groupAttachment ? groupAttachmentDir(relPath) : undefined;
        if (groupAttachment && req.method !== "GET") return sendError(res, req, 403, "server.artifactPreviewOnly", undefined, resolveRequestLocale(req));
        if (groupAttachment && !attachmentDir) return sendError(res, req, 403, "workspace.outsideRoot");
        if (channel.hostId && !groupAttachment && !localScaffold) {
          if (!ssh.authorized(req)) {
            return sendError(res, req, 403, "server.remoteFilesReadDesktopOnly", undefined, resolveRequestLocale(req));
          }
          const remotePath = resolveSafeRemotePath(channel.workspaceRoot, relPath);
          if (!remotePath) return sendError(res, req, 400, "file.invalidPath", undefined, resolveRequestLocale(req));
          if (req.method === "PUT") {
            const body = await readJsonBody(req) as { content?: unknown; originalContent?: unknown } | null;
            if (!body || typeof body.content !== "string") {
              return sendError(res, req, 400, "server.fileContentRequired", undefined, resolveRequestLocale(req));
            }
            if (getImageMime(remotePath) || getModel3dInfo(remotePath) || documentFormat(remotePath)) {
              return sendError(res, req, 403, "server.filePreviewOnly", undefined, resolveRequestLocale(req));
            }
            if (body.content.includes("\0") || Buffer.byteLength(body.content) > MAX_WORKSPACE_FILE_BYTES) {
              return sendError(res, req, 413, "server.fileSaveTooLarge", undefined, resolveRequestLocale(req));
            }
            try {
              const result = await ssh.withWorkspaceFs(channel.hostId, async (rfs) => {
                const lstat = await rfs.lstat(remotePath);
                if (lstat.isSymbolicLink) throw new SshError("config", "无法直接修改符号链接");
                if (lstat.isDirectory) throw new SshError("config", "Target path is a directory");
                if (lstat.size > MAX_PREVIEW_FILE_BYTES) throw new SshError("config", "文件过大，暂不支持保存");
                await assertRemoteParentWithinRoot(rfs, channel.workspaceRoot, remotePath);
                const currentBuf = await rfs.readFile(remotePath);
                if (!isUtf8(currentBuf)) throw new SshError("config", "仅支持编辑 UTF-8 文本文件");
                if (typeof body.originalContent === "string" && currentBuf.toString("utf8") !== body.originalContent) {
                  return { conflict: true as const };
                }
                await rfs.writeFile(remotePath, Buffer.from(body.content as string, "utf8"));
                return { conflict: false as const };
              });
              if (result.conflict) {
                return sendError(res, req, 409, "server.remoteFileConflict", undefined, resolveRequestLocale(req));
              }
              return sendJson(res, 200, { ok: true, path: relPath });
            } catch (error) {
              return sendJson(res, 400, { error: error instanceof Error ? error.message : "无法保存远程文件" });
            }
          }
          if (req.method !== "GET") {
            return sendJson(res, 405, { error: "Method Not Allowed" });
          }
          try {
            const imageMime = getImageMime(remotePath);
            const model3d = getModel3dInfo(remotePath);
            const format = documentFormat(remotePath);
            const needBytes = Boolean(imageMime) || (!model3d && !format);
            const { stat, content } = await readRemotePreview(channel.hostId, channel.workspaceRoot, remotePath, needBytes);
            const baseResponse = {
              path: relPath,
              name: path.posix.basename(remotePath),
              size: stat.size,
              modifiedAt: new Date(stat.mtimeMs).toISOString(),
              hostId: channel.hostId,
            };
            if (imageMime) {
              return sendJson(res, 200, {
                ...baseResponse,
                readonly: true,
                isImage: true,
                dataUrl: `data:${imageMime};base64,${content.toString("base64")}`,
                content: "",
              });
            }
            if (model3d || format) {
              return sendJson(res, 200, {
                ...baseResponse,
                readonly: true,
                isImage: false,
                ...(model3d ? { isModel3d: true, modelFormat: model3d.format } : { documentFormat: format }),
                fileSize: stat.size,
                rawUrl: `/api/v1/channels/${encodeURIComponent(channelId)}/file/raw?path=${encodeURIComponent(relPath)}`,
                content: "",
              });
            }
            const binary = !isUtf8(content);
            return sendJson(res, 200, {
              ...baseResponse,
              content: binary ? "" : content.toString("utf8"),
              readonly: binary,
              binary,
            });
          } catch (error) {
            if (error instanceof CodedError) return sendError(res, req, error.statusCode, error.code, error.params, resolveRequestLocale(req));
            return sendError(res, req, 400, "server.remotePreviewReadFailed", undefined, resolveRequestLocale(req));
          }
        }
        if (channel.type === "group" && !collabEngine.ensureGroupScaffold(channelId)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        if (channel.type === "dm" && !workspaceFile) return sendError(res, req, 400, "server.workspaceRequired", undefined, resolveRequestLocale(req));
        const normRel = relPath.replace(/\\/g, "/");
        const workspaceDir = workspaceFile ? previewRoot(channel) : "";
        const { dir: browseDir, file: fullPath, managed: isManagedReadonly, fallback: fellBackToGroupDir } = workspaceFile
          ? {
              dir: workspaceDir,
              file: channel.type === "group" ? resolveSafeGroupPath(workspaceDir, relPath) : resolveSafeBotPath(workspaceDir, relPath),
              managed: false,
              fallback: false,
            }
          : resolveGroupFile(channel, dataDir, relPath, groupAttachment);
        if (!fullPath) return sendJson(res, 400, { error: "Invalid file path" });
        const format = documentFormat(fullPath);
        if (format && req.method === "PUT") return sendError(res, req, 403, "server.documentPreviewOnly", undefined, resolveRequestLocale(req));


        const isPut = req.method === "PUT";
        const body = isPut
          ? await readJsonBody(req) as { content?: unknown; originalContent?: unknown }
          : null;
        if (isPut && (!body || typeof body.content !== "string")) {
          return sendError(res, req, 400, "server.fileContentRequired", undefined, resolveRequestLocale(req));
        }
        if (isPut && workspaceFile && typeof body?.originalContent !== "string") {
          return sendError(res, req, 400, "server.originalContentRequired", undefined, resolveRequestLocale(req));
        }

        const exists = fs.existsSync(fullPath);
        if (isPut && (isManagedReadonly || isGroupScaffoldTarget(channelId, dataDir, fullPath))) {
          return sendError(res, req, 400, "server.managedFileReadOnly", { path: normRel }, resolveRequestLocale(req));
        }
        if (!isPut && !exists) {
          return sendJson(res, 404, { error: `File not found: ${relPath}` });
        }

        const parentContainedIn = (rootDir: string): boolean => {
          try {
            const rootReal = fs.realpathSync.native(rootDir);
            let cur = path.dirname(fullPath);
            while (!fs.existsSync(cur)) {
              if (fs.lstatSync(cur, { throwIfNoEntry: false })) return false;
              cur = path.dirname(cur);
            }
            const parentReal = fs.realpathSync.native(cur);
            const rel = path.relative(rootReal, parentReal);
            return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
          } catch {
            return false;
          }
        };
        const realBoundRoot = (() => {
          const candidate = channel.workspaceRoot || (channel.type === "group" ? getGroupWorkspaceDir(channelId, dataDir) : browseDir);
          try { return fs.realpathSync.native(candidate); } catch { return path.resolve(candidate); }
        })();
        const realTargetOrResolved = (() => {
          try { return fs.realpathSync.native(fullPath); } catch { return path.resolve(fullPath); }
        })();
        const insideBoundWorkspace = isStrictlyInsideDirectory(realBoundRoot, realTargetOrResolved) &&
          !isGroupScaffoldTarget(channelId, dataDir, fullPath);
        const groupDir = getGroupDir(channelId, dataDir);
        const defaultWs = getGroupWorkspaceDir(channelId, dataDir);
        const hasCustomGroupWs = Boolean(channel.workspaceRoot) &&
          path.resolve(channel.workspaceRoot!) !== path.resolve(defaultWs) &&
          path.resolve(channel.workspaceRoot!) !== path.resolve(groupDir);
        const insideLegacyGroupSharedRoot = !workspaceFile && channel.type === "group" && !groupAttachment &&
          !isManagedReadonly && !fellBackToGroupDir && !hasCustomGroupWs &&
          isStrictlyInsideDirectory(fs.realpathSync.native(groupDir), realTargetOrResolved) &&
          !isGroupScaffoldTarget(channelId, dataDir, fullPath);
        const parentOk = insideBoundWorkspace ? parentContainedIn(browseDir) && parentContainedIn(realBoundRoot)
          : parentContainedIn(browseDir);
        const parentId = channel.session?.parentSessionId;
        const parent = parentId && collabEngine.getChannel(parentId);
        const inferred = Boolean(parentId && !channel.projectId && !channel.worktreeBranch &&
          (!parent || !parent.workspaceRoot || path.relative(parent.workspaceRoot, browseDir) !== ""));
        const dmWorkspaceWritable = channel.type === "dm" && !channel.archived && !inferred;
        const accessInput = (stat: fs.Stats | null) => {
          const lstat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
          const relSegments = path.relative(browseDir, realTargetOrResolved).split(path.sep);
          return {
            channelType: channel.type,
            workspaceFile,
            groupAttachment,
            isManagedReadonly,
            fellBackToGroupDir,
            dmWorkspaceWritable: dmWorkspaceWritable,
            insideBoundWorkspace: insideBoundWorkspace && parentOk,
            insideLegacyGroupSharedRoot: insideLegacyGroupSharedRoot && parentContainedIn(groupDir),
            isSymlink: Boolean(lstat?.isSymbolicLink()),
            nlink: stat ? stat.nlink : (lstat?.nlink ?? 1),
            isFile: stat ? stat.isFile() : (lstat ? lstat.isFile() : true),
            protectedSegments: hasProtectedWorkspaceSegment(relSegments) || hasProtectedWorkspaceSegment(normRel.split("/")),
          };
        };

        if (!exists) {
          // New-file creation on PUT: allowed inside bound workspace or legacy shared group root,
          // never through symlink escapes or into group attachments / group-managed files.
          const access = evaluateChannelFileAccess(accessInput(null));
          // scope=workspace previews are existing-workspace-file editors only (new files via file-action/file-upload);
          // legacy group-scope PUT may still create new deliverables in groupDir / bound workspace.
          if (workspaceFile || access.readonly || !parentContainedIn(browseDir) || groupAttachment || isManagedReadonly ||
              fellBackToGroupDir) {
            return sendError(res, req, 403, "server.filePreviewOnly", undefined, resolveRequestLocale(req));
          }
          const newContent = body?.content;
          if (typeof newContent !== "string") {
            return sendError(res, req, 400, "server.fileContentRequired", undefined, resolveRequestLocale(req));
          }
          if (newContent.includes("\0") || Buffer.byteLength(newContent) > MAX_WORKSPACE_FILE_BYTES) {
            return sendError(res, req, 413, "server.fileSaveTooLarge", undefined, resolveRequestLocale(req));
          }
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, newContent, { encoding: "utf8", flag: "wx" });
          return sendJson(res, 200, { ok: true, path: normRel });
        }

        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          return sendJson(res, 400, { error: "Target path is a directory" });
        }
        if (attachmentDir && !isWithinGroupAttachmentDir(browseDir, attachmentDir, fullPath, stat)) {
          return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
        }
        if (!workspaceFile && channel.type === "group") {
          if (!isWithinRealDir(browseDir, fullPath, stat) || (isManagedReadonly && !isRegularScaffoldFile(fullPath))) {
            return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
          }
        }
        if (workspaceFile) {
          const relative = path.relative(fs.realpathSync(browseDir), fs.realpathSync(fullPath));
          if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
            return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
          }
          const maxBytes = getImageMime(fullPath) || getModel3dInfo(fullPath) || format ? MAX_PREVIEW_FILE_BYTES : MAX_WORKSPACE_FILE_BYTES;
          if (stat.size > maxBytes) return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
        }

        const access = evaluateChannelFileAccess(accessInput(stat));
        const readonly = access.readonly;
        const readonlyReason = access.reason;
        if (isPut) {
          const putBody = body as { content: string; originalContent?: unknown } | null;
          if (!putBody || typeof putBody.content !== "string") {
            return sendError(res, req, 400, "server.fileContentRequired", undefined, resolveRequestLocale(req));
          }
          if (readonly) return sendError(res, req, 403, "server.filePreviewOnly", undefined, resolveRequestLocale(req));
          if (getImageMime(fullPath) || getModel3dInfo(fullPath)) {
            return sendError(res, req, 403, "server.filePreviewOnly", undefined, resolveRequestLocale(req));
          }
          if (putBody.content.includes("\0") || Buffer.byteLength(putBody.content) > MAX_WORKSPACE_FILE_BYTES) {
            return sendError(res, req, 413, "server.fileSaveTooLarge", undefined, resolveRequestLocale(req));
          }
          const currentHead = fs.readFileSync(fullPath);
          if (isBinaryOrUnsupportedText(currentHead, currentHead.toString("utf8")) || putBody.content.includes("\uFFFD")) {
            return sendError(res, req, 415, "server.fileFormatDesktopOnly", undefined, resolveRequestLocale(req));
          }
          if (workspaceFile || typeof putBody.originalContent === "string") {
            const currentBytes = await readFileBytesWithRetry(fullPath);
            if (putBody.originalContent !== currentBytes.toString("utf8")) {
              return sendError(res, req, 409, "server.diskFileConflict", undefined, resolveRequestLocale(req));
            }
          }
          fs.writeFileSync(fullPath, putBody.content, "utf8");
          return sendJson(res, 200, { ok: true, path: normRel });
        }

        const model3d = getModel3dInfo(fullPath);
        const mime = getImageMime(fullPath);
        if (mime) {
          if (stat.size > MAX_PREVIEW_FILE_BYTES) {
            return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
          }
          const b64 = (await readFileBytesWithRetry(fullPath)).toString("base64");
          return sendJson(res, 200, {
            path: relPath,
            name: path.basename(fullPath),
            readonly: true,
            isImage: true,
            dataUrl: `data:${mime};base64,${b64}`,
            content: "",
          });
        }
        if (model3d || format) {
          if (format && !isWithinRealDir(browseDir, fullPath, stat)) {
            return sendError(res, req, 403, "workspace.outsideRoot", undefined, resolveRequestLocale(req));
          }
          if (stat.size > MAX_PREVIEW_FILE_BYTES) {
            return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
          }
          return sendJson(res, 200, {
            path: relPath,
            name: path.basename(fullPath),
            readonly: true,
            isImage: false,
            ...(model3d ? { isModel3d: true, modelFormat: model3d.format } : { documentFormat: format }),
            fileSize: stat.size,
            rawUrl: `/api/v1/channels/${encodeURIComponent(channelId)}/file/raw?path=${encodeURIComponent(relPath)}${workspaceFile ? "&scope=workspace" : groupAttachment ? "&scope=group" : ""}`,
            content: "",
          });
        }
        if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
          return sendError(res, req, 413, "server.fileTooLargePreview", undefined, resolveRequestLocale(req));
        }
        let bytes: Buffer;
        try {
          bytes = await readFileBytesWithRetry(fullPath);
        } catch (err) {
          if (isTransientFileLockError(err)) {
            return sendError(res, req, 409, "server.fileBusy", undefined, resolveRequestLocale(req));
          }
          throw err;
        }
        const content = bytes.toString("utf8");
        if (isBinaryOrUnsupportedText(bytes, content)) {
          return sendError(res, req, 415, "server.fileFormatDesktopOnly", undefined, resolveRequestLocale(req));
        }
        const htmlFile = !groupAttachment && isHtmlFile(fullPath);
        return sendJson(res, 200, {
          path: relPath,
          name: path.basename(fullPath),
          readonly,
          ...(readonly && readonlyReason ? { readonlyReason } : {}),
          isImage: false,
          ...(htmlFile
            ? {
                isHtml: true,
                previewUrl: `${getPreviewOrigin()}/preview/channels/${encodeURIComponent(channelId)}/${workspaceFile ? "workspace" : "channel"}/${encodeRelPathSegments(relPath)}`,
                localFileUrl: pathToFileURL(fullPath).href,
              }
            : {}),
          content,
        });
      }

      // ── 会话文件上传 API ──
      const chUploadMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/upload$/);
      if (chUploadMatch && req.method === "POST") {
        const channelId = decodeURIComponent(chUploadMatch[1]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });

        const body = (await readJsonBody(req)) as {
          files?: { name?: string; dataBase64?: string; mimeType?: string }[];
        };
        const files = Array.isArray(body.files) ? body.files : [];
        if (files.length === 0) return sendJson(res, 400, { error: "No files provided" });

        const location = getChannelUploadLocation(channel);
        if (!location) return sendJson(res, 400, { error: "Direct channel has no bot" });
        const attachments: AttachmentRecord[] = [];
        for (let i = 0; i < files.length; i++) {
          const item = files[i];
          const rawName = path.basename(String(item.name || `upload-${i + 1}`));
          const b64 = String(item.dataBase64 || "")
            .replace(/^data:[^,]*;base64,/, "")
            .replace(/^data:,?$/, "");
          const buf = Buffer.from(b64, "base64");
          if (buf.length > 25 * 1024 * 1024) {
            return sendError(res, req, 413, "server.uploadFileTooLarge", { name: rawName }, resolveRequestLocale(req));
          }
          attachments.push(await saveChannelUpload(location, rawName, buf, item.mimeType));
        }
        return sendJson(res, 201, { attachments });
      }

      const chQueueItemMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/queue\/([^/]+)(\/steer)?$/);
      if (chQueueItemMatch) {
        const channelId = decodeURIComponent(chQueueItemMatch[1]);
        const queueId = decodeURIComponent(chQueueItemMatch[2]);
        const isSteer = Boolean(chQueueItemMatch[3]);
        if (!isSteer && req.method === "DELETE") {
          const result = collabEngine.removeQueuedMessage(channelId, queueId);
          return sendJson(res, 200, result);
        }
        if (isSteer && req.method === "POST") {
          const result = await collabEngine.steerQueuedMessage(channelId, queueId);
          return sendJson(res, 202, result);
        }
      }

      const dispatchCancelMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/dispatches\/([^/]+)\/cancel$/);
      if (dispatchCancelMatch && req.method === "POST") {
        const groupId = decodeURIComponent(dispatchCancelMatch[1]);
        const dispatchId = decodeURIComponent(dispatchCancelMatch[2]);
        try {
          const result = await collabEngine.cancelGroupDispatch(groupId, dispatchId);
          return sendJson(res, 200, result);
        } catch (error) {
          return sendCaughtError(res, req, 400, error);
        }
      }

      const chMsgMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/(messages|tool-outputs|queue|cancel|reset-session|fork|context-usage|stats|retry-wake|dispatches|sync-to-group|digest|milestone)$/);
      if (chMsgMatch) {
        const channelId = decodeURIComponent(chMsgMatch[1]);
        const action = chMsgMatch[2];
        if (action === "retry-wake" && req.method === "POST") {
          const { messageId } = await readJsonBody(req) as { messageId?: string };
          if (typeof messageId !== "string" || !collabEngine.retryEmptyWake(channelId, messageId)) {
            return sendError(res, req, 409, "server.callbackAlreadyHandled", undefined, resolveRequestLocale(req));
          }
          return sendJson(res, 202, { accepted: true });
        }
        if (action === "context-usage" && req.method === "GET") {
          return sendJson(res, 200, { usage: await collabEngine.getChannelContextUsage(channelId) });
        }
        if (action === "stats" && req.method === "GET") {
          return sendJson(res, 200, { stats: collabEngine.getChannelStats(channelId) });
        }
        if (action === "digest" && req.method === "GET") {
          try {
            return sendJson(res, 200, await collabEngine.getGroupDigestInfo(channelId));
          } catch (error) {
            return sendCaughtError(res, req, 404, error);
          }
        }
        if (action === "digest" && req.method === "PATCH") {
          let body: unknown;
          try {
            body = await readJsonBody(req);
          } catch {
            return sendError(res, req, 400, "server.bodyInvalidJson", undefined, resolveRequestLocale(req));
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return sendError(res, req, 400, "server.statusCardObjectRequired", undefined, resolveRequestLocale(req));
          }
          try {
            return sendJson(res, 200, { digest: collabEngine.updateGroupDigest(channelId, body as Parameters<
              typeof collabEngine.updateGroupDigest
            >[1]) });
          } catch (error) {
            return sendCaughtError(res, req, 400, error);
          }
        }
        if (action === "milestone" && req.method === "POST") {
          const body = (await readJsonBody(req).catch(() => ({}))) as { title?: string };
          try {
            return sendJson(
              res,
              200,
              await collabEngine.createGroupMilestone(
                channelId,
                typeof body.title === "string" ? body.title : undefined
              )
            );
          } catch (error) {
            return sendCaughtError(res, req, 400, error);
          }
        }
        if (action === "dispatches" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 50);
          return sendJson(res, 200, { dispatches: collabEngine.listChannelDispatches(channelId, limit) });
        }
        if (action === "sync-to-group" && req.method === "POST") {
          const body = (await readJsonBody(req).catch(() => ({}))) as { wakeMaster?: boolean; messageId?: string };
          try {
            const result = await collabEngine.syncSessionToGroup(channelId, {
              wakeMaster: body.wakeMaster === true,
              messageId: typeof body.messageId === "string" ? body.messageId : undefined,
            });
            return sendJson(res, 200, result);
          } catch (error) {
            return sendCaughtError(res, req, 400, error);
          }
        }
        if (action === "messages" && req.method === "GET") {
          const around = url.searchParams.get("around");
          if (around) return sendJson(res, 200, { messages: collabEngine.messageContext(channelId, around) });
          const limit = Number(url.searchParams.get("limit") || 100);
          const includeGroupReplies = url.searchParams.get("includeGroupReplies") === "1";
          const before = url.searchParams.get("before") || undefined;
          return sendJson(res, 200, collabEngine.listMessagesPage(channelId, { limit, before, includeGroupReplies }));
        }
        if (action === "messages" && req.method === "POST") {
          const body = SendMessageInputSchema.parse(await readJsonBody(req));
          const result = await collabEngine.handleUserMessage(channelId, body);
          return sendJson(res, 202, result);
        }
        if (action === "tool-outputs" && req.method === "GET") {
          const channel = collabEngine.getChannel(channelId);
          if (!channel) return sendJson(res, 404, { error: "Channel not found" });
          const includeOutput = url.searchParams.get("includeOutput") !== "0";
          return sendJson(res, 200, { outputs: collabEngine.listChannelToolOutputs(channelId, includeOutput) });
        }
        if (action === "queue" && req.method === "GET") {
          return sendJson(res, 200, { queue: collabEngine.listChannelQueue(channelId) });
        }
        if (action === "cancel" && req.method === "POST") {
          const result = await collabEngine.cancelChannel(channelId);
          return sendJson(res, 200, result);
        }
        if (action === "reset-session" && req.method === "POST") {
          const body = (await readJsonBody(req)) as { botId?: string; reason?: string };
          const result = collabEngine.resetChannelSession(channelId, {
            botId: body.botId,
            reason: body.reason,
            insertNotice: true,
          });
          return sendJson(res, 200, result);
        }
        if (action === "fork" && req.method === "POST") {
          const body = (await readJsonBody(req)) as { upToMessageId?: string; name?: string };
          const result = collabEngine.forkChannelSession(channelId, {
            upToMessageId: body.upToMessageId,
            name: body.name,
          });
          return sendJson(res, 201, result);
        }
      }

      const toolOutputMatch = pathname.match(
        /^\/api\/v1\/channels\/([^/]+)\/tool-outputs\/([^/]+)\/([^/]+)$/
      );
      if (toolOutputMatch && req.method === "GET") {
        const channelId = decodeURIComponent(toolOutputMatch[1]);
        const messageId = decodeURIComponent(toolOutputMatch[2]);
        const callId = decodeURIComponent(toolOutputMatch[3]);
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendJson(res, 404, { error: "Channel not found" });
        return sendJson(res, 200, { output: collabEngine.getToolOutput(channelId, messageId, callId) });
      }

      const msgReviseMatch = pathname.match(
        /^\/api\/v1\/channels\/([^/]+)\/messages\/([^/]+)\/revise$/
      );
      if (msgReviseMatch && req.method === "POST") {
        const channelId = decodeURIComponent(msgReviseMatch[1]);
        const messageId = decodeURIComponent(msgReviseMatch[2]);
        const body = ReviseMessageInputSchema.parse(await readJsonBody(req));
        const result = await collabEngine.reviseMessage(channelId, messageId, body);
        return sendJson(res, 200, result);
      }

      const msgRevisionRevertMatch = pathname.match(
        /^\/api\/v1\/channels\/([^/]+)\/messages\/([^/]+)\/revisions\/([^/]+)\/revert$/
      );
      if (msgRevisionRevertMatch && req.method === "POST") {
        const channelId = decodeURIComponent(msgRevisionRevertMatch[1]);
        const messageId = decodeURIComponent(msgRevisionRevertMatch[2]);
        const revisionId = decodeURIComponent(msgRevisionRevertMatch[3]);
        const result = collabEngine.revertMessageRevision(channelId, messageId, revisionId);
        return sendJson(res, 200, result);
      }

      // ── Bot Memory Forget API ──
      const memDelMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/memory\/([^/]+)$/);
      if (memDelMatch && req.method === "DELETE") {
        const botId = decodeURIComponent(memDelMatch[1]);
        const memoryId = decodeURIComponent(memDelMatch[2]);
        const result = await memoryStore.forgetMemory(botId, { id: memoryId });
        return sendJson(res, result.removed ? 200 : 404, result);
      }

      const pullMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/github-pull$/);
      if ((pullMatch || pathname === "/api/v1/github-issue") && req.method === "POST") {
        // The desktop uses file:// (null origin). Never let embedded preview pages drive the user's CLI.
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)))
          return sendError(res, req, 403, "server.githubDesktopOnly", undefined, resolveRequestLocale(req));
        if (!req.headers["content-type"]?.startsWith("application/json"))
          return sendError(res, req, 415, "server.submitJsonRequired", undefined, resolveRequestLocale(req));
      }
      if (pullMatch && req.method === "POST") {
        const channelId = decodeURIComponent(pullMatch[1]);
        const pullChannel = collabEngine.getChannel(channelId);
        if (!pullChannel || (pullChannel.type !== "dm" && !pullChannel.projectId)) {
          return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        }
        const body = await readJsonBody(req) as Record<string, unknown>;
        const { action, url, enabled, repo, branch, provider } = body;
        const providerId = provider === "gitee" ? "gitee" : provider === "github" ? "github" : undefined;
        if (action === "refresh") {
          // Never burn Gitee's tiny anonymous quota on auto-discovery when unconfigured.
          if (providerId === "gitee" && giteeProvider?.getTokenSource() === "none") {
            return sendJson(res, 200, {});
          }
          return sendJson(
            res,
            200,
            await pulls.action(channelId, {
              action,
              ...(typeof repo === "string" && repo.trim() ? { repo: repo.trim() } : {}),
              ...(typeof branch === "string" && branch.trim() ? { branch: branch.trim() } : {}),
              ...(providerId ? { provider: providerId } : {}),
            })
          );
        }
        if (typeof url === "string" && url.length <= 2048) {
          if (action === "bind" || action === "unlink")
            return sendJson(res, 200, await pulls.action(channelId, { action, url }));
          if (action === "watch" && typeof enabled === "boolean")
            return sendJson(res, 200, await pulls.action(channelId, { action, url, enabled }));
        }
        return sendError(res, req, 400, "server.invalidPrAction", undefined, resolveRequestLocale(req));
      }

      // Provider-agnostic PR merge/comment: `url` decides the provider via the registry
      // (github.com keeps the legacy gh CLI path; gitee.com uses the stored token).
      const prOpMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/code-host\/pull\/(merge|comment)$/);
      if (prOpMatch && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.githubDesktopOnly", undefined, resolveRequestLocale(req));
        }
        if (!req.headers["content-type"]?.startsWith("application/json")) {
          return sendError(res, req, 415, "server.submitJsonRequired", undefined, resolveRequestLocale(req));
        }
        const channelId = decodeURIComponent(prOpMatch[1]);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const prUrl = typeof body?.url === "string" ? body.url.trim() : "";
        if (!prUrl || prUrl.length > 2048) {
          return sendError(res, req, 400, "codeHost.invalidPullUrl", undefined, resolveRequestLocale(req));
        }
        const match = codeHostRegistry.providerForUrl(prUrl, "pull");
        if (!match) {
          return sendError(res, req, 400, "codeHost.invalidPullUrl", undefined, resolveRequestLocale(req));
        }
        try {
          if (prOpMatch[2] === "merge") {
            const method = body?.method === "squash" || body?.method === "rebase" ? body.method : "merge";
            const result = await match.provider.mergePull(match.ref, method);
            return sendJson(res, 200, result);
          }
          const commentBody = typeof body?.body === "string" ? body.body : "";
          const result = await match.provider.commentPull(match.ref, commentBody);
          return sendJson(res, 200, result);
        } catch (err) {
          const locale = resolveRequestLocale(req);
          const failure = toCodeHostFailureResponse(err, locale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      const ghCheckLogMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/github\/check-log$/);
      if (ghCheckLogMatch && req.method === "GET") {
        const channelId = decodeURIComponent(ghCheckLogMatch[1]);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        const repoParam = url.searchParams.get("repo") || "";
        const jobId = url.searchParams.get("jobId") || undefined;
        const runId = url.searchParams.get("runId") || undefined;
        try {
          const result = await readGitHubCheckLog(repoParam, { jobId, runId });
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : formatMessage("codeHost.genericReadFailed", resolveRequestLocale(req)) });
        }
      }

      const codeHostCheckLogMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/code-host\/check-log$/);
      if (codeHostCheckLogMatch && req.method === "GET") {
        const locale = resolveRequestLocale(req);
        const channelId = decodeURIComponent(codeHostCheckLogMatch[1]);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, locale);
        const providerParam = (url.searchParams.get("provider") || "github").trim().toLowerCase();
        const provider = codeHostRegistry.get(providerParam as CodeHostProviderId);
        if (!provider) {
          return sendError(res, req, 400, "codeHost.giteeInvalidRequest", undefined, locale);
        }
        if (!provider.capabilities.checkLogs || !provider.readCheckLog) {
          return sendJson(res, 501, {
            code: "unsupported",
            error: formatMessage("codeHost.checkLogUnsupported", locale),
          });
        }
        const repoParam = (url.searchParams.get("repo") || "").trim();
        const jobId = (url.searchParams.get("jobId") || "").trim() || undefined;
        const runId = (url.searchParams.get("runId") || "").trim() || undefined;
        if (!repoParam || (!jobId && !runId)) {
          return sendError(res, req, 400, "codeHost.giteeInvalidRequest", undefined, locale);
        }
        try {
          const result = await provider.readCheckLog(
            { provider: provider.id, host: provider.defaultHost, repo: repoParam },
            {
              id: jobId || runId || "",
              name: "",
              kind: "check_run",
              status: "",
              conclusion: "",
              ...(jobId ? { jobId } : {}),
              ...(runId ? { runId } : {}),
            }
          );
          return sendJson(res, 200, { log: result.text, truncated: result.truncated });
        } catch (err) {
          const failure = toCodeHostFailureResponse(err, locale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      const ghPullOpMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/github\/pull\/(merge|comment)$/);
      if (ghPullOpMatch && req.method === "POST") {
        const origin = req.headers.origin;
        if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
          return sendError(res, req, 403, "server.githubDesktopOnly", undefined, resolveRequestLocale(req));
        }
        const channelId = decodeURIComponent(ghPullOpMatch[1]);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, resolveRequestLocale(req));
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const repoParam = typeof body?.repo === "string" ? body.repo : "";
        const prNumber = Number(body?.number);
        try {
          if (ghPullOpMatch[2] === "merge") {
            const method = body?.method === "squash" || body?.method === "rebase" ? body.method : "merge";
            const result = await mergeGitHubPull(repoParam, prNumber, method);
            return sendJson(res, 200, result);
          }
          const commentBody = typeof body?.body === "string" ? body.body : "";
          const result = await postGitHubPullComment(repoParam, prNumber, commentBody);
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : "PR 操作失败" });
        }
      }

      // Provider-agnostic issue comments routes (GET list, POST create with stored credentials).
      const issueCommentsMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/code-host\/issues\/([^/]+)\/comments$/);
      if (issueCommentsMatch && (req.method === "GET" || req.method === "POST")) {
        const requestLocale = resolveRequestLocale(req);
        if (req.method === "POST") {
          const origin = req.headers.origin;
          if (origin && origin !== "null" && (origin === getPreviewOrigin() || !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))) {
            return sendError(res, req, 403, "server.githubDesktopOnly", undefined, requestLocale);
          }
          if (!req.headers["content-type"]?.startsWith("application/json")) {
            return sendError(res, req, 415, "server.submitJsonRequired", undefined, requestLocale);
          }
        }
        const channelId = decodeURIComponent(issueCommentsMatch[1]);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, requestLocale);
        const issueKey = decodeURIComponent(issueCommentsMatch[2] || "");
        const body = req.method === "POST" ? ((await readJsonBody(req)) as Record<string, unknown>) : undefined;
        const repoParam = (req.method === "POST" && typeof body?.repo === "string" ? body.repo : url.searchParams.get("repo")) || "";
        const rawProviderParam = (
          (req.method === "POST" && typeof body?.provider === "string" ? body.provider : url.searchParams.get("provider")) || ""
        ).trim().toLowerCase();
        const resolvedProviderId = rawProviderParam || "github";
        if (resolvedProviderId !== "gitee") {
          return sendError(res, req, resolvedProviderId === "github" ? 501 : 400, resolvedProviderId === "github" ? "codeHost.notImplemented" : "codeHost.giteeInvalidRequest", undefined, requestLocale);
        }
        const provider = codeHostRegistry.get("gitee") as GiteeProvider | undefined;
        if (!provider) {
          return sendError(res, req, 501, "codeHost.notImplemented", undefined, requestLocale);
        }
        try {
          if (req.method === "GET") {
            const comments = await provider.listIssueComments(
              { provider: "gitee", host: provider.defaultHost, repo: repoParam },
              issueKey
            );
            return sendJson(res, 200, { comments });
          }
          const commentBody = typeof body?.body === "string" ? body.body : "";
          const result = await provider.commentIssue(
            { provider: "gitee", host: provider.defaultHost, repo: repoParam },
            issueKey,
            commentBody
          );
          return sendJson(res, 200, result);
        } catch (err) {
          const failure = toCodeHostFailureResponse(err, requestLocale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      const ghIssueDetailMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/(?:github|code-host)\/issues\/([^/]+)$/);
      if (ghIssueDetailMatch && req.method === "GET") {
        const channelId = decodeURIComponent(ghIssueDetailMatch[1]);
        const requestLocale = resolveRequestLocale(req);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, requestLocale);
        const repoParam = url.searchParams.get("repo") || "";
        const issueKey = decodeURIComponent(ghIssueDetailMatch[2] || "");
        const providerParam = (url.searchParams.get("provider") || "").trim().toLowerCase();
        try {
          if (providerParam && providerParam !== "github") {
            const provider = codeHostRegistry.get(providerParam as CodeHostProviderId);
            if (!provider) {
              return sendError(res, req, 400, "codeHost.giteeInvalidRequest", undefined, requestLocale);
            }
            const ref = {
              provider: provider.id,
              host: provider.defaultHost,
              repo: repoParam,
              kind: "issues" as const,
              key: issueKey,
              url: `https://${provider.defaultHost}/${repoParam}/issues/${issueKey}`,
            };
            const detail = await provider.getIssue(ref);
            return sendJson(res, 200, detail);
          }
          if (!/^[1-9]\d*$/.test(issueKey)) {
            return sendError(res, req, 400, "codeHost.invalidIssueNumber", undefined, requestLocale);
          }
          const detail = await getGitHubIssueDetail(repoParam, Number(issueKey));
          return sendJson(res, 200, detail);
        } catch (err) {
          const failure = toCodeHostFailureResponse(err, requestLocale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      const ghIssuesListMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/(?:github|code-host)\/issues$/);
      if (ghIssuesListMatch && req.method === "GET") {
        const channelId = decodeURIComponent(ghIssuesListMatch[1]);
        const requestLocale = resolveRequestLocale(req);
        if (!collabEngine.getChannel(channelId)) return sendError(res, req, 404, "server.sessionMissing", undefined, requestLocale);
        const repoParam = url.searchParams.get("repo") || "";
        const rawState = (url.searchParams.get("state") || "OPEN").trim().toLowerCase();
        const q = url.searchParams.get("q") || undefined;
        const label = url.searchParams.get("label") || undefined;
        const limitRaw = Number(url.searchParams.get("limit") || 30);
        const limit = Number.isFinite(limitRaw) ? limitRaw : 30;
        const providerParam = (url.searchParams.get("provider") || "").trim().toLowerCase();
        try {
          if (providerParam && providerParam !== "github") {
            const provider = codeHostRegistry.get(providerParam as CodeHostProviderId);
            if (!provider) {
              return sendError(res, req, 400, "codeHost.giteeInvalidRequest", undefined, requestLocale);
            }
            const normalizedState =
              rawState === "closed"
                ? "closed"
                : rawState === "all"
                  ? "all"
                  : rawState === "progressing" || rawState === "in_progress"
                    ? "progressing"
                    : rawState === "rejected"
                      ? "rejected"
                      : "open";
            const result = await provider.listIssues(
              { provider: provider.id, host: provider.defaultHost, repo: repoParam },
              { state: normalizedState, query: q, label, limit }
            );
            return sendJson(res, 200, result);
          }
          const ghState = rawState === "closed" ? "CLOSED" : rawState === "all" ? "ALL" : "OPEN";
          const result = await listGitHubIssues(repoParam, { state: ghState, query: q, label, limit });
          return sendJson(res, 200, result);
        } catch (err) {
          const failure = toCodeHostFailureResponse(err, requestLocale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      if (pathname === "/api/v1/github-issue" && req.method === "POST") {
        const body = await readJsonBody(req) as Record<string, unknown>;
        const { action, url, channelId, ownerBotId, itemId, expectedVersion, doneMeans } = body;
        const issueLocale = resolveRequestLocale(req);
        if (typeof url !== "string" || url.length > 2048 || typeof channelId !== "string")
          return sendError(res, req, 400, "server.missingIssueOrSession", undefined, issueLocale);
        // Provider-agnostic issue URL parsing (GitHub legacy + Gitee), resolved via the registry.
        const matched = codeHostRegistry.providerForUrl(url, "issues");
        const ref = matched?.ref;
        if (!ref)
          return sendError(res, req, 400, "codeHost.invalidIssueUrl", undefined, issueLocale);
        const issueProvider = matched.provider;
        const channel = collabEngine.getChannel(channelId);
        if (!channel) return sendError(res, req, 404, "server.sessionMissing", undefined, issueLocale);
        try {
          if (action === "create") {
            if (typeof ownerBotId !== "string" || !channel.memberBotIds.includes(ownerBotId)
              || typeof doneMeans !== "string" || !doneMeans.trim() || doneMeans.length > 500)
              return sendError(res, req, 400, "server.issueAssignInvalid", undefined, issueLocale);
            const issueDetail = await issueProvider.getIssue(ref);
            return sendJson(res, 200, workItemStore.applyIssue({
              action, channelId, ownerBotId, doneMeans, url: ref.url,
            }, issueDetail.title));
          }
          if ((action === "link" || action === "unlink") && typeof itemId === "string"
            && typeof expectedVersion === "number" && Number.isSafeInteger(expectedVersion)) {
            if (action === "link") await issueProvider.getIssue(ref);
            return sendJson(res, 200, workItemStore.applyIssue({
              action, channelId, itemId, expectedVersion, url: ref.url,
            }, ""));
          }
          return sendError(res, req, 400, "server.invalidIssueAction", undefined, issueLocale);
        } catch (err) {
          const failure = toCodeHostFailureResponse(err, issueLocale);
          return sendJson(res, failure.status, { error: failure.message, code: failure.code });
        }
      }

      // ── Work Items API ──
      if (pathname === "/api/v1/items" && req.method === "GET") {
        const channelId = url.searchParams.get("channelId") || undefined;
        const ownerBotId = url.searchParams.get("ownerBotId") || undefined;
        const status = (url.searchParams.get("status") || undefined) as WorkItemStatus | undefined;
        const includeClosed = url.searchParams.get("includeClosed") === "1";
        const limit = Number(url.searchParams.get("limit") || 50);
        return sendJson(res, 200, {
          items: workItemStore.listItems({ channelId, ownerBotId, status, includeClosed, limit }),
        });
      }
      if (pathname === "/api/v1/items" && req.method === "POST") {
        const body = CreateWorkItemInputSchema.parse(await readJsonBody(req));
        if (!body.channelId) return sendJson(res, 400, { error: "channelId is required" });
        const item = workItemStore.createItem({
          ...body,
          channelId: body.channelId,
          ownerBotId: body.ownerBotId ?? null,
        });
        return sendJson(res, 201, { item });
      }
      const itemSubMatch = pathname.match(/^\/api\/v1\/items\/([^/]+)(?:\/(comments|answer|close))?$/);
      if (itemSubMatch) {
        const itemId = decodeURIComponent(itemSubMatch[1]);
        const sub = itemSubMatch[2];
        if (!sub && req.method === "GET") {
          const item = workItemStore.getItem(itemId, true);
          if (!item) return sendJson(res, 404, { error: "Item not found" });
          return sendJson(res, 200, { item });
        }
        if (!sub && req.method === "PATCH") {
          const patch = UpdateWorkItemInputSchema.parse(await readJsonBody(req));
          const item = workItemStore.updateItem(itemId, patch, { authorType: "user", authorId: "owner" });
          return sendJson(res, 200, { item });
        }
        if (sub === "comments" && req.method === "POST") {
          const input = CommentWorkItemInputSchema.parse(await readJsonBody(req));
          const comment = workItemStore.addComment(itemId, input);
          return sendJson(res, 201, { comment });
        }
        if (sub === "answer" && req.method === "POST") {
          const input = AnswerWorkItemInputSchema.parse(await readJsonBody(req));
          const result = collabEngine.answerWorkItem(itemId, input);
          return sendJson(res, 200, result);
        }
        if (sub === "close" && req.method === "POST") {
          const input = CloseWorkItemInputSchema.parse(await readJsonBody(req));
          const item = workItemStore.closeItem(itemId, input, { authorType: "user", authorId: "owner" });
          return sendJson(res, 200, { item });
        }
      }

      // ── Offers API ──
      if (pathname === "/api/v1/offers" && req.method === "GET") {
        const channelId = url.searchParams.get("channelId") || undefined;
        const status = (url.searchParams.get("status") || undefined) as OfferStatus | undefined;
        const allPending = url.searchParams.get("allPending") === "1";
        const mayReviewHooks = isLoopbackRemote(req) && isTrustedLocalOrigin(req) && ssh.authorized(req);
        const offers = offerHub.listOffers({ channelId, status, allPending, excludeHookChanges: !mayReviewHooks });
        return sendJson(res, 200, { offers });
      }
      const offerDecideMatch = pathname.match(/^\/api\/v1\/offers\/([^/]+)\/decide$/);
      if (offerDecideMatch && req.method === "POST") {
        const offerId = decodeURIComponent(offerDecideMatch[1]);
        if (offerHub.getOffer(offerId)?.kind === "hook_change" &&
            (!isLoopbackRemote(req) || !isTrustedLocalOrigin(req) || !ssh.authorized(req))) {
          throw new CodedError("hooks.desktopOnly", undefined, 403);
        }
        const input = DecideOfferInputSchema.parse(await readJsonBody(req));
        const offer = collabEngine.decideOffer(offerId, input);
        return sendJson(res, 200, { offer });
      }

      // ── Automations API ──
      if (pathname === "/api/v1/automations" && req.method === "GET") {
        const botId = url.searchParams.get("botId") || undefined;
        const channelId = url.searchParams.get("channelId") || undefined;
        return sendJson(res, 200, { automations: automationEngine.listAutomations({ botId, channelId }) });
      }
      if (pathname === "/api/v1/automations" && req.method === "POST") {
        const body = CreateAutomationInputSchema.parse(await readJsonBody(req));
        const botId = body.botId || botRegistry.getMasterBot()?.id || "";
        const channelId = body.channelId || (botId ? botRegistry.ensureHomeChannel(botId) : "");
        if (!botId || !channelId) {
          return sendJson(res, 400, { error: "botId and channelId are required" });
        }
        const sourceChannel = collabEngine.getChannel(channelId);
        const workspaceRoot = body.workspaceRoot?.trim() || sourceChannel?.workspaceRoot || "";
        const automation = automationEngine.createAutomation({
          ...body,
          botId,
          channelId,
          workspaceRoot,
        });
        return sendJson(res, 201, { automation });
      }
      const autoSubMatch = pathname.match(/^\/api\/v1\/automations\/([^/]+)(?:\/(trigger|runs))?$/);
      if (autoSubMatch) {
        const autoId = decodeURIComponent(autoSubMatch[1]);
        const sub = autoSubMatch[2];
        if (!sub && req.method === "PATCH") {
          const patch = UpdateAutomationInputSchema.parse(await readJsonBody(req));
          const automation = automationEngine.updateAutomation(autoId, patch);
          if (!automation) return sendJson(res, 404, { error: "Automation not found" });
          return sendJson(res, 200, { automation });
        }
        if (!sub && req.method === "DELETE") {
          const deleted = automationEngine.deleteAutomation(autoId);
          return sendJson(res, 200, { deleted });
        }
        if (sub === "trigger" && req.method === "POST") {
          const run = await automationEngine.triggerNow(autoId);
          return sendJson(res, 200, { run });
        }
        if (sub === "runs" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 20);
          return sendJson(res, 200, { runs: automationEngine.listRuns(autoId, limit) });
        }
      }

      if (pathname === "/api/v1/remote-hosts" || pathname.startsWith("/api/v1/remote-hosts/")) {
        return await ssh.handleHttp(req, res, pathname, sendJson, resolveRequestLocale(req));
      }

      // ── Desktop Terminal Authorization & Control API (No Shell Execution!) ──
      const targetTerminal = pathname.match(/^\/api\/v1\/terminals\/([^/]+)/);
      if (targetTerminal) {
        const id = decodeURIComponent(targetTerminal[1]);
        if ((ssh.bound(id) || collabEngine.getTerminalAuthStore().getTerminal(id)?.hostId) && !ssh.authorized(req))
          return sendError(res, req, 403, "server.remoteTerminalOwnerOnly", undefined, resolveRequestLocale(req));
      }
      if (pathname === "/api/v1/terminals/register" && req.method === "POST") {
        const body = (await readJsonBody(req)) as Partial<TerminalDescriptor>;
        if (!body?.id || !body.channelId || !body.cwd || !body.title || !body.shell) {
          return sendJson(res, 400, { error: "id, channelId, cwd, title, shell are required" });
        }
        const binding = ssh.bound(String(body.id));
        if (body.shell === "ssh" || body.hostId !== undefined || binding || collabEngine.getTerminalAuthStore().getTerminal(String(body.id))?.hostId) {
          if (!ssh.authorized(req) || !binding || binding.hostId !== body.hostId || binding.channelId !== body.channelId ||
              binding.cwd !== body.cwd || body.shell !== "ssh" || body.isAgentCli || body.agentId)
            return sendError(res, req, 403, "server.remoteTerminalMismatch", undefined, resolveRequestLocale(req));
        }
        const terminal = collabEngine.getTerminalAuthStore().registerTerminal({
          id: String(body.id),
          hostId: binding?.hostId,
          channelId: String(body.channelId),
          cwd: String(body.cwd),
          title: String(body.title),
          shell: body.shell,
          isAgentCli: Boolean(body.isAgentCli),
          agentId: body.agentId,
          pid: typeof body.pid === "number" ? body.pid : undefined,
          alive: body.alive !== false,
          controlOwner: body.controlOwner,
        });
        return sendJson(res, 200, { terminal });
      }
      const termIdMatch = pathname.match(/^\/api\/v1\/terminals\/([^/]+)$/);
      if (termIdMatch && req.method === "DELETE") {
        const terminalId = decodeURIComponent(termIdMatch[1]);
        const removed = collabEngine.getTerminalAuthStore().unregisterTerminal(terminalId);
        return sendJson(res, 200, { removed });
      }
      const termGrantsListMatch = pathname.match(/^\/api\/v1\/terminals\/([^/]+)\/grants$/);
      if (termGrantsListMatch && req.method === "GET") {
        const terminalId = decodeURIComponent(termGrantsListMatch[1]);
        const store = collabEngine.getTerminalAuthStore();
        return sendJson(res, 200, {
          terminal: store.getTerminal(terminalId) ?? null,
          grants: store.listGrants(terminalId),
          audit: store.listAudit(terminalId),
        });
      }
      const termGrantBotMatch = pathname.match(/^\/api\/v1\/terminals\/([^/]+)\/grants\/([^/]+)$/);
      if (termGrantBotMatch && req.method === "PUT") {
        const terminalId = decodeURIComponent(termGrantBotMatch[1]);
        const botId = decodeURIComponent(termGrantBotMatch[2]);
        const store = collabEngine.getTerminalAuthStore();
        const terminal = store.getTerminal(terminalId);
        if (!terminal) return sendError(res, req, 404, "server.activeTerminalNotFound", undefined, resolveRequestLocale(req));
        const channel = collabEngine.getChannel(terminal.channelId);
        if (!channel || !channel.memberBotIds.includes(botId)) {
          return sendError(res, req, 403, "server.terminalCrossSessionDenied", undefined, resolveRequestLocale(req));
        }
        const body = (await readJsonBody(req)) as { permissions?: Partial<TerminalPermissionSet> };
        const perms: TerminalPermissionSet = {
          read: Boolean(body?.permissions?.read),
          write: Boolean(body?.permissions?.write),
          execute: Boolean(body?.permissions?.execute),
        };
        const grant = store.setGrant({ terminalId, botId, permissions: perms, grantedBy: "user" });
        return sendJson(res, 200, { grant, grants: store.listGrants(terminalId) });
      }
      if (termGrantBotMatch && req.method === "DELETE") {
        const terminalId = decodeURIComponent(termGrantBotMatch[1]);
        const botId = decodeURIComponent(termGrantBotMatch[2]);
        const store = collabEngine.getTerminalAuthStore();
        const revoked = store.revokeGrant(terminalId, botId);
        return sendJson(res, 200, { revoked, grants: store.listGrants(terminalId) });
      }
      const termControlMatch = pathname.match(/^\/api\/v1\/terminals\/([^/]+)\/control$/);
      if (termControlMatch && req.method === "PUT") {
        const terminalId = decodeURIComponent(termControlMatch[1]);
        const body = (await readJsonBody(req)) as { controlOwner?: TerminalControlOwner; updatedBy?: string };
        if (body?.controlOwner !== "user" && body?.controlOwner !== "agent" && body?.controlOwner !== "human_takeover") {
          return sendJson(res, 400, { error: "Invalid controlOwner" });
        }
        const updated = collabEngine.getTerminalAuthStore().setControlOwner(
          terminalId,
          body.controlOwner,
          body.updatedBy || "user"
        );
        if (!updated) return sendError(res, req, 404, "server.activeTerminalNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { terminal: updated });
      }
      const termOpResultMatch = pathname.match(/^\/api\/v1\/terminals\/([^/]+)\/ops\/([^/]+)\/result$/);
      if (termOpResultMatch && req.method === "POST") {
        const terminalId = decodeURIComponent(termOpResultMatch[1]);
        const opId = decodeURIComponent(termOpResultMatch[2]);
        const body = (await readJsonBody(req)) as { ok?: boolean; output?: string; error?: string };
        const accepted = collabEngine.getTerminalAuthStore().completeOperation(terminalId, opId, {
          ok: Boolean(body?.ok),
          output: typeof body?.output === "string" ? body.output : undefined,
          error: typeof body?.error === "string" ? body.error : undefined,
        });
        return sendJson(res, accepted ? 200 : 404, { accepted });
      }

      // ── Embedded Browser Control API ──
      if (pathname === "/api/v1/browser/tabs/sync" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { channelId?: string; tabs?: BrowserTabDescriptor[] };
        if (!body?.channelId || !Array.isArray(body.tabs)) {
          return sendJson(res, 400, { error: "channelId and tabs[] are required" });
        }
        const tabs = collabEngine.getBrowserControlStore().syncTabs(body.channelId, body.tabs);
        return sendJson(res, 200, { tabs });
      }
      const browserControlMatch = pathname.match(/^\/api\/v1\/browser\/tabs\/([^/]+)\/control$/);
      if (browserControlMatch && req.method === "PUT") {
        const tabId = decodeURIComponent(browserControlMatch[1]);
        const body = (await readJsonBody(req)) as { controlOwner?: BrowserControlOwner; updatedBy?: string };
        if (body?.controlOwner !== "user" && body?.controlOwner !== "agent" && body?.controlOwner !== "human_takeover") {
          return sendJson(res, 400, { error: "Invalid controlOwner" });
        }
        const updated = collabEngine.getBrowserControlStore().setControlOwner(
          tabId,
          body.controlOwner,
          body.updatedBy || "user"
        );
        if (!updated) return sendError(res, req, 404, "server.browserTabNotFound", undefined, resolveRequestLocale(req));
        // Module C: Bidirectional sync — returning control via toolbar pill also resolves active takeover PromptCard
        if (body.controlOwner === "agent") {
          const takeoverApprovalId = collabEngine.getBrowserControlStore().getTakeoverApproval(tabId);
          if (takeoverApprovalId) {
            collabEngine.getBrowserControlStore().setTakeoverApproval(tabId, null);
            void approvalHub.decide(takeoverApprovalId, "allow", body.updatedBy || "user").catch(() => {});
          }
        }
        return sendJson(res, 200, { tab: updated });
      }
      if (pathname === "/api/v1/browser/downloads/sync" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { downloads?: import("@haoagent/shared").BrowserDownloadRecord[] };
        if (Array.isArray(body?.downloads)) {
          collabEngine.getBrowserControlStore().syncDownloads(body.downloads);
        }
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === "/api/v1/browser/downloads/guard" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          channelId?: string;
          botId?: string;
          download?: import("@haoagent/shared").BrowserDownloadRecord;
        };
        if (!body?.channelId || !body?.download?.id) {
          return sendJson(res, 400, { error: "channelId and download are required" });
        }
        const dl = body.download;
        const { promise } = approvalHub.requestApproval({
          traceId: `bdl_${dl.id}`,
          channelId: body.channelId,
          botId: body.botId || "browser",
          actionType: "browser_download_guard",
          summary: dl.dangerReason || `下载文件需要确认：${dl.filename}`,
          detail: {
            downloadId: dl.id,
            filename: dl.filename,
            url: dl.url,
            totalBytes: dl.totalBytes,
            mimeType: dl.mimeType,
            dangerReason: dl.dangerReason,
            triggeredBy: dl.triggeredBy,
          },
          timeoutSec: 300,
        });
        const resolution = await promise;
        return sendJson(res, 200, { allowed: resolution.status === "allowed", status: resolution.status });
      }
      if (pathname === "/api/v1/browser/security/approval" && req.method === "POST") {
        const body = (await readJsonBody(req)) as {
          channelId?: string;
          botId?: string;
          origin?: string;
          rule?: string;
          reason?: string;
          tabId?: string;
        };
        if (!body?.channelId || !body?.origin) {
          return sendJson(res, 400, { error: "channelId and origin are required" });
        }
        const { promise } = approvalHub.requestApproval({
          traceId: `bsec_${Date.now()}`,
          channelId: body.channelId,
          botId: body.botId || "browser",
          actionType: "browser_security_guard",
          summary: body.reason || `请求放行私网/局域网访问：${body.origin}`,
          detail: {
            guardKind: "lan_origin",
            origin: body.origin,
            rule: body.rule || "lan_approval_required",
            tabId: body.tabId,
          },
          timeoutSec: 300,
        });
        const resolution = await promise;
        return sendJson(res, 200, { allowed: resolution.status === "allowed", status: resolution.status });
      }
      const browserOpClaimMatch = pathname.match(/^\/api\/v1\/browser\/ops\/([^/]+)\/claim$/);
      if (browserOpClaimMatch && req.method === "POST") {
        const opId = decodeURIComponent(browserOpClaimMatch[1]);
        const status = collabEngine.getBrowserControlStore().claimOperationStatus(opId);
        if (status === "claimed") {
          return sendJson(res, 200, { claimed: true });
        }
        return sendJson(res, status === "fallback_dispatched" ? 409 : 404, {
          claimed: false,
          reason: status,
        });
      }
      const browserOpResultMatch = pathname.match(/^\/api\/v1\/browser\/ops\/([^/]+)\/result$/);
      if (browserOpResultMatch && req.method === "POST") {
        const opId = decodeURIComponent(browserOpResultMatch[1]);
        const body = (await readJsonBody(req)) as BrowserAgentOpResult;
        const accepted = collabEngine.getBrowserControlStore().completeOperation(opId, {
          ok: Boolean(body?.ok),
          code: typeof body?.code === "string" ? body.code : undefined,
          error: typeof body?.error === "string" ? body.error : undefined,
          data: body?.data,
          effects: body?.effects,
          cursor: body?.cursor,
          screenshotPath: typeof body?.screenshotPath === "string" ? body.screenshotPath : undefined,
        });
        return sendJson(res, accepted ? 200 : 404, { accepted });
      }

      // ── Approvals API ──
      if (pathname === "/api/v1/approvals/pending" && req.method === "GET") {
        return sendJson(res, 200, { approvals: approvalHub.listPending() });
      }
      const needsYouListMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/needs-you$/);
      if (needsYouListMatch && req.method === "GET") {
        const channelId = decodeURIComponent(needsYouListMatch[1]);
        return sendJson(res, 200, { asks: needsYouHub.listForChannel(channelId) });
      }
      const needsYouAnswerMatch = pathname.match(/^\/api\/v1\/needs-you\/([^/]+)\/answer$/);
      if (needsYouAnswerMatch && req.method === "POST") {
        const askId = decodeURIComponent(needsYouAnswerMatch[1]);
        const target = needsYouHub.findPendingAsk(askId);
        if (target?.actionType === "terminal_access" && target.detail?.hostId && !ssh.authorized(req))
          return sendError(res, req, 403, "server.remoteTerminalApprovalDesktopOnly", undefined, resolveRequestLocale(req));
        const body = (await readJsonBody(req)) as {
          decision?: "allow" | "deny" | "dismiss";
          answers?: Record<string, string>;
          decidedBy?: string;
          note?: string;
        };
        const result = await needsYouHub.answer(askId, body);
        return sendJson(res, 200, result);
      }
      const aprMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)\/decide$/);
      if (aprMatch && req.method === "POST") {
        const approvalId = decodeURIComponent(aprMatch[1]);
        const pending = approvalHub.listPending().find(approval => approval.id === approvalId);
        if (pending?.actionType === "terminal_access" && pending.detail.hostId && !ssh.authorized(req))
          return sendError(res, req, 403, "server.remoteTerminalApprovalDesktopOnly", undefined, resolveRequestLocale(req));
        const body = (await readJsonBody(req)) as {
          decision?: "allow" | "deny";
          answers?: Record<string, string>;
          decidedBy?: string;
          note?: string;
        };
        const decided = await approvalHub.decide(
          approvalId,
          body.decision === "allow" ? "allow" : "deny",
          body.decidedBy || "desktop",
          body.note || "", body.answers
        );
        if (!decided) return sendJson(res, 404, { error: "Approval not found or already resolved" });
        return sendJson(res, 200, { approval: decided });
      }

      // ── Notifications API ──
      if (pathname === "/api/v1/notifications" && req.method === "GET") {
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : undefined;
        const unreadOnly = url.searchParams.get("unreadOnly") === "1";
        return sendJson(res, 200, notificationService.list({ limit, unreadOnly }));
      }
      if (pathname === "/api/v1/notifications/read-all" && req.method === "POST") {
        const body = (await readJsonBody(req)) as { channelId?: string };
        const count = notificationService.markAllRead(body.channelId);
        return sendJson(res, 200, { count });
      }
      if (pathname === "/api/v1/notifications/read" && req.method === "DELETE") {
        const count = notificationService.clearRead();
        return sendJson(res, 200, { count });
      }
      const notifReadMatch = pathname.match(/^\/api\/v1\/notifications\/([^/]+)\/read$/);
      if (notifReadMatch && req.method === "POST") {
        const notifId = decodeURIComponent(notifReadMatch[1]);
        const notification = notificationService.markRead(notifId);
        if (!notification) return sendError(res, req, 404, "server.notificationNotFound", undefined, resolveRequestLocale(req));
        return sendJson(res, 200, { notification });
      }

      // ── Boards API (P0-1) ──
      const BOARD_COLUMNS = new Set<string>(["todo", "doing", "review", "done"]);
      if (pathname === "/api/v1/boards" && req.method === "GET") {
        return sendJson(res, 200, { boards: boardEngine.listBoards() });
      }
      if (pathname === "/api/v1/boards" && req.method === "POST") {
        const body = (await readJsonBody(req)) as import("@haoagent/shared").CreateBoardInput | null;
        if (!body?.name?.trim()) return sendJson(res, 400, { error: "Board name is required" });
        return sendJson(res, 201, { board: boardEngine.createBoard(body) });
      }
      const boardItemMatch = pathname.match(/^\/api\/v1\/boards\/([^/]+)$/);
      if (boardItemMatch && req.method === "PATCH") {
        const boardId = decodeURIComponent(boardItemMatch[1]);
        const body = (await readJsonBody(req)) as import("@haoagent/shared").UpdateBoardInput;
        const board = boardEngine.updateBoard(boardId, body);
        if (!board) return sendJson(res, 404, { error: "Board not found" });
        return sendJson(res, 200, { board });
      }
      if (boardItemMatch && req.method === "DELETE") {
        const boardId = decodeURIComponent(boardItemMatch[1]);
        return sendJson(res, 200, { ok: boardEngine.deleteBoard(boardId) });
      }
      const boardCardsMatch = pathname.match(/^\/api\/v1\/boards\/([^/]+)\/cards$/);
      if (boardCardsMatch && req.method === "GET") {
        return sendJson(res, 200, { cards: boardEngine.listCards(decodeURIComponent(boardCardsMatch[1])) });
      }
      if (boardCardsMatch && req.method === "POST") {
        const boardId = decodeURIComponent(boardCardsMatch[1]);
        const body = (await readJsonBody(req)) as import("@haoagent/shared").CreateBoardCardInput | null;
        if (!body?.title?.trim()) return sendJson(res, 400, { error: "Card title is required" });
        if (body.column !== undefined && !BOARD_COLUMNS.has(body.column)) {
          return sendJson(res, 400, { error: "Invalid board column" });
        }
        const card = boardEngine.createCard(boardId, body);
        if (!card) return sendJson(res, 404, { error: "Board not found" });
        return sendJson(res, 201, { card });
      }
      const boardAutoRunMatch = pathname.match(/^\/api\/v1\/boards\/([^/]+)\/auto-run$/);
      if (boardAutoRunMatch && req.method === "POST") {
        const launched = await boardEngine.tickAutoRun(decodeURIComponent(boardAutoRunMatch[1]));
        return sendJson(res, 200, { launched });
      }
      const cardMoveMatch = pathname.match(/^\/api\/v1\/boards\/cards\/([^/]+)\/move$/);
      if (cardMoveMatch && req.method === "POST") {
        const body = (await readJsonBody(req)) as { column?: import("@haoagent/shared").BoardColumn; order?: number } | null;
        if (!body?.column || !BOARD_COLUMNS.has(body.column)) {
          return sendJson(res, 400, { error: "Invalid board column" });
        }
        const card = await boardEngine.moveCard(decodeURIComponent(cardMoveMatch[1]), body.column, body.order);
        if (!card) return sendJson(res, 404, { error: "Card not found" });
        return sendJson(res, 200, { card });
      }
      const cardMatch = pathname.match(/^\/api\/v1\/boards\/cards\/([^/]+)$/);
      if (cardMatch && req.method === "PATCH") {
        const body = (await readJsonBody(req)) as import("@haoagent/shared").UpdateBoardCardInput | null;
        if (body?.column !== undefined && !BOARD_COLUMNS.has(body.column)) {
          return sendJson(res, 400, { error: "Invalid board column" });
        }
        const card = boardEngine.updateCard(decodeURIComponent(cardMatch[1]), body ?? {});
        if (!card) return sendJson(res, 404, { error: "Card not found" });
        return sendJson(res, 200, { card });
      }
      if (cardMatch && req.method === "DELETE") {
        return sendJson(res, 200, { ok: boardEngine.deleteCard(decodeURIComponent(cardMatch[1])) });
      }

      // ── Alma Modular Routes (P1–P9) ──
      const formatLoopbackHost = (h: string): string => {
        if (h === "0.0.0.0" || h === "" || h === "::") return h === "::" ? "[::1]" : "127.0.0.1";
        return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
      };
      const formattedHost = formatLoopbackHost(host);
      const almaRouteCtx: AlmaRouteContext = {
        db,
        dataDir,
        eventBus,
        settingsStore,
        pricingService,
        botRegistry,
        collabEngine,
        boardEngine,
        referenceService,
        userHooksRunner,
        afterTurnPipeline,
        mcpOAuthManager,
        imGatewayManager,
        chromeRelayHub,
        desktopControl,
        rearviewLedger,
        listProjects,
        getDaemonBaseUrl: () => `http://${formattedHost}:${actualPort}`,
        getChromeRelayWsUrl: () => `ws://${formattedHost}:${actualPort}/ws/chrome-relay`,
        reconfigureImGateways,
        syncPendingIm,
        rotateChromeRelayToken: () => {
          const next = chromeRelayHub.rotateToken();
          settingsStore.setChromeRelayToken(next);
          return next;
        },
        recordRearviewWaypoint: (channelId, waypoint, failed) => {
          collabEngine.recordRearviewWaypoint(channelId, waypoint, failed);
        },
        localRequest: isLoopbackRemote,
        isTrustedLocalOrigin,
        isSshAuthorized: (r) => ssh.authorized(r),
        sendJson,
        readJsonBody,
        resolveLocale: (r) => resolveRequestLocale(r),
      };
      for (const handler of [
        handleReferencesRoute,
        handleHooksRoute,
        handleSkillCandidatesRoute,
        handlePlanWeaveRoute,
        handleMcpOAuthRoute,
        handleHubMcpRoute,
        handleImGatewaysRoute,
        handleChromeRelayRoute,
        handleDesktopControlRoute,
        handleRearviewRoute,
        handleSwarmRoute,
      ]) {
        if (await handler(almaRouteCtx, req, res, url, pathname)) return;
      }

      sendError(res, req, 404, "server.routeNotFound", { method: req.method || "GET", path: pathname }, resolveRequestLocale(req));
    } catch (err) {
      if (err instanceof HttpBodyError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof CodedError) {
        sendError(res, req, err.statusCode, err.code, err.params, resolveRequestLocale(req));
        return;
      }
      console.error("[daemon] HTTP request failed:", err);
      const message = err instanceof Error && err.message ? err.message : "Request failed";
      sendJson(res, 400, { error: message });
    }
    });
  });

  // ── WebSocket 实时事件总线 (/ws) ──
  const wss = new WebSocketServer({ noServer: true });
  const sshSockets = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const chromeRelaySockets = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const pathname = req.url?.split("?")[0];
    if (pathname === "/ws") {
      wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
    } else if (pathname === "/ws/chrome-relay") {
      const origin = req.headers.origin;
      const validOrigin =
        !origin ||
        origin.startsWith("chrome-extension://") ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
      const isRelayLoopback = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
      const reqUrl = new URL(req.url || "/", "http://localhost");
      if (!isRelayLoopback || !validOrigin || !chromeRelayHub.verifyToken(reqUrl.searchParams.get("token"))) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      chromeRelaySockets.handleUpgrade(req, socket, head, (ws) => {
        const adapter = { send: (data: string) => ws.send(data), close: () => ws.close() };
        chromeRelayHub.attach(adapter);
        ws.on("message", (raw) => chromeRelayHub.handleMessage(raw.toString()));
        ws.on("error", () => chromeRelayHub.detach(adapter));
        ws.on("close", () => chromeRelayHub.detach(adapter));
      });
    } else if ((pathname === "/ssh/control" || pathname === "/ssh/pty") && localRequest(req)) {
      sshSockets.handleUpgrade(req, socket, head, ws => ssh.attach(ws, pathname === "/ssh/pty" ? "pty" : "control"));
    } else socket.destroy();
  });
  const wsHub = new WsBroadcastHub<WebSocket>({
    transformEnvelope: (envelope) => {
      const event = envelope.event;
      if ((event.type === "offer.created" || event.type === "offer.resolved") && event.offer.kind === "hook_change") {
        return { ...envelope, event: { ...event, offer: { ...event.offer, summary: "", payload: {}, result: {} } } };
      }
      return envelope;
    },
  });
  getWsMetrics = () => wsHub.getMetrics();
  const workspaceWatcher = new WorkspaceWatcherManager({
    onChange: (channelIds, batch) => {
      for (const chId of channelIds) {
        eventBus.emit(chId, "workspace-watch", {
          type: "workspace.files_changed",
          paths: batch.paths,
          dirs: batch.dirs,
          ...(batch.truncated ? { truncated: true } : {}),
          source: "watch",
        });
      }
    },
  });
  // Refcount watched channels across WS sockets so handles are released when no client listens.
  const socketWatchedChannels = new Map<WebSocket, Set<string>>();
  const channelWatcherRefCount = new Map<string, number>();
  const releaseSocketWatches = (ws: WebSocket, nextSet?: Set<string>) => {
    const prev = socketWatchedChannels.get(ws);
    if (!prev) return;
    for (const chId of prev) {
      if (nextSet?.has(chId)) continue;
      const count = (channelWatcherRefCount.get(chId) ?? 1) - 1;
      if (count <= 0) {
        channelWatcherRefCount.delete(chId);
        workspaceWatcher.unwatchChannel(chId);
      } else {
        channelWatcherRefCount.set(chId, count);
      }
    }
    if (!nextSet) socketWatchedChannels.delete(ws);
  };

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url || "/", "http://localhost");
    windowOccupancy.connect(ws, url.searchParams.get("window") || "");
    wsHub.register(ws);
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as WsClientMessage;
        if (msg.type === "subscribe" && Array.isArray(msg.channelIds)) {
          wsHub.subscribe(
            ws,
            msg.channelIds,
            Array.isArray(msg.globalEvents) ? msg.globalEvents : undefined
          );
          const nextWatched = new Set<string>();
          const prevWatched = socketWatchedChannels.get(ws);
          for (const chId of msg.channelIds) {
            if (typeof chId !== "string" || !chId || chId === "*") continue;
            const ch = collabEngine.getChannel(chId);
            if (!ch || ch.hostId) continue; // Remote SSH degrades to focus revalidation on frontend.
            const root = previewRoot(ch);
            if (!root || nextWatched.has(ch.id)) continue;
            nextWatched.add(ch.id);
            if (!prevWatched?.has(ch.id)) {
              const count = (channelWatcherRefCount.get(ch.id) ?? 0) + 1;
              channelWatcherRefCount.set(ch.id, count);
              if (count === 1) workspaceWatcher.watchChannel(ch.id, root);
            }
          }
          releaseSocketWatches(ws, nextWatched);
          socketWatchedChannels.set(ws, nextWatched);
        } else if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
        }
      } catch {
        // ignore invalid ws payload
      }
    });
    ws.on("close", () => {
      releaseSocketWatches(ws);
      windowOccupancy.disconnect(ws);
      wsHub.unregister(ws);
    });
  });

  const unsubscribeBus = eventBus.subscribe((envelope) => {
    if (envelope.event.type === "approval.requested") {
      boardEngine.setNeedsYou(envelope.channelId, true);
      collabEngine.recordRearviewWaypoint(envelope.channelId, "approval", false);
      const apr = envelope.event.approval;
      const channel = collabEngine.getChannel(envelope.channelId);
      const wsRoot = channel?.hostId ? undefined : channel?.workspaceRoot || undefined;
      void userHooksRunner
        .emit(
          "approval.requested",
          {
            channelId: envelope.channelId,
            approvalId: apr.id,
            actionType: apr.actionType,
            title: apr.summary.slice(0, 120),
          },
          { workspaceRoot: wsRoot }
        )
        .catch(() => {});
      const questions = apr.detail?.toolName === "AskUserQuestion" ? readUserQuestions(apr.detail.input) : [];
      void imGatewayManager
        .broadcastApproval(envelope.channelId, {
          approvalId: apr.id,
          summary: apr.summary,
          danger: apr.actionType === "command",
          ...(questions.length > 0 && { questions }),
        }, getImLocale())
        .catch(() => {});
    } else if (envelope.event.type === "approval.resolved") {
      const stillPending = approvalHub
        .listPending()
        .some((a) => a.channelId === envelope.channelId);
      if (!stillPending) boardEngine.setNeedsYou(envelope.channelId, false);
      void imGatewayManager
        .updateApprovalStatus(envelope.event.approvalId, envelope.event.status, getImLocale())
        .catch(() => {});
    } else if (envelope.event.type === "offer.created") {
      void imGatewayManager.broadcastOffer(envelope.event.offer, getImLocale()).catch(() => {
        console.warn("[ImGatewayManager] Failed to broadcast proposal card");
      });
    } else if (envelope.event.type === "offer.resolved") {
      void imGatewayManager.updateOfferStatus(envelope.event.offer, getImLocale()).catch(() => {
        console.warn("[ImGatewayManager] Failed to synchronize proposal card status");
      });
    } else if (envelope.event.type === "browser.op_requested") {
      collabEngine.recordRearviewWaypoint(envelope.channelId, "browser", false);
    } else if (
      envelope.event.type === "message.created" &&
      envelope.event.message.senderType === "bot" &&
      envelope.event.message.status === "done" &&
      envelope.event.message.sourceGateway === "api" &&
      envelope.event.message.attachments.length > 0
    ) {
      const msg = envelope.event.message;
      const settings = settingsStore.getSettings();
      const locale = resolveUiLocale(settings.uiLocale, getSystemLocaleHint());
      const trimmed = msg.content?.trim() ?? "";
      const primaryName = msg.attachments[0]?.name?.trim() ?? "";
      const isDefaultCaption =
        Boolean(primaryName) &&
        (trimmed === formatMessage("artifact.defaultCaption", "zh-CN", { name: primaryName }) ||
          trimmed === formatMessage("artifact.defaultCaption", "en-US", { name: primaryName }));
      void (async () => {
        if (trimmed && trimmed !== NO_REPLY_TOKEN && !isDefaultCaption) {
          await imGatewayManager
            .sendToChannel(envelope.channelId, trimmed, `artifact_caption:${msg.id}`, {
              persistDedupe: true,
              dedupeKind: "artifact_caption",
            })
            .catch(() => {});
        }
        await imGatewayManager
          .sendAttachmentsToChannel(envelope.channelId, msg.attachments, {
            messageId: msg.id,
            kind: "artifact",
            resolveRoots: () => resolveChannelAttachmentRoots(envelope.channelId),
            notifyFailure: true,
            locale,
          })
          .catch(() => {});
      })();
    } else if (
      envelope.event.type === "message.done" &&
      (envelope.event.status === "done" || envelope.event.status === "error" || envelope.event.status === "cancelled") &&
      !envelope.event.dispatchId
    ) {
      const finalContent = envelope.event.finalContent ?? "";
      const trimmedText = finalContent.trim();
      const attachments = readMessageAttachments(envelope.event.messageId);
      const settings = settingsStore.getSettings();
      const locale = resolveUiLocale(settings.uiLocale, getSystemLocaleHint());
      const fallbackText = envelope.event.status === "error"
        ? envelope.event.error?.detail?.trim() || formatMessage("imReply.error", locale)
        : envelope.event.status === "cancelled"
          ? formatMessage("imReply.cancelled", locale)
          : "";
      const replyText = trimmedText ? finalContent : fallbackText;
      if (trimmedText !== NO_REPLY_TOKEN && (replyText || attachments.length > 0)) {
        const messageId = envelope.event.messageId;
        void (async () => {
          if (replyText) {
            await imGatewayManager.sendToChannel(
              envelope.channelId,
              replyText,
              `reply:${messageId}`,
              { persistDedupe: true, dedupeKind: "reply" },
            )
              .catch(() => {});
          }
          if (attachments.length > 0) {
            await imGatewayManager
              .sendAttachmentsToChannel(envelope.channelId, attachments, {
                messageId,
                kind: "reply_attachment",
                resolveRoots: () => resolveChannelAttachmentRoots(envelope.channelId),
                notifyFailure: true,
                locale,
              })
              .catch(() => {});
          }
        })();
      }
    }
    if (envelope.event.type === "terminal.op_requested" && envelope.event.op.hostId) {
      ssh.send({ type: "ssh.terminal_op_requested", op: envelope.event.op });
      return;
    }
    wsHub.publish(envelope);
  });

  // ── 独立源静态 HTML 预览服务（与 Daemon API 端口隔离，不暴露任何控制面接口）──
  const previewServer = http.createServer((req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendPreviewError(res, 405, "Method Not Allowed");
        return;
      }
      const url = new URL(req.url || "/", `http://${host}:${previewPort || 0}`);
      const pathname = url.pathname;

      const botPreviewMatch = pathname.match(/^\/preview\/bots\/([^/]+)\/(.+)$/);
      if (botPreviewMatch) {
        const botId = decodeURIComponent(botPreviewMatch[1]);
        const bot = botRegistry.getBot(botId);
        if (!bot) {
          sendPreviewError(res, 404, "Bot not found");
          return;
        }
        const dir = getBotDir(botId, dataDir);
        const relPath = decodeRelPathSegments(botPreviewMatch[2]);
        serveStaticPreviewFile(res, dir, relPath, relPath ? resolveSafeBotPath(dir, relPath) : null);
        return;
      }

      const chPreviewMatch = pathname.match(/^\/preview\/channels\/([^/]+)\/(workspace|channel)\/(.+)$/);
      if (chPreviewMatch) {
        const channelId = decodeURIComponent(chPreviewMatch[1]);
        const scope = chPreviewMatch[2];
        const channel = collabEngine.getChannel(channelId);
        if (!channel) {
          sendPreviewError(res, 404, "Channel not found");
          return;
        }
        const relPath = decodeRelPathSegments(chPreviewMatch[3]);
        if (!relPath) {
          sendPreviewError(res, 400, "Invalid file path");
          return;
        }
        const groupChannelFile = channel.type === "group" && scope === "channel";
        if (channel.hostId && !(groupChannelFile && groupScaffoldFileName(relPath))) {
          sendPreviewError(res, 404, "Not found");
          return;
        }
        if (channel.type === "group" && !collabEngine.ensureGroupScaffold(channelId)) {
          sendPreviewError(res, 403, formatMessage("workspace.outsideRoot", resolveRequestLocale(req)));
          return;
        }
        if (groupChannelFile) {
          const { dir, file, managed } = resolveGroupFile(channel, dataDir, relPath, false);
          serveStaticPreviewFile(res, dir, relPath, file, managed);
        } else {
          const dir = previewRoot(channel);
          const file = channel.type === "group" ? resolveSafeGroupPath(dir, relPath) : resolveSafeBotPath(dir, relPath);
          serveStaticPreviewFile(res, dir, relPath, file);
        }
        return;
      }

      sendPreviewError(res, 404, "Not found");
    } catch (err) {
      // Malformed encoded IDs or filesystem races must not take down the daemon.
      console.error("[daemon] preview request failed:", err);
      if (res.headersSent) {
        res.end();
      } else {
        sendPreviewError(res, 400, "Invalid preview request");
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address() as AddressInfo | null;
      if (addr) actualPort = addr.port;
      resolve();
    });
  });

  await new Promise<void>((resolve, reject) => {
    previewServer.once("error", reject);
    previewServer.listen(0, host, () => {
      const addr = previewServer.address() as AddressInfo | null;
      if (addr) previewPort = addr.port;
      resolve();
    });
  });

  memoryMonitor.start();

  const triggerPendingRestartNotifications = async (): Promise<void> => {
    if (imGatewaysClosing || restartNotificationsDispatched) return;
    while (imReconfigureActive > 0 && !imGatewaysClosing) {
      await new Promise<void>((resolve) => {
        imReconfigureWaiters.push(resolve);
      });
    }
    if (imGatewaysClosing || restartNotificationsDispatched) return;
    restartNotificationsDispatched = true;
    try {
      await deliverPendingRestartNotifications({
        markerStore: restartMarkerStore,
        getDefaultLocale: () => resolveUiLocale(settingsStore.getSettings().uiLocale, getSystemLocaleHint()),
        imGatewayManager,
        hasChannel: (channelId) => Boolean(collabEngine.getChannel(channelId)),
        postChannelNotice: (channelId, traceId, content) => {
          collabEngine.postSystemNotice(channelId, traceId, content);
        },
        isClosing: () => imGatewaysClosing,
        sanitize: (text) => outboundSecretGuard.redact(text),
      });
    } catch (err) {
      console.warn(
        "[DesktopRestartNotify] Unexpected error delivering restart notifications:",
        outboundSecretGuard.redact(err instanceof Error ? err.message : String(err))
      );
    }
  };
  if (dbPath !== ":memory:") {
    initialImGatewaySetup = reconfigureImGateways()
      .catch(() => {})
      .finally(() => {
        void triggerPendingRestartNotifications();
      });
  } else {
    imGatewayManager.resumeOutbox();
    void triggerPendingRestartNotifications();
  }
  collabEngine.recoverCollaboration();
  collabEngine.startDispatchWatchdog();
  automationEngine.recoverInterruptedRuns();
  const remoteConnectTimer = setTimeout(() => {
    try { ssh.connectReferencedHosts(); }
    catch (error) { console.warn("[daemon] Could not load referenced SSH hosts:", error); }
  }, 1_000).unref();
  pulls.start();
  prCiWatcher.start();
  if (options.warmupRuntimes === true) {
    const overrides = settingsStore.getSettings().runtimeBinaryOverrides;
    const nonInteractiveTypes = runtimeManager
      .getRegisteredTypes()
      .filter((type) => !isInteractiveRuntimeType(type));
    runtimesWarmupStatus = "running";
    emitBootProgress("running");
    const warmupTask = runtimeManager
      .checkAllHealth(overrides, {
        checkUpdates: false,
        onlyTypes: INTERACTIVE_RUNTIME_TYPES,
        prioritizeTypes: INTERACTIVE_RUNTIME_TYPES,
        onItemStarted: (type) => markBootRuntimeStarted(type),
        onItemChecked: (info, elapsedMs) => markBootRuntimeChecked(info, elapsedMs),
      })
      .then((results) => {
        startupWarmupDone = true;
        if (!daemonClosing) {
          runtimesWarmupStatus = "done";
          emitBootProgress("done");
          if (nonInteractiveTypes.length > 0) {
            const bgTask = runtimeManager
              .checkAllHealth(overrides, {
                checkUpdates: false,
                onlyTypes: nonInteractiveTypes,
              })
              .then((bgResults) => {
                if (!daemonClosing && bgResults.length > 0) {
                  eventBus.emit("*", "runtimes", { type: "runtimes.updated", reason: "warmup" });
                }
                return bgResults;
              })
              .catch(() => [] as RuntimeHealthInfo[])
              .finally(() => {
                if (nonInteractiveWarmupPromise === bgTask) {
                  nonInteractiveWarmupPromise = null;
                }
              });
            nonInteractiveWarmupPromise = bgTask;
          }
          void runtimeManager
            .refreshLatestVersions()
            .then((changed) => {
              if (!daemonClosing && changed) {
                eventBus.emit("*", "runtimes", { type: "runtimes.updated", reason: "updates" });
              }
            })
            .catch(() => {});
        }
        return results;
      })
      .catch((err) => {
        startupWarmupDone = true;
        if (!daemonClosing && runtimesWarmupStatus === "running") {
          runtimesWarmupStatus = "done";
          emitBootProgress("done");
        }
        throw err;
      })
      .finally(() => {
        if (startupWarmupPromise === warmupTask) {
          startupWarmupPromise = null;
        }
      });
    startupWarmupPromise = warmupTask;
    // Prevent unhandled rejection if warmup fails before any client awaits it.
    void warmupTask.catch(() => {});
  }
  aiAccountWatcher = startAiAccountWatcher({
    files: aiAccountStore.getExternalWatchFiles(),
    getSnapshot: () => aiAccountStore.getSnapshot({ externalOnly: true }),
    onChange: (reason) => {
      const changed: AiAccountProvider[] = [];
      if (!daemonClosing) {
        for (const p of AI_ACCOUNT_PROVIDERS) {
          const prev = previousAccountFingerprints.get(p);
          const next = aiAccountStore.getActiveAccountModelHint(p);
          if (!prev || prev !== next.fingerprint) {
            previousAccountFingerprints.set(p, next.fingerprint);
            changed.push(p);
            runtimeManager.prepareForAccountSwitch(p, {
              quickModels: next.quickModels,
              clearAuth: true,
              authStatus: next.isCustomApi ? "configured" : "unknown",
            });
          }
        }
      }
      eventBus.emit("*", "ai-accounts", {
        type: "accounts.updated",
        ...(changed.length === 1 ? { provider: changed[0] } : {}),
        reason,
      });
    },
  });
  return {
    get port() {
      return actualPort;
    },
    host,
    get baseUrl() {
      return `http://${host}:${actualPort}`;
    },
    get previewBaseUrl() {
      return `http://${host}:${previewPort}`;
    },
    botRegistry,
    memoryStore,
    collabEngine,
    eventBus,
    windowOccupancy,
    desktopControl,
    desktopMetricsBridge,
    restartMarkerStore,
    approvalHub,
    needsYouHub,
    prCiWatcher,
    boardEngine,
    referenceService,
    chromeRelayHub,
    rearviewLedger,
    outboundSecretGuard,
    mcpOAuthManager,
    userHooksRunner,
    afterTurnPipeline,
    imGatewayManager,
    swarmStallSentinel,
    terminalAuthStore: collabEngine.getTerminalAuthStore(),
    sshDesktop: ssh.access,
    browserControlStore: collabEngine.getBrowserControlStore(),
    workItemStore,
    offerHub,
    automationEngine,
    tokenRegistry,
    runtimeManager,
    aiAccountStore,
    settingsStore,
    notificationService,
    externalUsage,
    gitHosts,
    credentialStore,
    codeHostRegistry,
    async close() {
      daemonClosing = true;
      memoryMonitor.stop();
      giteeProvider?.dispose();
      gitHosts.dispose();
      aiAccountWatcher?.close();
      externalUsage.close();
      imGatewaysClosing = true;
      clearTimeout(remoteConnectTimer);
      imConfigGeneration++;
      imGatewayManager.pauseOutbox();
      clearInterval(checkpointCleanup);
      clearInterval(swarmStallTimer);
      clearInterval(formationWatchdogTimer);
      formationOrchestrator.stop();
      clearTimeout(autoArchiveInitialTimer);
      clearInterval(autoArchiveTimer);
      if (walCheckpointTimer) clearInterval(walCheckpointTimer);
      pulls.close();
      prCiWatcher.close();
      boardEngine.close();
      chromeRelayHub.detach();
      desktopControl.dispose();
      desktopMetricsBridge.lost();
      for (const socket of chromeRelaySockets.clients) socket.terminate();
      await new Promise<void>(resolve => chromeRelaySockets.close(() => resolve()));
      await imGatewayManager.stopAll().catch(() => {});
      ssh.dispose();
      for (const socket of sshSockets.clients) socket.terminate();
      await new Promise<void>(resolve => sshSockets.close(() => resolve()));
      collabEngine.getTerminalAuthStore().clear();
      collabEngine.getBrowserControlStore().clear();
      automationEngine.stop();
      await collabEngine.stopTaskDelivery();
      notificationService.dispose();
      unsubscribeBus();
      if (watcher) await watcher.stop();
      workspaceWatcher.close();
      wsHub.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        previewServer.close(() => resolve());
        previewServer.closeAllConnections?.();
      });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await agentHistory.close();
      await imGatewayManager.closeOutbox();
      if (dbPath !== ":memory:") {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // best-effort WAL truncation before close
        }
      }
      db.close();
    },
  };
}
