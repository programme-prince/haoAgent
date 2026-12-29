import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearAntigravityAuthProbeCache,
  parseClaudeAuthStatusOutput,
  parseCodexCustomProvider,
  parseCodexCustomProviderInfo,
  parseOpenCodeAuthListDetails,
  parseOpenCodeAuthListOutput,
  probeAntigravityAuthStatus,
  probeClaudeAuthStatus,
  probeCodexAuthStatus,
  probeOpenCodeAuthStatus,
  probePiAuthStatus,
  readOpenCodeLocalAuthEntries,
} from "./auth-status.js";

describe("runtime CLI auth status parsers", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempHome(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-auth-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("parses Claude Code auth status JSON", () => {
    expect(
      parseClaudeAuthStatusOutput(
        JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" })
      )
    ).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "官方账号已登录（oauth_token）",
      authDetailCode: "runtime.auth.detail.officialSignedInWith",
      authDetailParams: { account: "oauth_token" },
    });

    expect(
      parseClaudeAuthStatusOutput(
        JSON.stringify({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" })
      )
    ).toEqual({
      authStatus: "configured",
      authLabel: "API Key",
      authLabelCode: "runtime.auth.apiKey",
      authDetail: "已配置 Anthropic API Key",
      authDetailCode: "runtime.auth.detail.anthropicApiKey",
    });

    expect(parseClaudeAuthStatusOutput(JSON.stringify({ loggedIn: false }))).toEqual({
      authStatus: "unauthenticated",
      authLabel: "未登录",
      authLabelCode: "runtime.auth.signedOut",
      authDetail: "尚未登录",
      authDetailCode: "runtime.auth.detail.signedOut",
    });
  });

  it("classifies Claude Code third-party base URL in settings.json as configured", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
          ANTHROPIC_AUTH_TOKEN: "sk-test",
        },
      })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authLabelCode: "runtime.auth.customApi",
      authDetail: "第三方接口（api.deepseek.com），非官方账号",
      authDetailCode: "runtime.auth.detail.thirdParty",
      authDetailParams: { host: "api.deepseek.com" },
    });
  });

  it("classifies Claude Code local official credentials as authenticated", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "已检测到官方本地登录凭证",
      authDetailCode: "runtime.auth.detail.officialLocalCreds",
    });
  });

  it("keeps Claude Code custom base URLs classified as configured when CLI probing fails", async () => {
    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.example.com" } })
    );
    fs.writeFileSync(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok" } })
    );

    const res = await probeClaudeAuthStatus("__nonexistent_claude_bin__", {}, home);
    expect(res).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authLabelCode: "runtime.auth.customApi",
      authDetail: "第三方接口（api.example.com），非官方账号",
      authDetailCode: "runtime.auth.detail.thirdParty",
      authDetailParams: { host: "api.example.com" },
    });
  });

  it("parses OpenCode v2 tabular and legacy clack auth list outputs", () => {
    const v2Output = [
      "DeepSeek       DEEPSEEK_API_KEY            environment",
      "qingyangwanxi  API key                     stored",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(v2Output)).toEqual(["DeepSeek", "qingyangwanxi"]);

    const legacyOutput = [
      "┌  Credentials ~/.local/share/opencode/auth.json",
      "│",
      "●  Anthropic oauth",
      "│",
      "└  1 credentials",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(legacyOutput)).toEqual(["Anthropic"]);

    const emptyOutput = [
      "┌  Credentials ~/.local/share/opencode/auth.json",
      "└  0 credentials",
    ].join("\n");
    expect(parseOpenCodeAuthListOutput(emptyOutput)).toEqual([]);

    expect(parseOpenCodeAuthListDetails("OpenCode       API key                     stored")).toEqual({
      providers: ["OpenCode"],
      hasOfficialOAuth: false,
      email: null,
    });
    expect(parseOpenCodeAuthListDetails("opencode stored")).toEqual({
      providers: ["opencode"],
      hasOfficialOAuth: false,
      email: null,
    });
    expect(parseOpenCodeAuthListDetails("OpenCode       user@example.com            stored")).toEqual({
      providers: ["OpenCode"],
      hasOfficialOAuth: true,
      email: "user@example.com",
    });
    expect(parseOpenCodeAuthListDetails("OpenCode oauth")).toEqual({
      providers: ["OpenCode"],
      hasOfficialOAuth: true,
      email: null,
    });
  });

  it("distinguishes OpenCode third-party credentials from official OAuth", async () => {
    const home = makeTempHome();
    const authDir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ qingyangwanxi: { type: "api", key: "sk-x" } })
    );

    const thirdParty = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", {}, home);
    expect(thirdParty).toEqual({
      authStatus: "configured",
      authLabel: "已配置凭证",
      authLabelCode: "runtime.auth.credentialsConfigured",
      authDetail: "已配置供应商凭证：qingyangwanxi",
      authDetailCode: "runtime.auth.detail.providersConfigured",
      authDetailParams: { preview: "qingyangwanxi" },
    });

    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({ opencode: { type: "oauth", access: "tok" } })
    );
    const official = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", {}, home);
    expect(official).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "已登录 OpenCode 官方账号（凭证：opencode）",
      authDetailCode: "runtime.auth.detail.signedInOpenCodeWithProviders",
      authDetailParams: { preview: "opencode" },
    });
  });

  it("reads OpenCode v2 SQLite credential table (active=1) and ignores inactive rows", async () => {
    const home = makeTempHome();
    const authDir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(authDir, { recursive: true });
    // Empty legacy auth.json should not hide v2 opencode.db credentials.
    fs.writeFileSync(path.join(authDir, "auth.json"), "{}");

    const db = new DatabaseSync(path.join(authDir, "opencode.db"));
    try {
      db.exec(`
        CREATE TABLE credential (
          id TEXT PRIMARY KEY,
          integration_id TEXT NOT NULL,
          label TEXT,
          value TEXT NOT NULL,
          active INTEGER,
          time_created INTEGER,
          time_updated INTEGER
        );
      `);
      db.prepare(
        `INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "cred_inactive",
        "qingyangwanxi",
        "API key",
        JSON.stringify({ type: "key", key: "sk-old" }),
        null,
        1000,
        1000
      );
      db.prepare(
        `INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        "cred_active",
        "opencode",
        "user@example.com",
        JSON.stringify({
          type: "oauth",
          methodID: "device",
          access: "st_tok",
          refresh: "rt_tok",
          metadata: { accountID: "user_123", email: "user@example.com" },
        }),
        1,
        2000,
        2000
      );
    } finally {
      db.close();
    }

    const local = readOpenCodeLocalAuthEntries(home, {});
    expect(local).toEqual({
      providers: ["opencode"],
      hasOfficialOAuth: true,
      email: "user@example.com",
      providerAccountId: "user_123",
    });

    const probed = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", {}, home);
    expect(probed).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "已登录 OpenCode 官方账号（user@example.com）",
      authDetailCode: "runtime.auth.detail.signedInOpenCodeWith",
      authDetailParams: { account: "user@example.com" },
    });
  });

  it("emits *More authDetailCode when more than 3 provider credentials are configured", async () => {
    const home = makeTempHome();
    const authDir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth.json"),
      JSON.stringify({
        deepseek: { type: "api", key: "k1" },
        openai: { type: "api", key: "k2" },
        anthropic: { type: "api", key: "k3" },
        moonshot: { type: "api", key: "k4" },
      })
    );
    const res = await probeOpenCodeAuthStatus("__nonexistent_opencode_bin__", { XDG_DATA_HOME: path.join(home, ".local", "share") }, home);
    expect(res.authDetailCode).toBe("runtime.auth.detail.providersConfiguredMore");
    expect(res.authDetailParams).toEqual({
      preview: "deepseek、openai、anthropic",
      count: 4,
    });
  });

  it("detects Codex custom provider definitions and base_url in config.toml", async () => {
    const toml = `
model_provider = "custom"
[model_providers.custom]
wire_api = "responses"
base_url = "https://api.example.com/v1"
`;
    expect(parseCodexCustomProvider(toml)).toBe("custom");
    expect(parseCodexCustomProviderInfo(toml)).toEqual({
      provider: "custom",
      baseUrl: "https://api.example.com/v1",
    });
    expect(parseCodexCustomProvider(`model_provider = "openai"\n`)).toBeNull();

    const home = makeTempHome();
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), toml);
    const customRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(customRes).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authLabelCode: "runtime.auth.customApi",
      authDetail: "自定义供应商（custom · api.example.com）",
      authDetailCode: "runtime.auth.detail.customProviderWithHost",
      authDetailParams: { provider: "custom", host: "api.example.com" },
    });
  });

  it("treats Codex desktop requires_openai_auth=true wrapper without base_url/env_key as official auth", async () => {
    const desktopToml = `
model_provider = "custom" # desktop wrapper
model = "gpt-6.2-sol"
[model_providers.custom]
name = "OpenAI"
requires_openai_auth = true # use official OAuth
supports_websockets = true
wire_api = "responses"
`;
    expect(parseCodexCustomProviderInfo(desktopToml)).toBeNull();
    expect(parseCodexCustomProvider(desktopToml)).toBeNull();

    // Quoted section header + whitespace + empty base_url/env_key still count as official auth
    const quotedWrapperToml = `
model_provider = 'custom'
[ model_providers . "custom" ] # comment
requires_openai_auth = true
base_url = "   "
env_key = ''
`;
    expect(parseCodexCustomProviderInfo(quotedWrapperToml)).toBeNull();

    // Adding base_url or env_key, or omitting/disabling requires_openai_auth, keeps custom classification
    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
requires_openai_auth = true
base_url = "https://relay.example.com/v1" # relay
`)
    ).toEqual({ provider: "custom", baseUrl: "https://relay.example.com/v1" });

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
requires_openai_auth = true
env_key = "MY_RELAY_KEY"
`)
    ).toEqual({ provider: "custom", baseUrl: undefined });

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
requires_openai_auth = false
`)
    ).toEqual({ provider: "custom", baseUrl: undefined });

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
wire_api = "responses"
`)
    ).toEqual({ provider: "custom", baseUrl: undefined });

    // Top-level openai_base_url, experimental_bearer_token, or invalid uppercase TRUE keep custom classification
    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
