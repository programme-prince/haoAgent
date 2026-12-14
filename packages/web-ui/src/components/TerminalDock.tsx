import { fileDrag, fileLinks, quotedPath, type OpenTerminalFile } from "../terminal-files.js";
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { arrange, type Box } from "../terminal-layout.js";
import type { Pane, TerminalState } from "../use-terminals.js";
import { TerminalCommands } from "./TerminalCommands.js";
import { TerminalSettings } from "./TerminalSettings.js";
import { fonts, shellNames, type TerminalPreferences } from "../terminal-preferences.js";
import { IconChat, IconZap, IconSettings, IconColumns, IconChevronUp, IconChevronDown, IconClose, IconMinus, IconPlus, IconSearch, IconTerminal, IconTrash } from "../icons.js";
import "./terminal.css";

function appearance(node: HTMLElement, { dark, font, size }: TerminalPreferences["value"]) {
  const styles = getComputedStyle(node);
  const color = (name: string) => styles.getPropertyValue(`--color-${name}`).trim();
  const fallback = styles.getPropertyValue("--font-code-sm-family").trim();
  return {
    fontFamily: `${font === fonts[0] ? "" : `"${font}", `}${fallback}, "Microsoft YaHei", "PingFang SC"`,
    fontSize: size,
    theme: {
      background: color(dark ? "primary" : "surface"), foreground: color(dark ? "surface" : "primary"),
      cursor: color(dark ? "usage-jade" : "accent"), selectionBackground: color(dark ? "glass-border-subtle" : "accent-ring"),
      black: color("primary"), red: color(dark ? "error-border" : "error"), green: color(dark ? "usage-leaf" : "success"),
      yellow: color(dark ? "revision-border" : "warning"), blue: color("unread"), magenta: color("effort-purple"),
      cyan: color(dark ? "usage-jade" : "accent"), white: color("surface-active"), brightBlack: color("secondary"),
      brightRed: color("usage-heat"), brightGreen: color("usage-leaf"), brightYellow: color("usage-orange"),
      brightBlue: color("usage-iris"), brightMagenta: color("effort-purple-magenta"), brightCyan: color("usage-jade"), brightWhite: color("surface"),
    },
  };
}

type DraftAction = { insertDraft?: (text: string) => void };

