import { useEffect, useRef, useState } from "react";
import {
  validRemoteCwd,
  type DesktopTerminal,
  type RemoteHostSummary,
  type TerminalActivitySnapshot,
  type TerminalAgentId,
  type TerminalAgentLaunch,
  type TerminalAgentSessionMode,
  type TerminalControlOwner,
  type TerminalRecoveryKind,
  type TerminalShell,
} from "@haoagent/shared";
import { matchShortcutEvent } from "./shortcuts/registry.js";
import { shellNames } from "./terminal-preferences.js";
import { tr } from "./i18n/tr.js";
import { confirmDialog } from "./app-dialog.js";
import { splitPane, removePane, resizeSplit, type Layout, type Axis } from "./terminal-layout.js";
import { createInitialTerminalActivity, paneHasRunningWork, pickHighestPriorityActivity } from "./terminal-status.js";
import {
  clearPersistedTerminalState,
  loadPersistedTerminalState,
  reconcilePaneRecovery,
  savePersistedTerminalState,
} from "./terminal-recovery.js";

declare global {
  interface Window {
    readonly __HAOAGENT_TERMINAL__?: DesktopTerminal;
    readonly __HAOAGENT_CHOOSE_PROJECT__?: () => Promise<string | null>;
  }
}

export type TerminalPaneAgent = TerminalAgentLaunch & {
  displayName: string;
  sourceChannelName?: string;
};

export type Pane = {
  id: string; channelId: string; cwd: string; shell: TerminalShell; title: string;
  hostId?: string;
  wslDistro?: string;
  persist?: boolean;
  leaseId?: string;
  status: "starting" | "running" | "exited";
  activity: TerminalActivitySnapshot;
  controlOwner: TerminalControlOwner;
  recoveryKind: TerminalRecoveryKind;
  historySnapshot?: string;
  historyTruncated?: boolean;
  pid?: number; code?: number; error?: string;
  agent?: TerminalPaneAgent;
};

export interface CreateAgentTerminalOptions {
  agent: TerminalAgentId;
  cwd?: string;
  mode?: TerminalAgentSessionMode;
  resumeSessionId?: string;
  binaryOverride?: string;
  sourceChannelName?: string;
  /** Open the terminal dock on the new session instead of leaving it collapsed. */
  expand?: boolean;
}

const agentDisplayNames: Record<TerminalAgentId, string> = {
  codex: "Codex CLI",
  claude: "Claude Code",
  opencode: "OpenCode CLI",
  pi: "Pi CLI",
  dsh: "DeepSeek Harness",
  antigravity: "Antigravity CLI",
};

export type Group = { root: string; id: string; channelId: string; cwd: string; layout: Layout; focus: string; panes: Pane[] };
export type ShellTab = Group & Pick<Pane, "title" | "status" | "pid" | "activity">;

export interface RemoteTerminalContext {
  hostId?: string;
  host?: RemoteHostSummary;
  onHostUnavailable?: () => void;
}

export function floatingScopeKey(channelId: string, hostId?: string): string {
  return JSON.stringify([channelId, hostId ?? ""]);
}

export function resolveRemoteTerminalDir(directory?: string, fallbackCwd?: string): string {
  if (validRemoteCwd(directory)) return directory;
  if (validRemoteCwd(fallbackCwd)) return fallbackCwd;
  return "/";
}

export type TerminalCreatePlan =
  | { kind: "noop" }
  | { kind: "host-unavailable" }
  | { kind: "remote"; host: RemoteHostSummary; cwd: string }
  | { kind: "local"; shell: TerminalShell; cwd: string };

export function resolveTerminalCreatePlan(input: {
  hasBridge: boolean;
  channelId: string;
  cwd: string;
  shell: TerminalShell;
  directory: string;
  child?: string;
  remoteContext?: RemoteTerminalContext;
}): TerminalCreatePlan {
  if (!input.hasBridge || !input.channelId) return { kind: "noop" };
  if (input.remoteContext?.hostId) {
    if (input.child) return { kind: "noop" };
    if (!input.remoteContext.host) return { kind: "host-unavailable" };
    return {
      kind: "remote",
      host: input.remoteContext.host,
      cwd: resolveRemoteTerminalDir(input.directory, input.cwd),
    };
  }
  if (!input.cwd || input.shell === "ssh") return { kind: "noop" };
  return { kind: "local", shell: input.shell, cwd: input.directory };
}

