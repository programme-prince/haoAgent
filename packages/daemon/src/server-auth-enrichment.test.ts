import { describe, expect, it } from "vitest";
import type { AiAccountsSnapshot, RuntimeHealthInfo } from "@haoagent/shared";
import { enrichRuntimeHealthWithAccounts } from "./server.js";

function makeSnapshot(providers: AiAccountsSnapshot["providers"]): AiAccountsSnapshot {
  return {
    autoSwitchEnabled: false,
    shareCodexHistory: true,
    providers,
    updatedAt: "2026-12-21T00:00:00.000Z",
  };
}

describe("enrichRuntimeHealthWithAccounts", () => {
  it("shows active account email in Antigravity CLI authLabel", () => {
    const runtimes: RuntimeHealthInfo[] = [
      { type: "antigravity", available: true, authStatus: "unknown" },
    ];
    const snapshot = makeSnapshot([
      {
        provider: "antigravity",
        displayName: "Antigravity (Google / Gemini)",
        subtitle: "",
        isolationMode: "native-vault",
        activeAccountId: "acc-1",
        currentNativeAccount: {
          email: "user@gmail.com",
          subject: "sub-1",
          authMethod: "oauth-personal",
          tierLabel: null,
          expiresAt: null,
          matchedAccountId: "acc-1",
        },
        accounts: [
          {
            id: "acc-1",
            provider: "antigravity",
            displayName: null,
            email: "user@gmail.com",
            providerAccountId: "sub-1",
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth-personal",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-21T00:00:00.000Z",
          },
        ],
        todayTokens: 0,
        supportsDeviceLogin: false,
        supportsTerminalLogin: true,
      },
    ]);

    const [agy] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(agy.authStatus).toBe("authenticated");
    expect(agy.authLabel).toBe("已登录（user@gmail.com）");
    expect(agy.authDetail).toBe("官方账号已登录（user@gmail.com）");
  });

  it("prefers custom displayName when matched account has one, and keeps email in authDetail", () => {
    const runtimes: RuntimeHealthInfo[] = [
      { type: "antigravity", available: true, authStatus: "unknown" },
    ];
    const snapshot = makeSnapshot([
      {
        provider: "antigravity",
        displayName: "Antigravity (Google / Gemini)",
        subtitle: "",
        isolationMode: "native-vault",
        activeAccountId: "acc-1",
        currentNativeAccount: {
          email: "work@gmail.com",
          subject: "sub-1",
          authMethod: "oauth-personal",
          tierLabel: null,
          expiresAt: null,
          matchedAccountId: "acc-1",
        },
        accounts: [
          {
            id: "acc-1",
            provider: "antigravity",
            displayName: "工作号",
            email: "work@gmail.com",
            providerAccountId: "sub-1",
            planLabel: null,
            authState: "authenticated",
            authMethod: "oauth-personal",
            paused: false,
            cooldownUntil: null,
            cooldownReason: null,
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-21T00:00:00.000Z",
          },
        ],
        todayTokens: 0,
        supportsDeviceLogin: false,
        supportsTerminalLogin: true,
      },
    ]);

    const [agy] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(agy.authLabel).toBe("已登录（工作号）");
    expect(agy.authDetail).toBe("官方账号已登录（工作号 · work@gmail.com）");
  });

  it("enriches authenticated env-home runtimes without overriding configured custom API badges", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authDetail: "官方账号已登录",
      },
      {
        type: "claude-sdk",
        available: true,
        authStatus: "configured",
        authLabel: "自定义接口",
        authDetail: "第三方接口（127.0.0.1:3425），非官方账号",
      },
    ];
    const snapshot = makeSnapshot([
      {
        provider: "codex-app",
        displayName: "OpenAI Codex",
        subtitle: "",
        isolationMode: "env-home",
        activeAccountId: null,
        systemDefaultStatus: {
          authState: "authenticated",
          email: "codex@example.com",
          planLabel: "Plus",
          authMethod: "oauth",
          detail: "官方账号已登录",
        },
        accounts: [],
        todayTokens: 0,
        supportsDeviceLogin: true,
        supportsTerminalLogin: true,
      },
    ]);

    const [codex, claude] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(codex.authLabel).toBe("已登录（codex@example.com）");
    expect(claude.authLabel).toBe("自定义接口");
  });

  it("strips trailing punctuation when falling back to email inside authDetail", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authDetail: "官方账号已登录（fallback@example.com，Plus）",
      },
    ];
    const [codex] = enrichRuntimeHealthWithAccounts(runtimes, null);
    expect(codex.authLabel).toBe("已登录（fallback@example.com）");
  });
});
