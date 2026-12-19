import React, { useEffect, useRef, useState } from "react";
import type { BotConfig, ChannelRecord, MessageHit, ProjectRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { IconChat, IconClose, IconSearch } from "../icons.js";
import { BotAvatar } from "./BotAvatar.js";
import { ProjectMark } from "./ProjectSettings.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

function Highlight({ text, query }: { text: string; query: string }) {
  const clean = query.trim();
  if (!clean) return <>{text}</>;
  const terms = Array.from(new Set(clean.split(/\s+/).filter(Boolean))).sort((a, b) => b.length - a.length);
  if (terms.length === 0) return <>{text}</>;
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = text.split(re);
  if (parts.length <= 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, idx) =>
        idx % 2 === 1 ? <mark key={idx}>{part}</mark> : <React.Fragment key={idx}>{part}</React.Fragment>
      )}
    </>
  );
}

const SIDEBAR_INLINE_HIT_LIMIT = 6;

export function SidebarMessageSearch({
  query,
  channels,
  projects,
  bots,
  onOpenHit,
  onOpenAll,
}: {
  query: string;
  channels: ReadonlyMap<string, ChannelRecord>;
  projects: ProjectRecord[];
  bots: ReadonlyMap<string, BotConfig>;
  onOpenHit: (channelId: string, messageId: string) => void;
  onOpenAll: () => void;
}) {
  const [hits, setHits] = useState<MessageHit[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const trimmed = query.trim();

  useEffect(() => {
    if (!trimmed) {
      setHits([]);
      setMore(false);
      setLoading(false);
      setError("");
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timer = window.setTimeout(async () => {
      try {
        const page = await api.searchMessages({ query: trimmed }, controller.signal);
        if (controller.signal.aborted) return;
        setHits(page.hits);
        setMore(page.more);
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(e instanceof Error ? e.message : "搜索失败");
          setHits([]);
          setMore(false);
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, 160);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed]);

  if (!trimmed) return null;

  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const visibleHits = hits.filter((hit) => channels.has(hit.channelId));
  const previewHits = visibleHits.slice(0, SIDEBAR_INLINE_HIT_LIMIT);
  const hasMore = visibleHits.length > SIDEBAR_INLINE_HIT_LIMIT || more;

  return (
    <section className="sidebar-msg-search" aria-label="匹配的消息内容">
      <div className="sidebar-msg-head">
        <span className="sidebar-msg-label">
          消息内容
          {!loading && visibleHits.length > 0 && (
            <span className="sidebar-msg-count">
              {more ? `${visibleHits.length}+` : visibleHits.length}
            </span>
          )}
        </span>
        {loading ? (
          <span className="activity-spinner" aria-label="正在搜索消息" />
        ) : visibleHits.length > 0 ? (
          <button
            type="button"
            className="sidebar-msg-all-link"
            onClick={onOpenAll}
            title="在筛选弹窗中查看全部匹配消息（Enter）"
          >
            筛选全部
          </button>
        ) : null}
      </div>

      {error ? (
        <div className="sidebar-quiet">{error}</div>
      ) : previewHits.length > 0 ? (
        <div className="sidebar-msg-list">
          {previewHits.map((hit) => {
            const channel = channels.get(hit.channelId)!;
            const project = channel.projectId ? projectMap.get(channel.projectId) : undefined;
            const sender =
              hit.senderType === "user" ? "我" : bots.get(hit.senderBotId ?? "")?.name ?? "Bot";
            const dateLabel = new Date(hit.createdAt).toLocaleDateString();
            return (
              <button
                key={hit.id}
                type="button"
                className="sidebar-msg-hit"
                onClick={() => onOpenHit(hit.channelId, hit.id)}
                title={`${channel.name} · ${sender}`}
              >
                <span className="sidebar-msg-icon" aria-hidden="true">
                  {project ? (
                    <ProjectMark project={project} />
                  ) : channel.type === "group" ? (
                    <IconChat size={14} />
                  ) : (
                    <BotAvatar value={bots.get(channel.memberBotIds[0])?.avatar} size="xs" />
                  )}
                </span>
                <span className="sidebar-msg-copy">
                  <span className="sidebar-msg-top">
                    <span className="sidebar-msg-title">{channel.name}</span>
                    <time className="sidebar-msg-time">{dateLabel}</time>
                  </span>
                  <span className="sidebar-msg-snippet">
                    <span className="sidebar-msg-sender">{sender}：</span>
                    <Highlight text={hit.snippet} query={trimmed} />
                  </span>
                </span>
              </button>
            );
          })}
          {hasMore && (
            <button type="button" className="sidebar-msg-more" onClick={onOpenAll}>
              查看全部消息结果
            </button>
          )}
        </div>
      ) : !loading ? (
        <div className="sidebar-quiet">无匹配消息内容</div>
      ) : null}
    </section>
  );
}

export function SessionSearch({ initialQuery = "", channels, projects, bots, active, initialScope, onOpen, onClose }: {
  initialQuery?: string;
  channels: ChannelRecord[]; projects: ProjectRecord[]; bots: ReadonlyMap<string, BotConfig>;
  active: ChannelRecord | null; initialScope: string; onClose: () => void;
  onOpen: (channel: ChannelRecord, messageId?: string) => void;
}) {
  const [input, setInput] = useState(initialQuery);
  const [scope, setScope] = useState(initialScope);
  const [hits, setHits] = useState<MessageHit[]>([]);
  const [before, setBefore] = useState<string>();
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const results = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialog = useWorkspaceDialog<HTMLElement>(onClose);
  const query = input.trim();
  const channelId = scope === "current" ? active?.id : undefined;
  const projectId = scope && scope !== "current" ? scope : undefined;
  const reset = () => {
    setHits([]); setBefore(undefined); setMore(false); setError("");
    if (results.current) results.current.scrollTop = 0;
  };
  useEffect(() => {
    if (!query) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const page = await api.searchMessages({ query, channelId, projectId, before }, controller.signal);
        if (controller.signal.aborted) return;
        setHits(prev => before ? [...prev, ...page.hits] : page.hits);
        setMore(page.more);
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "搜索失败");
      } finally { if (!controller.signal.aborted) setLoading(false); }
    }, before ? 0 : 220);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, channelId, projectId, before]);
  const scoped = channels.filter(c => (!channelId || c.id === channelId) && (!projectId || c.projectId === projectId));
  const byId = new Map(scoped.map(c => [c.id, c]));
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const source = (c: ChannelRecord) => [projectMap.get(c.projectId ?? "")?.name, c.worktreeBranch,
    c.type === "group" ? "群聊" : bots.get(c.memberBotIds[0])?.name].filter(Boolean).join(" · ");
  const titles = scoped.filter(c => !query || `${c.name} ${source(c)}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, query ? 4 : 8);
  const row = (c: ChannelRecord, hit?: MessageHit) => {
    const project = c.projectId && projectMap.get(c.projectId);
    const sender = hit?.senderType === "user" ? "我" : bots.get(hit?.senderBotId ?? "")?.name ?? "Bot";
    return <button key={hit?.id ?? c.id} className="finder-result" title={c.workspaceRoot} onClick={() => onOpen(c, hit?.id)}>
      {project ? <ProjectMark project={project} /> : c.type === "group" ? <IconChat /> : <BotAvatar value={bots.get(c.memberBotIds[0])?.avatar} size="sm" />}
      <span className="finder-copy">
        <span className="finder-title"><strong className="project-text"><Highlight text={c.name} query={query} /></strong>
          <small className="project-text">{source(c)}</small><time>{new Date(hit?.createdAt ?? c.updatedAt).toLocaleDateString()}</time></span>
        {hit && <span className="finder-snippet">{sender}：<Highlight text={hit.snippet} query={query} /></span>}
      </span>
    </button>;
  };
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section ref={dialog} tabIndex={-1} className="modal session-finder" role="dialog" aria-modal="true" aria-label="搜索会话" onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (!["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
      const buttons = Array.from(results.current?.querySelectorAll<HTMLButtonElement>(".finder-result") ?? []);
      const index = buttons.indexOf(e.target as HTMLButtonElement);
      if (e.target !== inputRef.current && index < 0) return;
      if (e.key === "Enter" && index < 0) buttons[0]?.click();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = index + (e.key === "ArrowDown" ? 1 : -1);
        (next < 0 ? inputRef.current : buttons[next])?.focus();
      }
    }}>
      <div className="finder-input"><IconSearch size={19} />
        <input ref={inputRef} autoFocus placeholder="搜索会话名称或消息内容" aria-label="搜索会话名称或消息内容" maxLength={128} value={input}
          onChange={e => { if (query !== e.target.value.trim()) reset(); setInput(e.target.value); }} />
        <button className="icon-btn" aria-label="关闭搜索" onClick={onClose}><IconClose /></button>
      </div>
      <div className="finder-scope"><InspectorCompactSelect ariaLabel="搜索范围" value={scope}
        options={[{ value: "", label: "全部会话" }, ...(active ? [{ value: "current", label: "当前会话", sublabel: active.name }] : []),
          ...projects.map(p => ({ value: p.id, label: p.name, sublabel: p.root, icon: <ProjectMark project={p} /> }))]}
        onChange={value => { if (scope !== value) { reset(); setScope(value); } inputRef.current?.focus(); }} />
        {loading && <span className="activity-spinner" />}
      </div>
      <div className="finder-results" ref={results}>
        {!!titles.length && <><h4>{query ? "相关会话" : "最近会话"}</h4>{titles.map(c => row(c))}</>}
        {!!hits.length && <><h4>消息内容</h4>{hits.map(hit => { const c = byId.get(hit.channelId); return c && row(c, hit); })}</>}
        {error ? <div className="project-error" role="alert">{error}</div> : !titles.length && !hits.length && !loading &&
          <div className="finder-empty">{query ? "没有匹配的会话或消息" : "暂无会话"}</div>}
        {more && !error && <button className="btn-ghost" disabled={loading} onClick={() => setBefore(hits.at(-1)?.id)}>加载更多消息</button>}
      </div>
    </section>
  </div>;
}
