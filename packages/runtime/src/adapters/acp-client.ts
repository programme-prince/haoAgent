import crypto from "node:crypto";
import { count, tokenUsage } from "../usage.js";
import { classifyApprovalActionType } from "../shared/approval.js";
import { extractTodoPlanSteps, type PlanStep } from "../shared/plan-extract.js";
import { truncateToolPreview } from "../preview.js";
import {
  inferModelContextWindow,
  normalizeReasoningEffort,
  reconcileContextWindow,
  resolveContextWindow,
  type AcpHistorySessionSummary,
  type ReasoningEffort,
  type RuntimeContextUsage,
  type RuntimeEvent,
  type RuntimeModelOption,
  type RuntimeReasoningEffortOption,
  type RuntimeType,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";

const INIT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;

export interface AcpConfigItem {
  value: string;
  name?: string;
  description?: string;
  group?: string;
  groupName?: string;
  contextWindow?: number;
}

function parsePositiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function parsePositiveContextWindow(raw: Record<string, unknown>): number | undefined {
  const directKeys = ["contextWindow", "context_window", "maxContextTokens", "max_context_tokens"] as const;
  for (const key of directKeys) {
    const val = parsePositiveNumber(raw[key]);
    if (val) return val;
  }
  const nestedContainers = [raw._meta, raw.meta, raw.limit, raw.limits];
  for (const container of nestedContainers) {
    if (!container || typeof container !== "object") continue;
    const obj = container as Record<string, unknown>;
    for (const key of [...directKeys, "context", "contextTokens"] as const) {
      const val = parsePositiveNumber(obj[key]);
      if (val) return val;
    }
  }
  return undefined;
}

export function inferDshModelContextWindow(rawModelId: string, label?: string): number | undefined {
  return inferModelContextWindow(rawModelId, label) ?? undefined;
}

export interface AcpConfigOption {
  id?: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: unknown;
}

export interface AcpConfigState {
  raw: AcpConfigOption[];
  models: RuntimeModelOption[];
  reasoningEffortOptions: RuntimeReasoningEffortOption[];
  currentModel?: string;
  currentReasoningEffort?: string;
}

/**
 * Flattens ACP `configOptions[].options`, which may be either a flat list of
 * `{ value, name, description }` entries or provider groups
 * `{ group, name, options: [...] }`.
 */
export function flattenAcpConfigItems(entries: unknown): AcpConfigItem[] {
  if (!Array.isArray(entries)) return [];
  const items: AcpConfigItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (Array.isArray(raw.options) && typeof raw.value !== "string") {
      const group = typeof raw.group === "string" ? raw.group : undefined;
      const groupName = typeof raw.name === "string" ? raw.name : undefined;
      for (const child of flattenAcpConfigItems(raw.options)) {
        items.push({
          ...child,
          group: child.group ?? group,
          groupName: child.groupName ?? groupName,
        });
      }
    } else if (typeof raw.value === "string") {
      const contextWindow = parsePositiveContextWindow(raw);
      items.push({
        value: raw.value,
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        ...(typeof raw.group === "string" ? { group: raw.group } : {}),
        ...(contextWindow ? { contextWindow } : {}),
      });
    }
  }
  return items;
}

function normalizeEffortId(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return normalizeReasoningEffort(trimmed) ?? trimmed;
}

function dshUsageModel(model: string | undefined): string | undefined {
  if (!model?.startsWith("[")) return model;
  try {
    const tuple: unknown = JSON.parse(model);
    if (Array.isArray(tuple) && tuple.length === 2 && typeof tuple[0] === "string" && typeof tuple[1] === "string") {
      return tuple[1];
    }
  } catch {
    // Keep opaque model identifiers if they don't follow DSH's provider/model tuple format.
  }
  return model;
}

/**
 * Parses ACP `configOptions` into haoAgent's model and reasoning-effort catalog.
 * Opaque option values (e.g. DSH's JSON-encoded provider/model tuple) are preserved verbatim.
 */
