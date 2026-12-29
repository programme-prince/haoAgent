import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNTIME_METADATA, type RuntimeEvent, type RuntimeHealthInfo } from "@haoagent/shared";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "@haoagent/runtime";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 12_000,
  intervalMs = 15,
  describe?: () => string
): Promise<void> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const detail = describe ? ` (${describe()})` : "";
  throw new Error(`Timed out waiting for condition after ${Date.now() - started}ms${detail}`);
}

async function waitForMessageDone(
  daemon: DaemonInstance,
  channelId: string,
  messageId: string,
  timeoutMs = 12_000
): Promise<void> {
  const engine = daemon.collabEngine;
  const isDone = () => engine.listMessages(channelId).find((m) => m.id === messageId)?.status === "done";
  if (isDone()) return;
  const eventBus = (engine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
  await new Promise<void>((resolve, reject) => {
    const started = Date.now();
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      if (err) reject(err);
      else resolve();
    };
    const unsubscribe = eventBus.subscribe((env) => {
      if (env.channelId !== channelId) return;
      const ev = env.event as { type: string; messageId?: string };
      if (ev.type === "message.done" && ev.messageId === messageId) {
        finish();
      } else if (isDone()) {
        finish();
      }
    });
    const timer = setTimeout(() => {
      const msg = engine.listMessages(channelId).find((m) => m.id === messageId);
      finish(
        new Error(
          `Timed out waiting for message ${messageId} to reach done after ${Date.now() - started}ms (status=${msg?.status ?? "missing"}, contentLen=${msg?.content.length ?? 0}, blocks=${msg?.blocks?.length ?? 0})`
        )
      );
    }, timeoutMs);
    timer.unref?.();
    if (isDone()) finish();
  });
}

