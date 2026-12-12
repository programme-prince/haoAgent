import React, { useEffect, useState } from "react";
import type { BotConfig, ChannelRecord, CreateBotSessionInput, GitWorkspace, InteractiveRuntimeType, ProjectRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { IconChevronRight, IconClose, IconFolder, IconGitFork, IconPlus, RuntimeBrandIcon } from "../icons.js";
import { Collapsible } from "./Collapsible.js";
import "./projects.css";

export type WorkspaceTarget = { kind: "add" } | { kind: "project"; project: ProjectRecord } |
  { kind: "bot"; bot: BotConfig } | { kind: "channel"; channel: ChannelRecord; current?: boolean };

export function ProjectSidebar(props: {
  projects: ProjectRecord[]; channels: ChannelRecord[]; bots: BotConfig[]; query: string;
  active: ChannelRecord | null; attention: ReadonlySet<string>;
  onOpen: (id: string) => void; onNew: (target: WorkspaceTarget) => void;
  onMenu: (e: React.MouseEvent, channel: ChannelRecord) => void;
  onRemove: (id: string) => Promise<void>; onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const { active, query } = props;
  useEffect(() => {
    const id = active?.projectId;
    if (!id) return;
    setOpen(true);
    setExpanded(prev => ({ ...prev, [id]: true }));
  }, [active?.id, active?.projectId]);
  const matches = (s: string) => s.toLowerCase().includes(query);
  const sessions = props.channels.filter(c => c.projectId);
  const items = props.projects.flatMap(project => {
    const all = sessions.filter(c => c.projectId === project.id);
    const direct = matches(project.name) || matches(project.root);
    const visible = direct ? all : all.filter(c => matches(c.name) || matches(c.worktreeBranch || ""));
    if (!direct && !visible.length) return [];
    const roots = all.filter(c => !c.session?.parentSessionId || !all.some(p => p.id === c.session?.parentSessionId));
    const rows = roots.flatMap(c => {
      const children = all.filter(child => child.session?.parentSessionId === c.id);
      const matching = visible.includes(c) ? children : children.filter(child => visible.includes(child));
      return matching.length || visible.includes(c) ? [c, ...matching] : [];
    });
    const create = () => props.onNew({ kind: "project", project });
    const shown = expanded[project.id] || !!query;
    return [<div key={project.id}>
      <div className={`project-row ${active?.projectId === project.id && !shown ? "active" : ""}`}>
        <button className="project-name" title={project.root} onClick={() => rows.length ? props.onOpen(rows[0].id) : create()}>
          <span className="project-mark">{project.name.split(/[-_ .]+/).map(word => word[0]).join("").slice(0, 2).toUpperCase() || "P"}</span>
          <span className="project-text">{project.name}</span>
        </button>
        {!shown && all.some(c => props.attention.has(c.id)) && <span className="session-unread-dot" />}
        <button className="sec-add-btn project-action" title="新建项目会话" aria-label={`为 ${project.name} 新建会话`} onClick={create}><IconPlus /></button>
        <button className="sec-add-btn project-action" title="移除项目" aria-label={`移除 ${project.name}`} onClick={() => {
          if (window.confirm(`从列表移除「${project.name}」？会话将保留在各自的 Bot 下，文件和 Worktree 不会删除。`)) {
            void props.onRemove(project.id).catch(error => props.onError(String(error)));
          }
        }}><IconClose /></button>
        {!!all.length && !query && <button className="sec-add-btn" aria-label={`展开或收起 ${project.name}`} aria-expanded={!!shown}
          onClick={() => setExpanded(prev => ({ ...prev, [project.id]: !shown }))}>
          <IconChevronRight size={12} className={`disclosure-chevron ${shown ? "open" : ""}`} />
        </button>}
      </div>
      {shown && rows.map(c => {
        const bot = props.bots.find(b => b.id === c.memberBotIds[0]);
        const rt = c.session?.runtimeType;
        return <button key={c.id} className={`project-session ${c.session?.parentSessionId ? "child" : ""} ${active?.id === c.id ? "active" : ""}`}
          title={`${bot?.name} · ${c.name}\n${c.workspaceRoot}`} onClick={() => props.onOpen(c.id)} onContextMenu={e => props.onMenu(e, c)}>
          {c.workspaceRoot !== project.root ? <IconGitFork size={13} /> : rt && <RuntimeBrandIcon type={rt} size={13} />}
          <span className="project-text">{c.worktreeBranch && `${c.worktreeBranch} · `}{c.name}</span><small>{bot?.name}</small>
          {c.session?.busy ? <span className="activity-spinner" /> : props.attention.has(c.id) && <span className="session-unread-dot" />}
        </button>;
      })}
    </div>];
  });
  return <>
    <div className="sec-header">
      <button type="button" className="sec-toggle" aria-expanded={open || !!query} onClick={() => setOpen(!open)}>
        <IconChevronRight size={12} className={`disclosure-chevron ${open || query ? "open" : ""}`} />项目
      </button>
      <button className="sec-add-btn" title="添加项目" aria-label="添加项目" onClick={() => props.onNew({ kind: "add" })}><IconPlus /></button>
    </div>
    <Collapsible open={open || !!query} className="sec-collapsible"><div className="sec-list">{items}</div></Collapsible>
  </>;
}

export function WorkspaceDialog(props: {
  target: WorkspaceTarget; projects: ProjectRecord[]; bots: BotConfig[]; busy: boolean;
  runtimes: { type: InteractiveRuntimeType; label: string }[];
  onAdded: (project: ProjectRecord) => void; onClose: () => void;
  onCreate: (bot: string, runtime: InteractiveRuntimeType, options: Pick<CreateBotSessionInput, "projectId" | "sourceChannelId" | "worktree">) => Promise<void>;
}) {
  const { target, onClose, bots, runtimes } = props;
  const choose = (window as Window & { __HAOAGENT_CHOOSE_PROJECT__?: () => Promise<string | null> }).__HAOAGENT_CHOOSE_PROJECT__;
  const [root, setRoot] = useState("");
  const [botId, setBotId] = useState(target.kind === "bot" ? target.bot.id : target.kind === "channel" ? target.channel.memberBotIds[0] : bots[0]?.id);
  const [selectedProject, setSelectedProject] = useState("");
  const [selectedRuntime, setSelectedRuntime] = useState("");
  const bot = bots.find(b => b.id === botId);
  const preferred = target.kind === "channel" ? target.channel.session?.runtimeType : bot?.runtimeType;
  const runtime = runtimes.find(r => r.type === (selectedRuntime || preferred)) ?? runtimes[0];
  const [branch, setBranch] = useState("");
  const [mode, setMode] = useState(target.kind === "bot" || (target.kind === "channel" && !target.current) ? "new" : "current");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const busy = props.busy || adding;
  const projectId = target.kind === "project" ? target.project.id : selectedProject || undefined;
  const sourceChannelId = target.kind === "channel" ? target.channel.id : undefined;
  const scope = projectId ? "projects" : sourceChannelId ? "channels" : "bots";
  const id = target.kind === "add" ? "" : projectId || sourceChannelId || botId;
  const [git, setGit] = useState<GitWorkspace>();
  const [gitError, setGitError] = useState("");
  useEffect(() => {
    if (!id) return;
    let live = true;
    setGit(undefined);
    setGitError("");
    api.gitWorkspace(scope, id).then(g => { if (live) setGit(g); }).catch(e => { if (live) setGitError(e.message); });
    return () => { live = false; };
  }, [id, scope]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (!busy && event.key === "Escape") onClose(); };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose, busy]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError("");
    try {
      if (target.kind === "add") {
        setAdding(true);
        props.onAdded((await api.addProject(root.trim())).project);
      } else if (bot && runtime) {
        const worktree = mode === "current" ? undefined : mode === "new" ? { branch: branch.trim() } : { path: mode };
        await props.onCreate(bot.id, runtime.type, { projectId, sourceChannelId, worktree });
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setAdding(false); }
  };
  const addingProject = target.kind === "add";
  const title = addingProject ? "添加项目" : target.kind === "project" ? target.project.name :
    target.kind === "channel" && target.current ? "新建会话" : "Worktree 会话";
  const disabled = addingProject ? !root.trim() : !bot || !runtime || (mode !== "current" && !git) || (mode === "new" && !branch.trim());
  return <div className="modal-backdrop" onClick={() => !busy && onClose()}>
    <form className="modal project-dialog" role="dialog" aria-label={title} onSubmit={submit} onClick={e => e.stopPropagation()}>
      <div className="modal-header"><h3 className="project-text">{title}</h3><button className="icon-btn" type="button" aria-label="关闭" disabled={busy} onClick={onClose}><IconClose /></button></div>
      <div className="modal-body">
        {addingProject ? <div className="field"><label htmlFor="project-path">项目目录</label><div className="project-path">
          <input id="project-path" required autoFocus value={root} onChange={e => setRoot(e.target.value)} placeholder="D:\Desktop\MyProject" />
          {choose && <button className="btn" type="button" onClick={async () => {
            try { const dir = await choose(); if (dir) setRoot(dir); } catch (e) { setError(String(e)); }
          }}><IconFolder /> 浏览</button>}
        </div></div> : <>
          {target.kind === "bot" && <div className="field"><label htmlFor="project-source">源目录</label>
            <select id="project-source" value={selectedProject} onChange={e => { setSelectedProject(e.target.value); setMode("new"); setError(""); }}>
              <option value="">Bot 工作区</option>{props.projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.root}</option>)}
            </select></div>}
          <div className="project-location">{git?.directory || (target.kind === "project" ? target.project.root : target.kind === "channel" ? target.channel.workspaceRoot : bot?.workspaceRoot)}</div>
          <div className="form-row-2">
            <div className="field"><label htmlFor="project-bot">Bot</label><select id="project-bot" value={botId} disabled={target.kind !== "project"} onChange={e => { setBotId(e.target.value); setSelectedRuntime(""); }}>
              {!bot && <option value={botId}>无可用 Bot</option>}{bots.map(b => <option value={b.id} key={b.id}>{b.name}</option>)}
            </select></div>
            <div className="field"><label htmlFor="project-runtime">Agent</label><select id="project-runtime" value={runtime?.type || ""} onChange={e => setSelectedRuntime(e.target.value)}>
              {!runtime && <option value="">无可用引擎</option>}{runtimes.map(r => <option value={r.type} key={r.type}>{r.label}</option>)}
            </select></div>
          </div>
          <div className="field"><label htmlFor="project-tree">工作目录</label>
            <select id="project-tree" value={mode} onChange={e => { setMode(e.target.value); setError(""); }}>
              <option value="current">当前目录{git && ` · ${git.branch}`}</option>
              <option disabled={!git} value="new">新建 Worktree</option>
              {git?.worktrees.filter(w => w.path !== git.directory).map(w => <option key={w.path} value={w.path}>{w.branch} · {w.path}</option>)}
            </select></div>
          {mode === "new" && git && <div className="field"><label htmlFor="project-branch">新分支 · 基于 {git.branch} 的最近提交</label>
            <input id="project-branch" autoFocus value={branch} required placeholder="feature/…" onChange={e => setBranch(e.target.value)} /></div>}
          {gitError && <div className="project-location">{gitError}</div>}
        </>}
        {error && <div className="project-error" role="alert">{error}</div>}
        <div className="modal-footer"><button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button className="btn primary" disabled={disabled || busy}>{busy ? "处理中…" : addingProject ? "添加项目" : mode === "new" ? "创建 Worktree 并开始" : "新建会话"}</button></div>
      </div>
    </form>
  </div>;
}
