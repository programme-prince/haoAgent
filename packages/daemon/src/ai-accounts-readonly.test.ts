import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRuntimeAdapter, RuntimeSession } from "@haoagent/runtime";
import { startDaemonServer, type DaemonInstance } from "./server.js";

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-readonly-flow-"));
}

describe("external account switch response for new sessions", () => {
  const dirs: string[] = [];
  const daemons: DaemonInstance[] = [];

  afterEach(async () => {
    while (daemons.length > 0) await daemons.pop()!.close().catch(() => {});
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("runs new sessions on the new external default model without modifying old sessions", async () => {
    const temp = createTempDir();
    dirs.push(temp);
    const home = path.join(temp, "home");
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model = "gpt-6.2-sol"',
        'model_provider = "openai"',
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-initial" })
    );

    const daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      aiAccountHomeDir: home,
      aiAccountEnv: {},
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
    daemons.push(daemon);

    const seenModels: Array<string | undefined> = [];
    const stubAdapter: AgentRuntimeAdapter = {
      type: "codex-app",
      capabilities: daemon.runtimeManager.getCapabilities("codex-app"),
      checkHealth: async () => ({
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        models: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
      }),
      createSession: async (opts): Promise<RuntimeSession> => {
        seenModels.push(opts.runtimeConfig?.model);
        return {
          externalSessionId: `ext_${seenModels.length}`,
          sendTurn: async function* () {
            yield { type: "text_delta", text: "ok" };
            yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
          },
          close: async () => {},
        };
      },
    };
    daemon.runtimeManager.register(stubAdapter);
    await daemon.runtimeManager.refreshRuntimeHealth("codex-app", undefined, {
      forceRefresh: true,
      checkUpdates: false,
    });

    const bot = daemon.botRegistry.createBot({
      id: "codex_bot",
      name: "Codex Bot",
      avatar: "",
      role: "dev",
      persona: "concise",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-sol" },
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      enabled: true,
    });
    const oldSession = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    await daemon.collabEngine.updateSessionConfig(oldSession.id, { model: "gpt-6.2-sol" });

    // Externally switch Codex config (e.g. via cc-switch) to DeepSeek before watcher even fires.
    fs.writeFileSync(
      path.join(codexDir, "config.toml"),
      [
        'model = "deepseek-chat"',
        'model_provider = "deepseek"',
        "[model_providers.deepseek]",
        'base_url = "https://api.deepseek.com/v1"',
        'wire_api = "chat"',
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-deepseek" })
    );

    // Create a brand new session and send a message immediately.
    const newSession = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    await daemon.collabEngine.handleUserMessage(newSession.id, { content: "hello" });
    await expect.poll(() => seenModels.length, { timeout: 3_000 }).toBe(1);

    // Passes undefined so Codex CLI uses its fresh config.toml default ("deepseek-chat").
    expect(seenModels[0]).toBeUndefined();

    // Affected Bot receives a single lightweight correction.
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBeUndefined();

    // Old session MUST remain untouched in SQLite (no scanning or bulk rewriting).
    const untouched = daemon.collabEngine.getChannel(oldSession.id);
    expect(untouched?.session?.model).toBe("gpt-6.2-sol");

    // Sending in the old session also runs on the new external account default without mutating it.
    await daemon.collabEngine.handleUserMessage(oldSession.id, { content: "hello old" });
    await expect.poll(() => seenModels.length, { timeout: 3_000 }).toBe(2);
    expect(seenModels[1]).toBeUndefined();
    expect(daemon.collabEngine.getChannel(oldSession.id)?.session?.model).toBe("gpt-6.2-sol");
  });
});
