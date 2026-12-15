import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type {
  RuntimeEvent,
  RuntimeHealthInfo,
  ToolOutputSnapshot,
  WsServerEnvelope,
} from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "@haoagent/runtime";
import { startDaemonServer, type DaemonInstance } from "./server.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic stub adapter (simulated runtime events) for testing live command output streaming,
 * concurrency across turns/channels/bots, cancellation, and storage isolation without model calls.
 */
class StreamingStubAdapter implements AgentRuntimeAdapter {
  readonly type = "codex-app" as const;
  turnCount = 0;

  async checkHealth(): Promise<RuntimeHealthInfo> {
    return { type: "codex-app", available: true, version: "stub-1.0.0" };
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const adapter = this;
    let cancelled = false;
    return {
      id: `stub_${Math.random().toString(16).slice(2, 8)}`,
      externalSessionId: `ext_${options.botId}_${options.channelId}`,
      async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
        adapter.turnCount += 1;
        yield { type: "session_ready", externalSessionId: `ext_${options.botId}` };

        if (prompt.includes("[CANCEL_TEST]")) {
          yield {
            type: "tool_call",
            toolCall: {
              callId: "cmd_cancel",
              toolName: "commandExecution",
              args: { command: "long-sleep", cwd: options.cwd },
              status: "running",
              supportsLiveOutput: true,
            },
          };
          yield { type: "tool_output", callId: "cmd_cancel", delta: "正在启动长任务...\n" };
          for (let i = 0; i < 40; i++) {
            if (cancelled) {
              yield { type: "turn_complete", stopReason: "cancelled", finalText: "" };
              return;
            }
            await sleep(25);
          }
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
          return;
        }

        if (prompt.includes("[LARGE_LOG]")) {
          yield {
            type: "tool_call",
            toolCall: {
              callId: "cmd_large",
              toolName: "commandExecution",
              args: { command: "dump-logs", cwd: options.cwd },
              status: "running",
              supportsLiveOutput: true,
            },
          };
          const secretMarker = `RAW_UNBOUNDED_TOKEN_${options.botId}_`;
          const bigChunk = `${secretMarker}${"Z".repeat(20_000)}\n`;
          for (let i = 0; i < 15; i++) {
            yield { type: "tool_output", callId: "cmd_large", delta: bigChunk };
          }
          yield {
            type: "tool_call",
            toolCall: {
              callId: "cmd_large",
              toolName: "commandExecution",
              args: { command: "dump-logs", cwd: options.cwd },
              status: "completed",
              supportsLiveOutput: true,
              exitCode: 0,
              resultPreview: `${secretMarker}truncated-preview`,
            },
          };
          yield { type: "text_delta", text: "日志已输出" };
          yield { type: "turn_complete", stopReason: "end_turn", finalText: "日志已输出" };
          return;
        }

        // Concurrent two commands in the same turn with delayed live chunks
        yield {
          type: "tool_call",
          toolCall: {
            callId: "cmd_1",
            toolName: "commandExecution",
            args: { command: `build-${options.botId}`, cwd: options.cwd },
            status: "running",
            supportsLiveOutput: true,
          },
        };
        yield {
          type: "tool_call",
          toolCall: {
            callId: "cmd_2",
            toolName: "commandExecution",
            args: { command: `test-${options.botId}`, cwd: options.cwd },
            status: "running",
            supportsLiveOutput: true,
          },
        };
        yield { type: "tool_output", callId: "cmd_1", delta: `\x1b[32m[${options.botId}] 步骤 1/2\x1b[0m\n` };
        yield { type: "tool_output", callId: "cmd_2", delta: `[${options.botId}] 测试 A\n` };
        await sleep(120);
        yield { type: "tool_output", callId: "cmd_1", delta: `[${options.botId}] 步骤 2/2 完成\n` };
        yield { type: "tool_output", callId: "cmd_2", delta: `[${options.botId}] 测试 B 失败\n` };
        await sleep(80);
        yield {
          type: "tool_call",
          toolCall: {
            callId: "cmd_1",
            toolName: "commandExecution",
            args: { command: `build-${options.botId}`, cwd: options.cwd },
            status: "completed",
            supportsLiveOutput: true,
            exitCode: 0,
            resultPreview: `[${options.botId}] 步骤 1/2\n[${options.botId}] 步骤 2/2 完成`,
          },
        };
        yield {
          type: "tool_call",
          toolCall: {
            callId: "cmd_2",
            toolName: "commandExecution",
            args: { command: `test-${options.botId}`, cwd: options.cwd },
            status: "error",
            supportsLiveOutput: true,
            exitCode: 1,
            resultPreview: `[${options.botId}] 测试 A\n[${options.botId}] 测试 B 失败`,
          },
        };
        yield { type: "text_delta", text: `${options.botId} 完成` };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: `${options.botId} 完成` };
      },
      async resolveApproval() {},
      async cancelTurn() {
        cancelled = true;
      },
      async close() {},
    };
  }
}

