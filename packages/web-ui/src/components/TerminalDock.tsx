import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import type { ShellTab, TerminalState } from "../use-terminals.js";
import { IconChevronUp, IconChevronDown, IconClose, IconMinus, IconPlus, IconSearch, IconTerminal, IconTrash } from "../icons.js";
import "./terminal.css";

function TerminalScreen({ tab, visible, expanded, update, find, dismiss }: {
  tab: ShellTab; visible: boolean; expanded: boolean; update: TerminalState["update"]; find: boolean; dismiss: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; search: SearchAddon } | null>(null);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const node = container.current!;
    const api = window.__HAOAGENT_TERMINAL__!;
    const { id, shell, cwd } = tab;
    const styles = getComputedStyle(node);
    const color = (name: string) => styles.getPropertyValue(`--color-${name}`).trim();
    const term = new Terminal({
      fontFamily: styles.getPropertyValue("--font-code-sm-family").trim(), fontSize: 13, lineHeight: 1.35,
      scrollback: 5000, minimumContrastRatio: 5, cursorBlink: true, disableStdin: true,
      theme: { background: color("surface"), foreground: color("primary"), cursor: color("accent"),
        selectionBackground: color("accent-ring"), red: color("error"), green: color("success"), cyan: color("accent") },
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    instance.current = { term, search };
    term.open(node);
    let started = false, disposed = false, exited = false;
    const send = (data: string) => {
      if (!started || exited || disposed) return;
      for (let i = 0; i < data.length; i += 65536) api.send(id, { type: "input", data: data.slice(i, i + 65536) });
    };
    term.onData(send);
    term.onResize(({ cols, rows }) => { if (started && !exited) api.send(id, { type: "resize", cols, rows }); });
    term.attachCustomKeyEventHandler(e => {
      if (e.type !== "keydown" || !e.ctrlKey) return true;
      if (e.code === "KeyC" && term.hasSelection()) {
        e.preventDefault();
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.code === "KeyV" || (e.shiftKey && e.code === "KeyF")) return false;
      return true;
    });
    const unsubscribe = api.listen((target, event) => {
      if (id !== target || disposed) return;
      if (event.type === "output") term.write(event.data, () => {
        if (!disposed && !exited) api.send(id, { type: "ack" });
      });
      else if (event.type === "ready") {
        term.options.disableStdin = false;
        update(id, { status: "running", pid: event.pid });
      } else {
        exited = true;
        term.options.disableStdin = true;
        update(id, { status: "exited", code: event.code, error: event.error });
      }
    });
    // Wait for layout. This also avoids spawning twice during StrictMode's probe mount.
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth || !node.clientHeight || disposed) return;
      fit.fit();
      if (started) return;
      started = true;
      void api.start({ id, cwd, shell, cols: term.cols, rows: term.rows }).catch(error => {
        exited = true;
        if (!disposed) update(id, { status: "exited", error: String(error).replace(/^.*Error: /, "") });
      });
    });
    observer.observe(node);
    return () => {
      disposed = true;
      observer.disconnect();
      unsubscribe();
      if (started && !exited) api.send(id, { type: "stop" });
      instance.current = null;
      term.dispose();
    };
  }, [tab.id]);
  useEffect(() => {
    if (visible && !find) {
      instance.current?.search.clearDecorations();
      instance.current?.term.focus();
    }
  }, [visible, find, expanded]);
  function searchFor(text: string, back = false) {
    const search = instance.current?.search;
    setQuery(text);
    setMissing(!!text && !(back ? search?.findPrevious(text) : search?.findNext(text)));
    if (!text) instance.current?.term.clearSelection();
  }
  return <div className="term-screen" hidden={!visible}>
    {find && visible && <div className="term-find">
      <input autoFocus placeholder="查找终端输出" aria-label="查找终端输出" value={query} onChange={e => searchFor(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape") dismiss(); if (e.key === "Enter") searchFor(query, e.shiftKey); }} />
      {missing && <span>无匹配</span>}
      <button className="icon-btn" title="上一个" onClick={() => searchFor(query, true)}><IconChevronUp /></button>
      <button className="icon-btn" title="下一个" onClick={() => searchFor(query)}><IconChevronDown /></button>
      <button className="icon-btn" title="关闭查找" onClick={dismiss}><IconClose /></button>
    </div>}
    <div ref={container} className="term-surface" />
    {tab.status === "exited" && <div className="term-end" role="status">{tab.error || `进程已退出 · 退出码 ${tab.code}`}</div>}
    {visible && <button className="icon-btn term-clear" title="清屏" onClick={() => {
      instance.current?.term.clear(); instance.current?.term.focus();
    }}><IconTrash /></button>}
  </div>;
}

export default function TerminalDock({ state }: { state: TerminalState }) {
  const { tabs, local, active, create, select, close, expanded, update } = state;
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = strip.current;
    const tab = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !tab) return;
    const bounds = tab.getBoundingClientRect();
    const viewport = row.getBoundingClientRect();
    if (bounds.left < viewport.left) row.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) row.scrollLeft += bounds.right - viewport.right;
  }, [active?.id, expanded]);
  const [height, setHeight] = useState(246);
  const [findId, setFindId] = useState("");
  const drag = useRef<{ y: number; height: number } | null>(null);
  return <section aria-label="终端面板" hidden={!active} className={`term-dock${expanded ? " full" : ""}`}
    style={{ height: expanded ? "100%" : height }} onKeyDown={e => {
      e.stopPropagation();
      if (e.ctrlKey && e.shiftKey && e.code === "KeyF" && active) { e.preventDefault(); setFindId(active.id); }
    }}>
    {!expanded && <div className="term-divider" role="separator" aria-label="调整终端高度" onPointerDown={e => {
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, height: e.currentTarget.parentElement!.clientHeight };
    }} onPointerMove={e => {
      if (drag.current) setHeight(Math.max(120, Math.min(window.innerHeight, drag.current.height + drag.current.y - e.clientY)));
    }} onLostPointerCapture={() => { drag.current = null; }} />}
    <div className="term-bar">
      <div className="term-tabs" ref={strip} onWheel={e => { e.currentTarget.scrollLeft += e.deltaY; }}>{local.map(t => <button key={t.id} className="term-tab" aria-pressed={active?.id === t.id}
        title={`${t.cwd}${t.pid ? ` · PID ${t.pid}` : ""}`} onClick={() => select(t.id, !!expanded)}>
        <IconTerminal />{t.title}{t.status === "exited" ? " · 已退出" : t.status === "starting" ? " …" : ""}
      </button>)}</div>
      <button className="icon-btn" title="新建终端" onClick={() => create()}><IconPlus /></button>
      {window.__HAOAGENT_TERMINAL__?.windows && <select className="term-shell" title="选择 Shell 新建终端" aria-label="选择 Shell 新建终端" value="" onChange={e => create(e.target.value === "cmd" ? "cmd" : "powershell")}>
        <option value="" disabled>⌄</option><option value="powershell">PowerShell</option><option value="cmd">CMD</option>
      </select>}
      {active && <>
        <button className="icon-btn" title="查找终端输出" onClick={() => setFindId(findId === active.id ? "" : active.id)}><IconSearch /></button>
        <button className="icon-btn" title={expanded ? "停靠到底部" : "最大化终端"} onClick={() => select(active.id, !expanded)}>{expanded ? <IconChevronDown /> : <IconChevronUp />}</button>
        <button className="icon-btn" title="收起终端" onClick={() => select("")}><IconMinus /></button>
        <button className="icon-btn" title="结束并关闭当前终端" onClick={() => close([active.id])}><IconClose /></button>
      </>}
    </div>
    {tabs.map(t => <TerminalScreen key={t.id} tab={t} visible={active?.id === t.id} expanded={!!expanded} update={update} find={findId === t.id} dismiss={() => setFindId("")} />)}
  </section>;
}
