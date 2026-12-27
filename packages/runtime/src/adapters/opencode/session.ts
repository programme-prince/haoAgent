import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as waitForOutput } from "node:timers/promises";
import {
  hasQuestionAnswers,
  type AttachmentRecord,
  type RuntimeEvent,
  type ToolCallSnapshot,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type RuntimeSession,
  type StartSessionOptions,
} from "../../interface.js";
import { RequestClock, requestUsage } from "../../request-timing.js";
import {
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  recordStreamedCommandDelta,
} from "../../shared/command-output.js";
import { extractTodoPlanSteps } from "../../shared/plan-extract.js";
import { killProcessTree as killChild, spawnCli } from "../../shared/process.js";
import { tokenUsage } from "../../usage.js";
import {
  formatOpenCodeModelRef,
  parseOpenCodeModelRef,
  readOpenCodeLocalMetadata,
  resolveOpenCodeExecutable,
  type OpenCodeModelRef,
} from "./catalog.js";
import {
  buildOpenCodeMcpConfigs,
  buildOpenCodePromptFiles,
  buildOpenCodeSessionPermissions,
  buildOpenCodeStdinPrompt,
  classifyPermissionAction,
  commandText,
  extractMetadataFilePatch,
  extractToolContentPreview,
  extractToolFilePath,
  isCommandTool,
  isFileEditToolName,
  mapOpenCodeFormToUserQuestions,
  mapUserQuestionAnswersToFormAnswer,
  normalizePathForMatch,
  openCodeGenerationMs,
  parseUnifiedDiffLines,
  progressDelta,
  readOpenCodeTimings,
  SseEventParser,
  type CommandOutput,
  type OpenCodeFileDiff,
  type OpenCodeFormField,
  type OpenCodeFormInfo,
  type OpenCodePermissionRule,
} from "./protocol.js";

const FREE_USAGE_NOTICE =
  "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";
const QUOTA_ERROR = {
  type: "error",
  code: "OPENCODE_QUOTA_ERROR",
  message: "当前模型额度已用尽，请在主会话切换可用模型后重试。",
} as const;

function executionError(error: unknown): RuntimeEvent {
  const detail = error as { code?: unknown; message?: unknown; data?: { code?: unknown; message?: unknown } } | null;
  const message = typeof error === "string" ? error : detail?.message ?? detail?.data?.message;
  const code = String(detail?.code ?? detail?.data?.code ?? "");
  if (/^(?:insufficient_quota|quota_exceeded|free_usage_limit_reached)$/i.test(code) ||
      (typeof message === "string" && /^Free usage limit reached\b/i.test(message.trim()))) {
    return QUOTA_ERROR;
  }
  return {
    type: "error",
    code: "OPENCODE_TURN_ERROR",
    message: typeof message === "string" && message ? message : "OpenCode 执行失败",
  };
}

export interface OpenCodeServerConnection {
  baseUrl: string;
  authHeader: string;
  close(): void;
}

async function spawnOpenCodeServer(params: {
  binary: string;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}): Promise<OpenCodeServerConnection> {
  const env = { ...process.env, ...params.env };
  const { executable } = await resolveOpenCodeExecutable(params.binary, env);
  const child = spawnCli(executable, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: params.cwd || process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    killChild(child);
  };

  let output = "";
  const timeoutMs = params.timeoutMs ?? 12_000;

  try {
    const { baseUrl, password } = await new Promise<{ baseUrl: string; password: string }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `OpenCode Server 启动超时（${timeoutMs}ms）：${output.trim().slice(-400) || "无输出"}`
            )
          );
        }, timeoutMs);

        const check = () => {
          const urlMatch = output.match(/server listening on (https?:\/\/\S+)/i);
          const passMatch = output.match(/server password (\S+)/i);
          if (urlMatch && passMatch) {
            clearTimeout(timer);
            resolve({ baseUrl: urlMatch[1].replace(/\/+$/, ""), password: passMatch[1] });
          }
        };

        const onData = (buf: Buffer) => {
          output = (output + buf.toString("utf-8")).slice(-8000);
          check();
        };

        child.stdout?.on("data", onData);
        child.stderr?.on("data", onData);
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(
            new Error(
              `OpenCode Server 启动失败 (code=${code ?? "unknown"}): ${output.trim().slice(-400)}`
            )
          );
        });
      }
    );

    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    return { baseUrl, authHeader, close };
  } catch (err) {
    close();
    throw err;
  }
}