describe("Daemon live AI command output pipeline (T18)", () => {
  let daemon: DaemonInstance | null = null;
  let tmpDir = "";

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = null;
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function setupDaemon() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-t18-daemon-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
    });
    const stub = new StreamingStubAdapter();
    daemon.runtimeManager.register(stub);

    const alphaWs = path.join(tmpDir, "alpha");
    const betaWs = path.join(tmpDir, "beta");
    fs.mkdirSync(alphaWs, { recursive: true });
    fs.mkdirSync(betaWs, { recursive: true });

    daemon.botRegistry.createBot({
      id: "alpha",
      name: "Alpha",
      runtimeType: "codex-app",
      role: "dev",
      persona: "",
      avatar: "",
      runtimeConfig: {},
      workspaceRoot: alphaWs,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    daemon.botRegistry.createBot({
      id: "beta",
      name: "Beta",
      runtimeType: "codex-app",
      role: "qa",
      persona: "",
      avatar: "",
      runtimeConfig: {},
      workspaceRoot: betaWs,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });

    const events: WsServerEnvelope[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "subscribe", channelIds: ["*"] }));
        resolve();
      });
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString()) as WsServerEnvelope;
      if (parsed.event) events.push(parsed);
    });
    return { daemon, stub, ws, events };
  }

  it("streams live output before completion across concurrent commands, bots, and channels", async () => {
    const { daemon: d, ws, events } = await setupDaemon();
    try {
      await Promise.all([
        fetch(`${d.baseUrl}/api/v1/channels/ch_dm_alpha/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "run alpha" }),
        }),
        fetch(`${d.baseUrl}/api/v1/channels/ch_dm_beta/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "run beta" }),
        }),
      ]);

      // Wait for both turns to complete
      for (let i = 0; i < 60; i++) {
        const doneCount = events.filter((e) => e.event.type === "message.done").length;
        if (doneCount >= 2) break;
        await sleep(50);
      }

      const alphaEvents = events.filter((e) => e.channelId === "ch_dm_alpha");
      const betaEvents = events.filter((e) => e.channelId === "ch_dm_beta");

      const firstAlphaOutputIdx = alphaEvents.findIndex(
        (e) => e.event.type === "message.tool_output" && e.event.callId === "cmd_1"
      );
      const completedAlphaCmd1Idx = alphaEvents.findIndex(
        (e) => e.event.type === "message.tool" && e.event.toolCall.callId === "cmd_1" && e.event.toolCall.status === "completed"
      );
      expect(firstAlphaOutputIdx).toBeGreaterThan(-1);
      expect(completedAlphaCmd1Idx).toBeGreaterThan(firstAlphaOutputIdx);

      // Verify zero cross-talk via HTTP snapshots
      const alphaSnapRes = await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_alpha/tool-outputs`);
      const alphaSnapJson = (await alphaSnapRes.json()) as { outputs: ToolOutputSnapshot[] };
      expect(alphaSnapJson.outputs).toHaveLength(2);
      expect(alphaSnapJson.outputs.every((o) => o.botId === "alpha" && !o.output.includes("[beta]"))).toBe(true);

      const betaSnapRes = await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_beta/tool-outputs`);
      const betaSnapJson = (await betaSnapRes.json()) as { outputs: ToolOutputSnapshot[] };
      expect(betaSnapJson.outputs).toHaveLength(2);
      expect(betaSnapJson.outputs.every((o) => o.botId === "beta" && !o.output.includes("[alpha]"))).toBe(true);
      expect(betaEvents.some((e) => e.event.type === "message.tool_output")).toBe(true);
    } finally {
      ws.close();
    }
  });

  it("handles cancellation cleanly and never persists full raw logs to SQLite or memory", async () => {
    const { daemon: d, stub, ws, events } = await setupDaemon();
    try {
      // 1. Cancellation test
      await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_alpha/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[CANCEL_TEST]" }),
      });

      for (let i = 0; i < 40; i++) {
        if (events.some((e) => e.event.type === "message.tool_output" && e.event.callId === "cmd_cancel")) break;
        await sleep(25);
      }
      await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_alpha/cancel`, { method: "POST" });
      for (let i = 0; i < 40; i++) {
        if (events.some((e) => e.channelId === "ch_dm_alpha" && e.event.type === "message.done")) break;
        await sleep(30);
      }

      const cancelSnaps = (
        await (await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_alpha/tool-outputs`)).json()
      ) as { outputs: ToolOutputSnapshot[] };
      const cancelSnap = cancelSnaps.outputs.find((o) => o.callId === "cmd_cancel");
      expect(cancelSnap?.status).toBe("cancelled");
      expect(cancelSnap?.output).toContain("正在启动长任务");
      expect(stub.turnCount).toBe(1); // Never re-executed

      // 2. Large output privacy/storage boundary test
      await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_beta/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[LARGE_LOG]" }),
      });
      for (let i = 0; i < 60; i++) {
        if (events.some((e) => e.channelId === "ch_dm_beta" && e.event.type === "message.done")) break;
        await sleep(40);
      }

      const largeSnaps = (
        await (await fetch(`${d.baseUrl}/api/v1/channels/ch_dm_beta/tool-outputs`)).json()
      ) as { outputs: ToolOutputSnapshot[] };
      const largeSnap = largeSnaps.outputs.find((o) => o.callId === "cmd_large");
      expect(largeSnap).toBeDefined();
      expect(largeSnap!.droppedChars).toBeGreaterThan(0);
      expect(largeSnap!.output.length).toBeLessThanOrEqual(256 * 1024);

      // SQLite messages must NOT hold full unbounded raw log
      const msgs = d.collabEngine.listMessages("ch_dm_beta", 20);
      const botMsg = msgs.find((m) => m.senderType === "bot");
      expect(botMsg).toBeDefined();
      expect(JSON.stringify(botMsg!.toolCalls).length).toBeLessThan(5000);

      // Memory store must have ZERO auto-written facts from terminal logs
      const memFacts = d.memoryStore.listFacts("bot:beta", { includePrivate: true });
      expect(memFacts).toHaveLength(0);
    } finally {
      ws.close();
    }
  });
});
