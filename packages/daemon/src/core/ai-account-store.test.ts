import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiAccountStore, type AiAccountQuotaFetcher } from "./ai-account-store.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-readonly-store-"));
}

function makeFakeJwt(email: string, plan = "plus"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      email,
      "https://api.openai.com/auth": { chatgpt_plan_type: plan },
    })
  ).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("AiAccountStore (read-only mode)", () => {
  let root: string;
  let dataDir: string;
  let homeDir: string;

  beforeEach(() => {
    root = makeTempDir();
    dataDir = path.join(root, "data");
    homeDir = path.join(root, "home");
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".dsh"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("ignores legacy activeAccountIds, autoSwitchEnabled, and managed accounts in state.json", async () => {
    const stateDir = path.join(dataDir, "ai-accounts");
    fs.mkdirSync(stateDir, { recursive: true });
    const legacyHome = path.join(stateDir, "codex-app", "legacy-acc");
    fs.mkdirSync(legacyHome, { recursive: true });
    fs.writeFileSync(path.join(legacyHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-legacy" }));

    fs.writeFileSync(
      path.join(stateDir, "state.json"),
      JSON.stringify({
        version: 1,
        autoSwitchEnabled: true,
        shareCodexHistory: true,
        activeAccountIds: {
          "codex-app": "legacy-acc",
          "claude-sdk": "legacy-claude",
          antigravity: "legacy-agy",
        },
        systemDefaultQuotas: {
          "codex-app": {
            status: "ok",
            source: "cli",
            updatedAt: "2026-12-28T00:00:00.000Z",
            buckets: [
              { id: "w5", label: "5h", window: "5h", usedPercent: 20, remainingPercent: 80, resetsAt: null },
            ],
          },
        },
        accounts: {
          "codex-app": [
            {
              id: "legacy-acc",
              provider: "codex-app",
              displayName: "Legacy",
              email: "legacy@example.com",
              authState: "configured",
              homeDir: legacyHome,
              paused: false,
              cooldownUntil: null,
              cooldownReason: null,
              createdAt: "2026-12-01T00:00:00.000Z",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
          "claude-sdk": [],
          antigravity: [],
          opencode: [],
          dsh: [],
        },
      })
    );

    const writeActive = vi.fn(async () => {
      throw new Error("Antigravity credentials must never be written in read-only mode");
    });
    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: {},
      antigravityBridge: {
        readActive: async () => ({
          contents: "native-cred",
          email: "native@gmail.com",
          subject: "sub-native",
          authMethod: "oauth-personal",
          tierLabel: "Pro",
          refreshToken: null,
          expiresAt: null,
        }),
        writeActive,
      },
    });

    expect(store.getAutoSwitchEnabled()).toBe(false);
    expect(store.getLaunchEnvForRuntime("codex-app")).toBeUndefined();
    expect(store.getLaunchEnvForRuntime("claude-sdk")).toBeUndefined();
    expect(store.getLaunchEnvForRuntime("dsh")).toBeUndefined();
    expect(store.getLaunchEnvForRuntime("opencode")).toBeUndefined();
    expect(store.getLaunchEnvForRuntime("antigravity")).toBeUndefined();
    expect(store.getActiveAccount("codex-app")).toBeNull();
    await store.ensureActiveAccountReady("codex-app");
    await store.ensureActiveAccountReady("antigravity");
    expect(writeActive).not.toHaveBeenCalled();

    const snap = await store.getSnapshot();
    expect(snap.autoSwitchEnabled).toBe(false);
    const codex = snap.providers.find((p) => p.provider === "codex-app")!;
    expect(codex.activeAccountId).toBeNull();
    expect(codex.accounts).toEqual([]);
    expect(codex.effectiveSource).toBe("system-default");
    expect(codex.systemDefaultStatus?.quota?.buckets[0].remainingPercent).toBe(80);
    expect(codex.supportsDeviceLogin).toBe(false);
    expect(codex.supportsTerminalLogin).toBe(false);
    expect(codex.supportsCustomApi).toBe(false);
    expect(codex.supportsImportCurrent).toBe(false);

    const agy = snap.providers.find((p) => p.provider === "antigravity")!;
    expect(agy.activeAccountId).toBeNull();
    expect(agy.accounts).toEqual([]);
    expect(agy.effectiveSource).toBe("native");
    expect(agy.currentNativeAccount).toMatchObject({
      email: "native@gmail.com",
      matchedAccountId: null,
    });
  });

  it("reads model hints synchronously from external Codex and Claude configs", () => {
    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      [
        'model = "deepseek-chat"',
        'model_provider = "deepseek"',
        "[model_providers.deepseek]",
        'base_url = "https://api.deepseek.com/v1"',
        'wire_api = "chat"',
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-ds-test" })
    );
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://relay.example.com",
          ANTHROPIC_AUTH_TOKEN: "sk-relay",
          ANTHROPIC_MODEL: "claude-sonnet-relay",
        },
      })
    );

    const codexHint = store.getActiveAccountModelHint("codex-app");
    expect(codexHint.isCustomApi).toBe(true);
    expect(codexHint.defaultModel).toBe("deepseek-chat");
    expect(codexHint.knownModelIds).toEqual(["deepseek-chat"]);
    expect(codexHint.quickModels[0]).toMatchObject({ id: "deepseek-chat", isDefault: true });

    const claudeHint = store.getActiveAccountModelHint("claude-sdk");
    expect(claudeHint.isCustomApi).toBe(true);
    expect(claudeHint.defaultModel).toBe("claude-sonnet-relay");
    expect(claudeHint.knownModelIds).toEqual(["claude-sonnet-relay"]);
  });

  it("detects magpie as effectiveSource when system config points to magpie gateway", async () => {
    const magpieDir = path.join(homeDir, ".config", "magpie");
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, "gateway.json"), '{"addr":"127.0.0.1:3425"}');
    fs.writeFileSync(
      path.join(magpieDir, "providers.json"),
      JSON.stringify({
        providers: [{ id: "workbuddy" }],
        groups: [{ id: "coding", members: ["workbuddy/model-a"] }],
      })
    );
    fs.writeFileSync(
      path.join(homeDir, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "http://localhost:3425/api",
          ANTHROPIC_AUTH_TOKEN: "magpie-key",
          ANTHROPIC_MODEL: "group/coding",
        },
      })
    );

    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const snap = await store.getSnapshot();
    const claude = snap.providers.find((p) => p.provider === "claude-sdk")!;
    expect(claude.effectiveSource).toBe("magpie");
    expect(claude.systemDefaultConnection?.magpieRoute).toEqual({
      gatewayOrigin: "http://localhost:3425",
      route: "group/coding",
      upstreams: ["workbuddy/model-a"],
    });
  });

  it("refreshes system default quota and respects TTL", async () => {
    fs.writeFileSync(
      path.join(homeDir, ".codex", "auth.json"),
      JSON.stringify({ tokens: { id_token: makeFakeJwt("user@example.com") } })
    );
    let nowMs = Date.parse("2026-12-28T10:00:00.000Z");
    const fetchCodex = vi.fn<AiAccountQuotaFetcher["fetchCodex"]>(async () => ({
      status: "ok",
      source: "cli",
      updatedAt: new Date(nowMs).toISOString(),
      buckets: [
        { id: "w5", label: "5h", window: "5h", usedPercent: 10, remainingPercent: 90, resetsAt: null },
      ],
    }));
    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: {},
      now: () => nowMs,
      quotaFetcher: {
        fetchAntigravity: async () => ({ status: "unavailable", source: "cli", buckets: [], updatedAt: new Date(nowMs).toISOString() }),
        fetchCodex,
        fetchClaude: async () => ({ status: "unavailable", source: "api", buckets: [], updatedAt: new Date(nowMs).toISOString() }),
      },
    });

    await store.refreshQuota("codex-app", { force: false });
    expect(fetchCodex).toHaveBeenCalledTimes(1);
    await store.refreshQuota("codex-app", { force: false });
    expect(fetchCodex).toHaveBeenCalledTimes(1);
    await store.refreshQuota("codex-app", { force: true });
    expect(fetchCodex).toHaveBeenCalledTimes(2);
    expect(store.getCachedQuota("codex-app")?.buckets[0].remainingPercent).toBe(90);
  });

  it("detects active cc-switch provider without leaking secrets", async () => {
    const switchDir = path.join(homeDir, ".cc-switch");
    fs.mkdirSync(switchDir, { recursive: true });
    const db = new DatabaseSync(path.join(switchDir, "cc-switch.db"));
    db.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER)");
    const secret = "sk-cc-switch-secret-999";
    const cfg = [
      'model = "relay-model"',
      'model_provider = "custom"',
      "[model_providers.custom]",
      'base_url = "https://codex.test/v1"',
      'wire_api = "responses"',
    ].join("\n");
    db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?)").run(
      "relay",
      "codex",
      "Codex Relay",
      JSON.stringify({ auth: { OPENAI_API_KEY: secret }, config: cfg }),
      1
    );
    db.close();
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), cfg);
    fs.writeFileSync(path.join(homeDir, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: secret }));

    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const snap = await store.getSnapshot();
    const codex = snap.providers.find((p) => p.provider === "codex-app")!;
    expect(codex.effectiveSource).toBe("cc-switch");
    expect(codex.systemDefaultConnection?.ccSwitchProvider).toBe("Codex Relay");
    expect(JSON.stringify(snap)).not.toContain(secret);
  });

  it("changes fingerprints for dsh and opencode when external credentials change without exposing raw tokens", () => {
    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const dshBefore = store.getActiveAccountModelHint("dsh").fingerprint;
    const dshToken = "dsh-secret-token-value-123";
    fs.writeFileSync(
      path.join(homeDir, ".dsh", ".credentials.yaml"),
      [
        "records:",
        "  deepseek-account-platform/default:",
        "    payload:",
        `      token: ${dshToken}`,
      ].join("\n")
    );
    const dshAfterHint = store.getActiveAccountModelHint("dsh");
    expect(dshAfterHint.fingerprint).not.toBe(dshBefore);
    expect(JSON.stringify(dshAfterHint)).not.toContain(dshToken);

    const dshToken2 = "dsh-secret-token-value-456";
    fs.writeFileSync(
      path.join(homeDir, ".dsh", ".credentials.yaml"),
      [
        "records:",
        "  deepseek-account-platform/default:",
        "    payload:",
        `      token: ${dshToken2}`,
      ].join("\n")
    );
    const dshSwitchedHint = store.getActiveAccountModelHint("dsh");
    expect(dshSwitchedHint.fingerprint).not.toBe(dshAfterHint.fingerprint);
    expect(JSON.stringify(dshSwitchedHint)).not.toContain(dshToken2);

    const openCodeBefore = store.getActiveAccountModelHint("opencode").fingerprint;
    const openCodeDir = path.join(homeDir, ".local", "share", "opencode");
    fs.mkdirSync(openCodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(openCodeDir, "auth.json"),
      JSON.stringify({ openai: { type: "api", key: "sk-opencode-secret" } })
    );
    const openCodeAfterHint = store.getActiveAccountModelHint("opencode");
    expect(openCodeAfterHint.fingerprint).not.toBe(openCodeBefore);
    expect(JSON.stringify(openCodeAfterHint)).not.toContain("sk-opencode-secret");
  });

  it("exposes Pi as a read-only provider with auth/model summary, watch files, and no fabricated quota", async () => {
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    const secret = "sk-pi-readonly-secret";
    fs.writeFileSync(
      path.join(piDir, "auth.json"),
      JSON.stringify({ deepseek: { apiKey: secret } })
    );
    fs.writeFileSync(
      path.join(piDir, "models-store.json"),
      JSON.stringify({
        deepseek: {
          models: [
            { id: "deepseek-flash", name: "DeepSeek Flash", reasoning: true, contextWindow: 1000000 },
          ],
        },
      })
    );
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-flash" })
    );

    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const watchFiles = store.getExternalWatchFiles().map((w) => w.file);
    expect(watchFiles).toContain(path.join(piDir, "models-store.json"));
    expect(watchFiles).toContain(path.join(piDir, "auth.json"));

    const snap = await store.getSnapshot();
    const pi = snap.providers.find((p) => p.provider === "pi");
    expect(pi).toBeDefined();
    expect(pi?.isolationMode).toBe("env-home");
    expect(pi?.systemDefaultStatus?.authState).toBe("configured");
    expect(pi?.systemDefaultStatus?.planLabel).toBe("1 项凭证");
    expect(pi?.systemDefaultStatus?.detail).toContain("deepseek");
    expect(pi?.systemDefaultStatus?.detail).toContain("1 个模型");
    expect(pi?.systemDefaultStatus?.quota).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain(secret);

    const hint = store.getActiveAccountModelHint("pi");
    expect(hint.defaultModel).toBe("deepseek/deepseek-flash");
    expect(hint.knownModelIds).toEqual(["deepseek/deepseek-flash"]);

    const refreshed = await store.refreshQuota("pi", { force: true });
    expect(refreshed.providers.find((p) => p.provider === "pi")?.systemDefaultStatus?.quota).toBeUndefined();
  });

  it("reconciles Pi models.json custom provider with Magpie routing without leaking api keys", async () => {
    const magpieDir = path.join(homeDir, ".config", "magpie");
    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, "gateway.json"), '{"addr":"127.0.0.1:3425"}');
    fs.writeFileSync(
      path.join(magpieDir, "providers.json"),
      JSON.stringify({
        providers: [{ id: "deepseek" }],
        groups: [],
      })
    );
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    const piSecret = "{{SECRET_mvl4kq2x}}";
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "magpie", defaultModel: "deepseek/deepseek-flash" })
    );
    fs.writeFileSync(path.join(piDir, "auth.json"), "{}");
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            api: "openai-completions",
            apiKey: piSecret,
            baseUrl: "http://127.0.0.1:3425/v1",
            models: [{ id: "deepseek/deepseek-flash", name: "DeepSeek via Magpie" }],
          },
        },
      })
    );

    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: { ANTHROPIC_AUTH_TOKEN: "secret-token-value" },
    });
    const snap = await store.getSnapshot();
    const pi = snap.providers.find((p) => p.provider === "pi")!;
    expect(pi.effectiveSource).toBe("magpie");
    expect(pi.systemDefaultConnection).toMatchObject({
      endpointOrigin: "http://127.0.0.1:3425",
      model: "deepseek/deepseek-flash",
      magpieRoute: {
        gatewayOrigin: "http://127.0.0.1:3425",
        route: "deepseek/deepseek-flash",
        upstreams: ["deepseek/deepseek-flash"],
      },
    });
    expect(pi.systemDefaultStatus?.authState).toBe("configured");
    expect(pi.systemDefaultStatus?.planLabel).toBe("自定义接口");
    expect(pi.systemDefaultStatus?.authMethod).toBe("custom-endpoint");
    expect(pi.systemDefaultStatus?.detail).toBe(
      "自定义接口（magpie · http://127.0.0.1:3425/v1 · deepseek/deepseek-flash）"
    );

    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain(piSecret);
    expect(serialized).not.toContain("secret-token-value");

    const hint = store.getActiveAccountModelHint("pi");
    expect(hint.isCustomApi).toBe(true);
    expect(hint.endpointHost).toBe("127.0.0.1:3425");
    expect(JSON.stringify(hint)).not.toContain(piSecret);
  });

  it("keeps Pi fingerprints secret-free while changing when model configuration changes", () => {
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "magpie", defaultModel: "m1" })
    );
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            apiKey: "inline-secret-value",
            baseUrl: "http://127.0.0.1:3425/v1",
            models: [{ id: "m1", contextWindow: 1000 }],
          },
        },
      })
    );

    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: { PI_CODING_AGENT_DIR: piDir, OPENAI_API_KEY: "ambient-secret-value" },
    });
    const before = store.getActiveAccountModelHint("pi");
    expect(before.fingerprint).not.toContain("OPENAI_API_KEY");
    expect(before.fingerprint).not.toContain("ambient-secret-value");

    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "magpie", defaultModel: "m2" })
    );
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          magpie: {
            apiKey: "inline-secret-value",
            baseUrl: "http://127.0.0.1:3425/v1",
            models: [{ id: "m2", contextWindow: 1000 }],
          },
        },
      })
    );

    const after = store.getActiveAccountModelHint("pi");
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.fingerprint).not.toContain("inline-secret-value");
  });

  it("labels Pi inline credentials on an official endpoint as provider credentials", async () => {
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    const piSecret = "{{SECRET_p9w3nt7c}}";
    fs.writeFileSync(
      path.join(piDir, "settings.json"),
      JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-chat" })
    );
    fs.writeFileSync(path.join(piDir, "auth.json"), "{}");
    fs.writeFileSync(
      path.join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          deepseek: {
            apiKey: piSecret,
            baseUrl: "https://api.deepseek.com/v1",
            models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
          },
        },
      })
    );

    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: { ANTHROPIC_AUTH_TOKEN: "secret-token-value" },
    });
    const snap = await store.getSnapshot();
    const pi = snap.providers.find((p) => p.provider === "pi")!;
    expect(pi.effectiveSource).toBe("system-default");
    expect(pi.systemDefaultConnection?.endpointOrigin).toBe("https://api.deepseek.com");
    expect(pi.systemDefaultConnection?.magpieRoute).toBeUndefined();
    expect(pi.systemDefaultStatus?.planLabel).toBe("1 项凭证");
    expect(pi.systemDefaultStatus?.authMethod).toBe("provider-keys");
    expect(pi.systemDefaultStatus?.detail).toContain("deepseek");
    expect(JSON.stringify(snap)).not.toContain(piSecret);
  });
});
