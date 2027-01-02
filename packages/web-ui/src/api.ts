import type { ReorderDirection, SideChat, SideChatAction } from "@haoagent/shared";
import { i18n, readLanguagePref, resolveLocale, type LanguagePref } from "./i18n/index.js";
import { localizeDaemonError } from "./i18n/daemon-compat.js";
import { tr } from "./i18n/tr.js";
import type {
  AgentHistoryList,
  AgentHistoryLocation,
  AgentHistoryScan,
  AgentHistoryScope,
  AgentHistoryTranscript,
  ExternalAgentName,
  CreateRemoteHostInput,
  RemoteBrowseResult,
  RemoteHost,
  RemoteHostConnectionState,
  RemoteHostSummary,
  SshConfigHost,
  SshPtyLeaseRecord,
  UpdateRemoteHostInput,
  AiAccountProvider,
  AiAccountsSnapshot,
  AppSettings,
  ApprovalRecord,
  AttachmentRecord,
  AutomationRecord,
  AutomationRunRecord,
  BootStatusResponse,
  BotConfig,
  BotFileNode,
  ChannelRecord,
  CheckpointSummary,
  ComposerSuggestion,
  CheckpointPreview,
  RecoveryRecord,
  ClaudeContextUsage,
  CreateAutomationInput,
  CreateBotInput,
  CreateBotSessionInput,
  ApprovalPolicy,
  CreateChannelInput,
  CreateGlobalMcpInput,
  CreateWorkItemInput,
  DiscoveredMcpServersResponse,
  ForgetMemoryResult,
  GlobalMcpServerRecord,
  HubMcpToolsResponse,
  HookEventName,
  HookExecutionLogEntry,
  HookAuditEntry,
  StoredHookRule,
  HooksListResponse,
  FeishuChatSummary,
  ImChannelMappingRecord,
  ImGatewayPlatformStatus,
  ImGatewayOutboxStatus,
  ImPlatform,
  PlanDefinition,
  PlanWeaveStatusResponse,
  RearviewPublicEntry,
  ResolvedReferenceCard,
  SkillCandidateRecord,
  ThreadBriefRecord,
  UserHookRule,
  ChromeRelayStatus,
  FormationSpec,
  GitCommitEntry,
  GitCompareResult,
  GitHostLoginEvent,
  GitHostLoginMode,
  GitHostsStatusResponse,
  GitHostStatus,
  GitRefList,
  GitWorkspace,
  GitHubIssueAction,
  GitHubPullAction,
  GitHubIssueDetail,
  GitHubIssuesListResponse,
  CodeHostIssueDetail,
  CodeHostIssuesListResponse,
  CodeHostProviderId,
  GitHubMergeMethod,
  GitHubPullView,
  ProjectRecord,
  ProjectRun,
  ProjectRunRequest,
  LocalSkillsResponse,
  MemoryBackupPayload,
  MemoryCandidate,
  MemoryCategory,
  MemoryExperience,
  MemoryFact,
  MemoryImportPreview,
  MemoryImportResult,
  MemoryItem,
  MemoryPrivacyAuditEntry,
  MemoryPrivacyGrant,
  MemorySnapshotResponse,
  MemoryVaultStatus,
  MessageRecord,
  MessageRevisionRecord,
  MessageHit,
  MessageSearch,
  NotificationRecord,
  OfferRecord,
  QueuedMessageRecord,
  GroupReplyInput,
  ReviseMessageInput,
  ReviseMessageResult,
  RuntimeHealthInfo,
  RuntimeType,
  SteeringTimelineBlock,
  SystemInfoResponse,
  TerminalAccessAuditEntry,
  TerminalBotOperationResult,
  TerminalControlOwner,
  TerminalDescriptor,
  TerminalGrantRecord,
  TerminalPermissionSet,
  ToolOutputSnapshot,
  UpdateAppSettingsInput,
  UpdateAutomationInput,
  UpdateBotInput,
  UpdateChannelInput,
  UpdateGlobalMcpInput,
  UpdateSessionConfigInput,
  UpdateWorkItemInput,
  WorkItemComment,
  WorkItemRecord,
  WsServerEnvelope,
  WorkspaceFileListResponse,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResponse,
  WorkspacePathsExistResponse,
} from "@haoagent/shared";

const DEFAULT_API_BASE =
  (typeof window !== "undefined" && (window as unknown as { __HAOAGENT_API__?: string }).__HAOAGENT_API__) ||
  "http://127.0.0.1:18790";

export function getApiBase(): string {
  return DEFAULT_API_BASE.replace(/\/+$/, "");
}

export type DocumentFormat = "pdf" | "docx" | "pptx" | "xlsx" | "xls";
export type FileTreeScope = { kind: "bots" | "channels"; id: string; workspace?: boolean };
export type FileTreeAction = "create-file" | "create-folder" | "duplicate" | "rename" | "delete" | "move";
export type FileTreeBatchAction = "duplicate" | "delete" | "move";
export type FileTreeMoveConflictStrategy = "error" | "rename" | "overwrite";
export interface FileTreeBatchItemResult {
  path: string;
  destination?: string;
  ok: boolean;
  error?: string;
  errorCode?: string;
}
export interface FileTreeBatchResult {
  results: FileTreeBatchItemResult[];
  succeeded: number;
  failed: number;
}

interface AgentHistoryFilters {
  scope: AgentHistoryScope;
  worktreePath?: string;
  query?: string;
  agent?: ExternalAgentName;
  restorable?: boolean;
  linked?: boolean;
}

export function getChannelFileRawUrl(channelId: string, relPath: string, scope?: "workspace" | "group"): string {
  const scopeParam = scope ? `&scope=${scope}` : "";
  return `${getApiBase()}/api/v1/channels/${encodeURIComponent(channelId)}/file/raw?path=${encodeURIComponent(relPath)}${scopeParam}`;
}

/** Streaming remote-file download endpoint; the desktop main process attaches the capability token. */
export function getChannelFileDownloadUrl(channelId: string, relPath: string): string {
  return `${getApiBase()}/api/v1/channels/${encodeURIComponent(channelId)}/file/download?path=${encodeURIComponent(relPath)}`;
}

export interface DownloadRemoteFileResult {
  saved: boolean;
  canceled?: boolean;
  path?: string;
}

export function downloadRemoteFileBridge(): ((request: { url: string; defaultName: string }) => Promise<DownloadRemoteFileResult>) | undefined {
  return (typeof window !== "undefined"
    ? (window as unknown as {
        __HAOAGENT_DOWNLOAD_REMOTE_FILE__?: (request: { url: string; defaultName: string }) => Promise<DownloadRemoteFileResult>;
      }).__HAOAGENT_DOWNLOAD_REMOTE_FILE__
    : undefined);
}

export function getBotFileRawUrl(botId: string, relPath: string): string {
  return `${getApiBase()}/api/v1/bots/${encodeURIComponent(botId)}/file/raw?path=${encodeURIComponent(relPath)}`;
}

export function resolveApiUrl(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return `${getApiBase()}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`;
}

export interface AntigravitySubagentStep {
  stepIndex?: number;
  toolName: string;
  summary?: string;
  status: "running" | "completed" | "error";
  durationMs?: number;
  thinking?: string;
}

export interface AntigravitySubagentTrace {
  available: boolean;
  reason?:
    | "invalid_conversation_id"
    | "path_out_of_bounds"
    | "transcript_not_found"
    | "read_error";
  conversationId: string;
  status: "running" | "completed" | "error" | "unknown";
  model?: string;
  steps: AntigravitySubagentStep[];
  thinkingSummary?: string;
  finalMessage?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  };
  updatedAt?: string;
  stepCount: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly params?: Record<string, string | number>
  ) {
    super(message);
  }
}

export function resolveApiErrorMessage(
  data: { code?: string; params?: Record<string, string | number>; error?: string },
  status: number
): string {
  if (data.code && i18n.isInitialized) {
    const key = `errors:${data.code}`;
    if (i18n.exists(key)) {
      const result = (i18n.t as unknown as (k: string, opts?: Record<string, string | number>) => unknown)(
        key,
        data.params
      );
      if (typeof result === "string" && result) return result;
    }
  }
  return localizeDaemonError(data.error) || `HTTP ${status}`;
}

export async function syncUiLocaleToDaemon(pref: LanguagePref): Promise<void> {
  try {
    await fetch(`${getApiBase()}/api/v1/settings`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-HaoAgent-Locale": resolveLocale(pref),
      },
      body: JSON.stringify({ uiLocale: pref }),
    });
  } catch {
    // Offline/startup race — localStorage stays authoritative on the client.
  }
}

export async function sshControlAccess() {
  if (typeof window === "undefined" || window.__HAOAGENT_WINDOW__?.channelId ||
      !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(getApiBase()))
    return null;
  return await window.__HAOAGENT_TERMINAL__?.sshControl?.() ?? null;
}

export function isDetachedChannelFileRead(pathname: string): boolean {
  const channelId = typeof window !== "undefined" ? window.__HAOAGENT_WINDOW__?.channelId : undefined;
  if (!channelId) return false;
  const route = /^\/api\/v1\/channels\/([^/]+)\/(?:files|file|file\/raw)$/.exec(pathname);
  return route?.[1] === encodeURIComponent(channelId);
}

export function parseSseDataEvents(buffer: string): { events: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: string[] = [];
  for (const block of blocks) {
    const dataLines = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length > 0) {
      events.push(dataLines.join("\n"));
    }
  }
  return { events, rest };
}

export function requiresSshControl(path: string): boolean {
  return /^\/api\/v1\/(?:remote-hosts(?:\/|$)|projects(?:\?|$|\/[^/]+\/(?:git|agent-history|pinned-refs)(?:\/|$|\?))|agent-history\/|bots\/[^/]+\/sessions$|channels\/[^/]+\/(?:files(?:\/(?:list|search))?|file|file\/raw|file-action|file-upload|git(?:\/|$|\?))(?:\?|$)|channels\/[^/]+\/git\/|terminals\/|approvals\/[^/]+\/decide$|offers(?:\?|$|\/[^/]+\/decide$)|hooks(?:\/|$|\?)|skill-candidates(?:\/|$|\?)|thread-briefs\/|plan-weave(?:\/|$|\?)|mcp\/oauth(?:\/|$|\?)|im-gateways(?:\/|$|\?)|chrome-relay(?:\/|$|\?)|references(?:\/|$|\?)|rearview(?:\/|$|\?)|swarm(?:\/|$|\?)|settings(?:\?|$))/.test(path);
}

export interface ApiRequestOptions {
  signal?: AbortSignal;
  /** Per-request timeout in ms. Pass 0 to disable timeout for long operations. */
  timeoutMs?: number;
}

export const DEFAULT_API_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_LONG_API_REQUEST_TIMEOUT_MS = 5 * 60_000;

function resolveDefaultApiRequestTimeout(pathname: string): number {
  if (
    /^\/api\/v1\/runtimes\/[^/]+\/(?:install|update|login)$/.test(pathname) ||
    pathname === "/api/v1/runtimes/dsh/open-desktop-updater" ||
    pathname.startsWith("/api/v1/remote-hosts/") ||
    pathname.startsWith("/api/v1/agent-history/") ||
    pathname.startsWith("/api/v1/swarm/") ||
    pathname === "/api/v1/github-issue" ||
    pathname === "/api/v1/usage/scan" ||
    pathname === "/api/v1/ai-accounts/quota/refresh" ||
    /\/ai-accounts\/[^/]+\/quota$/.test(pathname) ||
    /\/(?:upload|file-upload)$/.test(pathname) ||
    /\/(?:git|github|code-host)(?:\/|$)/.test(pathname) ||
    /\/(?:checkpoints|side-chats|review-guide)(?:\/|$)/.test(pathname)
  ) {
    return DEFAULT_LONG_API_REQUEST_TIMEOUT_MS;
  }
  return DEFAULT_API_REQUEST_TIMEOUT_MS;
}

