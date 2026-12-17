import React, { useState } from "react";
import { createPortal } from "react-dom";
import type { ChannelRecord, ProjectAction, ProjectRecord } from "@haoagent/shared";
import { active, cancelProjectRun, executeProjectAction, listProjectActions, skipInitialization, useProjectRun, waiting } from "../project-actions.js";
import { IconChevronRight, IconClose, IconPlus, IconTerminal, IconTrash } from "../icons.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./project-actions.css";

export function ProjectActionEditor({ actions, onChange }: { actions: ProjectAction[]; onChange: (values: ProjectAction[]) => void }) {
  const update = (item: ProjectAction) => onChange(actions.map(a => a.id === item.id ? item : a));
  return <details className="project-trees action-editor">
    <summary><IconTerminal size={15} /><span>项目动作</span><small>{actions.length} 个 · 仅本机</small><IconChevronRight size={13} /></summary>
    {actions.map(a => <div className="field project-location" key={a.id}>
      <div className="project-path"><input aria-label="动作名称" placeholder="动作名称，如安装依赖" value={a.name} required maxLength={64}
        onChange={e => update({ ...a, name: e.target.value })} />
        <button type="button" className="icon-btn" title="删除动作" onClick={() => onChange(actions.filter(item => item.id !== a.id))}><IconTrash /></button></div>
      <input aria-label="动作命令" required maxLength={4096} className="mono" placeholder="单行命令，如 pnpm install" value={a.command}
        onChange={e => update({ ...a, command: e.target.value })} />
      <input aria-label="预览地址" type="url" pattern="https?://.+" maxLength={2048} placeholder="预览地址（可选，HTTP 或 HTTPS）" value={a.previewUrl ?? ""}
        onChange={e => update({ ...a, previewUrl: e.target.value || undefined })} />
    </div>)}
    <button type="button" className="btn" disabled={actions.length >= 24} onClick={() => onChange([...actions, { id: crypto.randomUUID(), name: "", command: "" }])}>
      <IconPlus size={14} />添加动作</button>
  </details>;
}

const labels = { pending: "待确认", skipped: "已跳过", running: "运行中", cancelling: "正在取消", cancelled: "已取消", failed: "失败", succeeded: "已完成" };
type Props = { project: ProjectRecord; channel: ChannelRecord; onSettings: () => void };
export function ProjectActionBar(props: Props) {
  const [open, setOpen] = useState(false);
  const run = useProjectRun(props.channel.id, props.channel.workspaceRoot);
  if (!listProjectActions(props.project).length && !run) return null;
  return <><button type="button" className="project-action-trigger" title="项目动作" onClick={() => setOpen(true)}>
    <IconTerminal size={14} /><span className="project-text">{run?.initialization ? "初始化" : "项目动作"}{run && ` · ${labels[run.status]}`}</span>
  </button>{open && createPortal(<ActionsDialog {...props} close={() => setOpen(false)} />, document.body)}</>;
}

function ActionsDialog({ project, channel, close, onSettings }: Props & { close: () => void }) {
  const dialog = useWorkspaceDialog<HTMLDivElement>(close);
  const run = useProjectRun(channel.id, channel.workspaceRoot);
  const [error, setError] = useState("");
  const perform = (task: Promise<void>) => { setError(""); void task.catch(e => setError(e.message)); };
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div ref={dialog} className="modal project-dialog project-actions" role="dialog" tabIndex={-1} aria-modal="true" aria-label="项目动作">
      <div className="modal-header"><h3>项目动作</h3><button className="icon-btn" onClick={close} aria-label="关闭"><IconClose /></button></div>
      <div className="modal-body">
        <div className="project-location">本机项目设置 · {project.name}<div>{channel.workspaceRoot}</div></div>
        {run && waiting(run) && <section className="project-location">
          <strong>Worktree 初始化 · {run.action.name}</strong>
          <div>消息将保留在队列，直到初始化成功或手动跳过。</div>
          {run.channelId !== channel.id ? <div>请在创建此 Worktree 的会话中处理初始化。</div> : !active(run) && <div className="action-row">
            <button className="btn" onClick={() => perform(skipInitialization(run))}>跳过并继续</button>
            <button className="btn primary" onClick={() => perform(executeProjectAction(project, channel, run.action.id, run))}>
              {run.status === "pending" ? "确认初始化" : "重试初始化"}</button>
          </div>}
        </section>}
        {!waiting(run) && listProjectActions(project).map(action => <div className="action-row" key={action.id}>
          <div><strong>{action.name}</strong><div className="mono">{action.command}</div></div>
          {action.previewUrl && <button className="btn" title={action.previewUrl} onClick={() => window.open(action.previewUrl, "_blank", "noopener,noreferrer")}>预览</button>}
          <button className="btn" disabled={!!run && active(run)} onClick={() => perform(executeProjectAction(project, channel, action.id))}>运行</button>
        </div>)}
        {run && <section><div className="action-row"><strong>{run.action.name} · {labels[run.status]}{run.code != null && ` · 退出码 ${run.code}`}</strong>
          {run.channelId === channel.id && run.status === "running" && <button className="btn danger" onClick={() => perform(cancelProjectRun(run))}>取消执行</button>}</div>
          <pre role="log">{`$ ${run.action.command}\n${run.log || "暂无输出"}`}</pre>{run.error && <div className="project-error">{run.error}</div>}
        </section>}
        {error && <div role="alert" className="project-error">{error}</div>}
      </div>
      <div className="modal-footer"><button className="btn" onClick={() => { close(); onSettings(); }}>编辑动作</button><button className="btn" onClick={close}>关闭</button></div>
    </div>
  </div>;
}
