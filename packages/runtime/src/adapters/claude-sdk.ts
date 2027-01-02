import { count } from "../usage.js";
import { ClaudeTurnUsage, parseClaudeBaseline, readClaudeBaseline } from "../claude-turn-usage.js";
import { probeClaudeAuthStatus } from "../auth-status.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { query, type Options, type PermissionResult, type Query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { promisify } from "node:util";
import {
  formatMessage,
  hasQuestionAnswers,
  normalizeReasoningEffort,
  readUserQuestions,
  RUNTIME_METADATA,
} from "@haoagent/shared";
import { truncateToolPreview } from "../preview.js";
import {
  DEFAULT_ROUTING_GROUP_LABEL,
  detectGatewayLabel,
  parseRoutedModelId,
  stripProviderSuffix,
} from "../routing-gateway.js";
import type {
  BackgroundTaskSnapshot,
  BackgroundTaskState,
  BackgroundTaskUsage,
  ReasoningEffort,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeModelOption,
  RuntimeReasoningEffortOption,
  ToolCallSnapshot,
} from "@haoagent/shared";
import { readClaudeContext } from "../context/claude-context.js";
import { fetchManagedCustomApiModels } from "../shared/custom-api-models.js";
import { TodoPlanTracker } from "../shared/plan-extract.js";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import { isTransientProbeError, probeCliBinary, withoutElectronRunAsNode } from "../shared/process.js";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type ReadContextUsageOptions,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

const execFileAsync = promisify(execFile);

/** Claude Code answers a queued system item (e.g. a background-task notice) with this placeholder. */
const NO_RESPONSE_TEXT = "No response requested.";
/**
 * A queued system item can produce a zero-turn result before the real answer is
 * written. Wait this long for the next message before ending the turn.
 */
const EMPTY_RESULT_GRACE_MS = 15_000;
/**
 * Grace period after a `result` when a mid-turn steer was pushed to stdin.
 * Long enough for real API/proxy TTFT if the CLI starts a follow-up turn,
 * bounded so an already-absorbed steer does not stall turn completion.
 */
const POST_STEER_RESULT_GRACE_MS = 4_000;
/** Default max cumulative wait for a single background task (60 minutes). */
const DEFAULT_BACKGROUND_TASK_MAX_WAIT_MS = 60 * 60 * 1000;
/** Default max silence without any progress/heartbeat while awaiting background tasks (10 minutes). */
const DEFAULT_BACKGROUND_TASK_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** Upper clamp for background wait timers so setTimeout never overflows 32-bit signed ms. */
const MAX_BACKGROUND_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** How long to wait for task_notification(stopped) after calling stopTask() on timeout. */
const STOP_TASK_DRAIN_MS = 3_000;
/** How long close() waits for stopTask() notifications before forcefully terminating the CLI process. */
const CLOSE_STOP_TASK_TIMEOUT_MS = 3_000;
/** Env variable respected by Claude Code CLI to disable background subagents and background shell tasks. */
const DISABLE_BACKGROUND_TASKS_ENV_KEY = "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS";
/** Maximum number of probed CLI binary versions cached for legacy degradation checks. */
const MAX_PROBED_VERSION_CACHE = 32;
/** Short grace after session_state_changed("idle") with 0 pending background tasks. */
const POST_IDLE_DRAIN_GRACE_MS = 1_500;
/** Minimum interval between throttled progress-only updates for the same task. */
const TASK_PROGRESS_THROTTLE_MS = 5_000;
/** Minimum interval between throttled subagent text/thinking preview updates per parent Agent call. */
const SUBAGENT_TEXT_THROTTLE_MS = 1_500;
/** Maximum buffered characters kept per subagent preview tail. */
const SUBAGENT_PREVIEW_BUFFER_CAP = 500;
const MCP_STARTUP_WAIT_ENV_KEY = "CLAUDE_CODE_MCP_STARTUP_WAIT_MS";
/**
 * Default first-turn MCP startup readiness budget for local Claude sessions with
 * registered stdio servers. Claude Code proceeds immediately once all MCPs connect,
 * keeps pending servers connecting in the background, and honors settings.json env
 * overrides over process env. 2000ms gives local Hub/fast stdio MCPs headroom under
 * load (750ms dropped them on the first request in local benchmarks) while capping
 * hung stdio servers ~12x below the ~28s default wait.
 */
const DEFAULT_MCP_STARTUP_WAIT_MS = "2000";

function hasEnvKey(env: NodeJS.ProcessEnv, key: string): boolean {
  const upper = key.toUpperCase();
  return Object.keys(env).some((k) => k.toUpperCase() === upper && env[k] !== undefined);
}

/**
 * A result with `num_turns: 0` and no text is not an answer: Claude Code emits
 * one for a queued notification that needs no reply, and the real turn follows.
 */
function isNoopResult(message: Record<string, unknown>): boolean {
  if (message.is_error) return false;
  if (message.num_turns !== 0) return false;
  if (typeof message.result === "string" && message.result.trim()) return false;
  const denials = message.permission_denials;
  return !Array.isArray(denials) || denials.length === 0;
}

interface TrackedBackgroundTask {
  taskId: string;
  runId?: string;
  toolUseId?: string;
  description: string;
  taskType?: string;
  subagentType?: string;
  parentTaskId?: string;
  spawnDepth?: number;
  isBackgrounded: boolean;
  ambient: boolean;
  state: BackgroundTaskState;
  startedAt: number;
  lastProgressEmitAt: number;
  lastToolName?: string;
  summary?: string;
  error?: string;
  errorIsSynthetic?: boolean;
  reason?: string;
  outputFile?: string;
  durationMs?: number;
  usage?: BackgroundTaskUsage;
}

function isTerminalTaskState(state: BackgroundTaskState): boolean {
  return state === "completed" || state === "failed" || state === "stopped";
}

function isStaleRunId(prev: string | undefined, next: string | undefined): boolean {
  return Boolean(prev && next && next < prev);
}

function parseBackgroundTaskUsage(raw: unknown): BackgroundTaskUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const totalTokens = typeof obj.total_tokens === "number" && Number.isFinite(obj.total_tokens) ? obj.total_tokens : 0;
  const toolUses = typeof obj.tool_uses === "number" && Number.isFinite(obj.tool_uses) ? obj.tool_uses : 0;
  const durationMs = typeof obj.duration_ms === "number" && Number.isFinite(obj.duration_ms) ? obj.duration_ms : 0;
  return { totalTokens, toolUses, durationMs };
}

function toBackgroundTaskSnapshot(entry: TrackedBackgroundTask): BackgroundTaskSnapshot {
  return {
    taskId: entry.taskId,
    ...(entry.runId ? { runId: entry.runId } : {}),
    ...(entry.toolUseId ? { toolUseId: entry.toolUseId } : {}),
    state: entry.state,
    description: entry.description,
    ...(entry.taskType ? { taskType: entry.taskType } : {}),
    ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
    ...(entry.parentTaskId ? { parentTaskId: entry.parentTaskId } : {}),
    ...(typeof entry.spawnDepth === "number" ? { spawnDepth: entry.spawnDepth } : {}),
    ...(entry.lastToolName ? { lastToolName: entry.lastToolName } : {}),
    ...(entry.summary ? { summary: entry.summary } : {}),
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.reason ? { reason: entry.reason } : {}),
    ...(entry.outputFile ? { outputFile: entry.outputFile } : {}),
    ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
    ...(entry.usage ? { usage: entry.usage } : {}),
  };
}

function clampTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(value), MAX_BACKGROUND_TIMEOUT_MS));
}

function formatBackgroundTimeout(kind: "max_wait" | "idle", ms: number): {
  minutes: number;
  seconds: number;
  message: string;
} {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (ms >= 60_000) {
    const key = kind === "max_wait" ? "notice.bgTaskTimeoutMaxWait" : "notice.bgTaskTimeoutIdle";
    return { minutes, seconds, message: formatMessage(key, "zh-CN", { minutes }) };
  }
  const key = kind === "max_wait" ? "notice.bgTaskTimeoutMaxWaitSeconds" : "notice.bgTaskTimeoutIdleSeconds";
  return { minutes, seconds, message: formatMessage(key, "zh-CN", { seconds }) };
}

