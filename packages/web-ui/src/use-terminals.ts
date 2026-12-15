import { useEffect, useRef, useState } from "react";
import type { DesktopTerminal, TerminalShell } from "@haoagent/shared";

import { shellNames } from "./terminal-preferences.js";
import { splitPane, removePane, resizeSplit, type Layout, type Axis } from "./terminal-layout.js";

declare global {
  interface Window { readonly __HAOAGENT_TERMINAL__?: DesktopTerminal }
}

export type Pane = {
  id: string; channelId: string; cwd: string; shell: TerminalShell; title: string;
  status: "starting" | "running" | "exited";
  pid?: number; code?: number; error?: string;
};

type Group = { root: string; id: string; channelId: string; cwd: string; layout: Layout; focus: string; panes: Pane[] };
export type ShellTab = Group & Pick<Pane, "title" | "status" | "pid">;

export function useTerminals(channelId: string, cwd: string, enabled: boolean, defaultShell: TerminalShell, floating = false, onActivate?: () => void) {
  const bridge = window.__HAOAGENT_TERMINAL__;
  const [groups, setTabs] = useState<Group[]>([]);
  const tabs: ShellTab[] = groups.map(g => {
    const pane = g.panes.find(p => p.id === g.focus)!;
    return { ...g, title: pane.title + (g.panes.length > 1 ? ` · ${g.panes.length} 窗格` : ""), pid: pane.pid,
      status: g.panes.find(p => p.status !== "exited")?.status ?? "exited" };
  });
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState("");
  const lastVisible = useRef(new Map<string, string>());
  const counter = useRef(0);
  const key = JSON.stringify([channelId, floating ? "" : cwd]);
  const local = tabs.filter(t => t.channelId === channelId && (floating || t.root === cwd));
  const active = enabled ? local.find(t => t.id === (expanded || selected[key])) : undefined;
  const available = !!(bridge && enabled && channelId && cwd);
  const select = (id: string, full = false) => {
    if (id) {
      lastVisible.current.set(key, id);
      onActivate?.();
    }
    setSelected(prev => ({ ...prev, [key]: id }));
    setExpanded(full ? id : "");
  };
  function newPane(shell: TerminalShell): Pane {
    const id = crypto.randomUUID();
    const title = `${shellNames[shell]} ${++counter.current}`;
    return { id, channelId, cwd, shell, title, status: "starting" };
  }
  function change(id: string, edit: (g: Group) => Group) {
    setTabs(prev => prev.map(g => g.id === id ? edit(g) : g));
  }
  function split(axis: Axis) {
    if (!active) return;
    const pane = { ...newPane(active.panes.find(p => p.id === active.focus)!.shell), cwd: active.cwd };
    change(active.id, g => ({ ...g, layout: splitPane(g.layout, g.focus, pane.id, axis), focus: pane.id, panes: [...g.panes, pane] }));
  }
  function focus(id: string) {
    if (active && active.focus !== id) change(active.id, g => ({ ...g, focus: id }));
  }
  function resize(id: string, ratio: number) {
    if (active) change(active.id, g => ({ ...g, layout: resizeSplit(g.layout, id, ratio) }));
  }
  function closePane(id: string) {
    if (!active) return;
    if (active.panes.length === 1) return close([active.id]);
    if (active.panes.find(p => p.id === id)?.status !== "exited" && !window.confirm("结束此窗格？其中运行的命令将停止。")) return;
    change(active.id, g => {
      const panes = g.panes.filter(p => p.id !== id);
      return { ...g, panes, layout: removePane(g.layout, id)!, focus: g.focus === id ? panes.at(-1)!.id : g.focus };
    });
  }
  function create(shell: TerminalShell = defaultShell, directory = cwd) {
    if (!available) return;
    const pane = { ...newPane(shell), cwd: directory }, id = pane.id;
    setTabs(prev => [...prev, { id, channelId, root: cwd, cwd: directory, layout: id, focus: id, panes: [pane] }]);
    select(id, !!expanded);
  }
  function toggle() {
    if (active) { lastVisible.current.set(key, active.id); select(""); }
    else if (local.length) select(local.find(t => t.id === lastVisible.current.get(key))?.id ?? local[local.length - 1].id);
    else create();
  }
  function close(ids: string[]) {
    const count = tabs.filter(t => ids.includes(t.id)).flatMap(t => t.panes).filter(p => p.status !== "exited").length;
    if (count && !window.confirm(`结束 ${count} 个终端？其中运行的命令将停止。`)) return false;
    setTabs(prev => prev.filter(t => !ids.includes(t.id)));
    if (active && ids.includes(active.id)) select(local.filter(t => !ids.includes(t.id)).at(-1)?.id ?? "", false);
    return true;
  }
  function update(id: string, patch: Partial<Pane>) {
    setTabs(prev => prev.map(g => ({ ...g, panes: g.panes.map(p => p.id === id ? { ...p, ...patch } : p) })));
  }
  useEffect(() => {
    if (!available || floating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || !e.ctrlKey || e.altKey || e.shiftKey || e.code !== "Backquote" || document.querySelector('[aria-modal="true"]')) return;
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
  return { floating, split, focus, resize, closePane, inUse, available, tabs, local, active, expanded, setExpanded, create, select, toggle, close, update };
}
export type TerminalState = ReturnType<typeof useTerminals>;
