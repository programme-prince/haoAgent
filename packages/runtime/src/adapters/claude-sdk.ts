import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { promisify } from "node:util";
import type {
  ReasoningEffort,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeModelOption,
  ToolCallSnapshot,
} from "@haoagent/shared";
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
    if (this.options.runtimeConfig.reasoningEffort) {
      const claudeEffort =
        this.options.runtimeConfig.reasoningEffort === "xhigh"
          ? "max"
          : this.options.runtimeConfig.reasoningEffort;
      args.push("--effort", claudeEffort);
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
    const toolCallsById = new Map<string, ToolCallSnapshot>();

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        this.handleStreamJson(
          msg,
          queue,
          toolCallsById,
          (t) => {
            finalText += t;
          },
          (full) => {
            if (full && !finalText) finalText = full;
          }
        );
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
      const fallbackToolStatus: ToolCallSnapshot["status"] =
        code && code !== 0 ? "error" : "completed";
      for (const tc of toolCallsById.values()) {
        if (tc.status === "running" || tc.status === "pending") {
          const settled: ToolCallSnapshot = { ...tc, status: fallbackToolStatus };
          toolCallsById.set(tc.callId, settled);
          queue.push({ type: "tool_call", toolCall: settled });
        }
      }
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
    toolCallsById: Map<string, ToolCallSnapshot>,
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
          const callId = String(block.id || crypto.randomBytes(4).toString("hex"));
          const toolCall: ToolCallSnapshot = {
            callId,
            toolName: String(block.name || "tool"),
            args: (block.input as Record<string, unknown>) ?? {},
            status: "running",
          };
          toolCallsById.set(callId, toolCall);
          queue.push({ type: "tool_call", toolCall });
        } else if (block.type === "text" && typeof block.text === "string") {
          setFinalFallback(block.text);
        }
      }
      return;
    }

    if (type === "user") {
      const message = (msg.message as { content?: Array<Record<string, unknown>> }) ?? {};
      for (const block of message.content ?? []) {
        if (block.type === "tool_result") {
          const callId = String(block.tool_use_id || "");
          if (!callId) continue;
          const prev = toolCallsById.get(callId);
          const isErr = Boolean(block.is_error);
          const preview = extractToolResultPreview(block.content);
          const updated: ToolCallSnapshot = {
            callId,
            toolName: prev?.toolName ?? "tool",
            args: prev?.args ?? {},
            status: isErr ? "error" : "completed",
            resultPreview: preview || prev?.resultPreview,
          };
          toolCallsById.set(callId, updated);
          queue.push({ type: "tool_call", toolCall: updated });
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

function extractToolResultPreview(content: unknown): string {
  if (typeof content === "string") {
    return content.trim().slice(0, 600);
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
    return texts.join("\n").trim().slice(0, 600);
  }
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content).slice(0, 600);
    } catch {
      return "";
    }
  }
  return "";
}

function readClaudeLocalModels(): RuntimeModelOption[] {
  const models: RuntimeModelOption[] = [];
  const seen = new Set<string>();
  let defaultModel = "";
  let defaultEffort: ReasoningEffort = "medium";
  const claudeEfforts: ReasoningEffort[] = ["low", "medium", "high", "max"];

  try {
    const cfgPath = path.join(os.homedir(), ".claude", "settings.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
        model?: string;
        effortLevel?: string;
        modelPicker?: { options?: Array<{ model?: string; label?: string; description?: string }> };
        env?: Record<string, string>;
      };

      defaultModel = typeof cfg.model === "string" ? cfg.model.trim() : "";
      const rawEff = typeof cfg.effortLevel === "string" ? cfg.effortLevel.trim().toLowerCase() : "";
      if (rawEff === "low" || rawEff === "medium" || rawEff === "high" || rawEff === "max") {
        defaultEffort = rawEff;
      }

      // 1. 优先读取本机 ~/.claude/settings.json 的 modelPicker.options
      if (Array.isArray(cfg.modelPicker?.options)) {
        for (const opt of cfg.modelPicker.options) {
          const id = opt.model?.trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          models.push({
            id,
            label: opt.label?.trim() || id,
            description: opt.description?.trim(),
            isDefault: Boolean(defaultModel && id === defaultModel),
            reasoningEfforts: claudeEfforts,
            defaultReasoningEffort: defaultEffort,
          });
        }
      }

      // 2. 补充 settings.model 与 env 中配置的模型
      const envCandidates = [
        { id: defaultModel, desc: "来自 ~/.claude/settings.json 默认模型" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_SONNET_MODEL?.trim(), desc: "Claude CLI 默认 Sonnet 映射" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_OPUS_MODEL?.trim(), desc: "Claude CLI 默认 Opus 映射" },
        { id: cfg.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL?.trim(), desc: "Claude CLI 默认 Haiku 映射" },
        { id: cfg.env?.ANTHROPIC_SMALL_FAST_MODEL?.trim(), desc: "Claude CLI 默认快速模型" },
      ];
      for (const c of envCandidates) {
        if (!c.id || seen.has(c.id)) continue;
        seen.add(c.id);
        models.push({
          id: c.id,
          label: c.id,
          description: c.desc,
          isDefault: Boolean(defaultModel && c.id === defaultModel),
          reasoningEfforts: claudeEfforts,
          defaultReasoningEffort: defaultEffort,
        });
      }
    }
  } catch {
    // ignore invalid settings.json
  }

  // 3. 若本机未配置自定义 modelPicker / env，提供 Claude CLI 原生别名
  if (models.length === 0) {
    models.push(
      {
        id: "sonnet",
        label: "Claude Sonnet",
        description: "Claude Code 默认 Sonnet 别名",
        isDefault: true,
        reasoningEfforts: claudeEfforts,
        defaultReasoningEffort: defaultEffort,
      },
      {
        id: "opus",
        label: "Claude Opus",
        description: "Claude Code Opus 别名",
        reasoningEfforts: claudeEfforts,
        defaultReasoningEffort: defaultEffort,
      },
      {
        id: "haiku",
        label: "Claude Haiku",
        description: "Claude Code Haiku 别名",
        reasoningEfforts: claudeEfforts,
        defaultReasoningEffort: defaultEffort,
      }
    );
  } else {
    models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  }

  return models;
}

export class ClaudeSdkAdapter implements AgentRuntimeAdapter {
  readonly type = "claude-sdk" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "claude";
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
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 5000,
      });
      let resolvedPath = bin;
      try {
        const locateCmd = process.platform === "win32" ? "where" : "which";
        const loc = await execFileAsync(locateCmd, [bin], {
          shell: process.platform === "win32",
          timeout: 3000,
        });
        const firstLine = loc.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
        if (firstLine) resolvedPath = firstLine.trim();
      } catch {
        // fallback to bin
      }
      const models = readClaudeLocalModels();
      return { ...meta, available: true, version: stdout.trim(), binaryPath: resolvedPath, models };
    } catch {
      return {
        ...meta,
        available: false,
        models: [],
        hint: "未检测到 claude CLI，请先安装 Claude Code 并完成登录 (claude auth login)",
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new ClaudeCodeSession(options);
  }
}
