import { tokenUsage } from "../usage.js";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { truncateToolPreview } from "../preview.js";
import type { RuntimeEvent, RuntimeHealthInfo } from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";

const execFileAsync = promisify(execFile);

class AcpSession implements RuntimeSession {
  readonly id = `acp_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private readonly rpc: StdioJsonRpcClient;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private accumulatedText = "";
  private readonly pendingApprovals = new Map<
    string,
    (decision: { decision: "allow" | "deny"; reason?: string }) => void
  >();

  constructor(private readonly options: StartSessionOptions) {
    const binary = options.runtimeConfig.binary || "claude-agent-acp";
    const args = options.runtimeConfig.args ?? [];
    this.rpc = new StdioJsonRpcClient(binary, args, {
      cwd: options.cwd || process.cwd(),
      env: options.runtimeConfig.env,
    });
  }

  async init(): Promise<void> {
    this.rpc.start();

    this.rpc.onNotification((method, params) => {
      if (method !== "session/update" || !this.activeQueue) return;
      const update = (params.update as Record<string, unknown>) ?? {};
      const kind = String(update.sessionUpdate || "");

      if (kind === "agent_message_chunk") {
        const content = update.content;
        const text =
          typeof content === "string"
            ? content
            : typeof (content as { text?: string })?.text === "string"
              ? (content as { text: string }).text
              : "";
        if (text) {
          this.accumulatedText += text;
          this.activeQueue.push({ type: "text_delta", text });
        }
      } else if (kind === "agent_thought_chunk") {
        const content = update.content;
        const text =
          typeof content === "string"
            ? content
            : typeof (content as { text?: string })?.text === "string"
              ? (content as { text: string }).text
              : "";
        if (text) this.activeQueue.push({ type: "thought_delta", text });
        else this.activeQueue.push({ type: "runtime_activity", phase: "thinking" });
      } else if (kind === "compaction_started" || kind === "context_compaction_started") {
        this.activeQueue.push({ type: "runtime_activity", phase: "compacting" });
      } else if (kind === "compaction_completed" || kind === "context_compaction_completed") {
        this.activeQueue.push({ type: "compaction" });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const rawStatus = String(update.status || "running");
        const status =
          rawStatus === "completed" || rawStatus === "error" || rawStatus === "pending"
            ? rawStatus
            : "running";
        this.activeQueue.push({
          type: "tool_call",
          toolCall: {
            callId: String(update.toolCallId || update.id || crypto.randomBytes(4).toString("hex")),
            toolName: String(update.title || update.name || "tool"),
            args: (update.rawInput as Record<string, unknown>) ?? {},
            status,
            resultPreview:
              update.rawOutput !== undefined
                ? truncateToolPreview(String(update.rawOutput))
                : undefined,
          },
        });
      } else if (kind === "plan" && Array.isArray(update.entries)) {
        this.activeQueue.push({
          type: "plan_update",
          steps: (update.entries as Array<Record<string, unknown>>).map((e) => ({
            title: String(e.content || e.title || ""),
            status: String(e.status || "pending"),
          })),
        });
      }
    });

    this.rpc.onServerRequest(async (_reqId, method, params) => {
      if (method === "session/request_permission") {
        if (this.options.approvalPolicy === "full-auto") {
          return { outcome: { outcome: "selected", optionId: "allow_once" } };
        }
        const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
        this.activeQueue?.push({
          type: "approval_request",
          approvalId,
          actionType: "other",
          summary: String((params.toolCall as { title?: string })?.title || "请求执行操作"),
          detail: params,
        });

        const res = await new Promise<{ decision: "allow" | "deny"; reason?: string }>((resolve) => {
          this.pendingApprovals.set(approvalId, resolve);
        });
        return {
          outcome:
            res.decision === "allow"
              ? { outcome: "selected", optionId: "allow_once" }
              : { outcome: "cancelled" },
        };
      }
      return {};
    });

    await this.rpc.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "haoAgent", version: "0.1.0" },
    });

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

    const sessionRes = await this.rpc.request<{ sessionId?: string }>("session/new", {
      cwd: this.options.cwd || process.cwd(),
      mcpServers,
    });
    this.externalSessionId = sessionRes.sessionId;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.activeQueue = queue;
    this.accumulatedText = "";

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }

    const fullPrompt = `${this.options.systemPrompt}\n\n---\n\n${prompt}`;

    this.rpc
      .request<{ stopReason?: string; usage?: unknown }>("session/prompt", {
        sessionId: this.externalSessionId,
        prompt: [{ type: "text", text: fullPrompt }],
      })
      .then((res) => {
        const usage = tokenUsage("acp", res.usage);
        // session/prompt reports the turn total, without per-request timings.
        if (usage) queue.push({ type: "usage", usage, key: "prompt" });
        const stopReason =
          res.stopReason === "cancelled" || res.stopReason === "max_tokens"
            ? res.stopReason
            : "end_turn";
        queue.push({
          type: "turn_complete",
          stopReason,
          finalText: this.accumulatedText,
        });
        queue.end();
      })
      .catch((err: unknown) => {
        queue.push({
          type: "error",
          code: "ACP_PROMPT_FAILED",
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
    await this.rpc.close();
  }
}

export class AcpAdapter implements AgentRuntimeAdapter {
  readonly type = "acp" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "claude-agent-acp";
    const meta = {
      type: "acp" as const,
      displayName: "ACP 标准协议智能体",
      description: "支持 Agent Client Protocol 的通用本地智能体（如 claude-agent-acp / codex-acp / Gemini CLI）",
      installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
      updateCommand: "npm install -g @agentclientprotocol/claude-agent-acp@latest",
      docsUrl: "https://agentclientprotocol.com/",
      isDebug: false,
      models: [],
    };
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 4000,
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
      return { ...meta, available: true, version: stdout.trim(), binaryPath: resolvedPath };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 ACP 可执行文件 (${bin})，可安装 @agentclientprotocol/claude-agent-acp 或配置自定义路径`,
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new AcpSession(options);
    await session.init();
    return session;
  }
}
