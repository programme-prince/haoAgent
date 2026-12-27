import { describe, expect, it } from "vitest";
import type { AiProviderAccountGroup, AiQuotaBucket } from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import {
  buildStatusUsageRows,
  formatCompactTokens,
  formatRemainingPercent,
  formatResetTime,
  getActiveQuota,
  pickStatusUsageItems,
  pickStatusUsageSummary,
  quotaBucketLabel,
  quotaTone,
  remainingPercent,
} from "./ai-account-shared.js";

function bucket(overrides: Partial<AiQuotaBucket> & Pick<AiQuotaBucket, "id" | "label">): AiQuotaBucket {
  const usedPercent = overrides.usedPercent ?? 0;
  return {
    window: "5h",
    resetsAt: null,
    ...overrides,
    usedPercent,
    // Engines report both figures; derive the common case so fixtures stay coherent,
    // and let a test state `remainingPercent` explicitly when the two disagree.
    remainingPercent: overrides.remainingPercent ?? 100 - usedPercent,
  };
}

function group(overrides: Partial<AiProviderAccountGroup> & Pick<AiProviderAccountGroup, "provider">): AiProviderAccountGroup {
  return {
    displayName: overrides.provider,
    subtitle: "",
    isolationMode: "env-home",
    activeAccountId: null,
    accounts: [],
    todayTokens: 0,
    ...overrides,
  };
}

const NOW = Date.parse("2026-12-21T05:00:00.000Z");
/** `formatResetTime` reads the real clock, so relative expectations must be anchored to it. */
const REAL_NOW = Date.now();
const iso = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();
const realIso = (msFromNow: number) => new Date(REAL_NOW + msFromNow).toISOString();
const HOUR = 3_600_000;

