import { describe, expect, it } from "vitest";
import {
  EN_US_MESSAGES,
  ZH_CN_MESSAGES,
  formatMessage,
  getDefaultTeamTemplates,
} from "./index.js";
import {
  CODEX_THREAD_BUSY_ERROR_CODE,
  CODEX_THREAD_BUSY_NOTICE,
  EMPTY_REPLY_ERROR_CODE,
  EMPTY_REPLY_NOTICE,
  isCodexThreadBusyMessage,
  isEmptyReplyMessage,
} from "../constants.js";
import {
  normalizeAgentLanguagePref,
  normalizeUiLocalePref,
  resolveAgentLanguage,
  resolveUiLocale,
} from "../types/settings.js";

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

  it("normalizes and resolves agentLanguage independently from uiLocale", () => {
    expect(normalizeAgentLanguagePref("auto")).toBe("auto");
    expect(normalizeAgentLanguagePref("zh-CN")).toBe("zh-CN");
    expect(normalizeAgentLanguagePref("en-US")).toBe("en-US");
    expect(normalizeAgentLanguagePref("system")).toBe("auto");
    expect(normalizeAgentLanguagePref("fr-FR")).toBe("auto");
    expect(normalizeAgentLanguagePref(undefined)).toBe("auto");

    // auto tracks UI locale resolution (including system fallback).
    expect(resolveAgentLanguage("auto", "zh-CN", "en-US")).toBe("zh-CN");
    expect(resolveAgentLanguage("auto", "en-US", "zh-CN")).toBe("en-US");
    expect(resolveAgentLanguage("auto", "system", "en-GB")).toBe("en-US");
    expect(resolveAgentLanguage("auto", "system", "zh-TW")).toBe("zh-CN");
    expect(resolveAgentLanguage(undefined, "en-US", "zh-CN")).toBe("en-US");

    // Explicit overrides decouple Agent language from UI language.
    expect(resolveAgentLanguage("zh-CN", "en-US", "en-US")).toBe("zh-CN");
    expect(resolveAgentLanguage("en-US", "zh-CN", "zh-CN")).toBe("en-US");
    expect(resolveAgentLanguage("zh-CN", "system", "en-GB")).toBe("zh-CN");
    expect(resolveAgentLanguage("en-US", "system", "zh-CN")).toBe("en-US");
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

  it("matches EMPTY_REPLY and CODEX_THREAD_BUSY by structured error code with legacy fallback", () => {
    expect(isEmptyReplyMessage({ error: { code: EMPTY_REPLY_ERROR_CODE }, content: "" })).toBe(true);
    expect(isEmptyReplyMessage({ content: `${EMPTY_REPLY_NOTICE}（claude-sdk）` })).toBe(true);
    expect(isEmptyReplyMessage({ error: { code: "OTHER" }, content: "normal reply" })).toBe(false);

    expect(isCodexThreadBusyMessage({ error: { code: CODEX_THREAD_BUSY_ERROR_CODE }, content: "" })).toBe(true);
    expect(isCodexThreadBusyMessage({ content: `${CODEX_THREAD_BUSY_NOTICE}（thread t1）` })).toBe(true);
    expect(isCodexThreadBusyMessage({ error: { code: "OTHER" }, content: "ok" })).toBe(false);

    expect(formatMessage("notice.emptyReply", "en-US")).toBe("Engine did not return a valid reply");
    expect(formatMessage("notice.codexThreadBusyWithThread", "en-US", { threadId: "thr_9" })).toBe(
      "Session is currently in use by another Codex client (thread thr_9)"
    );
  });
});
