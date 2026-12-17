import { useSyncExternalStore } from "react";
import type { ChannelRecord, DesktopTerminal, ProjectRecord, ProjectRun } from "@haoagent/shared";
import { api } from "./api.js";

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
export function useProjectRun(channelId: string) {
  return useSyncExternalStore(subscribe, () => views.get(channelId));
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
    if (views.get(channelId)?.id === id) publish({ ...view, error: `结果未同步，请刷新重连。${String(e)}` });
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
  if (terminal.controlOwner !== "human_takeover") throw new Error("未获得终端控制权");
}

// Reconnection only attaches to an existing attempt. A missing PTY never implies success.
export async function recoverProjectRuns() {
  const bridge = window.__HAOAGENT_TERMINAL__;
  if (!bridge) return;
  listen(bridge);
  const { runs } = await api.projectRuns();
  await Promise.all(runs.map(async run => {
    const { channelId, id } = run;
    const prev = views.get(channelId);
    if (starting.has(channelId) || attaching.has(id) || (prev?.id === id && !active(prev))) return;
    attaching.add(id);
    publish({ ...run, log: prev?.id === id ? prev.log : undefined });
    try {
      const snapshot = await bridge.attach(id, size.cols, size.rows);
      if (views.get(channelId)?.id !== id) return;
      const view = { ...run, log: plain(snapshot.snapshot ?? "") };
      publish(view);
      if (!active(run)) return;
      if (!snapshot.found || snapshot.status !== "running") {
        await finish(view, snapshot.exitCode ?? -1, snapshot.error || (!snapshot.found ? "未找到原终端，请检查目录后重试" : undefined));
      } else if (run.status === "cancelling") bridge.send(id, { type: "stop" });
      else await register(bridge, run);
    } finally { attaching.delete(id); }
  }));
}

/** Shared by the composer and command palette. Always confirm the exact saved action and bound cwd. */
export async function executeProjectAction(project: ProjectRecord, channel: ChannelRecord, actionId: string) {
  const bridge = window.__HAOAGENT_TERMINAL__;
  if (!bridge) throw new Error("请在桌面端运行项目动作");
  if (starting.has(channel.id)) return;
  const action = listProjectActions(project).find(item => item.id === actionId);
  if (!action || project.id !== channel.projectId || !channel.workspaceRoot) throw new Error("项目动作或会话不可用");
  const cwd = channel.workspaceRoot;
  const shell = bridge.windows ? "powershell" : "shell";
  if (!window.confirm(`运行「${action.name}」？\n来源：本机项目设置 · ${project.name}\n工作目录：${cwd}\n${bridge.windows ? "PowerShell" : "/bin/sh"} 命令：\n${action.command}`)) return;
  starting.add(channel.id);
  try {
    listen(bridge);
    const { run } = await api.updateProjectRun({ type: "start", channelId: channel.id, projectId: project.id, cwd, action });
    publish(run);
    try {
      await register(bridge, run);
      await bridge.start({ id: run.id, cwd, shell, projectCommand: action.command, ...size });
    } catch (e) { await finish(run, -1, String(e)); }
  } finally { starting.delete(channel.id); }
}

export async function cancelProjectRun(view: View) {
  const { run } = await api.updateProjectRun({ type: "cancel", id: view.id });
  if (run.status !== "cancelling") return;
  publish({ ...run, log: views.get(run.channelId)?.log });
  window.__HAOAGENT_TERMINAL__?.send(run.id, { type: "stop" });
}
