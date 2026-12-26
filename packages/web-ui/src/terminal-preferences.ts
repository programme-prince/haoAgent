import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  SYSTEM_MONO_FONT_LEGACY,
  type TerminalPreferencesConfig,
  type TerminalPreferencesPatch,
  type TerminalShell,
} from "@haoagent/shared";

export const shellNames: Record<TerminalShell, string> = {
  powershell: "PowerShell", cmd: "CMD", wsl: "WSL", "git-bash": "Git Bash", shell: "Shell", ssh: "SSH",
};
export const systemMonoFont = "system";
export const fonts = [systemMonoFont, "Consolas", "Cascadia Mono", "Courier New", "JetBrains Mono"];
export const defaultFont = "Cascadia Mono";
export const defaultFontSize = 14;
export const storageKey = "haoagent:terminal:preferences:v2";
const settingsMigrationKey = "haoagent:terminal:settings-migrated:v1";
// v1 stored the old appearance defaults (system monospace / 13px). It is migrated once, and
// font/size are dropped so existing profiles also start from the new defaults.
const legacyStorageKey = "haoagent:terminal:preferences";
const shellIds: TerminalShell[] = ["powershell", "cmd", "wsl", "git-bash"];

export type LocalTerminalPreferencesValue = {
  dark: boolean;
  font: string;
  size: number;
  shell: TerminalShell;
  directory: string;
  key: string;
};

export function mergeTerminalPreferencesWithConfig(
  local: LocalTerminalPreferencesValue,
  config?: TerminalPreferencesConfig | null,
  isWindows = Boolean(typeof window !== "undefined" && window.__HAOAGENT_TERMINAL__?.windows)
): LocalTerminalPreferencesValue {
  if (!config) return local;
  const normalizedFont = config.fontFamily === SYSTEM_MONO_FONT_LEGACY ? systemMonoFont : config.fontFamily;
  const font = !normalizedFont
    ? systemMonoFont
    : normalizedFont;
  const size = Number.isFinite(config.fontSize) && config.fontSize >= 10 && config.fontSize <= 28
    ? Math.round(config.fontSize)
    : local.size;
  const shell: TerminalShell = isWindows
    ? (shellIds.includes(config.defaultShell as TerminalShell) ? config.defaultShell as TerminalShell : local.shell)
    : "shell";
  return {
    dark: config.theme === "dark",
    font,
    size,
    shell,
    directory: config.defaultDirectory,
    key: local.key,
  };
}

export function buildLegacyTerminalMigrationPatch(
  local: LocalTerminalPreferencesValue,
  config: TerminalPreferencesConfig
): TerminalPreferencesPatch | null {
  try {
    if (localStorage.getItem(settingsMigrationKey) === "1") return null;
    const raw = localStorage.getItem(storageKey);
    if (!raw) {
      localStorage.setItem(settingsMigrationKey, "1");
      return null;
    }
    const patch: TerminalPreferencesPatch = {};
    const configIsDefault =
      config.theme === "dark" &&
      config.fontFamily === "" &&
      config.fontSize === 13 &&
      config.defaultShell === "" &&
      config.defaultDirectory === "";
    if (configIsDefault) {
      patch.theme = local.dark ? "dark" : "light";
      patch.fontFamily = local.font === systemMonoFont ? "" : local.font;
      patch.fontSize = Math.max(10, Math.min(28, Math.round(local.size)));
      if (local.shell) patch.defaultShell = local.shell;
      if (local.directory) patch.defaultDirectory = local.directory;
    }
    localStorage.setItem(settingsMigrationKey, "1");
    return Object.keys(patch).length > 0 ? patch : null;
  } catch {
    return null;
  }
}

export function clearLegacyTerminalMigrationFlag(): void {
  try {
    localStorage.removeItem(settingsMigrationKey);
  } catch {
    // ignore storage errors
  }
}

function getItem(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function parse(raw: string | null): Record<string, unknown> {
  try {
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}
export function loadTerminalPreferences() {
  const stored = getItem(storageKey);
  // v1 appearance choices are intentionally dropped so existing profiles also pick up
  // the new defaults; shell, directory, shortcut and theme are kept.
  const legacy = stored === null ? parse(getItem(legacyStorageKey)) : {};
  const raw = stored === null ? { ...legacy, font: defaultFont, size: defaultFontSize } : parse(stored);
  if (stored === null && Object.keys(legacy).length > 0) {
    // Persist immediately so the v1 key is only consulted once.
    try { localStorage.setItem(storageKey, JSON.stringify(raw)); } catch { /* storage unavailable */ }
  }
  const shell = String(raw.shell);
  const font = raw.font === SYSTEM_MONO_FONT_LEGACY ? systemMonoFont : raw.font;
  return {
    dark: raw.dark === true,
    font: typeof font === "string" && fonts.includes(font) ? font : defaultFont,
    size: typeof raw.size === "number" && Number.isInteger(raw.size) && raw.size >= 10 && raw.size <= 28 ? raw.size : defaultFontSize,
    shell: (window.__HAOAGENT_TERMINAL__?.windows ? (shellIds.includes(shell as TerminalShell) ? shell : "powershell") : "shell") as TerminalShell,
    directory: typeof raw.directory === "string" ? raw.directory : "",
    key: typeof raw.key === "string" && /^[A-Z]?$/.test(raw.key) ? raw.key : "A",
  };
}
export function useTerminalPreferences(
  config?: TerminalPreferencesConfig,
  onSaveConfig?: (patch: TerminalPreferencesPatch) => Promise<void> | void
) {
  const [localValue, setLocalValue] = useState(loadTerminalPreferences);
  const [shells, setShells] = useState<TerminalShell[]>(window.__HAOAGENT_TERMINAL__?.windows ? ["powershell", "cmd"] : ["shell"]);
  useEffect(() => { void window.__HAOAGENT_TERMINAL__?.shells().then(setShells); }, []);
  const [home, setHome] = useState("");
  useEffect(() => { void window.__HAOAGENT_TERMINAL__?.home().then(setHome); }, []);
  const migratedRef = useRef(false);
  const onSaveConfigRef = useRef(onSaveConfig);
  onSaveConfigRef.current = onSaveConfig;
  useEffect(() => {
    if (!config || !onSaveConfigRef.current || migratedRef.current) return;
    migratedRef.current = true;
    const patch = buildLegacyTerminalMigrationPatch(localValue, config);
    if (patch) {
      void Promise.resolve(onSaveConfigRef.current(patch)).catch(() => {
        clearLegacyTerminalMigrationFlag();
      });
    }
  }, [config, localValue]);
  const value = useMemo(
    () => mergeTerminalPreferencesWithConfig(localValue, config),
    [localValue, config]
  );
  const save = useCallback((next: LocalTerminalPreferencesValue) => {
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* storage unavailable */ }
    setLocalValue(next);
    if (onSaveConfigRef.current) {
      void Promise.resolve(onSaveConfigRef.current({
        theme: next.dark ? "dark" : "light",
        fontFamily: next.font === systemMonoFont ? "" : next.font,
        fontSize: Math.max(10, Math.min(28, Math.round(next.size))),
        defaultShell: next.shell,
        defaultDirectory: next.directory,
      })).catch(() => {});
    }
  }, []);
  return { value, home, save, shells };
}
export type TerminalPreferences = ReturnType<typeof useTerminalPreferences>;