export function parseAcpConfigOptions(input: unknown, runtimeType?: string): AcpConfigState {
  const raw = Array.isArray(input)
    ? (input.filter((item): item is AcpConfigOption => Boolean(item) && typeof item === "object"))
    : [];
  const modelOption =
    raw.find((opt) => opt.id === "model") ?? raw.find((opt) => opt.category === "model");
  const effortOption =
    raw.find((opt) => opt.id === "reasoning_effort") ??
    raw.find((opt) => opt.id === "reasoningEffort") ??
    raw.find((opt) => opt.category === "thought_level");

  const effortItems = flattenAcpConfigItems(effortOption?.options);
  const reasoningEffortOptions: RuntimeReasoningEffortOption[] = [];
  const effortSeen = new Set<string>();
  for (const item of effortItems) {
    const id = normalizeEffortId(item.value);
    if (!id || effortSeen.has(id)) continue;
    effortSeen.add(id);
    reasoningEffortOptions.push({
      id,
      ...(item.name?.trim() ? { label: item.name.trim() } : {}),
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
    });
  }

  const currentEffortRaw = effortOption?.currentValue;
  const currentReasoningEffort = currentEffortRaw ? normalizeEffortId(currentEffortRaw) : undefined;
  const currentModel = modelOption?.currentValue;

  const models: RuntimeModelOption[] = [];
  const modelSeen = new Set<string>();
  for (const item of flattenAcpConfigItems(modelOption?.options)) {
    if (modelSeen.has(item.value)) continue;
    modelSeen.add(item.value);
    const contextWindow =
      item.contextWindow !== undefined
        ? (reconcileContextWindow(item.contextWindow, item.value, item.name) ?? undefined)
        : runtimeType === "dsh"
          ? inferDshModelContextWindow(item.value, item.name)
          : undefined;
    models.push({
      id: item.value,
      label: item.name?.trim() || item.value,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(item.group ? { providerId: item.group } : {}),
      ...(item.groupName ? { providerLabel: item.groupName } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(effortOption ? { reasoningEffortOptions } : { reasoningEffortOptions: [] }),
      ...(currentReasoningEffort ? { defaultReasoningEffort: currentReasoningEffort as ReasoningEffort } : {}),
      ...(currentModel !== undefined && item.value === currentModel ? { isDefault: true } : {}),
    });
  }

  return {
    raw,
    models,
    reasoningEffortOptions,
    ...(currentModel ? { currentModel } : {}),
    ...(currentReasoningEffort ? { currentReasoningEffort } : {}),
  };
}

/**
 * Picks a one-shot permission outcome from ACP `session/request_permission` options.
 * DSH (and most ACP agents) expose `allow_once` / `reject_once` style option kinds.
 */
export function selectPermissionOutcome(
  params: Record<string, unknown>,
  allow: boolean
): Record<string, unknown> {
  const options = Array.isArray(params.options)
    ? params.options.filter(
        (opt): opt is Record<string, unknown> => Boolean(opt) && typeof opt === "object"
      )
    : [];
  const optionIdOf = (opt: Record<string, unknown>): string | undefined =>
    typeof opt.optionId === "string"
      ? opt.optionId
      : typeof opt.option_id === "string"
        ? opt.option_id
        : undefined;
  const kindOf = (opt: Record<string, unknown>): string => String(opt.kind ?? "").toLowerCase();
  const findByKind = (predicate: (kind: string) => boolean): string | undefined => {
    for (const opt of options) {
      if (predicate(kindOf(opt))) {
        const id = optionIdOf(opt);
        if (id) return id;
      }
    }
    return undefined;
  };

  if (allow) {
    const id =
      findByKind((k) => k === "allow_once") ??
      findByKind((k) => k === "allow_always") ??
      findByKind((k) => k.startsWith("allow")) ??
      (options.length === 0 ? "allow_once" : optionIdOf(options[0]));
    return id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" };
  }

  const id =
    findByKind((k) => k === "reject_once") ??
    findByKind((k) => k === "reject_always") ??
    findByKind((k) => k.startsWith("reject") || k.startsWith("deny"));
  return id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" };
}

/**
 * Only explicit "session is gone" or "method unsupported" errors may fall back to
 * `session/new`. Transient transport/provider/permission/cwd errors must surface.
 */
export function isReplaceableAcpSessionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === -32601) return true;
  const message = (error instanceof Error ? error.message : String(error)).trim();
  if (/\b(?:cwd|working directory|directory)\b/i.test(message)) return false;
  const stripped = message.replace(/^invalid params:\s*/i, "");
  if (
    /^(?:unknown session|unknown session id|no such session|session(?: id)? (?:not found|does not exist|is not resumable|has expired)|session (?:is )?not resumable)(?=[.:]|$)/i.test(
      stripped
    )
  ) {
    return true;
  }
  return /^(?:method not found|(?:session\/(?:load|resume)|loadSession|resume) (?:is )?(?:not supported|unsupported|not implemented))[.:]?$/i.test(
    stripped
  );
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  const text = (content as { text?: unknown } | null)?.text;
  return typeof text === "string" ? text : "";
}

