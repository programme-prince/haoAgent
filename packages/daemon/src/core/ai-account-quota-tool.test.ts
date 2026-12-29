import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AiAccountsSnapshot, AiProviderAccountGroup } from "@haoagent/shared";
import {
  formatAgentQuotaToolOutput,
  sanitizeAiAccountsSnapshot,
} from "./ai-account-quota-tool.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-quota-tool-"));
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

function group(partial: Partial<AiProviderAccountGroup>): AiProviderAccountGroup {
  return {
    provider: "claude-sdk",
    displayName: "Claude Code",
    subtitle: "",
    isolationMode: "env-home",
    activeAccountId: null,
    accounts: [],
    todayTokens: 0,
    ...partial,
  };
}

function emptySnapshot(providers: AiProviderAccountGroup[]): AiAccountsSnapshot {
  return {
    autoSwitchEnabled: false,
    shareCodexHistory: true,
    providers,
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
}

describe("sanitizeAiAccountsSnapshot", () => {
  it("strips homeDir, customApi, providerAccountId and authDetail from accounts", () => {
    const snapshot = emptySnapshot([
      group({
        accounts: [
          {
            id: "acc1",
            provider: "claude-sdk",
            displayName: "主力",
            email: "a@b.com",
            providerAccountId: "secret-acct-id",
            planLabel: "Pro",
            authState: "authenticated",
            authMethod: "oauth",
            authDetail: "token fingerprint xyz",
            homeDir: "C:\\Users\\me\\claude-home",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: null,
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            customApi: {
              baseUrl: "https://relay.example.com",
              apiKeyMask: "sk-***abcd",
              hasApiKey: true,
            },
          },
        ],
      }),
    ]);

    const safe = sanitizeAiAccountsSnapshot(snapshot);
    const json = JSON.stringify(safe);
    expect(json).not.toContain("homeDir");
    expect(json).not.toContain("C:\\Users\\me");
    expect(json).not.toContain("customApi");
    expect(json).not.toContain("sk-***abcd");
    expect(json).not.toContain("relay.example.com");
    expect(json).not.toContain("secret-acct-id");
    expect(json).not.toContain("authDetail");
    expect(json).not.toContain("token fingerprint");
    expect(safe.providers[0].accounts[0].email).toBe("a@b.com");
    expect(safe.providers[0].accounts[0].accountKind).toBe("custom-api");
  });

  it("filters providers when providerFilter is set", () => {
    const snapshot = emptySnapshot([
      group({ provider: "claude-sdk" }),
      group({ provider: "codex-app", displayName: "OpenAI Codex" }),
    ]);
    const safe = sanitizeAiAccountsSnapshot(snapshot, "codex-app");
    expect(safe.providers.map((p) => p.provider)).toEqual(["codex-app"]);
  });
});

describe("formatAgentQuotaToolOutput", () => {
  it("renders ok quota buckets with percent and reset time", () => {
    const snapshot = emptySnapshot([
      group({
        activeAccountId: "acc1",
        accounts: [
          {
            id: "acc1",
            provider: "claude-sdk",
            displayName: "主力",
            email: "a@b.com",
            providerAccountId: null,
            planLabel: "Pro",
            authState: "authenticated",
            authMethod: "oauth",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: {
              status: "ok",
              source: "cli",
              planType: "pro",
              updatedAt: "2026-12-25T09:00:00.000Z",
              buckets: [
                {
                  id: "w5",
                  label: "5h 窗口",
                  window: "5h",
                  usedPercent: 30,
                  remainingPercent: 70,
                  resetsAt: "2026-12-25T12:00:00.000Z",
                },
              ],
            },
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    ]);

    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("AI 账户额度总览");
    expect(out).toContain("`claude-sdk` (Claude Code)");
    expect(out).toContain("「主力」 · a@b.com · Pro");
    expect(out).toContain("5h 窗口：剩余 70%（已用 30%）");
    expect(out).toContain("重置 ");
    expect(out).not.toContain("undefined");
  });

  it("marks custom-api accounts as not supporting quota", () => {
    const snapshot = emptySnapshot([
      group({
        provider: "codex-app",
        displayName: "OpenAI Codex",
        accounts: [
          {
            id: "acc2",
            provider: "codex-app",
            displayName: null,
            email: null,
            providerAccountId: null,
            planLabel: null,
            authState: "authenticated",
            authMethod: "api-key",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: null,
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            accountKind: "custom-api",
          },
        ],
      }),
    ]);

    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("custom-api 中转账户，暂不支持额度查询");
  });

  it("renders quota error message and paused/cooldown flags", () => {
    const snapshot = emptySnapshot([
      group({
        provider: "antigravity",
        displayName: "Antigravity (Google / Gemini)",
        isolationMode: "native-vault",
        accounts: [
          {
            id: "acc3",
            provider: "antigravity",
            displayName: "谷歌号",
            email: "g@gmail.com",
            providerAccountId: null,
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth",
            paused: true,
            cooldownUntil: Date.now() + 60_000,
            cooldownReason: "已达用量上限",
            quota: {
              status: "error",
              source: "api",
              buckets: [],
              error: "quota endpoint 503",
              updatedAt: "2026-12-25T09:00:00.000Z",
            },
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    ]);

    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("查询失败：quota endpoint 503");
    expect(out).toContain("已暂停");
    expect(out).toContain("冷却中（已达用量上限");
  });

  it("shows runtime cooldown info and unauthenticated accounts without quota", () => {
    const snapshot = emptySnapshot([
      group({ provider: "dsh", displayName: "DeepSeek Harness" }),
    ]);
    const out = formatAgentQuotaToolOutput({
      snapshot,
      unavailableRuntimes: {
        "claude-sdk": { reason: "当前网络/地区不可用", kind: "region", untilMs: Date.now() + 300_000 },
      },
    });
    expect(out).toContain("未配置任何账号");
    expect(out).toContain("当前网络/地区不可用");
    expect(out).toContain("运行时冷却中");
  });

  it("renders balance-style buckets with currency and amount", () => {
    const snapshot = emptySnapshot([
      group({
        provider: "dsh",
        displayName: "DeepSeek Harness",
        accounts: [
          {
            id: "acc4",
            provider: "dsh",
            displayName: null,
            email: "d@deepseek.com",
            providerAccountId: null,
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: {
              status: "ok",
              source: "api",
              buckets: [
                {
                  id: "bal",
                  label: "钱包",
                  window: "other",
                  usedPercent: 0,
                  remainingPercent: 0,
                  resetsAt: null,
                  kind: "balance",
                  amount: "12.50",
                  currency: "CNY",
                },
              ],
              updatedAt: "2026-12-25T09:00:00.000Z",
            },
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    ]);

    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("余额 CNY 12.50");
  });

  it("degrades gracefully when nothing is configured and respects provider filter in hint", () => {
    const snapshot = emptySnapshot([
      group({ provider: "opencode", displayName: "OpenCode" }),
    ]);
    const all = formatAgentQuotaToolOutput({ snapshot });
    expect(all).toContain("尚未检测到已配置的 AI 账户");
    expect(all).toContain('provider="<codex-app|claude-sdk|antigravity|opencode|dsh|pi>"');

    const filtered = formatAgentQuotaToolOutput({ snapshot, providerFilter: "opencode" });
    expect(filtered).toContain("`opencode` (OpenCode)");
    expect(filtered).not.toContain("codex-app");
    expect(filtered).toContain("refresh=true");
  });

  it("marks refreshed snapshots and never leaks snapshot-level sensitive keys", () => {
    const snapshot = emptySnapshot([
      group({
        accounts: [
          {
            id: "acc9",
            provider: "claude-sdk",
            displayName: "X",
            email: null,
            providerAccountId: "pid-xyz",
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: null,
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
            homeDir: "/home/secret/dir",
          },
        ],
      }),
    ]);
    const out = formatAgentQuotaToolOutput({ snapshot, refreshed: true });
    expect(out).toContain("已强制刷新");
    expect(out).not.toContain("/home/secret/dir");
    expect(out).not.toContain("pid-xyz");
    expect(out).not.toContain("homeDir");
  });

  it("redacts local paths from CLI quota errors and shows quota freshness", () => {
    const snapshot = emptySnapshot([
      group({
        provider: "antigravity",
        displayName: "Antigravity (Google / Gemini)",
        isolationMode: "native-vault",
        currentNativeAccount: {
          email: "g@gmail.com",
          subject: "sub-secret-123",
          authMethod: "oauth",
          tierLabel: "Pro",
          expiresAt: null,
          matchedAccountId: "pid-zyx",
          quota: {
            status: "error",
            source: "cli",
            buckets: [],
            error:
              "Command failed: C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe usage --output-format json\n" +
              "stderr: failed to read /home/alice/.config/agy/session.json",
            updatedAt: "2026-12-25T09:00:00.000Z",
          },
        },
      }),
    ]);
    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("查询失败");
    expect(out).toContain("查询于 ");
    expect(out).toContain("<path>");
    expect(out).not.toContain("Command failed");
    expect(out).not.toContain("alice");
    expect(out).not.toContain("C:\\Users");
    expect(out).not.toContain("/home/");
    expect(out).not.toContain("sub-secret-123");
    expect(out).not.toContain("pid-zyx");
  });

  it("never renders placeholder percentages for amount buckets without an amount", () => {
    const snapshot = emptySnapshot([
      group({
        provider: "dsh",
        displayName: "DeepSeek Harness",
        accounts: [
          {
            id: "acc5",
            provider: "dsh",
            displayName: null,
            email: "d@deepseek.com",
            providerAccountId: null,
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            quota: {
              status: "ok",
              source: "api",
              buckets: [
                {
                  id: "bal",
                  label: "钱包",
                  window: "other",
                  usedPercent: 0,
                  remainingPercent: 0,
                  resetsAt: null,
                  kind: "balance",
                  amount: null,
                  currency: "CNY",
                },
              ],
              updatedAt: "2026-12-25T09:00:00.000Z",
            },
            lastUsedAt: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    ]);
    const out = formatAgentQuotaToolOutput({ snapshot });
    expect(out).toContain("余额（暂无金额数据）");
    expect(out).not.toContain("剩余 0%");
  });

  it("scopes runtime cooldowns to the selected provider when filtered", () => {
    const snapshot = emptySnapshot([
      group({ provider: "codex-app", displayName: "OpenAI Codex" }),
      group({ provider: "claude-sdk", displayName: "Claude Code" }),
    ]);
    const untilMs = Date.now() + 300_000;
    const all = formatAgentQuotaToolOutput({
      snapshot,
      unavailableRuntimes: {
        "claude-sdk": { reason: "网络不可用", kind: "network", untilMs },
      },
    });
    expect(all).toContain("运行时冷却中");
    expect(all).toContain("网络不可用");

    const filtered = formatAgentQuotaToolOutput({
      snapshot,
      providerFilter: "codex-app",
      unavailableRuntimes: {
        "claude-sdk": { reason: "网络不可用", kind: "network", untilMs },
      },
    });
    expect(filtered).not.toContain("网络不可用");
    expect(filtered).not.toContain("运行时冷却中");
    expect(filtered).not.toContain("其他冷却中的引擎");

    const filteredWithOwnCooldown = formatAgentQuotaToolOutput({
      snapshot,
      providerFilter: "codex-app",
      unavailableRuntimes: {
        "codex-app": { reason: "地区受限", kind: "region", untilMs },
      },
    });
    expect(filteredWithOwnCooldown).toContain("地区受限");
  });
});

// keep temp dir helper referenced for future expansion
void createTempDir;
