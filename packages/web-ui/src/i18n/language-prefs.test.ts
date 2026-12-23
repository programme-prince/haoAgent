import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LANGUAGE_PREF,
  LOCALE_STORAGE_KEY,
  _resetLanguagePrefCacheForTest,
  notifyDesktopLocale,
  readLanguagePref,
  registerLocaleSyncHandler,
  resolveLocale,
  sanitizeLanguagePref,
  subscribeLanguagePref,
  writeLanguagePref,
} from "./language-prefs.js";

function createMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

describe("language prefs", () => {
  const originalWindow = globalThis.window;
  let storage: ReturnType<typeof createMockStorage>;

  beforeEach(() => {
    storage = createMockStorage();
    _resetLanguagePrefCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    _resetLanguagePrefCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: originalWindow,
      configurable: true,
      writable: true,
    });
  });

  it("sanitizes unknown values to system", () => {
    expect(sanitizeLanguagePref("zh-CN")).toBe("zh-CN");
    expect(sanitizeLanguagePref("en-US")).toBe("en-US");
    expect(sanitizeLanguagePref("system")).toBe("system");
    expect(sanitizeLanguagePref("fr-FR")).toBe(DEFAULT_LANGUAGE_PREF);
    expect(sanitizeLanguagePref(null)).toBe(DEFAULT_LANGUAGE_PREF);
  });

  it("resolves system locale from navigator language", () => {
    expect(resolveLocale("system", "zh-CN")).toBe("zh-CN");
    expect(resolveLocale("system", "zh-TW")).toBe("zh-CN");
    expect(resolveLocale("system", "en-GB")).toBe("en-US");
    expect(resolveLocale("system", "ja-JP")).toBe("en-US");
    expect(resolveLocale("system", "")).toBe("zh-CN");
    expect(resolveLocale("en-US", "zh-CN")).toBe("en-US");
    expect(resolveLocale("zh-CN", "en-US")).toBe("zh-CN");
  });

  it("persists explicit locale, clears storage for system, and notifies subscribers", () => {
    let notified = 0;
    const unsubscribe = subscribeLanguagePref(() => {
      notified += 1;
    });

    expect(readLanguagePref()).toBe("system");
    writeLanguagePref("en-US");
    expect(storage.getItem(LOCALE_STORAGE_KEY)).toBe("en-US");
    expect(readLanguagePref()).toBe("en-US");
    expect(notified).toBe(1);

    writeLanguagePref("system");
    expect(storage.getItem(LOCALE_STORAGE_KEY)).toBeNull();
    expect(readLanguagePref()).toBe("system");
    expect(notified).toBe(2);

    unsubscribe();
  });

  it("invokes sync handler and desktop IPC bridge on locale change", () => {
    const synced: string[] = [];
    const ipcCalls: string[] = [];
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener() {},
        removeEventListener() {},
        __HAOAGENT_SET_LOCALE__: async (pref: string) => {
          ipcCalls.push(pref);
        },
      },
      configurable: true,
      writable: true,
    });
    registerLocaleSyncHandler((pref) => synced.push(pref));

    writeLanguagePref("en-US");
    notifyDesktopLocale("zh-CN");

    expect(synced).toEqual(["en-US"]);
    expect(ipcCalls).toEqual(["en-US", "zh-CN"]);
  });
});