function combineRequestSignals(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number
): { signal?: AbortSignal; timeoutPromise?: Promise<never>; didTimeout: () => boolean; cleanup: () => void } {
  const effectiveTimeout = timeoutMs > 0 ? timeoutMs : 0;
  if (!callerSignal && effectiveTimeout === 0) {
    return { signal: undefined, didTimeout: () => false, cleanup: () => {} };
  }
  if (effectiveTimeout === 0 && callerSignal) {
    return { signal: callerSignal, didTimeout: () => false, cleanup: () => {} };
  }
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, didTimeout: () => false, cleanup: () => {} };
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timer = null;
      timedOut = true;
      const err = new Error(`Request timed out after ${effectiveTimeout}ms`);
      err.name = "TimeoutError";
      controller.abort(err);
      reject(err);
    }, effectiveTimeout);
  });
  return {
    signal: controller.signal,
    timeoutPromise,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}

async function request<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const control = requiresSshControl(path) ? await sshControlAccess() : null;
  const resolvedLocale = resolveLocale(readLanguagePref());
  const pathname = path.split("?")[0]!;
  const detachedSshRequest = typeof window !== "undefined" && window.__HAOAGENT_WINDOW__?.channelId &&
    (/^\/api\/v1\/remote-hosts(?:\/|$)/.test(pathname) ||
      ((!init?.method || init.method.toUpperCase() === "GET") && isDetachedChannelFileRead(pathname)));
  const timeoutMs = init?.timeoutMs ?? resolveDefaultApiRequestTimeout(pathname);
  const combined = combineRequestSignals(init?.signal, timeoutMs);
  let res: Response;
  try {
    const fetchPromise = fetch(`${getApiBase()}${path}`, {
      ...init,
      ...(combined.signal ? { signal: combined.signal } : {}),
      ...(control || detachedSshRequest ? { redirect: "error" } : {}),
      headers: {
        "Content-Type": "application/json",
        "X-HaoAgent-Locale": resolvedLocale,
        ...(control ? { Authorization: "Bearer " + control } : {}),
        ...(init?.headers ?? {}),
      },
    });
    res = await (combined.timeoutPromise
      ? Promise.race([fetchPromise, combined.timeoutPromise])
      : fetchPromise);
    const bodyPromise = res.json();
    const data = (await (combined.timeoutPromise
      ? Promise.race([bodyPromise, combined.timeoutPromise])
      : bodyPromise)) as T & {
      error?: string;
      code?: string;
      params?: Record<string, string | number>;
    };
    if (!res.ok) {
      throw new ApiError(res.status, resolveApiErrorMessage(data, res.status), data.code, data.params);
    }
    return data;
  } catch (err) {
    if (combined.didTimeout()) {
      throw new ApiError(
        408,
        resolveApiErrorMessage(
          { code: "server.requestTimeout", params: { timeoutMs } },
          408
        ),
        "server.requestTimeout",
        { timeoutMs }
      );
    }
    throw err;
  } finally {
    combined.cleanup();
  }
}

export interface BotFileEntry {
  name: string;
  type: "file" | "dir";
}

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  /** Structured locale key for the final actionable diagnostic line (if any). */
  failureHintCode?: string;
  failureHintParams?: Record<string, string | number>;
  runtime: RuntimeHealthInfo;
}

export type RuntimeLoginMode = "link" | "device" | "terminal";
export type RuntimeLoginStatus = "waiting" | "success" | "failed" | "cancelled";

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
  messageCode?: string;
  messageParams?: Record<string, string | number>;
  /** Structured locale key for the runtime's login title (e.g. `runtime.login.titleClaude`). */
  titleCode?: string;
  mode?: RuntimeLoginMode;
  sessionId?: string;
  status?: RuntimeLoginStatus;
  loginUrl?: string;
  userCode?: string;
  output?: string;
}