openai_base_url = "https://proxy.example.com/v1"
[model_providers.custom]
requires_openai_auth = true
`)
    ).toEqual({ provider: "custom", baseUrl: "https://proxy.example.com/v1" });

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
requires_openai_auth = true
experimental_bearer_token = "sk-relay-token"
`)
    ).toEqual({ provider: "custom", baseUrl: undefined });

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom]
requires_openai_auth = TRUE
`)
    ).toEqual({ provider: "custom", baseUrl: undefined });

    // Dotted provider id must not match a nested unquoted subtable
    expect(
      parseCodexCustomProviderInfo(`
model_provider = "a.b"
[model_providers.a.b]
base_url = "https://nested.example.com/v1"
`)
    ).toBeNull();
    expect(
      parseCodexCustomProviderInfo(`
model_provider = "a.b"
[model_providers."a.b"]
base_url = "https://quoted.example.com/v1"
`)
    ).toEqual({ provider: "a.b", baseUrl: "https://quoted.example.com/v1" });

    // Only top-level model_provider and exact [model_providers.<provider>] table apply
    expect(
      parseCodexCustomProviderInfo(`
[profiles.work]
model_provider = "custom"
[model_providers.custom]
base_url = "https://ignored.example.com/v1"
`)
    ).toBeNull();

    expect(
      parseCodexCustomProviderInfo(`
