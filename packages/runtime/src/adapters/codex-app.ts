import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ReasoningEffort,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeModelOption,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";

const execFileAsync = promisify(execFile);

interface CodexModelListItem {
  id?: string;
  model?: string;
  slug?: string;
  displayName?: string;
  display_name?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  default_reasoning_level?: string;
  supportedReasoningEfforts?: Array<string | { reasoningEffort?: string; effort?: string }>;
  supported_reasoning_levels?: Array<string | { reasoningEffort?: string; effort?: string }>;
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);

function normalizeEffort(raw?: string): ReasoningEffort | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "extra_high" || v === "extra-high") return "xhigh";
  return VALID_EFFORTS.has(v as ReasoningEffort) ? (v as ReasoningEffort) : undefined;
}

function extractCodexEfforts(item: CodexModelListItem): ReasoningEffort[] {
  const rawList = item.supportedReasoningEfforts ?? item.supported_reasoning_levels;
  if (Array.isArray(rawList) && rawList.length > 0) {
    const out: ReasoningEffort[] = [];
    for (const entry of rawList) {
      const val =
        typeof entry === "string"
          ? normalizeEffort(entry)
          : normalizeEffort(entry?.reasoningEffort ?? entry?.effort);
      if (val && !out.includes(val)) out.push(val);
    }
    if (out.length > 0) return out;
  }
  return ["low", "medium", "high", "xhigh"];
}

function readCodexConfigInfo(): {
  defaultModel?: string;
  defaultEffort?: ReasoningEffort;
  catalogPath?: string;
} {
  try {
    const cfgPath = path.join(os.homedir(), ".codex", "config.toml");
    if (!fs.existsSync(cfgPath)) return {};
    const raw = fs.readFileSync(cfgPath, "utf-8");
    const modelMatch = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = raw.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    const catalogMatch = raw.match(/^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m);
    return {
      defaultModel: modelMatch?.[1]?.trim(),
      defaultEffort: normalizeEffort(effortMatch?.[1]),
      catalogPath: catalogMatch?.[1]?.trim(),
    };
  } catch {
    return {};
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

async function fetchCodexLiveModels(bin: string): Promise<RuntimeModelOption[]> {
  const { defaultModel, defaultEffort, catalogPath } = readCodexConfigInfo();
  let items: CodexModelListItem[] = [];

  // 1. 优先实时向本机 codex app-server 请求 model/list
  const rpc = new StdioJsonRpcClient(bin, ["app-server"], { cwd: process.cwd() });
  try {
    await withTimeout(
      rpc.request("initialize", { clientInfo: { name: "haoAgent-probe", version: "0.1.0" } }),
      4000
    );
    rpc.notify("initialized", {});
    const res = await withTimeout(
      rpc.request<{ data?: CodexModelListItem[]; models?: CodexModelListItem[] }>("model/list", {}),
      5000
    );
    items = res?.data ?? res?.models ?? [];
  } catch {
    // fallback below
  } finally {
    rpc.close();
  }

  // 2. 若 app-server 不可用，降级读取 config.toml 指向的 model_catalog_json
  if (items.length === 0 && catalogPath && fs.existsSync(catalogPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(catalogPath, "utf-8")) as {
        models?: CodexModelListItem[];
        data?: CodexModelListItem[];
      };
      items = parsed.models ?? parsed.data ?? [];
    } catch {
      // ignore
    }
  }

  const seen = new Set<string>();
  const models: RuntimeModelOption[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    const id = (item.model || item.id || item.slug || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = extractCodexEfforts(item);
    const modelDefEffort =
      normalizeEffort(item.defaultReasoningEffort ?? item.default_reasoning_level) ??
      defaultEffort ??
      "medium";
    models.push({
      id,
      label: (item.displayName || item.display_name || id).trim(),
      description: item.description?.trim(),
      isDefault: defaultModel ? id === defaultModel : Boolean(item.isDefault),
      reasoningEfforts: efforts,
      defaultReasoningEffort: efforts.includes(modelDefEffort) ? modelDefEffort : efforts[0],
    });
  }

  if (defaultModel && !seen.has(defaultModel)) {
    models.unshift({
      id: defaultModel,
      label: defaultModel,
      description: "来自 ~/.codex/config.toml 默认配置",
      isDefault: true,
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: defaultEffort ?? "medium",
    });
  }

  models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return models;
}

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
      const effort = this.options.runtimeConfig.reasoningEffort;
      const codexEffort = effort === "max" ? "xhigh" : effort;
      const res = await this.rpc.request<{ thread?: { id?: string } }>("thread/start", {
        model: this.options.runtimeConfig.model,
        ...(codexEffort ? { reasoningEffort: codexEffort, effort: codexEffort } : {}),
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

    const effort = this.options.runtimeConfig.reasoningEffort;
    const codexEffort = effort === "max" ? "xhigh" : effort;

    this.rpc
      .request<{ turn?: { id?: string } }>("turn/start", {
        threadId: this.externalSessionId,
        ...(this.options.runtimeConfig.model ? { model: this.options.runtimeConfig.model } : {}),
        ...(codexEffort ? { effort: codexEffort } : {}),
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
    const bin = binaryOverride?.trim() || "codex";
    const meta = {
      type: "codex-app" as const,
      displayName: "OpenAI Codex",
      description: "OpenAI 官方本地编程智能体 CLI，通过 App-Server 双向 JSON-RPC 驱动",
      installCommand: "npm install -g @openai/codex",
      updateCommand: "npm install -g @openai/codex@latest",
      loginCommand: "codex login",
      docsUrl: "https://github.com/openai/codex",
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
      const models = await fetchCodexLiveModels(bin);
      return { ...meta, available: true, version: stdout.trim(), binaryPath: resolvedPath, models };
    } catch {
      return {
        ...meta,
        available: false,
        models: [],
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
