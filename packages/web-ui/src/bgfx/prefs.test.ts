import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BGFX_STORAGE_KEY,
  DEFAULT_BGFX_PREFS,
  _resetBgFxPrefsCacheForTest,
  readBgFxPrefs,
  subscribeBgFxPrefs,
  subscribeHeartDance,
  triggerHeartDance,
  writeBgFxPrefs,
} from "./prefs.js";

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

describe("bgfx prefs store", () => {
  const originalWindow = globalThis.window;
  let storage: ReturnType<typeof createMockStorage>;

  beforeEach(() => {
    storage = createMockStorage();
    _resetBgFxPrefsCacheForTest();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    _resetBgFxPrefsCacheForTest();
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("returns default preferences when storage is empty", () => {
    expect(readBgFxPrefs()).toEqual(DEFAULT_BGFX_PREFS);
    expect(readBgFxPrefs()).toBe(readBgFxPrefs());
  });

  it("falls back to defaults on invalid JSON", () => {
    storage.setItem(BGFX_STORAGE_KEY, "{not valid json");
    expect(readBgFxPrefs()).toEqual(DEFAULT_BGFX_PREFS);
  });

  it("falls back invalid mode and invalid field types per field", () => {
    storage.setItem(
      BGFX_STORAGE_KEY,
      JSON.stringify({
        enabled: "yes",
        mode: "invalid-mode",
        intensity: "extreme",
        dimReadingColumn: 1,
        scope: "everywhere",
        fileViewMode: "opaque",
        text: "hello\nworld",
      }),
    );
    expect(readBgFxPrefs()).toEqual({
      enabled: true,
      mode: "code",
      intensity: "soft",
      dimReadingColumn: true,
      scope: "workbench",
      fileViewMode: "sides",
      text: "hello world",
    });
  });

  it("persists scope and fileViewMode updates", () => {
    writeBgFxPrefs({ scope: "chat", fileViewMode: "translucent" });
    _resetBgFxPrefsCacheForTest();
    expect(readBgFxPrefs()).toEqual({
      ...DEFAULT_BGFX_PREFS,
      scope: "chat",
      fileViewMode: "translucent",
    });
  });

  it("truncates overly long text to 64 characters", () => {
    const longText = "字".repeat(80);
    storage.setItem(BGFX_STORAGE_KEY, JSON.stringify({ text: longText }));
    expect(readBgFxPrefs().text).toHaveLength(64);
  });

  it("persists partial updates and notifies subscribers", () => {
    const listener = vi.fn();
    const unsub = subscribeBgFxPrefs(listener);

    writeBgFxPrefs({ mode: "koi", intensity: "normal" });
    expect(listener).toHaveBeenCalledTimes(1);

    _resetBgFxPrefsCacheForTest();
    expect(readBgFxPrefs()).toEqual({
      ...DEFAULT_BGFX_PREFS,
      mode: "koi",
      intensity: "normal",
    });

    unsub();
    writeBgFxPrefs({ enabled: false });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("dispatches heart dance events to active subscribers", () => {
    const onHeart = vi.fn();
    const unsub = subscribeHeartDance(onHeart);
    triggerHeartDance();
    expect(onHeart).toHaveBeenCalledTimes(1);
    unsub();
    triggerHeartDance();
    expect(onHeart).toHaveBeenCalledTimes(1);
  });
});
