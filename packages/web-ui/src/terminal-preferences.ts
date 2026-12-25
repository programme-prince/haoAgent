import { useEffect, useState } from "react";

import { SYSTEM_MONO_FONT_LEGACY, type TerminalShell } from "@haoagent/shared";

export const shellNames: Record<TerminalShell, string> = {
  powershell: "PowerShell", cmd: "CMD", wsl: "WSL", "git-bash": "Git Bash", shell: "Shell", ssh: "SSH",
};
export const systemMonoFont = "system";
export const fonts = [systemMonoFont, "Consolas", "Cascadia Mono", "Courier New", "JetBrains Mono"];
export const defaultFont = "Cascadia Mono";
export const defaultFontSize = 14;
export const storageKey = "haoagent:terminal:preferences:v2";
// v1 stored the old appearance defaults (system monospace / 13px). It is migrated once, and
// font/size are dropped so existing profiles also start from the new defaults.
const legacyStorageKey = "haoagent:terminal:preferences";
const shellIds: TerminalShell[] = ["powershell", "cmd", "wsl", "git-bash"];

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
    size: typeof raw.size === "number" && Number.isInteger(raw.size) && raw.size >= 11 && raw.size <= 24 ? raw.size : defaultFontSize,
    shell: (window.__HAOAGENT_TERMINAL__?.windows ? (shellIds.includes(shell as TerminalShell) ? shell : "powershell") : "shell") as TerminalShell,
    directory: typeof raw.directory === "string" ? raw.directory : "",
    key: typeof raw.key === "string" && /^[A-Z]?$/.test(raw.key) ? raw.key : "A",
  };
}
export function useTerminalPreferences() {
  const [value, setValue] = useState(loadTerminalPreferences);
  const [shells, setShells] = useState<TerminalShell[]>(window.__HAOAGENT_TERMINAL__?.windows ? ["powershell", "cmd"] : ["shell"]);
  useEffect(() => { void window.__HAOAGENT_TERMINAL__?.shells().then(setShells); }, []);
  const [home, setHome] = useState("");
  useEffect(() => { void window.__HAOAGENT_TERMINAL__?.home().then(setHome); }, []);
  function save(next: typeof value) {
    localStorage.setItem(storageKey, JSON.stringify(next));
    setValue(next);
  }
  return { value, home, save, shells };
}
export type TerminalPreferences = ReturnType<typeof useTerminalPreferences>;
