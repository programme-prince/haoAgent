import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeManager, RuntimeSession } from "@haoagent/runtime";
import { supportsRuntimeReviewOnly, type RuntimeConfig, type RuntimeType, CodedError } from "@haoagent/shared";

export class ToolFreeViolation extends Error {}

export type ToolFreeDispatchCheck = (runtimeType: RuntimeType, model: string | undefined, cwd: string, signal: AbortSignal) => Promise<void> | undefined;

async function createScratchDir(signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await mkdtemp(join(tmpdir(), "hao-review-"));
    } catch (error) {
      if (attempt >= 3 || !["EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await delay(100 * (attempt + 1), undefined, { signal });
    }
  }
}

export async function runToolFree(manager: Pick<RuntimeManager, "createSession">, channelId: string,
  config: RuntimeConfig, systemPrompt: string, prompt: string, signal: AbortSignal, runtimeType: RuntimeType = "claude-sdk",
  checkDispatchBefore?: ToolFreeDispatchCheck) {
  if (!supportsRuntimeReviewOnly(runtimeType)) {
    throw new CodedError("core.sideChatUnsupportedRuntime", { runtime: runtimeType }, 400);
  }
  const cwd = await createScratchDir(signal);
  let session: RuntimeSession | undefined;
  const cancel = () => { void session?.cancelTurn().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const dispatchCheck = checkDispatchBefore?.(runtimeType, config.model, cwd, signal);
    if (dispatchCheck) await dispatchCheck;
    signal.throwIfAborted();
    session = await manager.createSession(runtimeType, {
      botId: "readonly", botName: "只读问答", channelId, cwd,
      runtimeConfig: config, systemPrompt, approvalPolicy: "ask-all", mcpServers: [], reviewOnly: true,
    });
    signal.throwIfAborted();
    for await (const event of session.sendTurn(prompt)) {
      signal.throwIfAborted();
      if (event.type === "approval_request" || event.type === "tool_call" || event.type === "tool_output") {
        throw new ToolFreeViolation();
      }
      if (event.type === "error") throw new Error(event.message?.trim() || "restricted runtime unavailable");
      if (event.type === "turn_complete" && event.stopReason === "end_turn") return event.finalText;
    }
    throw new Error("no result");
  } finally {
    signal.removeEventListener("abort", cancel);
    await session?.close().catch(() => {});
    // Windows may keep a child process's working directory locked after close.
    // Cleanup must never replace the answer or hide the actual model error.
    await rm(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
      .catch(error => console.warn("[tool-free] 清理临时目录失败", error));
  }
}
