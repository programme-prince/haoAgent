import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCodexCustomConfigToml,
  buildModelsProbeEndpoint,
  CUSTOM_OPENCODE_API_KEY_ENV,
  maskApiKey,
  testCustomApiConnection,
} from "./ai-account-custom-api.js";
import { AiAccountStore } from "./ai-account-store.js";

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-custom-api-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows
    }
  }
});

describe("ai-account-custom-api helpers", () => {
  it("masks API keys without exposing secrets", () => {
    expect(maskApiKey("")).toBe("");
    expect(maskApiKey("short")).toBe("••••");
    expect(maskApiKey("sk-ant-api03-abcdef123456")).toBe("sk-••••3456");
    expect(maskApiKey("relay_9876543210wxyz")).toBe("rel••••wxyz");
  });

  it("normalizes /models probe endpoints without duplicating /v1", () => {
    expect(buildModelsProbeEndpoint("https://relay.example.com")).toBe(
      "https://relay.example.com/v1/models"
    );
    expect(buildModelsProbeEndpoint("https://relay.example.com/")).toBe(
      "https://relay.example.com/v1/models"
    );
    expect(buildModelsProbeEndpoint("https://relay.example.com/v1")).toBe(
      "https://relay.example.com/v1/models"
    );
    expect(buildModelsProbeEndpoint("https://relay.example.com/v1/")).toBe(
      "https://relay.example.com/v1/models"
    );
    expect(buildModelsProbeEndpoint("https://relay.example.com/api/v1beta")).toBe(
      "https://relay.example.com/api/v1beta/models"
    );
  });

  it("builds Codex config.toml while stripping stale relay keys and preserving MCP sections", () => {
    const existing = [
      'model_provider = "old_provider"',
      'model = "gpt-4"',
      'model_catalog_json = "C:/old-catalog.json"',
      'model_reasoning_effort = "disabled"',
      'plan_mode_reasoning_effort = "disabled"',
      "",
      "[model_providers.old_provider]",
      'base_url = "https://other-relay.example.com/v1"',
      "",
      "[model_providers.haoagent_custom]",
      'base_url = "https://old.example.com/v1"',
      "",
      "[mcp_servers.demo]",
      'command = "demo-mcp"',
    ].join("\n");

    const updated = buildCodexCustomConfigToml(existing, {
      baseUrl: "https://new.example.com/v1",
      apiKey: "sk-test-1234",
      defaultModel: "gpt-5",
      codexWireApi: "chat",
    });

    expect(updated).toContain('model_provider = "haoagent_custom"');
    expect(updated).toContain('model = "gpt-5"');
    expect(updated).toContain('base_url = "https://new.example.com/v1"');
    expect(updated).toContain('wire_api = "chat"');
    expect(updated).toContain("[mcp_servers.demo]");
    expect(updated).toContain('command = "demo-mcp"');
    expect(updated).not.toContain("old.example.com");
    expect(updated).not.toContain("other-relay.example.com");
    expect(updated).not.toContain("old_provider");
    expect(updated).not.toContain("model_catalog_json");
    expect(updated).not.toContain("disabled");
  });

  it("probes relay /models endpoints with provider-specific auth headers", async () => {
    let seenHeaders: Record<string, string> = {};
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({ data: [{ id: "claude-sonnet-4" }, { id: "claude-opus-4" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const resOk = await testCustomApiConnection(
      "claude-sdk",
      {
        baseUrl: "https://relay.example.com",
        apiKey: "sk-ant-12345678",
        claudeAuthMode: "api-key",
      },
      okFetch
    );
    expect(resOk.ok).toBe(true);
    expect(resOk.modelCount).toBe(2);
    expect(resOk.sampleModels).toEqual(["claude-sonnet-4", "claude-opus-4"]);
    expect(seenHeaders["x-api-key"]).toBe("sk-ant-12345678");
    expect(seenHeaders["anthropic-version"]).toBe("2023-06-01");

    const authFailFetch = (async () =>
      new Response("unauthorized", { status: 401 })) as typeof fetch;
    const res401 = await testCustomApiConnection(
      "codex-app",
      { baseUrl: "https://relay.example.com/v1", apiKey: "bad-key" },
      authFailFetch
    );
    expect(res401.ok).toBe(false);
    expect(res401.statusCode).toBe(401);
    expect(res401.message).toContain("鉴权失败");

    // Subpath Anthropic relay (/anthropic/v1/models -> 404) falls back to origin /v1/models.
    const fallbackFetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target === "https://api.deepseek.com/anthropic/v1/models") {
        return new Response("not found", { status: 404 });
      }
      if (target === "https://api.deepseek.com/v1/models") {
        return new Response(
          JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const resFallback = await testCustomApiConnection(
      "claude-sdk",
      {
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "sk-ds-12345678",
        claudeAuthMode: "auth-token",
      },
      fallbackFetch
    );
    expect(resFallback.ok).toBe(true);
    expect(resFallback.endpoint).toBe("https://api.deepseek.com/v1/models");
    expect(resFallback.modelCount).toBe(2);
  });

  it("matches runtime auth headers for OpenCode Anthropic and Claude auth-token probes", async () => {
    const seen: Array<Record<string, string>> = [];
    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-4" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const openCodeRes = await testCustomApiConnection(
      "opencode",
      {
        baseUrl: "https://anthropic-relay.example.com",
        apiKey: "sk-ant-opencode",
        openCodeProtocol: "anthropic",
      },
      okFetch
    );
    expect(openCodeRes.ok).toBe(true);
    expect(seen[0]["x-api-key"]).toBe("sk-ant-opencode");
    expect(seen[0]["anthropic-version"]).toBe("2023-06-01");
    expect(seen[0].Authorization).toBeUndefined();

    seen.length = 0;
    const claudeRes = await testCustomApiConnection(
      "claude-sdk",
      {
        baseUrl: "https://claude-relay.example.com",
        apiKey: "sk-ant-token",
        claudeAuthMode: "auth-token",
      },
      okFetch
    );
    expect(claudeRes.ok).toBe(true);
    expect(seen[0].Authorization).toBe("Bearer sk-ant-token");
    expect(seen[0]["x-api-key"]).toBeUndefined();
  });

  it("strips the stale top-level Codex model when the default model is cleared", () => {
    const existing = ['model_provider = "haoagent_custom"', 'model = "gpt-5"', "", "[mcp_servers.demo]", 'command = "demo"'].join("\n");
    const cleared = buildCodexCustomConfigToml(existing, {
      baseUrl: "https://codex-relay.example.com/v1",
      apiKey: "sk-codex",
      defaultModel: null,
      codexWireApi: "chat",
    });
    const topLevel = cleared.split("[")[0];
    expect(topLevel).toContain('model_provider = "haoagent_custom"');
    expect(topLevel).not.toMatch(/^\s*model\s*=/m);
    expect(cleared).toContain("[mcp_servers.demo]");

    const withModel = buildCodexCustomConfigToml(existing, {
      baseUrl: "https://codex-relay.example.com/v1",
      apiKey: "sk-codex",
      defaultModel: "gpt-5-mini",
      codexWireApi: "responses",
    });
    expect(withModel.split("[")[0]).toContain('model = "gpt-5-mini"');
    expect(withModel.split("[")[0]).not.toContain('model = "gpt-5"');
  });
});

describe("AiAccountStore custom API accounts", () => {
  it("manages isolated custom API accounts for Claude, Codex, and OpenCode without leaking secrets", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(homeDir, { recursive: true });

    const store = new AiAccountStore({ dataDir, homeDir });

    // Antigravity must remain unsupported
    await expect(
      store.upsertCustomApiAccount("antigravity", {
        displayName: "Invalid",
        baseUrl: "https://relay.example.com",
        apiKey: "sk-invalid-1234",
      })
    ).rejects.toThrow(/暂不支持/);

    // 1. Claude Code
    const claudeAcc = await store.upsertCustomApiAccount("claude-sdk", {
      displayName: "Claude 中转站",
      baseUrl: "https://claude-relay.example.com/",
      apiKey: "sk-claude-secret-9999",
      defaultModel: "claude-sonnet-4-20250514",
      claudeAuthMode: "auth-token",
      selectAfterSave: true,
    });
    expect(claudeAcc.accountKind).toBe("custom-api");
    expect(claudeAcc.authState).toBe("configured");
    expect(claudeAcc.customApi?.apiKeyMask).toBe("sk-••••9999");
    expect(claudeAcc.customApi?.baseUrl).toBe("https://claude-relay.example.com");
    expect(JSON.stringify(claudeAcc)).not.toContain("sk-claude-secret-9999");

    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(claudeAcc.homeDir!, "settings.json"), "utf8")
    ) as { env: Record<string, string> };
    expect(claudeSettings.env.ANTHROPIC_BASE_URL).toBe("https://claude-relay.example.com");
    expect(claudeSettings.env.ANTHROPIC_AUTH_TOKEN).toBe("sk-claude-secret-9999");
    expect(claudeSettings.env.ANTHROPIC_MODEL).toBe("claude-sonnet-4-20250514");
    expect(store.getLaunchEnvForRuntime("claude-sdk")).toMatchObject({
      CLAUDE_CONFIG_DIR: claudeAcc.homeDir,
      ANTHROPIC_BASE_URL: "https://claude-relay.example.com",
      ANTHROPIC_AUTH_TOKEN: "sk-claude-secret-9999",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "claude-sonnet-4-20250514",
    });

    // Editing without apiKey keeps the original secret
    const claudeEdited = await store.upsertCustomApiAccount(
      "claude-sdk",
      {
        displayName: "Claude 中转站 2",
        baseUrl: "https://claude-relay-2.example.com",
        defaultModel: null,
        claudeAuthMode: "api-key",
      },
      claudeAcc.id
    );
    expect(claudeEdited.displayName).toBe("Claude 中转站 2");
    expect(claudeEdited.customApi?.apiKeyMask).toBe("sk-••••9999");
    expect(store.getLaunchEnvForRuntime("claude-sdk")).toMatchObject({
      ANTHROPIC_BASE_URL: "https://claude-relay-2.example.com",
      ANTHROPIC_API_KEY: "sk-claude-secret-9999",
      ANTHROPIC_AUTH_TOKEN: "",
    });

    // 2. OpenAI Codex
    const codexAcc = await store.upsertCustomApiAccount("codex-app", {
      displayName: "Codex 中转",
      baseUrl: "https://codex-relay.example.com/v1",
      apiKey: "sk-codex-secret-1111",
      defaultModel: "gpt-5",
      codexWireApi: "responses",
      selectAfterSave: true,
    });
    const codexToml = fs.readFileSync(path.join(codexAcc.homeDir!, "config.toml"), "utf8");
    expect(codexToml).toContain('model_provider = "haoagent_custom"');
    expect(codexToml).toContain('base_url = "https://codex-relay.example.com/v1"');
    expect(store.getLaunchEnvForRuntime("codex-app")).toMatchObject({
      CODEX_HOME: codexAcc.homeDir,
      OPENAI_API_KEY: "sk-codex-secret-1111",
      OPENAI_BASE_URL: "https://codex-relay.example.com/v1",
    });

    // 3. OpenCode
    const ocAcc = await store.upsertCustomApiAccount("opencode", {
      displayName: "OpenCode 兼容",
      baseUrl: "https://oc-relay.example.com/v1",
      apiKey: "sk-oc-secret-2222",
      defaultModel: "deepseek-chat",
      openCodeProtocol: "openai",
      models: ["deepseek-chat", "qwen-max"],
      selectAfterSave: true,
    });
    const ocConfig = JSON.parse(
      fs.readFileSync(path.join(ocAcc.homeDir!, "config", "opencode", "opencode.json"), "utf8")
    ) as {
      model: string;
      provider: Record<string, { npm: string; options: { baseURL: string; apiKey: string }; models: Record<string, unknown> }>;
    };
    expect(ocConfig.model).toBe("haoagent_custom/deepseek-chat");
    expect(ocConfig.provider.haoagent_custom.npm).toBe("@ai-sdk/openai-compatible");
    expect(ocConfig.provider.haoagent_custom.options.baseURL).toBe("https://oc-relay.example.com/v1");
    expect(ocConfig.provider.haoagent_custom.options.apiKey).toBe(`{env:${CUSTOM_OPENCODE_API_KEY_ENV}}`);
    expect(Object.keys(ocConfig.provider.haoagent_custom.models)).toEqual(["deepseek-chat", "qwen-max"]);
    expect(store.getLaunchEnvForRuntime("opencode")).toMatchObject({
      XDG_DATA_HOME: path.join(ocAcc.homeDir!, "data"),
      XDG_STATE_HOME: path.join(ocAcc.homeDir!, "state"),
      XDG_CONFIG_HOME: path.join(ocAcc.homeDir!, "config"),
      [CUSTOM_OPENCODE_API_KEY_ENV]: "sk-oc-secret-2222",
    });

    // Snapshot exposes supportsCustomApi flags and never leaks secrets
    const snapshot = await store.getSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain("sk-claude-secret-9999");
    expect(JSON.stringify(snapshot)).not.toContain("sk-codex-secret-1111");
    expect(JSON.stringify(snapshot)).not.toContain("sk-oc-secret-2222");
    expect(snapshot.providers.find((p) => p.provider === "claude-sdk")?.supportsCustomApi).toBe(true);
    expect(snapshot.providers.find((p) => p.provider === "codex-app")?.supportsCustomApi).toBe(true);
    expect(snapshot.providers.find((p) => p.provider === "opencode")?.supportsCustomApi).toBe(true);
    expect(snapshot.providers.find((p) => p.provider === "antigravity")?.supportsCustomApi).toBe(false);

    // Removing deletes the directory and secret file
    const removedDir = claudeAcc.homeDir!;
    expect(store.removeAccount("claude-sdk", claudeAcc.id)).toBe(true);
    expect(fs.existsSync(removedDir)).toBe(false);
  });

  it("does not symlink Codex session history for custom API accounts and clears stuck backfill DBs", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysCodex = path.join(homeDir, ".codex");
    fs.mkdirSync(path.join(sysCodex, "sessions"), { recursive: true });
    fs.mkdirSync(path.join(sysCodex, "archived_sessions"), { recursive: true });
    fs.mkdirSync(path.join(sysCodex, "skills"), { recursive: true });

    const store = new AiAccountStore({ dataDir, homeDir });
    const acc = await store.upsertCustomApiAccount("codex-app", {
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-secret-34c8",
      defaultModel: "deepseek-chat",
      codexWireApi: "chat",
      selectAfterSave: true,
    });

    const accHome = acc.homeDir!;
    expect(fs.existsSync(path.join(accHome, "skills"))).toBe(true);
    expect(fs.existsSync(path.join(accHome, "sessions"))).toBe(false);
    expect(fs.existsSync(path.join(accHome, "archived_sessions"))).toBe(false);

    // Simulate a stuck backfill state_5.sqlite + legacy sessions link from an earlier version.
    const dbPath = path.join(accHome, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL)");
    db.prepare("INSERT INTO backfill_state (id, status) VALUES (1, 'running')").run();
    db.close();
    fs.symlinkSync(
      path.join(sysCodex, "sessions"),
      path.join(accHome, "sessions"),
      process.platform === "win32" ? "junction" : "dir"
    );

    // Without a runtime checker we cannot prove the backfill is idle: keep the DB.
    store.getLaunchEnvForRuntime("codex-app");
    expect(fs.existsSync(dbPath)).toBe(true);
    // With a checker confirming no live Codex turn, the stuck DB is cleared.
    store.setActiveRuntimeChecker(() => false);
    store.getLaunchEnvForRuntime("codex-app");
    expect(fs.existsSync(path.join(accHome, "sessions"))).toBe(false);
    expect(fs.existsSync(dbPath)).toBe(false);
    // Original system sessions must never be touched.
    expect(fs.existsSync(path.join(sysCodex, "sessions"))).toBe(true);

    // A healthy completed DB must be preserved.
    const healthyDb = new DatabaseSync(dbPath);
    healthyDb.exec("CREATE TABLE backfill_state (id INTEGER PRIMARY KEY, status TEXT NOT NULL)");
    healthyDb.prepare("INSERT INTO backfill_state (id, status) VALUES (1, 'complete')").run();
    healthyDb.close();
    store.getLaunchEnvForRuntime("codex-app");
    expect(fs.existsSync(dbPath)).toBe(true);
  });

  it("strips stale router model mappings from existing Claude custom-API settings.json", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(homeDir, { recursive: true });

    const store = new AiAccountStore({ dataDir, homeDir });
    const acc = await store.upsertCustomApiAccount("claude-sdk", {
      displayName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "sk-ds-secret-34c8",
      claudeAuthMode: "auth-token",
      selectAfterSave: true,
    });

    const settingsPath = path.join(acc.homeDir!, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        model: "group/wb-deepseek-v4.1-flash",
        effortLevel: "high",
        modelPicker: { options: [{ model: "group/wb-deepseek-v4.1-flash" }] },
        permissions: { allow: ["Bash"] },
        env: {
          ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
          ANTHROPIC_AUTH_TOKEN: "sk-ds-secret-34c8",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "group/wb-deepseek-v4.1-flash",
          ANTHROPIC_DEFAULT_OPUS_MODEL: "group/wb-deepseek-v4.1-flash",
          ANTHROPIC_DEFAULT_HAIKU_MODEL: "group/wb-deepseek-v4.1-flash",
          ANTHROPIC_SMALL_FAST_MODEL: "group/wb-deepseek-v4.1-flash",
        },
      }),
      "utf8"
    );

    const launchEnv = store.getLaunchEnvForRuntime("claude-sdk");
    expect(launchEnv).toMatchObject({
      ANTHROPIC_DEFAULT_SONNET_MODEL: "",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "",
      ANTHROPIC_SMALL_FAST_MODEL: "",
    });
    const cleaned = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(cleaned.model).toBeUndefined();
    expect(cleaned.effortLevel).toBeUndefined();
    expect(cleaned.modelPicker).toBeUndefined();
    expect(cleaned.permissions).toEqual({ allow: ["Bash"] });
    const cleanedEnv = cleaned.env as Record<string, unknown>;
    expect(cleanedEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(cleanedEnv.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(cleanedEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(cleanedEnv.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined();
    expect(cleanedEnv.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
  });

  it("distinguishes omitted defaultModel from an explicit clear on custom API update", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const store = new AiAccountStore({ dataDir, homeDir });
    const created = await store.upsertCustomApiAccount("codex-app", {
      displayName: "Codex Relay",
      baseUrl: "https://codex-relay.example.com/v1",
      apiKey: "sk-codex-secret",
      defaultModel: "gpt-5",
      codexWireApi: "chat",
    });
    const configPath = path.join(created.homeDir!, "config.toml");
    expect(fs.readFileSync(configPath, "utf8")).toContain('model = "gpt-5"');

    // PATCH without defaultModel preserves the stored model.
    const preserved = await store.upsertCustomApiAccount(
      "codex-app",
      {
        displayName: "Codex Relay Renamed",
        baseUrl: "https://codex-relay.example.com/v1",
        codexWireApi: "chat",
      },
      created.id
    );
    expect(preserved.displayName).toBe("Codex Relay Renamed");
    expect(preserved.customApi?.defaultModel).toBe("gpt-5");
    expect(fs.readFileSync(configPath, "utf8")).toContain('model = "gpt-5"');

    // Explicit null clears the model from public config and config.toml.
    const cleared = await store.upsertCustomApiAccount(
      "codex-app",
      {
        displayName: "Codex Relay Renamed",
        baseUrl: "https://codex-relay.example.com/v1",
        defaultModel: null,
        codexWireApi: "chat",
      },
      created.id
    );
    expect(cleared.customApi?.defaultModel).toBeNull();
    const clearedToml = fs.readFileSync(configPath, "utf8");
    expect(clearedToml.split("[")[0]).not.toMatch(/^\s*model\s*=/m);
  });

  it("does not leave an in-memory account when writing custom API files fails", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "ai-accounts"), { recursive: true });
    // Make the provider directory a file so creating the account home fails.
    fs.writeFileSync(path.join(dataDir, "ai-accounts", "codex"), "blocked", "utf8");
    const store = new AiAccountStore({ dataDir, homeDir });
    await expect(
      store.upsertCustomApiAccount("codex-app", {
        displayName: "Broken Codex",
        baseUrl: "https://codex-relay.example.com/v1",
        apiKey: "sk-codex-secret",
        defaultModel: "gpt-5",
      })
    ).rejects.toThrow();
    const snapshot = await store.getSnapshot();
    expect(snapshot.providers.find((p) => p.provider === "codex-app")?.accounts).toEqual([]);
    expect(store.getActiveAccount("codex-app")).toBeNull();
  });
});
