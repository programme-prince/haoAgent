import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemonServer } from "../server.js";
import { openDaemonDatabase } from "../db/schema.js";
import {
  AiAccountStore,
  parseClaudeAccountDir,
  parseCodexAuthFile,
  parseDshCredentialsFile,
} from "./ai-account-store.js";
import {
  parseAntigravityUsageJson,
  parseClaudeUsageJson,
  parseCodexUsageJson,
} from "./ai-account-quota.js";
import {
  parseAntigravityCredential,
  type AntigravityCredentialBackend,
  type ParsedAntigravityCredential,
} from "./antigravity-credential-bridge.js";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

class MemoryAntigravityBridge implements AntigravityCredentialBackend {
  current: string | null = null;
  writeCalls = 0;

  async readActive(): Promise<ParsedAntigravityCredential | null> {
    return this.current ? parseAntigravityCredential(this.current) : null;
  }

  async writeActive(
    contents: string,
    expectedCurrentContents?: string | null
  ): Promise<ParsedAntigravityCredential> {
    if (expectedCurrentContents !== undefined && this.current !== expectedCurrentContents) {
      throw new Error("CAS mismatch");
    }
    const parsed = parseAntigravityCredential(contents);
    if (!parsed) throw new Error("invalid credential");
    this.current = contents;
    this.writeCalls += 1;
    return parsed;
  }
}

const tempDirs: string[] = [];
function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-ai-accounts-"));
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

