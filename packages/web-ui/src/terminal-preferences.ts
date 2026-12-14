import { useEffect, useState } from "react";

import type { TerminalShell } from "@haoagent/shared";

export const shellNames: Record<TerminalShell, string> = {
  powershell: "PowerShell", cmd: "CMD", wsl: "WSL", "git-bash": "Git Bash", shell: "Shell",
};
export const fonts = ["系统等宽", "Consolas", "Cascadia Mono", "Courier New", "JetBrains Mono"];
const storageKey = "haoagent:terminal:preferences";
function read() {
  let raw;
  try { raw = JSON.parse(localStorage.getItem(storageKey) || "{}"); } catch { /* fresh profile */ }
  return {
    dark: raw?.dark === true,
    font: fonts.includes(raw?.font) ? raw.font as string : fonts[0],
    size: Number.isInteger(raw?.size) && raw.size >= 11 && raw.size <= 24 ? raw.size as number : 13,
    shell: (window.__HAOAGENT_TERMINAL__?.windows ? ["powershell", "cmd", "wsl", "git-bash"].includes(raw?.shell) ? raw.shell : "powershell" : "shell") as TerminalShell,
    directory: typeof raw?.directory === "string" ? raw.directory as string : "",
    key: typeof raw?.key === "string" && /^[A-Z]?$/.test(raw.key) ? raw.key as string : "A",
  };
}
export function useTerminalPreferences() {
  const [value, setValue] = useState(read);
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
