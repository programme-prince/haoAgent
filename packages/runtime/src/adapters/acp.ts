import { tokenUsage } from "../usage.js";
import crypto from "node:crypto";
import { classifyApprovalActionType } from "../shared/approval.js";
import { probeCliBinary } from "../shared/process.js";
import { truncateToolPreview } from "../preview.js";
import { RUNTIME_METADATA, type RuntimeEvent, type RuntimeHealthInfo } from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";

const INIT_TIMEOUT_MS = 15_000;

function canReplaceSession(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === -32601) return true;
  const message = error instanceof Error ? error.message.trim() : String(error);
  // A missing file or provider is not evidence that the session is gone.
  return /^(?:unknown session|session(?: id)? (?:not found|does not exist)|no such session)(?:[.:]|$)/i.test(message)
    || /^(?:method not found|(?:session\/load|loadSession) (?:is )?(?:not supported|unsupported|not implemented))(?:[.:]|$)/i.test(message);
}

class AcpSession implements RuntimeSession {
  readonly id = `acp_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private readonly rpc: StdioJsonRpcClient;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private accumulatedText = "";
  private resumeNotice?: string;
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
      transport: options.transport,
    });
    this.externalSessionId = options.reviewOnly ? undefined : options.resumeExternalSessionId;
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
        const toolCall = params.toolCall as { title?: unknown; kind?: unknown; name?: unknown } | undefined;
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
        return {
          outcome:
            res.decision === "allow"
              ? { outcome: "selected", optionId: "allow_once" }
              : { outcome: "cancelled" },
        };
      }
      return {};
    });

    const initRes = await this.rpc.request<{ agentCapabilities?: { loadSession?: boolean } }>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "haoAgent", version: "0.1.0" },
    }, INIT_TIMEOUT_MS);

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
    if (this.externalSessionId && initRes?.agentCapabilities?.loadSession !== false) {
      try {
        const loaded = await this.rpc.request<{ sessionId?: string }>("session/load", {
          sessionId: this.externalSessionId,
          cwd,
          mcpServers,
        }, INIT_TIMEOUT_MS);
        if (loaded?.sessionId) this.externalSessionId = loaded.sessionId;
        return;
      } catch (error) {
        if (!canReplaceSession(error)) throw error;
      }
    }

    const sessionRes = await this.rpc.request<{ sessionId?: string }>("session/new", {
      cwd,
      mcpServers,
    }, INIT_TIMEOUT_MS);
    if (!sessionRes?.sessionId) throw new Error("ACP session/new 未返回会话 ID");
    if (this.externalSessionId) {
      this.resumeNotice = "ACP 智能体不支持续聊或原会话不存在，已新建会话。";
    }
    this.externalSessionId = sessionRes.sessionId;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.activeQueue = queue;
    this.accumulatedText = "";

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }
    if (this.resumeNotice) {
      queue.push({ type: "runtime_notice", message: this.resumeNotice });
      this.resumeNotice = undefined;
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
        if (usage) queue.push({ type: "usage", usage, key: "prompt", aggregated: true });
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
  readonly capabilities = RUNTIME_METADATA.acp.capabilities;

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
      const { version, binaryPath: resolvedPath } = await probeCliBinary(bin, {
        firstLineOnly: false,
      });
      return { ...meta, available: true, version, binaryPath: resolvedPath };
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
    try {
      await session.init();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
}
