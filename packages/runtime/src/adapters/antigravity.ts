import { tokenUsage } from "../usage.js";
import { probeAntigravityAuthStatus } from "../auth-status.js";
import crypto from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { truncateToolPreview } from "../preview.js";
import type {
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

function readAntigravityModels(): RuntimeModelOption[] {
  const models: RuntimeModelOption[] = [];
  try {
    const cfgPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as {
        model?: string | { name?: string };
      };
      const defaultModel =
        typeof parsed.model === "string"
          ? parsed.model.trim()
          : typeof parsed.model?.name === "string"
            ? parsed.model.name.trim()
            : "";
      if (defaultModel) {
        models.push({
          id: defaultModel,
          label: defaultModel,
          description: "来自 ~/.gemini/antigravity-cli/settings.json 默认配置",
          isDefault: true,
          reasoningEfforts: [],
        });
      }
    }
  } catch {
    // ignore settings read errors
  }
  return models;
}

class AntigravitySession implements RuntimeSession {
  readonly id = `agy_${crypto.randomBytes(6).toString("hex")}`;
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
    const binary = this.options.runtimeConfig.binary || "agy";
    const fullPrompt = this.options.systemPrompt
      ? `${this.options.systemPrompt}\n\n---\n\n${prompt}`
      : prompt;
    const args: string[] = [
      ...(this.options.runtimeConfig.args ?? []),
      "-p",
      fullPrompt,
      "--output-format",
      "stream-json",
    ];
    if (this.options.runtimeConfig.model) {
      args.push("--model", this.options.runtimeConfig.model);
    }
    if (this.externalSessionId) {
      args.push("--resume", this.externalSessionId);
    }
    if (this.options.approvalPolicy === "full-auto") {
      args.push("--dangerously-skip-permissions");
    }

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
          // Plain text fallback if CLI does not emit JSON lines
          finalText += (finalText ? "\n" : "") + line;
          queue.push({ type: "text_delta", text: (finalText ? "\n" : "") + line });
          return;
        }

        const convId =
          typeof parsed.conversation_id === "string"
            ? parsed.conversation_id
            : typeof parsed.session_id === "string"
              ? parsed.session_id
              : undefined;
        if (convId && convId !== this.externalSessionId) {
          this.externalSessionId = convId;
          queue.push({ type: "session_ready", externalSessionId: convId });
        }

        const evType = String(parsed.type || "");
        if (evType === "result" || evType === "usage") {
          // These are replaceable turn snapshots, with no request/stream pairing.
          const usage = tokenUsage("generic", parsed.usage ?? parsed, parsed.model);
          if (usage) queue.push({ type: "usage", usage, key: "result" });
        }
        if (evType === "thought" || evType === "thinking") {
          const text = String(parsed.text || parsed.delta || parsed.content || "");
          if (text) queue.push({ type: "thought_delta", text });
          else queue.push({ type: "runtime_activity", phase: "thinking" });
        } else if (evType === "compacting" || evType === "compaction_start") {
          queue.push({ type: "runtime_activity", phase: "compacting" });
        } else if (evType === "compaction" || evType === "compacted") {
          queue.push({ type: "compaction" });
        } else if (evType === "text" || evType === "message" || evType === "assistant" || evType === "delta") {
          const text =
            typeof parsed.delta === "string"
              ? parsed.delta
              : typeof parsed.text === "string"
                ? parsed.text
                : typeof parsed.content === "string"
                  ? parsed.content
                  : "";
          if (text) {
            finalText += text;
            queue.push({ type: "text_delta", text });
          }
        } else if (evType === "tool_use" || evType === "tool_call" || evType === "tool_result") {
          const callId = String(parsed.id || parsed.tool_call_id || crypto.randomBytes(4).toString("hex"));
          const existing = toolCalls.get(callId);
          const snap: ToolCallSnapshot = {
            callId,
            toolName: String(parsed.name || parsed.tool || existing?.toolName || "tool"),
            args:
              (parsed.input as Record<string, unknown>) ??
              (parsed.args as Record<string, unknown>) ??
              existing?.args ??
              {},
            status:
              evType === "tool_result"
                ? parsed.is_error
                  ? "error"
                  : "completed"
                : "running",
            resultPreview:
              parsed.output !== undefined
                ? truncateToolPreview(String(parsed.output))
                : parsed.result !== undefined
                  ? truncateToolPreview(String(parsed.result))
                  : existing?.resultPreview,
          };
          toolCalls.set(callId, snap);
          queue.push({ type: "tool_call", toolCall: snap });
        } else if (typeof parsed.response === "string" && parsed.response && !finalText) {
          finalText = parsed.response;
          queue.push({ type: "text_delta", text: parsed.response });
        } else if (evType === "error" && typeof parsed.message === "string") {
          queue.push({ type: "error", code: "AGY_ERROR", message: parsed.message });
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
              code: "AGY_EXIT_ERROR",
              message: stderrText.trim() || `Antigravity CLI 退出异常 (code=${code ?? "unknown"})`,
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
          code: "AGY_SPAWN_ERROR",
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
    // Headless agy uses CLI policy settings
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

export class AntigravityAdapter implements AgentRuntimeAdapter {
  readonly type = "antigravity" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "agy";
    const installCommand =
      process.platform === "win32"
        ? 'powershell -NoProfile -Command "irm https://antigravity.google/cli/install.ps1 | iex"'
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash";
    const meta = {
      type: "antigravity" as const,
      displayName: "Antigravity CLI",
      description: "Google Antigravity 终端智能体（agy），原生支持无头 JSON 流与多模型协同",
      installCommand,
      updateCommand: installCommand,
      loginCommand: "agy login",
      docsUrl: "https://antigravity.google/docs/cli/reference",
      isDebug: false,
      models: readAntigravityModels(),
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
      const auth = await probeAntigravityAuthStatus(bin);
      const version = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || "installed";
      return { ...meta, available: true, version, binaryPath: resolvedPath, ...auth };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 Antigravity CLI (${bin})，可按需点击安装或指定可执行路径`,
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new AntigravitySession(options);
  }
}
