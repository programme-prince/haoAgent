import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeManager, RuntimeSession } from "@haoagent/runtime";
import type { RuntimeConfig } from "@haoagent/shared";

export class ToolFreeViolation extends Error {}

export async function runToolFree(manager: Pick<RuntimeManager, "createSession">, channelId: string,
  config: RuntimeConfig, systemPrompt: string, prompt: string, signal: AbortSignal) {
  const cwd = await mkdtemp(join(tmpdir(), "hao-review-"));
  let session: RuntimeSession | undefined;
  const cancel = () => { void session?.cancelTurn().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    session = await manager.createSession("claude-sdk", {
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
    await rm(cwd, { recursive: true, force: true });
  }
}
