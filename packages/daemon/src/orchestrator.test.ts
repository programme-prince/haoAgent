import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { startDaemonServer } from "./server.js";

it("keeps Orchestrator pairs session-local across reload, sends, and runtime changes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-pair-"));
  const start = () => startDaemonServer({ dataDir: dir, port: 0, seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  let daemon = await start();
  const request = (id: string, patch: unknown, action = "session") =>
    fetch(`${daemon.baseUrl}/api/v1/channels/${id}/${action}`, {
      method: action === "session" ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
    });
  const model = "gemini-pro-orchestrator-carbon";
  const first = { planner: "gemini-carbon-high", executor: "gemini-helium-low" };
  const second = { planner: "gemini-carbon-medium", executor: "claude-sonnet-5-5-high" };
  try {
    const bot = daemon.botRegistry.createBot({ id: "alpha", name: "Alpha", role: "", persona: "", avatar: "",
      runtimeType: "antigravity", runtimeConfig: {}, workspaceRoot: dir, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const create = () => daemon.collabEngine.createBotSession(bot.id, { runtimeType: "antigravity", model }).id;
    const a = create(), b = create();
    expect(daemon.collabEngine.getChannel(a)?.session?.orchestrator).toBeUndefined();
    expect((await request(a, { model, orchestrator: { ...first, executor: model } })).ok).toBe(false);
    expect((await request(a, { model, orchestrator: first })).ok).toBe(true);
    expect((await request(b, { model, orchestrator: second })).ok).toBe(true);
    expect((await request(a, { approvalPolicy: "ask-all" })).ok).toBe(true);
    await daemon.close();
    daemon = await start();
    const read = (id: string) => daemon.collabEngine.getChannel(id)?.session?.orchestrator;
    expect(read(a)).toEqual(first);
    expect(read(b)).toEqual(second);
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig).toEqual({});
    const adapter = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async () => ({
      id: "fake", async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "OK" } as const; },
      async resolveApproval() {}, async cancelTurn() {}, async close() {},
    }));
    for (const id of [a, b]) {
      expect((await request(id, { content: "test" }, "messages")).ok).toBe(true);
    }
    await vi.waitFor(() => expect(adapter.mock.calls.map(([, opts]) => opts.runtimeConfig.orchestrator))
      .toEqual(expect.arrayContaining([first, second])), { timeout: 4000 });
    await vi.waitFor(() => expect(daemon.collabEngine.getChannel(b)?.session?.busy).toBe(false));
    expect((await request(a, { model: "gemini-helium" })).ok).toBe(true);
    expect(read(a)).toBeUndefined();
    expect(read(b)).toEqual(second);
    expect((await request(b, { runtimeType: "codex-app" })).ok).toBe(true);
    expect(read(b)).toBeUndefined();
    expect((await request(b, { model, orchestrator: first })).ok).toBe(false);
    expect((await request(b, { runtimeType: "antigravity", model })).ok).toBe(true);
    expect(read(b)).toBeUndefined();
    expect((await request(b, { model, orchestrator: first })).ok).toBe(true);
    expect((await request(b, { model: null, orchestrator: null })).ok).toBe(true);
    expect(read(b)).toBeUndefined();
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
