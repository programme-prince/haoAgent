import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeEvent, RuntimeHealthInfo } from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";

const execFileAsync = promisify(execFile);

/**
 * OpenAI Codex App-Server 适配器：
 * 通过 `codex app-server` 持久化双向 JSON-RPC 2.0 连接管理 Thread / Turn / Item 与反向权限审批。
 */
class CodexAppSession implements RuntimeSession {
  readonly id = `codex_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private readonly rpc: StdioJsonRpcClient;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private activeTurnId: string | null = null;
  private accumulatedText = "";
  private readonly pendingApprovals = new Map<
    string,
    (decision: { decision: "allow" | "deny"; reason?: string }) => void
  >();

  constructor(private readonly options: StartSessionOptions) {
    const binary = options.runtimeConfig.binary || "codex";
    const args = options.runtimeConfig.args?.length ? options.runtimeConfig.args : ["app-server"];
    this.rpc = new StdioJsonRpcClient(binary, args, {
      cwd: options.cwd || process.cwd(),
      env: options.runtimeConfig.env,
    });
    this.externalSessionId = options.resumeExternalSessionId;
  }

  async init(): Promise<void> {
    this.rpc.start();

    this.rpc.onNotification((method, params) => {
      const queue = this.activeQueue;
      if (!queue) return;

      if (method === "item/agentMessage/delta") {
        const delta = String(params.delta || "");
        if (delta) {
          this.accumulatedText += delta;
          queue.push({ type: "text_delta", text: delta });
        }
      } else if (method === "item/reasoning/summaryTextDelta") {
        const delta = String(params.delta || "");
        if (delta) queue.push({ type: "thought_delta", text: delta });
      } else if (method === "item/started" || method === "item/completed") {
        const item = (params.item as Record<string, unknown>) ?? {};
        const itemType = String(item.type || "");
        if (itemType === "commandExecution" || itemType === "mcpToolCall" || itemType === "fileChange") {
          queue.push({
            type: "tool_call",
            toolCall: {
              callId: String(item.id || crypto.randomBytes(4).toString("hex")),
              toolName: String(item.tool || item.command || itemType),
              args: item,
              status: method === "item/completed" ? "completed" : "running",
              resultPreview:
                item.aggregatedOutput !== undefined
                  ? String(item.aggregatedOutput).slice(0, 500)
                  : undefined,
            },
          });
        }
      } else if (method === "turn/completed") {
        this.activeTurnId = null;
        queue.push({
          type: "turn_complete",
          stopReason: "end_turn",
          finalText: this.accumulatedText,
        });
        queue.end();
      }
    });

    this.rpc.onServerRequest(async (_reqId, method, params) => {
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval"
      ) {
        if (this.options.approvalPolicy === "full-auto") {
          return { decision: "accept" };
        }
        const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
        this.activeQueue?.push({
          type: "approval_request",
          approvalId,
          actionType: method.includes("command") ? "command" : "file_write",
          summary: String(params.command || params.reason || method),
          detail: params,
        });

        const res = await new Promise<{ decision: "allow" | "deny"; reason?: string }>((resolve) => {
          this.pendingApprovals.set(approvalId, resolve);
        });
        return { decision: res.decision === "allow" ? "accept" : "deny" };
      }
      return {};
    });

    await this.rpc.request("initialize", {
      clientInfo: { name: "haoAgent", version: "0.1.0" },
    });
    this.rpc.notify("initialized", {});

    if (this.externalSessionId) {
      await this.rpc.request("thread/resume", { threadId: this.externalSessionId });
    } else {
      const res = await this.rpc.request<{ thread?: { id?: string } }>("thread/start", {
        model: this.options.runtimeConfig.model,
        cwd: this.options.cwd || process.cwd(),
        ephemeral: false,
      });
      this.externalSessionId = res.thread?.id;
    }
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.activeQueue = queue;
    this.accumulatedText = "";

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }

    const fullText = `${this.options.systemPrompt}\n\n---\n\n${prompt}`;

    this.rpc
      .request<{ turn?: { id?: string } }>("turn/start", {
        threadId: this.externalSessionId,
        input: [{ type: "text", text: fullText }],
      })
      .then((res) => {
        this.activeTurnId = res.turn?.id ?? null;
      })
      .catch((err: unknown) => {
        queue.push({
          type: "error",
          code: "CODEX_TURN_ERROR",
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
    if (this.externalSessionId && this.activeTurnId) {
      await this.rpc
        .request("turn/interrupt", {
          threadId: this.externalSessionId,
          turnId: this.activeTurnId,
        })
        .catch(() => {});
    }
  }

  async close(): Promise<void> {
    await this.rpc.close();
  }
}

export class CodexAppServerAdapter implements AgentRuntimeAdapter {
  readonly type = "codex-app" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride || "codex";
    try {
      const { stdout } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 5000,
      });
      return { type: "codex-app", available: true, version: stdout.trim(), binaryPath: bin };
    } catch {
      return {
        type: "codex-app",
        available: false,
        hint: "未检测到 codex CLI，请先安装 @openai/codex 并完成登录 (codex login)",
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new CodexAppSession(options);
    await session.init();
    return session;
  }
}
