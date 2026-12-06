import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import type { RuntimeEvent, RuntimeHealthInfo } from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

const execFileAsync = promisify(execFile);

/**
 * Claude Code 适配器：
 * 通过本机已登录的 Claude Code CLI 无头流式协议（--output-format stream-json）驱动，
 * 原生注入 --mcp-config（含 haoagent-hub MCP）、--append-system-prompt 与 --resume 续聊。
 */
class ClaudeCodeSession implements RuntimeSession {
  readonly id = `claude_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private activeProc: ChildProcessWithoutNullStreams | null = null;
  private mcpConfigPath: string | null = null;

  constructor(private readonly options: StartSessionOptions) {
    this.externalSessionId = options.resumeExternalSessionId;
  }

  private ensureMcpConfigFile(): string | null {
    if (this.options.mcpServers.length === 0) return null;
    if (this.mcpConfigPath && fs.existsSync(this.mcpConfigPath)) {
      return this.mcpConfigPath;
    }

    const mcpServersMap: Record<string, Record<string, unknown>> = {};
    for (const srv of this.options.mcpServers) {
      if (srv.transport === "http" && srv.url) {
        mcpServersMap[srv.name] = {
          type: "http",
          url: srv.url,
          headers: srv.headers ?? {},
        };
      } else if (srv.command) {
        mcpServersMap[srv.name] = {
          type: "stdio",
          command: srv.command,
          args: srv.args ?? [],
          env: srv.env ?? {},
        };
      }
    }

    const tmpFile = path.join(os.tmpdir(), `haoagent-mcp-${this.id}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify({ mcpServers: mcpServersMap }, null, 2), "utf-8");
    this.mcpConfigPath = tmpFile;
    return tmpFile;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    const binary = this.options.runtimeConfig.binary || "claude";
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];

    if (this.options.runtimeConfig.model) {
      args.push("--model", this.options.runtimeConfig.model);
    }
    if (this.externalSessionId) {
      args.push("--resume", this.externalSessionId);
    } else if (this.options.systemPrompt) {
      args.push("--append-system-prompt", this.options.systemPrompt);
    }

    const mcpPath = this.ensureMcpConfigFile();
    if (mcpPath) {
      args.push("--mcp-config", mcpPath);
    }

    if (this.options.approvalPolicy === "full-auto") {
      args.push("--permission-mode", "bypassPermissions");
    } else if (this.options.approvalPolicy === "auto-safe") {
      args.push("--permission-mode", "acceptEdits");
    }

    const proc = spawn(binary, args, {
      cwd: this.options.cwd || process.cwd(),
      env: { ...process.env, ...this.options.runtimeConfig.env },
      shell: process.platform === "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeProc = proc;

    let finalText = "";
    const stderrLines: string[] = [];

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleStreamJson(msg, queue, (t) => {
          finalText += t;
        }, (full) => {
          if (full && !finalText) finalText = full;
        });
      } catch {
        // ignore non-json line
      }
    });

    const errRl = readline.createInterface({ input: proc.stderr });
    errRl.on("line", (l) => {
      stderrLines.push(l);
      if (stderrLines.length > 30) stderrLines.shift();
    });

    proc.on("close", (code, signal) => {
      this.activeProc = null;
      if (signal === "SIGTERM" || signal === "SIGINT") {
        queue.push({ type: "turn_complete", stopReason: "cancelled", finalText });
      } else if (code && code !== 0) {
        queue.push({
          type: "error",
          code: "CLAUDE_EXIT_ERROR",
          message: stderrLines.slice(-6).join("\n") || `Claude Code 退出码 ${code}`,
        });
        queue.push({ type: "turn_complete", stopReason: "error", finalText });
      } else {
        queue.push({ type: "turn_complete", stopReason: "end_turn", finalText });
      }
      queue.end();
    });

    proc.on("error", (err) => {
      this.activeProc = null;
      queue.push({ type: "error", code: "CLAUDE_SPAWN_ERROR", message: err.message });
      queue.push({ type: "turn_complete", stopReason: "error", finalText });
      queue.end();
    });

    // 通过 stdin 投喂 prompt，避免 Windows 命令行长度和特殊字符转义限制
    proc.stdin.write(prompt);
    proc.stdin.end();

    return queue;
  }

  private handleStreamJson(
    msg: Record<string, unknown>,
    queue: AsyncEventQueue<RuntimeEvent>,
    appendText: (delta: string) => void,
    setFinalFallback: (full: string) => void
  ): void {
    const type = String(msg.type || "");

    if (type === "system" && msg.subtype === "init" && typeof msg.session_id === "string") {
      this.externalSessionId = msg.session_id;
      queue.push({ type: "session_ready", externalSessionId: msg.session_id });
      return;
    }

    if (type === "stream_event") {
      const ev = (msg.event as Record<string, unknown>) ?? {};
      const delta = (ev.delta as Record<string, unknown>) ?? {};
      if (ev.type === "content_block_delta" && delta.type === "text_delta" && typeof delta.text === "string") {
        appendText(delta.text);
        queue.push({ type: "text_delta", text: delta.text });
      } else if (
        ev.type === "content_block_delta" &&
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        queue.push({ type: "thought_delta", text: delta.thinking });
      }
      return;
    }

    if (type === "assistant") {
      const message = (msg.message as { content?: Array<Record<string, unknown>> }) ?? {};
      for (const block of message.content ?? []) {
        if (block.type === "tool_use") {
          queue.push({
            type: "tool_call",
            toolCall: {
              callId: String(block.id || crypto.randomBytes(4).toString("hex")),
              toolName: String(block.name || "tool"),
              args: (block.input as Record<string, unknown>) ?? {},
              status: "running",
            },
          });
        } else if (block.type === "text" && typeof block.text === "string") {
          setFinalFallback(block.text);
        }
      }
      return;
    }

    if (type === "result" && typeof msg.result === "string") {
      setFinalFallback(msg.result);
    }
  }

  async resolveApproval(): Promise<void> {
    // 无头 CLI 模式走 permission-mode；后续接入 SDK canUseTool 时通过此处唤醒审批
  }

  async cancelTurn(): Promise<void> {
    if (this.activeProc) {
      this.activeProc.kill("SIGTERM");
      this.activeProc = null;
    }
  }

  async close(): Promise<void> {
    await this.cancelTurn();
    if (this.mcpConfigPath && fs.existsSync(this.mcpConfigPath)) {
      fs.rmSync(this.mcpConfigPath, { force: true });
      this.mcpConfigPath = null;
    }
  }
}

export class ClaudeSdkAdapter implements AgentRuntimeAdapter {
  readonly type = "claude-sdk" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride || "claude";
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 5000,
      });
      return { type: "claude-sdk", available: true, version: stdout.trim(), binaryPath: bin };
    } catch {
      return {
        type: "claude-sdk",
        available: false,
        hint: "未检测到 claude CLI，请先安装 Claude Code 并完成登录 (claude auth login)",
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new ClaudeCodeSession(options);
  }
}