describe("status usage helpers", () => {
  it("tints quota bars at the same thresholds as the settings panel", () => {
    expect(quotaTone(0)).toBe("ok");
    expect(quotaTone(74)).toBe("ok");
    expect(quotaTone(75)).toBe("warn");
    expect(quotaTone(94)).toBe("warn");
    expect(quotaTone(95)).toBe("err");
    expect(quotaTone(100)).toBe("err");
  });

  it("formats today's token count compactly and leaves zero blank", () => {
    expect(formatCompactTokens(0)).toBe("");
    expect(formatCompactTokens(-5)).toBe("");
    expect(formatCompactTokens(Number.NaN)).toBe("");
    expect(formatCompactTokens(850)).toBe("今日 850 tok");
    expect(formatCompactTokens(13_900_000)).toBe("今日 13.9M tok");
  });

  it("localizes quota window labels by window and group in both languages", async () => {
    const geminiWeekly = bucket({ id: "gemini-weekly", label: "Gemini 周", group: "Gemini", window: "weekly" });
    const gemini5h = bucket({ id: "gemini-5h", label: "Gemini 5h", group: "Gemini", window: "5h" });
    const weeklyLimit = bucket({ id: "claude-weekly", label: "周限额", window: "weekly" });
    const limit5h = bucket({ id: "claude-5h", label: "5h 限额", window: "5h" });
    const customHours = bucket({ id: "codex-5h", label: "3h 限额", window: "5h" });
    const unknown = bucket({ id: "x", label: "Custom", window: "other" });
    try {
      await i18n.changeLanguage("zh-CN");
      expect(quotaBucketLabel(geminiWeekly)).toBe("Gemini 周");
      expect(quotaBucketLabel(gemini5h)).toBe("Gemini 5h");
      expect(quotaBucketLabel(weeklyLimit)).toBe("周限额");
      expect(quotaBucketLabel(limit5h)).toBe("5h 限额");
      expect(quotaBucketLabel(customHours)).toBe("3h 限额");
      expect(quotaBucketLabel(unknown)).toBe("Custom");

      await i18n.changeLanguage("en-US");
      expect(quotaBucketLabel(geminiWeekly)).toBe("Gemini Weekly");
      expect(quotaBucketLabel(gemini5h)).toBe("Gemini 5h");
      expect(quotaBucketLabel(weeklyLimit)).toBe("Weekly limit");
      expect(quotaBucketLabel(limit5h)).toBe("5h limit");
      expect(quotaBucketLabel(customHours)).toBe("3h limit");
      expect(quotaBucketLabel(unknown)).toBe("Custom");
    } finally {
      await i18n.changeLanguage("zh-CN");
    }
  });

  it("reports the remaining share from the engine's own figure, not 100 − used", () => {
    // Real Antigravity data: remaining is reported with one decimal and rounds
    // independently of the integer `usedPercent`, so the two need not sum to 100.
    const geminiWeekly = bucket({ id: "gemini-weekly", label: "Gemini 周", usedPercent: 32, remainingPercent: 68.2 });
    expect(remainingPercent(geminiWeekly)).toBe(68.2);
    expect(formatRemainingPercent(geminiWeekly)).toBe("68.2");
    // Whole numbers lose the decimal.
    expect(formatRemainingPercent(bucket({ id: "a", label: "a", usedPercent: 50, remainingPercent: 50 }))).toBe("50");
    expect(formatRemainingPercent(bucket({ id: "b", label: "b", usedPercent: 0, remainingPercent: 100 }))).toBe("100");
    expect(formatRemainingPercent(bucket({ id: "c", label: "c", usedPercent: 100, remainingPercent: 0 }))).toBe("0");
    // Out-of-range figures are clamped rather than overflowing the bar.
    expect(remainingPercent(bucket({ id: "d", label: "d", usedPercent: 0, remainingPercent: 104 }))).toBe(100);
    expect(remainingPercent(bucket({ id: "e", label: "e", usedPercent: 100, remainingPercent: -3 }))).toBe(0);
  });

  it("falls back to 100 − used for snapshots saved before remainingPercent existed", () => {
    const legacy = { usedPercent: 82 } as AiQuotaBucket;
    expect(remainingPercent(legacy)).toBe(18);
    expect(formatRemainingPercent(legacy)).toBe("18");
    const broken = { usedPercent: 40, remainingPercent: Number.NaN } as AiQuotaBucket;
    expect(remainingPercent(broken)).toBe(60);
  });

  it("describes reset times relative to now", () => {
    const now = Date.now();
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(formatResetTime(null)).toBeNull();
    expect(formatResetTime("not-a-date")).toBeNull();
    expect(formatResetTime(at(-HOUR))).toBe("即将重置");
    expect(formatResetTime(at(25 * 60_000))).toBe("25m 后重置");
    expect(formatResetTime(at(2 * HOUR))).toBe("2h 后重置");
    expect(formatResetTime(at(2 * HOUR + 5 * 60_000))).toBe("2h 5m 后重置");
    expect(formatResetTime(at(48 * HOUR))).toMatch(/^\d{2}\/\d{2} \d{2}:\d{2} 重置$/);
  });

  it("lists only logged-in or used providers, with every bucket of the active account", () => {
    const rows = buildStatusUsageRows({
      providers: [
        group({
          provider: "antigravity",
          displayName: "Antigravity (Google / Gemini)",
          isolationMode: "native-vault",
          activeAccountId: "acc_1",
          accounts: [
            {
              id: "acc_1",
              provider: "antigravity",
              displayName: null,
              email: "me@example.com",
              providerAccountId: null,
              planLabel: null,
              authState: "authenticated",
              authMethod: "consumer",
              paused: false,
              cooldownUntil: null,
              cooldownReason: null,
              quota: {
                status: "ok",
                source: "cli",
                updatedAt: iso(-HOUR),
                buckets: [
                  bucket({ id: "gemini-5h", label: "Gemini 5h", group: "Gemini", usedPercent: 82, resetsAt: realIso(HOUR + 11 * 60_000) }),
                  bucket({ id: "gemini-weekly", label: "Gemini 周", group: "Gemini", window: "weekly", usedPercent: 36, resetsAt: realIso(6 * 24 * HOUR) }),
                  bucket({ id: "3p-5h", label: "Claude / GPT 5h", group: "Claude / GPT", usedPercent: 0 }),
                  bucket({ id: "3p-weekly", label: "Claude / GPT 周", group: "Claude / GPT", window: "weekly", usedPercent: 50, resetsAt: realIso(5 * 24 * HOUR) }),
                ],
              },
              lastUsedAt: null,
              createdAt: iso(-HOUR),
              updatedAt: iso(-HOUR),
            },
          ],
        }),
        group({
          provider: "claude-sdk",
          displayName: "Claude Code",
          systemDefaultStatus: { authState: "authenticated", email: "me@example.com", planLabel: "Max", authMethod: "oauth", detail: null },
          todayTokens: 13_900_000,
        }),
        group({ provider: "codex-app", displayName: "OpenAI Codex" }),
        group({ provider: "opencode", displayName: "OpenCode" }),
      ],
    });

    expect(rows.map((r) => r.provider)).toEqual(["antigravity", "claude-sdk"]);
    // Provider names lose the parenthetical so they fit the status bar.
    expect(rows[0].name).toBe("Antigravity");
    // All four windows are kept — the settings header shows only the first two.
    expect(rows[0].buckets.map((b) => b.label)).toEqual([
      "Gemini 5h",
      "Gemini 周",
      "Claude / GPT 5h",
      "Claude / GPT 周",
    ]);
    // The soonest upcoming reset wins over today's tokens and the login state.
    expect(rows[0].meta).toBe("1h 11m 后重置");
    expect(rows[0].metaMuted).toBe(false);
    expect(rows[0].tokens).toBe("");
    // No quota at all → today's tokens.
    expect(rows[1].meta).toBe("今日 13.9M tok");
    expect(rows[1].tokens).toBe("今日 13.9M tok");
    expect(rows[1].buckets).toEqual([]);
    expect(rows[1].quotaUpdatedAt).toBeNull();
  });

  it("falls back to login state when a logged-in provider has no quota or usage", () => {
    const rows = buildStatusUsageRows({
      providers: [
        group({
          provider: "codex-app",
          displayName: "OpenAI Codex",
          systemDefaultStatus: { authState: "configured", email: null, planLabel: "自定义接口", authMethod: "api-key", detail: null },
        }),
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toBe("自定义接口");
    expect(rows[0].metaMuted).toBe(false);
  });

  it("ignores already-elapsed reset times and unavailable quotas", () => {
    const rows = buildStatusUsageRows({
      providers: [
        group({
          provider: "claude-sdk",
          displayName: "Claude Code",
          activeAccountId: "acc_1",
          accounts: [
            {
              id: "acc_1",
              provider: "claude-sdk",
              displayName: null,
              email: "me@example.com",
              providerAccountId: null,
              planLabel: null,
              authState: "authenticated",
              authMethod: "oauth",
              paused: false,
              cooldownUntil: null,
              cooldownReason: null,
              quota: {
                status: "error",
                source: "api",
                updatedAt: iso(-HOUR),
                buckets: [],
                error: "HTTP 429",
              },
              lastUsedAt: null,
              createdAt: iso(-HOUR),
              updatedAt: iso(-HOUR),
            },
          ],
        }),
      ],
    });
    expect(rows[0].buckets).toEqual([]);
    expect(rows[0].meta).toBe("已登录");
    expect(rows[0].quotaUpdatedAt).toBeNull();
  });

  it("summarizes the window closest to its limit for the status bar chip", () => {
    const summary = pickStatusUsageSummary({
      providers: [
        group({
          provider: "antigravity",
          displayName: "Antigravity",
          isolationMode: "native-vault",
          currentNativeAccount: {
            email: "me@example.com",
            subject: null,
            authMethod: "consumer",
            tierLabel: null,
            expiresAt: null,
            matchedAccountId: null,
            quota: {
              status: "ok",
              source: "cli",
              updatedAt: iso(0),
              buckets: [
                bucket({ id: "gemini-5h", label: "Gemini 5h", usedPercent: 82 }),
                bucket({ id: "gemini-weekly", label: "Gemini 周", window: "weekly", usedPercent: 36 }),
              ],
            },
          },
        }),
        group({
          provider: "codex-app",
          displayName: "OpenAI Codex",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: "Plus",
            authMethod: "oauth",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: iso(0),
              buckets: [
                bucket({ id: "codex-5h", label: "5h 限额", usedPercent: 12 }),
                bucket({ id: "codex-weekly", label: "周限额", window: "weekly", usedPercent: 91 }),
              ],
            },
          },
        }),
      ],
    });
    expect(summary?.provider).toBe("codex-app");
    expect(summary?.bucket.label).toBe("周限额");
    expect(summary?.bucket.usedPercent).toBe(91);
    expect(summary?.remaining).toBe(9);
    // The engine name only feeds the tooltip / aria-label; the bar itself is bare.
    expect(summary?.engine).toBe("Codex");
  });

  it("ranks by the reported remaining share, which can disagree with used at the rounding boundary", () => {
    // Two engines both round to 82% used, but Antigravity reports 17.8% remaining
    // (remaining_fraction × 100) while Codex reports 18% (100 − utilization).
    const snapshot = {
      providers: [
        group({
          provider: "antigravity",
          displayName: "Antigravity",
          isolationMode: "native-vault",
          currentNativeAccount: {
            email: "me@example.com",
            subject: null,
            authMethod: "consumer",
            tierLabel: null,
            expiresAt: null,
            matchedAccountId: null,
            quota: {
              status: "ok",
              source: "cli",
              updatedAt: iso(0),
              buckets: [
                bucket({ id: "gemini-5h", label: "Gemini 5h", group: "Gemini", usedPercent: 82, remainingPercent: 17.8 }),
              ],
            },
          },
        }),
        group({
          provider: "codex-app",
          displayName: "OpenAI Codex",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: "Plus",
            authMethod: "oauth",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: iso(0),
              buckets: [bucket({ id: "codex-5h", label: "5h 限额", usedPercent: 82, remainingPercent: 18 })],
            },
          },
        }),
      ],
    };
    // Used is a tie, so the one showing less remaining is the tighter window.
    expect(pickStatusUsageSummary(snapshot)?.provider).toBe("antigravity");
    expect(pickStatusUsageSummary(snapshot)?.remaining).toBe(17.8);
  });

  it("picks the tightest window among engines that have an icon in the status bar", () => {
    const snapshot = {
      providers: [
        group({
          provider: "antigravity",
          displayName: "Antigravity",
          isolationMode: "native-vault",
          currentNativeAccount: {
            email: "me@example.com",
            subject: null,
            authMethod: "consumer",
            tierLabel: null,
            expiresAt: null,
            matchedAccountId: null,
            quota: {
              status: "ok",
              source: "cli",
              updatedAt: iso(0),
              buckets: [bucket({ id: "gemini-5h", label: "Gemini 5h", group: "Gemini", usedPercent: 77 })],
            },
          },
        }),
        group({
          provider: "codex-app",
          displayName: "OpenAI Codex",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: "Plus",
            authMethod: "oauth",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: iso(0),
              buckets: [bucket({ id: "codex-weekly", label: "周限额", window: "weekly", usedPercent: 91 })],
            },
          },
        }),
      ],
    };
    // Codex is tighter, but if the status bar has no Codex icon the bar has nowhere
    // to attach, so the runner-up with an icon wins.
    expect(pickStatusUsageSummary(snapshot)?.provider).toBe("codex-app");
    expect(pickStatusUsageSummary(snapshot, ["antigravity"])?.provider).toBe("antigravity");
    expect(pickStatusUsageSummary(snapshot, ["codex-app"])?.provider).toBe("codex-app");
    expect(pickStatusUsageSummary(snapshot, [])).toBeNull();
  });

  it("never summarizes a window other than 5h or weekly", () => {
    const summary = pickStatusUsageSummary({
      providers: [
        group({
          provider: "claude-sdk",
          displayName: "Claude Code",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: null,
            authMethod: null,
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: iso(0),
              buckets: [bucket({ id: "claude-monthly", label: "月限额", window: "monthly", usedPercent: 40 })],
            },
          },
        }),
      ],
    });
    // The chip only summarizes 5h / weekly windows.
    expect(summary).toBeNull();
  });

  it("has no chip summary without usable quota data", () => {
    expect(pickStatusUsageSummary({ providers: [] })).toBeNull();
    expect(
      pickStatusUsageSummary({
        providers: [
          group({
            provider: "claude-sdk",
            displayName: "Claude Code",
            systemDefaultStatus: {
              authState: "authenticated",
              email: null,
              planLabel: null,
              authMethod: null,
              detail: null,
              quota: { status: "unavailable", source: "api", buckets: [], updatedAt: iso(0) },
            },
          }),
        ],
      })
    ).toBeNull();
  });
});