function summarizeToolResult(update: Record<string, unknown>): string | undefined {
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    const raw = update.rawOutput;
    return truncateToolPreview(typeof raw === "string" ? raw : JSON.stringify(raw));
  }
  if (Array.isArray(update.content)) {
    const parts = update.content
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const obj = entry as Record<string, unknown>;
          if (typeof obj.text === "string") return obj.text;
          if (typeof obj.content === "string") return obj.content;
          const inner = obj.content as Record<string, unknown> | undefined;
          if (inner && typeof inner.text === "string") return inner.text;
        }
        return "";
      })
      .filter(Boolean);
    if (parts.length > 0) return truncateToolPreview(parts.join("\n"));
  }
  return undefined;
}

interface AcpInitializeResult {
  agentCapabilities?: {
    loadSession?: boolean;
    listSessions?: boolean | unknown;
    sessionCapabilities?: {
      resume?: unknown;
      close?: unknown;
      list?: unknown;
      loadSession?: unknown;
    };
  };
}

export function acpSupportsSessionList(initResult?: AcpInitializeResult | null): boolean {
  const caps = initResult?.agentCapabilities;
  if (!caps) return false;
  const sessionList = caps.sessionCapabilities?.list;
  if (sessionList !== undefined && sessionList !== false && sessionList !== null) return true;
  const legacyList = caps.listSessions;
  return legacyList !== undefined && legacyList !== false && legacyList !== null;
}

export type AcpSessionListErrorCode = "timeout" | "cancelled" | "invalid_cursor" | "rpc_error";

export class AcpSessionListError extends Error {
  constructor(
    readonly code: AcpSessionListErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AcpSessionListError";
  }
}

export interface AcpRpcRequester {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export interface FetchAcpSessionListOptions {
  cwd?: string;
  timeoutMs?: number;
  maxPages?: number;
  signal?: AbortSignal;
  /** Skip the `initialize` probe if the caller already checked capabilities. */
  supportsList?: boolean;
}

export interface FetchAcpSessionListResult {
  supported: boolean;
  sessions: AcpHistorySessionSummary[];
  truncated?: boolean;
}

function normalizeAcpTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    if (Math.abs(ms) <= 8.64e15) return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

function normalizeAcpSessionEntry(raw: unknown): AcpHistorySessionSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const providerSessionId =
    typeof item.sessionId === "string" && item.sessionId.trim()
      ? item.sessionId.trim()
      : typeof item.id === "string" && item.id.trim()
        ? item.id.trim()
        : undefined;
  if (!providerSessionId) return null;
  const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
  const firstPrompt =
    typeof item.firstPrompt === "string" && item.firstPrompt.trim()
      ? item.firstPrompt.trim()
      : typeof item.preview === "string" && item.preview.trim()
        ? item.preview.trim()
        : undefined;
  const cwd =
    typeof item.cwd === "string" && item.cwd.trim()
      ? item.cwd.trim()
      : typeof item.workingDirectory === "string" && item.workingDirectory.trim()
        ? item.workingDirectory.trim()
        : undefined;
  const updatedAt = normalizeAcpTimestamp(item.updatedAt ?? item.updated_at ?? item.lastActiveAt ?? item.createdAt ?? item.created_at);
  const createdAtRaw = item.createdAt ?? item.created_at;
  const createdAt = createdAtRaw !== undefined ? normalizeAcpTimestamp(createdAtRaw) : undefined;
  const messageCount = count(item.messageCount ?? item.message_count);
  const totalTokens = count(item.totalTokens ?? item.total_tokens);
  const transcriptAvailable =
    item.hasTranscript === true ||
    item.transcriptAvailable === true ||
    (Array.isArray(item.messages) && item.messages.length > 0);
  return {
    providerSessionId,
    ...(title ? { title } : {}),
    ...(firstPrompt ? { firstPrompt } : {}),
    ...(cwd ? { cwd } : {}),
    ...(createdAt ? { createdAt } : {}),
    updatedAt,
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    transcriptAvailable,
  };
}

function runWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new AcpSessionListError("cancelled", "ACP session/list cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new AcpSessionListError("cancelled", "ACP session/list cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function mapRpcError(error: unknown): AcpSessionListError {
  if (error instanceof AcpSessionListError) return error;
  const msg = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out/i.test(msg)) {
    return new AcpSessionListError("timeout", msg);
  }
  if (/abort|cancel/i.test(msg)) {
    return new AcpSessionListError("cancelled", msg);
  }
  return new AcpSessionListError("rpc_error", msg);
}

/**
 * Probes ACP `initialize` capabilities for `session/list` support and enumerates
 * external session metadata if advertised. Never fabricates history or throws
 * when the agent does not support `session/list`.
 */
export async function fetchAcpSessionList(
  rpc: AcpRpcRequester,
  options: FetchAcpSessionListOptions = {},
): Promise<FetchAcpSessionListResult> {
  const timeoutMs = options.timeoutMs ?? INIT_TIMEOUT_MS;
  const maxPages = options.maxPages ?? 20;
  let supported = options.supportsList;
  if (supported === undefined) {
    try {
      const initRes = await runWithAbort(
        rpc.request<AcpInitializeResult>(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            clientInfo: { name: "haoAgent", version: "0.1.0" },
          },
          timeoutMs,
        ),
        options.signal,
      );
      supported = acpSupportsSessionList(initRes);
    } catch (error) {
      throw mapRpcError(error);
    }
  }
  if (!supported) {
    return { supported: false, sessions: [] };
  }

  const sessions: AcpHistorySessionSummary[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < maxPages; page++) {
    if (options.signal?.aborted) {
      throw new AcpSessionListError("cancelled", "ACP session/list cancelled");
    }
    const params: Record<string, unknown> = {};
    if (options.cwd) params.cwd = options.cwd;
    if (cursor !== undefined) params.cursor = cursor;

    let res: unknown;
    try {
      res = await runWithAbort(
        rpc.request<Record<string, unknown>>("session/list", params, timeoutMs),
        options.signal,
      );
    } catch (error) {
      throw mapRpcError(error);
    }

    const payload = res && typeof res === "object" ? (res as Record<string, unknown>) : {};
    const list = Array.isArray(payload.sessions) ? payload.sessions : [];
    for (const raw of list) {
      const normalized = normalizeAcpSessionEntry(raw);
      if (!normalized || seenIds.has(normalized.providerSessionId)) continue;
      seenIds.add(normalized.providerSessionId);
      sessions.push(normalized);
    }

    const rawNext = payload.nextCursor ?? payload.next_cursor;
    if (rawNext === undefined || rawNext === null) {
      break;
    }
    if (typeof rawNext !== "string" || !rawNext.trim()) {
      throw new AcpSessionListError("invalid_cursor", "ACP session/list returned an invalid nextCursor");
    }
    const nextCursor = rawNext.trim();
    if (nextCursor === cursor || seenCursors.has(nextCursor)) {
      throw new AcpSessionListError("invalid_cursor", "ACP session/list returned a repeated pagination cursor");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    if (page === maxPages - 1) truncated = true;
  }

  return { supported: true, sessions, ...(truncated ? { truncated: true } : {}) };
}

interface AcpSessionResult {
  sessionId?: string;
  configOptions?: unknown;
}

export interface AcpClientPolicy {
  runtimeType: RuntimeType;
  usageSource: "acp" | "dsh";
  defaultBinary: string;
  defaultArgs: string[];
  /**
   * Timeout for `initialize` / `session/new` / `session/resume` / `set_config_option`.
   * Defaults to {@link INIT_TIMEOUT_MS}; runtimes whose agents cold-start MCP servers
   * during `session/new` (e.g. DSH launching npx-wrapped stdio servers) should raise it.
   */
  initTimeoutMs?: number;
  /** Map `runtimeConfig.model` / `runtimeConfig.reasoningEffort` to `session/set_config_option`. */
  applyRuntimeConfig?: boolean;
  /** Always attempt `session/close` on close even if the agent did not advertise it. */
  closeSessionOnClose?: boolean;
  /** Called whenever new/resume/set_config_option returns a config state. */
  onConfigState?: (state: AcpConfigState) => void;
  onContextUsage?: (sessionId: string, usage: RuntimeContextUsage, modelId?: string) => void;
}

