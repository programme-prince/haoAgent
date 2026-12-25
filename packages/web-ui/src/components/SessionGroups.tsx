import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, ChannelRecord, ProjectRecord } from "@haoagent/shared";
import { IconChevronRight, IconClose, IconEdit, IconListTree, IconMoreHorizontal, IconPin, IconPlus, IconTrash } from "../icons.js";
import { confirmDialog } from "../app-dialog.js";
import { GROUPS_KEY, orderGroups, readGroups, sessionSource, toggleMember, visibleMembers, type SessionGroup } from "../session-groups.js";
import { SidebarMenu } from "./SidebarActions.js";
import { Collapsible } from "./Collapsible.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./session-groups.css";

type Draft = { group?: SessionGroup; channel?: ChannelRecord };

export function useSessionGroups(toast: (message: string) => void) {
  const { t } = useTranslation("projects");
  const [groups, setGroups] = useState(() => {
    try { return readGroups(localStorage.getItem(GROUPS_KEY)); } catch { return []; }
  });
  const [draft, edit] = useState<Draft>();
  const save = (next: SessionGroup[]) => {
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(next)); }
    catch { toast(t("sessionGroups.storageError")); return; }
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
  const { t } = useTranslation("projects");
  const [open, setOpen] = useState(true);
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const isOpen = open || !!query;
  return <section className="session-groups" aria-label={t("sessionGroups.title")}>
    <div className="sec-header">
      <button type="button" className="sec-toggle" aria-expanded={isOpen} onClick={() => setOpen(v => !v)}>
        <IconChevronRight size={12} className={`disclosure-chevron ${isOpen ? "open" : ""}`} />
        <span>{t("sessionGroups.title")}</span>
      </button>
      <button className="sec-add-btn" title={t("sessionGroups.newGroup")} aria-label={t("sessionGroups.newGroup")} onClick={() => model.edit({})}><IconPlus /></button>
    </div>
    <Collapsible open={isOpen} className="sec-collapsible">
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
          <SidebarMenu title={t("sessionGroups.menuTitle", { name: group.name })} icon={<IconMoreHorizontal />} entries={[
            { label: group.pinned ? t("sessionGroups.unpin") : t("sessionGroups.pin"), icon: <IconPin />, run: () => model.update({ ...group, pinned: !group.pinned }) },
            { label: t("sessionGroups.editNameAndMembers"), icon: <IconEdit />, run: () => model.edit({ group }) },
            { label: t("sessionGroups.disband"), icon: <IconTrash />, danger: true, run: () => void (async () => {
              if (
                await confirmDialog(t("sessionGroups.disbandConfirm", { name: group.name }), {
                  title: t("sessionGroups.disband"),
                  confirmLabel: t("sessionGroups.disband"),
                  danger: true,
                })
              ) {
                model.save(model.groups.filter(g => g.id !== group.id));
              }
            })() },
          ]} />
        </div>
        {open && !shown.length && <button className="sg-empty" onClick={() => model.edit({ group })}>{t("sessionGroups.emptyAdd")}</button>}
        {open && shown.map(c => {
          const source = sessionSource(c, bots, projectMap);
          return <div className="sg-line sg-member" key={c.id} data-current={activeId === c.id}>
            <button className="sg-open" title={c.name + "\n" + source} onClick={() => onOpen(c.id)}>
              <span className="project-text">{c.name}</span><small className="project-text">{source}</small>
            </button>
            <button className="sec-add-btn" title={t("sessionGroups.removeFromGroup")} aria-label={t("sessionGroups.removeFromGroupAria", { name: c.name })}
              onClick={() => model.update({ ...group, members: toggleMember(group.members, c.id) })}><IconClose size={12} /></button>
          </div>;
        })}
      </div>;
    })}
    </Collapsible>
  </section>;
}

export function SessionGroupDialog({ model, channels, bots, projects }: Props) {
  const { t } = useTranslation("projects");
  const { group, channel } = model.draft!;
  const [name, setName] = useState(group?.name ?? "");
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState(group?.members ?? []);
  const [selected, setSelected] = useState(model.groups.filter(g => channel && g.members.includes(channel.id)).map(g => g.id));
  const close = () => model.edit(undefined);
  const ref = useWorkspaceDialog<HTMLFormElement>(close);
  const duplicate = model.groups.some(g => g.id !== group?.id && g.name.toLowerCase() === name.trim().toLowerCase());
  const title = channel ? t("sessionGroups.dialogAddOrRemove") : group ? t("sessionGroups.editNameAndMembers") : t("sessionGroups.newGroup");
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
      <div className="modal-header"><h3>{title}</h3><button className="icon-btn" type="button" aria-label={t("sessionGroups.closeAria")} onClick={close}><IconClose /></button></div>
      <div className="modal-body">
        {channel && <div className="project-location">{channel.name} · {sessionSource(channel, bots, projectMap)}</div>}
        <div className="field"><label htmlFor="sg-name">{channel && model.groups.length ? t("sessionGroups.newGroupOptional") : t("sessionGroups.nameLabel")}</label>
          <input autoFocus id="sg-name" value={name} maxLength={64} placeholder={t("sessionGroups.namePlaceholder")} onChange={e => setName(e.target.value)} />
          {duplicate && <span role="alert" className="project-error">{t("sessionGroups.duplicateError")}</span>}
        </div>
        {!channel && <div className="field"><input type="search" aria-label={t("sessionGroups.filterAria")} placeholder={t("sessionGroups.filterPlaceholder")} value={query} onChange={e => setQuery(e.target.value)} /></div>}
        <div className="sg-choices">
          {channel ? model.groups.map(g => <label key={g.id}><input type="checkbox" checked={selected.includes(g.id)}
            onChange={() => setSelected(toggleMember(selected, g.id))} /><span>{g.name}</span></label>)
            : choices.map(c => <label key={c.id}><input type="checkbox" checked={ids.includes(c.id)} onChange={() => setIds(toggleMember(ids, c.id))} />
              <span>{c.name}<small>{sessionSource(c, bots, projectMap)}</small></span></label>)}
          {!channel && !choices.length && <small>{t("sessionGroups.noMatchingSessions")}</small>}
        </div>
        <small>{t("sessionGroups.localOnlyHint")}</small>
      </div>
      <div className="modal-footer"><button className="btn" type="button" onClick={close}>{t("sessionGroups.cancel")}</button>
        <button className="btn primary" disabled={disabled}>{t("sessionGroups.saveGroup")}</button></div>
    </form>
  </div>;
}
