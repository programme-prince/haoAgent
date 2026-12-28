import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUNTIME_METADATA,
  type AiAccountRecord,
  type AiAccountsSnapshot,
  type BotConfig,
  type ChannelRecord,
  type RuntimeHealthInfo,
  type WsServerEvent,
} from "@haoagent/shared";
import type { RuntimeSession } from "@haoagent/runtime";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function apiReq<T>(
  endpoint: string,
  body?: unknown,
  method = body !== undefined ? "POST" : "GET"
): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("AI account switch model synchronization", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-acc-model-sync-"));
    fs.mkdirSync(path.join(temp, "home", ".codex"), { recursive: true });
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      aiAccountHomeDir: path.join(temp, "home"),
      aiAccountEnv: {},
      antigravityBridge: {
        readActive: async () => null,
        writeActive: async () => {
          throw new Error("Unexpected native write");
        },
      },
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("select returns immediately without awaiting global health probes and syncs incompatible Bot/session models", async () => {
    const bus = (
      daemon.collabEngine as unknown as {
        eventBus: import("./core/event-bus.js").DaemonEventBus;
      }
    ).eventBus;
    const events: WsServerEvent[] = [];
    const unsubscribe = bus.subscribe((env) => {
      events.push(env.event);
    });

    // Block claude-sdk completely to prove /select never waits for unrelated runtimes.
    const claudeHang = makeDeferred<RuntimeHealthInfo>();
    const claudeSpy = vi.fn(() => claudeHang.promise);
    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("claude-sdk"),
      checkHealth: claudeSpy,
    });
    const codexProbe = makeDeferred<RuntimeHealthInfo>();
    const codexSpy = vi.fn(() => codexProbe.promise);
    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("codex-app"),
      checkHealth: codexSpy,
    });

    // Seed initial cached health with GPT model.
    const seedPromise = daemon.runtimeManager.checkHealth("codex-app");
    codexProbe.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      authStatus: "authenticated",
      authLabel: "已登录（old@openai.com）",
      models: [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    await seedPromise;

    const bot = daemon.botRegistry.createBot({
      id: "maomao",
      name: "maomao",
      role: "coder",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-sol", reasoningEffort: "xhigh" },
    });
    const session = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
      reasoningEffort: "xhigh",
    });

    const deepseekSecret = "sk-deepseek-super-secret-token";
    const created = await apiReq<{ account: AiAccountRecord }>(
      "ai-accounts/codex-app/custom-api",
      {
        displayName: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: deepseekSecret,
        defaultModel: "deepseek-flash",
        selectAfterSave: false,
      }
    );

    // Reset spy counts right before selecting.
    claudeSpy.mockClear();
    const secondCodexProbe = makeDeferred<RuntimeHealthInfo>();
    codexSpy.mockReset();
    codexSpy.mockImplementation(() => secondCodexProbe.promise);

    const startedAt = Date.now();
    const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts/codex-app/select", {
      accountId: created.account.id,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1500);
    expect(claudeSpy).not.toHaveBeenCalled();
    expect(snapshot.modelSync).toMatchObject({
      provider: "codex-app",
      updatedBots: 1,
      updatedSessions: 1,
      botIds: [bot.id],
      channelIds: [session.id],
      fallbackDefaultModel: "deepseek-flash",
    });

    // Bot & session persisted models are cleared immediately (follow DeepSeek default).
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBeUndefined();
    expect(daemon.collabEngine.getChannel(session.id)?.session?.model).toBeUndefined();
    expect(daemon.collabEngine.getChannel(session.id)?.session?.effectiveModel).toBeUndefined();

    // Cached runtime models reflect DeepSeek immediately without stale GPT model.
    const cachedCodex = daemon.runtimeManager.getCachedHealth(["codex-app"])[0];
    expect(cachedCodex?.models?.map((m) => m.id)).toEqual(["deepseek-flash"]);
    expect(cachedCodex?.authLabel).toBeUndefined();

    // Non-forced targeted health read must return prepared quickModels immediately while background probe hangs.
    const quickReadStart = Date.now();
    const quickHealth = await apiReq<{ runtimes: RuntimeHealthInfo[] }>(
      "runtimes/health?type=codex-app"
    );
    expect(Date.now() - quickReadStart).toBeLessThan(1000);
    const quickCodex = quickHealth.runtimes.find((r) => r.type === "codex-app");
    expect(quickCodex?.models?.map((m) => m.id)).toEqual(["deepseek-flash"]);
    expect(quickCodex?.authLabel).toBeUndefined();

    // Events emitted and completely free of secrets.
    expect(events.some((e) => e.type === "bot.updated" && e.bot.id === bot.id && !e.bot.runtimeConfig.model)).toBe(true);
    expect(events.some((e) => e.type === "channel.updated" && e.channel.id === session.id && !e.channel.session?.model)).toBe(true);
    expect(JSON.stringify(events)).not.toContain(deepseekSecret);

    // A brand new session created right after switch does not inherit gpt-6.2-sol.
    const newSession = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "codex-app" });
    expect(newSession.session?.model).toBeUndefined();
    expect(newSession.session?.effectiveModel).toBeUndefined();

    // Resolve background probe with full model catalog & reasoning effort caps.
    secondCodexProbe.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      authStatus: "configured",
      models: [
        { id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true, reasoningEfforts: ["low", "medium"] },
        { id: "deepseek-chat", label: "DeepSeek Chat", reasoningEfforts: ["low", "medium"] },
      ],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });

    await expect
      .poll(() => daemon.runtimeManager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id))
      .toEqual(["deepseek-flash", "deepseek-chat"]);
    await expect
      .poll(() => daemon.botRegistry.getBot(bot.id)?.runtimeConfig.reasoningEffort)
      .toBe("medium");

    // Release hanging mock for clean teardown.
    claudeHang.resolve({
      type: "claude-sdk",
      displayName: "Claude Code",
      description: "",
      available: false,
      capabilities: RUNTIME_METADATA["claude-sdk"].capabilities,
    });
    unsubscribe();
  });

  it("preserves compatible models when switching accounts and adapts only incompatible reasoning efforts", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "compat-bot",
      name: "compat-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "deepseek-flash", reasoningEffort: "high" },
    });
    const session = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "codex-app",
      model: "deepseek-flash",
    });

    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("codex-app"),
      checkHealth: async () => ({
        type: "codex-app",
        displayName: "OpenAI Codex",
        description: "",
        available: true,
        version: "0.175.0",
        models: [{ id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true }],
        capabilities: RUNTIME_METADATA["codex-app"].capabilities,
      }),
    });

    const acc = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "DeepSeek Relay",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-compat",
      defaultModel: "deepseek-flash",
      selectAfterSave: false,
    });

    const snap = await apiReq<AiAccountsSnapshot>("ai-accounts/codex-app/select", {
      accountId: acc.account.id,
    });
    expect(snap.modelSync?.updatedBots).toBe(0);
    expect(snap.modelSync?.updatedSessions).toBe(0);
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBe("deepseek-flash");
    expect(daemon.collabEngine.getChannel(session.id)?.session?.model).toBe("deepseek-flash");
  });

  it("supports targeted GET /api/v1/runtimes/health?type=codex-app&refresh=1 without probing other runtimes", async () => {
    const codexSpy = vi.fn(async () => ({
      type: "codex-app" as const,
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      version: "0.175.0",
      models: [{ id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    }));
    const claudeSpy = vi.fn(async () => ({
      type: "claude-sdk" as const,
      displayName: "Claude Code",
      description: "",
      available: true,
      capabilities: RUNTIME_METADATA["claude-sdk"].capabilities,
    }));
    daemon.runtimeManager.register({ ...daemon.runtimeManager.getAdapter("codex-app"), checkHealth: codexSpy });
    daemon.runtimeManager.register({ ...daemon.runtimeManager.getAdapter("claude-sdk"), checkHealth: claudeSpy });

    const res = await apiReq<{ runtimes: RuntimeHealthInfo[] }>("runtimes/health?type=codex-app&refresh=1");
    expect(codexSpy).toHaveBeenCalledTimes(1);
    expect(claudeSpy).not.toHaveBeenCalled();
    expect(res.runtimes.find((r) => r.type === "codex-app")?.models?.map((m) => m.id)).toEqual([
      "deepseek-flash",
    ]);
  });

  it("self-heals stale session/bot model right before sending a turn and falls back when catalog is unverified", async () => {
    const capturedConfigs: Array<BotConfig["runtimeConfig"]> = [];
    const baseAdapter = daemon.runtimeManager.getAdapter("codex-app");
    daemon.runtimeManager.register({
      ...baseAdapter,
      checkHealth: async () => ({
        type: "codex-app",
        displayName: "OpenAI Codex",
        description: "",
        available: true,
        models: [{ id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true }],
        capabilities: RUNTIME_METADATA["codex-app"].capabilities,
      }),
      createSession: async (opts): Promise<RuntimeSession> => {
        capturedConfigs.push({ ...opts.runtimeConfig });
        return {
          id: "sess_test",
          runtimeType: "codex-app",
          async *runTurn() {
            yield { type: "text_delta", text: "ok" };
            yield { type: "done", status: "done" };
          },
          async abort() {},
          async respondToApproval() {},
          async close() {},
        };
      },
    });

    const deepseek = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-send-guard",
      defaultModel: "deepseek-flash",
      selectAfterSave: true,
    });
    expect(deepseek.account.id).toBeTruthy();

    // Force a stale model directly into bot & session DB to simulate a race before send.
    const bot = daemon.botRegistry.createBot({
      id: "guard-bot",
      name: "guard-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-sol" },
    });
    const session = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
    });

    await daemon.collabEngine.handleUserMessage(session.id, { content: "hi" });
    await expect.poll(() => capturedConfigs.length, { timeout: 4000 }).toBe(1);
    expect(capturedConfigs[0]?.model).toBeUndefined();
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBeUndefined();
    expect(daemon.collabEngine.getChannel(session.id)?.session?.model).toBeUndefined();
    await expect.poll(() => daemon.collabEngine.isSessionBusy(session.id), { timeout: 4000 }).toBe(false);

    // Now test unverified/empty catalog after account switch: verifier times out -> falls back to default.
    const bot2 = daemon.botRegistry.createBot({
      id: "offline-bot",
      name: "offline-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "stale-old-model" },
    });
    const session2 = daemon.collabEngine.createBotSession(bot2.id, {
      runtimeType: "codex-app",
      model: "stale-old-model",
    });
    // Clear active custom-api default so hint.quickModels is empty too.
    await apiReq("ai-accounts/codex-app/select", { accountId: null });
    daemon.runtimeManager.prepareForAccountSwitch("codex-app", { quickModels: [] });
    daemon.collabEngine.markAccountModelsPending("codex-app");
    daemon.collabEngine.setAccountModelsVerifier(async () => null);

    await daemon.collabEngine.handleUserMessage(session2.id, { content: "hello offline" });
    await expect.poll(() => capturedConfigs.length, { timeout: 4000 }).toBe(2);
    expect(capturedConfigs[1]?.model).toBeUndefined();
    await expect.poll(() => daemon.collabEngine.isSessionBusy(session2.id), { timeout: 4000 }).toBe(false);
  });

  it("ignores stale OpenAI models_cache.json when external cc-switch switches ~/.codex to DeepSeek", async () => {
    const codexHome = path.join(temp, "home", ".codex");
    // Stale official OpenAI models cache sits on disk!
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({ models: [{ id: "gpt-6.2-sol", displayName: "GPT 6.2 Sol" }] })
    );

    const bot = daemon.botRegistry.createBot({
      id: "ext-bot",
      name: "ext-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "gpt-6.2-sol" },
    });
    const session = daemon.collabEngine.createBotSession(bot.id, {
      runtimeType: "codex-app",
      model: "gpt-6.2-sol",
    });

    const bus = (
      daemon.collabEngine as unknown as {
        eventBus: import("./core/event-bus.js").DaemonEventBus;
      }
    ).eventBus;
    const events: WsServerEvent[] = [];
    const unsubscribe = bus.subscribe((env) => events.push(env.event));

    try {
      const secretKey = "sk-ext-cc-switch-secret";
      fs.writeFileSync(
        path.join(codexHome, "auth.json"),
        JSON.stringify({ OPENAI_API_KEY: secretKey })
      );
      fs.writeFileSync(
        path.join(codexHome, "config.toml"),
        [
          'model_provider = "deepseek"',
          'model = "deepseek-flash"',
          "[model_providers.deepseek]",
          'base_url = "https://api.deepseek.com/v1"',
        ].join("\n")
      );

      await expect
        .poll(() => daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model, { timeout: 2500 })
        .toBeUndefined();
      expect(daemon.collabEngine.getChannel(session.id)?.session?.model).toBeUndefined();
      expect(
        events.some((e) => e.type === "accounts.updated" && e.reason === "external")
      ).toBe(true);
      expect(JSON.stringify(events)).not.toContain(secretKey);
    } finally {
      unsubscribe();
    }
  });

  it("rapid consecutive account switches never allow the slower probe to clobber the newest account", async () => {
    const slowB = makeDeferred<RuntimeHealthInfo>();
    const fastC = makeDeferred<RuntimeHealthInfo>();
    let probeIndex = 0;

    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("codex-app"),
      checkHealth: async () => {
        probeIndex += 1;
        return probeIndex === 1 ? slowB.promise : fastC.promise;
      },
    });

    const accB = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "Relay B",
      baseUrl: "https://relay-b.example.com/v1",
      apiKey: "sk-b",
      defaultModel: "model-b",
      selectAfterSave: false,
    });
    const accC = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "Relay C",
      baseUrl: "https://relay-c.example.com/v1",
      apiKey: "sk-c",
      defaultModel: "model-c",
      selectAfterSave: false,
    });

    await apiReq("ai-accounts/codex-app/select", { accountId: accB.account.id });
    await apiReq("ai-accounts/codex-app/select", { accountId: accC.account.id });

    fastC.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      models: [{ id: "model-c", label: "Model C", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    await expect
      .poll(() => daemon.runtimeManager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id))
      .toEqual(["model-c"]);

    // Resolve B late -> must NOT overwrite C's models!
    slowB.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      models: [{ id: "model-b", label: "Model B", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(daemon.runtimeManager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id)).toEqual([
      "model-c",
    ]);
  });

  it("reconciles models when deleting the currently active custom-api account", async () => {
    const acc = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "DeepSeek Temp",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-temp-del",
      defaultModel: "deepseek-flash",
      selectAfterSave: true,
    });
    const bot = daemon.botRegistry.createBot({
      id: "del-bot",
      name: "del-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "deepseek-flash" },
    });
    const delRes = await apiReq<{ deleted: boolean; snapshot: AiAccountsSnapshot }>(
      `ai-accounts/codex-app/${acc.account.id}`,
      undefined,
      "DELETE"
    );
    expect(delRes.deleted).toBe(true);
    expect(delRes.snapshot.modelSync?.updatedBots).toBe(1);
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBeUndefined();
  });

  it("does not return stale outgoing account models from forced targeted health read after mid-probe switch", async () => {
    const slowB = makeDeferred<RuntimeHealthInfo>();
    const fastC = makeDeferred<RuntimeHealthInfo>();
    let calls = 0;

    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("codex-app"),
      checkHealth: async () => {
        calls += 1;
        return calls === 1 ? slowB.promise : fastC.promise;
      },
    });

    const accB = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "Relay B",
      baseUrl: "https://relay-b.example.com/v1",
      apiKey: "sk-b-stale",
      defaultModel: "model-b",
      selectAfterSave: false,
    });
    const accC = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "Relay C",
      baseUrl: "https://relay-c.example.com/v1",
      apiKey: "sk-c-fresh",
      defaultModel: "model-c",
      selectAfterSave: false,
    });

    await apiReq("ai-accounts/codex-app/select", { accountId: accB.account.id });
    const staleHttpPromise = apiReq<{ runtimes: RuntimeHealthInfo[] }>(
      "runtimes/health?type=codex-app&refresh=1"
    );

    await apiReq("ai-accounts/codex-app/select", { accountId: accC.account.id });
    fastC.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      models: [{ id: "model-c", label: "Model C", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    await expect
      .poll(() => daemon.runtimeManager.getCachedHealth(["codex-app"])[0]?.models?.map((m) => m.id))
      .toEqual(["model-c"]);

    slowB.resolve({
      type: "codex-app",
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      models: [{ id: "model-b-stale", label: "Model B Stale", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    });
    const staleHttpRes = await staleHttpPromise;
    expect(staleHttpRes.runtimes.find((r) => r.type === "codex-app")?.models?.map((m) => m.id)).toEqual([
      "model-c",
    ]);
  });

  it("invalidates health cache and re-probes when editing only apiKey on the active custom-api account", async () => {
    const checkHealth = vi.fn(async () => ({
      type: "codex-app" as const,
      displayName: "OpenAI Codex",
      description: "",
      available: true,
      models: [{ id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true }],
      capabilities: RUNTIME_METADATA["codex-app"].capabilities,
    }));
    daemon.runtimeManager.register({
      ...daemon.runtimeManager.getAdapter("codex-app"),
      checkHealth,
    });

    const acc = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-old-key",
      defaultModel: "deepseek-flash",
      selectAfterSave: true,
    });
    await expect.poll(() => checkHealth.mock.calls.length).toBeGreaterThanOrEqual(1);
    const beforeCalls = checkHealth.mock.calls.length;

    const bot = daemon.botRegistry.createBot({
      id: "key-bot",
      name: "key-bot",
      role: "dev",
      persona: "helper",
      runtimeType: "codex-app",
      runtimeConfig: { model: "deepseek-flash" },
    });

    await apiReq(
      `ai-accounts/codex-app/custom-api/${acc.account.id}`,
      {
        displayName: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-new-key",
      },
      "PATCH"
    );

    await expect.poll(() => checkHealth.mock.calls.length).toBeGreaterThan(beforeCalls);
    expect(daemon.botRegistry.getBot(bot.id)?.runtimeConfig.model).toBe("deepseek-flash");
  });

  it("deduplicates OpenCode custom-api quickModels when defaultModel matches a prefixed model id", async () => {
    await apiReq<{ account: AiAccountRecord }>("ai-accounts/opencode/custom-api", {
      displayName: "OpenCode Relay",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-oc-dedup",
      defaultModel: "foo",
      models: ["haoagent_custom/foo", "bar"],
      selectAfterSave: true,
    });

    const hint = daemon.aiAccountStore.getActiveAccountModelHint("opencode");
    expect(hint.quickModels.map((m) => m.id)).toEqual([
      "haoagent_custom/foo",
      "haoagent_custom/bar",
    ]);
    expect(hint.quickModels[0]?.isDefault).toBe(true);
    expect(hint.quickModels[1]?.isDefault).toBe(false);
  });
});