/** Reads the next streamed message, or gives up after `timeoutMs` (0 = wait forever). */
async function nextWithin<T>(iterator: AsyncIterator<T>, timeoutMs: number): Promise<IteratorResult<T> | "timeout"> {
  const pending = iterator.next();
  if (!timeoutMs) return pending;
  const clamped = Math.max(1, Math.min(Math.floor(timeoutMs), MAX_BACKGROUND_TIMEOUT_MS));
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), clamped);
    timer.unref?.();
  });
  try {
    const step = await Promise.race([pending, expired]);
    if (step === "timeout") pending.catch(() => {});
    return step;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveClaudeExecutable(bin: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const effectiveEnv = env ?? process.env;
  if (process.platform !== "win32") {
    return locateLocalExecutables(bin, { env: effectiveEnv })[0] ?? bin;
  }
  const direct = locateLocalExecutables(bin, { env: effectiveEnv, extraWindowsExtensions: [".ps1"] })[0];
  let located = direct || (fs.existsSync(bin) ? bin : undefined);
  if (!located) {
    located = (await execFileAsync("where.exe", [bin], { timeout: 8000, env: effectiveEnv })).stdout
      .trim()
      .split(/\r?\n/)[0]
      ?.trim();
  }
  if (!located) {
    throw new Error(`未找到 claude 可执行文件 (${bin})`);
  }
  if (/\.exe$/i.test(located)) return located;
  const npmNative = path.join(path.dirname(located), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  if (fs.existsSync(npmNative)) return npmNative;
  throw new Error("Claude Agent SDK 需要 claude.exe，请在设置中指定本机原生可执行文件");
}

async function probeClaudeAutomatic(
  binary: string,
  env?: Record<string, string>
): Promise<NonNullable<RuntimeHealthInfo["automaticApproval"]>> {
  const probeEnv = withoutElectronRunAsNode({ ...process.env, ...env });
  let stdout = "";
  try {
    const res = await execFileAsync(binary, ["--help"], { timeout: 10_000, env: probeEnv });
    stdout = res.stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.warn(`[claude-sdk] automaticApproval probe failed for ${binary}: ${detail}`);
    return { available: false, reason: "探测本机 Claude Code auto 模式超时或失败，请稍后刷新重试" };
  }
  const modes = stdout.match(/--permission-mode <mode>[\s\S]*?(?=\n  --|$)/)?.[0];
  if (!modes?.includes('"auto"')) return { available: false, reason: "本机 Claude Code 不支持 auto 模式" };
  try {
    // Read the settings of the account actually in use, not always the system default.
    const configDir = env?.CLAUDE_CONFIG_DIR?.trim() || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const config = JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
    if (config.permissions?.disableAutoMode === "disable" || config.disableAutoMode === "disable") {
      return { available: false, reason: "本机 Claude Code 设置禁用了 auto 模式" };
    }
  } catch { /* A missing settings file does not disable the capability. */ }
  return { available: true };
}

/** Bounds a single stopTask() call so a hung CLI never deadlocks timeout handling or session close(). */
async function callStopTaskWithTimeout(
  activeQuery: Query | undefined,
  taskId: string,
  timeoutMs: number
): Promise<boolean> {
  if (!activeQuery || typeof activeQuery.stopTask !== "function") return false;
  const clamped = Math.max(1, Math.min(Math.floor(timeoutMs), MAX_BACKGROUND_TIMEOUT_MS));
  let timer: NodeJS.Timeout | undefined;
  let callPromise: Promise<unknown>;
  try {
    callPromise = Promise.resolve(activeQuery.stopTask(taskId));
  } catch {
    return false;
  }
  try {
    return await Promise.race([
      callPromise.then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), clamped);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Returns false only when a Claude Code CLI version is explicitly identified as < 2.0.0
 * (which predates the `task_started` / `task_notification` / `background_tasks_changed` protocol).
 * Unknown or unparseable version strings default to true so modern/custom builds are never degraded falsely.
 */
export function supportsClaudeBackgroundTaskProtocol(version?: string): boolean {
  if (!version) return true;
  const match = /(?:^|[^\d.])(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return true;
  const major = Number.parseInt(match[1], 10);
  if (!Number.isFinite(major)) return true;
  return major >= 2;
}

export function probeClaudeBackgroundTaskSupport(
  version?: string
): NonNullable<RuntimeHealthInfo["backgroundTasksSupport"]> {
  if (!supportsClaudeBackgroundTaskProtocol(version)) {
    return {
      available: false,
      reason: formatMessage("notice.claudeLegacyBgUnsupported", "zh-CN"),
      ...(version ? { version } : {}),
    };
  }
  return {
    available: true,
    ...(version ? { version } : {}),
  };
}

/** Uses the Agent SDK control stream for actual native permission requests. */
class ClaudeCodeSession implements RuntimeSession {
  readonly id = `claude_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeQuery?: Query;
  private inputQueue?: AsyncEventQueue<SDKUserMessage>;
  private steeredSinceLastResult = false;
  private turnEnded = false;
  private readonly activePendingTaskIds = new Set<string>();
  private pendingEmptyWaiters: Array<() => void> = [];
  private readonly controller = new AbortController();
  private readonly pendingApprovals = new Map<string, (allow: boolean, reason?: string, answers?: Record<string, string>) => void>();

  constructor(
    private readonly options: StartSessionOptions,
    private readonly binary: string,
    private readonly legacyBgUnsupported = false
  ) {
    this.externalSessionId = options.resumeExternalSessionId;
  }

  private notifyPendingEmpty(): void {
    if (this.activePendingTaskIds.size > 0 && !this.turnEnded) return;
    const waiters = this.pendingEmptyWaiters.splice(0, this.pendingEmptyWaiters.length);
    for (const wake of waiters) wake();
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>({
      label: "claude-sdk",
      onOverflow: () => {
        queue.push({
          type: "error",
          code: "RUNTIME_QUEUE_OVERFLOW",
          message: "Runtime event queue overflow; aborting turn to prevent memory exhaustion",
        });
        queue.end();
        void this.cancelTurn().catch(() => {});
      },
    });
    void this.run(prompt, queue);
    return queue;
  }

  private async run(prompt: string, queue: AsyncEventQueue<RuntimeEvent>): Promise<void> {
    const policy = this.options.approvalPolicy;
    // Claude Code 2.1.337 calls its CLI default mode "manual". The SDK API calls it "default".
    const mode = policy === "full-auto" ? "bypassPermissions" : policy === "auto-safe" ? "auto" : "default";
    const mcpServers: NonNullable<Options["mcpServers"]> = {};
    for (const server of this.options.mcpServers) {
      if (server.transport === "http" && server.url) {
        mcpServers[server.name] = { type: "http", url: server.url, headers: server.headers };
      } else if (server.command) {
        mcpServers[server.name] = { command: server.command, args: server.args, env: server.env };
      }
    }
    const committedTurnTexts: string[] = [];
    let turnStreamedText = "";
    let turnFallback = "";
    let hasEmittedStreamText = false;
    let needStreamTextSeparator = false;
    let lastStreamedEndedWithNewline = false;
    let resultSeen = false;
    let lastResultRaw: Record<string, unknown> | undefined;
    let usageFinished = false;
    let nativeStopReason: string | undefined;
    let nativeTurns: number | undefined;
    const thoughtState = { hasEmitted: false, needSeparator: false };
    const turnUsage = new ClaudeTurnUsage();
    const resumed = !!this.externalSessionId;
    const toolCalls = new Map<string, ToolCallSnapshot>();
    const planTracker = new TodoPlanTracker();
    const trackedTasks = new Map<string, TrackedBackgroundTask>();
    this.activePendingTaskIds.clear();
    const pendingBackgroundTasks = this.activePendingTaskIds;
    const subagentTextPreviews = new Map<string, { buffer: string; lastEmitAt: number }>();
    const maxWaitMs = clampTimeoutMs(
      this.options.runtimeConfig.backgroundTaskMaxWaitMs,
      DEFAULT_BACKGROUND_TASK_MAX_WAIT_MS
    );
    const idleTimeoutMs = clampTimeoutMs(
      this.options.runtimeConfig.backgroundTaskIdleTimeoutMs,
      DEFAULT_BACKGROUND_TASK_IDLE_TIMEOUT_MS
    );

    const commitTurnText = () => {
      if (turnStreamedText.trim()) {
        committedTurnTexts.push(turnStreamedText);
        if (hasEmittedStreamText) needStreamTextSeparator = true;
      } else if (turnFallback.trim()) {
        committedTurnTexts.push(turnFallback);
      }
      turnStreamedText = "";
      turnFallback = "";
    };

    const assembleFinalText = (): string => {
      commitTurnText();
      return committedTurnTexts.reduce((acc, part) => {
        if (!acc) return part;
        if (acc.endsWith("\n") || part.startsWith("\n")) return acc + part;
        return `${acc}\n\n${part}`;
      }, "");
    };

    const findToolCallForTask = (taskId: string, toolUseId?: string): ToolCallSnapshot | undefined => {
      if (toolUseId) {
        const direct = toolCalls.get(toolUseId);
        if (direct) return direct;
      }
      for (const tc of toolCalls.values()) {
        if (tc.backgroundTaskId === taskId) return tc;
      }
      return undefined;
    };

    const syncToolCallForTask = (
      entry: TrackedBackgroundTask,
      opts?: { forceRunning?: boolean; terminalPreview?: string }
    ): void => {
      const prev = findToolCallForTask(entry.taskId, entry.toolUseId);
      if (!prev) return;
      const bgState: ToolCallSnapshot["backgroundState"] =
        entry.state === "completed"
          ? "completed"
          : entry.state === "failed"
            ? "failed"
            : entry.state === "stopped"
              ? "stopped"
              : "running";
      const nextStatus: ToolCallSnapshot["status"] =
        entry.state === "completed"
          ? "completed"
          : entry.state === "failed" || entry.state === "stopped"
            ? "error"
            : opts?.forceRunning
              ? "running"
              : prev.status;
      const nextSummary = entry.summary || entry.lastToolName || prev.backgroundSummary;
      const nextPreview =
        opts?.terminalPreview !== undefined
          ? opts.terminalPreview || prev.resultPreview
          : prev.resultPreview;
      const updated: ToolCallSnapshot = {
        ...prev,
        status: nextStatus,
        backgroundTaskId: entry.taskId,
        backgroundState: bgState,
        ...(entry.error ? { backgroundError: entry.error } : {}),
        ...(nextSummary ? { backgroundSummary: nextSummary } : {}),
        ...(entry.usage ? { backgroundUsage: entry.usage } : {}),
        ...(typeof entry.durationMs === "number" ? { durationMs: entry.durationMs } : {}),
        ...(nextPreview ? { resultPreview: nextPreview } : {}),
      };
      if (entry.state === "completed") {
        delete updated.backgroundError;
      }
      toolCalls.set(prev.callId, updated);
      queue.push({ type: "tool_call", toolCall: updated });
    };

    const emitBackgroundWaitActivity = () => {
      const countActive = pendingBackgroundTasks.size;
      if (countActive > 0) {
        queue.push({
          type: "runtime_activity",
          phase: "background_wait",
          message: formatMessage("notice.backgroundWaitCount", "zh-CN", { count: countActive }),
        });
      }
    };

    let awaitingBackground = false;
    let awaitingNotificationTurn = false;
    let awaitingIdleDrain = false;
    let pendingQueuedTurns = 0;
    let lastBgActivityAt = Date.now();
    let bgFailure:
      | { code: string; message: string; params?: Record<string, string | number | boolean> }
      | undefined;
    let baseline: ReturnType<typeof parseClaudeBaseline>;

    const handleBackgroundSystemMessage = (
      raw: Record<string, unknown>,
      opts?: { suppressNotificationTurnTaskIds?: ReadonlySet<string> }
    ): { handled: boolean; isActivity: boolean } => {
      if (raw.type !== "system") return { handled: false, isActivity: false };
      const subtype = String(raw.subtype || "");
      const now = Date.now();

      if (subtype === "task_started") {
        const taskId = typeof raw.task_id === "string" ? raw.task_id : "";
        if (!taskId) return { handled: true, isActivity: false };
        const runId = typeof raw.run_id === "string" ? raw.run_id : undefined;
        const prev = trackedTasks.get(taskId);
        if (isStaleRunId(prev?.runId, runId)) return { handled: true, isActivity: false };
        const toolUseId = typeof raw.tool_use_id === "string" ? raw.tool_use_id : prev?.toolUseId;
        const taskType = typeof raw.task_type === "string" ? raw.task_type : prev?.taskType;
        const linkedTool = toolUseId ? toolCalls.get(toolUseId) : undefined;
        const ambient = Boolean(raw.ambient || raw.skip_transcript);
        const isBackgrounded =
          raw.is_backgrounded === true ||
          (raw.is_backgrounded !== false &&
            (linkedTool?.args?.run_in_background === true ||
              taskType === "mcp_task" ||
              taskType === "local_workflow"));
        const entry: TrackedBackgroundTask = {
          taskId,
          runId,
          toolUseId,
          description:
            typeof raw.description === "string" && raw.description.trim()
              ? raw.description.trim()
              : prev?.description ?? "",
          taskType,
          subagentType: typeof raw.subagent_type === "string" ? raw.subagent_type : prev?.subagentType,
          parentTaskId: typeof raw.parent_task_id === "string" ? raw.parent_task_id : prev?.parentTaskId,
          spawnDepth: typeof raw.spawn_depth === "number" ? raw.spawn_depth : prev?.spawnDepth,
          isBackgrounded,
          ambient,
          state: "started",
          startedAt: prev && prev.runId === runId ? prev.startedAt : now,
          lastProgressEmitAt: 0,
        };
        trackedTasks.set(taskId, entry);
        if (isBackgrounded && !ambient) {
          pendingBackgroundTasks.add(taskId);
          syncToolCallForTask(entry, { forceRunning: true });
          queue.push({
            type: "task_update",
            task: toBackgroundTaskSnapshot(entry),
            activeCount: pendingBackgroundTasks.size,
          });
          if (awaitingBackground) emitBackgroundWaitActivity();
        }
        return { handled: true, isActivity: !ambient };
      }

      if (subtype === "task_progress") {
        const taskId = typeof raw.task_id === "string" ? raw.task_id : "";
        if (!taskId) return { handled: true, isActivity: false };
        const runId = typeof raw.run_id === "string" ? raw.run_id : undefined;
        const prev = trackedTasks.get(taskId);
        if (isStaleRunId(prev?.runId, runId)) return { handled: true, isActivity: false };
        if (prev && isTerminalTaskState(prev.state) && (!runId || runId === prev.runId)) {
          return { handled: true, isActivity: false };
        }
        const usage = parseBackgroundTaskUsage(raw.usage);
        const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : undefined;
        const lastToolName =
          typeof raw.last_tool_name === "string" && raw.last_tool_name.trim()
            ? raw.last_tool_name.trim()
            : undefined;
        const prevSummary = prev?.summary;
        const prevToolName = prev?.lastToolName;
        const prevToolUses = prev?.usage?.toolUses;
        const entry: TrackedBackgroundTask = prev ?? {
          taskId,
          runId,
          toolUseId: typeof raw.tool_use_id === "string" ? raw.tool_use_id : undefined,
          description: typeof raw.description === "string" ? raw.description : "",
          subagentType: typeof raw.subagent_type === "string" ? raw.subagent_type : undefined,
          isBackgrounded: pendingBackgroundTasks.has(taskId),
          ambient: false,
          state: "progress",
          startedAt: now,
          lastProgressEmitAt: 0,
        };
        if (runId) entry.runId = runId;
        if (typeof raw.tool_use_id === "string" && !entry.toolUseId) entry.toolUseId = raw.tool_use_id;
        if (typeof raw.description === "string" && raw.description.trim()) entry.description = raw.description.trim();
        if (typeof raw.subagent_type === "string") entry.subagentType = raw.subagent_type;
        if (!isTerminalTaskState(entry.state)) entry.state = "progress";
        if (usage) {
          entry.usage = usage;
          entry.durationMs = usage.durationMs;
        }
        if (lastToolName) entry.lastToolName = lastToolName;
        if (summary) entry.summary = summary;
        trackedTasks.set(taskId, entry);

        if (!entry.ambient) {
          const meaningfulChange =
            (summary && summary !== prevSummary) ||
            (lastToolName && lastToolName !== prevToolName) ||
            (usage && usage.toolUses !== prevToolUses);
          if (!entry.lastProgressEmitAt || meaningfulChange || now - entry.lastProgressEmitAt >= TASK_PROGRESS_THROTTLE_MS) {
            entry.lastProgressEmitAt = now;
            if (entry.isBackgrounded) {
              syncToolCallForTask(entry, { forceRunning: !isTerminalTaskState(entry.state) });
            }
            queue.push({
              type: "task_update",
              task: toBackgroundTaskSnapshot(entry),
              activeCount: pendingBackgroundTasks.size,
            });
          }
          if (awaitingBackground && pendingBackgroundTasks.size > 0) {
            emitBackgroundWaitActivity();
          } else {
            queue.push({ type: "runtime_activity" });
          }
        }
        return { handled: true, isActivity: !entry.ambient };
      }

      if (subtype === "task_updated") {
        const taskId = typeof raw.task_id === "string" ? raw.task_id : "";
        if (!taskId) return { handled: true, isActivity: false };
        const runId = typeof raw.run_id === "string" ? raw.run_id : undefined;
        const prev = trackedTasks.get(taskId);
        if (isStaleRunId(prev?.runId, runId)) return { handled: true, isActivity: false };
        const patch = (raw.patch && typeof raw.patch === "object" ? raw.patch : {}) as Record<string, unknown>;
        const entry: TrackedBackgroundTask = prev ?? {
          taskId,
          runId,
          description: typeof patch.description === "string" ? patch.description : "",
          isBackgrounded: patch.is_backgrounded === true,
          ambient: false,
          state: "started",
          startedAt: now,
          lastProgressEmitAt: 0,
        };
        if (runId) entry.runId = runId;
        if (typeof patch.description === "string" && patch.description.trim()) {
          entry.description = patch.description.trim();
        }
        if (typeof patch.error === "string" && patch.error.trim()) {
          entry.error = patch.error.trim();
          entry.errorIsSynthetic = false;
        }
        const wasBackgrounded = entry.isBackgrounded;
        if (patch.is_backgrounded === true) {
          entry.isBackgrounded = true;
        }
        trackedTasks.set(taskId, entry);
        if (!wasBackgrounded && entry.isBackgrounded && !entry.ambient && !isTerminalTaskState(entry.state)) {
          pendingBackgroundTasks.add(taskId);
          syncToolCallForTask(entry, { forceRunning: true });
          queue.push({
            type: "task_update",
            task: toBackgroundTaskSnapshot(entry),
            activeCount: pendingBackgroundTasks.size,
          });
          if (awaitingBackground) emitBackgroundWaitActivity();
        }
        return { handled: true, isActivity: !entry.ambient };
      }

      if (subtype === "task_notification") {
        const taskId = typeof raw.task_id === "string" ? raw.task_id : "";
        if (!taskId) return { handled: true, isActivity: false };
        const runId = typeof raw.run_id === "string" ? raw.run_id : undefined;
        const prev = trackedTasks.get(taskId);
        if (isStaleRunId(prev?.runId, runId)) return { handled: true, isActivity: false };
        const statusRaw = String(raw.status || "completed");
        const status: "completed" | "failed" | "stopped" =
          statusRaw === "failed" ? "failed" : statusRaw === "stopped" ? "stopped" : "completed";
        const isDuplicateTerminal = Boolean(
          prev &&
            isTerminalTaskState(prev.state) &&
            !prev.errorIsSynthetic &&
            (!runId || runId === prev.runId) &&
            prev.state === status
        );
        if (isDuplicateTerminal) {
          return { handled: true, isActivity: false };
        }
        const ambient = Boolean(raw.ambient || raw.skip_transcript || prev?.ambient);
        const toolUseId = typeof raw.tool_use_id === "string" ? raw.tool_use_id : prev?.toolUseId;
        const reason = typeof raw.reason === "string" ? raw.reason : undefined;
        const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim() : prev?.summary;
        const outputFile = typeof raw.output_file === "string" && raw.output_file.trim() ? raw.output_file : prev?.outputFile;
        const usage = parseBackgroundTaskUsage(raw.usage) ?? prev?.usage;
        const durationMs =
          typeof raw.duration_ms === "number" && Number.isFinite(raw.duration_ms)
            ? raw.duration_ms
            : usage?.durationMs ?? prev?.durationMs;
        const realPrevError = prev?.error && !prev.errorIsSynthetic ? prev.error : undefined;
        const errorText =
          status === "completed"
            ? undefined
            : realPrevError ||
              summary ||
              reason ||
              formatMessage(status === "failed" ? "notice.bgTaskFailed" : "notice.bgTaskStopped", "zh-CN");
        const entry: TrackedBackgroundTask = {
          ...(prev ?? {
            taskId,
            description: summary || "",
            isBackgrounded: true,
            ambient,
            startedAt: now,
            lastProgressEmitAt: now,
          }),
          taskId,
          runId: runId ?? prev?.runId,
          toolUseId,
          taskType: typeof raw.task_type === "string" ? raw.task_type : prev?.taskType,
          ambient,
          state: status,
          summary,
          reason,
          outputFile,
          usage,
          durationMs,
          error: errorText,
          errorIsSynthetic: false,
        };
        trackedTasks.set(taskId, entry);
        pendingBackgroundTasks.delete(taskId);
        if (pendingBackgroundTasks.size === 0) this.notifyPendingEmpty();

        const terminalPreview = summary ? truncateToolPreview(summary) : errorText ? truncateToolPreview(errorText) : undefined;
        syncToolCallForTask(entry, { terminalPreview });
        if (!ambient) {
          queue.push({
            type: "task_update",
            task: toBackgroundTaskSnapshot(entry),
            activeCount: pendingBackgroundTasks.size,
          });
        }
        const noTurnExpected =
          Boolean(opts?.suppressNotificationTurnTaskIds?.has(taskId)) ||
          reason === "unfinished_at_resume" ||
          reason === "worker_restart";
        if (!ambient && !noTurnExpected && awaitingBackground) {
          awaitingNotificationTurn = true;
        }
        if (awaitingBackground) {
          if (pendingBackgroundTasks.size > 0) {
            emitBackgroundWaitActivity();
          } else if (awaitingNotificationTurn) {
            queue.push({ type: "runtime_activity", phase: "thinking" });
          }
        }
        return { handled: true, isActivity: !ambient };
      }

      if (subtype === "background_tasks_changed") {
        const tasksList = Array.isArray(raw.tasks) ? (raw.tasks as Array<Record<string, unknown>>) : [];
        const liveIds = new Set<string>();
        for (const item of tasksList) {
          const taskId = typeof item.task_id === "string" ? item.task_id : "";
          if (!taskId || item.ambient) continue;
          const runId = typeof item.run_id === "string" ? item.run_id : undefined;
          const prev = trackedTasks.get(taskId);
          if (isStaleRunId(prev?.runId, runId)) continue;
          if (prev && isTerminalTaskState(prev.state) && (!runId || runId === prev.runId)) continue;
          liveIds.add(taskId);
          const wasPending = pendingBackgroundTasks.has(taskId);
          let entry: TrackedBackgroundTask;
          if (!prev) {
            entry = {
              taskId,
              runId,
              description: typeof item.description === "string" ? item.description : "",
              taskType: typeof item.task_type === "string" ? item.task_type : undefined,
              subagentType: typeof item.subagent_type === "string" ? item.subagent_type : undefined,
              parentTaskId: typeof item.parent_task_id === "string" ? item.parent_task_id : undefined,
              isBackgrounded: true,
              ambient: false,
              state: "started",
              startedAt: now,
              lastProgressEmitAt: 0,
            };
            trackedTasks.set(taskId, entry);
          } else {
            entry = prev;
            entry.isBackgrounded = true;
            entry.ambient = false;
            if (runId) entry.runId = runId;
          }
          pendingBackgroundTasks.add(taskId);
          if (!wasPending) {
            syncToolCallForTask(entry, { forceRunning: true });
            queue.push({
              type: "task_update",
              task: toBackgroundTaskSnapshot(entry),
              activeCount: pendingBackgroundTasks.size,
            });
          }
        }
        for (const existingId of [...pendingBackgroundTasks]) {
          if (!liveIds.has(existingId)) {
            pendingBackgroundTasks.delete(existingId);
            const entry = trackedTasks.get(existingId);
            if (entry && !isTerminalTaskState(entry.state)) {
              entry.state = "stopped";
              if (!entry.error) {
                entry.error = formatMessage("notice.bgTaskExitedEarly", "zh-CN");
                entry.errorIsSynthetic = true;
              }
              syncToolCallForTask(entry, { terminalPreview: entry.error });
              queue.push({
                type: "task_update",
                task: toBackgroundTaskSnapshot(entry),
                activeCount: pendingBackgroundTasks.size,
              });
            }
          }
        }
        if (pendingBackgroundTasks.size === 0) this.notifyPendingEmpty();
        if (awaitingBackground && pendingBackgroundTasks.size > 0) {
          emitBackgroundWaitActivity();
        }
        return { handled: true, isActivity: true };
      }

      if (subtype === "session_state_changed") {
        if (
          raw.state === "idle" &&
          awaitingBackground &&
          pendingBackgroundTasks.size === 0 &&
          pendingQueuedTurns === 0 &&
          !awaitingNotificationTurn &&
          !this.steeredSinceLastResult
        ) {
          awaitingIdleDrain = true;
        }
        return { handled: true, isActivity: raw.state !== "idle" };
      }

      return { handled: false, isActivity: false };
    };
    const pushApproval = (toolName: string, input: Record<string, unknown>, context: { signal: AbortSignal; decisionReason?: string }) =>
      new Promise<PermissionResult>((resolve) => {
        const isQuestion = toolName === "AskUserQuestion";
        const questions = isQuestion ? readUserQuestions(input) : [];
        if (isQuestion && !questions.length) {
          resolve({ behavior: "deny", message: "提问格式无效，请重新提供问题和选项。" });
          return;
        }
        const approvalId = `apr_${crypto.randomBytes(12).toString("hex")}`;
        const onAbort = () => settle(false, "轮次已结束");
        const settle = (allow: boolean, reason?: string, answers?: Record<string, string>) => {
          this.pendingApprovals.delete(approvalId);
          context.signal.removeEventListener("abort", onAbort);
          if (!allow || this.controller.signal.aborted || context.signal.aborted) {
            resolve({ behavior: "deny", message: reason || (isQuestion ? "用户跳过了提问" : "用户拒绝了本次操作") });
          } else if (isQuestion && !hasQuestionAnswers(questions, answers)) {
            resolve({ behavior: "deny", message: "没有收到完整回答" });
          } else {
            resolve({ behavior: "allow", updatedInput: isQuestion ? { ...input, answers } : input });
          }
        };
        if (context.signal.aborted || this.controller.signal.aborted) return settle(false);
        this.pendingApprovals.set(approvalId, settle);
        context.signal.addEventListener("abort", onAbort, { once: true });
        queue.push({
          type: "approval_request", approvalId, signal: context.signal,
          actionType: isQuestion ? "human_input" : /^(Bash|PowerShell)$/.test(toolName) ? "command" : /^(Write|Edit|NotebookEdit)$/.test(toolName)
            ? "file_write" : toolName.startsWith("mcp__") ? "mcp_tool" : "other",
          summary: isQuestion ? questions[0].question : `${toolName}${typeof input.command === "string" ? `: ${input.command}` : ""}`,
          detail: { toolName, input, reason: context.decisionReason },
        });
      });
    try {
      const configuredEffort = normalizeReasoningEffort(this.options.runtimeConfig.reasoningEffort, {
        canonicalizeAliases: true,
      });
      const thinkingOff = configuredEffort === "none" || configuredEffort === "off";
      const reviewSettings = this.options.reviewOnly && !this.options.transport ? readClaudeReviewSettings() : undefined;
      const configuredModel =
        this.options.runtimeConfig.model?.trim() || reviewSettings?.model || undefined;
      const isRemoteTransport = Boolean(this.options.transport);
      const runtimeEnv = this.options.runtimeConfig.env;
      const mergedEnv = isRemoteTransport
        ? { ...reviewSettings?.env, ...runtimeEnv }
        : withoutElectronRunAsNode({ ...process.env, ...reviewSettings?.env, ...runtimeEnv });
      // Claude Code keeps connecting in the background after this initial wait and spawns a
      // fresh CLI per sendTurn (including resumed turns). Apply the cap to local chats with
      // registered stdio servers while preserving any explicit env override (case-insensitive).
      const hasStdioMcp = this.options.mcpServers.some(
        (server) => server.transport !== "http" && Boolean(server.command)
      );
      const shortMcpStartupWait = !this.options.reviewOnly && !this.options.hostId
        && !isRemoteTransport && hasStdioMcp && !hasEnvKey(mergedEnv, MCP_STARTUP_WAIT_ENV_KEY);
      const disableBgTasks =
        !this.options.reviewOnly &&
        Boolean(this.options.runtimeConfig.disableBackgroundTasks || this.legacyBgUnsupported);
      const effectiveEnv: Record<string, string | undefined> = {
        ...mergedEnv,
        ...(shortMcpStartupWait ? { [MCP_STARTUP_WAIT_ENV_KEY]: DEFAULT_MCP_STARTUP_WAIT_MS } : {}),
        ...(disableBgTasks && !hasEnvKey(mergedEnv, DISABLE_BACKGROUND_TASKS_ENV_KEY)
          ? { [DISABLE_BACKGROUND_TASKS_ENV_KEY]: "1" }
          : {}),
      };
      const baseSystemPrompt = this.options.systemPrompt;
      const effectiveSystemPrompt =
        disableBgTasks && !baseSystemPrompt.includes("run_in_background")
          ? baseSystemPrompt
            ? `${baseSystemPrompt}\n\n${formatMessage("notice.claudeDisableBgPrompt", "zh-CN")}`
            : formatMessage("notice.claudeDisableBgPrompt", "zh-CN")
          : baseSystemPrompt;
      const options: Options = {
        cwd: this.options.cwd,
        env: effectiveEnv,
        pathToClaudeCodeExecutable: this.binary,
        ...(this.options.transport
          ? {
              spawnClaudeCodeProcess: (spawnOpts) =>
                this.options.transport!.spawn({
                  command: spawnOpts.command,
                  args: spawnOpts.args,
                  cwd: spawnOpts.cwd || this.options.cwd,
                  env: spawnOpts.env,
                  signal: spawnOpts.signal,
                }),
            }
          : {}),
        abortController: this.controller,
        ...(this.externalSessionId ? { resume: this.externalSessionId } : {}),
        systemPrompt: { type: "preset", preset: "claude_code", append: effectiveSystemPrompt },
        model: configuredModel,
        ...(thinkingOff
          ? { thinking: { type: "disabled" as const } }
          : configuredEffort
            ? { effort: configuredEffort as Options["effort"] }
            : {}),
        permissionMode: mode,
        allowDangerouslySkipPermissions: mode === "bypassPermissions",
        permissionPrompts: "host",
        canUseTool: pushApproval,
        includePartialMessages: true,
        ...(!this.options.reviewOnly ? { forwardSubagentText: true } : {}),
        ...(this.options.disallowedTools?.length ? { disallowedTools: this.options.disallowedTools } : {}),
        mcpServers,
        ...(this.options.reviewOnly && {
          systemPrompt: this.options.systemPrompt,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: [],
          settings: { disableAllHooks: true },
          persistSession: false,
          maxTurns: 1,
          maxBudgetUsd: 0.25,
          canUseTool: async () => ({ behavior: "deny" as const, message: "只读问答不允许调用工具" }),
        }),
      };
      baseline = !this.externalSessionId ? undefined
        : isRemoteTransport
          ? parseClaudeBaseline(this.externalSessionId,
              await this.options.readClaudeCostState?.(this.externalSessionId).catch(() => undefined) ?? "")
          : await readClaudeBaseline(this.externalSessionId, this.options.cwd, options.env?.CLAUDE_CONFIG_DIR);
      this.turnEnded = false;
      this.steeredSinceLastResult = false;
      if (this.options.reviewOnly) {
        this.activeQuery = query({ prompt, options });
      } else {
        const inputQueue = new AsyncEventQueue<SDKUserMessage>();
        this.inputQueue = inputQueue;
        inputQueue.push({
          type: "user",
          session_id: this.externalSessionId ?? "",
          message: { role: "user", content: [{ type: "text", text: prompt }] },
          parent_tool_use_id: null,
        });
        this.activeQuery = query({ prompt: inputQueue, options });
      }
      const iterator = this.activeQuery[Symbol.asyncIterator]();

      const stopPendingTasksAndDrain = async (
        targetIds: string[],
        stopReasonMessage: string
      ): Promise<void> => {
        if (targetIds.length === 0) return;
        const targetIdSet = new Set(targetIds);
        const perStopTimeoutMs = Math.min(STOP_TASK_DRAIN_MS, Math.max(150, idleTimeoutMs));
        await Promise.all(
          targetIds.map((taskId) => callStopTaskWithTimeout(this.activeQuery, taskId, perStopTimeoutMs))
        );
        const drainDeadline = Date.now() + perStopTimeoutMs;
        while (targetIds.some((id) => pendingBackgroundTasks.has(id))) {
          const remaining = drainDeadline - Date.now();
          if (remaining <= 0) break;
          const step = await nextWithin(iterator, remaining);
          if (step === "timeout" || step.done) break;
          const drainRaw = step.value as unknown as Record<string, unknown>;
          handleBackgroundSystemMessage(drainRaw, { suppressNotificationTurnTaskIds: targetIdSet });
        }
        for (const taskId of targetIds) {
          if (!pendingBackgroundTasks.has(taskId)) continue;
          pendingBackgroundTasks.delete(taskId);
          const entry = trackedTasks.get(taskId);
          if (entry && !isTerminalTaskState(entry.state)) {
            entry.state = "stopped";
            entry.error = stopReasonMessage;
            entry.errorIsSynthetic = false;
            syncToolCallForTask(entry, { terminalPreview: stopReasonMessage });
            queue.push({
              type: "task_update",
              task: toBackgroundTaskSnapshot(entry),
              activeCount: pendingBackgroundTasks.size,
            });
          }
        }
      };

      let noopResults = 0;
      let awaitingAfterNoop = false;
      let awaitingAfterSteerResult = false;
      for (;;) {
        const now = Date.now();
        // Check per-task max wait cap even when heartbeats keep resetting the idle timer.
        if (awaitingBackground && pendingBackgroundTasks.size > 0) {
          const expiredIds: string[] = [];
          for (const taskId of pendingBackgroundTasks) {
            const entry = trackedTasks.get(taskId);
            if (entry && now - entry.startedAt >= maxWaitMs) {
              expiredIds.push(taskId);
            }
          }
          if (expiredIds.length > 0) {
            const { minutes, seconds, message: timeoutMsg } = formatBackgroundTimeout("max_wait", maxWaitMs);
            queue.push({ type: "runtime_notice", message: timeoutMsg });
            await stopPendingTasksAndDrain(expiredIds, timeoutMsg);
            bgFailure = {
              code: "CLAUDE_BG_TASK_TIMEOUT",
              message: timeoutMsg,
              params: { reason: "max_wait", minutes, seconds, count: expiredIds.length },
            };
            if (pendingBackgroundTasks.size === 0) {
              this.inputQueue?.end();
              this.inputQueue = undefined;
              break;
            }
          }
        }

        // Only wait with a deadline after a skipped noop result, a post-steer result,
        // an idle-drain signal, or while awaiting background tasks / queued follow-up turns.
        let timeoutMs = 0;
        let waitingKind: "none" | "noop" | "steer" | "idle_drain" | "bg" = "none";
        if (awaitingAfterNoop) {
          timeoutMs = EMPTY_RESULT_GRACE_MS;
          waitingKind = "noop";
        } else if (awaitingAfterSteerResult) {
          timeoutMs = POST_STEER_RESULT_GRACE_MS;
          waitingKind = "steer";
        } else if (awaitingIdleDrain) {
          timeoutMs = Math.min(POST_IDLE_DRAIN_GRACE_MS, idleTimeoutMs);
          waitingKind = "idle_drain";
        } else if (awaitingBackground || pendingQueuedTurns > 0 || awaitingNotificationTurn) {
          const idleRemaining = Math.max(1, lastBgActivityAt + idleTimeoutMs - now);
          let maxWaitRemaining = Number.POSITIVE_INFINITY;
          for (const taskId of pendingBackgroundTasks) {
            const entry = trackedTasks.get(taskId);
            if (entry) {
              maxWaitRemaining = Math.min(maxWaitRemaining, Math.max(1, entry.startedAt + maxWaitMs - now));
            }
          }
          timeoutMs = Math.min(idleRemaining, maxWaitRemaining);
          waitingKind = "bg";
        }

        const step = await nextWithin(iterator, timeoutMs);
        if (step === "timeout") {
          if (waitingKind === "steer" || waitingKind === "idle_drain") {
            this.inputQueue?.end();
            this.inputQueue = undefined;
            break;
          }
          if (waitingKind === "bg") {
            const expiredNow = Date.now();
            const maxWaitExpiredIds: string[] = [];
            for (const taskId of pendingBackgroundTasks) {
              const entry = trackedTasks.get(taskId);
              if (entry && expiredNow - entry.startedAt >= maxWaitMs) {
                maxWaitExpiredIds.push(taskId);
              }
            }
            const isMaxWait = maxWaitExpiredIds.length > 0;
            const targetIds = isMaxWait ? maxWaitExpiredIds : [...pendingBackgroundTasks];
            const durationMs = isMaxWait ? maxWaitMs : idleTimeoutMs;
            const { minutes, seconds, message: timeoutMsg } = formatBackgroundTimeout(
              isMaxWait ? "max_wait" : "idle",
              durationMs
            );
            queue.push({ type: "runtime_notice", message: timeoutMsg });
            await stopPendingTasksAndDrain(targetIds, timeoutMsg);
            bgFailure = {
              code: "CLAUDE_BG_TASK_TIMEOUT",
              message: timeoutMsg,
              params: {
                reason: isMaxWait ? "max_wait" : "idle",
                minutes,
                seconds,
                count: Math.max(1, targetIds.length),
              },
            };
            this.inputQueue?.end();
            this.inputQueue = undefined;
            break;
          }
          break;
        }
        if (step.done) break;
        const message = step.value;
        if (message.type === "system" && message.subtype === "api_retry") {
          awaitingAfterNoop = false;
          awaitingAfterSteerResult = false;
          awaitingIdleDrain = false;
          lastBgActivityAt = Date.now();
          const cause = message.error_status ? `HTTP ${message.error_status}` :
            message.error === "unknown" ? "未返回具体错误信息" : message.error;
          const delay = Math.ceil(message.retry_delay_ms / 1000);
          queue.push({ type: "runtime_notice", message:
            `Claude Code 请求未成功（${cause}），${delay} 秒后重试（${message.attempt}/${message.max_retries}）。请检查网络或中转服务。` });
          continue;
        }
        if (message.type === "tool_progress") {
          awaitingAfterNoop = false;
          awaitingAfterSteerResult = false;
          awaitingIdleDrain = false;
          lastBgActivityAt = Date.now();
          queue.push({ type: "runtime_activity" });
          continue;
        }
        if (message.type === "system" && (message.subtype === "init" || message.subtype === "status")) {
          const applied = message.permissionMode as string | undefined;
          if (applied && applied !== mode && !(mode === "default" && applied === "manual")) {
            throw new Error(`Claude Code 未采用所选权限模式（${applied}），请检查版本、模型或管理员设置`);
          }
          if (this.externalSessionId && message.session_id !== this.externalSessionId) {
            throw new Error("Claude Code 未恢复预期的原生会话");
          }
          if (message.subtype === "status" && (message as { status?: unknown }).status === "compacting") {
            queue.push({ type: "runtime_activity", phase: "compacting" });
          }
        }
        const raw = message as unknown as Record<string, unknown>;
        const bgResult = handleBackgroundSystemMessage(raw);
        if (bgResult.handled) {
          if (bgResult.isActivity) {
            awaitingAfterNoop = false;
            awaitingAfterSteerResult = false;
            if (raw.subtype !== "session_state_changed") {
              awaitingIdleDrain = false;
            }
            lastBgActivityAt = Date.now();
          }
          continue;
        }
        awaitingAfterNoop = false;
        awaitingAfterSteerResult = false;
        awaitingIdleDrain = false;
        lastBgActivityAt = Date.now();
        const live = turnUsage.observe(raw);
        if (live) queue.push(live);
        this.handleStreamJson(
          raw,
          queue,
          toolCalls,
          planTracker,
          thoughtState,
          subagentTextPreviews,
          (text) => {
            let emitted = text;
            if (needStreamTextSeparator && text.trim().length > 0) {
              if (!text.startsWith("\n") && !lastStreamedEndedWithNewline) {
                emitted = `\n\n${text}`;
              }
              needStreamTextSeparator = false;
            }
            turnStreamedText += emitted;
            if (emitted.trim().length > 0) hasEmittedStreamText = true;
            lastStreamedEndedWithNewline = emitted.endsWith("\n");
            return emitted;
          },
          // The placeholder is not an answer; never surface it as the turn's text.
          (text) => { if (text && text.trim() !== NO_RESPONSE_TEXT) turnFallback = text; }
        );
        if (message.type === "result") {
          // A queued background-task notice can end as a zero-turn result while
          // the user's own prompt is still being answered. Skipping it keeps the
          // real reply (and its tool calls) instead of reporting an empty turn.
          if (isNoopResult(raw)) {
            noopResults++;
            if (pendingBackgroundTasks.size === 0 && !awaitingBackground) {
              awaitingAfterNoop = true;
            }
            continue;
          }
          lastResultRaw = raw;
          commitTurnText();
          resultSeen = true;
          nativeStopReason = message.stop_reason ?? message.subtype;
          nativeTurns = (nativeTurns ?? 0) + (typeof message.num_turns === "number" ? message.num_turns : 0);
          const errors = "errors" in message ? message.errors.join("; ") : "result" in message ? message.result : "";
          if (message.is_error) throw new Error(errors || assembleFinalText() || "Claude Code 执行失败");
          if (mode === "auto" && message.permission_denials?.some((denial) => denial.auto_mode_unchecked)) {
            throw new Error("Claude Code 自动审查未能给出判定，相关操作已由代理拦截");
          }
          const queuedTurnCount =
            typeof raw.queued_turn_count === "number" && raw.queued_turn_count > 0
              ? raw.queued_turn_count
              : 0;
          pendingQueuedTurns = queuedTurnCount;
          awaitingNotificationTurn = false;
          if (pendingBackgroundTasks.size > 0) {
            awaitingBackground = true;
            lastBgActivityAt = Date.now();
            emitBackgroundWaitActivity();
            continue;
          }
          if (pendingQueuedTurns > 0) {
            awaitingBackground = true;
            lastBgActivityAt = Date.now();
            continue;
          }
          if (this.steeredSinceLastResult) {
            this.steeredSinceLastResult = false;
            awaitingAfterSteerResult = true;
            continue;
          }
          this.inputQueue?.end();
          this.inputQueue = undefined;
          break;
        }
      }
      // If the CLI stream ended while background tasks were still pending, never report
      // a silent normal completion: mark those tasks interrupted and surface an explicit error.
      if (!this.controller.signal.aborted && !bgFailure && pendingBackgroundTasks.size > 0) {
        const unfinishedIds = [...pendingBackgroundTasks];
        const interruptReason = formatMessage("notice.bgTaskInterruptedDetail", "zh-CN");
        for (const taskId of unfinishedIds) {
          pendingBackgroundTasks.delete(taskId);
          const entry = trackedTasks.get(taskId);
          if (entry && !isTerminalTaskState(entry.state)) {
            entry.state = "stopped";
            entry.error = interruptReason;
            syncToolCallForTask(entry, { terminalPreview: interruptReason });
            queue.push({
              type: "task_update",
              task: toBackgroundTaskSnapshot(entry),
              activeCount: pendingBackgroundTasks.size,
            });
          }
        }
        bgFailure = {
          code: "CLAUDE_BG_TASK_INTERRUPTED",
          message: formatMessage("notice.bgTaskInterrupted", "zh-CN", { count: unfinishedIds.length }),
          params: { count: unfinishedIds.length },
        };
      }
      const assembledFinalText = assembleFinalText();
      // Finalize cumulative usage once at wrap-up.
      if (resultSeen && !usageFinished) {
        usageFinished = true;
        for (const event of turnUsage.finish(lastResultRaw ?? {}, resumed, baseline)) queue.push(event);
      } else if (!resultSeen && this.controller.signal.aborted && !usageFinished) {
        usageFinished = true;
        for (const event of turnUsage.finish({}, resumed)) queue.push(event);
      }
      if (bgFailure && !this.controller.signal.aborted) {
        if (!usageFinished) {
          usageFinished = true;
          for (const event of turnUsage.finish({}, resumed)) queue.push(event);
        }
        queue.push({
          type: "error",
          code: bgFailure.code,
          message: bgFailure.message,
          ...(bgFailure.params ? { params: bgFailure.params } : {}),
        });
        queue.push({
          type: "turn_complete",
          stopReason: "error",
          finalText: assembledFinalText,
          nativeStopReason,
          nativeTurns,
        });
        return;
      }
      // Only queued system items answered themselves. Report a clean empty turn
      // so the host can retry, instead of a hard "no result" failure.
      if (!resultSeen && !this.controller.signal.aborted) {
        if (!noopResults) throw new Error("Claude Code 未返回执行结果");
        queue.push({ type: "turn_complete", stopReason: "end_turn", nativeStopReason: "success",
          nativeTurns: 0, finalText: "" });
        return;
      }
      queue.push({ type: "turn_complete", stopReason: this.controller.signal.aborted ? "cancelled" : "end_turn",
        finalText: assembledFinalText, nativeStopReason, nativeTurns });
    } catch (error) {
      if (!usageFinished) {
        usageFinished = true;
        for (const event of turnUsage.finish(lastResultRaw ?? {}, resumed, resultSeen ? baseline : undefined)) {
          queue.push(event);
        }
      }
      if (!this.controller.signal.aborted) queue.push({ type: "error", code: "CLAUDE_TURN_ERROR",
        message: error instanceof Error ? error.message : String(error) });
      queue.push({ type: "turn_complete", stopReason: this.controller.signal.aborted ? "cancelled" : "error",
        finalText: assembleFinalText() });
    } finally {
      this.turnEnded = true;
      this.activePendingTaskIds.clear();
      this.notifyPendingEmpty();
      this.inputQueue?.end();
      this.inputQueue = undefined;
      for (const settle of this.pendingApprovals.values()) settle(false);
      this.activeQuery?.close();
      this.activeQuery = undefined;
      queue.end();
    }
  }

  async steerTurn(prompt: string): Promise<void> {
    if (!this.inputQueue || !this.activeQuery || this.turnEnded || this.controller.signal.aborted) {
      throw new Error("当前轮次尚未就绪或已结束");
    }
    this.steeredSinceLastResult = true;
    this.inputQueue.push({
      type: "user",
      session_id: this.externalSessionId ?? "",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
      parent_tool_use_id: null,
      priority: "now",
    });
  }

  async resolveApproval(id: string, decision: "allow" | "deny", reason?: string, answers?: Record<string, string>): Promise<void> {
    const settle = this.pendingApprovals.get(id);
    if (!settle || this.controller.signal.aborted) throw new Error("运行时提问或审批已结束");
    settle(decision === "allow", reason, answers);
  }

  async cancelTurn(): Promise<void> {
    this.controller.abort();
    this.inputQueue?.end();
    this.inputQueue = undefined;
    for (const settle of this.pendingApprovals.values()) settle(false);
    this.activeQuery?.close();
  }

  async close(): Promise<void> {
    if (
      this.activeQuery &&
      typeof this.activeQuery.stopTask === "function" &&
      this.activePendingTaskIds.size > 0 &&
      !this.turnEnded &&
      !this.controller.signal.aborted
    ) {
      const pendingIds = [...this.activePendingTaskIds];
      const deadline = Date.now() + CLOSE_STOP_TASK_TIMEOUT_MS;
      const results = await Promise.all(
        pendingIds.map((id) => callStopTaskWithTimeout(this.activeQuery, id, CLOSE_STOP_TASK_TIMEOUT_MS))
      );
      const anySucceeded = results.some(Boolean);
      const remainingMs = deadline - Date.now();
      if (anySucceeded && remainingMs > 0 && this.activePendingTaskIds.size > 0 && !this.turnEnded) {
        await new Promise<void>((resolve) => {
          if (this.activePendingTaskIds.size === 0 || this.turnEnded) {
            resolve();
            return;
          }
          let timer: NodeJS.Timeout | undefined;
          const done = () => {
            if (timer) clearTimeout(timer);
            resolve();
          };
          this.pendingEmptyWaiters.push(done);
          timer = setTimeout(done, remainingMs);
          timer.unref?.();
        });
      }
    }
    await this.cancelTurn();
  }

  private handleStreamJson(
    msg: Record<string, unknown>,
    queue: AsyncEventQueue<RuntimeEvent>,
    toolCallsById: Map<string, ToolCallSnapshot>,
    planTracker: TodoPlanTracker,
    thoughtState: { hasEmitted: boolean; needSeparator: boolean },
    subagentTextPreviews: Map<string, { buffer: string; lastEmitAt: number }>,
    appendText: (delta: string) => string,
    setFinalFallback: (full: string) => void
  ): void {
    const type = String(msg.type || "");
    if (type === "system" && msg.subtype === "compact_boundary") {
      const meta = msg.compact_metadata as Record<string, unknown> | undefined;
      queue.push({ type: "compaction", before: count(meta?.pre_tokens), after: count(meta?.post_tokens) });
      return;
    }

    if (type === "system" && msg.subtype === "init" && typeof msg.session_id === "string") {
      this.externalSessionId = msg.session_id;
      queue.push({ type: "session_ready", externalSessionId: msg.session_id });
      return;
    }

    if (type === "stream_event") {
      const ev = (msg.event as Record<string, unknown>) ?? {};
      const parentId = typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id ? msg.parent_tool_use_id : null;
      if (parentId !== null) {
        const delta = (ev.delta as Record<string, unknown>) ?? {};
        const chunk =
          ev.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string"
            ? delta.text
            : ev.type === "content_block_delta" && delta.type === "thinking_delta" && typeof delta.thinking === "string"
              ? delta.thinking
              : "";
        if (chunk) {
          const prevState = subagentTextPreviews.get(parentId) ?? { buffer: "", lastEmitAt: 0 };
          const combined = (prevState.buffer + chunk).slice(-SUBAGENT_PREVIEW_BUFFER_CAP);
          const now = Date.now();
          prevState.buffer = combined;
          if (!prevState.lastEmitAt || now - prevState.lastEmitAt >= SUBAGENT_TEXT_THROTTLE_MS) {
            prevState.lastEmitAt = now;
            const parentTool = toolCallsById.get(parentId);
            if (parentTool && parentTool.status === "running") {
              const snippet = truncateToolPreview(combined.trim());
              if (snippet && snippet !== parentTool.backgroundSummary) {
                const updated: ToolCallSnapshot = {
                  ...parentTool,
                  backgroundSummary: snippet,
                };
                toolCallsById.set(parentId, updated);
                queue.push({ type: "tool_call", toolCall: updated });
              }
            }
            queue.push({ type: "runtime_activity" });
          }
          subagentTextPreviews.set(parentId, prevState);
        }
        return;
      }
      if (ev.type === "message_start") {
        queue.push({ type: "runtime_activity", phase: "thinking" });
        return;
      }
      if (ev.type === "content_block_start") {
        const block = (ev.content_block as Record<string, unknown>) ?? {};
        if (block.type === "thinking") {
          if (thoughtState.hasEmitted) thoughtState.needSeparator = true;
          queue.push({ type: "runtime_activity", phase: "thinking" });
        }
        return;
      }
      if (ev.type === "message_delta") return;
      const delta = (ev.delta as Record<string, unknown>) ?? {};
      if (ev.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") {
        const emitted = appendText(delta.text);
        queue.push({ type: "text_delta", text: emitted });
      } else if (
        ev.type === "content_block_delta" &&
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        if (delta.thinking) {
          const text = thoughtState.needSeparator ? `\n\n${delta.thinking}` : delta.thinking;
          thoughtState.needSeparator = false;
          thoughtState.hasEmitted = true;
          queue.push({ type: "thought_delta", text });
        }
      }
      return;
    }

    if (type === "assistant") {
      const message = (msg.message as { content?: Array<Record<string, unknown>> }) ?? {};
      const parentId = typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id ? msg.parent_tool_use_id : undefined;
      for (const block of message.content ?? []) {
        if (block.type === "tool_use") {
          const callId = String(block.id || crypto.randomBytes(4).toString("hex"));
          const toolCall: ToolCallSnapshot = {
            callId,
            toolName: String(block.name || "tool"),
            args: (block.input as Record<string, unknown>) ?? {},
            status: "running",
            ...(parentId ? { parentCallId: parentId } : {}),
          };
          toolCallsById.set(callId, toolCall);
          queue.push({ type: "tool_call", toolCall });
          if (parentId == null) {
            planTracker.onToolUse(callId, toolCall.toolName, toolCall.args);
          }
        } else if (parentId == null && block.type === "text" && typeof block.text === "string") {
          setFinalFallback(block.text);
        } else if (parentId && block.type === "text" && typeof block.text === "string") {
          const snippet = truncateToolPreview(block.text.trim());
          const parentTool = toolCallsById.get(parentId);
          if (snippet && parentTool && parentTool.status === "running" && snippet !== parentTool.backgroundSummary) {
            const updated: ToolCallSnapshot = {
              ...parentTool,
              backgroundSummary: snippet,
            };
            toolCallsById.set(parentId, updated);
            queue.push({ type: "tool_call", toolCall: updated });
          }
        }
      }
      return;
    }

    if (type === "user") {
      const message = (msg.message as { content?: Array<Record<string, unknown>> }) ?? {};
      const parentId = typeof msg.parent_tool_use_id === "string" && msg.parent_tool_use_id ? msg.parent_tool_use_id : undefined;
      const singleResult = message.content?.filter(part => part.type === "tool_result").length === 1;
      for (const block of message.content ?? []) {
        if (block.type === "tool_result") {
          const callId = String(block.tool_use_id || "");
          if (!callId) continue;
          const prev = toolCallsById.get(callId);
          const isErr = Boolean(block.is_error);
          const preview = extractToolResultPreview(block.content);
          const filePatch = !isErr && (prev?.toolName === "Write" || prev?.toolName === "Edit") && singleResult
            ? readClaudeFilePatch(msg.tool_use_result) : undefined;
          const stillRunningBg = !isErr && Boolean(prev?.backgroundTaskId) && prev?.backgroundState === "running";
          const effectiveParentId = prev?.parentCallId ?? parentId;
          const updated: ToolCallSnapshot = {
            ...prev,
            callId,
            toolName: prev?.toolName ?? "tool",
            args: prev?.args ?? {},
            status: isErr ? "error" : stillRunningBg ? "running" : "completed",
            resultPreview: preview || prev?.resultPreview,
            ...(effectiveParentId ? { parentCallId: effectiveParentId } : {}),
            ...(filePatch && { filePatch }),
          };
          toolCallsById.set(callId, updated);
          queue.push({ type: "tool_call", toolCall: updated });
          if (msg.parent_tool_use_id == null) {
            const result = singleResult ? msg.tool_use_result ?? block.content : block.content;
            const steps = planTracker.onToolResult(callId, result, isErr);
            if (steps) queue.push({ type: "plan_update", steps });
          }
        }
      }
      return;
    }

    if (type === "result" && typeof msg.result === "string") {
      setFinalFallback(msg.result);
    }
  }


}

function readClaudeFilePatch(raw: unknown): ToolCallSnapshot["filePatch"] {
  if (!raw || typeof raw !== "object") return;
  const result = raw as Record<string, unknown>;
  if (typeof result.filePath !== "string" || !Array.isArray(result.structuredPatch)) return;
  const lines: string[] = [];
  for (const hunk of result.structuredPatch) {
    if (!Array.isArray(hunk?.lines) || !hunk.lines.every((l: unknown) => typeof l === "string")) return;
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) lines.push(line);
  }
  if (result.type === "create" && !lines.length && typeof result.content === "string" && result.content) {
    for (const line of result.content.replace(/\r?\n$/, "").split(/\r?\n/)) lines.push("+" + line);
  }
  return { path: result.filePath, kind: result.type === "create" ? "create" : "update", lines,
    ...(result.staged === true && { staged: true }) };
}

function extractToolResultPreview(content: unknown): string {
  if (typeof content === "string") {
    return truncateToolPreview(content);
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        texts.push(String((part as { text: string }).text));
      }
    }
    return truncateToolPreview(texts.join("\n"));
  }
  if (content && typeof content === "object") {
    try {
      return truncateToolPreview(JSON.stringify(content));
    } catch {
      return "";
    }
  }
  return "";
}

/**
 * Router/gateway setups (magpie, one-api, LiteLLM ...) expose models as
 * `provider/model`, e.g. `deepseek/deepseek-flash[1m]` or `trae-cn/glm-5.3[1m]`.
 * The prefix is the upstream provider, which lets the model picker group models
 * by provider instead of showing one long flat list.
 */
export function parseClaudeProvider(
  modelId: string,
  routingGroupLabel = DEFAULT_ROUTING_GROUP_LABEL
): {
  providerId: string;
  providerLabel: string;
} {
  // Unprefixed ids are native aliases (`sonnet`, `claude-opus-4-1`) served by Anthropic itself.
  return parseRoutedModelId(modelId, routingGroupLabel) ?? {
    providerId: "anthropic",
    providerLabel: "Anthropic",
  };
}

export interface ClaudeSdkModelInfo {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsThinkingOff?: boolean;
}

/**
 * Converts a Claude Agent SDK `ModelInfo` entry into exact per-model reasoning effort options.
 * - `supportsEffort === false` -> `[]` (no effort selector)
 * - `supportsThinkingOff === true` -> prepends `none` (mapped to `thinking: { type: "disabled" }` at runtime)
 * - `supportsThinkingOff === false` -> omits `none` (model cannot disable thinking)
 */
export function extractClaudeEffortOptions(
  info: ClaudeSdkModelInfo
): RuntimeReasoningEffortOption[] | undefined {
  if (info.supportsEffort === false) return [];
  if (!Array.isArray(info.supportedEffortLevels)) return undefined;
  const out: RuntimeReasoningEffortOption[] = [];
  const seen = new Set<string>();
  if (info.supportsThinkingOff === true) {
    seen.add("none");
    out.push({ id: "none", description: "Disable extended thinking" });
  }
  for (const raw of info.supportedEffortLevels) {
    const id = normalizeReasoningEffort(raw, { canonicalizeAliases: true });
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id });
  }
  return out;
}

async function probeClaudeLiveModels(executable?: string, env?: Record<string, string>): Promise<ClaudeSdkModelInfo[] | null> {
  if (!executable) return null;
  const controller = new AbortController();
  let active: Query | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    active = query({
      prompt: "",
      options: {
        pathToClaudeCodeExecutable: executable,
        env: withoutElectronRunAsNode({ ...process.env, ...env }),
        abortController: controller,
        persistSession: false,
        settingSources: ["user"],
        permissionMode: "default",
      },
    });
    if (!active || typeof active.supportedModels !== "function") return null;
    const models = await Promise.race([
      active.supportedModels() as Promise<ClaudeSdkModelInfo[]>,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 4000);
        timer.unref?.();
      }),
    ]);
    return Array.isArray(models) && models.length > 0 ? models : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
    try {
      active?.close?.();
    } catch {
      // ignore cleanup errors
    }
  }
}

export async function readClaudeLocalModels(executable?: string, env?: Record<string, string>): Promise<RuntimeModelOption[]> {
  const claudeConfigDir = env?.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  const customModels = await fetchManagedCustomApiModels("claude-sdk", claudeConfigDir, {
    fallbackDefaultModel: env?.ANTHROPIC_MODEL,
  });
  if (customModels !== null) return customModels;

  const models: RuntimeModelOption[] = [];
  const seen = new Set<string>();
  let defaultModel = "";
  let defaultEffort: ReasoningEffort | undefined;
  let gatewayBaseUrl = env?.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL;

  const liveModels = await probeClaudeLiveModels(executable, env);
  const liveById = new Map<string, ClaudeSdkModelInfo>();
  let liveDefaultModel = "";
  if (liveModels) {
    for (const item of liveModels) {
      const value = item.value?.trim();
      const resolved = item.resolvedModel?.trim();
      if (value === "default" && resolved) {
        liveDefaultModel = resolved;
        continue;
      }
      if (value && !liveById.has(value)) liveById.set(value, item);
      if (resolved && !liveById.has(resolved)) liveById.set(resolved, item);
    }
  }

  let routingGroupLabel: Promise<string> | undefined;
  const providerFor = async (id: string) => {
    if (!/^group\//i.test(id.trim())) return parseClaudeProvider(id);
    routingGroupLabel ??= detectGatewayLabel(gatewayBaseUrl);
    return parseClaudeProvider(id, await routingGroupLabel);
  };

  const buildEffortFields = (live?: ClaudeSdkModelInfo) => {
    const effortOptions = live ? extractClaudeEffortOptions(live) : undefined;
    const efforts = effortOptions?.map((o) => o.id);
    const resolvedDefault =
      efforts && efforts.length > 0
        ? defaultEffort && efforts.includes(defaultEffort)
          ? defaultEffort
          : efforts.includes("medium")
            ? "medium"
            : efforts.includes("high")
              ? "high"
              : efforts[0]
        : effortOptions === undefined
          ? defaultEffort
          : undefined;
    return {
      ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
      ...(effortOptions && effortOptions.length > 0 ? { reasoningEffortOptions: effortOptions } : {}),
      ...(resolvedDefault ? { defaultReasoningEffort: resolvedDefault } : {}),
    };
  };

  try {
    const cfgPath = path.join(claudeConfigDir, "settings.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
        model?: string;
        effortLevel?: string;
        modelPicker?: { options?: Array<{ model?: string; label?: string; description?: string }> };
        env?: Record<string, string>;
      };

      const cfgEnvModel =
        typeof cfg.env?.ANTHROPIC_MODEL === "string" ? cfg.env.ANTHROPIC_MODEL.trim() : "";
      defaultModel = cfgEnvModel || (typeof cfg.model === "string" ? cfg.model.trim() : "");
      defaultEffort = normalizeReasoningEffort(cfg.effortLevel, { canonicalizeAliases: true });
      gatewayBaseUrl = cfg.env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL;

      const effectiveDefault = defaultModel || liveDefaultModel;

      // 1. 优先读取本机 ~/.claude/settings.json 的 modelPicker.options，并用实时 SDK 能力补全每模型思考模式
      if (Array.isArray(cfg.modelPicker?.options)) {
        for (const opt of cfg.modelPicker.options) {
          const id = opt.model?.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const provider = await providerFor(id);
          const live = liveById.get(id);
          models.push({
            id,
            label: stripProviderSuffix(opt.label?.trim() || live?.displayName?.trim() || id, provider),
            description: opt.description?.trim() || live?.description?.trim(),
            isDefault: Boolean(effectiveDefault && id === effectiveDefault),
            ...provider,
            ...buildEffortFields(live),
          });
        }
      }

      // 2. 补充 settings.model 与 env 中配置的模型
      const envCandidates = [
        { id: defaultModel, desc: "来自 ~/.claude/settings.json 默认模型", code: "runtime.modelDesc.claudeDefault" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_SONNET_MODEL?.trim(), desc: "Claude CLI 默认 Sonnet 映射", code: "runtime.modelDesc.claudeSonnet" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_OPUS_MODEL?.trim(), desc: "Claude CLI 默认 Opus 映射", code: "runtime.modelDesc.claudeOpus" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL?.trim(), desc: "Claude CLI 默认 Haiku 映射", code: "runtime.modelDesc.claudeHaiku" },
        { id: cfg.env?.ANTHROPIC_SMALL_FAST_MODEL?.trim(), desc: "Claude CLI 默认快速模型", code: "runtime.modelDesc.claudeFast" },
      ];
      for (const c of envCandidates) {
        if (!c.id || seen.has(c.id)) continue;
        seen.add(c.id);
        const provider = await providerFor(c.id);
        const live = liveById.get(c.id);
        models.push({
          id: c.id,
          label: stripProviderSuffix(live?.displayName?.trim() || c.id, provider),
          description: c.desc,
          descriptionCode: c.code,
          isDefault: Boolean(effectiveDefault && c.id === effectiveDefault),
          ...provider,
          ...buildEffortFields(live),
        });
      }
    }
  } catch {
    // ignore invalid settings.json
  }

  // 3. 补充 SDK 实时上报但尚未出现在列表中的模型（跳过 default 元行与已映射重复别名）
  if (liveModels) {
    const effectiveDefault = defaultModel || liveDefaultModel;
    for (const live of liveModels) {
      const id = live.value?.trim();
      const resolved = live.resolvedModel?.trim();
      if (!id || id === "default" || seen.has(id)) continue;
      // When custom modelPicker already contains the resolved model, skip redundant sonnet/opus/haiku alias rows.
      if (models.length > 0 && resolved && resolved !== id && seen.has(resolved)) continue;
      seen.add(id);
      const provider = await providerFor(id);
      models.push({
        id,
        label: stripProviderSuffix(live.displayName?.trim() || id, provider),
        description: live.description?.trim(),
        isDefault: Boolean(effectiveDefault && (id === effectiveDefault || resolved === effectiveDefault)),
        ...provider,
        ...buildEffortFields(live),
      });
    }
  }

  // 4. 若本机既无自定义配置也未探测到 SDK 模型列表，提供 Claude CLI 原生别名
  if (models.length === 0) {
    models.push(
      {
        id: "sonnet",
        label: "Claude Sonnet",
        description: "Claude Code 默认 Sonnet 别名",
        isDefault: true,
        ...parseClaudeProvider("sonnet"),
        ...buildEffortFields(undefined),
      },
      {
        id: "opus",
        label: "Claude Opus",
        description: "Claude Code Opus 别名",
        ...parseClaudeProvider("opus"),
        ...buildEffortFields(undefined),
      },
      {
        id: "haiku",
        label: "Claude Haiku",
        description: "Claude Code Haiku 别名",
        ...parseClaudeProvider("haiku"),
        ...buildEffortFields(undefined),
      }
    );
  } else {
    models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  }

  return models;
}

/**
 * reviewOnly 会话通过 `settingSources: []` 隔离了 ~/.claude/settings.json 中的插件、
 * hooks 与 CLAUDE.md，但认证/中转环境变量（ANTHROPIC_BASE_URL、ANTHROPIC_AUTH_TOKEN 等）
 * 与默认模型仍必须从该文件显式注入，否则 Claude CLI 会以“未登录 / 默认官方模型”失败。
 */
export function readClaudeReviewSettings(settingsPath?: string): {
  env: Record<string, string>;
  model?: string;
} {
  try {
    const filePath =
      settingsPath ??
      path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
    const cfg = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      model?: unknown;
      env?: unknown;
    };
    const env: Record<string, string> = {};
    if (cfg?.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)) {
      for (const [key, value] of Object.entries(cfg.env as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim()) env[key] = value.trim();
      }
    }
    const model = typeof cfg?.model === "string" && cfg.model.trim() ? cfg.model.trim() : undefined;
    return { env, ...(model ? { model } : {}) };
  } catch {
    return { env: {} };
  }
}

export class ClaudeSdkAdapter implements AgentRuntimeAdapter {
  readonly type = "claude-sdk" as const;
  readonly capabilities = RUNTIME_METADATA["claude-sdk"].capabilities;
  private readonly probedVersions = new Map<string, string>();

  private rememberProbedVersion(binaryPath: string, version?: string): void {
    if (!binaryPath || !version) return;
    if (this.probedVersions.size >= MAX_PROBED_VERSION_CACHE && !this.probedVersions.has(binaryPath)) {
      const oldest = this.probedVersions.keys().next().value;
      if (oldest) this.probedVersions.delete(oldest);
    }
    this.probedVersions.set(binaryPath, version);
  }

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "claude";
    const probeEnv = env && Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env;
    const meta = {
      type: "claude-sdk" as const,
      displayName: "Claude Code",
      description: "Anthropic 官方本地编码智能体 CLI，支持流式推理、文件编辑与 MCP 注入",
      installCommand: "npm install -g @anthropic-ai/claude-code",
      updateCommand: "npm install -g @anthropic-ai/claude-code@latest",
      loginCommand: "claude auth login",
      docsUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
      isDebug: false,
    };
    let resolvedExecutable: string | undefined;
    try {
      const executable = await resolveClaudeExecutable(bin, probeEnv);
      resolvedExecutable = executable;
      const { version, binaryPath: probedPath } = await probeCliBinary(executable, {
        env: probeEnv,
        firstLineOnly: false,
      });
      const effectiveBinary = probedPath || executable;
      this.rememberProbedVersion(effectiveBinary, version);
      this.rememberProbedVersion(executable, version);
      const backgroundTasksSupport = probeClaudeBackgroundTaskSupport(version);
      const [automaticApproval, auth, models] = await Promise.all([
        probeClaudeAutomatic(effectiveBinary, env),
        probeClaudeAuthStatus(effectiveBinary, probeEnv).catch(() => ({ authStatus: "unknown" as const })),
        readClaudeLocalModels(effectiveBinary, env).catch(() => []),
      ]);
      return {
        ...meta,
        available: true,
        version,
        binaryPath: effectiveBinary,
        models,
        automaticApproval,
        backgroundTasksSupport,
        ...auth,
      };
    } catch (error) {
      const located =
        locateLocalExecutables(resolvedExecutable ?? bin, { env: probeEnv })[0] ??
        resolvedExecutable;
      let existingPath: string | undefined;
      if (located && path.isAbsolute(located)) {
        try {
          if (fs.statSync(located).isFile()) existingPath = located;
        } catch {
          // ignore
        }
      }
      if (existingPath && isTransientProbeError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[claude-sdk] health probe timed out for ${existingPath}: ${detail}`);
        return {
          ...meta,
          available: false,
          binaryPath: existingPath,
          models: [],
          hint: `检测到 claude CLI (${existingPath})，但本次探测超时或暂时无响应，请稍后刷新重试`,
          hintCode: "runtime.hint.claudeProbeTimeout",
          hintParams: { bin: existingPath },
        };
      }
      return {
        ...meta,
        available: false,
        models: [],
        hint: "未检测到 claude CLI，请先安装 Claude Code 并完成登录 (claude auth login)",
        hintCode: "runtime.hint.claudeNotFound",
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    if (options.transport) {
      const binary = options.runtimeConfig.binary?.trim() || "claude";
      return new ClaudeCodeSession(options, binary);
    }
    const env = withoutElectronRunAsNode({ ...process.env, ...options.runtimeConfig.env });
    const binary = await resolveClaudeExecutable(options.runtimeConfig.binary || "claude", env);
    if (options.approvalPolicy === "auto-safe") {
      const support = await probeClaudeAutomatic(binary, options.runtimeConfig.env);
      if (!support.available) throw new Error(support.reason);
    }
    const cachedVersion = this.probedVersions.get(binary);
    const legacyBgUnsupported = Boolean(cachedVersion && !supportsClaudeBackgroundTaskProtocol(cachedVersion));
    return new ClaudeCodeSession(options, binary, legacyBgUnsupported);
  }

  async readContextUsage(options: ReadContextUsageOptions) {
    return readClaudeContext(
      options.cwd,
      options.externalSessionId,
      options.env?.CLAUDE_CONFIG_DIR || undefined
    );
  }
}
