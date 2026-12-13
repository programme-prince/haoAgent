import React, { useEffect, useMemo, useState } from "react";
import type { GitChange, GitWorkspace } from "@haoagent/shared";
import { api } from "../api.js";
import { IconCheckCircle, IconClose, IconExternalLink, IconFile, IconGitFork, IconRefresh } from "../icons.js";

const labels = { M: "已修改", U: "未跟踪", D: "已删除", A: "已添加", R: "已重命名", C: "已复制", "!": "已忽略", conflict: "冲突" };
export function GitMark({ change }: { change: GitChange }) {
  const label = labels[change.status] + (change.staged ? change.unstaged ? " · 部分暂存" : " · 已暂存" : "");
  return <span className="git-mark" data-status={change.status} title={label}>
    {change.status === "conflict" ? "!" : change.status === "!" ? "⊘" : change.status}
  </span>;
}

export function useGitWorkspace(channelId: string | undefined, directory: string, trigger: string) {
  const [result, setResult] = useState<{ id: string; directory: string; git?: GitWorkspace; error?: string }>();
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!channelId) return;
    let request = 0;
    const load = () => {
      const token = ++request;
      api.gitWorkspace("channels", channelId).then(git => {
        if (token === request) setResult({ id: channelId, directory, git });
      }).catch(e => { if (token === request) setResult({ id: channelId, directory, error: e.message }); });
    };
    load();
    window.addEventListener("focus", load);
    return () => { request++; window.removeEventListener("focus", load); };
  }, [channelId, directory, trigger, revision]);
  const current = result?.id === channelId && result?.directory === directory ? result : undefined;
  const marks = useMemo(() => {
    const map = new Map<string, GitChange>();
    for (const change of current?.git?.changes || []) {
      map.set(change.path, change);
      if (change.status === "!") continue;
      let dir = change.path;
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        if (!map.has(dir) || change.status !== "U") map.set(dir, change);
      }
    }
    return map;
  }, [current]);
  return { ...current, marks, refresh };
}

function DiffPreview({ channelId, change, onClose }: { channelId: string; change: GitChange; onClose: () => void }) {
  const [text, setText] = useState("加载差异…");
  useEffect(() => {
    let live = true;
    api.gitDiff(channelId, change.path).then(r => { if (live) setText(r.diff); })
      .catch(e => { if (live) setText(e.message); });
    const escape = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", escape);
    return () => { live = false; window.removeEventListener("keydown", escape); };
  }, [channelId, change, onClose]);
  const lines = text.split("\n");
  return <div className="modal-backdrop" onClick={onClose}>
    <div className="modal git-diff" role="dialog" aria-label="文件差异" onClick={e => e.stopPropagation()}>
      <div className="modal-header"><h3 className="project-text" title={change.path}>{change.path}</h3>
        <button className="icon-btn" autoFocus aria-label="关闭差异" onClick={onClose}><IconClose /></button></div>
      <pre>{lines.slice(0, 4000).map((line, index) => <span key={index} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "deleted" : line.startsWith("@@") ? "hunk" : ""}>{line}{"\n"}</span>)}
        {lines.length > 4000 && "仅显示前 4000 行"}</pre>
    </div>
  </div>;
}

export function GitPanel(props: {
  data: ReturnType<typeof useGitWorkspace>; channelId: string; pr: boolean;
  onWorktree: () => void; onFile: (path: string) => void;
}) {
  const { data: { git, error, refresh }, pr } = props;
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<GitChange>();
  const close = React.useCallback(() => setSelected(undefined), []);
  if (!git) return <div className="git-line"><span className="project-location">{error || "正在读取 Git 状态…"}</span>
    <button className="icon-btn" title="刷新 Git" onClick={refresh}><IconRefresh /></button></div>;
  const changes = git.changes.filter(c => c.status !== "!");
  const filtered = changes.filter(c => c.path.toLowerCase().includes(query.trim().toLowerCase()));
  const compare = git.compareUrl && <a className="btn primary xs" href={git.compareUrl} target="_blank" rel="noreferrer" title="在 GitHub 比较分支">创建 PR <IconExternalLink size={12} /></a>;
  return <div className="git-pane">
    <div className="git-line">
      <button className="git-branch" onClick={props.onWorktree} title={`${git.directory}\n选择或新建 Worktree`}>
        <IconGitFork /><span className="project-text">{git.branch}</span>
      </button>
      {compare}
      <button className="icon-btn" title="刷新 Git" aria-label="刷新 Git" onClick={refresh}><IconRefresh /></button>
    </div>
    <div className="git-summary">
      <strong>{pr ? git.branch === git.baseBranch ? "在默认分支上" : git.branch === "(detached)" ? "HEAD 已分离" : "分支比较" :
        changes.length ? `${changes.length} 个文件有更改` : "没有更改"}</strong>
      {pr ? <span>{git.branch === git.baseBranch ? "请在创建 PR 之前切换到功能分支" :
        git.compareUrl ? `${git.branch} → ${git.baseBranch || "默认分支"} · 仅比较已推送的提交` : "当前分支没有可用的 GitHub 比较地址"}</span> :
        <span>{git.upstream ? `相对 ${git.upstream} · 领先 ${git.ahead} · 落后 ${git.behind}` : "未设置上游分支"}</span>}
    </div>
    <button className="btn git-new" onClick={props.onWorktree}><IconGitFork />新建或选择 Worktree</button>
    {!pr && <>
      <div className="git-line"><strong>所有更改 · {changes.length}</strong>
        {changes.length > 0 && <input aria-label="筛选更改" placeholder="筛选文件" value={query} onChange={e => setQuery(e.target.value)} />}</div>
      {filtered.map(c => <div className="git-file" key={c.path}>
        <button className="git-filename" title={`${c.originalPath ? c.originalPath + " → " : ""}${c.path} · 查看差异`} onClick={() => setSelected(c)}>
          {c.staged ? <IconCheckCircle size={13} /> : <IconFile size={13} />}<span className="project-text">{c.path}</span><GitMark change={c} />
        </button>
        {c.status !== "D" && <button className="icon-btn" title="打开文件" onClick={() => props.onFile(c.path)}><IconExternalLink /></button>}
      </div>)}
      {query && !filtered.length && <span className="project-location">没有匹配文件</span>}
      {selected && <DiffPreview change={selected} channelId={props.channelId} onClose={close} />}
    </>}
  </div>;
}
