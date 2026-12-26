import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLegacyTerminalMigrationPatch,
  clearLegacyTerminalMigrationFlag,
  defaultFont,
  defaultFontSize,
  loadTerminalPreferences,
  mergeTerminalPreferencesWithConfig,
  storageKey,
  systemMonoFont,
} from "./terminal-preferences.js";
import { cloneDefaultTerminalPreferences } from "@haoagent/shared";

function storage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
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

  it("unifies local terminal preferences with settings.terminal config", () => {
    const local = {
      dark: false,
      font: "Consolas",
      size: 16,
      shell: "powershell" as const,
      directory: "D:/old",
      key: "J",
    };
    const config = {
      ...cloneDefaultTerminalPreferences(),
      theme: "light" as const,
      fontFamily: "JetBrains Mono",
      fontSize: 18,
      defaultShell: "cmd",
      defaultDirectory: "D:/work",
    };
    const merged = mergeTerminalPreferencesWithConfig(local, config, true);
    expect(merged).toEqual({
      dark: false,
      font: "JetBrains Mono",
      size: 18,
      shell: "cmd",
      directory: "D:/work",
      key: "J",
    });

    // Empty fontFamily maps to system monospace
    const sysFont = mergeTerminalPreferencesWithConfig(local, { ...config, fontFamily: "" }, true);
    expect(sysFont.font).toBe(systemMonoFont);

    // Custom non-preset font family from settings.terminal is preserved
    const customFont = mergeTerminalPreferencesWithConfig(local, { ...config, fontFamily: "Fira Code" }, true);
    expect(customFont.font).toBe("Fira Code");
  });

  it("migrates legacy v2 localStorage values once when settings.terminal is at defaults", () => {
    const store = stub({
      [storageKey]: JSON.stringify({ dark: false, font: "Consolas", size: 15, shell: "cmd", directory: "D:/repo" }),
    });
    const local = loadTerminalPreferences();
    const patch = buildLegacyTerminalMigrationPatch(local, cloneDefaultTerminalPreferences());
    expect(patch).toEqual({
      theme: "light",
      fontFamily: "Consolas",
      fontSize: 15,
      defaultShell: "cmd",
      defaultDirectory: "D:/repo",
    });
    expect(store.data.get("haoagent:terminal:settings-migrated:v1")).toBe("1");
    // Second run is a no-op
    expect(buildLegacyTerminalMigrationPatch(local, cloneDefaultTerminalPreferences())).toBeNull();
    // Clearing migration flag on save failure allows retry
    clearLegacyTerminalMigrationFlag();
    expect(store.data.get("haoagent:terminal:settings-migrated:v1")).toBeUndefined();
    expect(buildLegacyTerminalMigrationPatch(local, cloneDefaultTerminalPreferences())).toEqual(patch);
  });
});
