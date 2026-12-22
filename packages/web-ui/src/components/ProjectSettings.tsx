import React, { useEffect, useState } from "react";
import type { BotConfig, GitWorkspace, InteractiveRuntimeType, ProjectPreferences, ProjectRecord, RegisteredWorktree } from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { ProjectActionEditor } from "./ProjectActions.js";
import { initials } from "../project-initials.js";
import { IconBot, IconCheck, IconChevronRight, IconClose, IconFolder, IconGitFork, IconRotateCcw, IconSparkles, IconTerminal, IconTrash, RuntimeBrandIcon } from "../icons.js";
import { BotAvatar } from "./BotAvatar.js";
import { InspectorSelectRow } from "./InspectorSelect.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

export type RuntimeChoice = { type: InteractiveRuntimeType; label: string };
const palette = { teal: "青石", amber: "琥珀", rose: "玫红", green: "松绿", blue: "湖蓝", violet: "紫罗兰" };
const colors = Object.keys(palette) as (keyof typeof palette)[];
function defaultColor(id: string) { return colors[id.charCodeAt(0) % colors.length]; }
export function ProjectMark({ project }: { project: ProjectRecord }) {
  return <span aria-hidden="true" className="project-mark" data-color={project.preferences?.color ?? defaultColor(project.id)} title={project.hostId ? "远程主机项目" : undefined}>
    {project.preferences?.initials?.trim() || initials(project.name)}
    {project.hostId ? <span style={{ fontSize: 8, marginLeft: 1, opacity: 0.85 }}>●</span> : null}
  </span>;
}

