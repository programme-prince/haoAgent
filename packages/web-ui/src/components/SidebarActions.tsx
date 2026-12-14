import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconBot, IconCheck, IconFilter, IconGroup, IconListTree, IconPause, IconPlus, IconSearch } from "../icons.js";

type Entry = { label: string; icon: React.ReactNode; checked?: boolean; danger?: boolean; run: () => void };

export function SidebarMenu({ title, icon, entries, className = "" }: {
  title: string; icon: React.ReactNode; entries: Entry[]; className?: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const menu = panel.current;
    const rect = trigger.current.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom + menu.offsetHeight + 12 < window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - menu.offsetHeight - 4)}px`;
    menu.querySelector("button")?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const outside = (e: Event) => {
      if (!panel.current?.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  return <>
    <button ref={trigger} type="button" className={`sec-add-btn ${className}`} title={title} aria-label={title}
      aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(!open)}>{icon}</button>
    {open && createPortal(<div ref={panel} role="menu" aria-label={title} className="side-actions-menu" onKeyDown={e => {
      if (e.key === "Escape") { e.stopPropagation(); setOpen(false); trigger.current?.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll("button"));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
      }
    }}>
      {entries.map(entry => <button key={entry.label} type="button" role={entry.checked === undefined ? "menuitem" : "menuitemcheckbox"}
        aria-checked={entry.checked} className={entry.danger ? "danger" : ""} onClick={(e) => {
          setOpen(false);
          if (e.detail === 0) trigger.current?.focus();
          entry.run();
        }}>{entry.icon}<span>{entry.label}</span>{entry.checked && <IconCheck size={14} />}</button>)}
    </div>, document.body)}
  </>;
}

export function BotActions(props: {
  hidePaused: boolean; togglePaused: () => void; sorted: boolean; toggleSort: () => void;
  collapsed: boolean; toggleAll: () => void; search: () => void; addBot: () => void; addGroup: () => void;
}) {
  return <div className="sec-actions">
    <SidebarMenu className="sec-hover-action" title="Bot 选项" icon={<IconFilter size={15} />} entries={[
      { label: "按名称排序", icon: <IconListTree />, checked: props.sorted, run: props.toggleSort },
      { label: "隐藏已暂停的 Bot", icon: <IconPause />, checked: props.hidePaused, run: props.togglePaused },
      { label: props.collapsed ? "展开所有会话" : "折叠所有会话", icon: <IconBot />, run: props.toggleAll },
    ]} />
    <button className="sec-add-btn sec-hover-action" title="筛选侧栏" aria-label="筛选侧栏" onClick={props.search}><IconSearch /></button>
    <SidebarMenu title="新建 Bot 或群聊" icon={<IconPlus />} entries={[
      { label: "创建 Bot", icon: <IconBot />, run: props.addBot },
      { label: "新建协作群聊", icon: <IconGroup />, run: props.addGroup },
    ]} />
  </div>;
}