function TerminalScreen({ insertDraft, openFile, prefs, tab, box, focused, state, expanded, update, find, dismiss }: DraftAction & {
  openFile: OpenTerminalFile; prefs: TerminalPreferences; tab: Pane; box?: Box; focused: boolean; state: TerminalState; expanded: boolean; update: TerminalState["update"]; find: boolean; dismiss: () => void;
}) {
  const currentOpen = useRef(openFile);
  currentOpen.current = openFile;
  const visible = !!box;
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; search: SearchAddon; fit: FitAddon } | null>(null);
  const [selected, setSelected] = useState(false);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const node = container.current!;
    const api = window.__HAOAGENT_TERMINAL__!;
    const { id, shell, cwd } = tab;
    const term = new Terminal({
      ...appearance(node, prefs.value), lineHeight: 1.35,
      scrollback: 5000, minimumContrastRatio: 5, cursorBlink: true, disableStdin: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    instance.current = { term, search, fit };
    term.open(node);
    term.registerLinkProvider({ provideLinks: (row, done) => done(fileLinks(term, row, cwd, (path, line) => currentOpen.current(path, line))) });
    let started = false, disposed = false, exited = false;
    const send = (data: string) => {
      if (!started || exited || disposed) return;
      for (let i = 0; i < data.length; i += 65536) api.send(id, { type: "input", data: data.slice(i, i + 65536) });
    };
    term.onData(send);
    term.onSelectionChange(() => setSelected(term.hasSelection()));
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
      const launch = async () => {
        if (shell === "wsl" && !(await api.shells()).includes(shell)) throw new Error("未检测到 WSL 发行版，请安装后重启或选择其他 Shell");
        if (!disposed) await api.start({ id, cwd, shell, cols: term.cols, rows: term.rows });
      };
      void launch().catch(error => {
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
    const node = container.current!, current = instance.current;
    if (!current) return;
    current.term.options = appearance(node, prefs.value);
    if (visible && node.clientWidth && node.clientHeight) current.fit.fit();
  }, [prefs.value.dark, prefs.value.font, prefs.value.size, visible]);
  useEffect(() => {
    if (focused && !find && (state.floating || !document.querySelector(".term-dock.floating:not([hidden])"))) {
      instance.current?.search.clearDecorations();
      instance.current?.term.focus();
    }
  }, [focused, find, expanded]);
  function searchFor(text: string, back = false) {
    const search = instance.current?.search;
    setQuery(text);
    setMissing(!!text && !(back ? search?.findPrevious(text) : search?.findNext(text)));
    if (!text) instance.current?.term.clearSelection();
  }
  return <div className="term-screen" hidden={!visible} style={box} data-active={focused} data-pid={tab.pid}
    onDragOver={e => { e.preventDefault(); e.stopPropagation(); }}
    onDrop={e => {
      e.preventDefault(); e.stopPropagation();
      if (tab.status !== "running") return;
      const paths = e.dataTransfer.files.length ? Array.from(e.dataTransfer.files, f => window.__HAOAGENT_TERMINAL__!.filePath(f)) : [e.dataTransfer.getData(fileDrag)];
      const quoted = paths.map(path => quotedPath(path, tab.shell));
      if (quoted.some(s => !s)) return window.alert("无法安全插入此路径，请使用其他 Shell 或检查文件名");
      instance.current?.term.focus();
      instance.current?.term.paste(quoted.join(" "));
    }}
    onFocusCapture={() => state.focus(tab.id)} onPointerDownCapture={() => state.focus(tab.id)}>
    {visible && state.active!.panes.length > 1 && <div className="term-pane-title">
      <button title={`${tab.cwd} · PID ${tab.pid ?? "…"}`} onClick={() => instance.current?.term.focus()}>{tab.title}</button>
      <button className="icon-btn" title="关闭窗格" onClick={() => state.closePane(tab.id)}><IconClose size={12} /></button>
    </div>}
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
    {selected && visible && insertDraft && <button className="term-to-draft btn" title="插入会话草稿" onClick={() => {
      const text = instance.current?.term.getSelection();
      if (text) {
        instance.current?.term.blur();
        instance.current?.term.clearSelection();
        dismiss();
        insertDraft(text);
      }
    }}><IconChat /> 插入会话草稿</button>}
    {visible && <button className="icon-btn term-clear" title="清屏" onClick={() => {
      instance.current?.term.clear(); instance.current?.term.focus();
    }}><IconTrash /></button>}
  </div>;
}

export default function TerminalDock({ state, prefs, openFile, insertDraft }: DraftAction & { openFile: OpenTerminalFile; state: TerminalState; prefs: TerminalPreferences }) {
  const [panel, setPanel] = useState<"commands" | "settings" | null>(null);
  useEffect(() => { setPanel(null); }, [state.active?.focus]);
  function dismiss() {
    setPanel(null);
    stage.current?.querySelector<HTMLTextAreaElement>('[data-active=true] textarea')?.focus();
  }
  const { tabs, local, active, create, select, close, expanded, update } = state;
  const stage = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const node = stage.current!;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth && node.clientHeight) setSize({ width: node.clientWidth, height: node.clientHeight });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const { boxes, dividers } = arrange(active?.layout, size.width, size.height);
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
  return <section aria-label={state.floating ? "浮动终端面板" : "终端面板"} hidden={!active} className={`term-dock${state.floating ? " floating" : ""}${expanded ? " full" : ""}`}
    style={{ height: expanded ? "100%" : state.floating ? "56vh" : height }} onKeyDown={e => {
      e.stopPropagation();
      if (e.ctrlKey && e.shiftKey && e.code === "KeyF" && active) { e.preventDefault(); setFindId(active.focus); }
    }}>
    {!expanded && !state.floating && <div className="term-divider" role="separator" aria-label="调整终端高度" onPointerDown={e => {
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, height: e.currentTarget.parentElement!.clientHeight };
    }} onPointerMove={e => {
      if (drag.current) setHeight(Math.max(120, Math.min(window.innerHeight, drag.current.height + drag.current.y - e.clientY)));
    }} onLostPointerCapture={() => { drag.current = null; }} />}
    <div className="term-bar">
      {state.floating && <strong className="term-caption">浮动终端</strong>}
      <div className="term-tabs" ref={strip} onWheel={e => { e.currentTarget.scrollLeft += e.deltaY; }}>{local.map(t => <button key={t.id} className="term-tab" aria-pressed={active?.id === t.id}
        title={`${t.cwd}${t.pid ? ` · PID ${t.pid}` : ""}`} onClick={() => select(t.id, !!expanded)}>
        <IconTerminal />{t.title}{t.status === "exited" ? " · 已退出" : t.status === "starting" ? " …" : ""}
      </button>)}</div>
      <button className="icon-btn" title="新建终端" onClick={() => create()}><IconPlus /></button>
      {window.__HAOAGENT_TERMINAL__?.windows && <select className="term-shell" title="选择 Shell 新建终端" aria-label="选择 Shell 新建终端" value="" onChange={e => create(e.target.value as keyof typeof shellNames)}>
        <option value="" disabled>⌄</option>{(Object.keys(shellNames) as (keyof typeof shellNames)[]).filter(k => k !== "shell").map(k => <option key={k} value={k} disabled={!prefs.shells.includes(k)}>{shellNames[k]}{!prefs.shells.includes(k) && "（未检测到）"}</option>)}
      </select>}
      {active && <>
        <button className="icon-btn" title="左右分屏" onClick={() => state.split("x")}><IconColumns size={16} /></button>
        <button className="icon-btn" title="上下分屏" onClick={() => state.split("y")}><IconColumns size={16} className="term-rows" /></button>
        <button className="icon-btn" title="查找终端输出" onClick={() => setFindId(findId === active.focus ? "" : active.focus)}><IconSearch /></button>
        <button className="icon-btn" title="快捷命令" aria-expanded={panel === "commands"} onClick={() => setPanel(panel === "commands" ? null : "commands")}><IconZap /></button>
        <button className="icon-btn" title="终端设置" aria-expanded={panel === "settings"} onClick={() => setPanel(panel === "settings" ? null : "settings")}><IconSettings /></button>
        {!state.floating && <button className="icon-btn" title={expanded ? "停靠到底部" : "最大化终端"} onClick={() => select(active.id, !expanded)}>{expanded ? <IconChevronDown /> : <IconChevronUp />}</button>}
        <button className="icon-btn" title="收起终端" onClick={() => select("")}><IconMinus /></button>
        <button className="icon-btn" title={active.panes.length > 1 ? "结束并关闭全部窗格" : "结束并关闭当前终端"} onClick={() => close([active.id])}><IconClose /></button>
      </>}
    </div>
    {panel === "settings" && <TerminalSettings prefs={prefs} dismiss={dismiss} />}
    {panel === "commands" && active && <TerminalCommands key={active.focus} target={active.panes.find(p => p.id === active.focus)!} dismiss={dismiss} />}
    <div className="term-stage" data-dark={prefs.value.dark} ref={stage}>
      {tabs.flatMap(t => t.panes).map(p => <TerminalScreen key={p.id} insertDraft={insertDraft} openFile={openFile} prefs={prefs} tab={p} box={boxes.get(p.id)} state={state}
        focused={active?.focus === p.id} expanded={!!expanded} update={update} find={findId === p.id} dismiss={() => setFindId("")} />)}
      {dividers.map(({ id, axis, box, start, span, ratio }) => <div key={`split:${id}`} className={`term-split ${axis}`}
        role="separator" tabIndex={0} aria-orientation={axis === "x" ? "vertical" : "horizontal"} aria-label="调整窗格比例"
        aria-valuenow={Math.round(ratio * 100)} style={box} onDoubleClick={() => state.resize(id, .5)}
        onKeyDown={e => {
          const keys = axis === "x" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
          if (keys.includes(e.key)) { e.preventDefault(); state.resize(id, ratio + (e.key === keys[0] ? -.05 : .05)); }
        }} onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const node = stage.current!, r = node.getBoundingClientRect();
          const offset = axis === "x" ? e.clientX - r.left + node.scrollLeft : e.clientY - r.top + node.scrollTop;
          state.resize(id, (offset - start - 3) / span);
        }} />)}
    </div>
  </section>;
}