describe("amount-type quota buckets and DSH profile labels", () => {
  it("localizes balance buckets and formats currency amounts", async () => {
    const { formatQuotaAmount, isAmountBucket } = await import("./ai-account-shared.js");
    const balance = bucket({
      id: "dsh-balance-cny",
      label: "充值余额",
      window: "other",
      kind: "balance",
      amount: "66.3408618500000000",
      currency: "CNY",
    });
    const bonus = bucket({
      id: "dsh-bonus-cny",
      label: "赠金",
      window: "other",
      kind: "bonus",
      amount: "0",
      currency: "CNY",
    });
    expect(isAmountBucket(balance)).toBe(true);
    expect(isAmountBucket(bucket({ id: "p", label: "5h 限额", window: "5h", usedPercent: 10 }))).toBe(false);
    try {
      await i18n.changeLanguage("zh-CN");
      expect(quotaBucketLabel(balance)).toBe("充值余额");
      expect(formatQuotaAmount(balance)).toMatch(/66\.34/);
      expect(formatQuotaAmount(balance)).toContain("¥");
      await i18n.changeLanguage("en-US");
      expect(quotaBucketLabel(balance)).toBe("Balance");
      expect(quotaBucketLabel(bonus)).toBe("Bonus");
    } finally {
      await i18n.changeLanguage("zh-CN");
    }
  });

  it("prefers the system default display name in the active summary", async () => {
    const { activeSummaryLabel } = await import("./ai-account-shared.js");
    const g = group({
      provider: "dsh",
      systemDefaultStatus: {
        authState: "authenticated",
        displayName: "HAOoooooo",
        email: "huan********2003@163.com",
        planLabel: null,
        authMethod: "dsh-account",
        detail: "DeepSeek 账号已登录",
      },
    });
    expect(activeSummaryLabel(g)).toBe("系统默认 (HAOoooooo)");
  });

  it("builds per-engine status bar items with rings and DSH balance fallback", () => {
    const nowIso = new Date().toISOString();
    const snap = {
      providers: [
        group({
          provider: "antigravity",
          isolationMode: "native-vault",
          currentNativeAccount: {
            email: "a@example.com",
            subject: null,
            authMethod: "consumer",
            tierLabel: null,
            expiresAt: null,
            matchedAccountId: null,
            quota: {
              status: "ok",
              source: "cli",
              updatedAt: nowIso,
              buckets: [
                bucket({ id: "g5", label: "Gemini 5h", group: "Gemini", window: "5h", usedPercent: 82, remainingPercent: 17.8 }),
                bucket({ id: "gw", label: "Gemini 周", group: "Gemini", window: "weekly", usedPercent: 32, remainingPercent: 68.2 }),
              ],
            },
          },
        }),
        group({
          provider: "claude-sdk",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: "Max",
            authMethod: "oauth",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: nowIso,
              buckets: [
                bucket({ id: "c5", label: "5h 限额", window: "5h", usedPercent: 12 }),
                bucket({ id: "cw", label: "周限额", window: "weekly", usedPercent: 91 }),
              ],
            },
          },
        }),
        group({
          provider: "dsh",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: null,
            authMethod: "dsh-account",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: nowIso,
              buckets: [
                bucket({ id: "dsh-bal", label: "充值余额", window: "other", kind: "balance", amount: "12.34", currency: "CNY" }),
                bucket({ id: "dsh-bon", label: "赠金", window: "other", kind: "bonus", amount: "5.00", currency: "CNY" }),
                bucket({ id: "dsh-cost", label: "累计消费", window: "other", kind: "cost", amount: "88.00", currency: "CNY" }),
              ],
            },
          },
        }),
        group({ provider: "opencode" }),
      ],
    };

    const items = pickStatusUsageItems(snap, ["claude-sdk", "antigravity", "dsh", "opencode"]);
    expect([...items.keys()]).toEqual(["antigravity", "claude-sdk", "dsh"]);
    expect(items.get("antigravity")).toMatchObject({ kind: "ring", remaining: 17.8, engine: "Antigravity" });
    expect(items.get("claude-sdk")).toMatchObject({ kind: "ring", remaining: 9, engine: "Claude" });
    expect(items.get("dsh")).toMatchObject({ kind: "amount", engine: "DeepSeek" });
    expect(items.get("dsh")?.amountText).toContain("12.34");
    expect(items.get("dsh")?.amountBuckets?.length).toBe(3);

    // Zero balance falls back to positive bonus; cost alone never shows as balance.
    const bonusOnly = pickStatusUsageItems({
      providers: [
        group({
          provider: "dsh",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: null,
            authMethod: "dsh-account",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: nowIso,
              buckets: [
                bucket({ id: "dsh-bal", label: "充值余额", window: "other", kind: "balance", amount: "0.00", currency: "CNY" }),
                bucket({ id: "dsh-bon", label: "赠金", window: "other", kind: "bonus", amount: "7.50", currency: "CNY" }),
              ],
            },
          },
        }),
      ],
    });
    expect(bonusOnly.get("dsh")?.amountText).toContain("7.50");

    const costOnly = pickStatusUsageItems({
      providers: [
        group({
          provider: "dsh",
          systemDefaultStatus: {
            authState: "authenticated",
            email: null,
            planLabel: null,
            authMethod: "dsh-account",
            detail: null,
            quota: {
              status: "ok",
              source: "api",
              updatedAt: nowIso,
              buckets: [
                bucket({ id: "dsh-cost", label: "累计消费", window: "other", kind: "cost", amount: "42.00", currency: "CNY" }),
              ],
            },
          },
        }),
      ],
    });
    expect(costOnly.size).toBe(0);

    // Respects visibleTypes filter.
    expect([...pickStatusUsageItems(snap, ["dsh"]).keys()]).toEqual(["dsh"]);
  });

  it("does not fall back to system default quota when an env-home managed custom-api account is active", () => {
    const sysQuota = {
      status: "ok" as const,
      source: "api" as const,
      updatedAt: iso(0),
      buckets: [bucket({ id: "codex-5h", label: "5h 限额", usedPercent: 20 })],
    };
    const codexGroup = group({
      provider: "codex-app",
      activeAccountId: "acc_custom",
      systemDefaultStatus: {
        authState: "authenticated",
        email: "official@example.com",
        planLabel: "Plus",
        authMethod: "chatgpt-oauth",
        detail: "已登录（official@example.com）",
        quota: sysQuota,
      },
      accounts: [
        {
          id: "acc_custom",
          provider: "codex-app",
          accountKind: "custom-api",
          displayName: "第三方中转",
          email: null,
          providerAccountId: null,
          planLabel: "自定义接口",
          authState: "configured",
          authMethod: "custom-api",
          authDetail: "relay.example.com",
          paused: false,
          cooldownUntil: null,
          cooldownReason: null,
          quota: null,
          lastUsedAt: null,
          createdAt: iso(0),
          updatedAt: iso(0),
        },
      ],
    });
    expect(getActiveQuota(codexGroup)).toBeNull();
    expect(getActiveQuota({ ...codexGroup, activeAccountId: null })).toEqual(sysQuota);
  });
});