export function pickFloatingToggleTarget(
  localTabs: Group[],
  lastVisibleId: string | undefined,
  hostId?: string,
  fallbackLastVisibleId?: string
): Group | undefined {
  const candidates = hostId
    ? localTabs.filter(t => t.panes.some(p => p.hostId === hostId))
    : localTabs.filter(t => !t.panes.some(p => p.hostId));
  if (candidates.length === 0) return undefined;
  return (
    candidates.find(t => t.id === lastVisibleId) ??
    (fallbackLastVisibleId ? candidates.find(t => t.id === fallbackLastVisibleId) : undefined) ??
    candidates[candidates.length - 1]
  );
}

export function pickNextFloatingTabAfterClose(
  remaining: Group[],
  closingHostId?: string
): Group | undefined {
  const candidates = closingHostId
    ? remaining.filter(t => t.panes.some(p => p.hostId === closingHostId))
    : remaining.filter(t => !t.panes.some(p => p.hostId));
  return candidates.at(-1);
}

export function resolveSplitPaneSpec(
  currentPane: Pane,
  defaultShell: TerminalShell,
  fallbackCwd: string
): Pick<Pane, "shell" | "cwd"> & Partial<Pick<Pane, "hostId" | "title" | "persist">> {
  const shell = currentPane.agent ? defaultShell : currentPane.shell;
  return {
    shell,
    cwd: currentPane.cwd || fallbackCwd,
    ...(currentPane.hostId ? { hostId: currentPane.hostId, title: currentPane.title } : {}),
    ...(currentPane.persist ? { persist: true } : {}),
  };
}