export class AcpRuntimeSession implements RuntimeSession {
  readonly id = `acp_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private readonly rpc: StdioJsonRpcClient;
  private readonly initTimeoutMs: number;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private accumulatedText = "";
  private resumeNotice?: string;
  private readonly pendingNotices: string[] = [];
  private configState?: AcpConfigState;
  private agentSupportsResume = false;
  private agentSupportsLoad = false;
  private agentSupportsClose = false;
  private agentSupportsList = false;
  private initialized = false;
  private closed = false;
  private hasSentStaticPrompt = false;

  get supportsSessionList(): boolean {
    return this.agentSupportsList;
  }
  private readonly pendingApprovals = new Map<
    string,
    (decision: { decision: "allow" | "deny"; reason?: string }) => void
  >();
  private readonly toolCalls = new Map<string, { toolName: string; candidateNames: string[]; args: Record<string, unknown> }>();
  private lastPlanJson = "";

  constructor(
    private readonly options: StartSessionOptions,
    private readonly policy: AcpClientPolicy
  ) {
    const binary = options.runtimeConfig.binary?.trim() || policy.defaultBinary;
    const args = options.runtimeConfig.args ?? policy.defaultArgs;
    this.rpc = new StdioJsonRpcClient(binary, args, {
      cwd: options.cwd || process.cwd(),
      env: options.runtimeConfig.env,
      transport: options.transport,
    });
    this.initTimeoutMs = policy.initTimeoutMs ?? INIT_TIMEOUT_MS;
    this.externalSessionId = options.reviewOnly ? undefined : options.resumeExternalSessionId;
  }

  async init(): Promise<void> {
    this.rpc.start();

    this.rpc.onNotification((method, params) => {
      if (method !== "session/update" || !this.activeQueue) return;
      const update = (params.update as Record<string, unknown>) ?? {};
      const kind = String(update.sessionUpdate || "");

      if (kind === "agent_message_chunk") {
        const text = extractContentText(update.content);
        if (text) {
          this.accumulatedText += text;
          this.activeQueue.push({ type: "text_delta", text });
        }
      } else if (kind === "agent_thought_chunk") {
        const text = extractContentText(update.content);
        if (text) this.activeQueue.push({ type: "thought_delta", text });
        else this.activeQueue.push({ type: "runtime_activity", phase: "thinking" });
      } else if (kind === "compaction_started" || kind === "context_compaction_started") {
        this.activeQueue.push({ type: "runtime_activity", phase: "compacting" });
      } else if (kind === "compaction_completed" || kind === "context_compaction_completed") {
        this.activeQueue.push({ type: "compaction" });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const rawStatus = String(update.status || "running").toLowerCase();
        const status =
          rawStatus === "completed"
            ? "completed"
            : rawStatus === "failed" || rawStatus === "error" || rawStatus === "cancelled"
              ? "error"
              : rawStatus === "pending"
                ? "pending"
                : "running";
        const callId = String(update.toolCallId || update.id || crypto.randomBytes(4).toString("hex"));
        const prev = this.toolCalls.get(callId);
        const toolName = String(update.title || update.name || prev?.toolName || "tool");
        const candidateNames = Array.from(
          new Set(
            [
              typeof update.name === "string" ? update.name.trim() : "",
              typeof update.title === "string" ? update.title.trim() : "",
              ...(prev?.candidateNames ?? []),
            ].filter(Boolean)
          )
        );
        const rawInput =
          update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
        const args = rawInput && Object.keys(rawInput).length > 0 ? rawInput : prev?.args ?? {};
        this.toolCalls.set(callId, { toolName, candidateNames, args });
        this.activeQueue.push({
          type: "tool_call",
          toolCall: {
            callId,
            toolName,
            args: rawInput ?? {},
            status,
            resultPreview: summarizeToolResult(update),
          },
        });
        if (status !== "error") {
          for (const candidate of candidateNames) {
            const steps = extractTodoPlanSteps(candidate, args);
            if (steps) {
              if (status === "completed" || steps.length > 0) {
                this.emitPlanUpdate(steps);
              }
              break;
            }
          }
        }
      } else if (kind === "plan" && Array.isArray(update.entries)) {
        const steps = (update.entries as unknown[]).flatMap((raw) => {
          if (!raw || typeof raw !== "object") return [];
          const e = raw as Record<string, unknown>;
          const title = String(e.content || e.title || "").trim();
          return title ? [{ title, status: String(e.status || "pending") }] : [];
        });
        if (update.entries.length === 0 || steps.length > 0) {
          this.emitPlanUpdate(steps);
        }
      } else if (kind === "usage_update" || kind === "context_usage") {
        // ACP reports occupied context and capacity here. Billing comes from prompt usage.
        const tokens = count(update.used);
        const window = count(update.size);
        const sessionId = this.externalSessionId;
        const eventSessionId =
          typeof params.sessionId === "string"
            ? params.sessionId
            : typeof update.sessionId === "string"
              ? update.sessionId
              : sessionId;
        if (sessionId && eventSessionId === sessionId && tokens !== undefined && window) {
          const activeModelId = this.configState?.currentModel ?? this.options.runtimeConfig.model;
          const activeModel = activeModelId
            ? this.configState?.models.find((m) => m.id === activeModelId)
            : undefined;
          const reconciledWindow =
            resolveContextWindow({
              modelId: activeModelId,
              modelLabel: activeModel?.label,
              runtimeType: this.policy.runtimeType,
              reportedWindow: window,
              catalogWindow: activeModel?.contextWindow,
            }) ?? window;
          this.policy.onContextUsage?.(
            sessionId,
            { tokens, window: reconciledWindow, lastCompaction: null },
            activeModelId
          );
        }
        if (process.env.HAOAGENT_DEBUG_ACP_USAGE === "1") {
          console.debug(`[${this.policy.runtimeType}] context usage update`, update);
        }
      }
    });

    this.rpc.onServerRequest(async (_reqId, method, params) => {
      if (method === "session/request_permission") {
        if (this.options.approvalPolicy === "full-auto") {
          return { outcome: selectPermissionOutcome(params, true) };
        }
        const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
        const toolCall = params.toolCall as
          | { title?: unknown; kind?: unknown; name?: unknown }
          | undefined;
        const summary = String(toolCall?.title || toolCall?.name || "请求执行操作");
        const actionType = classifyApprovalActionType(
          String(toolCall?.kind || ""),
          String(toolCall?.name || toolCall?.title || "")
        );
        this.activeQueue?.push({
          type: "approval_request",
          approvalId,
          actionType,
          summary,
          detail: params,
        });

        const res = await new Promise<{ decision: "allow" | "deny"; reason?: string }>((resolve) => {
          this.pendingApprovals.set(approvalId, resolve);
        });
        return { outcome: selectPermissionOutcome(params, res.decision === "allow") };
      }
      return {};
    });

    const initRes = await this.rpc.request<AcpInitializeResult>(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: "haoAgent", version: "0.1.0" },
      },
      this.initTimeoutMs
    );
    const caps = initRes?.agentCapabilities;
    const sessionCaps = caps?.sessionCapabilities;
    this.agentSupportsResume = Boolean(sessionCaps?.resume);
    this.agentSupportsLoad = Boolean(sessionCaps?.loadSession || caps?.loadSession === true);
    this.agentSupportsClose = Boolean(sessionCaps?.close);
    this.agentSupportsList = acpSupportsSessionList(initRes);

    const mcpServers = this.options.mcpServers.map((m) =>
      m.transport === "http"
        ? {
            name: m.name,
            type: "http",
            url: m.url,
            headers: Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
          }
        : {
            name: m.name,
            command: m.command,
            args: m.args ?? [],
            env: Object.entries(m.env ?? {}).map(([name, value]) => ({ name, value })),
          }
    );

    const cwd = this.options.cwd || process.cwd();
    let configState: AcpConfigState | undefined;
    let resumed = false;

    if (this.externalSessionId && !this.options.reviewOnly) {
      const targetId = this.externalSessionId;
      if (this.agentSupportsResume) {
        try {
          const res = await this.rpc.request<AcpSessionResult>(
            "session/resume",
            { sessionId: targetId, cwd, mcpServers },
            this.initTimeoutMs
          );
          if (res?.sessionId) this.externalSessionId = String(res.sessionId);
          configState = this.captureConfigState(res?.configOptions) ?? configState;
          resumed = true;
        } catch (error) {
          if (!isReplaceableAcpSessionError(error)) {
            throw this.decorateResumeError(error, cwd);
          }
        }
      } else if (this.agentSupportsLoad) {
        try {
          const res = await this.rpc.request<AcpSessionResult>(
            "session/load",
            { sessionId: targetId, cwd, mcpServers },
            this.initTimeoutMs
          );
          if (res?.sessionId) this.externalSessionId = String(res.sessionId);
          configState = this.captureConfigState(res?.configOptions) ?? configState;
          resumed = true;
        } catch (error) {
          if (!isReplaceableAcpSessionError(error)) {
            throw this.decorateResumeError(error, cwd);
          }
        }
      }
    }

    if (!resumed) {
      const sessionRes = await this.rpc.request<AcpSessionResult>(
        "session/new",
        { cwd, mcpServers },
        this.initTimeoutMs
      );
      if (!sessionRes?.sessionId) throw new Error("ACP session/new 未返回会话 ID");
      if (this.externalSessionId) {
        this.resumeNotice = "ACP 智能体不支持续聊或原会话不存在，已新建会话。";
      }
      this.externalSessionId = String(sessionRes.sessionId);
      configState = this.captureConfigState(sessionRes.configOptions) ?? configState;
    }

    this.hasSentStaticPrompt = resumed && !this.options.forceInitialStaticPrompt;
    this.initialized = true;
    if (this.policy.applyRuntimeConfig) {
      await this.applyRuntimeConfig(configState);
    }
  }

  private emitPlanUpdate(steps: PlanStep[]): void {
    if (!this.activeQueue) return;
    const planJson = JSON.stringify(steps);
    if (planJson === this.lastPlanJson) return;
    this.lastPlanJson = planJson;
    this.activeQueue.push({ type: "plan_update", steps });
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>({
      label: "acp-client",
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
    this.activeQueue = queue;
    this.accumulatedText = "";
    this.toolCalls.clear();
    this.lastPlanJson = "";

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }
    if (this.resumeNotice) {
      queue.push({ type: "runtime_notice", message: this.resumeNotice });
      this.resumeNotice = undefined;
    }
    while (this.pendingNotices.length > 0) {
      queue.push({ type: "runtime_notice", message: this.pendingNotices.shift()! });
    }

    const staticPrompt = (this.options.staticSystemPrompt ?? this.options.systemPrompt).trim();
    const dynamicPrompt = (this.options.dynamicSystemPrompt ?? "").trim();
    const includeStatic = !this.hasSentStaticPrompt && Boolean(staticPrompt);
    const prefix = [includeStatic ? staticPrompt : "", dynamicPrompt].filter(Boolean).join("\n\n");
    const fullPrompt = prefix ? `${prefix}\n\n---\n\n${prompt}` : prompt;

    this.rpc
      .request<{ stopReason?: string; usage?: unknown }>("session/prompt", {
        sessionId: this.externalSessionId,
        prompt: [{ type: "text", text: fullPrompt }],
      })
      .then((res) => {
        if (includeStatic) this.hasSentStaticPrompt = true;
        const model = this.policy.usageSource === "dsh" ? dshUsageModel(this.configState?.currentModel) : undefined;
        const usage = tokenUsage(this.policy.usageSource, res.usage, model);
        // session/prompt reports the turn total, without per-request timings.
        if (usage) queue.push({ type: "usage", usage, key: "prompt", aggregated: true });
        const rawStop = res.stopReason;
        const stopReason =
          rawStop === "cancelled" || rawStop === "max_tokens" || rawStop === "end_turn"
            ? rawStop
            : "error";
        queue.push({
          type: "turn_complete",
          stopReason,
          ...(rawStop && rawStop !== stopReason ? { nativeStopReason: rawStop } : {}),
          finalText: this.accumulatedText,
        });
        queue.end();
      })
      .catch((err: unknown) => {
        queue.push({
          type: "error",
          code: `${this.policy.runtimeType.toUpperCase()}_PROMPT_FAILED`,
          message: err instanceof Error ? err.message : String(err),
        });
        queue.push({
          type: "turn_complete",
          stopReason: "error",
          finalText: this.accumulatedText,
        });
        queue.end();
      });

    return queue;
  }

  async resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    reason?: string
  ): Promise<void> {
    const resolver = this.pendingApprovals.get(approvalId);
    if (resolver) {
      this.pendingApprovals.delete(approvalId);
      resolver({ decision, reason });
    }
  }

  async cancelTurn(): Promise<void> {
    if (this.externalSessionId) {
      this.rpc.notify("session/cancel", { sessionId: this.externalSessionId });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sessionId = this.externalSessionId;
    if (
      this.initialized &&
      sessionId &&
      (this.policy.closeSessionOnClose || this.agentSupportsClose)
    ) {
      // Give the agent a short window to flush persistent state before killing stdio.
      await this.rpc.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
    }
    await this.rpc.close();
  }

  private decorateResumeError(error: unknown, cwd: string): unknown {
    const message = error instanceof Error ? error.message : String(error);
    if (/cwd does not match|working directory/i.test(message)) {
      return new Error(
        `保存的会话工作目录与当前目录不一致（${cwd}），无法恢复原会话：${message}`
      );
    }
    return error;
  }

  private captureConfigState(raw: unknown): AcpConfigState | undefined {
    if (!Array.isArray(raw)) return undefined;
    const state = parseAcpConfigOptions(raw, this.policy.runtimeType);
    this.configState = state;
    this.policy.onConfigState?.(state);
    return state;
  }

  private async applyRuntimeConfig(initial?: AcpConfigState): Promise<void> {
    const requestedModel = this.options.runtimeConfig.model?.trim();
    const requestedEffortRaw = this.options.runtimeConfig.reasoningEffort;
    if (!requestedModel && !requestedEffortRaw) return;
    let state = initial;
    if (!state) {
      throw new Error("DSH 未返回可用的配置选项，无法应用模型或推理强度设置");
    }
    const changes: string[] = [];

    if (requestedModel) {
      const model = state.models.find((option) => option.id === requestedModel);
      if (!model) {
        const available = state.models.map((option) => option.label || option.id).join("、");
        throw new Error(
          `DSH 保存的模型「${requestedModel}」不在当前可用模型目录中，请重新选择模型。当前可用：${available || "（无）"}`
        );
      }
      state = await this.setConfigOption(state, "model", requestedModel);
      changes.push("model");
    }

    if (requestedEffortRaw) {
      const normalized = normalizeReasoningEffort(requestedEffortRaw) ?? requestedEffortRaw;
      const match = state.reasoningEffortOptions.find(
        (option) =>
          option.id === normalized || option.id.toLowerCase() === String(normalized).toLowerCase()
      );
      if (!match) {
        const available = state.reasoningEffortOptions.map((option) => option.id).join("、");
        throw new Error(
          `DSH 保存的推理强度「${requestedEffortRaw}」不在当前可用选项中，请重新选择。当前可用：${available || "（无）"}`
        );
      }
      state = await this.setConfigOption(state, "reasoning_effort", match.id);
      changes.push("reasoning_effort");
    }

    if (changes.length > 0) {
      this.pendingNotices.push(describeEffectiveConfig(state));
    }
  }

  private async setConfigOption(
    previous: AcpConfigState,
    configId: string,
    value: string
  ): Promise<AcpConfigState> {
    if (!this.externalSessionId) throw new Error("ACP 会话尚未创建");
    const res = await this.rpc.request<{ configOptions?: unknown }>(
      "session/set_config_option",
      { sessionId: this.externalSessionId, configId, value },
      this.initTimeoutMs
    );
    const next = this.captureConfigState(res?.configOptions);
    if (next) return next;
    const fallback: AcpConfigState = {
      ...previous,
      ...(configId === "model" ? { currentModel: value } : {}),
      ...(configId === "reasoning_effort" ? { currentReasoningEffort: value } : {}),
    };
    this.configState = fallback;
    return fallback;
  }
}

function describeEffectiveConfig(state: AcpConfigState): string {
  const parts: string[] = [];
  const model = state.models.find((option) => option.id === state.currentModel);
  if (state.currentModel) {
    const label = model?.label || state.currentModel;
    const provider = model?.providerLabel || model?.providerId;
    parts.push(`模型 ${label}${provider ? `（${provider}）` : ""}`);
  }
  if (state.currentReasoningEffort) parts.push(`推理强度 ${state.currentReasoningEffort}`);
  return `DSH 已应用配置：${parts.join("，") || "（未返回配置状态）"}。`;
}