export const api = {
  listRemoteHosts: () => request<{ hosts: RemoteHostSummary[] }>("/api/v1/remote-hosts"),
  uploadRemoteHostFiles: (hostId: string, dir: string | undefined, files: Array<{ name: string; dataBase64: string }>) =>
    request<{ dir: string; paths: string[] }>(`/api/v1/remote-hosts/${encodeURIComponent(hostId)}/upload`, {
      method: "POST",
      body: JSON.stringify({ ...(dir ? { dir } : {}), files }),
    }),
  listWslDistros: (refresh = false) =>
    request<{ supported: boolean; distros: import("@haoagent/shared").WslDistroInfo[] }>(
      `/api/v1/remote-hosts/wsl-distros${refresh ? "?refresh=1" : ""}`
    ),
  syncWslHosts: () =>
    request<{ supported: boolean; distros: import("@haoagent/shared").WslDistroInfo[]; hosts: RemoteHostSummary[] }>(
      "/api/v1/remote-hosts/wsl-sync",
      { method: "POST" }
    ),
  listSshConfigHosts: () => request<{ hosts: SshConfigHost[] }>("/api/v1/remote-hosts/ssh-config-hosts"),
  createRemoteHost: (input: CreateRemoteHostInput) => request<{ host: RemoteHost }>("/api/v1/remote-hosts", {
    method: "POST", body: JSON.stringify(input),
  }),
  updateRemoteHost: (id: string, input: UpdateRemoteHostInput) =>
    request<{ host: RemoteHost }>("/api/v1/remote-hosts/" + encodeURIComponent(id), { method: "PATCH", body: JSON.stringify(input) }),
  deleteRemoteHost: (id: string) =>
    request<{ removed: boolean }>("/api/v1/remote-hosts/" + encodeURIComponent(id), { method: "DELETE" }),
  connectRemoteHost: (id: string, mode?: "background" | "demand") =>
    request<{ state: RemoteHostConnectionState }>(
      "/api/v1/remote-hosts/" + encodeURIComponent(id) + "/connect" + (mode ? `?mode=${mode}` : ""),
      { method: "POST" },
    ),
  disconnectRemoteHost: (id: string) =>
    request<{ state: RemoteHostConnectionState }>("/api/v1/remote-hosts/" + encodeURIComponent(id) + "/disconnect", { method: "POST" }),
  githubIssue: (input: GitHubIssueAction) =>
    request<{ item: WorkItemRecord; duplicate: boolean }>("/api/v1/github-issue", {
      method: "POST", body: JSON.stringify(input),
    }),
  githubPull: (channelId: string, input: GitHubPullAction) =>
    request<GitHubPullView>(`/api/v1/channels/${encodeURIComponent(channelId)}/github-pull`, {
      method: "POST", body: JSON.stringify(input),
    }),
  githubCheckLog: (channelId: string, repo: string, params: { jobId?: string; runId?: string }) => {
    const qs = new URLSearchParams({ repo });
    if (params.jobId) qs.set("jobId", params.jobId);
    if (params.runId) qs.set("runId", params.runId);
    return request<{ log: string; truncated: boolean }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/github/check-log?${qs.toString()}`
    );
  },
  githubMergePull: (channelId: string, repo: string, number: number, method: GitHubMergeMethod) =>
    request<{ ok: boolean; output: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/github/pull/merge`,
      { method: "POST", body: JSON.stringify({ repo, number, method }) }
    ),
  githubCommentPull: (channelId: string, repo: string, number: number, body: string) =>
    request<{ ok: boolean; output: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/github/pull/comment`,
      { method: "POST", body: JSON.stringify({ repo, number, body }) }
    ),
  /** Provider-agnostic PR merge/comment; `prUrl` decides the provider (github.com or gitee.com). */
  codeHostMergePull: (channelId: string, prUrl: string, method: GitHubMergeMethod) =>
    request<{ ok: boolean; output: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/code-host/pull/merge`,
      { method: "POST", body: JSON.stringify({ url: prUrl, method }) }
    ),
  codeHostCommentPull: (channelId: string, prUrl: string, body: string) =>
    request<{ ok: boolean; output: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/code-host/pull/comment`,
      { method: "POST", body: JSON.stringify({ url: prUrl, body }) }
    ),
  saveGiteeCredential: (token: string) =>
    request<GitHostStatus>("/api/v1/code-hosts/gitee/credential", {
      method: "PUT", body: JSON.stringify({ token }),
    }),
  deleteGiteeCredential: () =>
    request<GitHostStatus>("/api/v1/code-hosts/gitee/credential", { method: "DELETE" }),
  githubListIssues: (
    channelId: string,
    repo: string,
    opts?: { state?: "OPEN" | "CLOSED" | "ALL" | "PROGRESSING" | "REJECTED"; q?: string; label?: string; limit?: number; provider?: CodeHostProviderId }
  ) => {
    const qs = new URLSearchParams({ repo });
    if (opts?.state) qs.set("state", opts.state);
    if (opts?.q) qs.set("q", opts.q);
    if (opts?.label) qs.set("label", opts.label);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    if (opts?.provider) qs.set("provider", opts.provider);
    const segment = opts?.provider && opts.provider !== "github" ? "code-host" : "github";
    return request<CodeHostIssuesListResponse & GitHubIssuesListResponse>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/${segment}/issues?${qs.toString()}`
    );
  },
  githubGetIssue: (channelId: string, repo: string, key: string | number, provider?: CodeHostProviderId) => {
    const qs = new URLSearchParams({ repo: String(repo) });
    if (provider) qs.set("provider", provider);
    const segment = provider && provider !== "github" ? "code-host" : "github";
    return request<CodeHostIssueDetail & GitHubIssueDetail>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/${segment}/issues/${encodeURIComponent(String(key))}?${qs.toString()}`
    );
  },
  checkpoints: (channelId: string, turnId: string, signal: AbortSignal) =>
    request<{ checkpoints: CheckpointSummary[] }>(`/api/v1/channels/${encodeURIComponent(channelId)}/checkpoints?turn=${encodeURIComponent(turnId)}`, { signal }),
  recoverCheckpoint: (channelId: string, id: string, action: "restore" | "undo", confirmation: string, previewVersion: string) =>
    request<{ record: RecoveryRecord }>(`/api/v1/channels/${encodeURIComponent(channelId)}/checkpoints/${encodeURIComponent(id)}`, {
      method: "POST", headers: { Authorization: "Confirm-Checkpoint" }, body: JSON.stringify({ action, confirmation, previewVersion }),
    }),
  checkpointPreview: (channelId: string, id: string, signal: AbortSignal) =>
    request<CheckpointPreview>(`/api/v1/channels/${encodeURIComponent(channelId)}/checkpoints/${encodeURIComponent(id)}`, { signal }),
  projectRuns: () => request<{ runs: ProjectRun[] }>("/api/v1/project-runs"),
  updateProjectRun: (input: ProjectRunRequest) => request<{ run: ProjectRun }>("/api/v1/project-runs", {
    method: "POST", body: JSON.stringify(input),
  }),
  addProject: (root: string, hostId?: string, createIfMissing?: boolean) => request<{ project: ProjectRecord }>("/api/v1/projects", {
    method: "POST", body: JSON.stringify(hostId ? { root, hostId, ...(createIfMissing ? { createIfMissing: true } : {}) } : { root }),
  }),
  listProjects: () => request<{ projects: ProjectRecord[] }>("/api/v1/projects"),
  browseRemoteHost: (hostId: string, dir = "") =>
    request<RemoteBrowseResult>(
      `/api/v1/remote-hosts/${encodeURIComponent(hostId)}/browse?path=${encodeURIComponent(dir)}`
    ),
  mkdirRemoteHost: (hostId: string, parentDir: string, name: string) =>
    request<{ path: string }>(
      `/api/v1/remote-hosts/${encodeURIComponent(hostId)}/mkdir`,
      { method: "POST", body: JSON.stringify({ parentDir, name }) }
    ),
  gitCloneRemoteHost: (hostId: string, parentDir: string, url: string, name?: string) =>
    request<{ path: string; name: string }>(
      `/api/v1/remote-hosts/${encodeURIComponent(hostId)}/git-clone`,
      { method: "POST", body: JSON.stringify({ parentDir, url, ...(name?.trim() ? { name: name.trim() } : {}) }) }
    ),
  listRemoteHostRuntimes: (hostId: string) =>
    request<{
      runtimes: RuntimeHealthInfo[];
      capabilities: { platform: "linux" | "darwin" | "unknown"; hasGit: boolean; hasTmux: boolean; hasNode: boolean };
    }>(`/api/v1/remote-hosts/${encodeURIComponent(hostId)}/runtimes`),
  listRemoteHostLeases: (hostId: string) =>
    request<{ leases: SshPtyLeaseRecord[] }>(
      `/api/v1/remote-hosts/${encodeURIComponent(hostId)}/leases`
    ),
  terminateRemoteHostLease: (hostId: string, leaseId: string) =>
    request<{ removed: boolean }>(
      `/api/v1/remote-hosts/${encodeURIComponent(hostId)}/leases/${encodeURIComponent(leaseId)}`,
      { method: "DELETE" }
    ),
  updateProject: ({ id, name, preferences }: ProjectRecord) => request<{ project: ProjectRecord }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
    method: "PATCH", body: JSON.stringify({ name, preferences }),
  }),
  listAgentHistory: (projectId: string, filters: AgentHistoryFilters, signal: AbortSignal, cursor?: string) => {
    const params = new URLSearchParams({ scope: filters.scope });
    if (filters.worktreePath) params.set("worktreePath", filters.worktreePath);
    if (filters.query) params.set("query", filters.query);
    if (filters.agent) params.set("agent", filters.agent);
    if (filters.restorable) params.set("restorable", "1");
    if (filters.linked) params.set("linked", "1");
    if (cursor) params.set("cursor", cursor);
    return request<AgentHistoryList>(`/api/v1/projects/${encodeURIComponent(projectId)}/agent-history?${params}`, { signal });
  },
  scanAgentHistory: (projectId: string, input: Pick<AgentHistoryFilters, "scope" | "worktreePath">, signal: AbortSignal) =>
    request<{ scan: AgentHistoryScan }>(`/api/v1/projects/${encodeURIComponent(projectId)}/agent-history/scan`, {
      method: "POST", body: JSON.stringify(input), signal,
    }),
  agentHistoryMessages: (sessionId: string, signal: AbortSignal, before?: number, location?: AgentHistoryLocation) => {
    const params = new URLSearchParams({ limit: "40" });
    if (before !== undefined) params.set("before", String(before));
    if (location) {
      params.set("projectId", location.projectId);
      if (location.scope) params.set("scope", location.scope);
      if (location.worktreePath) params.set("worktreePath", location.worktreePath);
    }
    return request<AgentHistoryTranscript>(`/api/v1/agent-history/${encodeURIComponent(sessionId)}/messages?${params}`, { signal });
  },
  restoreAgentHistory: (sessionId: string, input: { projectId: string; botId: string; worktreePath?: string }, signal: AbortSignal) =>
    request<{ channel: ChannelRecord }>(`/api/v1/agent-history/${encodeURIComponent(sessionId)}/restore`, {
      method: "POST", body: JSON.stringify(input), signal,
    }),
  clearAgentHistoryCache: (sessionId: string, signal: AbortSignal, { projectId, scope, worktreePath }: AgentHistoryLocation) => {
    const params = new URLSearchParams({ projectId });
    if (scope) params.set("scope", scope);
    if (worktreePath) params.set("worktreePath", worktreePath);
    return request<unknown>(`/api/v1/agent-history/cache/${encodeURIComponent(sessionId)}?${params}`, { method: "DELETE", signal });
  },
  searchMessages: (input: MessageSearch, signal: AbortSignal) => request<{ hits: MessageHit[]; more: boolean }>("/api/v1/messages/search", {
    method: "POST", body: JSON.stringify(input), signal,
  }),
  messageContext: (channelId: string, messageId: string) => request<{ messages: MessageRecord[] }>(
    `/api/v1/channels/${encodeURIComponent(channelId)}/messages?around=${encodeURIComponent(messageId)}`),
  removeProject: (id: string) => request<{ deleted: boolean }>(`/api/v1/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),
  reorderProject: (id: string, direction: ReorderDirection) =>
    request<{ projects: ProjectRecord[] }>("/api/v1/projects/reorder", {
      method: "POST",
      body: JSON.stringify({ id, direction }),
    }),
  setProjectsOrder: (ids: string[]) =>
    request<{ projects: ProjectRecord[] }>("/api/v1/projects/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }),
  gitWorkspace: (scope: "channels" | "projects" | "bots", id: string) =>
    request<GitWorkspace>(`/api/v1/${scope}/${encodeURIComponent(id)}/git`),
  addRemoteWorktree: (projectId: string, branch: string) =>
    request<{ worktree: { path: string; branch: string } }>(`/api/v1/projects/${encodeURIComponent(projectId)}/git/worktrees/add`, {
      method: "POST", body: JSON.stringify({ branch }),
    }),
  removeWorktree: (projectId: string, path: string, missing: boolean) =>
    request<{ removed: boolean }>(`/api/v1/projects/${encodeURIComponent(projectId)}/git/worktrees/remove`, {
      method: "POST", body: JSON.stringify({ path, missing }),
    }),
  gitDiff: (
    channelId: string,
    file: string,
    options?: { section?: "all" | "staged" | "unstaged"; base?: string; commit?: string }
  ) => {
    const params = new URLSearchParams();
    if (file) params.set("path", file);
    if (options?.section) params.set("section", options.section);
    if (options?.base) params.set("base", options.base);
    if (options?.commit) params.set("commit", options.commit);
    return request<{ diff: string }>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/diff?${params.toString()}`);
  },
  gitFileContent: (channelId: string, file: string, ref = "HEAD") => {
    const params = new URLSearchParams({ path: file, ref });
    return request<{ content: string; missing: boolean }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/git/file-content?${params.toString()}`,
    );
  },
  gitBlame: (channelId: string, file: string) => {
    const params = new URLSearchParams({ path: file });
    return request<{ rows: Array<{ line: number; oid: string; author: string; authorTime?: string; summary: string }>; head?: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/git/blame?${params.toString()}`,
    );
  },
  gitStage: (channelId: string, paths?: string[]) =>
    request<GitWorkspace>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/stage`, {
      method: "POST", body: JSON.stringify(paths ? { paths } : {}),
    }),
  gitUnstage: (channelId: string, paths?: string[]) =>
    request<GitWorkspace>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/unstage`, {
      method: "POST", body: JSON.stringify(paths ? { paths } : {}),
    }),
  gitDiscard: (channelId: string, paths?: string[]) =>
    request<GitWorkspace>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/discard`, {
      method: "POST", body: JSON.stringify(paths ? { paths } : {}),
    }),
  gitCommit: (channelId: string, input: { message: string; stageAll?: boolean; amend?: boolean; push?: boolean }) =>
    request<{ hash: string; pushed: boolean; pushError?: string; workspace: GitWorkspace }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/git/commit`,
      { method: "POST", body: JSON.stringify(input) }
    ),
  gitSync: (channelId: string, action: "push" | "pull" | "fetch") =>
    request<{ output: string; workspace: GitWorkspace }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/git/sync`,
      { method: "POST", body: JSON.stringify({ action }) }
    ),
  gitRefs: (channelId: string) =>
    request<GitRefList>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/refs`),
  gitCompare: (channelId: string, base: string) =>
    request<GitCompareResult>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/compare?base=${encodeURIComponent(base)}`),
  gitLog: (channelId: string, limit = 50) =>
    request<{ commits: GitCommitEntry[] }>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/log?limit=${limit}`),
  gitSuggestMessage: (channelId: string) =>
    request<{ message: string }>(`/api/v1/channels/${encodeURIComponent(channelId)}/git/suggest-message`, {
      method: "POST", body: JSON.stringify({}),
    }),
  sideChats: (parent: string) =>
    request<{ chats: SideChat[] }>(`/api/v1/channels/${encodeURIComponent(parent)}/side-chats`),
  sideChat: (parent: string, input: SideChatAction, signal?: AbortSignal) =>
    request<{ chat: SideChat }>(`/api/v1/channels/${encodeURIComponent(parent)}/side-chats`, {
      method: "POST", signal, body: JSON.stringify(input), headers: { "X-Haoagent-Review": "confirm" },
    }),
  reviewGuide: (channelId: string, files: { path: string; lines: string[] }[], signal: AbortSignal) =>
    request<{ steps: { file: number; row: number; question: string }[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/review-guide`, {
        method: "POST", signal, headers: { "X-Haoagent-Review": "confirm" }, body: JSON.stringify({ files }),
      }),
  composerSuggestions: (channelId: string, signal: AbortSignal) =>
    request<{ suggestions: ComposerSuggestion[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/composer-suggestions`, {
        method: "POST", signal, body: JSON.stringify({}),
      }),
  composerEnhance: (channelId: string, draft: string, signal: AbortSignal) =>
    request<{ text: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/composer-enhance`, {
        method: "POST", signal, body: JSON.stringify({ draft }),
      }),
  translateThought: (provider: "bing" | "google", target: string, text: string, signal: AbortSignal) =>
    request<{ text: string }>("/api/v1/thought-translation", {
      method: "POST", body: JSON.stringify({ provider, target, text }), signal,
    }),
  usage: (params: URLSearchParams) => request<import("@haoagent/shared").UsageResponse>(`/api/v1/usage?${params}`),
  usageExternalStatus: () =>
    request<import("@haoagent/shared").ExternalUsageScanStatus>("/api/v1/usage/external/status"),
  scanExternalUsage: () =>
    request<import("@haoagent/shared").ExternalUsageScanStatus>("/api/v1/usage/scan", {
      method: "POST",
    }),
  getChannelStats: (channelId: string) =>
    request<{ stats: import("@haoagent/shared").ChannelSessionStats }>(`/api/v1/channels/${encodeURIComponent(channelId)}/stats`),
  usageMilestones: () => request<import("@haoagent/shared").TokenMilestonesResponse>("/api/v1/usage/milestones"),
  celebrateTokenMilestone: (milestoneId: import("@haoagent/shared").TokenMilestoneId) =>
    request<{ celebratedId: import("@haoagent/shared").TokenMilestoneId }>("/api/v1/usage/milestones/celebrate", {
      method: "POST",
      body: JSON.stringify({ milestoneId }),
    }),
  getSystemInfo: (options?: ApiRequestOptions) => request<SystemInfoResponse>("/api/v1/system/info", options),
  getSystemPorts: (forceRefresh = false) =>
    request<import("@haoagent/shared").ListeningPortsResponse>(
      `/api/v1/system/ports${forceRefresh ? "?refresh=1" : ""}`
    ),
  getSystemMetrics: (forceRefresh = false) =>
    request<import("@haoagent/shared").SystemMetricsSnapshot>(
      `/api/v1/system/metrics${forceRefresh ? "?refresh=1" : ""}`
    ),
  getBootStatus: () => request<BootStatusResponse>("/api/v1/boot/status"),
  updateSettings: (patch: UpdateAppSettingsInput) =>
    request<{ settings: AppSettings }>("/api/v1/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  getRuntimesHealth: (forceRefresh = false, types?: RuntimeType[]) => {
    const params = new URLSearchParams();
    if (forceRefresh) params.set("refresh", "1");
    if (types && types.length > 0) {
      params.set(types.length === 1 ? "type" : "types", types.join(","));
    }
    const qs = params.toString();
    return request<{ runtimes: RuntimeHealthInfo[] }>(
      `/api/v1/runtimes/health${qs ? `?${qs}` : ""}`
    );
  },
  getAntigravitySubagentTrace: async (
    conversationId: string,
    logUri?: string
  ): Promise<AntigravitySubagentTrace> => {
    const query = logUri ? `?logUri=${encodeURIComponent(logUri)}` : "";
    try {
      return await request<AntigravitySubagentTrace>(
        `/api/v1/runtimes/antigravity/subagents/${encodeURIComponent(conversationId)}/trace${query}`
      );
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 403 || error.status === 404)) {
        return {
          available: false,
          reason:
            error.status === 400
              ? "invalid_conversation_id"
              : error.status === 403
                ? "path_out_of_bounds"
                : "transcript_not_found",
          conversationId,
          status: "unknown",
          steps: [],
          stepCount: 0,
        };
      }
      throw error;
    }
  },
  installRuntime: (type: RuntimeType) =>
    request<RuntimeInstallResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/install`, {
      method: "POST",
    }),
  updateRuntime: (type: RuntimeType) =>
    request<RuntimeInstallResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/update`, {
      method: "POST",
    }),
  openDshDesktopUpdate: () =>
    request<{
      ok: boolean;
      launched: boolean;
      path?: string;
      message: string;
      docsUrl: string;
    }>("/api/v1/runtimes/dsh/open-desktop-updater", { method: "POST" }),
  loginRuntime: (type: RuntimeType, mode?: RuntimeLoginMode) =>
    request<RuntimeLoginResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/login`, {
      method: "POST",
      body: JSON.stringify(mode ? { mode } : {}),
    }),
  getRuntimeLoginStatus: (type: RuntimeType) =>
    request<{ login: RuntimeLoginResult | null }>(
      `/api/v1/runtimes/${encodeURIComponent(type)}/login/status`
    ),
  cancelRuntimeLogin: (type: RuntimeType) =>
    request<{ ok: boolean; cancelled: boolean }>(
      `/api/v1/runtimes/${encodeURIComponent(type)}/login/cancel`,
      { method: "POST" }
    ),

  getAiAccounts: (options?: { externalRefresh?: boolean }) =>
    request<AiAccountsSnapshot>(options?.externalRefresh ? "/api/v1/ai-accounts?refresh=external" : "/api/v1/ai-accounts"),
  refreshAllAiAccountsQuota: (force = false) =>
    request<AiAccountsSnapshot>("/api/v1/ai-accounts/quota/refresh", {
      method: "POST",
      body: JSON.stringify({ force }),
    }),
  refreshProviderQuota: (
    provider: AiAccountProvider,
    options?: { accountId?: string | null; force?: boolean }
  ) =>
    request<AiAccountsSnapshot>(`/api/v1/ai-accounts/${encodeURIComponent(provider)}/quota`, {
      method: "POST",
      body: JSON.stringify(options ?? { force: true }),
    }),

  listLocalSkills: () => request<LocalSkillsResponse>("/api/v1/skills"),
  readLocalSkillContent: (skillPath: string) =>
    request<{ path: string; content: string }>(
      `/api/v1/skills/content?path=${encodeURIComponent(skillPath)}`
    ),
  syncBotSkills: (botId: string) =>
    request<{ ok: boolean; report: { sourceCount: number; linked: number; cleaned: number } }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/skills/sync`,
      { method: "POST" }
    ),

  listDiscoveredMcpServers: () =>
    request<DiscoveredMcpServersResponse>("/api/v1/mcp-servers/discovered"),
  listMcpServers: (options?: ApiRequestOptions) => request<{ servers: GlobalMcpServerRecord[] }>("/api/v1/mcp-servers", options),
  listHubMcpTools: (locale?: "zh-CN" | "en-US", options?: ApiRequestOptions) => {
    const qs = locale ? `?locale=${encodeURIComponent(locale)}` : "";
    return request<HubMcpToolsResponse>(`/api/v1/hub-mcp/tools${qs}`, options);
  },
  createMcpServer: (input: CreateGlobalMcpInput) =>
    request<{ server: GlobalMcpServerRecord }>("/api/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateMcpServer: (id: string, patch: UpdateGlobalMcpInput) =>
    request<{ server: GlobalMcpServerRecord }>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMcpServer: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listBots: (options?: ApiRequestOptions) => request<{ bots: BotConfig[] }>("/api/v1/bots", options),
  createBot: (input: CreateBotInput) =>
    request<{ bot: BotConfig }>("/api/v1/bots", { method: "POST", body: JSON.stringify(input) }),
  updateBot: (botId: string, patch: UpdateBotInput) =>
    request<{ bot: BotConfig }>(`/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  updateBotWorkspace: (
    botId: string,
    input: { workspaceRoot: string; migrateFiles?: boolean; resetActiveSession?: boolean }
  ) =>
    request<{
      bot: BotConfig;
      oldWorkspace: string;
      newWorkspace: string;
      migration?: { copied: number; skipped: number; skippedDirs: string[] };
      sessionReset: boolean;
    }>(`/api/v1/bots/${encodeURIComponent(botId)}/workspace`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteBot: (botId: string) =>
    request<{ deleted: boolean }>(`/api/v1/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),
  reorderBot: (id: string, direction: ReorderDirection) =>
    request<{ bots: BotConfig[] }>("/api/v1/bots/reorder", {
      method: "POST",
      body: JSON.stringify({ id, direction }),
    }),
  setBotsOrder: (ids: string[]) =>
    request<{ bots: BotConfig[] }>("/api/v1/bots/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }),

  getBotMemory: (botId: string) =>
    request<{ botId: string; items: MemoryItem[]; raw: string }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory`
    ),
  saveBotMemoryRaw: (botId: string, markdown: string) =>
    request<{ ok: boolean; synced: number }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory/raw`,
      { method: "PUT", body: JSON.stringify({ markdown }) }
    ),
  forgetBotMemory: (botId: string, memoryId: string) =>
    request<ForgetMemoryResult>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory/${encodeURIComponent(memoryId)}`,
      { method: "DELETE" }
    ),

  // ── Unified Dual-Scope SQLite Memory API ──
  getMemorySnapshot: (scope = "user") =>
    request<MemorySnapshotResponse>(`/api/v1/memory?scope=${encodeURIComponent(scope)}`),
  saveMemoryFact: (input: {
    scope: string;
    text: string;
    category: MemoryCategory;
    importance?: number;
    source?: string;
    tags?: string[];
    isPrivate?: boolean;
    privateLabel?: string;
  }) =>
    request<{ fact: MemoryFact }>("/api/v1/memory/facts", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  editMemoryFact: (
    factId: string,
    input: { scope: string; text: string; category?: MemoryCategory; privateLabel?: string }
  ) =>
    request<{ fact: MemoryFact }>(`/api/v1/memory/facts/${encodeURIComponent(factId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  setMemoryFactPrivacy: (
    factId: string,
    input: { scope: string; isPrivate: boolean; privateLabel?: string }
  ) =>
    request<{ fact: MemoryFact }>(`/api/v1/memory/facts/${encodeURIComponent(factId)}/privacy`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  batchPrivatizeMemories: (input: { scope: string; factIds: string[] }) =>
    request<{ ok: boolean; count: number; facts: MemoryFact[] }>(
      "/api/v1/memory/facts/batch-privatize",
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  revealPrivateMemoryFact: (factId: string) =>
    request<{ id: string; privateLabel: string; category: MemoryCategory; text: string }>(
      `/api/v1/memory/facts/${encodeURIComponent(factId)}/reveal`,
      { method: "POST" }
    ),
  revealPrivateMemoryCandidate: (candidateId: string) =>
    request<{ id: string; privateLabel: string; category: MemoryCategory; text: string }>(
      `/api/v1/memory/candidates/${encodeURIComponent(candidateId)}/reveal`,
      { method: "POST" }
    ),
  getMemoryPrivacyGrants: (channelId: string, botId?: string) =>
    request<{ grants: MemoryPrivacyGrant[]; vaultStatus: MemoryVaultStatus }>(
      `/api/v1/memory/privacy/grants?channelId=${encodeURIComponent(channelId)}${
        botId ? `&botId=${encodeURIComponent(botId)}` : ""
      }`
    ),
  grantPrivateMemory: (input: {
    channelId: string;
    botId: string;
    factIds: string[];
    ttlMinutes?: number;
  }) =>
    request<{ grants: MemoryPrivacyGrant[] }>("/api/v1/memory/privacy/grants", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  revokePrivateMemoryGrants: (input: { channelId: string; botId?: string; factId?: string }) =>
    request<{ ok: boolean; revoked: number }>("/api/v1/memory/privacy/grants/revoke", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getMemoryPrivacyAudit: (limit = 50) =>
    request<{ entries: MemoryPrivacyAuditEntry[] }>(
      `/api/v1/memory/privacy/audit?limit=${encodeURIComponent(String(limit))}`
    ),
  updateMemoryFactQuality: (
    factId: string,
    input: {
      scope: string;
      source?: string;
      confidence?: number;
      importance?: number;
      proactive?: boolean;
      alwaysInject?: boolean;
      confirmed?: boolean;
    }
  ) =>
    request<{ fact: MemoryFact }>(
      `/api/v1/memory/facts/${encodeURIComponent(factId)}/quality`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      }
    ),
  deleteMemoryFact: (factId: string, scope = "user") =>
    request<{ deleted: boolean; fact: MemoryFact }>(
      `/api/v1/memory/facts/${encodeURIComponent(factId)}?scope=${encodeURIComponent(scope)}`,
      { method: "DELETE" }
    ),
  saveMemoryExperience: (input: {
    scope: string;
    id?: string;
    title: string;
    summary?: string;
    details: string[];
    existingFacts?: string[];
  }) =>
    request<{ experience: MemoryExperience }>("/api/v1/memory/experiences", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteMemoryExperience: (expId: string, scope = "user") =>
    request<{ deleted: boolean }>(
      `/api/v1/memory/experiences/${encodeURIComponent(expId)}?scope=${encodeURIComponent(scope)}`,
      { method: "DELETE" }
    ),
  createMemoryCandidate: (input: {
    scope: string;
    text: string;
    category: MemoryCategory;
    reason?: string;
    sourceTurn?: string;
  }) =>
    request<{ candidate: MemoryCandidate }>("/api/v1/memory/candidates", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  resolveMemoryCandidate: (
    candidateId: string,
    input: {
      scope: string;
      accept: boolean;
      editedText?: string;
      category?: MemoryCategory;
      asPrivate?: boolean;
      privateLabel?: string;
    }
  ) =>
    request<{ resolved: boolean; fact?: MemoryFact }>(
      `/api/v1/memory/candidates/${encodeURIComponent(candidateId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  deleteSelectedMemories: (input: {
    scope: string;
    factIds: string[];
    experienceIds: string[];
  }) =>
    request<{ ok: boolean; deletedFacts: number; deletedExperiences: number }>(
      "/api/v1/memory/delete-selected",
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  restoreMemoryEvent: (eventId: string, scope = "user") =>
    request<{ restored: boolean; fact: MemoryFact }>(
      `/api/v1/memory/history/${encodeURIComponent(eventId)}/restore`,
      {
        method: "POST",
        body: JSON.stringify({ scope }),
      }
    ),
  clearMemoryHistory: (scope = "user") =>
    request<{ ok: boolean; cleared: number }>(
      `/api/v1/memory/history?scope=${encodeURIComponent(scope)}`,
      { method: "DELETE" }
    ),
  clearMemoryScope: (scope = "user") =>
    request<{ ok: boolean }>(`/api/v1/memory?scope=${encodeURIComponent(scope)}`, {
      method: "DELETE",
    }),
  exportMemory: (scope = "user", format: "json" | "markdown" = "json", includePrivate = false) =>
    request<{ format: string; scope: string; data?: MemoryBackupPayload; markdown?: string }>(
      `/api/v1/memory/export?scope=${encodeURIComponent(scope)}&format=${format}${
        includePrivate ? "&includePrivate=1" : ""
      }`
    ),
  previewMemoryImport: (input: {
    scope: string;
    mode: "merge" | "replace";
    source: "dsh" | "upload";
    data?: unknown;
  }) =>
    request<{ preview: MemoryImportPreview }>("/api/v1/memory/import/preview", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  importMemory: (input: {
    scope: string;
    mode: "merge" | "replace";
    source: "dsh" | "upload";
    data?: unknown;
  }) =>
    request<{ ok: boolean; result: MemoryImportResult }>("/api/v1/memory/import", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  openMemoryFolder: () =>
    request<{ ok: boolean }>("/api/v1/memory/open-folder", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  listBotFiles: (botId: string, dir?: string) =>
    request<{ botId: string; dir: string; dirPath?: string; tree: BotFileNode[]; files?: BotFileEntry[] }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/files${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`
    ),
  applyFileTreeAction: (
    scope: FileTreeScope,
    action: FileTreeAction,
    path: string,
    destination?: string,
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) =>
    request<{ path: string; skipped?: boolean }>(`/api/v1/${scope.kind}/${encodeURIComponent(scope.id)}/file-action`, {
      method: "POST",
      body: JSON.stringify({
        action,
        path,
        destination,
        ...(options?.destinationDir !== undefined ? { destinationDir: options.destinationDir } : {}),
        ...(options?.conflictStrategy ? { conflictStrategy: options.conflictStrategy } : {}),
        ...(scope.workspace ? { scope: "workspace" } : {}),
      }),
    }),
  applyFileTreeBatchAction: (
    scope: FileTreeScope,
    action: FileTreeBatchAction,
    paths: string[],
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) =>
    request<FileTreeBatchResult>(`/api/v1/${scope.kind}/${encodeURIComponent(scope.id)}/file-action`, {
      method: "POST",
      body: JSON.stringify({
        action,
        paths,
        ...(options?.destinationDir !== undefined ? { destinationDir: options.destinationDir } : {}),
        ...(options?.conflictStrategy ? { conflictStrategy: options.conflictStrategy } : {}),
        ...(scope.workspace ? { scope: "workspace" } : {}),
      }),
    }),
  uploadFilesToTreeDir: (
    scope: FileTreeScope,
    dir: string,
    files: Array<{ name: string; dataBase64: string }>
  ) =>
    request<{ paths: string[] }>(`/api/v1/${scope.kind}/${encodeURIComponent(scope.id)}/file-upload`, {
      method: "POST",
      body: JSON.stringify({
        dir,
        files,
        ...(scope.workspace ? { scope: "workspace" } : {}),
      }),
    }),
  readBotFile: (botId: string, relPath: string) =>
    request<{
      path: string;
      name: string;
      readonly: boolean;
      isImage?: boolean;
      isHtml?: boolean;
      previewUrl?: string;
      localFileUrl?: string;
      documentFormat?: DocumentFormat;
      isModel3d?: boolean;
      modelFormat?: "glb" | "gltf" | "stl" | "obj";
      fileSize?: number;
      rawUrl?: string;
      dataUrl?: string;
      content: string;
    }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(relPath)}`
    ),
  writeBotFile: (botId: string, relPath: string, content: string, originalContent?: string) =>
    request<{ ok: boolean; path: string; content?: string }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(relPath)}`,
      { method: "PUT", body: JSON.stringify({ content, originalContent }) }
    ),

  getGitIdentity: (cwd?: string) =>
    request<{ name: string; email: string }>(
      `/api/v1/git/identity${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`
    ),

  getGitHostsStatus: () =>
    request<GitHostsStatusResponse>("/api/v1/git-hosts/status"),
  refreshGitHosts: () =>
    request<GitHostsStatusResponse>("/api/v1/git-hosts/refresh", { method: "POST" }),
  startGitHubLogin: async (
    mode: GitHostLoginMode,
    onEvent: (event: GitHostLoginEvent) => void,
    signal?: AbortSignal
  ): Promise<void> => {
    const resolvedLocale = resolveLocale(readLanguagePref());
    const res = await fetch(`${getApiBase()}/api/v1/git-hosts/github/login`, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "X-HaoAgent-Locale": resolvedLocale,
      },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        params?: Record<string, string | number>;
      };
      throw new ApiError(res.status, resolveApiErrorMessage(data, res.status), data.code, data.params);
    }
    if (!res.body) {
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSseDataEvents(buffer);
        buffer = rest;
        for (const raw of events) {
          try {
            onEvent(JSON.parse(raw) as GitHostLoginEvent);
          } catch {
            // ignore malformed event chunks
          }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const { events } = parseSseDataEvents(`${buffer}\n\n`);
        for (const raw of events) {
          try {
            onEvent(JSON.parse(raw) as GitHostLoginEvent);
          } catch {
            // ignore malformed trailing event
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  },
  cancelGitHubLogin: () =>
    request<{ ok: boolean; cancelled: boolean }>("/api/v1/git-hosts/github/login/cancel", {
      method: "POST",
    }),

  ensureBotHome: (botId: string) =>
    request<{ channel: ChannelRecord }>(`/api/v1/bots/${encodeURIComponent(botId)}/home`, { method: "POST" }),
  createBotSession: (botId: string, input: CreateBotSessionInput) =>
    request<{ channel: ChannelRecord; reused?: boolean; initialization?: ProjectRun }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/sessions`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  updateSessionPermissions: (id: string, approvalPolicy: ApprovalPolicy) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(id)}/permissions`, {
      method: "PATCH", body: JSON.stringify({ approvalPolicy }),
    }),
  updateSessionConfig: (id: string, patch: UpdateSessionConfigInput) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(id)}/session`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  listChannels: (options?: ApiRequestOptions) => request<{ channels: ChannelRecord[]; projects: ProjectRecord[] }>("/api/v1/channels", options),
  listArchivedChannels: (options?: ApiRequestOptions) => request<{ channels: ChannelRecord[] }>("/api/v1/channels/archived", options),
  createChannel: (input: CreateChannelInput) =>
    request<{ channel: ChannelRecord }>("/api/v1/channels", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateChannel: (channelId: string, patch: UpdateChannelInput) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChannel: (channelId: string) =>
    request<{ deleted: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE",
    }),
  archiveChannel: (channelId: string) =>
    request<{ changed: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}/archive`, { method: "POST" }),
  restoreChannel: (channelId: string) =>
    request<{ changed: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}/restore`, { method: "POST" }),
  discardEmptyBotSession: (channelId: string) =>
    request<{ deleted: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}/empty-session`, {
      method: "DELETE",
    }),
  listChannelFiles: (channelId: string, dir?: string) =>
    request<{
      channelId: string;
      dir: string;
      dirPath?: string;
      workspaceDir?: string;
      groupDir?: string;
      tree: BotFileNode[];
      /** DM 会话工作区是否允许在文件树中增删改。 */
      writable?: boolean;
      hostId?: string;
    }>(`/api/v1/channels/${encodeURIComponent(channelId)}/files${dir ? `?dir=${encodeURIComponent(dir)}` : ""}`),
  listWorkspaceFiles: (
    channelId: string,
    options?: { query?: string; maxResults?: number },
    requestOptions?: ApiRequestOptions
  ) => {
    const qs = new URLSearchParams();
    if (options?.query) qs.set("query", options.query);
    if (options?.maxResults !== undefined) qs.set("maxResults", String(options.maxResults));
    const suffix = qs.toString() ? `?${qs}` : "";
    return request<WorkspaceFileListResponse>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/files/list${suffix}`,
      requestOptions?.signal ? { signal: requestOptions.signal } : undefined
    );
  },
  searchWorkspaceFiles: (channelId: string, body: WorkspaceFileSearchRequest, options?: ApiRequestOptions) =>
    request<WorkspaceFileSearchResponse>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/files/search`,
      { method: "POST", body: JSON.stringify(body), ...(options?.signal ? { signal: options.signal } : {}) }
    ),
  checkWorkspacePathsExist: (channelId: string, paths: string[], options?: ApiRequestOptions) =>
    request<WorkspacePathsExistResponse>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/files/exists`,
      { method: "POST", body: JSON.stringify({ paths }), ...(options?.signal ? { signal: options.signal } : {}) }
    ),
  readChannelFile: (channelId: string, relPath: string, workspacePreview: boolean | "group" = false) =>
    request<{
      path: string;
      name: string;
      hostId?: string;
      readonly: boolean;
      readonlyReason?: string;
      isImage?: boolean;
      isHtml?: boolean;
      previewUrl?: string;
      localFileUrl?: string;
      documentFormat?: DocumentFormat;
      isModel3d?: boolean;
      modelFormat?: "glb" | "gltf" | "stl" | "obj";
      fileSize?: number;
      rawUrl?: string;
      dataUrl?: string;
      content: string;
    }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/file?path=${encodeURIComponent(relPath)}${workspacePreview === "group" ? "&scope=group" : workspacePreview ? "&scope=workspace" : ""}`
    ),
  writeChannelFile: (
    channelId: string,
    relPath: string,
    content: string,
    opts: { scope: "workspace" | "channel"; originalContent?: string }
  ) =>
    request<{ ok: boolean; path: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/file?path=${encodeURIComponent(relPath)}${opts.scope === "workspace" ? "&scope=workspace" : ""}`,
      { method: "PUT", body: JSON.stringify({ content, originalContent: opts.originalContent }) }
    ),
  uploadChannelFiles: (
    channelId: string,
    files: { name: string; dataBase64: string; mimeType?: string }[]
  ) =>
    request<{ attachments: AttachmentRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/upload`,
      { method: "POST", body: JSON.stringify({ files }) }
    ),
  getClaudeContext: (channelId: string) =>
    request<{ usage: ClaudeContextUsage | null }>(`/api/v1/channels/${encodeURIComponent(channelId)}/context-usage`),
  listChannelDispatches: (groupId: string, limit = 50) =>
    request<{ dispatches: import("@haoagent/shared").BotDispatchDetail[] }>(
      `/api/v1/channels/${encodeURIComponent(groupId)}/dispatches?limit=${limit}`
    ),
  cancelGroupDispatch: (groupId: string, dispatchId: string) =>
    request<{ cancelled: boolean }>(
      `/api/v1/channels/${encodeURIComponent(groupId)}/dispatches/${encodeURIComponent(dispatchId)}/cancel`,
      { method: "POST" }
    ),
  syncSessionToGroup: (sessionId: string, options?: { wakeMaster?: boolean; messageId?: string }) =>
    request<{
      groupId: string;
      receiptMessageId: string;
      summary: string;
      wokeMaster: boolean;
      alreadySynced?: boolean;
      masterBusy?: boolean;
    }>(
      `/api/v1/channels/${encodeURIComponent(sessionId)}/sync-to-group`,
      { method: "POST", body: JSON.stringify(options ?? {}) }
    ),
  getGroupDigest: (groupId: string) =>
    request<{
      digest: import("@haoagent/shared").GroupContextDigest | null;
      archives: import("@haoagent/shared").GroupEpochArchive[];
      masterContextUsage: ClaudeContextUsage | null;
    }>(`/api/v1/channels/${encodeURIComponent(groupId)}/digest`),
  updateGroupDigest: (
    groupId: string,
    patch: Partial<{
      currentGoal: string;
      decisions: import("@haoagent/shared").GroupDigestDecision[];
      milestones: import("@haoagent/shared").GroupDigestMilestone[];
      openQuestions: string[];
      digestMarkdown: string;
    }>
  ) =>
    request<{ digest: import("@haoagent/shared").GroupContextDigest }>(
      `/api/v1/channels/${encodeURIComponent(groupId)}/digest`,
      { method: "PATCH", body: JSON.stringify(patch) }
    ),
  createGroupMilestone: (groupId: string, title?: string) =>
    request<{
      archive: import("@haoagent/shared").GroupEpochArchive;
      digest: import("@haoagent/shared").GroupContextDigest;
      dividerMessageId: string;
    }>(`/api/v1/channels/${encodeURIComponent(groupId)}/milestone`, {
      method: "POST",
      body: JSON.stringify({ title }),
    }),
  listMessages: (channelId: string, options?: { limit?: number; before?: string }) => {
    const params = new URLSearchParams({ includeGroupReplies: "1" });
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.before !== undefined) params.set("before", options.before);
    return request<{ messages: MessageRecord[]; hasMore: boolean }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/messages?${params}`,
    );
  },
  sendMessage: (
    channelId: string,
    content: string,
    mentions?: string[],
    attachments?: AttachmentRecord[],
    mode: "normal" | "queue" | "steer" = "normal",
    groupReply?: GroupReplyInput
  ) =>
    request<{
      userMessage?: MessageRecord;
      triggeredBotIds: string[];
      traceId: string;
      queued?: boolean;
      queueItem?: QueuedMessageRecord;
      queueLength?: number;
      steeredInTurn?: boolean;
      steeringBlock?: SteeringTimelineBlock;
      botMessageId?: string;
    }>(`/api/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content,
        mentions,
        attachments: attachments ?? [],
        sourceGateway: "desktop",
        mode,
        groupReply,
      }),
    }),
  listChannelQueue: (channelId: string) =>
    request<{ queue: QueuedMessageRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue`
    ),
  listChannelToolOutputs: (channelId: string, includeOutput = true) =>
    request<{ outputs: ToolOutputSnapshot[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/tool-outputs${includeOutput ? "" : "?includeOutput=0"}`
    ),
  getToolOutput: (channelId: string, messageId: string, callId: string) =>
    request<{ output: ToolOutputSnapshot | null }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/tool-outputs/${encodeURIComponent(messageId)}/${encodeURIComponent(callId)}`
    ),
  registerTerminal: (descriptor: TerminalDescriptor) =>
    request<{ terminal: TerminalDescriptor }>("/api/v1/terminals/register", {
      method: "POST",
      body: JSON.stringify(descriptor),
    }),
  unregisterTerminal: (terminalId: string) =>
    request<{ removed: boolean }>(`/api/v1/terminals/${encodeURIComponent(terminalId)}`, {
      method: "DELETE",
    }),
  getTerminalGrants: (terminalId: string) =>
    request<{
      terminal: TerminalDescriptor | null;
      grants: TerminalGrantRecord[];
      audit: TerminalAccessAuditEntry[];
    }>(`/api/v1/terminals/${encodeURIComponent(terminalId)}/grants`),
  setTerminalGrant: (terminalId: string, botId: string, permissions: TerminalPermissionSet) =>
    request<{ grant: TerminalGrantRecord | null; grants: TerminalGrantRecord[] }>(
      `/api/v1/terminals/${encodeURIComponent(terminalId)}/grants/${encodeURIComponent(botId)}`,
      { method: "PUT", body: JSON.stringify({ permissions }) }
    ),
  revokeTerminalGrant: (terminalId: string, botId: string) =>
    request<{ revoked: boolean; grants: TerminalGrantRecord[] }>(
      `/api/v1/terminals/${encodeURIComponent(terminalId)}/grants/${encodeURIComponent(botId)}`,
      { method: "DELETE" }
    ),
  setTerminalControlOwner: (terminalId: string, controlOwner: TerminalControlOwner, updatedBy = "user") =>
    request<{ terminal: TerminalDescriptor }>(
      `/api/v1/terminals/${encodeURIComponent(terminalId)}/control`,
      { method: "PUT", body: JSON.stringify({ controlOwner, updatedBy }) }
    ),
  submitTerminalOpResult: (terminalId: string, opId: string, result: TerminalBotOperationResult) =>
    request<{ accepted: boolean }>(
      `/api/v1/terminals/${encodeURIComponent(terminalId)}/ops/${encodeURIComponent(opId)}/result`,
      { method: "POST", body: JSON.stringify(result) }
    ),
  syncBrowserTabs: (channelId: string, tabs: import("@haoagent/shared").BrowserTabDescriptor[]) =>
    request<{ tabs: import("@haoagent/shared").BrowserTabDescriptor[] }>("/api/v1/browser/tabs/sync", {
      method: "POST",
      body: JSON.stringify({ channelId, tabs }),
    }),
  setBrowserControlOwner: (tabId: string, controlOwner: import("@haoagent/shared").BrowserControlOwner, updatedBy = "user") =>
    request<{ tab: import("@haoagent/shared").BrowserTabDescriptor }>(
      `/api/v1/browser/tabs/${encodeURIComponent(tabId)}/control`,
      { method: "PUT", body: JSON.stringify({ controlOwner, updatedBy }) }
    ),
  claimBrowserOp: (opId: string) =>
    request<{ claimed: boolean }>(`/api/v1/browser/ops/${encodeURIComponent(opId)}/claim`, {
      method: "POST",
    }),
  submitBrowserOpResult: (opId: string, result: import("@haoagent/shared").BrowserAgentOpResult) =>
    request<{ accepted: boolean }>(`/api/v1/browser/ops/${encodeURIComponent(opId)}/result`, {
      method: "POST",
      body: JSON.stringify(result),
    }),
  syncBrowserDownloads: (downloads: import("@haoagent/shared").BrowserDownloadRecord[]) =>
    request<{ ok: boolean }>("/api/v1/browser/downloads/sync", {
      method: "POST",
      body: JSON.stringify({ downloads }),
    }),
  requestBrowserDownloadGuard: (params: {
    channelId: string;
    botId?: string;
    download: import("@haoagent/shared").BrowserDownloadRecord;
  }) =>
    request<{ allowed: boolean; status: string }>("/api/v1/browser/downloads/guard", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  requestBrowserSecurityApproval: (params: {
    channelId: string;
    botId?: string;
    origin: string;
    rule?: string;
    reason?: string;
    tabId?: string;
  }) =>
    request<{ allowed: boolean; status: string }>("/api/v1/browser/security/approval", {
      method: "POST",
      body: JSON.stringify(params),
    }),
  removeQueuedMessage: (channelId: string, queueId: string) =>
    request<{ removed: boolean; queue: QueuedMessageRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue/${encodeURIComponent(queueId)}`,
      { method: "DELETE" }
    ),
  steerQueuedMessage: (channelId: string, queueId: string) =>
    request<{
      userMessage?: MessageRecord;
      triggeredBotIds: string[];
      traceId: string;
      steeredInTurn?: boolean;
      steeringBlock?: SteeringTimelineBlock;
      botMessageId?: string;
    }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue/${encodeURIComponent(queueId)}/steer`,
      { method: "POST" }
    ),
  retryWake: (channelId: string, messageId: string) =>
    request<{ accepted: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}/retry-wake`, {
      method: "POST", body: JSON.stringify({ messageId }),
    }),
  cancelChannel: (channelId: string) =>
    request<{ cancelled: number }>(`/api/v1/channels/${encodeURIComponent(channelId)}/cancel`, {
      method: "POST",
    }),
  resetChannelSession: (channelId: string, reason = "") =>
    request<{ reset: number; channelId: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/reset-session`,
      { method: "POST", body: JSON.stringify({ reason }) }
    ),
  forkChannelSession: (channelId: string, upToMessageId?: string, name?: string) =>
    request<{ channel: ChannelRecord; copiedCount: number }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/fork`,
      { method: "POST", body: JSON.stringify({ upToMessageId, name }) }
    ),
  reviseMessage: (channelId: string, messageId: string, input: ReviseMessageInput) =>
    request<ReviseMessageResult>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/revise`,
      { method: "POST", body: JSON.stringify(input) }
    ),
  revertMessageRevision: (channelId: string, messageId: string, revisionId: string) =>
    request<{ message: MessageRecord; revision: MessageRevisionRecord }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/revisions/${encodeURIComponent(revisionId)}/revert`,
      { method: "POST" }
    ),

  listPendingApprovals: (options?: ApiRequestOptions) => request<{ approvals: ApprovalRecord[] }>("/api/v1/approvals/pending", options),
  decideApproval: (approvalId: string, decision: "allow" | "deny", note = "", answers?: Record<string, string>) =>
    request<{ approval: ApprovalRecord }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: "POST", body: JSON.stringify({ decision, decidedBy: "desktop", note, answers }) }
    ),

  // ── Alma P1: Hooks ──
  listHooks: (workspaceRoot?: string) =>
    request<HooksListResponse>(
      workspaceRoot
        ? `/api/v1/hooks?workspaceRoot=${encodeURIComponent(workspaceRoot)}`
        : "/api/v1/hooks"
    ),
  saveGlobalHooks: (hooks: UserHookRule[]) =>
    request<{ rules: UserHookRule[] }>("/api/v1/hooks/global", {
      method: "PUT",
      body: JSON.stringify({ hooks }),
    }),
  reloadHooks: () =>
    request<{ count: number }>("/api/v1/hooks/reload", { method: "POST" }),
  trustHookWorkspace: (workspaceRoot: string, trusted = true) =>
    request<{ ok: boolean; trusted: boolean }>("/api/v1/hooks/trust-workspace", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot, trusted }),
    }),
  getHooksLog: () =>
    request<{ entries: HookExecutionLogEntry[] }>("/api/v1/hooks/log"),
  getHooksAudit: (limit = 100) =>
    request<{ entries: HookAuditEntry[] }>(`/api/v1/hooks/audit?limit=${encodeURIComponent(String(limit))}`),
  createGlobalHook: (rule: UserHookRule) =>
    request<{ hook: StoredHookRule }>("/api/v1/hooks", { method: "POST", body: JSON.stringify({ scope: "global", rule }) }),
  setGlobalHookEnabled: (hook: StoredHookRule, enabled: boolean) =>
    request<{ hook: StoredHookRule }>(`/api/v1/hooks/${encodeURIComponent(hook.id)}/${enabled ? "enable" : "disable"}`, {
      method: "POST", body: JSON.stringify({ expectedRevision: hook.revision }),
    }),
  deleteGlobalHook: (hook: StoredHookRule) =>
    request<{ deleted: boolean }>(`/api/v1/hooks/${encodeURIComponent(hook.id)}`, {
      method: "DELETE", body: JSON.stringify({ expectedRevision: hook.revision }),
    }),
  restoreHook: (auditId: string) =>
    request<{ hook: StoredHookRule }>(`/api/v1/hooks/audit/${encodeURIComponent(auditId)}/restore`, { method: "POST" }),

  // ── Alma P2: After-turn Skill Candidates & Briefs ──
  listSkillCandidates: (status?: "pending" | "accepted" | "dismissed") =>
    request<{ candidates: SkillCandidateRecord[] }>(
      status ? `/api/v1/skill-candidates?status=${encodeURIComponent(status)}` : "/api/v1/skill-candidates"
    ),
  resolveSkillCandidate: (id: string, status: "accepted" | "dismissed", collisionPolicy?: "suffix" | "overwrite") =>
    request<{ candidate: SkillCandidateRecord }>(
      `/api/v1/skill-candidates/${encodeURIComponent(id)}/resolve`,
      { method: "POST", body: JSON.stringify({ status, collisionPolicy }) }
    ),
  getThreadBrief: (channelId: string) =>
    request<{ brief: ThreadBriefRecord | null }>(`/api/v1/thread-briefs/${encodeURIComponent(channelId)}`),

  // ── Alma P3: Plan-Weave ──
  getPlanWeave: (workspaceRoot: string, includeReports = false) =>
    request<{ plan: PlanWeaveStatusResponse | null }>(
      `/api/v1/plan-weave?workspaceRoot=${encodeURIComponent(workspaceRoot)}${includeReports ? "&includeReports=1" : ""}`
    ),
  createPlanWeave: (workspaceRoot: string, plan: PlanDefinition, overwrite = false) =>
    request<{ plan: PlanWeaveStatusResponse }>("/api/v1/plan-weave/plan", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot, plan, overwrite }),
    }),
  claimPlanWeave: (workspaceRoot: string, workerId: string) =>
    request<{ block: PlanDefinition["blocks"][number] | null; plan: PlanWeaveStatusResponse | null }>(
      "/api/v1/plan-weave/claim",
      { method: "POST", body: JSON.stringify({ workspaceRoot, workerId }) }
    ),
  submitPlanWeave: (workspaceRoot: string, blockId: string, reportMarkdown: string) =>
    request<{ block: PlanWeaveStatusResponse["state"]["blocks"][string]; plan: PlanWeaveStatusResponse | null }>(
      "/api/v1/plan-weave/submit",
      { method: "POST", body: JSON.stringify({ workspaceRoot, blockId, reportMarkdown }) }
    ),
  reviewPlanWeave: (
    workspaceRoot: string,
    reviewBlockId: string,
    targetImplBlockId: string,
    verdict: "passed" | "needs_changes",
    note = ""
  ) =>
    request<{ cycleLimitReached: boolean; plan: PlanWeaveStatusResponse | null }>(
      "/api/v1/plan-weave/review",
      { method: "POST", body: JSON.stringify({ workspaceRoot, reviewBlockId, targetImplBlockId, verdict, note }) }
    ),
  getPlanWeaveReport: async (workspaceRoot: string, blockId: string): Promise<string> => {
    const control = await sshControlAccess();
    const res = await fetch(
      `${getApiBase()}/api/v1/plan-weave/report?workspaceRoot=${encodeURIComponent(workspaceRoot)}&blockId=${encodeURIComponent(blockId)}`,
      {
        ...(control ? { redirect: "error" as const } : {}),
        headers: {
          "X-HaoAgent-Locale": resolveLocale(readLanguagePref()),
          ...(control ? { Authorization: `Bearer ${control}` } : {}),
        },
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let msg = `HTTP ${res.status}`;
      try {
        const data = JSON.parse(text) as { error?: string; code?: string; params?: Record<string, string | number> };
        msg = resolveApiErrorMessage(data, res.status);
      } catch {
        if (text.trim()) msg = text.trim();
      }
      throw new Error(msg);
    }
    return res.text();
  },

  // ── Alma P4: MCP OAuth ──
  getMcpOAuthStatus: () =>
    request<{
      statuses: Array<{
        id: string;
        serverName: string;
        oauthEnabled: boolean;
        authorized: boolean;
        issuerUrl?: string;
        expiresAt?: number;
        updatedAt?: string;
        scope?: string;
        expired?: boolean;
        lastRefreshError?: string;
      }>;
    }>("/api/v1/mcp/oauth/status"),
  startMcpOAuth: (input: { serverName?: string; mcpId?: string; clientId?: string }) =>
    request<{ authUrl: string; state: string; expiresAt: number; serverName: string }>(
      "/api/v1/mcp/oauth/start",
      { method: "POST", body: JSON.stringify(input) }
    ),
  refreshMcpOAuth: (serverName: string) =>
    request<{ ok: boolean; error?: string; status: { authorized: boolean; expiresAt?: number; lastRefreshError?: string } }>(
      "/api/v1/mcp/oauth/refresh",
      { method: "POST", body: JSON.stringify({ serverName }) }
    ),
  deleteMcpOAuthToken: (serverName: string) =>
    request<{ ok: boolean }>(`/api/v1/mcp/oauth/tokens/${encodeURIComponent(serverName)}`, {
      method: "DELETE",
    }),

  // ── Alma P5: IM Gateways ──
  getImGatewaysStatus: (signal?: AbortSignal) =>
    request<{ platforms: ImGatewayPlatformStatus[]; outbox?: ImGatewayOutboxStatus }>("/api/v1/im-gateways/status", { signal }),
  listFeishuChats: (accountId?: string, options?: { signal?: AbortSignal; discoveredOnly?: boolean }) => {
    const query = new URLSearchParams();
    if (accountId) query.set("accountId", accountId);
    if (options?.discoveredOnly) query.set("discoveredOnly", "1");
    return request<{ chats: FeishuChatSummary[]; error?: string }>(
      `/api/v1/im-gateways/feishu/chats${query.size ? `?${query}` : ""}`, { signal: options?.signal }
    );
  },
  listImMappings: (channelId?: string) =>
    request<{ mappings: ImChannelMappingRecord[] }>(
      channelId
        ? `/api/v1/im-gateways/mappings?channelId=${encodeURIComponent(channelId)}`
        : "/api/v1/im-gateways/mappings"
    ),
  saveImMapping: (input: {
    platform: ImPlatform;
    accountId?: string;
    externalId: string;
    botId: string;
    channelId: string;
  }) =>
    request<{ mapping: ImChannelMappingRecord }>("/api/v1/im-gateways/mappings", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteImMapping: (id: string) =>
    request<{ ok: boolean }>(`/api/v1/im-gateways/mappings/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  testImGateway: (platform: ImPlatform, externalId: string, accountId?: string) =>
    request<{ ok: boolean; messageId?: string; error?: string }>("/api/v1/im-gateways/test", {
      method: "POST",
      body: JSON.stringify({
        platform,
        externalId,
        ...(accountId ? { accountId } : {}),
      }),
    }),

  // ── Alma P6: Chrome Relay ──
  getChromeRelayStatus: () =>
    request<{ status: ChromeRelayStatus; token?: string }>("/api/v1/chrome-relay/status"),
  rotateChromeRelayToken: () =>
    request<{ ok: boolean; token: string; status: ChromeRelayStatus }>("/api/v1/chrome-relay/rotate-token", {
      method: "POST",
    }),

  // ── Alma P7: References ──
  resolveReference: (uri: string, full = false) =>
    request<{ card: ResolvedReferenceCard }>(
      `/api/v1/references/resolve?uri=${encodeURIComponent(uri)}${full ? "&full=1" : ""}`
    ),
  listReferenceBacklinks: (uri: string) =>
    request<{ backlinks: Array<{ sourceUri: string; targetUri: string; linkType: string; createdAt: string }> }>(
      `/api/v1/references/backlinks?uri=${encodeURIComponent(uri)}`
    ),
  listReferenceOutlinks: (uri: string) =>
    request<{ outlinks: Array<{ sourceUri: string; targetUri: string; linkType: string; createdAt: string }> }>(
      `/api/v1/references/outlinks?uri=${encodeURIComponent(uri)}`
    ),
  listPinnedRefs: (projectId: string) =>
    request<{ refs: Array<{ projectId: string; uri: string; label: string; sortOrder: number; createdAt: string }> }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/pinned-refs`
    ),
  pinProjectRef: (projectId: string, uri: string, label = "", sortOrder = 0) =>
    request<{ ref: { projectId: string; uri: string; label: string; sortOrder: number; createdAt: string } }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/pinned-refs`,
      { method: "POST", body: JSON.stringify({ uri, label, sortOrder }) }
    ),
  unpinProjectRef: (projectId: string, uri: string) =>
    request<{ ok: boolean }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/pinned-refs?uri=${encodeURIComponent(uri)}`,
      { method: "DELETE" }
    ),

  // ── Alma P8: Rearview ──
  getRearviewRecent: (params?: number | { limit?: number; month?: string; outcome?: string; waypoint?: string }) => {
    const qs = new URLSearchParams();
    if (typeof params === "number") {
      qs.set("limit", String(params));
    } else if (params) {
      if (params.limit) qs.set("limit", String(params.limit));
      if (params.month) qs.set("month", params.month);
      if (params.outcome) qs.set("outcome", params.outcome);
      if (params.waypoint) qs.set("waypoint", params.waypoint);
    }
    const suffix = qs.toString();
    return request<{ lines: string[] }>(`/api/v1/rearview/recent${suffix ? `?${suffix}` : ""}`);
  },
  getRearviewMonths: () =>
    request<{ months: string[] }>("/api/v1/rearview/months"),
  getRearviewEntries: (params?: { limit?: number; month?: string; outcome?: string; waypoint?: string }) => {
    const qs = new URLSearchParams();
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.month) qs.set("month", params.month);
    if (params?.outcome) qs.set("outcome", params.outcome);
    if (params?.waypoint) qs.set("waypoint", params.waypoint);
    const suffix = qs.toString();
    return request<{ entries: RearviewPublicEntry[] }>(
      `/api/v1/rearview/entries${suffix ? `?${suffix}` : ""}`
    );
  },

  // ── Alma P9: Swarm Guard ──
  listSwarmFormations: () =>
    request<{ formations: FormationSpec[] }>("/api/v1/swarm/formations"),
  getSwarmUsageSummary: () =>
    request<{ period: string; spentUsd: number; limitUsd: number | null; tripped: boolean; ratio: number }>(
      "/api/v1/swarm/usage-summary"
    ),
  getFormationUsage: (id: string) => request<{
    totals: { inputTokens: number; outputTokens: number; costUsd: number; unpricedCount: number };
    budget: { spentUsd: number; limitUsd: number | null; tripped: boolean };
  }>(`/api/v1/swarm/formations/${encodeURIComponent(id)}/usage`),
  listNeedsYou: (channelId: string) =>
    request<import("@haoagent/shared").NeedsYouListResponse>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/needs-you`
    ),
  answerNeedsYou: (askId: string, input: import("@haoagent/shared").NeedsYouAnswerInput) =>
    request<import("@haoagent/shared").NeedsYouAnswerResponse>(
      `/api/v1/needs-you/${encodeURIComponent(askId)}/answer`,
      { method: "POST", body: JSON.stringify({ decidedBy: "desktop", ...input }) }
    ),

  listBoards: () => request<{ boards: import("@haoagent/shared").BoardRecord[] }>("/api/v1/boards"),
  createBoard: (input: import("@haoagent/shared").CreateBoardInput) =>
    request<{ board: import("@haoagent/shared").BoardRecord }>("/api/v1/boards", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateBoard: (id: string, input: import("@haoagent/shared").UpdateBoardInput) =>
    request<{ board: import("@haoagent/shared").BoardRecord }>(`/api/v1/boards/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  listBoardCards: (boardId: string) =>
    request<{ cards: import("@haoagent/shared").BoardCardRecord[] }>(`/api/v1/boards/${encodeURIComponent(boardId)}/cards`),
  createBoardCard: (boardId: string, input: import("@haoagent/shared").CreateBoardCardInput) =>
    request<{ card: import("@haoagent/shared").BoardCardRecord }>(`/api/v1/boards/${encodeURIComponent(boardId)}/cards`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  moveBoardCard: (cardId: string, column: import("@haoagent/shared").BoardColumn, order?: number) =>
    request<{ card: import("@haoagent/shared").BoardCardRecord }>(`/api/v1/boards/cards/${encodeURIComponent(cardId)}/move`, {
      method: "POST",
      body: JSON.stringify({ column, order }),
    }),
  triggerBoardAutoRun: (boardId: string) =>
    request<{ launched: import("@haoagent/shared").BoardCardRecord[] }>(`/api/v1/boards/${encodeURIComponent(boardId)}/auto-run`, {
      method: "POST",
    }),
  listBacklinks: (uri: string) =>
    request<{ backlinks: Array<{ sourceUri: string; targetUri: string; linkType: string; createdAt: string }> }>(
      `/api/v1/references/backlinks?uri=${encodeURIComponent(uri)}`
    ),
  listRearviewRecent: (limit = 20) =>
    request<{ lines: string[] }>(`/api/v1/rearview/recent?limit=${limit}`),

  listNotifications: (params?: { limit?: number; unreadOnly?: boolean }, options?: ApiRequestOptions) => {
    const qs = new URLSearchParams();
    if (params?.limit !== undefined) qs.set("limit", String(params.limit));
    if (params?.unreadOnly) qs.set("unreadOnly", "1");
    const q = qs.toString();
    return request<{ notifications: NotificationRecord[]; unreadCount: number }>(
      `/api/v1/notifications${q ? `?${q}` : ""}`,
      options
    );
  },
  markNotificationRead: (id: string) =>
    request<{ notification: NotificationRecord }>(
      `/api/v1/notifications/${encodeURIComponent(id)}/read`,
      { method: "POST" }
    ),
  markAllNotificationsRead: (channelId?: string) =>
    request<{ count: number }>("/api/v1/notifications/read-all", {
      method: "POST",
      body: JSON.stringify(channelId ? { channelId } : {}),
    }),
  clearReadNotifications: () =>
    request<{ count: number }>("/api/v1/notifications/read", {
      method: "DELETE",
    }),

  listItems: (params?: { channelId?: string; includeClosed?: boolean; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.includeClosed) qs.set("includeClosed", "1");
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return request<{ items: WorkItemRecord[] }>(`/api/v1/items${q ? `?${q}` : ""}`);
  },
  getItem: (itemId: string) =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}`),
  createItem: (input: CreateWorkItemInput) =>
    request<{ item: WorkItemRecord }>("/api/v1/items", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateItem: (itemId: string, patch: UpdateWorkItemInput) =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  answerItem: (itemId: string, answer: string, questionId?: string) =>
    request<{ item: WorkItemRecord; comment: WorkItemComment; allAnswered: boolean }>(
      `/api/v1/items/${encodeURIComponent(itemId)}/answer`,
      { method: "POST", body: JSON.stringify({ answer, questionId, wakeBot: true }) }
    ),
  closeItem: (itemId: string, status: "done" | "cancelled", reason = "") =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}/close`, {
      method: "POST",
      body: JSON.stringify({ status, reason }),
    }),

  listOffers: (params?: { channelId?: string; status?: string; allPending?: boolean }, options?: ApiRequestOptions) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.status) qs.set("status", params.status);
    if (params?.allPending) qs.set("allPending", "1");
    const q = qs.toString();
    return request<{ offers: OfferRecord[] }>(`/api/v1/offers${q ? `?${q}` : ""}`, options);
  },
  decideOffer: (
    offerId: string,
    decision: "accept" | "reject",
    options?: { note?: string; selectedOption?: string }
  ) =>
    request<{ offer: OfferRecord }>(`/api/v1/offers/${encodeURIComponent(offerId)}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision, note: options?.note ?? "", selectedOption: options?.selectedOption }),
    }),

  listAutomations: (params?: { channelId?: string; botId?: string }) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.botId) qs.set("botId", params.botId);
    const q = qs.toString();
    return request<{ automations: AutomationRecord[] }>(`/api/v1/automations${q ? `?${q}` : ""}`);
  },
  createAutomation: (input: CreateAutomationInput) =>
    request<{ automation: AutomationRecord }>("/api/v1/automations", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateAutomation: (automationId: string, patch: UpdateAutomationInput) =>
    request<{ automation: AutomationRecord }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}`,
      { method: "PATCH", body: JSON.stringify(patch) }
    ),
  deleteAutomation: (automationId: string) =>
    request<{ deleted: boolean }>(`/api/v1/automations/${encodeURIComponent(automationId)}`, {
      method: "DELETE",
    }),
  triggerAutomation: (automationId: string) =>
    request<{ run: AutomationRunRecord }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}/trigger`,
      { method: "POST" }
    ),
  listAutomationRuns: (automationId: string) =>
    request<{ runs: AutomationRunRecord[] }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}/runs`
    ),
};