describe("AiAccountStore", () => {
  it("parses Codex JWT auth.json and manages isolated CODEX_HOME accounts", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysCodex = path.join(homeDir, ".codex");
    fs.mkdirSync(path.join(sysCodex, "skills"), { recursive: true });
    fs.writeFileSync(path.join(sysCodex, "config.toml"), 'model = "gpt-5.4"\n', "utf8");

    const idToken1 = makeJwt({
      email: "alice@example.com",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_alice",
        chatgpt_plan_type: "plus",
      },
    });
    const authPath = path.join(sysCodex, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({ tokens: { id_token: idToken1, account_id: "acct_alice" } }),
      "utf8"
    );

    const parsed = parseCodexAuthFile(authPath);
    expect(parsed.authState).toBe("authenticated");
    expect(parsed.email).toBe("alice@example.com");
    expect(parsed.planLabel).toBe("Plus");

    const store = new AiAccountStore({ dataDir, homeDir });
    // Direct credential copying is disabled for Codex to prevent Refresh Token rotation conflicts
    await expect(store.importCurrentAccount("codex-app")).rejects.toThrow(/Refresh Token/);

    // Prepare first isolated Codex account via official OAuth login flow
    const prep1 = store.prepareAccountForLogin("codex-app", { displayName: "个人 Plus" });
    expect(prep1.account).toBeTruthy();
    expect(prep1.env.CODEX_HOME).toBe(prep1.account!.homeDir);
    fs.writeFileSync(
      path.join(prep1.account!.homeDir!, "auth.json"),
      JSON.stringify({ tokens: { id_token: idToken1, account_id: "acct_alice" } }),
      "utf8"
    );
    const acc1 = (await store.finalizeAccountLogin("codex-app", prep1.account!.id))!;
    expect(acc1.email).toBe("alice@example.com");
    expect(acc1.planLabel).toBe("Plus");
    expect(store.getLaunchEnvForRuntime("codex-app")).toEqual({ CODEX_HOME: acc1.homeDir });
    expect(fs.existsSync(path.join(acc1.homeDir!, "config.toml"))).toBe(true);

    // Prepare a second isolated Codex account and simulate its OAuth completion
    const prep2 = store.prepareAccountForLogin("codex-app", { displayName: "工作 Pro" });
    expect(prep2.account).toBeTruthy();
    expect(prep2.env.CODEX_HOME).toBe(prep2.account!.homeDir);

    const idToken2 = makeJwt({
      email: "bob@company.com",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_bob",
        chatgpt_plan_type: "pro",
      },
    });
    fs.writeFileSync(
      path.join(prep2.account!.homeDir!, "auth.json"),
      JSON.stringify({ tokens: { id_token: idToken2, account_id: "acct_bob" } }),
      "utf8"
    );
    const finalized2 = await store.finalizeAccountLogin("codex-app", prep2.account!.id);
    expect(finalized2?.email).toBe("bob@company.com");
    expect(finalized2?.planLabel).toBe("Pro");
    expect(store.getLaunchEnvForRuntime("codex-app")).toEqual({ CODEX_HOME: prep2.account!.homeDir });

    // Switch back to first account, then to system default
    await store.selectAccount("codex-app", acc1.id);
    expect(store.getLaunchEnvForRuntime("codex-app")).toEqual({ CODEX_HOME: acc1.homeDir });

    await store.selectAccount("codex-app", null);
    expect(store.getLaunchEnvForRuntime("codex-app")).toBeUndefined();
  });

  it("recognizes Codex desktop requires_openai_auth wrapper as official and switches cleanly with custom-api", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysCodex = path.join(homeDir, ".codex");
    fs.mkdirSync(sysCodex, { recursive: true });
    fs.writeFileSync(
      path.join(sysCodex, "config.toml"),
      [
        'model_provider = "custom"',
        'model = "gpt-6.2-sol"',
        "[model_providers.custom]",
        'name = "OpenAI"',
        "requires_openai_auth = true",
        "supports_websockets = true",
        'wire_api = "responses"',
      ].join("\n"),
      "utf8"
    );
    const idToken = makeJwt({
      email: "official@example.com",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_official",
        chatgpt_plan_type: "plus",
      },
    });
    const sysAuthPath = path.join(sysCodex, "auth.json");
    fs.writeFileSync(
      sysAuthPath,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { id_token: idToken, account_id: "acct_official" },
      }),
      "utf8"
    );

    const parsedOfficial = parseCodexAuthFile(sysAuthPath);
    expect(parsedOfficial).toMatchObject({
      authState: "authenticated",
      email: "official@example.com",
      planLabel: "Plus",
      authMethod: "chatgpt-oauth",
    });

    const quotaSnapshot = {
      status: "ok" as const,
      source: "api" as const,
      updatedAt: new Date().toISOString(),
      buckets: [{ id: "codex-5h", label: "5h 限额", window: "5h" as const, usedPercent: 18, remainingPercent: 82, resetsAt: null }],
    };
    const store = new AiAccountStore({
      dataDir,
      homeDir,
      quotaFetcher: {
        fetchCodex: async () => quotaSnapshot,
        fetchClaude: async () => quotaSnapshot,
        fetchAntigravity: async () => quotaSnapshot,
        fetchDsh: async () => quotaSnapshot,
      },
    });
    await store.refreshQuota("codex-app", { force: true });

    const customAcc = await store.upsertCustomApiAccount("codex-app", {
      displayName: "第三方中转",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-relay-secret-4321",
      defaultModel: "gpt-5",
      codexWireApi: "responses",
      selectAfterSave: false,
    });

    // Direct parseCodexAuthFile on managed custom-api directory still reports custom provider
    const parsedCustom = parseCodexAuthFile(path.join(customAcc.homeDir!, "auth.json"));
    expect(parsedCustom).toMatchObject({
      authState: "configured",
      planLabel: "自定义接口",
      authMethod: "custom-provider",
      detail: "自定义供应商（haoagent_custom · relay.example.com）",
    });

    // Creating with explicit selectAfterSave: false must keep system default active
    expect(store.getActiveAccount("codex-app")).toBeNull();
    expect(store.getLaunchEnvForRuntime("codex-app")).toBeUndefined();
    expect(store.getCachedQuota("codex-app")).toEqual(quotaSnapshot);

    // Switch system default (official) -> custom-api -> system default
    await store.selectAccount("codex-app", customAcc.id);
    expect(store.getActiveAccount("codex-app")?.id).toBe(customAcc.id);
    expect(store.getLaunchEnvForRuntime("codex-app")).toEqual({
      CODEX_HOME: customAcc.homeDir,
      OPENAI_API_KEY: "sk-relay-secret-4321",
      OPENAI_BASE_URL: "https://relay.example.com/v1",
    });
    // Must not leak system default official quota while custom-api is active
    expect(store.getCachedQuota("codex-app")).toBeNull();

    const snapCustomActive = await store.getSnapshot();
    const codexCustomGroup = snapCustomActive.providers.find((p) => p.provider === "codex-app")!;
    expect(codexCustomGroup.activeAccountId).toBe(customAcc.id);
    expect(codexCustomGroup.systemDefaultStatus).toMatchObject({
      authState: "authenticated",
      email: "official@example.com",
      planLabel: "Plus",
      authMethod: "chatgpt-oauth",
      quota: quotaSnapshot,
    });
    expect(codexCustomGroup.accounts[0]).toMatchObject({
      id: customAcc.id,
      accountKind: "custom-api",
      authState: "configured",
      planLabel: "自定义接口",
    });

    await store.selectAccount("codex-app", null);
    expect(store.getActiveAccount("codex-app")).toBeNull();
    expect(store.getLaunchEnvForRuntime("codex-app")).toBeUndefined();
    expect(store.getCachedQuota("codex-app")).toEqual(quotaSnapshot);
  });

  it("removes only the cancelled account directory and keeps sibling accounts intact", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const store = new AiAccountStore({ dataDir, homeDir });

    // A signed-in opencode account whose directory must survive a later cancelled login.
    const kept = store.prepareAccountForLogin("opencode", { displayName: "已登录账号" });
    fs.writeFileSync(
      path.join(kept.account!.homeDir!, "data", "opencode", "auth.json"),
      JSON.stringify({ anthropic: { type: "api", key: "sk-keep" } }),
      "utf8"
    );
    expect(store.finalizeAccountLogin("opencode", kept.account!.id)).toBeTruthy();
    const keptAuthPath = path.join(kept.account!.homeDir!, "data", "opencode", "auth.json");
    expect(fs.existsSync(keptAuthPath)).toBe(true);

    // Cancelling a brand-new login must delete only that stub, never the shared provider root.
    const stub = store.prepareAccountForLogin("opencode", { displayName: "未完成账号" });
    const stubDir = stub.account!.homeDir!;
    expect(fs.existsSync(stubDir)).toBe(true);

    store.cleanupCancelledStub("opencode", stub.account!.id);

    expect(fs.existsSync(stubDir)).toBe(false);
    expect(fs.existsSync(keptAuthPath)).toBe(true);
    expect(store.getActiveAccount("opencode")?.id).toBe(kept.account!.id);

    // Reload from disk (no native credential probe) to confirm only the stub was dropped.
    const reloaded = new AiAccountStore({ dataDir, homeDir });
    expect(reloaded.getActiveAccount("opencode")?.id).toBe(kept.account!.id);
    expect(fs.existsSync(keptAuthPath)).toBe(true);
  });

  it("parses Claude credentials and supports isolated CLAUDE_CONFIG_DIR import & auto-switch", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysClaude = path.join(homeDir, ".claude");
    fs.mkdirSync(sysClaude, { recursive: true });
    fs.writeFileSync(
      path.join(sysClaude, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok_1", subscriptionType: "max" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "claude1@example.com", accountUuid: "uuid_1" } }),
      "utf8"
    );

    const parsedSys = parseClaudeAccountDir(sysClaude, homeDir);
    expect(parsedSys.authState).toBe("authenticated");
    expect(parsedSys.email).toBe("claude1@example.com");
    expect(parsedSys.planLabel).toBe("Max");

    let clock = 1_700_000_000_000;
    const store = new AiAccountStore({ dataDir, homeDir, now: () => clock });
    // Direct credential copying is disabled for Claude (matching Orca) to prevent Refresh Token reuse
    await expect(store.importCurrentAccount("claude-sdk")).rejects.toThrow(/Refresh Token/);

    const prep1 = store.prepareAccountForLogin("claude-sdk", { displayName: "主力 Claude" });
    fs.writeFileSync(
      path.join(prep1.account!.homeDir!, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok_1", subscriptionType: "max" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(prep1.account!.homeDir!, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "claude1@example.com", accountUuid: "uuid_1" } }),
      "utf8"
    );
    const acc1 = (await store.finalizeAccountLogin("claude-sdk", prep1.account!.id))!;

    // Add a second Claude account
    const prep2 = store.prepareAccountForLogin("claude-sdk", { displayName: "备用 Claude" });
    fs.writeFileSync(
      path.join(prep2.account!.homeDir!, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "tok_2", subscriptionType: "pro" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(prep2.account!.homeDir!, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "claude2@example.com", accountUuid: "uuid_2" } }),
      "utf8"
    );
    const acc2 = (await store.finalizeAccountLogin("claude-sdk", prep2.account!.id))!;

    // Select acc1 and enable auto-switch
    await store.selectAccount("claude-sdk", acc1.id);
    store.updateSettings({ autoSwitchEnabled: true });

    // Trigger failover on acc1 -> should switch to acc2
    const fo1 = await store.failoverAccount("claude-sdk", "HTTP 429", 10 * 60_000);
    expect(fo1.switched).toBe(true);
    expect(fo1.toAccountId).toBe(acc2.id);
    expect(store.getLaunchEnvForRuntime("claude-sdk")).toEqual({ CLAUDE_CONFIG_DIR: acc2.homeDir });

    // Remove system default creds so failover reports cooling down
    fs.rmSync(path.join(sysClaude, ".credentials.json"));
    fs.rmSync(path.join(homeDir, ".claude.json"));
    const fo2 = await store.failoverAccount("claude-sdk", "HTTP 429", 10 * 60_000);
    expect(fo2.switched).toBe(false);
    expect(fo2.reason).toBe("all_cooling_down");

    // Advance clock past cooldown -> acc1 is eligible again!
    clock += 11 * 60_000;
    const fo3 = await store.failoverAccount("claude-sdk", "HTTP 429", 10 * 60_000);
    expect(fo3.switched).toBe(true);
    expect(fo3.toAccountId).toBe(acc1.id);
  });

  it("saves, deduplicates, switches, and restores Antigravity Google accounts via native vault", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const bridge = new MemoryAntigravityBridge();

    const credA = JSON.stringify({
      unified: true,
      auth_method: "oauth-personal",
      id_token_email: "userA@gmail.com",
      tier_display_name: "Google AI Pro",
      id_token: makeJwt({ sub: "sub_a", email: "userA@gmail.com" }),
      token: { access_token: "access_a", refresh_token: "refresh_a" },
    });
    const credB = JSON.stringify({
      unified: true,
      auth_method: "oauth-personal",
      id_token_email: "userB@gmail.com",
      tier_display_name: "Standard",
      id_token: makeJwt({ sub: "sub_b", email: "userB@gmail.com" }),
      token: { access_token: "access_b", refresh_token: "refresh_b" },
    });

    bridge.current = credA;
    const store = new AiAccountStore({ dataDir, homeDir, antigravityBridge: bridge });

    const savedA = await store.importCurrentAccount("antigravity");
    expect(savedA.email).toBe("userA@gmail.com");
    expect(savedA.planLabel).toBe("Google AI Pro");

    // Re-importing same Google account deduplicates instead of creating duplicate row
    const savedAAgain = await store.importCurrentAccount("antigravity");
    expect(savedAAgain.id).toBe(savedA.id);

    // User logs into account B in agy and clicks save
    bridge.current = credB;
    const savedB = await store.importCurrentAccount("antigravity");
    expect(savedB.email).toBe("userB@gmail.com");
    expect(savedB.id).not.toBe(savedA.id);

    // Switching back to A writes A's snapshot back into the native credential store
    // First simulate agy refreshing account B's token before switching to A -> must be preserved in vault!
    const credBRefreshed = JSON.stringify({
      unified: true,
      auth_method: "oauth-personal",
      id_token_email: "userB@gmail.com",
      tier_display_name: "Standard",
      id_token: makeJwt({ sub: "sub_b", email: "userB@gmail.com" }),
      token: { access_token: "access_b_fresh", refresh_token: "refresh_b" },
    });
    bridge.current = credBRefreshed;

    // Active running session guard blocks manual switch while a turn is running
    store.setActiveRuntimeChecker((provider) => provider === "antigravity");
    await expect(store.selectAccount("antigravity", savedA.id)).rejects.toThrow(/正在执行的 Antigravity 会话/);
    store.setActiveRuntimeChecker(undefined);

    await store.selectAccount("antigravity", savedA.id);
    expect(bridge.current).toBe(credA);
    expect(bridge.writeCalls).toBe(1);

    // Switching back to B must restore B's *refreshed* token (reconciled before leaving B!)
    await store.selectAccount("antigravity", savedB.id);
    expect(bridge.current).toBe(credBRefreshed);
    expect(bridge.writeCalls).toBe(2);

    // Switch back to A, then test drift restore
    await store.selectAccount("antigravity", savedA.id);
    expect(bridge.current).toBe(credA);
    expect(bridge.writeCalls).toBe(3);

    // If native credential drifted to B externally, ensureActiveAccountReady restores A
    bridge.current = credBRefreshed;
    await store.ensureActiveAccountReady("antigravity");
    expect(bridge.current).toBe(credA);
    expect(bridge.writeCalls).toBe(4);

    // Auto-switch failover on Antigravity writes B's refreshed token to native store!
    store.updateSettings({ autoSwitchEnabled: true });
    const fo = await store.failoverAccount("antigravity", "RESOURCE_EXHAUSTED", 5 * 60_000);
    expect(fo.switched).toBe(true);
    expect(fo.toAccountId).toBe(savedB.id);
    expect(bridge.current).toBe(credBRefreshed);
  });

  it("exposes /api/v1/ai-accounts CRUD, selection, reorder, and settings endpoints", async () => {
    const root = createTempDir();
    const bridge = new MemoryAntigravityBridge();
    const credA = JSON.stringify({
      unified: false,
      auth_method: "consumer",
      id_token_email: "first@gmail.com",
      token: { access_token: "a1", refresh_token: "r1" },
    });
    const credB = JSON.stringify({
      unified: false,
      auth_method: "consumer",
      id_token_email: "second@gmail.com",
      token: { access_token: "a2", refresh_token: "r2" },
    });
    bridge.current = credA;

    const daemon = await startDaemonServer({
      port: 0,
      dataDir: root,
      dbPath: ":memory:",
      seedDefaults: false,
      startAutomationScheduler: false,
      antigravityBridge: bridge,
    });

    try {
      // 1. GET initial snapshot shows live native account
      const initial = await (await fetch(`${daemon.baseUrl}/api/v1/ai-accounts`)).json();
      expect(initial.autoSwitchEnabled).toBe(false);
      const agyInitial = initial.providers.find((p: { provider: string }) => p.provider === "antigravity");
      expect(agyInitial.currentNativeAccount.email).toBe("first@gmail.com");

      // 2. Import account A
      const impA = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/import-current`, { method: "POST" })
      ).json();
      expect(impA.account.email).toBe("first@gmail.com");

      // 3. Switch native to B and import account B
      bridge.current = credB;
      const impB = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/import-current`, { method: "POST" })
      ).json();
      expect(impB.account.email).toBe("second@gmail.com");

      // 4. Rename account B & toggle pause
      const patched = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/${impB.account.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ displayName: "备用 Google", paused: true }),
        })
      ).json();
      expect(patched.account.displayName).toBe("备用 Google");
      expect(patched.account.paused).toBe(true);

      // 5. Reorder accounts (B before A)
      const reordered = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/reorder`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountIds: [impB.account.id, impA.account.id] }),
        })
      ).json();
      const agyReordered = reordered.providers.find((p: { provider: string }) => p.provider === "antigravity");
      expect(agyReordered.accounts.map((a: { id: string }) => a.id)).toEqual([impB.account.id, impA.account.id]);

      // 6. Select account A -> writes credA back to bridge
      await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/select`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: impA.account.id }),
      });
      expect(bridge.current).toBe(credA);

      // 7. Enable auto-switch setting
      const updatedSettings = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/settings`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ autoSwitchEnabled: true }),
        })
      ).json();
      expect(updatedSettings.autoSwitchEnabled).toBe(true);

      // 8. Delete account B
      const del = await (
        await fetch(`${daemon.baseUrl}/api/v1/ai-accounts/antigravity/${impB.account.id}`, {
          method: "DELETE",
        })
      ).json();
      expect(del.deleted).toBe(true);
      const agyAfter = del.snapshot.providers.find((p: { provider: string }) => p.provider === "antigravity");
      expect(agyAfter.accounts).toHaveLength(1);
    } finally {
      await daemon.close();
    }
  });

  it("parses official Antigravity, Codex, and Claude quota payloads and caches TTL", async () => {
    // 1. Antigravity official `agy usage --output-format json`
    const agySample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.705, reset_time: "2026-12-27T10:24:53Z" },
                { id: "gemini-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.43, reset_time: "2026-12-21T06:31:01Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-27T02:45:20Z" },
                { id: "3p-5h", name: "Five Hour", window: "5h", remaining_fraction: 1 },
              ],
            },
          ],
        },
      },
    });
    const agyQuota = parseAntigravityUsageJson(agySample, "2026-12-21T03:00:00.000Z");
    expect(agyQuota?.status).toBe("ok");
    expect(agyQuota?.buckets.map((b) => [b.label, b.usedPercent, b.remainingPercent])).toEqual([
      ["Gemini 5h", 57, 43],
      ["Gemini 周", 30, 70.5],
      ["Claude / GPT 5h", 0, 100],
      ["Claude / GPT 周", 50, 50],
    ]);

    // 2. Codex wham/usage payload
    const codexQuota = parseCodexUsageJson(
      {
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 35, limit_window_seconds: 18000, reset_at: 1797840000 },
          secondary_window: { used_percent: 12, limit_window_seconds: 604800, reset_at: 1798358400 },
        },
      },
      "api",
      "2026-12-21T03:00:00.000Z"
    );
    expect(codexQuota.status).toBe("ok");
    expect(codexQuota.planType).toBe("plus");
    expect(codexQuota.buckets.map((b) => [b.label, b.usedPercent])).toEqual([
      ["5h 限额", 35],
      ["周限额", 12],
    ]);

    // 3. Claude oauth/usage payload
    const claudeQuota = parseClaudeUsageJson(
      {
        five_hour: { utilization: 62, resets_at: "2026-12-21T08:00:00Z" },
        seven_day: { utilization: 24, resets_at: "2026-12-28T00:00:00Z" },
      },
      "2026-12-21T03:00:00.000Z"
    );
    expect(claudeQuota.status).toBe("ok");
    expect(claudeQuota.buckets.map((b) => [b.label, b.usedPercent, b.remainingPercent])).toEqual([
      ["5h 限额", 62, 38],
      ["周限额", 24, 76],
    ]);

    // 4. Quota TTL caching in AiAccountStore
    const root = createTempDir();
    const bridge = new MemoryAntigravityBridge();
    bridge.current = JSON.stringify({
      unified: false,
      auth_method: "consumer",
      id_token_email: "quota@gmail.com",
      token: { access_token: "a", refresh_token: "r" },
    });
    let fetchCount = 0;
    let clock = Date.parse("2026-12-21T03:00:00.000Z");
    const store = new AiAccountStore({
      dataDir: root,
      homeDir: path.join(root, "home"),
      antigravityBridge: bridge,
      now: () => clock,
      quotaFetcher: {
        fetchAntigravity: async () => {
          fetchCount++;
          return agyQuota!;
        },
        fetchCodex: async () => codexQuota,
        fetchClaude: async () => claudeQuota,
      },
    });

    const snap1 = await store.refreshQuota("antigravity", { force: false });
    expect(fetchCount).toBe(1);
    expect(snap1.providers.find((p) => p.provider === "antigravity")?.currentNativeAccount?.quota?.buckets).toHaveLength(4);

    // Within 2-min TTL: non-force refresh uses cache
    clock += 30_000;
    await store.refreshQuota("antigravity", { force: false });
    expect(fetchCount).toBe(1);

    // Force refresh bypasses TTL
    await store.refreshQuota("antigravity", { force: true });
    expect(fetchCount).toBe(2);

    // Failure cooldown: non-ok responses are also cached for 2 minutes on non-force refreshes
    let failFetchCount = 0;
    let failClock = Date.parse("2026-12-21T04:00:00.000Z");
    const failStore = new AiAccountStore({
      dataDir: createTempDir(),
      homeDir: path.join(root, "home-fail"),
      antigravityBridge: bridge,
      now: () => failClock,
      quotaFetcher: {
        fetchAntigravity: async () => {
          failFetchCount++;
          return {
            status: "error",
            source: "cli",
            buckets: [],
            error: "network timeout",
            updatedAt: new Date(failClock).toISOString(),
          };
        },
        fetchCodex: async () => codexQuota,
        fetchClaude: async () => claudeQuota,
      },
    });

    const failSnap1 = await failStore.refreshQuota("antigravity", { force: false });
    expect(failFetchCount).toBe(1);
    expect(failSnap1.providers.find((p) => p.provider === "antigravity")?.currentNativeAccount?.quota?.status).toBe("error");

    // Within 2-min failure cooldown: non-force refresh does not retry
    failClock += 30_000;
    await failStore.refreshQuota("antigravity", { force: false });
    expect(failFetchCount).toBe(1);

    // Force refresh bypasses failure cooldown
    await failStore.refreshQuota("antigravity", { force: true });
    expect(failFetchCount).toBe(2);

    // After 2-min failure cooldown expires: non-force refresh retries
    failClock += 2 * 60_000;
    await failStore.refreshQuota("antigravity", { force: false });
    expect(failFetchCount).toBe(3);
  });

  it("reports today's token totals per runtime from token_usage", async () => {
    const root = createTempDir();
    const db = openDaemonDatabase(":memory:");
    // Local noon keeps the "today" boundary away from a UTC/local midnight mismatch.
    const now = new Date(2026, 11, 21, 12, 0, 0);
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const insert = db.prepare(
      `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, cache_write, reported_cost_usd, at)
       VALUES (?, ?, 'ch1', 'bot1', ?, 'm', ?, ?, NULL, NULL, NULL, ?)`
    );
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
    insert.run("m1", "e1", "claude-sdk", 1_000, 500, at(0));
    insert.run("m1", "e2", "claude-sdk", 2_000, 300, at(-3_600_000));
    insert.run("m2", "e1", "antigravity", 700, 300, at(-60_000));
    // Yesterday must not count.
    insert.run("m3", "e1", "claude-sdk", 999_999, 999_999, new Date(startOfToday.getTime() - 1).toISOString());

    const store = new AiAccountStore({
      dataDir: root,
      homeDir: path.join(root, "home"),
      db,
      now: () => now.getTime(),
    });
    const snapshot = await store.getSnapshot();
    const tokens = (provider: string) =>
      snapshot.providers.find((p) => p.provider === provider)?.todayTokens;

    expect(tokens("claude-sdk")).toBe(3_800);
    expect(tokens("antigravity")).toBe(1_000);
    expect(tokens("codex-app")).toBe(0);
    expect(tokens("opencode")).toBe(0);
  });

  it("reads OpenCode v2 SQLite OAuth credentials for system default and isolated accounts", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysOpenCodeDir = path.join(homeDir, ".local", "share", "opencode");
    fs.mkdirSync(sysOpenCodeDir, { recursive: true });
    fs.writeFileSync(path.join(sysOpenCodeDir, "auth.json"), "{}", "utf8");

    const seedOpenCodeDb = (
      dbPath: string,
      rows: Array<{ id: string; integrationId: string; label: string; value: unknown; active: number | null }>
    ) => {
      const ocDb = new DatabaseSync(dbPath);
      try {
        ocDb.exec(`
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
        const stmt = ocDb.prepare(
          `INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        rows.forEach((r, idx) => {
          stmt.run(r.id, r.integrationId, r.label, JSON.stringify(r.value), r.active, 1000 + idx, 1000 + idx);
        });
      } finally {
        ocDb.close();
      }
    };

    seedOpenCodeDb(path.join(sysOpenCodeDir, "opencode.db"), [
      {
        id: "cred_old",
        integrationId: "qingyangwanxi",
        label: "API key",
        value: { type: "key", key: "sk-old" },
        active: null,
      },
      {
        id: "cred_oauth",
        integrationId: "opencode",
        label: "gh-user@example.com",
        value: {
          type: "oauth",
          access: "st_sys",
          refresh: "rt_sys",
          metadata: { email: "gh-user@example.com", accountID: "user_sys" },
        },
        active: 1,
      },
    ]);

    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const snapshot = await store.getSnapshot();
    const opencodeGroup = snapshot.providers.find((p) => p.provider === "opencode")!;
    expect(opencodeGroup.systemDefaultStatus).toEqual({
      authState: "authenticated",
      email: "gh-user@example.com",
      planLabel: "1 项凭证",
      authMethod: "opencode-oauth",
      detail: "已登录（gh-user@example.com）",
    });

    await expect(store.importCurrentAccount("opencode")).rejects.toThrow("Refresh Token");

    // Managed isolated OpenCode account logging in via OpenCode v2 opencode.db
    const prep = store.prepareAccountForLogin("opencode", { displayName: "OpenCode 工作号" });
    seedOpenCodeDb(path.join(prep.account!.homeDir!, "data", "opencode", "opencode.db"), [
      {
        id: "cred_iso",
        integrationId: "opencode",
        label: "work@example.com",
        value: {
          type: "oauth",
          access: "st_work",
          refresh: "rt_work",
          metadata: { email: "work@example.com", accountID: "user_work" },
        },
        active: 1,
      },
    ]);
    const finalized = (await store.finalizeAccountLogin("opencode", prep.account!.id))!;
    expect(finalized.authState).toBe("authenticated");
    expect(finalized.email).toBe("work@example.com");
    expect(finalized.providerAccountId).toBe("user_work");
    expect(finalized.authMethod).toBe("opencode-oauth");
    expect(finalized.authDetail).toBe("已登录（work@example.com）");
  });
  it("surfaces DeepSeek Harness as an AI account provider with isolated DSH_HOME import and switching", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysDsh = path.join(homeDir, ".dsh");
    fs.mkdirSync(path.join(sysDsh, "profiles", "acp"), { recursive: true });
    fs.writeFileSync(path.join(sysDsh, "profiles", "acp", "package.json"), "{}", "utf8");
    const credPath = path.join(sysDsh, ".credentials.yaml");
    fs.writeFileSync(
      credPath,
      [
        "version: 1",
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        "      token: test-deepseek-token-123456",
        "      issuer: https://platform.deepseek.com",
        "  other-provider:",
        "    kind: grant",
        "    payload:",
        "      key: other-key",
        "",
      ].join("\n"),
      "utf8"
    );

    const parsed = parseDshCredentialsFile(credPath);
    expect(parsed.authState).toBe("authenticated");
    expect(parsed.authDetail).toBe("DeepSeek 账号已登录");
    expect(parsed.providerAccountId).toBeTruthy();

    const store = new AiAccountStore({ dataDir, homeDir, env: {} });
    const snapshot = await store.getSnapshot();
    const group = snapshot.providers.find((p) => p.provider === "dsh")!;
    expect(group.displayName).toBe("DeepSeek Harness");
    expect(group.supportsImportCurrent).toBe(true);
    expect(group.supportsCustomApi).toBe(false);
    expect(group.systemDefaultStatus).toMatchObject({
      authState: "authenticated",
      detail: "DeepSeek 账号已登录",
    });

    expect(() => store.prepareAccountForLogin("dsh")).toThrow(/不支持在 haoAgent 内直接登录/);

    const imported = await store.importCurrentAccount("dsh");
    expect(imported.authState).toBe("authenticated");
    expect(imported.homeDir).toBeTruthy();
    expect(fs.readFileSync(path.join(imported.homeDir!, ".credentials.yaml"), "utf8")).toContain("test-deepseek-token-123456");
    expect(fs.existsSync(path.join(imported.homeDir!, "profiles", "acp", "package.json"))).toBe(true);
    expect(store.getLaunchEnvForRuntime("dsh")).toEqual({ DSH_HOME: imported.homeDir });

    // Importing the same system credentials again reuses the existing managed account.
    const again = await store.importCurrentAccount("dsh");
    expect(again.id).toBe(imported.id);

    await store.selectAccount("dsh", null);
    expect(store.getLaunchEnvForRuntime("dsh")).toBeUndefined();
    await store.selectAccount("dsh", imported.id);
    expect(store.getLaunchEnvForRuntime("dsh")).toEqual({ DSH_HOME: imported.homeDir });
  });

  it("fetches DeepSeek Harness profile and wallet balance for system default and managed accounts", async () => {
    const root = createTempDir();
    const homeDir = path.join(root, "home");
    const dataDir = path.join(root, "data");
    const sysDsh = path.join(homeDir, ".dsh");
    fs.mkdirSync(path.join(sysDsh, "profiles", "acp"), { recursive: true });
    fs.writeFileSync(path.join(sysDsh, "profiles", "acp", "package.json"), "{}", "utf8");
    const fakeToken = ["managed", "dsh", "grant"].join("-");
    fs.writeFileSync(
      path.join(sysDsh, ".credentials.yaml"),
      [
        "version: 1",
        "records:",
        "  deepseek-account-platform/default:",
        "    kind: grant",
        "    payload:",
        "      version: 1",
        "      token: " + fakeToken,
        "      issuer: https://platform.deepseek.com",
        "",
      ].join("\n"),
      "utf8"
    );

    let clock = Date.parse("2026-12-24T13:10:00.000Z");
    const fetchedHomes: string[] = [];
    const emptyQuota = {
      status: "unavailable" as const,
      source: "api" as const,
      buckets: [],
      error: "n/a",
      updatedAt: new Date(clock).toISOString(),
    };
    const dshResult = () => ({
      profile: {
        id: "a4ceb19c-5765-4f87-bf68-80b1ef54f867",
        name: "HAOoooooo",
        email: "huan********2003@163.com",
        avatarUrl: "https://static.deepseek.com/user-avatar/x.png",
      },
      quota: {
        status: "ok" as const,
        source: "api" as const,
        buckets: [
          {
            id: "dsh-balance-cny",
            label: "充值余额",
            window: "other" as const,
            usedPercent: 0,
            remainingPercent: 0,
            resetsAt: null,
            kind: "balance" as const,
            amount: "66.3408618500000000",
            currency: "CNY",
          },
          {
            id: "dsh-bonus-cny",
            label: "赠金",
            window: "other" as const,
            usedPercent: 0,
            remainingPercent: 0,
            resetsAt: null,
            kind: "bonus" as const,
            amount: "0",
            currency: "CNY",
          },
        ],
        updatedAt: new Date(clock).toISOString(),
      },
    });
    const store = new AiAccountStore({
      dataDir,
      homeDir,
      env: {},
      now: () => clock,
      quotaFetcher: {
        fetchAntigravity: async () => emptyQuota,
        fetchCodex: async () => emptyQuota,
        fetchClaude: async () => emptyQuota,
        fetchDsh: async (dshHomeDir) => {
          fetchedHomes.push(dshHomeDir);
          return dshResult();
        },
      },
    });

    const snap1 = await store.refreshQuota("dsh", { force: true });
    const dsh1 = snap1.providers.find((p) => p.provider === "dsh")!;
    expect(dsh1.systemDefaultStatus).toMatchObject({
      authState: "authenticated",
      displayName: "HAOoooooo",
      email: "huan********2003@163.com",
    });
    expect(dsh1.systemDefaultStatus?.quota?.buckets[0]).toMatchObject({
      kind: "balance",
      amount: "66.3408618500000000",
      currency: "CNY",
    });
    expect(fetchedHomes).toContain(sysDsh);
    const persisted = fs.readFileSync(path.join(dataDir, "ai-accounts", "state.json"), "utf8");
    expect(persisted).toContain("HAOoooooo");
    expect(persisted).not.toContain(fakeToken);

    // Within the 2-minute TTL the cached profile/balance is reused.
    clock += 30_000;
    const callsBefore = fetchedHomes.length;
    await store.refreshQuota("dsh", { force: false });
    expect(fetchedHomes.length).toBe(callsBefore);

    const imported = await store.importCurrentAccount("dsh");
    expect(imported.displayName).toBeNull();
    const snap2 = await store.refreshQuota("dsh", { force: true, accountId: imported.id });
    const managed = snap2.providers
      .find((p) => p.provider === "dsh")!
      .accounts.find((a) => a.id === imported.id)!;
    expect(managed.displayName).toBe("HAOoooooo");
    expect(managed.email).toBe("huan********2003@163.com");
    expect(managed.providerAccountId).toBe("a4ceb19c-5765-4f87-bf68-80b1ef54f867");
    expect(managed.quota?.status).toBe("ok");
  });
});