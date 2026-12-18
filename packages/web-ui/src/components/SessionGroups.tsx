import React, { useMemo, useState } from "react";
import type { BotConfig, ChannelRecord, ProjectRecord } from "@haoagent/shared";
import { IconChevronRight, IconClose, IconEdit, IconListTree, IconMoreHorizontal, IconPin, IconPlus, IconTrash } from "../icons.js";
import { confirmDialog } from "../app-dialog.js";
import { GROUPS_KEY, orderGroups, readGroups, sessionSource, toggleMember, visibleMembers, type SessionGroup } from "../session-groups.js";
import { SidebarMenu } from "./SidebarActions.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./session-groups.css";

type Draft = { group?: SessionGroup; channel?: ChannelRecord };

export function useSessionGroups(toast: (message: string) => void) {
  const [groups, setGroups] = useState(() => {
    try { return readGroups(localStorage.getItem(GROUPS_KEY)); } catch { return []; }
  });
  const [draft, edit] = useState<Draft>();
  const save = (next: SessionGroup[]) => {
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(next)); }
    catch { toast("无法保存会话组，请检查本机存储空间"); return; }
    setGroups(next);
    edit(undefined);
  };
  const update = (group: SessionGroup) => save(groups.map(g => g.id === group.id ? group : g));
  return { groups: useMemo(() => orderGroups(groups), [groups]), draft, edit, save, update };
}

type Props = {
  model: ReturnType<typeof useSessionGroups>;
  channels: ReadonlyMap<string, ChannelRecord>;
  bots: ReadonlyMap<string, BotConfig>;
  projects: ProjectRecord[];
};

export function SessionGroups({ model, channels, bots, projects, activeId, onOpen, query }: Props & {
  activeId: string; onOpen: (id: string) => void; query: string;
}) {
  const projectMap = new Map(projects.map(p => [p.id, p]));
  return <section className="session-groups" aria-label="会话组">
    <div className="sec-header"><span>会话组</span>
      <button className="sec-add-btn" title="新建会话组" aria-label="新建会话组" onClick={() => model.edit({})}><IconPlus /></button>
    </div>
    {model.groups.map(group => {
      const members = visibleMembers(group, channels);
      const match = group.name.toLowerCase().includes(query);
      const shown = match ? members : members.filter(c => (c.name + " " + sessionSource(c, bots, projectMap)).toLowerCase().includes(query));
      if (!match && !shown.length) return null;
      const open = !group.collapsed;
      return <div key={group.id} className="sg-block">
        <div className="sg-line">
          <button className="sg-toggle" aria-expanded={open} onClick={() => model.update({ ...group, collapsed: open })}>
            <IconChevronRight size={12} className={`disclosure-chevron ${open ? "open" : ""}`} />
            {group.pinned ? <IconPin /> : <IconListTree />}<strong className="project-text">{group.name}</strong><small>{shown.length}</small>
          </button>
          <SidebarMenu title={group.name + " 的会话组操作"} icon={<IconMoreHorizontal />} entries={[
            { label: group.pinned ? "取消置顶" : "置顶会话组", icon: <IconPin />, run: () => model.update({ ...group, pinned: !group.pinned }) },
            { label: "修改名称与成员", icon: <IconEdit />, run: () => model.edit({ group }) },
            { label: "解散会话组", icon: <IconTrash />, danger: true, run: () => void (async () => {
              if (
                await confirmDialog(`解散「${group.name}」？所有会话和聊天记录都会保留。`, {
                  title: "解散会话组",
                  confirmLabel: "解散会话组",
                  danger: true,
                })
              ) {
                model.save(model.groups.filter(g => g.id !== group.id));
              }
            })() },
          ]} />
        </div>
        {open && !shown.length && <button className="sg-empty" onClick={() => model.edit({ group })}>暂无可用会话 · 添加成员</button>}
        {open && shown.map(c => {
          const source = sessionSource(c, bots, projectMap);
          return <div className="sg-line sg-member" key={c.id} data-current={activeId === c.id}>
            <button className="sg-open" title={c.name + "\n" + source} onClick={() => onOpen(c.id)}>
              <span className="project-text">{c.name}</span><small className="project-text">{source}</small>
            </button>
            <button className="sec-add-btn" title="移出会话组" aria-label={"移出会话组 " + c.name}
              onClick={() => model.update({ ...group, members: toggleMember(group.members, c.id) })}><IconClose size={12} /></button>
          </div>;
        })}
      </div>;
    })}
  </section>;
}