export type WsConnectionPhase = "connecting" | "connected" | "reconnecting" | "disconnected";

type WsConnectionError =
  | { code: "heartbeatSend" | "createFailed" | "communication" | "disconnected" | "retryExhausted" | "offline" }
  | { code: "heartbeatTimeout"; seconds: number }
  | { code: "raw"; message: string };

export function formatWsConnectionError(error: WsConnectionError | undefined): string {
  if (!error) return "";
  if (error.code === "raw") return error.message;
  const params = error.code === "heartbeatTimeout"
    ? { seconds: new Intl.NumberFormat(i18n.resolvedLanguage ?? "zh-CN").format(error.seconds) }
    : undefined;
  return tr(`chat:ws.errors.${error.code}`, params);
}

export interface WsConnectionState {
  phase: WsConnectionPhase;
  attempt: number;
  maxAttempts: number;
  wasConnected: boolean;
  lastConnectedAt?: number;
  lastDisconnectedAt?: number;
  lastError?: WsConnectionError;
  nextRetryInMs?: number;
}

export interface WsSubscription {
  channelIds: string[];
  globalEvents?: string[];
}

/**
 * Stratified event filter used by the web-ui renderer so only lightweight global metadata
 * events are broadcast across all channels while high-frequency streaming events
 * (`message.delta`, `message.thought`, `message.tool`, `message.tool_output`,
 * `channel.stats_updated`) are delivered exclusively for subscribed active channels.
 */
