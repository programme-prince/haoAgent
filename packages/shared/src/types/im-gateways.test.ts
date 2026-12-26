import { describe, expect, it } from "vitest";
import {
  DEFAULT_FEISHU_ACCOUNT_ID,
  ImGatewayPreferencesPatchSchema,
  maskImGatewayPreferences,
  mergeImGatewayPreferences,
  normalizeImGatewayPreferences,
} from "./im-gateways.js";

describe("im-gateways preferences", () => {
  it("migrates legacy single-object feishu config into a stable feishu_default entry", () => {
    const raw = {
      telegram: { enabled: true, botToken: "tg_secret" },
      feishu: { enabled: true, appId: "cli_legacy", appSecret: "sec_legacy" },
      notifyOnBotReply: false,
    };
    const first = normalizeImGatewayPreferences(raw);
    const second = normalizeImGatewayPreferences(first);
    expect(first.feishuApps).toEqual([
      {
        id: DEFAULT_FEISHU_ACCOUNT_ID,
        enabled: true,
        appId: "cli_legacy",
        appSecret: "sec_legacy",
      },
    ]);
    expect(second.feishuApps).toEqual(first.feishuApps);
    expect(first.notifyOnBotReply).toBe(false);
    expect(first.notifyOnApproval).toBe(true);
    expect(first.notifyOnDispatch).toBe(true);
  });

  it("validates and preserves the dispatch notification switch independently", () => {
    const patch = ImGatewayPreferencesPatchSchema.parse({ notifyOnDispatch: false });
    const prefs = mergeImGatewayPreferences(normalizeImGatewayPreferences({}), patch);
    expect(maskImGatewayPreferences(prefs)).toMatchObject({
      notifyOnDispatch: false,
      notifyOnApproval: true,
      notifyOnBotReply: true,
    });
    expect(normalizeImGatewayPreferences(prefs).notifyOnDispatch).toBe(false);
    expect(ImGatewayPreferencesPatchSchema.safeParse({ notifyOnDispatch: "false" }).success).toBe(false);
  });

  it("keeps feishuApps empty for blank legacy config and respects explicit empty array", () => {
    expect(normalizeImGatewayPreferences({ feishu: { enabled: false } }).feishuApps).toEqual([]);
    expect(
      normalizeImGatewayPreferences({
        feishu: { enabled: true, appId: "cli_old", appSecret: "sec_old" },
        feishuApps: [],
      }).feishuApps
    ).toEqual([]);
  });

  it("supports multi-app upsert, secret preservation, secret clear, remove, and masking", () => {
    const base = normalizeImGatewayPreferences({});
    const added = mergeImGatewayPreferences(base, {
      feishuApps: {
        upsert: [
          { id: "fapp_a", name: "Bot A", enabled: true, appId: "cli_a", appSecret: "secret_a" },
          { name: "Bot B", enabled: true, appId: "cli_b", appSecret: "secret_b" },
        ],
      },
    });
    expect(added.feishuApps).toHaveLength(2);
    const botBId = added.feishuApps[1].id;
    expect(botBId).toMatch(/^fapp_/);

    // Update name without appSecret preserves stored secret
    const updated = mergeImGatewayPreferences(added, {
      feishuApps: {
        upsert: [{ id: "fapp_a", name: "Bot A Renamed", enabled: false }],
      },
    });
    expect(updated.feishuApps[0]).toEqual({
      id: "fapp_a",
      name: "Bot A Renamed",
      enabled: false,
      appId: "cli_a",
      appSecret: "secret_a",
    });

    // Mask never leaks raw secrets
    const masked = maskImGatewayPreferences(updated);
    expect(JSON.stringify(masked)).not.toContain("secret_a");
    expect(JSON.stringify(masked)).not.toContain("secret_b");
    expect(masked.feishuApps[0].hasAppSecret).toBe(true);
    expect(masked.feishuApps[1].hasAppSecret).toBe(true);

    // Clear secret on Bot A only
    const cleared = mergeImGatewayPreferences(updated, {
      feishuApps: { upsert: [{ id: "fapp_a", clearAppSecret: true }] },
    });
    expect(cleared.feishuApps[0].appSecret).toBeUndefined();
    expect(cleared.feishuApps[1].appSecret).toBe("secret_b");
    expect(maskImGatewayPreferences(cleared).feishuApps[0].hasAppSecret).toBe(false);

    // Remove Bot A
    const removed = mergeImGatewayPreferences(cleared, {
      feishuApps: { remove: ["fapp_a"] },
    });
    expect(removed.feishuApps.map((a) => a.id)).toEqual([botBId]);
  });

  it("rejects duplicate Feishu appId values across distinct accounts", () => {
    const base = normalizeImGatewayPreferences({
      feishuApps: [{ id: "fapp_a", enabled: true, appId: "cli_dup", appSecret: "sec_1" }],
    });
    expect(() =>
      mergeImGatewayPreferences(base, {
        feishuApps: { upsert: [{ id: "fapp_b", enabled: true, appId: "cli_dup", appSecret: "sec_2" }] },
      })
    ).toThrow(/Duplicate Feishu App ID/i);
  });

  it("supports legacy single-object feishu patch compatibility", () => {
    const base = normalizeImGatewayPreferences({});
    const next = mergeImGatewayPreferences(base, {
      feishu: { enabled: true, appId: "cli_legacy", appSecret: "sec_legacy" },
    });
    expect(next.feishuApps).toEqual([
      {
        id: DEFAULT_FEISHU_ACCOUNT_ID,
        enabled: true,
        appId: "cli_legacy",
        appSecret: "sec_legacy",
      },
    ]);
  });

  it("rejects unsafe account IDs containing colons", () => {
    const parsed = ImGatewayPreferencesPatchSchema.safeParse({
      feishuApps: { upsert: [{ id: "bad:id", enabled: true }] },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects duplicate appIds introduced within the same upsert batch", () => {
    const base = normalizeImGatewayPreferences({});
    expect(() =>
      mergeImGatewayPreferences(base, {
        feishuApps: {
          upsert: [
            { id: "fapp_1", enabled: true, appId: "cli_same", appSecret: "s1" },
            { id: "fapp_2", enabled: true, appId: "cli_same", appSecret: "s2" },
          ],
        },
      })
    ).toThrow(/Duplicate Feishu App ID/i);
  });

  it("applies removals before uniqueness validation so a replacement app can reuse the appId", () => {
    const base = normalizeImGatewayPreferences({
      feishuApps: [{ id: "fapp_old", enabled: true, appId: "cli_reused", appSecret: "s1" }],
    });
    const next = mergeImGatewayPreferences(base, {
      feishuApps: {
        upsert: [{ id: "fapp_new", enabled: true, appId: "cli_reused", appSecret: "s2" }],
        remove: ["fapp_old"],
      },
    });
    expect(next.feishuApps.map((a) => a.id)).toEqual(["fapp_new"]);
    expect(next.feishuApps[0].appId).toBe("cli_reused");
  });

  it("targets the sole non-default app for a legacy single-object patch and keeps its secret", () => {
    const base = normalizeImGatewayPreferences({
      feishuApps: [{ id: "fapp_x", enabled: true, appId: "cli_x", appSecret: "sec_x" }],
    });
    const next = mergeImGatewayPreferences(base, { feishu: { enabled: false } });
    expect(next.feishuApps).toEqual([
      { id: "fapp_x", enabled: false, appId: "cli_x", appSecret: "sec_x" },
    ]);
  });

  it("masks secrets on preferences migrated from the legacy single-object config", () => {
    const legacy = normalizeImGatewayPreferences({
      feishu: { enabled: true, appId: "cli_legacy", appSecret: "legacy_super_secret" },
    });
    const masked = maskImGatewayPreferences(legacy);
    expect(JSON.stringify(masked)).not.toContain("legacy_super_secret");
    expect(masked.feishuApps).toEqual([
      { id: DEFAULT_FEISHU_ACCOUNT_ID, enabled: true, appId: "cli_legacy", hasAppSecret: true },
    ]);
  });
});
