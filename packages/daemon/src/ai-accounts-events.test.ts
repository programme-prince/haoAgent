import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AiAccountsSnapshot } from "@haoagent/shared";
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

describe("ai account read-only API and update events", () => {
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
      warmupRuntimes: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("broadcasts a credential-free external event after an external Codex switch", async () => {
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
      await expect.poll(() => externalEvents, { timeout: 2_500 }).toEqual([
        { type: "accounts.updated", provider: "codex-app", reason: "external" },
      ]);
      const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts?refresh=external");
      expect(snapshot.providers.find((provider) => provider.provider === "codex-app")
        ?.systemDefaultStatus?.authState).toBe("configured");
    } finally {
      socket.terminate();
    }
  });

  it("rejects all in-app account write and switch endpoints with 403 core.aiAccountsReadOnly", async () => {
    const checks: Array<[string, string, unknown?]> = [
      ["POST", "ai-accounts", { autoSwitchEnabled: true }],
      ["PUT", "ai-accounts", { autoSwitchEnabled: true }],
      ["PATCH", "ai-accounts", { autoSwitchEnabled: true }],
      ["DELETE", "ai-accounts"],
      ["POST", "ai-accounts/codex-app/select", { accountId: "acc_1" }],
      ["PATCH", "ai-accounts/settings", { autoSwitchEnabled: true }],
      ["GET", "ai-accounts/cc-switch"],
      ["POST", "ai-accounts/cc-switch/import", { id: "relay", appType: "codex" }],
      ["POST", "ai-accounts/codex-app/login", { mode: "device" }],
      ["GET", "ai-accounts/codex-app/login/status"],
      ["POST", "ai-accounts/codex-app/login/cancel"],
      ["POST", "ai-accounts/codex-app/import-current"],
      ["POST", "ai-accounts/codex-app/reorder", { accountIds: [] }],
      ["POST", "ai-accounts/codex-app/custom-api", { displayName: "x", baseUrl: "https://example.com", apiKey: "k" }],
      ["POST", "ai-accounts/codex-app/custom-api/test", { baseUrl: "https://example.com", apiKey: "k" }],
      ["PATCH", "ai-accounts/codex-app/custom-api/acc_1", { displayName: "x", baseUrl: "https://example.com" }],
      ["POST", "ai-accounts/codex-app/acc_1/system-write/preview"],
      ["POST", "ai-accounts/codex-app/acc_1/system-write", { confirmation: "08e85650-58a3-44a0-874b-33b1e6e61f4d" }],
      ["PATCH", "ai-accounts/codex-app/acc_1", { paused: true }],
      ["DELETE", "ai-accounts/codex-app/acc_1"],
    ];

    for (const [method, endpoint, body] of checks) {
      const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
        method,
        headers: { "Content-Type": "application/json", "Accept-Language": "zh-CN" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${endpoint}`).toBe(403);
      const json = (await res.json()) as { code?: string; error?: string };
      expect(json.code, `${method} ${endpoint}`).toBe("core.aiAccountsReadOnly");
      expect(json.error).toMatch(/cc-switch|magpie/);
    }
  });

  it("matches cc-switch and magpie against live system configs without exposing secrets", async () => {
    const home = path.join(temp, "home");
    const switchDir = path.join(home, ".cc-switch");
    const codexDir = path.join(home, ".codex");
    const claudeDir = path.join(home, ".claude");
    const magpieDir = path.join(home, ".config", "magpie");
    fs.mkdirSync(switchDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(magpieDir, { recursive: true });

    const dbPath = path.join(switchDir, "cc-switch.db");
    const ccSwitch = new DatabaseSync(dbPath);
    ccSwitch.exec("CREATE TABLE providers(id TEXT, app_type TEXT, name TEXT, settings_config TEXT, is_current INTEGER, PRIMARY KEY(id, app_type))");
    const codexSecret = "relay-codex-very-secret-123";
    const codexConfig = [
      'model = "relay-model"',
      'model_provider = "custom"',
      "[model_providers.custom]",
      'base_url = "https://codex.test/v1"',
      'wire_api = "responses"',
    ].join("\n");
    ccSwitch.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?)").run(
      "relay",
      "codex",
      "Codex relay",
      JSON.stringify({ auth: { OPENAI_API_KEY: codexSecret }, config: codexConfig }),
      1
    );
    ccSwitch.close();

    fs.writeFileSync(path.join(codexDir, "config.toml"), codexConfig);
    fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: codexSecret }));

    fs.writeFileSync(path.join(magpieDir, "gateway.json"), '{"addr":"127.0.0.1:3425"}');
    fs.writeFileSync(
      path.join(magpieDir, "providers.json"),
      JSON.stringify({
        providers: [{ id: "workbuddy", key: "magpie-provider-secret" }],
        groups: [{ id: "coding", members: ["workbuddy/model-a"] }],
      })
    );
    fs.writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "http://localhost:3425/api",
          ANTHROPIC_AUTH_TOKEN: "magpie-client-secret",
          ANTHROPIC_MODEL: "group/coding",
        },
      })
    );

    const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts");
    expect(snapshot.autoSwitchEnabled).toBe(false);
    expect(snapshot.providers.find((g) => g.provider === "codex-app")).toMatchObject({
      effectiveSource: "cc-switch",
      activeAccountId: null,
      accounts: [],
      systemDefaultConnection: { ccSwitchProvider: "Codex relay", model: "relay-model" },
    });
    expect(snapshot.providers.find((g) => g.provider === "claude-sdk")).toMatchObject({
      effectiveSource: "magpie",
      activeAccountId: null,
      accounts: [],
      systemDefaultConnection: {
        magpieRoute: { gatewayOrigin: "http://localhost:3425", route: "group/coding", upstreams: ["workbuddy/model-a"] },
      },
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/relay-codex-very-secret|magpie-client-secret|magpie-provider-secret/);
  });
});
