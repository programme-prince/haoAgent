import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AiAccountRecord, AiAccountsSnapshot } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

async function apiReq<T>(endpoint: string, body?: unknown, method = body !== undefined ? "POST" : "GET"): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("ai account update events", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-events-"));
    fs.mkdirSync(path.join(temp, "home", ".codex"), { recursive: true });
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      aiAccountHomeDir: path.join(temp, "home"),
      aiAccountEnv: {},
      antigravityBridge: {
        readActive: async () => null,
        writeActive: async () => { throw new Error("Unexpected native credential write"); },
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

  it("broadcasts a credential-free event after an external Codex switch", async () => {
    const socketUrl = new URL("/ws", daemon.baseUrl);
    socketUrl.protocol = "ws:";
    const socket = new WebSocket(socketUrl);
    const externalEvents: unknown[] = [];
    socket.on("message", (payload) => {
      const { event } = JSON.parse(payload.toString());
      if (event.type === "accounts.updated") externalEvents.push(event);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const home = path.join(temp, "home", ".codex");
      fs.writeFileSync(path.join(home, "auth.json"), '{"OPENAI_API_KEY":"external-secret"}');
      await expect.poll(() => externalEvents, { timeout: 1_900 }).toEqual([
        { type: "accounts.updated", reason: "external" },
      ]);
      const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts?refresh=external");
      expect(snapshot.providers.find((provider) => provider.provider === "codex-app")
        ?.systemDefaultStatus?.authState).toBe("configured");
    } finally {
      socket.terminate();
    }
  });

  it("reports the actual active account id in custom-api update events", async () => {
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const events: Array<{ reason?: string; activeAccountId?: string | null }> = [];
    const unsubscribe = bus.subscribe((env) => {
      const ev = env.event as { type: string; reason?: string; activeAccountId?: string | null };
      if (ev.type === "accounts.updated") events.push({ reason: ev.reason, activeAccountId: ev.activeAccountId });
    });
    try {
      const first = await apiReq<{ account: AiAccountRecord; snapshot: AiAccountsSnapshot }>(
        "ai-accounts/codex-app/custom-api",
        {
          displayName: "账号 A",
          baseUrl: "https://relay-a.example.com/v1",
          apiKey: "sk-a-secret",
          defaultModel: "gpt-5",
          selectAfterSave: true,
        }
      );
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-created", activeAccountId: first.account.id });

      const second = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
        displayName: "账号 B",
        baseUrl: "https://relay-b.example.com/v1",
        apiKey: "sk-b-secret",
        selectAfterSave: false,
      });
      // Creating B without selection must still report the real active account A.
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-created", activeAccountId: first.account.id });

      await apiReq(`ai-accounts/codex-app/custom-api/${second.account.id}`, {
        displayName: "账号 B2",
        baseUrl: "https://relay-b.example.com/v1",
      }, "PATCH");
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-updated", activeAccountId: first.account.id });

      await apiReq(`ai-accounts/codex-app/custom-api/${second.account.id}`, {
        displayName: "账号 B3",
        baseUrl: "https://relay-b.example.com/v1",
        selectAfterSave: true,
      }, "PATCH");
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-updated", activeAccountId: second.account.id });

      await apiReq("ai-accounts/codex-app/select", { accountId: null });
      expect(events.at(-1)).toMatchObject({ reason: "selected", activeAccountId: null });
    } finally {
      unsubscribe();
    }
  });

  it("matches cc-switch against live settings and imports only compatible API providers", async () => {
    const home = path.join(temp, "home");
    const switchDir = path.join(home, ".cc-switch");
    const codexDir = path.join(home, ".codex");
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(switchDir);
    fs.mkdirSync(claudeDir);
    const dbPath = path.join(switchDir, "cc-switch.db");
    const ccSwitch = new DatabaseSync(dbPath);
    ccSwitch.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER, PRIMARY KEY(id, app_type))");
    const insert = ccSwitch.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?)");
    const codexSecret = "relay-codex-very-secret-123";
    const claudeSecret = "relay-claude-very-secret-456";
    const codexConfig = [
      'model = "relay-model"',
      'model_provider = "custom"',
      "[model_providers.custom]",
      'base_url = "https://codex.test/v1"',
      'wire_api = "responses"',
    ].join("\n");
    const claudeSettings = {
      env: { ANTHROPIC_BASE_URL: "https://claude.test/api", ANTHROPIC_AUTH_TOKEN: claudeSecret, ANTHROPIC_MODEL: "relay-claude" },
      hooks: { ignored: "cc-switch-exclusive-hook" },
    };
    insert.run("relay", "codex", "Codex relay", JSON.stringify({ auth: { OPENAI_API_KEY: codexSecret }, config: codexConfig }), 1);
    insert.run("relay", "claude", "Claude relay", JSON.stringify(claudeSettings), 1);
    insert.run("other", "dsh", "DSH relay", "{}", 0);
    insert.run("official", "codex", "Official", JSON.stringify({ auth: { tokens: { refresh_token: "oauth-private" } } }), 0);
    ccSwitch.close();
    fs.writeFileSync(path.join(codexDir, "config.toml"), codexConfig);
    fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: codexSecret }));
    fs.writeFileSync(path.join(claudeDir, "settings.json"), JSON.stringify(claudeSettings));
    fs.writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "stale-oauth" } }));

    const initial = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(initial.providers.find((group) => group.provider === "codex-app")).toMatchObject({
      effectiveSource: "cc-switch", systemDefaultConnection: { ccSwitchProvider: "Codex relay", model: "relay-model" },
    });
    expect(initial.providers.find((group) => group.provider === "claude-sdk")).toMatchObject({
      effectiveSource: "cc-switch", systemDefaultStatus: { authState: "configured" },
    });
    fs.writeFileSync(path.join(codexDir, "auth.json"), '{"OPENAI_API_KEY":"different-key-same-endpoint"}');
    const changed = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(changed.providers.find((group) => group.provider === "codex-app")?.effectiveSource).toBe("system-default");

    const priorDb = fs.readFileSync(dbPath);
    const listed = await apiReq<{ providers: unknown[] }>("ai-accounts/cc-switch");
    expect(listed.providers).toEqual(expect.arrayContaining([
      expect.objectContaining({ appType: "codex", id: "relay", endpointOrigin: "https://codex.test", importStatus: "ready" }),
      expect.objectContaining({ appType: "claude", id: "relay", endpointOrigin: "https://claude.test", importStatus: "ready" }),
      expect.objectContaining({ appType: "dsh", importStatus: "unsupported" }),
      expect.objectContaining({ id: "official", importStatus: "oauth" }),
    ]));
    expect(JSON.stringify(listed)).not.toMatch(/very-secret|oauth-private|exclusive-hook/);

    const oauth = await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/cc-switch/import`, {
      method: "POST", headers: { "Content-Type": "application/json", "Accept-Language": "en-US" },
      body: JSON.stringify({ id: "official", appType: "codex" }),
    });
    expect(oauth.status).toBe(400);
    expect(await oauth.json()).toMatchObject({ code: "core.ccSwitchOAuth" });

    const codex = await apiReq<{ accountId: string }>("ai-accounts/cc-switch/import", { id: "relay", appType: "codex" });
    const claude = await apiReq<{ accountId: string }>("ai-accounts/cc-switch/import", { id: "relay", appType: "claude" });
    expect(JSON.stringify([codex, claude])).not.toMatch(/very-secret|oauth-private/);
    const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts");
    const imported = snapshot.providers.find((group) => group.provider === "claude-sdk")!;
    expect(imported.activeAccountId).toBeNull();
    const managedHome = imported.accounts.find((account) => account.id === claude.accountId)!.homeDir!;
    expect(fs.readFileSync(path.join(managedHome, "settings.json"), "utf8")).toContain(claudeSecret);
    expect(fs.readFileSync(path.join(managedHome, "settings.json"), "utf8")).not.toContain("cc-switch-exclusive-hook");
    expect(JSON.stringify(snapshot)).not.toMatch(/very-secret|oauth-private|stale-oauth/);
    expect(fs.readFileSync(dbPath)).toEqual(priorDb);
    await apiReq("ai-accounts/codex-app/select", { accountId: codex.accountId });
    const selected = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(selected.providers.find((group) => group.provider === "codex-app")?.effectiveSource).toBe("custom-api");
  });

  it("requires a fresh confirmation, backs up Codex TOML, and keeps official credentials intact", async () => {
    const home = path.join(temp, "home");
    const custom = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
      displayName: "Gateway", baseUrl: "https://relay.test/v1", apiKey: "relay-write-private-key",
      defaultModel: "relay-model", selectAfterSave: false,
    });
    const codex = path.join(home, ".codex");
    const config = path.join(codex, "config.toml");
    const auth = path.join(codex, "auth.json");
    const initial = '# original comment\nmodel = "old-model"\n[mcp_servers.fixture]\ncommand = "fixture-server"\n';
    fs.writeFileSync(config, initial);
    fs.writeFileSync(auth, '{"tokens":{"refresh_token":"official-private-token"}}');
    const switchDir = path.join(home, ".cc-switch");
    fs.mkdirSync(switchDir);
    const db = new DatabaseSync(path.join(switchDir, "cc-switch.db"));
    db.exec(`CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER);
      INSERT INTO providers VALUES ('relay', 'codex', 'Other relay', '{}', 1)`);
    db.close();

    const endpoint = `ai-accounts/codex-app/${custom.account.id}/system-write`;
    const preview = await apiReq<{ confirmation: string; ccSwitchMayOverwrite: boolean }>(`${endpoint}/preview`, {});
    expect(preview.ccSwitchMayOverwrite).toBe(true);
    expect(fs.readFileSync(config, "utf8")).toBe(initial);
    const external = initial.replace("old-model", "external-model");
    fs.writeFileSync(config, external);
    const conflict = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: preview.confirmation }),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "core.aiSystemConfigChanged" });
    expect(fs.readFileSync(config, "utf8")).toBe(external);

    const fresh = await apiReq<{ confirmation: string }>(`${endpoint}/preview`, {});
    const { backupId } = await apiReq<{ backupId: string }>(endpoint, { confirmation: fresh.confirmation });
    const next = fs.readFileSync(config, "utf8");
    expect(next).toContain('experimental_bearer_token = "relay-write-private-key"');
    expect(next).toContain('command = "fixture-server"');
    expect(fs.readFileSync(auth, "utf8")).toBe('{"tokens":{"refresh_token":"official-private-token"}}');
    const login = daemon.aiAccountStore.prepareAccountForLogin("codex-app", { displayName: "Official login" });
    const template = fs.readFileSync(path.join(login.account!.homeDir!, "config.toml"), "utf8");
    expect(template).toContain('command = "fixture-server"');
    expect(template).not.toMatch(/relay-write-private-key|haoagent_system|relay-model/);
    expect(fs.readFileSync(path.join(temp, "data", "ai-accounts", "backups", backupId, ".codex", "config.toml"), "utf8"))
      .toBe(external);
    const selected = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(selected.providers.find((provider) => provider.provider === "codex-app")).toMatchObject({
      effectiveSource: "system-default", activeAccountId: null,
      systemDefaultConnection: { endpointOrigin: "https://relay.test", model: "relay-model" },
    });
    expect(JSON.stringify(selected)).not.toMatch(/relay-write-private-key|official-private-token/);
  });

  it("writes Claude settings without replacing its login and exposes configured Magpie routes from both locations", async () => {
    const home = path.join(temp, "home");
    const magpie = path.join(home, ".config", "magpie");
    const claude = path.join(home, ".claude");
    fs.mkdirSync(magpie, { recursive: true });
    fs.mkdirSync(claude);
    fs.writeFileSync(path.join(magpie, "gateway.json"), '{"addr":"127.0.0.1:3425"}');
    const providers = path.join(magpie, "providers.json");
    const saveMagpie = (upstream: string) => fs.writeFileSync(providers, JSON.stringify({
      providers: [{ id: "workbuddy", key: "magpie-provider-secret" }],
      groups: [{ id: "coding", members: [upstream] }],
    }));
    saveMagpie("workbuddy/model-a");
    const settings = '{"hooks": {"keep": []}, "env": {"KEEP_ME": "1"}}';
    const credentials = '{"claudeAiOauth":{"accessToken":"claude-oauth-private"}}';
    fs.writeFileSync(path.join(claude, ".credentials.json"), credentials);
    fs.writeFileSync(path.join(claude, "settings.json"), settings);
    const { account } = await apiReq<{ account: AiAccountRecord }>("ai-accounts/claude-sdk/custom-api", {
      displayName: "Magpie", baseUrl: "http://localhost:3425/api", apiKey: "magpie-client-secret",
      defaultModel: "group/coding", selectAfterSave: true,
    });

    const endpoint = `ai-accounts/claude-sdk/${account.id}/system-write`;
    const { confirmation } = await apiReq<{ confirmation: string }>(`${endpoint}/preview`, {});
    const { backupId } = await apiReq<{ backupId: string }>(endpoint, { confirmation });
    expect(fs.readFileSync(path.join(claude, ".credentials.json"), "utf8")).toBe(credentials);
    expect(fs.readFileSync(path.join(temp, "data", "ai-accounts", "backups", backupId, ".claude", "settings.json"), "utf8"))
      .toBe(settings);
    expect(JSON.parse(fs.readFileSync(path.join(claude, "settings.json"), "utf8"))).toMatchObject({
      hooks: { keep: [] },
      env: { KEEP_ME: "1", ANTHROPIC_AUTH_TOKEN: "magpie-client-secret", ANTHROPIC_MODEL: "group/coding" },
    });
    const login = daemon.aiAccountStore.prepareAccountForLogin("claude-sdk", { displayName: "Official login" });
    const template = fs.readFileSync(path.join(login.account!.homeDir!, "settings.json"), "utf8");
    expect(JSON.parse(template)).toMatchObject({ hooks: { keep: [] }, env: { KEEP_ME: "1" } });
    expect(template).not.toMatch(/magpie-client-secret|localhost:3425|group\/coding/);
    const initial = await apiReq<AiAccountsSnapshot>("ai-accounts");
    const group = initial.providers.find((provider) => provider.provider === "claude-sdk");
    expect(group).toMatchObject({
      activeAccountId: account.id,
      systemDefaultConnection: { magpieRoute: { route: "group/coding", upstreams: ["workbuddy/model-a"] } },
      accounts: expect.arrayContaining([expect.objectContaining({
        magpieRoute: { gatewayOrigin: "http://localhost:3425", route: "group/coding", upstreams: ["workbuddy/model-a"] },
      })]),
    });
    saveMagpie("workbuddy/model-b");
    const next = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(next.providers.find((provider) => provider.provider === "claude-sdk")
      ?.systemDefaultConnection?.magpieRoute?.upstreams).toEqual(["workbuddy/model-b"]);
    expect(JSON.stringify(next)).not.toMatch(/magpie-client-secret|magpie-provider-secret|claude-oauth-private/);
  });
});