export const DEFAULT_RENDERER_GLOBAL_EVENTS: readonly string[] = [
  "bot.status",
  "bot.updated",
  "session.busy",
  "channel.created",
  "channel.updated",
  "queue.updated",
  "dispatch.progress",
  "approval.*",
  "offer.*",
  "item.*",
  "automation.*",
  "notification.*",
  "accounts.updated",
  "group.digest.updated",
  "runtimes.updated",
  "boot.progress",
  "skill_candidate.updated",
  "terminal.*",
  "browser.op_requested",
  "browser.control_updated",
  "browser.cursor_event",
  "browser.tabs_updated",
  "message.done",
];

function serializeWsSubscription(sub: WsSubscription): string {
  return JSON.stringify({
    type: "subscribe",
    channelIds: sub.channelIds,
    ...(sub.globalEvents !== undefined ? { globalEvents: sub.globalEvents } : {}),
  });
}

function normalizeWsSubscription(sub: WsSubscription): WsSubscription {
  const channelIds = Array.from(new Set(sub.channelIds.filter(Boolean))).sort();
  const globalEvents =
    sub.globalEvents !== undefined
      ? Array.from(new Set(sub.globalEvents.filter(Boolean))).sort()
      : undefined;
  return { channelIds, ...(globalEvents !== undefined ? { globalEvents } : {}) };
}

