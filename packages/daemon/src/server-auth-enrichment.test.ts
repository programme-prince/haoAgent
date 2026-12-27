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
    expect(agy.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(agy.authLabelParams).toEqual({ account: "user@gmail.com" });
    expect(agy.authDetail).toBe("官方账号已登录（user@gmail.com）");
    expect(agy.authDetailCode).toBe("runtime.auth.detail.officialSignedInWith");
    expect(agy.authDetailParams).toEqual({ account: "user@gmail.com" });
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
    expect(agy.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(agy.authLabelParams).toEqual({ account: "工作号" });
    expect(agy.authDetail).toBe("官方账号已登录（工作号 · work@gmail.com）");
    expect(agy.authDetailCode).toBe("runtime.auth.detail.officialSignedInWith");
    expect(agy.authDetailParams).toEqual({ account: "工作号 · work@gmail.com" });
  });

  it("emits generic signedIn/signedOut codes without stale params for Antigravity", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "antigravity",
        available: true,
        authStatus: "unknown",
        authLabelParams: { account: "stale@example.com" },
        authDetailParams: { account: "stale@example.com" },
        authDetailSuffixCode: "runtime.auth.detail.withBuiltInFreeModels",
      },
    ];
    const [signedOut] = enrichRuntimeHealthWithAccounts(runtimes, null);
    expect(signedOut.authStatus).toBe("unauthenticated");
    expect(signedOut.authLabel).toBe("未登录");
    expect(signedOut.authLabelCode).toBe("runtime.auth.signedOut");
    expect(signedOut.authLabelParams).toBeUndefined();
    expect(signedOut.authDetail).toBe("尚未登录");
    expect(signedOut.authDetailCode).toBe("runtime.auth.detail.signedOut");
    expect(signedOut.authDetailParams).toBeUndefined();
    expect(signedOut.authDetailSuffixCode).toBeUndefined();

    const emptyLiveSnapshot = makeSnapshot([
      {
        provider: "antigravity",
        displayName: "Antigravity (Google / Gemini)",
        subtitle: "",
        isolationMode: "native-vault",
        activeAccountId: null,
        currentNativeAccount: {
          email: null,
          subject: null,
          authMethod: "oauth-personal",
          tierLabel: null,
          expiresAt: null,
          matchedAccountId: null,
        },
        accounts: [],
        todayTokens: 0,
        supportsDeviceLogin: false,
        supportsTerminalLogin: true,
      },
    ]);
    const [signedIn] = enrichRuntimeHealthWithAccounts(runtimes, emptyLiveSnapshot);
    expect(signedIn.authStatus).toBe("authenticated");
    expect(signedIn.authLabel).toBe("已登录");
    expect(signedIn.authLabelCode).toBe("runtime.auth.signedIn");
    expect(signedIn.authLabelParams).toBeUndefined();
    expect(signedIn.authDetail).toBe("官方账号已登录");
    expect(signedIn.authDetailCode).toBe("runtime.auth.detail.officialSignedIn");
    expect(signedIn.authDetailParams).toBeUndefined();
    expect(signedIn.authDetailSuffixCode).toBeUndefined();
  });

  it("enriches authenticated env-home runtimes without overriding configured custom API badges", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authDetail: "官方账号已登录",
        authDetailCode: "runtime.auth.detail.officialSignedIn",
      },
      {
        type: "opencode",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authDetail: "已登录 OpenCode 官方账号（opencode@example.com）",
        authDetailCode: "runtime.auth.detail.signedInOpenCodeWith",
        authDetailParams: { account: "opencode@example.com" },
      },
      {
        type: "claude-sdk",
        available: true,
        authStatus: "configured",
        authLabel: "自定义接口",
        authLabelCode: "runtime.auth.customApi",
        authDetail: "第三方接口（127.0.0.1:3425），非官方账号",
        authDetailCode: "runtime.auth.detail.thirdParty",
        authDetailParams: { host: "127.0.0.1:3425" },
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
      {
        provider: "opencode",
        displayName: "OpenCode",
        subtitle: "",
        isolationMode: "env-home",
        activeAccountId: null,
        systemDefaultStatus: {
          authState: "authenticated",
          email: "opencode@example.com",
          planLabel: null,
          authMethod: "oauth",
          detail: "已登录 OpenCode 官方账号（opencode@example.com）",
        },
        accounts: [],
        todayTokens: 0,
        supportsDeviceLogin: false,
        supportsTerminalLogin: true,
      },
    ]);

    const [codex, opencode, claude] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(codex.authLabel).toBe("已登录（codex@example.com）");
    expect(codex.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(codex.authLabelParams).toEqual({ account: "codex@example.com" });
    expect(codex.authDetail).toBe("官方账号已登录（codex@example.com）");
    expect(codex.authDetailCode).toBe("runtime.auth.detail.officialSignedInWith");
    expect(codex.authDetailParams).toEqual({ account: "codex@example.com" });

    expect(opencode.authLabel).toBe("已登录（opencode@example.com）");
    expect(opencode.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(opencode.authLabelParams).toEqual({ account: "opencode@example.com" });
    expect(opencode.authDetail).toBe("已登录 OpenCode 官方账号（opencode@example.com）");
    expect(opencode.authDetailCode).toBe("runtime.auth.detail.signedInOpenCodeWith");
    expect(opencode.authDetailParams).toEqual({ account: "opencode@example.com" });

    expect(claude.authLabel).toBe("自定义接口");
    expect(claude.authLabelCode).toBe("runtime.auth.customApi");
    expect(claude.authDetailCode).toBe("runtime.auth.detail.thirdParty");
    expect(claude.authDetailParams).toEqual({ host: "127.0.0.1:3425" });
  });

  it("preserves Codex auth.json detail code and plan params when enriching label", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authDetail: "官方账号已登录（codex@example.com · Plus）",
        authDetailCode: "runtime.auth.detail.officialSignedInWith",
        authDetailParams: { account: "codex@example.com · Plus" },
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
          detail: "官方账号已登录（codex@example.com · Plus）",
        },
        accounts: [],
        todayTokens: 0,
        supportsDeviceLogin: true,
        supportsTerminalLogin: true,
      },
    ]);

    const [codex] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(codex.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(codex.authLabelParams).toEqual({ account: "codex@example.com" });
    expect(codex.authDetailCode).toBe("runtime.auth.detail.officialSignedInWith");
    expect(codex.authDetailParams).toEqual({ account: "codex@example.com · Plus" });
  });

  it("strips trailing punctuation when falling back to email inside authDetail", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "codex-app",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authDetail: "官方账号已登录（fallback@example.com，Plus）",
      },
    ];
    const [codex] = enrichRuntimeHealthWithAccounts(runtimes, null);
    expect(codex.authLabel).toBe("已登录（fallback@example.com）");
    expect(codex.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(codex.authLabelParams).toEqual({ account: "fallback@example.com" });
  });

  it("prefers displayName for env-home active accounts and drops stale suffix/label params", () => {
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "opencode",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authDetail: "已登录 OpenCode 官方账号（opencode@example.com）",
        authDetailCode: "runtime.auth.detail.signedInOpenCodeWith",
        authDetailParams: { account: "opencode@example.com" },
        authDetailSuffixCode: "runtime.auth.detail.withBuiltInFreeModels",
      },
      {
        type: "claude-sdk",
        available: true,
        authStatus: "authenticated",
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
        authLabelParams: { account: "stale@example.com" },
        authDetail: "官方账号已登录",
        authDetailCode: "runtime.auth.detail.officialSignedIn",
      },
    ];
    const snapshot = makeSnapshot([
      {
        provider: "opencode",
        displayName: "OpenCode",
        subtitle: "",
        isolationMode: "env-home",
        activeAccountId: "oc-1",
        accounts: [
          {
            id: "oc-1",
            provider: "opencode",
            displayName: "主力号",
            email: "opencode@example.com",
            providerAccountId: "sub-oc",
            planLabel: null,
            authState: "authenticated",
            authMethod: "opencode-oauth",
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

    const [opencode, claude] = enrichRuntimeHealthWithAccounts(runtimes, snapshot);
    expect(opencode.authLabelCode).toBe("runtime.auth.signedInWith");
    expect(opencode.authLabelParams).toEqual({ account: "主力号" });
    expect(opencode.authDetailCode).toBe("runtime.auth.detail.officialSignedInWith");
    expect(opencode.authDetailParams).toEqual({ account: "主力号 · opencode@example.com" });
    expect(opencode.authDetailSuffixCode).toBeUndefined();

    expect(claude.authLabelCode).toBe("runtime.auth.signedIn");
    expect(claude.authLabelParams).toBeUndefined();
  });
});
