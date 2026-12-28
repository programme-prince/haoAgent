import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const externalEvents: unknown[] = [];
    const unsubscribe = bus.subscribe(({ event }) => {
      if (event.type === "accounts.updated") externalEvents.push(event);
    });
    try {
      const home = path.join(temp, "home", ".codex");
      await apiReq("ai-accounts");
      fs.writeFileSync(path.join(home, "auth.json"), '{"OPENAI_API_KEY":"external-secret"}');
      await expect.poll(() => externalEvents, { timeout: 1_900 }).toEqual([
        { type: "accounts.updated", reason: "external" },
      ]);
      const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts");
      expect(snapshot.providers.find((provider) => provider.provider === "codex-app")
        ?.systemDefaultStatus?.authState).toBe("configured");
    } finally {
      unsubscribe();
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
});