type PendingApprovalEntry =
  | { kind: "permission"; requestId: string }
  | { kind: "form"; formId: string; fieldByQuestion: Map<string, OpenCodeFormField> };

/**
 * Persistent OpenCode v2 Server session backed by `opencode serve` HTTP + SSE.
 * Supports:
 * - Isolated per-session MCP injection (including `haoagent-hub`) via `/api/experimental/mcp/{server}`
 * - Native system prompt injection via `/api/experimental/session/{id}/instructions/entries/{key}`
 * - Bidirectional permission approval (`permission.asked` -> `/permission/{id}/reply`)
 * - Interactive user forms (`form.created` -> `/form/{id}/reply` via `human_input`)
 * - Real-time streaming deltas (text, reasoning, tool calls, progress heartbeats, retry notices, compaction, todo plans)
 * - Structured `filePatch` extraction via tool metadata & `/api/session/{id}/diff`
 * - Exact model ID & token usage from `session.step.started` / `session.step.ended`
 * - Native file/image attachments via `POST /api/session/{id}/prompt`
 * - Graceful turn interrupt via `POST /api/session/{id}/interrupt`
 */
export class OpenCodeServerSession implements RuntimeSession {
  readonly id = `opencode_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private conn: OpenCodeServerConnection | null = null;
  private sseAbort: AbortController | null = null;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private turnFinished = false;
  private cancelled = false;
  private closed = false;
  private accumulatedText = "";
  private thoughtState = { hasEmitted: false, needSeparator: false };
  private currentStepModel?: string;
  private fallbackUsageModel?: string;
  private stepCount = 0;
  private stepId?: string;
  private stepClock = new RequestClock();
  private stepHasTools = false;
  private stepHasReasoning = false;
  private compactionIndex = 0;
  private toolCalls = new Map<string, ToolCallSnapshot>();
  private toolNames = new Map<string, string>();
  private commandOutputs = new Map<string, CommandOutput>();
  private diffSnapshotByFile = new Map<string, string>();
  private pendingApprovals = new Map<string, PendingApprovalEntry>();
  private modelRef?: OpenCodeModelRef;

  constructor(
    private readonly options: StartSessionOptions,
    private readonly customConnection?: OpenCodeServerConnection
  ) {
    this.externalSessionId = options.reviewOnly ? undefined : options.resumeExternalSessionId;
  }

  private async requestJson<T = unknown>(
    method: string,
    apiPath: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<{ status: number; data: T | null; rawText: string }> {
    if (!this.conn) throw new Error("OpenCode Server 未连接");
    const headers: Record<string, string> = {
      Authorization: this.conn.authHeader,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.conn.baseUrl}${apiPath}`, {
      method,
      headers,
      signal,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const rawText = await res.text();
    let parsed: T | null = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as T;
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, data: parsed, rawText };
  }

  async init(): Promise<void> {
    const meta = readOpenCodeLocalMetadata(undefined, { ...process.env, ...this.options.runtimeConfig.env });
    const configuredModel = this.options.runtimeConfig.model?.trim();
    const effectiveModel = configuredModel || meta.defaultModel;
    const effectiveEffort =
      this.options.runtimeConfig.reasoningEffort ||
      (effectiveModel ? meta.variants[effectiveModel] : undefined);
    this.fallbackUsageModel = effectiveModel;
    this.modelRef = effectiveModel
      ? parseOpenCodeModelRef(
          effectiveModel,
          effectiveEffort,
          meta.catalogModels[effectiveModel]?.reasoningEfforts
        )
      : undefined;

    this.conn =
      this.customConnection ??
      (await spawnOpenCodeServer({
        binary: this.options.runtimeConfig.binary || "opencode",
        cwd: this.options.cwd || process.cwd(),
        env: this.options.runtimeConfig.env,
      }));

    // 1. Inject per-session MCP servers (haoagent-hub + global + bot extra MCPs) without mutating global config
    const mcpConfigs = buildOpenCodeMcpConfigs(this.options.reviewOnly ? [] : this.options.mcpServers);
    if (mcpConfigs.length > 0) {
      await Promise.allSettled(
        mcpConfigs.map(({ name, config }) =>
          this.requestJson("PUT", `/api/experimental/mcp/${encodeURIComponent(name)}`, { config })
        )
      );
    }

    // 2. Start persistent SSE stream before creating/prompting session so no events are missed
    await this.connectEventStream();

    // 3. Resume existing session or create new session with permissions & model
    const permissions: OpenCodePermissionRule[] = this.options.reviewOnly
      ? [{ action: "*", resource: "*", effect: "deny" }]
      : buildOpenCodeSessionPermissions(this.options.approvalPolicy);
    let sessionOk = false;
    if (this.externalSessionId) {
      const existing = await this.requestJson<{ data?: { id?: string } }>(
        "GET",
        `/api/session/${encodeURIComponent(this.externalSessionId)}`
      );
      if (existing.status === 200 && existing.data?.data?.id === this.externalSessionId) {
        sessionOk = true;
        const applied = await this.requestJson(
          "PATCH",
          `/api/session/${encodeURIComponent(this.externalSessionId)}`,
          { permissions }
        );
        if (this.options.requireNativeResume && (applied.status < 200 || applied.status >= 300)) {
          throw new Error("OpenCode 无法为原会话应用当前审批策略。");
        }
        if (this.modelRef) {
          await this.requestJson(
            "POST",
            `/api/session/${encodeURIComponent(this.externalSessionId)}/model`,
            { model: this.modelRef }
          ).catch(() => {});
        }
      }
    }

    if (!sessionOk && this.options.requireNativeResume) {
      throw new Error("OpenCode 无法恢复原会话，请检查原工作目录、账户和本地会话存储。");
    }
    if (!sessionOk) {
      const created = await this.requestJson<{ data?: { id?: string; permissions?: OpenCodePermissionRule[] } }>("POST", "/api/session", {
        location: { directory: this.options.cwd || process.cwd() },
        title: this.options.botName || "haoAgent",
        ...(this.modelRef ? { model: this.modelRef } : {}),
        permissions,
      });
      const sid = created.data?.data?.id;
      if (created.status < 200 || created.status >= 300 || !sid) {
        throw new Error(
          `OpenCode 创建会话失败 (${created.status}): ${created.rawText.slice(0, 300)}`
        );
      }
      this.externalSessionId = sid;
      const rules = created.data?.data?.permissions;
      if (this.options.reviewOnly && (!Array.isArray(rules) || rules.length !== 1 ||
          rules[0]?.action !== "*" || rules[0].resource !== "*" || rules[0].effect !== "deny")) {
        throw new Error("OpenCode 未确认禁用工具，请更新 OpenCode 后重试");
      }
    }

    // 4. Inject system prompt natively into OpenCode session instructions
    if (!this.options.reviewOnly && this.options.systemPrompt?.trim() && this.externalSessionId) {
      await this.requestJson(
        "PUT",
        `/api/experimental/session/${encodeURIComponent(this.externalSessionId)}/instructions/entries/haoagent-system`,
        { value: this.options.systemPrompt.trim() }
      ).catch(() => {});
    }
  }

  private async connectEventStream(): Promise<void> {
    if (!this.conn) throw new Error("OpenCode Server 未连接");
    const abort = new AbortController();
    this.sseAbort = abort;

    const res = await fetch(`${this.conn.baseUrl}/api/event`, {
      method: "GET",
      headers: {
        Authorization: this.conn.authHeader,
        Accept: "text/event-stream",
      },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`OpenCode SSE 事件流连接失败 (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();

    void (async () => {
      try {
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          const frames = parser.feed(decoder.decode(value, { stream: true }));
          for (const frame of frames) {
            await this.handleSseFrame(frame.event, frame.data);
          }
        }
      } catch (err) {
        if (!this.closed && !abort.signal.aborted && this.activeQueue && !this.turnFinished) {
          this.activeQueue.push({
            type: "error",
            code: "OPENCODE_SSE_ERROR",
            message: err instanceof Error ? err.message : "OpenCode 事件流中断",
          });
          this.finishTurn("error");
        }
      } finally {
        if (!this.closed && this.activeQueue && !this.turnFinished) {
          this.finishTurn(this.cancelled ? "cancelled" : "error");
        }
      }
    })();
  }

  private finishTurn(stopReason: "end_turn" | "cancelled" | "error"): void {
    if (this.turnFinished || !this.activeQueue) return;
    this.turnFinished = true;
    this.clearCommandOutputs();
    const queue = this.activeQueue;
    this.activeQueue = null;
    // Some free models return the entire notice as a successful assistant message.
    if (stopReason === "end_turn" && this.accumulatedText.trim().toLowerCase() === FREE_USAGE_NOTICE.toLowerCase()) {
      queue.push(QUOTA_ERROR);
      stopReason = "error";
    }
    queue.push({
      type: "turn_complete",
      stopReason,
      finalText: this.accumulatedText,
      ...(this.stepCount > 0 ? { nativeTurns: this.stepCount } : {}),
    });
    queue.end();
  }

  private async refreshSessionDiffs(): Promise<OpenCodeFileDiff[]> {
    if (!this.externalSessionId || !this.conn) return [];
    try {
      const res = await this.requestJson<{ data?: OpenCodeFileDiff[] }>(
        "GET",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/diff`
      );
      return Array.isArray(res.data?.data) ? res.data.data : [];
    } catch {
      return [];
    }
  }

  private async attachSessionDiffPatch(
    callId: string,
    toolCall: ToolCallSnapshot,
    queue: AsyncEventQueue<RuntimeEvent>
  ): Promise<void> {
    const diffs = await this.refreshSessionDiffs();
    if (diffs.length === 0) return;

    const targetPath = extractToolFilePath(toolCall.args);
    const targetNorm = targetPath ? normalizePathForMatch(targetPath, this.options.cwd || process.cwd()) : null;

    let matched: OpenCodeFileDiff | undefined;
    for (const d of diffs) {
      const prevPatch = this.diffSnapshotByFile.get(d.file);
      const changed = prevPatch !== d.patch;
      this.diffSnapshotByFile.set(d.file, d.patch);
      if (targetNorm && normalizePathForMatch(d.file, this.options.cwd || process.cwd()) === targetNorm) {
        matched = d;
      } else if (!matched && changed) {
        matched = d;
      }
    }

    if (!matched || !matched.patch) return;
    const lines = parseUnifiedDiffLines(matched.patch);
    if (lines.length === 0) return;
    const updated: ToolCallSnapshot = {
      ...toolCall,
      filePatch: {
        path: targetPath || matched.file,
        kind: matched.status === "added" ? "create" : "update",
        lines,
      },
    };
    this.toolCalls.set(callId, updated);
    if (this.activeQueue === queue && !this.turnFinished) {
      queue.push({ type: "tool_call", toolCall: updated });
    }
  }

  private clearCommandOutputs(): void {
    for (const state of this.commandOutputs.values()) state.shell?.controller.abort();
    this.commandOutputs.clear();
  }

  private emitCommandOutput(callId: string, state: CommandOutput, delta: string): void {
    if (!delta) return;
    recordStreamedCommandDelta(state, delta);
    this.activeQueue?.push({ type: "tool_output", callId, delta, stream: "combined" });
  }

  // OpenCode 2.6.4 sends only metadata.shellID on progress. Its shell.output
  // API returns combined output and an absolute byte cursor, including while running.
  private async readShellOutput(callId: string, state: CommandOutput, follow: boolean): Promise<void> {
    const shell = state.shell;
    if (!shell) return;
    const signal = follow
      ? shell.controller.signal
      : AbortSignal.any([shell.controller.signal, AbortSignal.timeout(1500)]);
    try {
      while (!signal.aborted) {
        const res = await this.requestJson<{ data?: { output: string; cursor: number; size: number } }>(
          "GET", `/api/shell/${encodeURIComponent(shell.id)}/output?cursor=${shell.cursor}`, undefined, signal
        );
        const page = res.data?.data;
        if (signal.aborted || res.status !== 200 || !page || typeof page.output !== "string") return;
        if (!Number.isSafeInteger(page.cursor) || page.cursor < shell.cursor) return;
        if (page.cursor > shell.cursor) {
          shell.cursor = page.cursor;
          this.emitCommandOutput(callId, state, page.output);
          if (shell.cursor < page.size) continue;
        }
        if (!follow) return;
        await waitForOutput(300, undefined, { signal });
      }
    } catch {
      // Cancellation or unavailable shell endpoint: success still carries a preview.
    }
  }

  private async handleSseFrame(eventName: string, rawData: string): Promise<void> {
    const queue = this.activeQueue;
    if (!queue || this.turnFinished) return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    const evType = String(payload.type || eventName || "").replace(/^session\.next\./, "session.");
    const data = (payload.data as Record<string, unknown>) ?? payload;

    // Filter events strictly to this session
    const evSessionId =
      typeof data.sessionID === "string"
        ? data.sessionID
        : typeof (data.form as { sessionID?: unknown } | undefined)?.sessionID === "string"
          ? String((data.form as { sessionID: string }).sessionID)
          : undefined;
    if (evSessionId && this.externalSessionId && evSessionId !== this.externalSessionId) {
      return;
    }

    const messageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID || undefined : undefined;
    const sameStep = !this.stepId || !messageId || messageId === this.stepId;
    if (evType === "session.step.started") {
      this.stepCount += 1;
      this.stepId = messageId;
      this.stepClock.reset();
      this.stepHasTools = this.stepHasReasoning = false;
      const stepModel = formatOpenCodeModelRef(
        data.model as { providerID?: unknown; id?: unknown } | undefined
      );
      this.currentStepModel = stepModel || undefined;
      queue.push({ type: "runtime_activity", phase: "thinking" });
      return;
    }

    if (evType === "session.reasoning.started") {
      if (this.thoughtState.hasEmitted) {
        this.thoughtState.needSeparator = true;
      }
      queue.push({ type: "runtime_activity", phase: "thinking" });
      return;
    }

    if (evType === "session.reasoning.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        if (sameStep) {
          this.stepHasReasoning = true;
          this.stepClock.delta();
        }
        const text = this.thoughtState.needSeparator ? `\n\n${delta}` : delta;
        this.thoughtState.needSeparator = false;
        this.thoughtState.hasEmitted = true;
        queue.push({ type: "thought_delta", text });
      }
      return;
    }

    if (evType === "session.text.delta") {
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (delta) {
        if (sameStep) this.stepClock.delta();
        this.accumulatedText += delta;
        queue.push({ type: "text_delta", text: delta });
      }
      return;
    }

    const toolCallId = String(data.callID || data.id || "");
    if (sameStep && evType.startsWith("session.tool.")) this.stepHasTools = true;
    if (evType === "session.tool.input.started") {
      const callId = toolCallId || crypto.randomBytes(4).toString("hex");
      const toolName = String(data.name || data.tool || "tool");
      this.toolNames.set(callId, toolName);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args: {},
        status: "running",
        ...(isCommandTool(toolName) ? { supportsLiveOutput: true } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      queue.push({ type: "runtime_activity" });
      return;
    }

    if (evType === "session.tool.called") {
      const callId = toolCallId || crypto.randomBytes(4).toString("hex");
      const prev = this.toolCalls.get(callId);
      const toolName = String(data.name || data.tool || prev?.toolName || "tool");
      this.toolNames.set(callId, toolName);
      const args = (data.input as Record<string, unknown>) ?? prev?.args ?? {};
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args,
        status: "running",
        ...(isCommandTool(toolName, args) ? { supportsLiveOutput: true } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      const steps = extractTodoPlanSteps(toolName, args);
      // Wait for session.tool.success before clearing an existing plan.
      if (steps?.length) queue.push({ type: "plan_update", steps });
      return;
    }

    if (evType === "session.tool.progress") {
      queue.push({ type: "runtime_activity" });
      const call = this.toolCalls.get(toolCallId);
      if (call?.status !== "running" || !call.supportsLiveOutput || this.cancelled) return;
      const state: CommandOutput = this.commandOutputs.get(toolCallId) ?? createStreamedCommandOutputState();
      this.commandOutputs.set(toolCallId, state);
      const text = commandText(data.content);
      const shellId = (data.metadata as { shellID?: unknown } | undefined)?.shellID;
      if (text) {
        state.shell?.controller.abort();
        state.shell = undefined;
        this.emitCommandOutput(toolCallId, state, progressDelta(state, text));
      } else if (typeof shellId === "string" && shellId && !state.shell && !state.receivedDelta) {
        state.shell = { id: shellId, cursor: 0, controller: new AbortController() };
        void this.readShellOutput(toolCallId, state, true);
      }
      return;
    }

    if (evType === "session.tool.success") {
      const callId = toolCallId;
      if (!callId) return;
      const prev = this.toolCalls.get(callId);
      const toolName = this.toolNames.get(callId) || prev?.toolName || "tool";
      const args = prev?.args ?? {};
      const metadata = (data.metadata as Record<string, unknown>) ?? undefined;
      const state = this.commandOutputs.get(callId);
      if (state) {
        state.shell?.controller.abort();
        if (state.shell && metadata?.truncated === true) {
          // A truncated success payload cannot supply the final bytes by prefix.
          state.shell.controller = new AbortController();
          await this.readShellOutput(callId, state, false);
          if (this.activeQueue !== queue) return;
        } else if (state.receivedDelta || (state.shell && metadata?.status === "completed")) {
          // A short foreground command can finish before the first nonempty page.
          this.emitCommandOutput(callId, state, computeMissingCommandOutput(state, commandText(data.content)));
        }
        this.commandOutputs.delete(callId);
      }
      const preview = extractToolContentPreview(data.content);
      const filePatch = extractMetadataFilePatch(toolName, args, metadata);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args,
        status: "completed",
        ...(preview ? { resultPreview: preview } : {}),
        ...(filePatch ? { filePatch } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      const steps = extractTodoPlanSteps(toolName, args);
      if (steps) queue.push({ type: "plan_update", steps });
      if (!filePatch && isFileEditToolName(toolName)) {
        void this.attachSessionDiffPatch(callId, snap, queue);
      }
      return;
    }

    if (evType === "session.tool.failed") {
      const callId = toolCallId;
      if (!callId) return;
      this.commandOutputs.get(callId)?.shell?.controller.abort();
      this.commandOutputs.delete(callId);
      const prev = this.toolCalls.get(callId);
      const toolName = this.toolNames.get(callId) || prev?.toolName || "tool";
      const errObj = (data.error as { message?: string } | undefined) ?? undefined;
      const preview = extractToolContentPreview(data.content, errObj?.message);
      const snap: ToolCallSnapshot = {
        callId,
        toolName,
        args: prev?.args ?? {},
        status: "error",
        ...(preview ? { resultPreview: preview } : {}),
      };
      this.toolCalls.set(callId, snap);
      queue.push({ type: "tool_call", toolCall: snap });
      return;
    }

    if (evType === "session.step.ended" || evType === "session.step.failed") {
      const modelId = this.currentStepModel || this.fallbackUsageModel;
      const usage = tokenUsage("opencode", data.tokens, modelId, data.cost);
      if (usage) {
        const id = messageId ?? this.stepId;
        const key = id ?? `step:${this.stepCount}`;
        const hidden = !!(data.tokens as { reasoning?: number })?.reasoning && !this.stepHasReasoning;
        const native = openCodeGenerationMs(data.time ?? data) ??
          (id && this.externalSessionId && !this.customConnection
            ? readOpenCodeTimings([{ sessionId: this.externalSessionId, messageId: id, output: usage.output }]).get(id)
            : undefined);
        const ms = native ?? (sameStep && !this.stepHasTools && !hidden ? this.stepClock.duration() : undefined);
        queue.push(requestUsage(key, usage, ms));
      }
      if (sameStep) this.stepClock.reset();
      return;
    }

    if (evType === "session.retry.scheduled") {
      this.stepClock.reset();
      this.stepHasReasoning = false;
      const attempt = typeof data.attempt === "number" ? data.attempt : 1;
      const at = typeof data.at === "number" ? data.at : Date.now();
      const delaySec = Math.max(1, Math.ceil((at - Date.now()) / 1000));
      const errObj = data.error as { message?: string; status?: number } | undefined;
      const cause = errObj?.status
        ? `HTTP ${errObj.status}${errObj.message ? ` · ${errObj.message}` : ""}`
        : errObj?.message || "上游请求异常";
      queue.push({
        type: "runtime_notice",
        message: `OpenCode 请求未成功（${cause}），${delaySec} 秒后重试（第 ${attempt} 次）。请检查网络或中转服务。`,
      });
      return;
    }

    if (evType === "session.status") {
      const st = data.status as { type?: string; message?: string; attempt?: number; next?: number } | undefined;
      if (st?.type === "retry") {
        this.stepClock.reset();
        this.stepHasReasoning = false;
        const delaySec =
          typeof st.next === "number" ? Math.max(1, Math.ceil((st.next - Date.now()) / 1000)) : 3;
        queue.push({
          type: "runtime_notice",
          message: `OpenCode 正在重试（第 ${st.attempt ?? 1} 次，约 ${delaySec} 秒后）：${st.message || "上游限流或网络异常"}`,
        });
      } else if (st?.type === "busy") {
        queue.push({ type: "runtime_activity" });
      }
      return;
    }

    if (evType === "session.compaction.started") {
      this.compactionIndex++;
      this.stepClock.reset();
      queue.push({ type: "runtime_activity", phase: "compacting" });
      return;
    }

    if (evType === "session.compaction.ended") {
      const compactModel = formatOpenCodeModelRef(
        data.model as { providerID?: unknown; id?: unknown } | undefined
      );
      const usage = tokenUsage("opencode", data.tokens, compactModel || this.currentStepModel || this.fallbackUsageModel, data.cost);
      if (usage) queue.push({ type: "usage", usage, key: `compaction:${messageId ?? data.id ?? this.compactionIndex}` });
      this.stepClock.reset();
      queue.push({ type: "compaction" });
      return;
    }

    if (evType === "permission.asked") {
      const requestId = typeof data.id === "string" ? data.id : "";
      if (!requestId) return;
      const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
      const action = String(data.action || "tool");
      const resources = Array.isArray(data.resources)
        ? data.resources.map((r) => String(r))
        : [];
      const summary =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : resources.length > 0
            ? `${action}: ${resources.join(", ")}`
            : action;
      this.pendingApprovals.set(approvalId, { kind: "permission", requestId });
      queue.push({
        type: "approval_request",
        approvalId,
        actionType: classifyPermissionAction(action),
        summary,
        detail: {
          toolName: action,
          resources,
          metadata: data.metadata ?? {},
          requestId,
        },
      });
      return;
    }

    if (evType === "form.created") {
      const form = data.form as OpenCodeFormInfo | undefined;
      if (!form?.id || !Array.isArray(form.fields) || form.fields.length === 0) return;
      const { questions, fieldByQuestion } = mapOpenCodeFormToUserQuestions(form);
      if (questions.length === 0) return;
      const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
      this.pendingApprovals.set(approvalId, {
        kind: "form",
        formId: form.id,
        fieldByQuestion,
      });
      queue.push({
        type: "approval_request",
        approvalId,
        actionType: "human_input",
        summary: form.title || questions[0].question,
        detail: {
          toolName: "AskUserQuestion",
          input: { questions },
          formId: form.id,
        },
      });
      return;
    }

    if (evType === "session.execution.succeeded") {
      this.finishTurn(this.cancelled ? "cancelled" : "end_turn");
      return;
    }

    if (evType === "session.execution.interrupted") {
      this.finishTurn("cancelled");
      return;
    }

    if (evType === "session.execution.failed") {
      queue.push(executionError(data.error));
      this.finishTurn(this.cancelled ? "cancelled" : "error");
    }
  }

  sendTurn(prompt: string, attachments?: AttachmentRecord[]): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.activeQueue = queue;
    this.turnFinished = false;
    this.cancelled = false;
    this.accumulatedText = "";
    this.thoughtState = { hasEmitted: false, needSeparator: false };
    this.stepCount = 0;
    this.compactionIndex = 0;
    this.currentStepModel = this.stepId = undefined;
    this.stepClock.reset();
    this.stepHasTools = this.stepHasReasoning = false;
    this.toolCalls.clear();
    this.toolNames.clear();
    this.clearCommandOutputs();

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }

    const files = buildOpenCodePromptFiles(attachments, this.options.cwd);

    void (async () => {
      try {
        // Snapshot current diffs before the turn so per-tool diffs can detect new changes accurately
        const initialDiffs = await this.refreshSessionDiffs();
        this.diffSnapshotByFile.clear();
        for (const d of initialDiffs) this.diffSnapshotByFile.set(d.file, d.patch);

        if (!this.externalSessionId) {
          throw new Error("OpenCode 会话尚未初始化");
        }
        const res = await this.requestJson(
          "POST",
          `/api/session/${encodeURIComponent(this.externalSessionId)}/prompt`,
          {
            text: this.options.reviewOnly ? buildOpenCodeStdinPrompt(prompt, this.options.systemPrompt) : prompt,
            ...(files.length > 0 ? { files } : {}),
          }
        );
        if (res.status < 200 || res.status >= 300) {
          throw new Error(
            `OpenCode 发送消息失败 (${res.status}): ${res.rawText.slice(0, 300)}`
          );
        }
      } catch (err) {
        if (!this.cancelled && !this.turnFinished) {
          queue.push({
            type: "error",
            code: "OPENCODE_PROMPT_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        this.finishTurn(this.cancelled ? "cancelled" : "error");
      }
    })();

    return queue;
  }

  async resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    reason?: string,
    answers?: Record<string, string>
  ): Promise<void> {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending || !this.externalSessionId) {
      throw new Error("运行时提问或审批已结束");
    }
    this.pendingApprovals.delete(approvalId);

    if (pending.kind === "permission") {
      const res = await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/permission/${encodeURIComponent(pending.requestId)}/reply`,
        {
          decision: decision === "allow" ? "once" : "reject",
          ...(reason?.trim() ? { message: reason.trim() } : {}),
        }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenCode 审批回复失败 (${res.status}): ${res.rawText.slice(0, 200)}`);
      }
      return;
    }

    // Interactive form reply / cancel
    const questions = Array.from(pending.fieldByQuestion.keys()).map((question) => ({
      question,
      multiSelect: false,
      options: [],
    }));
    if (decision === "allow" && hasQuestionAnswers(questions, answers)) {
      const mapped = mapUserQuestionAnswersToFormAnswer(pending.fieldByQuestion, answers);
      const res = await this.requestJson(
        "POST",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/form/${encodeURIComponent(pending.formId)}/reply`,
        { answer: mapped }
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenCode 表单回复失败 (${res.status}): ${res.rawText.slice(0, 200)}`);
      }
    } else {
      await this.requestJson(
        "DELETE",
        `/api/session/${encodeURIComponent(this.externalSessionId)}/form/${encodeURIComponent(pending.formId)}`
      ).catch(() => {});
    }
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    this.clearCommandOutputs();
    const sid = this.externalSessionId;
    if (sid && this.conn) {
      // Reject/cancel any outstanding approvals/forms so the turn unblocks cleanly
      const pendingEntries = Array.from(this.pendingApprovals.entries());
      this.pendingApprovals.clear();
      await Promise.allSettled(
        pendingEntries.map(([, entry]) =>
          entry.kind === "permission"
            ? this.requestJson(
                "POST",
                `/api/session/${encodeURIComponent(sid)}/permission/${encodeURIComponent(entry.requestId)}/reply`,
                { decision: "reject", message: "用户取消了当前轮次" }
              )
            : this.requestJson(
                "DELETE",
                `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(entry.formId)}`
              )
        )
      );
      await this.requestJson("POST", `/api/session/${encodeURIComponent(sid)}/interrupt`).catch(
        () => {}
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelled = true;
    this.pendingApprovals.clear();
    try {
      this.sseAbort?.abort();
    } catch {
      // ignore
    }
    this.sseAbort = null;
    this.finishTurn("cancelled");
    if (this.options.reviewOnly && this.externalSessionId) {
      await this.requestJson("DELETE", `/api/session/${encodeURIComponent(this.externalSessionId)}`,
        undefined, AbortSignal.timeout(2000)).catch(() => {});
    }
    this.conn?.close();
    this.conn = null;
  }
}