export interface DaemonWsHandle {
  disconnect: () => void;
  reconnectNow: () => void;
  setSubscription: (subscription: WsSubscription) => void;
}

export interface ConnectDaemonWsOptions {
  wsUrl?: string;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxAttempts?: number;
  retryDelaysMs?: number[];
  createWebSocket?: (url: string) => WebSocket;
  initialSubscription?: WsSubscription;
  onResyncRequired?: (channelId?: string) => void;
}

const DEFAULT_RETRY_DELAYS_MS = [1500, 3000, 5000, 8000, 10000];

export function connectDaemonWs(
  onEnvelope: (env: WsServerEnvelope) => void,
  onStateChange: (state: WsConnectionState) => void,
  options?: ConnectDaemonWsOptions
): DaemonWsHandle {
  const wsUrl = options?.wsUrl ?? getApiBase().replace(/^http/, "ws") + "/ws" +
    (typeof window !== "undefined" && window.__HAOAGENT_WINDOW__ ? "?window=" + window.__HAOAGENT_WINDOW__.id : "");
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 15_000;
  const heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 10_000;
  const maxAttempts = options?.maxAttempts ?? 5;
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const createSocket = options?.createWebSocket ?? ((url: string) => new WebSocket(url));
  let currentSubscription: WsSubscription = options?.initialSubscription
    ? normalizeWsSubscription(options.initialSubscription)
    : { channelIds: ["*"] };
  let currentSubscriptionPayload = serializeWsSubscription(currentSubscription);

  const sendSubscription = (socket: WebSocket | null) => {
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(currentSubscriptionPayload);
    } catch {
      // ignore; heartbeat/close will catch broken pipe
    }
  };

  const setSubscription = (next: WsSubscription) => {
    const normalized = normalizeWsSubscription(next);
    const payload = serializeWsSubscription(normalized);
    if (payload === currentSubscriptionPayload) return;
    currentSubscription = normalized;
    currentSubscriptionPayload = payload;
    sendSubscription(ws);
  };

  let ws: WebSocket | null = null;
  let closed = false;
  let wasConnected = false;
  let attempt = 0;
  let lastConnectedAt: number | undefined;
  let lastDisconnectedAt: number | undefined;
  let lastError: WsConnectionError | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pongTimeoutTimer) {
      clearTimeout(pongTimeoutTimer);
      pongTimeoutTimer = null;
    }
  };

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (pongTimeoutTimer) {
      clearTimeout(pongTimeoutTimer);
      pongTimeoutTimer = null;
    }
  };

  const emitState = (phase: WsConnectionPhase, nextRetryInMs?: number) => {
    onStateChange({
      phase,
      attempt,
      maxAttempts,
      wasConnected,
      lastConnectedAt,
      lastDisconnectedAt,
      lastError,
      nextRetryInMs,
    });
  };

  const startHeartbeat = (socket: WebSocket) => {
    clearHeartbeat();
    if (heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setInterval(() => {
      if (closed || ws !== socket || socket.readyState !== 1) return;
      try {
        socket.send(JSON.stringify({ type: "ping" }));
      } catch {
        lastError = { code: "heartbeatSend" };
        socket.close();
        return;
      }
      if (pongTimeoutTimer) clearTimeout(pongTimeoutTimer);
      pongTimeoutTimer = setTimeout(() => {
        if (closed || ws !== socket) return;
        lastError = { code: "heartbeatTimeout", seconds: heartbeatTimeoutMs / 1000 };
        try {
          socket.close();
        } catch {
          // ignore
        }
      }, heartbeatTimeoutMs);
    }, heartbeatIntervalMs);
  };

  const connect = () => {
    if (closed) return;
    clearTimers();
    let socket: WebSocket;
    try {
      socket = createSocket(wsUrl);
    } catch (err) {
      lastError = err instanceof Error ? { code: "raw", message: err.message } : { code: "createFailed" };
      lastDisconnectedAt = Date.now();
      scheduleRetry();
      return;
    }
    ws = socket;

    socket.onopen = () => {
      if (closed || ws !== socket) return;
      attempt = 0;
      wasConnected = true;
      lastConnectedAt = Date.now();
      lastError = undefined;
      emitState("connected");
      sendSubscription(socket);
      startHeartbeat(socket);
    };

    socket.onmessage = (ev) => {
      if (closed || ws !== socket) return;
      if (pongTimeoutTimer) {
        clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = null;
      }
      try {
        const data = JSON.parse(String(ev.data)) as WsServerEnvelope & { type?: string; channelId?: string };
        if (data?.type === "pong") return;
        if (data?.type === "resync_required") {
          options?.onResyncRequired?.(data.channelId);
          return;
        }
        if (data && data.event) onEnvelope(data);
      } catch {
        // ignore
      }
    };

    socket.onerror = () => {
      if (closed || ws !== socket) return;
      lastError ??= { code: "communication" };
      try {
        socket.close();
      } catch {
        // ignore
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      clearHeartbeat();
      if (closed) return;
      lastDisconnectedAt = Date.now();
      scheduleRetry();
    };
  };

  const scheduleRetry = () => {
    if (closed) return;
    attempt += 1;
    if (attempt <= maxAttempts) {
      const delay = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] ?? 5000;
      lastError ??= { code: "disconnected" };
      emitState("reconnecting", delay);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    } else {
      attempt = maxAttempts;
      lastError ??= { code: "retryExhausted" };
      emitState("disconnected");
    }
  };

  const reconnectNow = () => {
    if (closed) return;
    clearTimers();
    const prev = ws;
    ws = null;
    if (prev) {
      try {
        prev.close();
      } catch {
        // ignore
      }
    }
    attempt = 1;
    lastError = undefined;
    emitState(wasConnected ? "reconnecting" : "connecting");
    connect();
  };

  const handleOnline = () => {
    if (closed) return;
    if (!ws || ws.readyState !== 1) {
      reconnectNow();
    }
  };

  const handleOffline = () => {
    if (closed) return;
    lastError = { code: "offline" };
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  emitState("connecting");
  connect();

  return {
    disconnect: () => {
      closed = true;
      clearTimers();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
        window.removeEventListener("offline", handleOffline);
      }
      const current = ws;
      ws = null;
      if (current) {
        try {
          current.close();
        } catch {
          // ignore
        }
      }
    },
    reconnectNow,
    setSubscription,
  };
}
