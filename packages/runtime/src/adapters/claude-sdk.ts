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

/** Reads the next streamed message, or gives up after `timeoutMs` (0 = wait forever). */
async function nextWithin<T>(iterator: AsyncIterator<T>, timeoutMs: number): Promise<IteratorResult<T> | "timeout"> {
  const pending = iterator.next();
  if (!timeoutMs) return pending;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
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

/** Uses the Agent SDK control stream for actual native permission requests. */
class ClaudeCodeSession implements RuntimeSession {
  readonly id = `claude_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeQuery?: Query;
  private inputQueue?: AsyncEventQueue<SDKUserMessage>;
  private steeredSinceLastResult = false;
  private turnEnded = false;
  private readonly controller = new AbortController();
  private readonly pendingApprovals = new Map<string, (allow: boolean, reason?: string, answers?: Record<string, string>) => void>();

  constructor(private readonly options: StartSessionOptions, private readonly binary: string) {
    this.externalSessionId = options.resumeExternalSessionId;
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
    let finalText = "";
    let finalFallback = "";
    let resultSeen = false;
    let nativeStopReason: string | undefined;
    let nativeTurns: number | undefined;
    const thoughtState = { hasEmitted: false, needSeparator: false };
    const turnUsage = new ClaudeTurnUsage();
    const resumed = !!this.externalSessionId;
    const toolCalls = new Map<string, ToolCallSnapshot>();
    const planTracker = new TodoPlanTracker();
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
      const options: Options = {
        cwd: this.options.cwd,
        env: shortMcpStartupWait
          ? { ...mergedEnv, [MCP_STARTUP_WAIT_ENV_KEY]: DEFAULT_MCP_STARTUP_WAIT_MS }
          : mergedEnv,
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
        systemPrompt: { type: "preset", preset: "claude_code", append: this.options.systemPrompt },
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
      const baseline = !this.externalSessionId ? undefined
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
      let noopResults = 0;
      let awaitingAfterNoop = false;
      let awaitingAfterSteerResult = false;
      for (;;) {
        // Only the read right after a skipped no-op result or a post-steer result
        // gets a deadline. Later reads wait as long as they like so slow tools never truncate.
        const timeoutMs = awaitingAfterNoop
          ? EMPTY_RESULT_GRACE_MS
          : awaitingAfterSteerResult
            ? POST_STEER_RESULT_GRACE_MS
            : 0;
        const step = await nextWithin(iterator, timeoutMs);
        if (step === "timeout") {
          if (awaitingAfterSteerResult) {
            this.inputQueue?.end();
            this.inputQueue = undefined;
          }
          break;
        }
        if (step.done) break;
        awaitingAfterNoop = false;
        awaitingAfterSteerResult = false;
        const message = step.value;
        if (message.type === "system" && message.subtype === "api_retry") {
          const cause = message.error_status ? `HTTP ${message.error_status}` :
            message.error === "unknown" ? "未返回具体错误信息" : message.error;
          const delay = Math.ceil(message.retry_delay_ms / 1000);
          queue.push({ type: "runtime_notice", message:
            `Claude Code 请求未成功（${cause}），${delay} 秒后重试（${message.attempt}/${message.max_retries}）。请检查网络或中转服务。` });
          continue;
        }
        if (message.type === "tool_progress") {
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
        const live = turnUsage.observe(raw);
        if (live) queue.push(live);
        this.handleStreamJson(
          raw,
          queue,
          toolCalls,
          planTracker,
          thoughtState,
          (text) => { finalText += text; },
          // The placeholder is not an answer; never surface it as the turn's text.
          (text) => { if (text && text.trim() !== NO_RESPONSE_TEXT) finalFallback = text; }
        );
        if (message.type === "result") {
          // A queued background-task notice can end as a zero-turn result while
          // the user's own prompt is still being answered. Skipping it keeps the
          // real reply (and its tool calls) instead of reporting an empty turn.
          if (isNoopResult(message as unknown as Record<string, unknown>)) {
            noopResults++;
            awaitingAfterNoop = true;
            continue;
          }
          for (const event of turnUsage.finish(raw, resumed, baseline)) queue.push(event);
          resultSeen = true;
          nativeStopReason = message.stop_reason ?? message.subtype;
          nativeTurns = message.num_turns;
          const errors = "errors" in message ? message.errors.join("; ") : "result" in message ? message.result : "";
          if (message.is_error) throw new Error(errors || finalFallback || "Claude Code 执行失败");
          if (mode === "auto" && message.permission_denials?.some((denial) => denial.auto_mode_unchecked)) {
            throw new Error("Claude Code 自动审查未能给出判定，相关操作已由代理拦截");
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
      // Only queued system items answered themselves. Report a clean empty turn
      // so the host can retry, instead of a hard "no result" failure.
      if (!resultSeen && this.controller.signal.aborted) {
        for (const event of turnUsage.finish({}, resumed)) queue.push(event);
      }
      if (!resultSeen && !this.controller.signal.aborted) {
        if (!noopResults) throw new Error("Claude Code 未返回执行结果");
        queue.push({ type: "turn_complete", stopReason: "end_turn", nativeStopReason: "success",
          nativeTurns: 0, finalText: "" });
        return;
      }
      queue.push({ type: "turn_complete", stopReason: this.controller.signal.aborted ? "cancelled" : "end_turn",
        finalText: finalText.trim() ? finalText : finalFallback, nativeStopReason, nativeTurns });
    } catch (error) {
      if (!resultSeen) {
        for (const event of turnUsage.finish({}, resumed)) queue.push(event);
      }
      if (!this.controller.signal.aborted) queue.push({ type: "error", code: "CLAUDE_TURN_ERROR",
        message: error instanceof Error ? error.message : String(error) });
      queue.push({ type: "turn_complete", stopReason: this.controller.signal.aborted ? "cancelled" : "error",
        finalText: finalText || finalFallback });
    } finally {
      this.turnEnded = true;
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
    await this.cancelTurn();
  }

  private handleStreamJson(
    msg: Record<string, unknown>,
    queue: AsyncEventQueue<RuntimeEvent>,
    toolCallsById: Map<string, ToolCallSnapshot>,
    planTracker: TodoPlanTracker,
    thoughtState: { hasEmitted: boolean; needSeparator: boolean },
    appendText: (delta: string) => void,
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
      if (msg.parent_tool_use_id != null) return;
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
        appendText(delta.text);
        queue.push({ type: "text_delta", text: delta.text });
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
      for (const block of message.content ?? []) {
        if (block.type === "tool_use") {
          const callId = String(block.id || crypto.randomBytes(4).toString("hex"));
          const toolCall: ToolCallSnapshot = {
            callId,
            toolName: String(block.name || "tool"),
            args: (block.input as Record<string, unknown>) ?? {},
            status: "running",
          };
          toolCallsById.set(callId, toolCall);
          queue.push({ type: "tool_call", toolCall });
          if (msg.parent_tool_use_id == null) {
            planTracker.onToolUse(callId, toolCall.toolName, toolCall.args);
          }
        } else if (msg.parent_tool_use_id == null && block.type === "text" && typeof block.text === "string") {
          setFinalFallback(block.text);
        }
      }
      return;
    }

    if (type === "user") {
      const message = (msg.message as { content?: Array<Record<string, unknown>> }) ?? {};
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
          const updated: ToolCallSnapshot = {
            callId,
            toolName: prev?.toolName ?? "tool",
            args: prev?.args ?? {},
            status: isErr ? "error" : "completed",
            resultPreview: preview || prev?.resultPreview,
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
    return new ClaudeCodeSession(options, binary);
  }

  async readContextUsage(options: ReadContextUsageOptions) {
    return readClaudeContext(
      options.cwd,
      options.externalSessionId,
      options.env?.CLAUDE_CONFIG_DIR || undefined
    );
  }
}