model_provider = "custom"
[model_providers.custom.sub]
base_url = "https://sub.example.com/v1"
[model_providers.custom]
requires_openai_auth = true
`)
    ).toBeNull();

    // Probe falls through to auth.json and surfaces official email/plan identity
    const makeJwt = (payload: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
      const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
      return `${h}.${b}.sig`;
    };
    const home = makeTempHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "config.toml"), desktopToml);
    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: makeJwt({
            email: "user@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
          }),
        },
      })
    );
    const officialRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(officialRes).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "官方账号已登录（user@example.com · Plus）",
      authDetailCode: "runtime.auth.detail.officialSignedInWith",
      authDetailParams: { account: "user@example.com · Plus" },
    });

    // Managed haoagent_custom relay config must still be detected as custom API
    const managedHome = makeTempHome();
    const managedDir = path.join(managedHome, ".codex");
    fs.mkdirSync(managedDir, { recursive: true });
    fs.writeFileSync(
      path.join(managedDir, "config.toml"),
      `model_provider = "haoagent_custom"\n[model_providers.haoagent_custom]\nbase_url = "https://relay.example.com/v1"\nenv_key = "OPENAI_API_KEY"\n`
    );
    const relayRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, managedHome);
    expect(relayRes).toEqual({
      authStatus: "configured",
      authLabel: "自定义接口",
      authLabelCode: "runtime.auth.customApi",
      authDetail: "自定义供应商（haoagent_custom · relay.example.com）",
      authDetailCode: "runtime.auth.detail.customProviderWithHost",
      authDetailParams: { provider: "haoagent_custom", host: "relay.example.com" },
    });

    // Empty tokens object or blank OPENAI_API_KEY in auth.json must not report signed-in / configured
    const emptyAuthHome = makeTempHome();
    const emptyAuthDir = path.join(emptyAuthHome, ".codex");
    fs.mkdirSync(emptyAuthDir, { recursive: true });
    fs.writeFileSync(path.join(emptyAuthDir, "auth.json"), JSON.stringify({ tokens: {}, OPENAI_API_KEY: "   " }));
    const emptyAuthRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, emptyAuthHome);
    expect(emptyAuthRes.authStatus).toBe("unauthenticated");
  });

  it("distinguishes Codex official tokens from API key in auth.json", async () => {
    const home = makeTempHome();
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-test" })
    );
    const apiKeyRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(apiKeyRes).toEqual({
      authStatus: "configured",
      authLabel: "API Key",
      authLabelCode: "runtime.auth.apiKey",
      authDetail: "已配置 API Key（auth.json）",
      authDetailCode: "runtime.auth.detail.openaiApiKeyAuthJson",
    });

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      JSON.stringify({ tokens: { access_token: "tok" } })
    );
    const oauthRes = await probeCodexAuthStatus("__nonexistent_codex_bin__", {}, home);
    expect(oauthRes).toEqual({
      authStatus: "authenticated",
      authLabel: "已登录",
      authLabelCode: "runtime.auth.signedIn",
      authDetail: "已检测到官方本地凭证（auth.json）",
      authDetailCode: "runtime.auth.detail.officialLocalAuthJson",
    });
  });

  it("caches unsupported `auth` subcommand for Antigravity CLI to avoid repeated spawns", async () => {
    clearAntigravityAuthProbeCache();
    const dir = makeTempHome();
    const countFile = path.join(dir, "count.txt");
    const script = path.join(dir, "agy-fake.cjs");
    fs.writeFileSync(
      script,
      [
        "const fs = require('node:fs');",
        `const f = ${JSON.stringify(countFile)};`,
        "const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;",
        "fs.writeFileSync(f, String(n + 1));",
        "console.error('Error: unexpected argument \"auth\"');",
        "process.exit(2);",
      ].join("\n")
    );
    const bin = process.platform === "win32" ? path.join(dir, "agy-fake.cmd") : path.join(dir, "agy-fake");
    if (process.platform === "win32") {
      fs.writeFileSync(bin, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    } else {
      fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    }
    const r1 = await probeAntigravityAuthStatus(bin);
    const r2 = await probeAntigravityAuthStatus(bin);
    expect(r1).toEqual({ authStatus: "unknown" });
    expect(r2).toEqual({ authStatus: "unknown" });
    expect(fs.readFileSync(countFile, "utf8")).toBe("1");
    clearAntigravityAuthProbeCache();
  });

  describe("probePiAuthStatus", () => {
    function makePiDir(): { home: string; piDir: string } {
      const home = makeTempHome();
      const piDir = path.join(home, "pi-agent");
      fs.mkdirSync(piDir, { recursive: true });
      return { home, piDir };
    }

    it("returns unknown when no auth.json, env key, or local models exist", () => {
      const { home, piDir } = makePiDir();
      const res = probePiAuthStatus(home, { PI_CODING_AGENT_DIR: piDir });
      expect(res).toEqual({ authStatus: "unknown" });
    });

    it("detects auth.json provider keys and keeps existing label/detail behavior", () => {
      const { home, piDir } = makePiDir();
      fs.writeFileSync(
        path.join(piDir, "auth.json"),
        JSON.stringify({ deepseek: { type: "api", key: "secret-auth-json-value" } })
      );
      const res = probePiAuthStatus(home, { PI_CODING_AGENT_DIR: piDir });
      expect(res).toEqual({
        authStatus: "configured",
        authLabel: "已配置凭证",
        authLabelCode: "runtime.auth.credentialsConfigured",
        authDetail: "已配置供应商凭证：deepseek",
        authDetailCode: "runtime.auth.detail.providersConfigured",
        authDetailParams: { preview: "deepseek" },
      });
      expect(JSON.stringify(res)).not.toContain("secret-auth-json-value");
    });

    it("detects env key candidates shared with the AI accounts panel without leaking values", () => {
      const { home, piDir } = makePiDir();
      const res = probePiAuthStatus(home, {
        PI_CODING_AGENT_DIR: piDir,
        ANTHROPIC_AUTH_TOKEN: "secret-token-value",
        DEEPSEEK_API_KEY: "secret-deepseek-value",
      });
      expect(res).toEqual({
        authStatus: "configured",
        authLabel: "API Key",
        authLabelCode: "runtime.auth.apiKey",
        authDetail: "已检测到环境变量 API Key：ANTHROPIC_AUTH_TOKEN、DEEPSEEK_API_KEY",
        authDetailCode: "runtime.auth.detail.envApiKeyNames",
        authDetailParams: { preview: "ANTHROPIC_AUTH_TOKEN、DEEPSEEK_API_KEY" },
      });
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("secret-token-value");
      expect(serialized).not.toContain("secret-deepseek-value");
    });

    it("truncates more than three env key matches in detail", () => {
      const { home, piDir } = makePiDir();
      const res = probePiAuthStatus(home, {
        PI_CODING_AGENT_DIR: piDir,
        ANTHROPIC_API_KEY: "k1",
        ANTHROPIC_AUTH_TOKEN: "k2",
        OPENAI_API_KEY: "k3",
        GEMINI_API_KEY: "k4",
        DEEPSEEK_API_KEY: "k5",
      });
      expect(res.authStatus).toBe("configured");
      expect(res.authDetailCode).toBe("runtime.auth.detail.envApiKeyNamesMore");
      expect(res.authDetailParams).toEqual({
        preview: "ANTHROPIC_API_KEY、ANTHROPIC_AUTH_TOKEN、OPENAI_API_KEY",
        count: 5,
      });
      expect(res.authDetail).toBe(
        "已检测到环境变量 API Key：ANTHROPIC_API_KEY、ANTHROPIC_AUTH_TOKEN、OPENAI_API_KEY 等 5 项"
      );
    });

    it("treats local models configuration alone as configured, matching the AI accounts panel", () => {
      const { home, piDir } = makePiDir();
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            demo: { name: "Demo", models: [{ id: "demo-1", type: "chat" }] },
          },
        })
      );
      const res = probePiAuthStatus(home, { PI_CODING_AGENT_DIR: piDir });
      expect(res).toEqual({
        authStatus: "configured",
        authLabel: "已配置凭证",
        authLabelCode: "runtime.auth.credentialsConfigured",
        authDetail: "已配置本地模型：demo",
        authDetailCode: "runtime.auth.detail.piModelsConfigured",
        authDetailParams: { preview: "demo" },
      });
    });

    it("reports a custom endpoint when the default provider has an inline key and local baseUrl", () => {
      const { home, piDir } = makePiDir();
      const secretKey = "{{SECRET_h4zwkfqf}}";
      fs.writeFileSync(
        path.join(piDir, "settings.json"),
        JSON.stringify({ defaultProvider: "magpie", defaultModel: "deepseek/deepseek-flash" })
      );
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            magpie: {
              apiKey: secretKey,
              baseUrl: "http://127.0.0.1:3425/v1",
              models: [{ id: "deepseek/deepseek-flash" }],
            },
          },
        })
      );
      // Ambient env keys must not override Pi's explicit provider configuration.
      const res = probePiAuthStatus(home, {
        PI_CODING_AGENT_DIR: piDir,
        ANTHROPIC_AUTH_TOKEN: "secret-token-value",
        DEEPSEEK_API_KEY: "secret-deepseek-value",
      });
      expect(res).toEqual({
        authStatus: "configured",
        authLabel: "自定义接口",
        authLabelCode: "runtime.auth.customApi",
        authDetail: "第三方接口（127.0.0.1:3425），非官方账号",
        authDetailCode: "runtime.auth.detail.thirdParty",
        authDetailParams: { host: "127.0.0.1:3425" },
      });
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(secretKey);
      expect(serialized).not.toContain("secret-token-value");
      expect(serialized).not.toContain("secret-deepseek-value");
    });

    it("reports configured credentials for an inline-key provider on an official endpoint", () => {
      const { home, piDir } = makePiDir();
      const inlineKey = "{{SECRET_7z2kq5wm}}";
      fs.writeFileSync(
        path.join(piDir, "settings.json"),
        JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-chat" })
      );
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            deepseek: {
              apiKey: inlineKey,
              baseUrl: "https://api.deepseek.com/v1",
              models: [{ id: "deepseek-chat" }],
            },
          },
        })
      );
      const res = probePiAuthStatus(home, {
        PI_CODING_AGENT_DIR: piDir,
        ANTHROPIC_AUTH_TOKEN: "secret-token-value",
      });
      expect(res).toEqual({
        authStatus: "configured",
        authLabel: "已配置凭证",
        authLabelCode: "runtime.auth.credentialsConfigured",
        authDetail: "已配置供应商凭证：deepseek",
        authDetailCode: "runtime.auth.detail.providersConfigured",
        authDetailParams: { preview: "deepseek" },
      });
      expect(JSON.stringify(res)).not.toContain(inlineKey);
    });

    it("ignores command/env-based apiKey values and keeps auth.json ahead of models.json", () => {
      const { home, piDir } = makePiDir();
      fs.writeFileSync(
        path.join(piDir, "settings.json"),
        JSON.stringify({ defaultProvider: "magpie", defaultModel: "m1" })
      );
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            magpie: {
              apiKey: "!echo should-not-run",
              baseUrl: "http://127.0.0.1:3425/v1",
              models: [{ id: "m1" }],
            },
          },
        })
      );
      // Dynamic apiKey is not an inline credential -> falls back to env keys; no command output leaked.
      const envRes = probePiAuthStatus(home, {
        PI_CODING_AGENT_DIR: piDir,
        DEEPSEEK_API_KEY: "secret-deepseek-value",
      });
      expect(envRes.authLabelCode).toBe("runtime.auth.apiKey");
      expect(JSON.stringify(envRes)).not.toContain("should-not-run");

      // auth.json credentials keep their existing label/behavior.
      fs.writeFileSync(
        path.join(piDir, "auth.json"),
        JSON.stringify({ deepseek: { type: "api", key: "secret-auth-json-value" } })
      );
      fs.writeFileSync(
        path.join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            magpie: {
              apiKey: "{{SECRET_7z2kq5wm}}",
              baseUrl: "http://127.0.0.1:3425/v1",
              models: [{ id: "m1" }],
            },
          },
        })
      );
      const authRes = probePiAuthStatus(home, { PI_CODING_AGENT_DIR: piDir });
      expect(authRes.authLabelCode).toBe("runtime.auth.credentialsConfigured");
      expect(authRes.authDetailParams).toEqual({ preview: "deepseek" });
    });
  });
});
