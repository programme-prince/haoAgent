import { useEffect, useRef, useState } from "react";
import type { DesktopTerminal, TerminalShell } from "@haoagent/shared";

declare global {
  interface Window { readonly __HAOAGENT_TERMINAL__?: DesktopTerminal }
}

export type ShellTab = {
  id: string; channelId: string; cwd: string; shell: TerminalShell; title: string;
  status: "starting" | "running" | "exited";
  pid?: number; code?: number; error?: string;
};

export function useTerminals(channelId: string, cwd: string, enabled: boolean) {
  const bridge = window.__HAOAGENT_TERMINAL__;
  const [tabs, setTabs] = useState<ShellTab[]>([]);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState("");
  const lastVisible = useRef(new Map<string, string>());
  const counter = useRef(0);
  const key = JSON.stringify([channelId, cwd]);
  const local = tabs.filter(t => t.channelId === channelId && t.cwd === cwd);
  const active = enabled ? local.find(t => t.id === (expanded || selected[key])) : undefined;
  const available = !!(bridge && enabled && channelId && cwd);
  const select = (id: string, full = false) => {
    if (id) lastVisible.current.set(key, id);
    setSelected(prev => ({ ...prev, [key]: id }));
    setExpanded(full ? id : "");
  };
  function create(shell: TerminalShell = bridge?.windows ? "powershell" : "shell") {
    if (!available) return;
    const id = crypto.randomUUID();
    const title = `${shell === "powershell" ? "PowerShell" : shell === "cmd" ? "CMD" : "Shell"} ${++counter.current}`;
    setTabs(prev => [...prev, { id, channelId, cwd, shell, title, status: "starting" }]);
    select(id, !!expanded);
  }
  function toggle() {
    if (active) { lastVisible.current.set(key, active.id); select(""); }
    else if (local.length) select(local.find(t => t.id === lastVisible.current.get(key))?.id ?? local[local.length - 1].id);
    else create();
  }
  function close(ids: string[]) {
    const count = tabs.filter(t => ids.includes(t.id) && t.status !== "exited").length;
    if (count && !window.confirm(`结束 ${count} 个终端？其中运行的命令将停止。`)) return false;
    setTabs(prev => prev.filter(t => !ids.includes(t.id)));
    if (active && ids.includes(active.id)) select(local.filter(t => !ids.includes(t.id)).at(-1)?.id ?? "", false);
    return true;
  }
  function update(id: string, patch: Partial<ShellTab>) {
    setTabs(prev => prev.map(t => t.id === id ? { ...t, ...patch } : t));
  }
  useEffect(() => {
    if (!available) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.shiftKey || e.code !== "Backquote" || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  function inUse(path: string) {
    const normalize = (s: string) => bridge?.windows ? s.replaceAll("\\", "/").toLowerCase() : s;
    const root = normalize(path).replace(/\/+$/, "");
    return tabs.some(t => t.status !== "exited" && (normalize(t.cwd) === root || normalize(t.cwd).startsWith(root + "/")));
  }
  return { inUse, available, tabs, local, active, expanded, setExpanded, create, select, toggle, close, update };
}
export type TerminalState = ReturnType<typeof useTerminals>;