describe("Mid-turn steer flow (native and fallback)", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-steer-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
      warmupRuntimes: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  it("injects direct steer into an active native-steerable turn without cancelling it", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "steer-native",
      name: "SteerNative",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "[SLOW_TURN] 请先检查整个项目结构和构建配置",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine
        .listMessages(channelId)
        .some((m) => m.senderType === "bot" && m.status === "streaming" && (m.content.length > 0 || m.thought.length > 0))
    );

    const steerRes = await engine.handleUserMessage(channelId, {
      content: "先别看构建，直接看认证逻辑",
      attachments: [],
      sourceGateway: "desktop",
      mode: "steer",
    });

    expect(steerRes.steeredInTurn).toBe(true);
    expect(steerRes.steeringBlock).toMatchObject({
      type: "steering",
      content: "先别看构建，直接看认证逻辑",
    });
    expect(steerRes.botMessageId).toBeTruthy();

    await waitForMessageDone(daemon, channelId, steerRes.botMessageId!);

    const finalMessages = engine.listMessages(channelId);
    const botMessages = finalMessages.filter((m) => m.senderType === "bot");
    expect(botMessages).toHaveLength(1);
    expect(botMessages[0].status).toBe("done");
    expect(botMessages[0].content).toContain("【插话响应】");
    expect(botMessages[0].content).toContain("先别看构建，直接看认证逻辑");
    const blocks = botMessages[0].blocks ?? [];
    const steeringIdx = blocks.findIndex((b) => b.type === "steering");
    expect(steeringIdx).toBeGreaterThanOrEqual(0);
    expect(blocks.slice(steeringIdx + 1).some((b) => b.type === "text")).toBe(true);
  });

  it("steers a queued message in place and removes it from queue only after steer succeeds", async () => {
    const turnStarted = Promise.withResolvers<void>();
    const releaseTurn = Promise.withResolvers<void>();
    const pendingSteers: string[] = [];

    class ControlledSteerableSession implements RuntimeSession {
      readonly id = "queue_steerable";
      readonly externalSessionId = "ext_queue_steerable";

      async *sendTurn(): AsyncIterable<RuntimeEvent> {
        yield { type: "session_ready", externalSessionId: this.externalSessionId };
        yield { type: "text_delta", text: "第一段分析进行中..." };
        turnStarted.resolve();
        await releaseTurn.promise;
        for (const steered of pendingSteers.splice(0)) {
          yield { type: "text_delta", text: `\n\n【插话响应】已按新指示继续：「${steered}」。` };
        }
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "完成" };
      }

      async steerTurn(prompt: string): Promise<void> {
        pendingSteers.push(prompt);
      }
      async resolveApproval(): Promise<void> {}
      async cancelTurn(): Promise<void> {
        releaseTurn.resolve();
      }
      async close(): Promise<void> {
        releaseTurn.resolve();
      }
    }

    const adapter: AgentRuntimeAdapter = {
      type: "pi",
      capabilities: RUNTIME_METADATA.pi.capabilities,
      async checkHealth(): Promise<RuntimeHealthInfo> {
        return { type: "pi", displayName: "Pi Queue Steer Test", available: true };
      },
      async createSession(): Promise<RuntimeSession> {
        return new ControlledSteerableSession();
      },
    };
    daemon.runtimeManager.register(adapter);

    const bot = daemon.botRegistry.createBot({
      id: "steer-queue",
      name: "SteerQueue",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "开始长任务分析",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await turnStarted.promise;

    const queuedRes = await engine.handleUserMessage(channelId, {
      content: "补充一下边界条件",
      attachments: [],
      sourceGateway: "desktop",
      mode: "queue",
    });
    expect(queuedRes.queued).toBe(true);
    expect(queuedRes.queueItem?.id).toBeTruthy();
    expect(engine.listChannelQueue(channelId)).toHaveLength(1);

    const steerRes = await engine.steerQueuedMessage(channelId, queuedRes.queueItem!.id);
    expect(steerRes.steeredInTurn).toBe(true);
    expect(engine.listChannelQueue(channelId)).toHaveLength(0);

    releaseTurn.resolve();
    await waitForMessageDone(daemon, channelId, steerRes.botMessageId!);

    const botMsg = engine.listMessages(channelId).find((m) => m.id === steerRes.botMessageId)!;
    expect(botMsg.status).toBe("done");
    expect(botMsg.content).toContain("【插话响应】");
    expect(botMsg.content).toContain("补充一下边界条件");
    expect(botMsg.blocks?.some((b) => b.type === "steering" && b.content === "补充一下边界条件")).toBe(true);
  });

  it("falls back to fast event-driven cancel-then-send when runtime lacks steerTurn", async () => {
    class NonSteerableSession implements RuntimeSession {
      readonly id = "non_steerable";
      readonly externalSessionId = "ext_non_steerable";
      private cancelled = false;
      private cancelWake?: () => void;

      constructor(private readonly opts: StartSessionOptions) {}

      async *sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
        yield { type: "session_ready", externalSessionId: this.externalSessionId };
        if (prompt.includes("FIRST_LONG") && !prompt.includes("改做第二件事")) {
          yield { type: "text_delta", text: "第一轮开始..." };
          await new Promise<void>((resolve) => {
            this.cancelWake = resolve;
            setTimeout(resolve, 4_000).unref?.();
          });
          yield {
            type: "turn_complete",
            stopReason: this.cancelled ? "cancelled" : "end_turn",
            finalText: this.cancelled ? "" : "第一轮完成",
          };
          return;
        }
        yield { type: "text_delta", text: `新轮次回复:${prompt}` };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: `新轮次回复:${prompt}` };
      }

      async resolveApproval(): Promise<void> {}

      async cancelTurn(): Promise<void> {
        this.cancelled = true;
        this.cancelWake?.();
      }

      async close(): Promise<void> {}
    }

    const nonSteerableAdapter: AgentRuntimeAdapter = {
      type: "pi",
      capabilities: RUNTIME_METADATA.pi.capabilities,
      async checkHealth(): Promise<RuntimeHealthInfo> {
        return { type: "pi", displayName: "Pi Test", available: true };
      },
      async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
        return new NonSteerableSession(options);
      },
    };
    daemon.runtimeManager.register(nonSteerableAdapter);

    const bot = daemon.botRegistry.createBot({
      id: "steer-fallback",
      name: "SteerFallback",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "FIRST_LONG",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() =>
      engine
        .listMessages(channelId)
        .some((m) => m.senderType === "bot" && m.status === "streaming" && (m.content.length > 0 || m.thought.length > 0))
    );

    const startedAt = Date.now();
    const steerRes = await engine.handleUserMessage(channelId, {
      content: "改做第二件事",
      attachments: [],
      sourceGateway: "desktop",
      mode: "steer",
    });
    const elapsedMs = Date.now() - startedAt;

    expect(steerRes.steeredInTurn).toBeUndefined();
    expect(steerRes.userMessage?.content).toBe("改做第二件事");
    // Event-driven idle wakeup should avoid the old 250ms polling wait.
    expect(elapsedMs).toBeLessThan(200);

    await waitUntil(() => {
      const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
      return botMsgs.length === 2 && botMsgs[1].status === "done";
    });

    const botMsgs = engine.listMessages(channelId).filter((m) => m.senderType === "bot");
    expect(botMsgs[0].status).toBe("cancelled");
    expect(botMsgs[1].status).toBe("done");
    expect(botMsgs[1].content).toContain("改做第二件事");
  });

  it("preserves user steering blocks when the active turn completes with NO_REPLY", async () => {
    let sessionReady = false;
    const finishTurn = Promise.withResolvers<void>();
    class NoReplySteerableSession implements RuntimeSession {
      readonly id = "noreply_steerable";
      readonly externalSessionId = "ext_noreply_steerable";

      async *sendTurn(): AsyncIterable<RuntimeEvent> {
        yield { type: "session_ready", externalSessionId: this.externalSessionId };
        sessionReady = true;
        await finishTurn.promise;
        yield { type: "text_delta", text: "NO_REPLY" };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "NO_REPLY" };
      }

      async steerTurn(): Promise<void> {}
      async resolveApproval(): Promise<void> {}
      async cancelTurn(): Promise<void> {
        finishTurn.resolve();
      }
      async close(): Promise<void> {
        finishTurn.resolve();
      }
    }

    const adapter: AgentRuntimeAdapter = {
      type: "pi",
      capabilities: RUNTIME_METADATA.pi.capabilities,
      async checkHealth(): Promise<RuntimeHealthInfo> {
        return { type: "pi", displayName: "Pi NoReply Test", available: true };
      },
      async createSession(): Promise<RuntimeSession> {
        return new NoReplySteerableSession();
      },
    };
    daemon.runtimeManager.register(adapter);

    const bot = daemon.botRegistry.createBot({
      id: "steer-noreply",
      name: "SteerNoReply",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "pi",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const channelId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;

    await engine.handleUserMessage(channelId, {
      content: "开始",
      attachments: [],
      sourceGateway: "desktop",
      mode: "normal",
    });

    await waitUntil(() => sessionReady);

    const steerRes = await engine.handleUserMessage(channelId, {
      content: "记住这个关键插话",
      attachments: [],
      sourceGateway: "desktop",
      mode: "steer",
    });
    // Let the runtime finish after the daemon acknowledges the steer.
    finishTurn.resolve();
    expect(steerRes.steeredInTurn).toBe(true);

    await waitUntil(() => {
      const botMsg = engine.listMessages(channelId).find((m) => m.id === steerRes.botMessageId);
      return botMsg?.status === "done";
    });

    const botMsg = engine.listMessages(channelId).find((m) => m.id === steerRes.botMessageId);
    expect(botMsg).toMatchObject({
      content: "",
      blocks: [{ type: "steering", content: "记住这个关键插话" }],
    });
  });
});
