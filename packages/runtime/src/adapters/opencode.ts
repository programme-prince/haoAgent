import crypto from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type {
  RuntimeEvent,
  RuntimeHealthInfo,
  ToolCallSnapshot,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

const execFileAsync = promisify(execFile);

function killChild(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

class OpenCodeSession implements RuntimeSession {
  readonly id = `opencode_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeChild: ChildProcess | null = null;
  private cancelled = false;

  constructor(private readonly options: StartSessionOptions) {
    this.externalSessionId = options.resumeExternalSessionId;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.cancelled = false;
    void this.run(prompt, queue);
    return queue;
  }

  private async run(prompt: string, queue: AsyncEventQueue<RuntimeEvent>): Promise<void> {
    const binary = this.options.runtimeConfig.binary || "opencode";
    const fullPrompt = this.options.systemPrompt
      ? `${this.options.systemPrompt}\n\n---\n\n${prompt}`
      : prompt;
    const args: string[] = [
      ...(this.options.runtimeConfig.args ?? []),
      "run",
      "--format",
      "json",
    ];
    if (this.options.runtimeConfig.model) {
      args.push("--model", this.options.runtimeConfig.model);
    }
    if (this.externalSessionId) {
      args.push("--session", this.externalSessionId);
    }
    args.push(fullPrompt);

    const useShell = process.platform === "win32" && !binary.toLowerCase().endsWith(".exe");
    let finalText = "";
    let stderrText = "";
    let lineBuffer = "";
    const toolCalls = new Map<string, ToolCallSnapshot>();

    try {
      const child = spawn(binary, args, {
        cwd: this.options.cwd || process.cwd(),
        env: { ...process.env, ...this.options.runtimeConfig.env },
        shell: useShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChild = child;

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

        const sid =
          typeof parsed.sessionID === "string"
            ? parsed.sessionID
            : typeof parsed.session_id === "string"
              ? parsed.session_id
              : undefined;
        if (sid && sid !== this.externalSessionId) {
          this.externalSessionId = sid;
          queue.push({ type: "session_ready", externalSessionId: sid });
        }

        const evType = String(parsed.type || "");
        const part = (parsed.part as Record<string, unknown>) ?? {};
        if (evType === "reasoning" || evType === "thought") {
          const text = String(part.text || parsed.text || "");
          if (text) queue.push({ type: "thought_delta", text });
        } else if (evType === "text") {
          const text = String(part.text || parsed.text || "");
          if (text) {
            finalText += text;
            queue.push({ type: "text_delta", text });
          }
        } else if (evType === "tool_use" || evType === "tool") {
          const callId = String(part.callID || part.id || crypto.randomBytes(4).toString("hex"));
          const state = (part.state as Record<string, unknown>) ?? {};
          const rawStatus = String(state.status || "running");
          const status =
            rawStatus === "completed" || rawStatus === "error" || rawStatus === "pending"
              ? rawStatus
              : "running";
          const snap: ToolCallSnapshot = {
            callId,
            toolName: String(part.tool || part.name || "tool"),
            args: (state.input as Record<string, unknown>) ?? {},
            status,
            resultPreview:
              state.output !== undefined ? String(state.output).slice(0, 500) : undefined,
          };
          toolCalls.set(callId, snap);
          queue.push({ type: "tool_call", toolCall: snap });
        } else if (evType === "error") {
          const errObj = (parsed.error as Record<string, unknown>) ?? {};
          queue.push({
            type: "error",
            code: "OPENCODE_ERROR",
            message: String(errObj.message || parsed.message || "OpenCode 执行失败"),
          });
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
              code: "OPENCODE_EXIT_ERROR",
              message: stderrText.trim() || `OpenCode CLI 退出异常 (code=${code ?? "unknown"})`,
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
          code: "OPENCODE_SPAWN_ERROR",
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
    // OpenCode headless run uses local opencode permission config
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    killChild(this.activeChild);
    this.activeChild = null;
  }

  async close(): Promise<void> {
    await this.cancelTurn();
  }
}

export class OpenCodeAdapter implements AgentRuntimeAdapter {
  readonly type = "opencode" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "opencode";
    const meta = {
      type: "opencode" as const,
      displayName: "OpenCode CLI",
      description: "开源终端编程智能体（opencode），支持多模型供应商与 JSON 事件流",
      installCommand: "npm install -g @opencode/cli",
      updateCommand: "npm install -g @opencode/cli@latest",
      loginCommand: "opencode auth login",
      docsUrl: "https://opencode.ai/docs/cli/",
      isDebug: false,
      models: [],
    };

    try {
      const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 4000,
        windowsHide: true,
      });
      let resolvedPath = bin;
      try {
        const locateCmd = process.platform === "win32" ? "where" : "which";
        const loc = await execFileAsync(locateCmd, [bin], {
          shell: process.platform === "win32",
          timeout: 3000,
          windowsHide: true,
        });
        const firstLine = loc.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
        if (firstLine) resolvedPath = firstLine.trim();
      } catch {
        // fallback to bin
      }
      const version = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || "installed";
      return { ...meta, available: true, version, binaryPath: resolvedPath };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 OpenCode CLI (${bin})，可按需点击安装或配置自定义路径`,
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new OpenCodeSession(options);
  }
}
