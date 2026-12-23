import { describe, expect, it } from "vitest";
import {
  EN_US_MESSAGES,
  ZH_CN_MESSAGES,
  formatMessage,
  getDefaultTeamTemplates,
} from "./index.js";
import { normalizeUiLocalePref, resolveUiLocale } from "../types/settings.js";

describe("shared messages and locale helpers", () => {
  it("normalizes and resolves uiLocale preferences", () => {
    expect(normalizeUiLocalePref("en-US")).toBe("en-US");
    expect(normalizeUiLocalePref("zh-CN")).toBe("zh-CN");
    expect(normalizeUiLocalePref("system")).toBe("system");
    expect(normalizeUiLocalePref("invalid")).toBe("system");

    expect(resolveUiLocale("en-US", "zh-CN")).toBe("en-US");
    expect(resolveUiLocale("zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveUiLocale("system", "zh-TW")).toBe("zh-CN");
    expect(resolveUiLocale("system", "en-GB")).toBe("en-US");
    expect(resolveUiLocale("system", "")).toBe("zh-CN");
  });

  it("keeps zh-CN and en-US message dictionaries in exact key parity", () => {
    const zhKeys = Object.keys(ZH_CN_MESSAGES).sort();
    const enKeys = Object.keys(EN_US_MESSAGES).sort();
    expect(enKeys).toEqual(zhKeys);
    for (const key of enKeys) {
      expect(EN_US_MESSAGES[key as keyof typeof EN_US_MESSAGES].trim().length).toBeGreaterThan(0);
    }
  });

  it("interpolates template parameters", () => {
    expect(formatMessage("internal.error", "en-US", { detail: "boom" })).toBe(
      "Internal server error: boom"
    );
    expect(formatMessage("internal.error", "zh-CN", { detail: "boom" })).toBe(
      "服务内部错误：boom"
    );
    expect(formatMessage("defaults.botPersonaTemplate", "en-US", { name: "Ada", role: "QA" })).toContain(
      '"Ada"'
    );
  });

  it("returns localized default team templates for fresh installs", () => {
    const zh = getDefaultTeamTemplates("zh-CN");
    const en = getDefaultTeamTemplates("en-US");
    expect(zh.master.id).toBe("bot_master");
    expect(en.master.id).toBe("bot_master");
    expect(zh.defaultGroup.id).toBe("ch_grp_default");
    expect(en.defaultGroup.id).toBe("ch_grp_default");
    expect(zh.master.name).toContain("浩总管");
    expect(en.master.name).toContain("Hao Master");
    expect(zh.defaultGroup.name).toBe("多 Bot 协作频道");
    expect(en.defaultGroup.name).toBe("Multi-Bot Collaboration");
  });
});