export function SessionGroupDialog({ model, channels, bots, projects }: Props) {
  const { group, channel } = model.draft!;
  const [name, setName] = useState(group?.name ?? "");
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState(group?.members ?? []);
  const [selected, setSelected] = useState(model.groups.filter(g => channel && g.members.includes(channel.id)).map(g => g.id));
  const close = () => model.edit(undefined);
  const ref = useWorkspaceDialog<HTMLFormElement>(close);
  const duplicate = model.groups.some(g => g.id !== group?.id && g.name.toLowerCase() === name.trim().toLowerCase());
  const title = channel ? "加入或移出会话组" : group ? "修改名称与成员" : "新建会话组";
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const choices = Array.from(channels.values()).filter(c => !c.archived &&
    (c.name + " " + sessionSource(c, bots, projectMap)).toLowerCase().includes(query.trim().toLowerCase()));
  const disabled = duplicate || (!name.trim() && (!channel || !model.groups.length)) || !!(channel && !channels.has(channel.id));
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <form ref={ref} role="dialog" aria-label={title} aria-modal="true" tabIndex={-1} className="modal project-dialog sg-dialog"
      onSubmit={e => {
        e.preventDefault();
        if (disabled) return;
        if (group) return model.update({ ...group, name: name.trim(), members: ids });
        const next = channel ? model.groups.map(g => selected.includes(g.id) === g.members.includes(channel.id)
          ? g : { ...g, members: toggleMember(g.members, channel.id) }) : model.groups;
        if (name.trim()) model.save([...next, { id: crypto.randomUUID(), name: name.trim(), members: channel ? [channel.id] : ids, pinned: false, collapsed: false }]);
        else model.save(next);
      }}>
      <div className="modal-header"><h3>{title}</h3><button className="icon-btn" type="button" aria-label="关闭" onClick={close}><IconClose /></button></div>
      <div className="modal-body">
        {channel && <div className="project-location">{channel.name} · {sessionSource(channel, bots, projectMap)}</div>}
        <div className="field"><label htmlFor="sg-name">{channel && model.groups.length ? "同时新建会话组（可选）" : "会话组名称"}</label>
          <input autoFocus id="sg-name" value={name} maxLength={64} placeholder="例如，本次发布" onChange={e => setName(e.target.value)} />
          {duplicate && <span role="alert" className="project-error">此名称已被使用</span>}
        </div>
        {!channel && <div className="field"><input type="search" aria-label="筛选会话组成员" placeholder="搜索会话、项目、Bot 或目录" value={query} onChange={e => setQuery(e.target.value)} /></div>}
        <div className="sg-choices">
          {channel ? model.groups.map(g => <label key={g.id}><input type="checkbox" checked={selected.includes(g.id)}
            onChange={() => setSelected(toggleMember(selected, g.id))} /><span>{g.name}</span></label>)
            : choices.map(c => <label key={c.id}><input type="checkbox" checked={ids.includes(c.id)} onChange={() => setIds(toggleMember(ids, c.id))} />
              <span>{c.name}<small>{sessionSource(c, bots, projectMap)}</small></span></label>)}
          {!channel && !choices.length && <small>没有匹配的会话</small>}
        </div>
        <small>仅在本机保存分组。成员各自保留原有权限和聊天上下文。</small>
      </div>
      <div className="modal-footer"><button className="btn" type="button" onClick={close}>取消</button>
        <button className="btn primary" disabled={disabled}>保存会话组</button></div>
    </form>
  </div>;
}