export function useTerminals(
  channelId: string,
  cwd: string,
  enabled: boolean,
  defaultShell: TerminalShell,
  floating = false,
  onActivate?: () => void,
  remoteContext?: RemoteTerminalContext,
  toggleDockChord?: string | null
) {
  const child = window.__HAOAGENT_WINDOW__?.channelId;
  const bridge = floating && child ? undefined : window.__HAOAGENT_TERMINAL__;
  const [groups, setTabs] = useState<Group[]>([]);
  const tabs: ShellTab[] = groups.map(g => {
    const pane = g.panes.find(p => p.id === g.focus)!;
    return {
      ...g,
      title: pane.title + (g.panes.length > 1 ? tr("chat:terminalClose.paneCount", { count: g.panes.length }) : ""),
      pid: pane.pid,
      status: g.panes.find(p => p.status !== "exited")?.status ?? "exited",
      activity: pickHighestPriorityActivity(g.panes.map(p => p.activity)),
    };
  });
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState("");
  const [dockHeight, setDockHeight] = useState(246);
  const persistentRef = useRef(false);
  const hydratedRef = useRef(false);
  const lastVisible = useRef(new Map<string, string>());
  const counter = useRef(0);
  const key = JSON.stringify([channelId, floating ? "" : cwd]);
  const local = tabs.filter(t => t.channelId === channelId && (floating || t.root === cwd));
  const active = enabled ? local.find(t => t.id === (expanded || selected[key])) : undefined;
  const available = !!(bridge && enabled && channelId && cwd);

  useEffect(() => {
    if (child || !bridge || hydratedRef.current) return;
    hydratedRef.current = true;
    let alive = true;
    void bridge.listSessions().then(({ persistent, sessions }) => {
      if (!alive || !persistent) return;
      persistentRef.current = true;
      const saved = loadPersistedTerminalState(floating);
      if (!saved) return;
      const daemonById = new Map(sessions.map(s => [s.id, s]));
      let maxNum = 0;
      const restoredGroups: Group[] = saved.groups.filter(g => !window.__HAOAGENT_WINDOW__?.detached.includes(g.channelId)).map(g => {
        const panes: Pane[] = g.panes.map(p => {
          const match = p.title.match(/(\d+)$/);
          if (match) maxNum = Math.max(maxNum, Number(match[1]));
          const reconciled = reconcilePaneRecovery(p, daemonById);
          const isReadonly = reconciled.recoveryKind === "readonly_history";
          return {
            id: reconciled.pane.id,
            channelId: reconciled.pane.channelId,
            cwd: reconciled.pane.cwd,
            shell: reconciled.pane.shell,
            title: reconciled.pane.title,
            agent: reconciled.pane.agent,
            status: isReadonly ? "exited" : "starting",
            recoveryKind: reconciled.recoveryKind,
            historySnapshot: reconciled.pane.historySnapshot,
            historyTruncated: reconciled.pane.historyTruncated,
            pid: reconciled.daemonSession?.pid,
            code: reconciled.pane.code,
            error: reconciled.pane.error,
            controlOwner: "user",
            activity: isReadonly
              ? {
                  state: reconciled.pane.code === 0 ? "completed" : "error",
                  source: "structured",
                  reason: reconciled.pane.error || tr("terminal:terminalLib.exitReadonlySnapshot"),
                  unread: false,
                  updatedAt: reconciled.pane.savedAt,
                }
              : createInitialTerminalActivity(),
          };
        });
        const validFocus = panes.some(p => p.id === g.focus) ? g.focus : panes[0].id;
        return {
          id: g.id,
          root: g.root,
          channelId: g.channelId,
          cwd: g.cwd,
          layout: g.layout,
          focus: validFocus,
          panes,
        };
      });
      if (maxNum > counter.current) counter.current = maxNum;
      setTabs(prev => (prev.length > 0 ? prev : restoredGroups));
      setSelected(prev => (Object.keys(prev).length > 0 ? prev : saved.selected || {}));
      if (saved.expanded) setExpanded(prev => prev || saved.expanded);
      if (typeof saved.dockHeight === "number" && saved.dockHeight >= 120) {
        setDockHeight(saved.dockHeight);
      }
    }).catch(() => {});
    return () => { alive = false; hydratedRef.current = false; };
  }, [bridge, floating]);

  useEffect(() => {
    if (!persistentRef.current) return;
    const now = Date.now();
    savePersistedTerminalState(floating, {
      version: 1,
      savedAt: now,
      selected,
      expanded,
      dockHeight,
      // Remote PTYs have no local history, lease, or restart-time reattachment.
      groups: groups.filter(g => !g.panes.some(p => p.hostId)).map(g => ({
        id: g.id,
        root: g.root,
        channelId: g.channelId,
        cwd: g.cwd,
        layout: g.layout,
        focus: g.focus,
        panes: g.panes.map(p => ({
          id: p.id,
          channelId: p.channelId,
          cwd: p.cwd,
          shell: p.shell,
          title: p.title,
          agent: p.agent,
          code: p.code,
          error: p.error,
          historySnapshot: p.historySnapshot,
          historyTruncated: p.historyTruncated,
          savedAt: now,
        })),
      })),
    });
  }, [floating, groups, selected, expanded, dockHeight]);
  const select = (id: string, full = false, targetKey = key, hostId?: string) => {
    if (id) {
      const group = floating && hostId === undefined ? groups.find(g => g.id === id) : undefined;
      const resolvedHostId = hostId !== undefined
        ? hostId
        : group
          ? (group.panes.find(p => p.id === group.focus)?.hostId ?? group.panes.find(p => p.hostId)?.hostId)
          : undefined;
      const visibleKey = floating && resolvedHostId
        ? floatingScopeKey(channelId, resolvedHostId)
        : targetKey;
      lastVisible.current.set(visibleKey, id);
      onActivate?.();
      setTabs(prev => prev.map(g => g.id === id
        ? { ...g, panes: g.panes.map(p => p.id === g.focus && p.activity.unread ? { ...p, activity: { ...p.activity, unread: false } } : p) }
        : g));
    }
    setSelected(prev => ({ ...prev, [targetKey]: id }));
    setExpanded(full ? id : "");
  };
  function newPane(shell: TerminalShell, titleOverride?: string): Pane {
    const id = crypto.randomUUID();
    const title = titleOverride ?? `${shellNames[shell]} ${++counter.current}`;
    return { id, channelId, cwd, shell, title, status: "starting", activity: createInitialTerminalActivity(), controlOwner: "user", recoveryKind: "live" };
  }
  function change(id: string, edit: (g: Group) => Group) {
    setTabs(prev => prev.map(g => g.id === id ? edit(g) : g));
  }
  function split(axis: Axis) {
    if (!active) return;
    const currentPane = active.panes.find(p => p.id === active.focus)!;
    const spec = resolveSplitPaneSpec(currentPane, defaultShell, active.cwd);
    const base = newPane(spec.shell, spec.hostId ? spec.title : undefined);
    const pane: Pane = {
      ...base,
      cwd: spec.cwd,
      ...(spec.hostId ? { hostId: spec.hostId, title: spec.title ?? base.title } : {}),
      ...(spec.persist ? { persist: true } : {}),
    };
    change(active.id, g => ({ ...g, layout: splitPane(g.layout, g.focus, pane.id, axis), focus: pane.id, panes: [...g.panes, pane] }));
  }
  function focus(id: string) {
    if (!active) return;
    change(active.id, g => ({
      ...g,
      focus: id,
      panes: g.panes.map(p => p.id === id && p.activity.unread ? { ...p, activity: { ...p.activity, unread: false } } : p),
    }));
  }
  function resize(id: string, ratio: number) {
    if (active) change(active.id, g => ({ ...g, layout: resizeSplit(g.layout, id, ratio) }));
  }
  async function closePane(id: string) {
    if (!active) return;
    const activeId = active.id;
    if (active.panes.length === 1) {
      await close([activeId]);
      return;
    }
    const pane = active.panes.find(p => p.id === id);
    if (
      pane &&
      paneHasRunningWork(pane) &&
      !(await confirmDialog(tr("chat:terminalClose.closePaneMessage"), {
        title: tr("chat:terminalClose.closePaneTitle"),
        confirmLabel: tr("chat:terminalClose.closePaneConfirm"),
        danger: true,
      }))
    ) {
      return;
    }
    change(activeId, g => {
      const panes = g.panes.filter(p => p.id !== id);
      if (panes.length === 0) return g;
      return { ...g, panes, layout: removePane(g.layout, id)!, focus: g.focus === id ? panes.at(-1)!.id : g.focus };
    });
  }
  function create(shell: TerminalShell = defaultShell, directory = cwd) {
    const plan = resolveTerminalCreatePlan({
      hasBridge: Boolean(bridge),
      channelId,
      cwd,
      shell,
      directory,
      child,
      remoteContext,
    });
    if (plan.kind === "host-unavailable") {
      remoteContext?.onHostUnavailable?.();
      return;
    }
    if (plan.kind === "remote") {
      createRemote(plan.host, plan.cwd);
      return;
    }
    if (plan.kind !== "local") return;
    const pane = { ...newPane(plan.shell), cwd: plan.cwd }, id = pane.id;
    setTabs(prev => [...prev, { id, channelId, root: cwd, cwd: plan.cwd, layout: id, focus: id, panes: [pane] }]);
    select(id, !!expanded, key, "");
  }
  function createRemote(host: RemoteHostSummary, directory: string, options?: { persist?: boolean; leaseId?: string }) {
    if (!bridge || !channelId || child) return;
    const targetDir = resolveRemoteTerminalDir(directory, cwd);
    const persist = options?.persist ?? host.persistTerminals;
    const isWsl = host.kind === "wsl" && Boolean(host.wslDistro);
    const title = isWsl
      ? `WSL · ${host.wslDistro}`
      : "SSH · " + host.label + " · " + host.username + "@" + host.host + ":" + host.port;
    const pane: Pane = {
      ...newPane(isWsl ? "wsl" : "ssh", title),
      cwd: targetDir,
      hostId: host.id,
      ...(isWsl ? { wslDistro: host.wslDistro } : {}),
      ...(persist ? { persist: true } : {}),
      ...(options?.leaseId ? { leaseId: options.leaseId } : {}),
    };
    const id = pane.id;
    setTabs(prev => [...prev, { id, channelId, root: cwd, cwd: targetDir, layout: id, focus: id, panes: [pane] }]);
    select(id, !!expanded, key, host.id);
  }
  function createAgent(options: CreateAgentTerminalOptions) {
    const directory = (options.cwd ?? cwd).trim();
    if (!bridge || !enabled || !channelId || !directory) return;
    const mode: TerminalAgentSessionMode = options.mode === "resume" && options.resumeSessionId ? "resume" : "new";
    const displayName = agentDisplayNames[options.agent];
    const id = crypto.randomUUID();
    const title = `${displayName}${mode === "resume" ? tr("chat:terminalClose.resumeSuffix") : ""} ${++counter.current}`;
    const pane: Pane = {
      id,
      channelId,
      cwd: directory,
      shell: defaultShell,
      title,
      status: "starting",
      activity: createInitialTerminalActivity(),
      controlOwner: "user",
      recoveryKind: "live",
      agent: {
        agent: options.agent,
        mode,
        resumeSessionId: mode === "resume" ? options.resumeSessionId : undefined,
        binaryOverride: options.binaryOverride?.trim() || undefined,
        displayName,
        sourceChannelName: options.sourceChannelName,
      },
    };
    setTabs(prev => [...prev, { id, channelId, root: floating ? directory : cwd, cwd: directory, layout: id, focus: id, panes: [pane] }]);
    select(id, Boolean(options.expand) || !!expanded, key, "");
  }
  function toggle() {
    if (active) {
      const activeHostId = active.panes.find(p => p.id === active.focus)?.hostId ?? active.panes.find(p => p.hostId)?.hostId;
      const scopeKey = floating && activeHostId ? floatingScopeKey(channelId, activeHostId) : key;
      lastVisible.current.set(scopeKey, active.id);
      select("");
      return;
    }
    const targetKey = remoteContext?.hostId ? floatingScopeKey(channelId, remoteContext.hostId) : key;
    const target = floating
      ? pickFloatingToggleTarget(
          local,
          lastVisible.current.get(targetKey),
          remoteContext?.hostId,
          lastVisible.current.get(key)
        )
      : (local.find(t => t.id === lastVisible.current.get(key)) ?? local[local.length - 1]);
    if (target) select(target.id);
    else create();
  }
  async function close(ids: string[]): Promise<boolean> {
    // Only confirm when something would actually be interrupted; an idle prompt closes silently.
    const count = tabs.filter(t => ids.includes(t.id)).flatMap(t => t.panes).filter(paneHasRunningWork).length;
    if (
      count &&
      !(await confirmDialog(
        count === 1
          ? tr("chat:terminalClose.singleRunning")
          : tr("chat:terminalClose.multipleRunning", { count }),
        {
          title: tr("chat:terminalClose.closeTitle"),
          confirmLabel: tr("chat:terminalClose.closeConfirm"),
          danger: true,
        }
      ))
    ) {
      return false;
    }
    setTabs(prev => prev.filter(t => !ids.includes(t.id)));
    if (active && ids.includes(active.id)) {
      const remaining = local.filter(t => !ids.includes(t.id));
      if (floating) {
        const closingHostId = active.panes.find(p => p.id === active.focus)?.hostId ?? active.panes.find(p => p.hostId)?.hostId;
        const next = pickNextFloatingTabAfterClose(remaining, closingHostId);
        select(next?.id ?? "", false, key, closingHostId ?? "");
      } else {
        select(remaining.at(-1)?.id ?? "", false);
      }
    }
    return true;
  }
  function update(id: string, patch: Partial<Pane>) {
    setTabs(prev => prev.map(g => ({ ...g, panes: g.panes.map(p => p.id === id ? { ...p, ...patch } : p) })));
  }
  function replaceLayoutId(node: Layout, oldId: string, newId: string): Layout {
    if (typeof node === "string") return node === oldId ? newId : node;
    return { ...node, first: replaceLayoutId(node.first, oldId, newId), second: replaceLayoutId(node.second, oldId, newId) };
  }
  function restartPane(oldId: string) {
    const nextId = crypto.randomUUID();
    setTabs(prev => prev.map(g => {
      if (!g.panes.some(p => p.id === oldId)) return g;
      const panes = g.panes.map(p => p.id === oldId
        ? {
            ...p,
            id: nextId,
            status: "starting" as const,
            activity: createInitialTerminalActivity(),
            controlOwner: "user" as const,
            recoveryKind: "live" as const,
            historySnapshot: undefined,
            historyTruncated: undefined,
            pid: undefined,
            code: undefined,
            error: undefined,
          }
        : p);
      return {
        ...g,
        layout: replaceLayoutId(g.layout, oldId, nextId),
        focus: g.focus === oldId ? nextId : g.focus,
        panes,
      };
    }));
  }
  useEffect(() => {
    if (!available || floating) return;
    // toggleDockChord === null means the user explicitly unbound the action.
    const chord = toggleDockChord === undefined ? "Mod+Backquote" : toggleDockChord;
    if (!chord) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      if (!matchShortcutEvent(e, chord)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [available, floating, toggle, toggleDockChord]);
  function inUse(path: string) {
    const normalize = (s: string) => bridge?.windows ? s.replaceAll("\\", "/").toLowerCase() : s;
    const root = normalize(path).replace(/\/+$/, "");
    return tabs.some(t => !t.panes.some(p => p.hostId) && t.status !== "exited" && (normalize(t.cwd) === root || normalize(t.cwd).startsWith(root + "/")));
  }
  function clearRecoveryHistory() {
    void bridge?.clearHistory().catch(() => {});
    clearPersistedTerminalState();
    setTabs(prev => prev
      .map((g): Group | null => {
        const remaining = g.panes.filter(p => p.recoveryKind !== "readonly_history");
        if (remaining.length === g.panes.length) {
          return { ...g, panes: g.panes.map(p => ({ ...p, historySnapshot: undefined, historyTruncated: undefined })) };
        }
        if (remaining.length === 0) return null;
        let nextLayout: Layout | null = g.layout;
        for (const removed of g.panes.filter(p => p.recoveryKind === "readonly_history")) {
          if (nextLayout) nextLayout = removePane(nextLayout, removed.id);
        }
        if (!nextLayout) return null;
        return {
          ...g,
          layout: nextLayout,
          focus: remaining.some(p => p.id === g.focus) ? g.focus : remaining[remaining.length - 1].id,
          panes: remaining.map(p => ({ ...p, historySnapshot: undefined, historyTruncated: undefined })),
        };
      })
      .filter((g): g is Group => g !== null));
  }
  function clearPaneHistory(paneId: string) {
    void bridge?.clearHistory(paneId).catch(() => {});
    setTabs(prev => prev
      .map(g => {
        const target = g.panes.find(p => p.id === paneId);
        if (!target) return g;
        if (target.recoveryKind === "readonly_history") {
          if (g.panes.length === 1) return null;
          const remaining = g.panes.filter(p => p.id !== paneId);
          const nextLayout = removePane(g.layout, paneId);
          if (!nextLayout) return null;
          return { ...g, layout: nextLayout, focus: g.focus === paneId ? remaining[remaining.length - 1].id : g.focus, panes: remaining };
        }
        return { ...g, panes: g.panes.map(p => p.id === paneId ? { ...p, historySnapshot: undefined, historyTruncated: undefined } : p) };
      })
      .filter((g): g is Group => g !== null));
  }
  function receive(scope: string, next: Group[], selectedId = "") {
    setTabs(prev => [...prev.filter(g => g.channelId !== scope), ...next.map(g => ({
      ...g, panes: g.panes.map((p): Pane => ({ ...p, recoveryKind: p.status === "exited" ? "readonly_history" : "reattached" })),
    }))]);
    setSelected(prev => {
      const result = { ...prev };
      for (const g of next) result[JSON.stringify([scope, g.root])] = selectedId;
      return result;
    });
    setExpanded("");
  }
  return { groups, receive, floating, split, focus, resize, closePane, restartPane, clearRecoveryHistory, clearPaneHistory, dockHeight, setDockHeight, inUse, available, tabs, local, active, expanded, setExpanded, create, createRemote, createAgent, select, toggle, close, update, remoteHost: remoteContext?.host, remoteHostId: remoteContext?.hostId };
}
export type TerminalState = ReturnType<typeof useTerminals>;
