import { ownsSession } from "./session-window.js";
import { useSyncExternalStore } from "react";
import type { ChannelRecord, DesktopTerminal, ProjectRecord, ProjectRun } from "@haoagent/shared";
import { api } from "./api.js";
import { confirmDialog } from "./app-dialog.js";
import { tr } from "./i18n/tr.js";

export function listProjectActions(project: ProjectRecord) {
  return project.preferences?.actions ?? [];
}

type View = ProjectRun & { log?: string };
const listeners = new Set<() => void>();
const views = new Map<string, View>();
const attaching = new Set<string>();
const starting = new Set<string>();
const size = { cols: 120, rows: 32 };
function publish(view: View) {
  views.set(view.channelId, view);
  for (const notify of listeners) notify();
}
function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function waiting(run?: ProjectRun) {
  return !!run?.initialization && run.status !== "skipped" && run.status !== "succeeded";
}
export function useProjectRun(channelId: string, cwd: string) {
  return useSyncExternalStore(subscribe, () => Array.from(views.values()).find(run => run.cwd === cwd && waiting(run)) ?? views.get(channelId));
}
export function active(run: ProjectRun) {
  return run.status === "running" || run.status === "cancelling";
}
function plain(text: string) {
  return text.replace(/\x1b\][^\x07]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "").slice(-32768);
}
async function finish(view: View, code: number, error?: string) {
  const { id, channelId } = view;
  try {
    const { run } = await api.updateProjectRun({ type: "exit", id, code, error: error?.slice(0, 1024) });
    const latest = views.get(channelId);
    if (latest?.id === id) publish({ ...run, log: latest.log });
  } catch (e) {
    if (views.get(channelId)?.id === id) {
      publish({ ...view, error: tr("projects:projectActionsLib.resultNotSynced", { error: String(e) }) });
    }
  }
}
let listening = false;
function listen(bridge: DesktopTerminal) {
  if (listening) return;
  listening = true;
  bridge.listen((id, event) => {
    const view = Array.from(views.values()).find(v => v.id === id && active(v));
    if (!view) return;
    if (event.type === "output") {
      bridge.send(id, { type: "ack" });
      publish({ ...view, log: plain((view.log ?? "") + event.data) });
    } else if (event.type === "exit") void finish(view, event.code, event.error);
  });
}
async function register(bridge: DesktopTerminal, run: ProjectRun) {
  const { terminal } = await api.registerTerminal({ id: run.id, title: run.action.name, cwd: run.cwd,
    channelId: run.channelId, isAgentCli: false, shell: bridge.windows ? "powershell" : "shell", alive: true, controlOwner: "human_takeover" });
  if (terminal.controlOwner !== "human_takeover") throw new Error(tr("projects:projectActionsLib.noTerminalControl"));
}

// Reconnection only attaches to an existing attempt. A missing PTY never implies success.
export async function recoverProjectRuns() {
  const bridge = window.__HAOAGENT_TERMINAL__;
  if (bridge) listen(bridge);
  const before = new Map(views);
  const { runs } = await api.projectRuns();
  await Promise.all(runs.map(async run => {
    const { channelId, id } = run;
    if (!ownsSession(channelId)) return;
    const prev = views.get(channelId);
    if (prev !== before.get(channelId) || starting.has(channelId) || attaching.has(id) || (prev?.id === id && !active(prev) && prev.status === run.status)) return;
    attaching.add(id);
    publish({ ...run, log: prev?.id === id ? prev.log : undefined });
    try {
      if (!bridge || run.status === "pending") return;
      const snapshot = await bridge.attach(id, size.cols, size.rows, channelId);
      const current = views.get(channelId);
      if (current?.id !== id || current.status !== run.status) return;
      const view = { ...run, log: plain(snapshot.snapshot ?? "") };
      publish(view);
      if (!active(run)) return;
      if (!snapshot.found || snapshot.status !== "running") {
        await finish(view, snapshot.exitCode ?? -1, snapshot.error || (!snapshot.found ? tr("projects:projectActionsLib.terminalNotFound") : undefined));
      } else if (run.status === "cancelling") bridge.send(id, { type: "stop" });
      else await register(bridge, run);
    } finally { attaching.delete(id); }
  }));
}

/** Shared by the composer and command palette. Always confirm the exact saved action and bound cwd. */
export async function executeProjectAction(project: ProjectRecord, channel: ChannelRecord, actionId: string, initialization?: ProjectRun) {
  if (!ownsSession(channel.id)) throw new Error(tr("projects:projectActionsLib.notSessionWindow"));
  if (initialization) publish(initialization);
  const bridge = window.__HAOAGENT_TERMINAL__;
  if (!bridge) throw new Error(tr("projects:projectActionsLib.desktopOnly"));
  if (starting.has(channel.id)) return;
  const action = listProjectActions(project).find(item => item.id === actionId);
  if (!action || project.id !== channel.projectId || !channel.workspaceRoot) throw new Error(tr("projects:projectActionsLib.unavailable"));
  const cwd = channel.workspaceRoot;
  const shell = bridge.windows ? "powershell" : "shell";
  if (
    !(await confirmDialog(
      tr("projects:projectActionsLib.runConfirm", {
        name: action.name,
        project: project.name,
        cwd,
        shell: bridge.windows ? "PowerShell" : "/bin/sh",
        command: action.command,
      }),
      {
        title: tr("projects:projectActionsLib.runTitle"),
        confirmLabel: tr("projects:projectActionsLib.runConfirmLabel"),
      }
    ))
  ) {
    return;
  }
  starting.add(channel.id);
  try {
    listen(bridge);
    const { run } = await api.updateProjectRun({ type: "start", channelId: channel.id, projectId: project.id, cwd, action, initializationId: initialization?.id });
    publish(run);
    try {
      await register(bridge, run);
      if (views.get(channel.id)?.status === "cancelling") return await finish(run, -1);
      await bridge.start({ id: run.id, channelId: channel.id, cwd, shell, projectCommand: action.command, ...size });
      if (views.get(channel.id)?.status === "cancelling") bridge.send(run.id, { type: "stop" });
    } catch (e) { await finish(run, -1, String(e)); }
  } finally { starting.delete(channel.id); }
}

export async function skipInitialization(view: View) {
  if (
    !(await confirmDialog(tr("projects:projectActionsLib.skipConfirm", { name: view.action.name, cwd: view.cwd }), {
      title: tr("projects:projectActionsLib.skipTitle"),
      confirmLabel: tr("projects:projectActionsLib.skipConfirmLabel"),
    }))
  ) {
    return;
  }
  const { run } = await api.updateProjectRun({ type: "skip", id: view.id });
  publish({ ...run, log: view.log });
}

export async function cancelProjectRun(view: View) {
  if (!window.__HAOAGENT_TERMINAL__) throw new Error(tr("projects:projectActionsLib.cancelDesktopOnly"));
  const { run } = await api.updateProjectRun({ type: "cancel", id: view.id });
  if (run.status !== "cancelling" || views.get(run.channelId)?.status !== "running") return;
  publish({ ...run, log: views.get(run.channelId)?.log });
  if (!starting.has(run.channelId)) window.__HAOAGENT_TERMINAL__.send(run.id, { type: "stop" });
}
