import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetThoughtTranslationPrefsCacheForTest,
  DEFAULT_THOUGHT_TRANSLATION_PREFS,
  readThoughtTranslationPrefs,
  subscribeThoughtTranslationPrefs,
  THOUGHT_TRANSLATION_STORAGE_KEY,
  ThoughtBody,
  ThoughtTranslation,
  type ThoughtTranslationContextValue,
  writeThoughtTranslationPrefs,
} from "./ThoughtTranslation.js";

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

describe("thought translation preferences & inline controls", () => {
  const origWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    _resetThoughtTranslationPrefsCacheForTest();
    const localStorage = createMemoryStorage();
    (globalThis as { window?: unknown }).window = {
      localStorage,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });

  afterEach(() => {
    _resetThoughtTranslationPrefsCacheForTest();
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  it("persists defaults in localStorage and sanitizes invalid values", () => {
    expect(readThoughtTranslationPrefs()).toEqual(DEFAULT_THOUGHT_TRANSLATION_PREFS);

    const listener = vi.fn();
    const unsub = subscribeThoughtTranslationPrefs(listener);

    writeThoughtTranslationPrefs({ enabled: true, provider: "google", target: "ja" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readThoughtTranslationPrefs()).toEqual({
      enabled: true,
      provider: "google",
      target: "ja",
    });

    _resetThoughtTranslationPrefsCacheForTest();
    expect(readThoughtTranslationPrefs()).toEqual({
      enabled: true,
      provider: "google",
      target: "ja",
    });

    const storage = (globalThis as { window: { localStorage: ReturnType<typeof createMemoryStorage> } }).window.localStorage;
    storage.setItem(
      THOUGHT_TRANSLATION_STORAGE_KEY,
      JSON.stringify({ enabled: true, provider: "invalid", target: "unknown-lang" }),
    );
    _resetThoughtTranslationPrefsCacheForTest();
    expect(readThoughtTranslationPrefs()).toEqual({
      enabled: true,
      provider: "bing",
      target: "zh-CN",
    });

    unsub();
  });

  it("renders lightweight inline actions without inline settings forms", () => {
    const renderWith = (value: ThoughtTranslationContextValue) =>
      renderToStaticMarkup(
        React.createElement(
          ThoughtTranslation.Provider,
          { value },
          React.createElement(ThoughtBody, { text: "Checking code", live: false }),
        ),
      );

    const disabledHtml = renderWith({
      session: undefined,
      prefs: { enabled: false, provider: "bing", target: "zh-CN" },
      enabled: false,
      setSessionEnabled: () => {},
      openSettings: () => {},
    });
    expect(disabledHtml).toContain("翻译思考");
    expect(disabledHtml).toContain("翻译设置");
    expect(disabledHtml).not.toContain("<select");
    expect(disabledHtml).not.toContain("应用设置");
    expect(disabledHtml).not.toContain("在本会话开启");

    const globalEnabledHtml = renderWith({
      session: {
        prefs: { provider: "google", target: "zh-CN" },
        cache: new Map([["Checking code", "正在检查代码"]]),
        enqueue: () => {},
      },
      prefs: { enabled: true, provider: "google", target: "zh-CN" },
      enabled: true,
      setSessionEnabled: () => {},
      openSettings: () => {},
    });
    expect(globalEnabledHtml).toContain("正在检查代码");
    expect(globalEnabledHtml).toContain("查看原文");
    expect(globalEnabledHtml).toContain("翻译设置");
    expect(globalEnabledHtml).not.toContain("关闭翻译");
    expect(globalEnabledHtml).not.toContain("<select");

    const sessionOverrideHtml = renderWith({
      session: {
        prefs: { provider: "bing", target: "zh-CN" },
        cache: new Map([["Checking code", "正在检查代码"]]),
        enqueue: () => {},
      },
      prefs: { enabled: false, provider: "bing", target: "zh-CN" },
      enabled: true,
      setSessionEnabled: () => {},
      openSettings: () => {},
    });
    expect(sessionOverrideHtml).toContain("查看原文");
    expect(sessionOverrideHtml).toContain("关闭翻译");
    expect(sessionOverrideHtml).toContain("翻译设置");
  });
});
