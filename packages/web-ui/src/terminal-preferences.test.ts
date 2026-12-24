import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFont, defaultFontSize, loadTerminalPreferences, storageKey, systemMonoFont } from "./terminal-preferences.js";

function storage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

function stub(stored: Record<string, string>, windows = true) {
  const store = storage(stored);
  vi.stubGlobal("localStorage", store);
  vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: windows ? { windows } : undefined });
  return store;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("terminal preferences defaults", () => {
  it("uses Cascadia Mono at 14px for a fresh profile", () => {
    stub({});
    const value = loadTerminalPreferences();
    expect(value.font).toBe(defaultFont);
    expect(value.font).toBe("Cascadia Mono");
    expect(value.size).toBe(defaultFontSize);
    expect(value.size).toBe(14);
  });

  it("ignores the v1 appearance values and keeps the rest of the legacy profile", () => {
    const store = stub({
      "haoagent:terminal:preferences": JSON.stringify({ dark: true, font: "Consolas", size: 16, key: "J", directory: "D:/work", shell: "cmd" }),
    });
    const value = loadTerminalPreferences();
    expect(value.font).toBe(defaultFont);
    expect(value.size).toBe(defaultFontSize);
    expect(value.dark).toBe(true);
    expect(value.key).toBe("J");
    expect(value.directory).toBe("D:/work");
    expect(value.shell).toBe("cmd");
    // Migrated once so the legacy key is not consulted again.
    expect(JSON.parse(store.data.get(storageKey)!).font).toBe(defaultFont);
  });

  it("respects an explicit choice saved under the v2 key", () => {
    stub({ [storageKey]: JSON.stringify({ font: "Consolas", size: 16, dark: false }) });
    const value = loadTerminalPreferences();
    expect(value.font).toBe("Consolas");
    expect(value.size).toBe(16);
  });

  it("keeps system monospace selected for legacy and current v2 font values", () => {
    for (const font of ["系统等宽", systemMonoFont]) {
      stub({ [storageKey]: JSON.stringify({ font }) });
      expect(loadTerminalPreferences().font).toBe(systemMonoFont);
    }
  });

  it("falls back to the new defaults when v2 holds invalid appearance values", () => {
    stub({ [storageKey]: JSON.stringify({ font: "Comic Sans", size: 99 }) });
    const value = loadTerminalPreferences();
    expect(value.font).toBe(defaultFont);
    expect(value.size).toBe(defaultFontSize);
  });

  it("survives corrupt or non-object storage payloads", () => {
    stub({ [storageKey]: "{not json" });
    expect(loadTerminalPreferences().size).toBe(defaultFontSize);
    stub({ [storageKey]: "[1,2,3]" });
    expect(loadTerminalPreferences().font).toBe(defaultFont);
  });
});