export function ProjectSettings({ project, bots, runtimes, onClose, onSave, onRemove, terminalInUse, remoteHostLabel, onOpenRemoteTerminal }: {
  project: ProjectRecord; bots: BotConfig[]; runtimes: RuntimeChoice[]; onClose: () => void;
  terminalInUse?: (path: string) => boolean;
  remoteHostLabel?: string;
  onOpenRemoteTerminal?: (directory?: string) => void;
  onSave: (project: ProjectRecord) => Promise<void>; onRemove: () => void;
}) {
  const [name, setName] = useState(project.name);
  const [prefs, setPrefs] = useState<ProjectPreferences>(project.preferences ?? {});
  const [git, setGit] = useState<GitWorkspace>();
  const [gitError, setGitError] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [worktreeError, setWorktreeError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setGit(undefined);
    setGitError("");
    api.gitWorkspace("projects", project.id).then(data => { if (live) setGit(data); }, e => { if (live) setGitError(e.message); });
    return () => { live = false; };
  }, [project.id]);
  const dialog = useWorkspaceDialog<HTMLFormElement>(onClose, busy);
  const update = (patch: ProjectPreferences) => setPrefs(prev => ({ ...prev, ...patch }));
  const removeWorktree = async (tree: RegisteredWorktree) => {
    if (terminalInUse?.(tree.path)) {
      setWorktreeError("此工作目录仍有关联终端，请先结束终端再删除。");
      return;
    }
    const action = tree.missing ? "清理失效记录" : "删除工作目录";
    const effect = tree.missing ? "将清理 Git 中的失效记录，保留分支与会话历史。"
      : "将删除磁盘上的工作目录，保留分支与会话历史。原会话需要恢复目录才能继续使用。";
    if (
      busy ||
      !(await confirmDialog(action + "「" + tree.branch + "」？\n" + tree.path + "\n\n" + effect, {
        title: action,
        confirmLabel: action,
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(true);
    setWorktreeError("");
    try {
      await api.removeWorktree(project.id, tree.path, tree.missing);
      setGit(previous => previous && {
        ...previous, registeredWorktrees: previous.registeredWorktrees?.filter(item => item.path !== tree.path),
      });
    } catch (e) {
      setWorktreeError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const addRemoteTree = async () => {
    const branch = newBranch.trim();
    if (!branch || busy) return;
    setBusy(true);
    setWorktreeError("");
    try {
      await api.addRemoteWorktree(project.id, branch);
      setNewBranch("");
      const updated = await api.gitWorkspace("projects", project.id);
      setGit(updated);
    } catch (e) {
      setWorktreeError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try { await onSave({ ...project, name: name.trim(), preferences: prefs }); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) onClose(); }}>
    <form ref={dialog} tabIndex={-1} className="modal project-dialog project-settings" role="dialog" aria-modal="true" aria-label="项目设置" onSubmit={submit}>
      <div className="modal-header"><h3>项目设置</h3><button type="button" className="icon-btn" disabled={busy} aria-label="关闭" onClick={onClose}><IconClose /></button></div>
      <div className="modal-body">
        <div className="project-identity">
          <ProjectMark project={{ ...project, name, preferences: prefs }} />
          <div>
            <strong className="project-text">{name || project.name}</strong>
            <div className="project-text project-location" title={project.root}>
              {project.hostId ? `${remoteHostLabel || "远程主机"}:${project.root}` : project.root}
            </div>
          </div>
        </div>
        <div className="project-names">
          <div className="field"><label htmlFor="project-name">显示名称</label><input id="project-name" required autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)} /></div>
          <div className="field"><label htmlFor="project-initials">图标文字</label><input id="project-initials" maxLength={2} placeholder={initials(name)} value={prefs.initials ?? ""} onChange={e => update({ initials: e.target.value })} /></div>
        </div>
        <div className="project-colors">{colors.map(color => <button type="button" key={color} data-color={color} aria-label={palette[color]} title={palette[color]}
          aria-pressed={(prefs.color ?? defaultColor(project.id)) === color} onClick={() => update({ color })}><IconCheck size={14} /></button>)}
          <button type="button" className="icon-btn" title="重置项目图标" aria-label="重置项目图标" onClick={() => update({ color: undefined, initials: undefined })}><IconRotateCcw /></button>
        </div>
        {project.hostId ? (
          <div className="field">
            <label>远程项目</label>
            <div className="project-defaults">
              <div className="project-location">
                远程项目可在绑定群聊的文件/Git 面板中操作，或通过远程终端直接执行命令；Bot 运行时会话暂不支持。
              </div>
              {onOpenRemoteTerminal && (
                <button type="button" className="btn" disabled={busy} onClick={() => onOpenRemoteTerminal()}>
                  <IconTerminal size={14} /> 打开远程终端（{project.root}）
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="field"><label>新会话默认值</label>
              <div className="project-defaults">
                <InspectorSelectRow label="Bot" icon={<IconBot />} value={prefs.botId ?? ""}
                  displayValue={prefs.botId && !bots.some(b => b.id === prefs.botId) ? "不可用 · 自动选择" : undefined}
                  options={[{ value: "", label: "自动选择" }, ...bots.map(b => ({ value: b.id, label: b.name, icon: <BotAvatar value={b.avatar} size="xs" /> }))]}
                  onChange={botId => update({ botId: botId || undefined })} />
                <InspectorSelectRow label="Agent" icon={<IconSparkles />} value={prefs.runtime ?? ""}
                  displayValue={prefs.runtime && !runtimes.some(r => r.type === prefs.runtime) ? "不可用 · 跟随 Bot" : undefined}
                  options={[{ value: "", label: "跟随 Bot" }, ...runtimes.map(r => ({ value: r.type, label: r.label, icon: <RuntimeBrandIcon type={r.type} /> }))]}
                  onChange={value => update({ runtime: runtimes.find(r => r.type === value)?.type })} />
                <InspectorSelectRow label="工作目录" icon={<IconFolder />} value={prefs.directory ?? "current"}
                  options={[{ value: "current", label: "当前目录" }, { value: "new", label: "新建 Worktree", disabled: !git }]}
                  onChange={value => update({ directory: value === "new" ? "new" : "current" })} />
                <InspectorSelectRow label="会话分类" icon={<IconGitFork />} value={prefs.sessionGrouping ?? "bot"}
                  displayValue={(prefs.sessionGrouping ?? "bot") === "worktree" ? "按 Worktree 分类" : "按 Bot 分类"}
                  options={[
                    { value: "bot", label: "按 Bot 分类（默认）", sublabel: "优先按所属 Bot 分组展示项目会话" },
                    { value: "worktree", label: "按 Worktree 分类", sublabel: "按主目录与各 Worktree 分支分组展示项目会话" },
                  ]}
                  onChange={value => update({ sessionGrouping: value === "worktree" ? "worktree" : "bot" })} />
              </div>
            </div>
            <ProjectActionEditor actions={prefs.actions ?? []} onChange={actions => update({ actions })} />
          </>
        )}
        {git ? <details className="project-trees">
          <summary><IconGitFork /><span>仓库与工作树</span><small className="project-text">{git.branch} · {git.registeredWorktrees?.length ?? git.worktrees.length} 个工作树</small><IconChevronRight size={13} /></summary>
          {git.registeredWorktrees?.map(tree => <div key={tree.path} className="project-location project-worktree">
            <div className="project-worktree-info">
              <strong>{tree.branch}{tree.main ? " · 主工作树" : tree.current ? " · 当前目录" : ""}{tree.locked && " · 已锁定"}{tree.detached && " · 分离 HEAD"}{tree.missing && " · 目录已失效"}</strong>
              <div className="project-worktree-path">{tree.path}</div>
            </div>
            {!tree.main && !tree.current && !tree.locked && !tree.detached &&
              <span style={{ display: "inline-flex", gap: 6 }}>
                {project.hostId && onOpenRemoteTerminal && !tree.missing && (
                  <button type="button" className="btn" disabled={busy} onClick={() => onOpenRemoteTerminal(tree.path)}>
                    <IconTerminal size={13} /> 在终端打开
                  </button>
                )}
                <button type="button" className="btn danger" disabled={busy} onClick={() => void removeWorktree(tree)}>
                  {tree.missing ? "清理记录" : "删除 Worktree"}
                </button>
              </span>}
          </div>) ?? git.worktrees.map(tree => <div key={tree.path} className="project-location">
            <strong>{tree.branch}{tree.path === git.directory && " · 当前目录"}</strong><div className="project-worktree-path">{tree.path}</div>
          </div>)}
          {project.hostId && (
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <input
                maxLength={160}
                placeholder="新建远程 Worktree 分支（如 feature/foo）"
                value={newBranch}
                disabled={busy}
                onChange={e => setNewBranch(e.target.value)}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !newBranch.trim()}
                onClick={() => void addRemoteTree()}
              >
                新建
              </button>
            </div>
          )}
          {worktreeError && <div role="alert" className="project-error">{worktreeError}</div>}
        </details> : <div className="project-location project-path"><IconFolder />{gitError || "正在读取仓库…"}</div>}
        <label className="project-visibility">在侧栏中显示<input type="checkbox" role="switch" checked={!prefs.hidden} onChange={e => update({ hidden: !e.target.checked })} /></label>
        {error && <div role="alert" className="project-error">{error}</div>}
      </div>
      <div className="modal-footer"><button type="button" className="btn danger" disabled={busy} onClick={onRemove}><IconTrash size={14} />移除项目</button>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button><button className="btn primary" disabled={busy || !name.trim()}>保存设置</button></div>
    </form>
  </div>;
}
