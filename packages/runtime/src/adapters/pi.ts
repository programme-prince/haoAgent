import { tokenUsage } from "../usage.js";
import { RequestClock, requestUsage } from "../request-timing.js";
import { probePiAuthStatus } from "../auth-status.js";
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { killProcessTree as killChild, probeCliBinary, resolveDirectCli } from "../shared/process.js";
import { truncateToolPreview } from "../preview.js";
import {
  piSessionId,
  RUNTIME_METADATA,
  type RuntimeEvent,
  type RuntimeHealthInfo,
  type ToolCallSnapshot,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import type { SpawnedTransportProcess } from "../transport.js";

class PiSession implements RuntimeSession {
  readonly id = `pi_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeChild: ChildProcess | SpawnedTransportProcess | null = null;
  private usingRemoteTransport = false;
  private cancelled = false;

  constructor(private readonly options: StartSessionOptions) {
    this.externalSessionId = options.reviewOnly ? undefined : piSessionId(options.resumeExternalSessionId) ?? options.resumeExternalSessionId;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.cancelled = false;
    void this.run(prompt, queue);
    return queue;
  }

  private async run(prompt: string, queue: AsyncEventQueue<RuntimeEvent>): Promise<void> {
    const binary = this.options.runtimeConfig.binary || "pi";
    const args: string[] = [
      ...(this.options.runtimeConfig.args ?? []),
      "--mode",
      "json",
    ];
    const isolated = this.options.reviewOnly;
    if (isolated) {
      args.push("--no-tools", "--no-mcp", "--no-session", "--no-extensions", "--no-skills",
        "--no-prompt-templates", "--no-context-files", "--system-prompt", "AnswerOnly");
    } else if (this.options.systemPrompt) {
      args.push("--append-system-prompt", this.options.systemPrompt);
    }
    if (this.options.runtimeConfig.model) {
      args.push("--model", this.options.runtimeConfig.model);
    }
    if (this.options.runtimeConfig.reasoningEffort) {
      args.push("--thinking", this.options.runtimeConfig.reasoningEffort);
    }
    if (this.externalSessionId) {
      args.push("--session", this.externalSessionId);
    }
    args.push("-p");
    if (!isolated) args.push(prompt);

    let finalText = "";
    let stderrText = "";
    let lineBuffer = "";
    const toolCalls = new Map<string, ToolCallSnapshot>();
    const clock = new RequestClock();
    let messageIndex = 0;
    let streaming = false;

    try {
      const child = this.options.transport
        ? (() => {
            this.usingRemoteTransport = true;
            return this.options.transport.spawn({
              command: binary,
              args,
              cwd: this.options.cwd,
              env: this.options.runtimeConfig.env,
            });
          })()
        : (() => {
            this.usingRemoteTransport = false;
            const cwd = this.options.cwd || process.cwd();
            const cli = resolveDirectCli(binary, { ...process.env, ...this.options.runtimeConfig.env }, cwd);
            return spawn(cli.file, [...cli.args, ...args], {
              cwd,
              env: cli.env,
              windowsHide: true,
              stdio: [isolated ? "pipe" : "ignore", "pipe", "pipe"],
            });
          })();
      this.activeChild = child;
      if (isolated && child.stdin) {
        child.stdin.on("error", () => {}); // Early CLI exit is reported via close/error.
        child.stdin.end(`${this.options.systemPrompt}\n\n${prompt}`);
      }

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          finalText += (finalText ? "\n" : "") + line;
          queue.push({ type: "text_delta", text: (finalText ? "\n" : "") + line });
          return;
        }

        const sid = piSessionId(parsed.sessionId) ?? piSessionId(parsed.session_id) ??
          (parsed.type === "session" ? piSessionId(parsed.id) : undefined) ??
          piSessionId(parsed.sessionFile);
        if (sid && sid !== this.externalSessionId) {
          this.externalSessionId = sid;
          queue.push({ type: "session_ready", externalSessionId: sid });
        }

        const evType = String(parsed.type || "");
        if (evType === "message_start") {
          clock.reset();
          streaming = true;
          messageIndex++;
        } else if (evType === "message_end") {
          const msg = parsed.message as Record<string, unknown> | undefined;
          const usage = msg?.role === "assistant" && tokenUsage("pi", msg.usage, msg.model);
          if (usage) {
            const key = typeof msg.id === "string" && msg.id ? msg.id :
              typeof msg.timestamp === "number" ? `at:${msg.timestamp}` : `message:${messageIndex}`;
            queue.push(requestUsage(key, usage, clock.duration()));
          }
          streaming = false;
          clock.reset();
        } else if (evType === "message_update") {
          if (!streaming) { streaming = true; messageIndex++; }
          const ev = (parsed.assistantMessageEvent as Record<string, unknown>) ?? {};
          const kind = String(ev.type || "");
          if (["text_delta", "thinking_delta", "toolcall_delta"].includes(kind) && ev.delta) clock.delta();
          if (kind === "text_delta" && typeof ev.delta === "string") {
            finalText += ev.delta;
            queue.push({ type: "text_delta", text: ev.delta });
          } else if (kind === "thinking_start") {
            queue.push({ type: "runtime_activity", phase: "thinking" });
          } else if (kind === "thinking_delta" && typeof ev.delta === "string") {
            queue.push({ type: "thought_delta", text: ev.delta });
          }
        } else if (evType === "auto_compaction_start" || evType === "compaction_start") {
          clock.reset();
          queue.push({ type: "runtime_activity", phase: "compacting" });
        } else if (evType === "auto_compaction_end" || evType === "compaction_end") {
          queue.push({ type: "compaction" });
        } else if (evType === "tool_execution_start" || evType === "tool_execution_end") {
          clock.reset();
          const callId = String(parsed.toolCallId || crypto.randomBytes(4).toString("hex"));
          const existing = toolCalls.get(callId);
          const snap: ToolCallSnapshot = {
            callId,
            toolName: String(parsed.toolName || existing?.toolName || "tool"),
            args: (parsed.args as Record<string, unknown>) ?? existing?.args ?? {},
            status:
              evType === "tool_execution_end"
                ? parsed.isError
                  ? "error"
                  : "completed"
                : "running",
            resultPreview:
              parsed.result !== undefined
                ? truncateToolPreview(
                    typeof parsed.result === "string"
                      ? parsed.result
                      : JSON.stringify(parsed.result)
                  )
                : existing?.resultPreview,
          };
          toolCalls.set(callId, snap);
          queue.push({ type: "tool_call", toolCall: snap });
        } else if (evType === "error" && typeof parsed.message === "string") {
          queue.push({ type: "error", code: "PI_ERROR", message: parsed.message });
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        lineBuffer += chunk.toString("utf-8");
        const parts = lineBuffer.split(/\r?\n/);
        lineBuffer = parts.pop() ?? "";
        for (const p of parts) handleLine(p);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrText = (stderrText + chunk.toString("utf-8")).slice(-4000);
      });

      await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          if (lineBuffer.trim()) handleLine(lineBuffer);
          if (this.cancelled) {
            queue.push({ type: "turn_complete", stopReason: "cancelled", finalText });
            resolve();
            return;
          }
          if (code !== 0 && !finalText) {
            queue.push({
              type: "error",
              code: "PI_EXIT_ERROR",
              message: stderrText.trim() || `Pi CLI 退出异常 (code=${code ?? "unknown"})`,
            });
            queue.push({ type: "turn_complete", stopReason: "error", finalText });
          } else {
            queue.push({ type: "turn_complete", stopReason: "end_turn", finalText });
          }
          resolve();
        });
      });
    } catch (err) {
      if (!this.cancelled) {
        queue.push({
          type: "error",
          code: "PI_SPAWN_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      queue.push({
        type: "turn_complete",
        stopReason: this.cancelled ? "cancelled" : "error",
        finalText,
      });
    } finally {
      this.activeChild = null;
      queue.end();
    }
  }

  async resolveApproval(): Promise<void> {
    // Pi runs in headless JSON mode
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    if (this.activeChild) {
      if (this.usingRemoteTransport) {
        (this.activeChild as SpawnedTransportProcess).kill("SIGTERM");
      } else {
        killChild(this.activeChild as ChildProcess);
      }
    }
    this.activeChild = null;
  }

  async close(): Promise<void> {
    await this.cancelTurn();
  }
}

export class PiAdapter implements AgentRuntimeAdapter {
  readonly type = "pi" as const;
  readonly capabilities = RUNTIME_METADATA.pi.capabilities;

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "pi";
    const meta = {
      type: "pi" as const,
      displayName: "Pi",
      description: "极简可扩展终端编程智能体（pi.dev），支持 JSON / RPC 模式与多模型切换",
      installCommand: "npm install -g @earendil-works/pi-coding-agent",
      updateCommand: "npm install -g @earendil-works/pi-coding-agent@latest",
      loginCommand: "pi",
      docsUrl: "https://pi.dev/",
      isDebug: false,
      models: [],
    };

    try {
      const { version, binaryPath: resolvedPath } = await probeCliBinary(bin, {
        env: { ...process.env, ...env }, directOnly: true,
      });
      const auth = probePiAuthStatus();
      return { ...meta, available: true, version, binaryPath: resolvedPath, ...auth };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 Pi CLI (${bin})，可按需点击安装或配置自定义路径`,
        hintCode: "runtime.hint.piNotFound",
        hintParams: { bin },
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new PiSession(options);
  }
}
