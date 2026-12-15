import { fileDrag, fileLinks, quotedPath, type OpenTerminalFile } from "../terminal-files.js";
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { arrange, type Box } from "../terminal-layout.js";
import type { Pane, TerminalState } from "../use-terminals.js";
import type { ToolOutputState } from "../use-tool-outputs.js";
import { formatByteCount, shortCommandTitle, stripAnsiForPreview, unwrapCommandLabel, type ToolOutputEntry } from "../tool-outputs.js";
import type { WsConnectionPhase } from "../api.js";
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

function aiStatusLabel(entry: ToolOutputEntry): string {
  if (entry.status === "running") return entry.live ? "实时运行中" : "执行中";
  if (entry.status === "cancelled") return "已取消";
  if (entry.status === "error") {
    return typeof entry.exitCode === "number" ? `失败 · 退出码 ${entry.exitCode}` : "执行失败";
  }
  if (!entry.live && entry.totalChars === 0) return "结果预览";
  return typeof entry.exitCode === "number" ? `已完成 · 退出码 ${entry.exitCode}` : "已完成";
}

function AiOutputScreen({
  entry,
  botName,
  visible,
  prefs,
  openFile,
  insertDraft,
  find,
  dismiss,
  wsPhase,
}: DraftAction & {
  entry: ToolOutputEntry;
  botName?: string;
  visible: boolean;
  prefs: TerminalPreferences;
  openFile: OpenTerminalFile;
  find: boolean;
  dismiss: () => void;
  wsPhase: WsConnectionPhase;
}) {
  const currentOpen = useRef(openFile);
  currentOpen.current = openFile;
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; search: SearchAddon; fit: FitAddon } | null>(null);
  const writtenRef = useRef({ text: "", totalChars: 0, droppedChars: 0, usingFallback: false });
  const [followTail, setFollowTail] = useState(true);
  const followRef = useRef(true);
  followRef.current = followTail;
  const [selected, setSelected] = useState(false);
  const [copied, setCopied] = useState(false);
  const [query, setQuery] = useState("");
  const [missing, setMissing] = useState(false);

  const effectiveText =
    entry.output.length > 0
      ? entry.output
      : entry.status !== "running" && entry.fallbackPreview
        ? entry.fallbackPreview
        : "";
  const commandLabel = unwrapCommandLabel(entry.command) || entry.command || entry.toolName;

  useEffect(() => {
    const node = container.current!;
    const term = new Terminal({
      ...appearance(node, prefs.value),
      lineHeight: 1.35,
      scrollback: 5000,
      minimumContrastRatio: 5,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      disableStdin: true,
      convertEol: true,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    instance.current = { term, search, fit };
    writtenRef.current = { text: "", totalChars: 0, droppedChars: 0, usingFallback: false };
    term.open(node);
    if (term.textarea) {
      term.textarea.readOnly = true;
      term.textarea.setAttribute("aria-readonly", "true");
      term.textarea.setAttribute("aria-label", "AI 命令只读输出");
    }
    if (entry.cwd) {
      const cwd = entry.cwd;
      term.registerLinkProvider({
        provideLinks: (row, done) =>
          done(fileLinks(term, row, cwd, (path, line) => currentOpen.current(path, line))),
      });
    }
    term.onSelectionChange(() => setSelected(term.hasSelection()));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return false;
      if (e.ctrlKey && e.code === "KeyC" && term.hasSelection()) {
        e.preventDefault();
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.code === "KeyF") return false;
      // Strictly read-only: never let keyboard input write into the AI output screen.
      return false;
    });
    const onScroll = () => {
      const buf = term.buffer.active;
      const atBottom = buf.viewportY >= buf.baseY - 1;
      setFollowTail(atBottom);
    };
    const scrollDisposable = term.onScroll(onScroll);
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth || !node.clientHeight) return;
      fit.fit();
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      scrollDisposable.dispose();
      instance.current = null;
      term.dispose();
    };
  }, [entry.key]);

  useEffect(() => {
    const current = instance.current;
    if (!current) return;
    const { term } = current;
    const prev = writtenRef.current;

    const afterWrite = () => {
      if (followRef.current) term.scrollToBottom();
    };

    if (entry.output.length > 0) {
      if (prev.usingFallback || entry.totalChars < prev.totalChars) {
        term.reset();
        term.write(entry.output, afterWrite);
      } else if (entry.totalChars > prev.totalChars) {
        const added = entry.totalChars - prev.totalChars;
        if (added <= entry.output.length) {
          term.write(entry.output.slice(entry.output.length - added), afterWrite);
        } else {
          term.reset();
          term.write(entry.output, afterWrite);
        }
      } else if (entry.output !== prev.text) {
        term.reset();
        term.write(entry.output, afterWrite);
      }
      writtenRef.current = {
        text: entry.output,
        totalChars: entry.totalChars,
        droppedChars: entry.droppedChars,
        usingFallback: false,
      };
    } else if (entry.status !== "running" && entry.fallbackPreview && prev.text !== entry.fallbackPreview) {
      if (prev.text) term.reset();
      term.write(entry.fallbackPreview, afterWrite);
      writtenRef.current = {
        text: entry.fallbackPreview,
        totalChars: 0,
        droppedChars: 0,
        usingFallback: true,
      };
    }
  }, [entry.output, entry.totalChars, entry.droppedChars, entry.status, entry.fallbackPreview]);

  useEffect(() => {
    const node = container.current;
    const current = instance.current;
    if (!node || !current) return;
    current.term.options = {
      ...appearance(node, prefs.value),
      cursorBlink: false,
      cursorInactiveStyle: "none",
      disableStdin: true,
      convertEol: true,
    };
    if (visible && node.clientWidth && node.clientHeight) {
      current.fit.fit();
      if (followRef.current) current.term.scrollToBottom();
    }
  }, [prefs.value.dark, prefs.value.font, prefs.value.size, visible]);

  function searchFor(text: string, back = false) {
    const search = instance.current?.search;
    setQuery(text);
    setMissing(!!text && !(back ? search?.findPrevious(text) : search?.findNext(text)));
    if (!text) instance.current?.term.clearSelection();
  }

  function handleCopyAll() {
    const plain = stripAnsiForPreview(effectiveText);
    if (!plain) return;
    void navigator.clipboard?.writeText(plain).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {}
    );
  }

  const disconnectedWhileRunning =
    entry.status === "running" && (wsPhase === "reconnecting" || wsPhase === "disconnected");

  return (
    <div
      className="term-screen term-ai-screen"
      hidden={!visible}
      data-active={visible}
      data-ai-output="true"
      data-readonly="true"
      data-call-id={entry.callId}
      data-status={entry.status}
    >
      <div className="term-ai-head">
        <span className="term-ai-badge">AI 只读</span>
        <span className={`term-ai-status ${entry.status}`} role="status">
          {entry.status === "running" && <span className="activity-spinner" aria-hidden="true" />}
          {aiStatusLabel(entry)}
        </span>
        {botName && <span className="term-ai-bot">{botName}</span>}
        <code className="term-ai-cmd" title={entry.command || entry.toolName}>
          $ {commandLabel}
        </code>
        {entry.droppedChars > 0 && (
          <span
            className="term-ai-notice"
            title={`总输出 ${formatByteCount(entry.totalChars)}，为保障性能已省略前 ${formatByteCount(entry.droppedChars)}`}
          >
            已省略前 {formatByteCount(entry.droppedChars)}
          </span>
        )}
        {disconnectedWhileRunning && (
          <span className="term-ai-notice warn" role="alert">
            连接中断，重连后自动补齐
          </span>
        )}
        {entry.status === "running" && !followTail && (
          <button
            type="button"
            className="term-ai-action"
            onClick={() => {
              setFollowTail(true);
              instance.current?.term.scrollToBottom();
            }}
          >
            跟随末尾
          </button>
        )}
        {effectiveText && (
          <button type="button" className="term-ai-action" onClick={handleCopyAll}>
            {copied ? "已复制" : "复制输出"}
          </button>
        )}
      </div>
      {find && visible && (
        <div className="term-find">
          <input
            autoFocus
            placeholder="查找命令输出"
            aria-label="查找命令输出"
            value={query}
            onChange={(e) => searchFor(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") dismiss();
              if (e.key === "Enter") searchFor(query, e.shiftKey);
            }}
          />
          {missing && <span>无匹配</span>}
          <button className="icon-btn" title="上一个" onClick={() => searchFor(query, true)}>
            <IconChevronUp />
          </button>
          <button className="icon-btn" title="下一个" onClick={() => searchFor(query)}>
            <IconChevronDown />
          </button>
          <button className="icon-btn" title="关闭查找" onClick={dismiss}>
            <IconClose />
          </button>
        </div>
      )}
      <div className="term-ai-body">
        <div ref={container} className="term-surface" />
        {!effectiveText && (
          <div className="term-ai-empty" role="status">
            {entry.status === "running"
              ? entry.live
                ? "命令运行中，等待输出…"
                : "命令运行中… 当前引擎不支持实时输出流，完成后将显示结果预览。"
              : "该命令未产生输出。"}
          </div>
        )}
      </div>
      {selected && visible && insertDraft && (
        <button
          className="term-to-draft btn"
          title="插入会话草稿"
          onClick={() => {
            const text = instance.current?.term.getSelection();
            if (text) {
              instance.current?.term.blur();
              instance.current?.term.clearSelection();
              dismiss();
              insertDraft(text);
            }
          }}
        >
          <IconChat /> 插入会话草稿
        </button>
      )}
    </div>
  );
}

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

export default function TerminalDock({
  state,
  aiOutputs,
  botNames,
  prefs,
  openFile,
  insertDraft,
}: DraftAction & {
  openFile: OpenTerminalFile;
  state: TerminalState;
  aiOutputs?: ToolOutputState;
  botNames?: Map<string, string>;
  prefs: TerminalPreferences;
}) {
  const [panel, setPanel] = useState<"commands" | "settings" | null>(null);
  const aiActive = !state.floating ? aiOutputs?.active : undefined;
  const aiLocal = !state.floating ? aiOutputs?.localTabs ?? [] : [];
  const manualActive = aiActive ? undefined : state.active;
  const visible = Boolean(manualActive || aiActive);
  const isExpanded = Boolean(state.expanded || (!state.floating && aiOutputs?.expanded));
  const activeKey = aiActive ? `ai:${aiActive.key}` : manualActive?.focus ?? "";

  useEffect(() => { setPanel(null); }, [activeKey]);
  function dismiss() {
    setPanel(null);
    if (manualActive) {
      stage.current?.querySelector<HTMLTextAreaElement>('[data-active=true] textarea')?.focus();
    }
  }
  const { tabs, local, create, select, close, update } = state;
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
  const { boxes, dividers } = arrange(manualActive?.layout, size.width, size.height);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = strip.current;
    const tab = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !tab) return;
    const bounds = tab.getBoundingClientRect();
    const viewport = row.getBoundingClientRect();
    if (bounds.left < viewport.left) row.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) row.scrollLeft += bounds.right - viewport.right;
  }, [manualActive?.id, aiActive?.key, isExpanded]);
  const [height, setHeight] = useState(246);
  const [findId, setFindId] = useState("");
  const drag = useRef<{ y: number; height: number } | null>(null);
  return <section aria-label={state.floating ? "浮动终端面板" : "终端面板"} hidden={!visible} className={`term-dock${state.floating ? " floating" : ""}${isExpanded ? " full" : ""}`}
    style={{ height: isExpanded ? "100%" : state.floating ? "56vh" : height }} onKeyDown={e => {
      e.stopPropagation();
      if (e.ctrlKey && e.shiftKey && e.code === "KeyF") {
        if (aiActive) { e.preventDefault(); setFindId(`ai:${aiActive.key}`); }
        else if (manualActive) { e.preventDefault(); setFindId(manualActive.focus); }
      }
    }}>
    {!isExpanded && !state.floating && <div className="term-divider" role="separator" aria-label="调整终端高度" onPointerDown={e => {
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, height: e.currentTarget.parentElement!.clientHeight };
    }} onPointerMove={e => {
      if (drag.current) setHeight(Math.max(120, Math.min(window.innerHeight, drag.current.height + drag.current.y - e.clientY)));
    }} onLostPointerCapture={() => { drag.current = null; }} />}
    <div className="term-bar">
      {state.floating && <strong className="term-caption">浮动终端</strong>}
      <div className="term-tabs" ref={strip} onWheel={e => { e.currentTarget.scrollLeft += e.deltaY; }}>
        {local.map(t => <button key={t.id} className="term-tab" aria-pressed={manualActive?.id === t.id}
          title={`${t.cwd}${t.pid ? ` · PID ${t.pid}` : ""}`} onClick={() => {
            aiOutputs?.select("");
            select(t.id, isExpanded);
          }}>
          <IconTerminal />{t.title}{t.status === "exited" ? " · 已退出" : t.status === "starting" ? " …" : ""}
        </button>)}
        {aiLocal.map(entry => {
          const botLabel = botNames?.get(entry.botId);
          return <button
            key={`ai:${entry.key}`}
            className="term-tab ai-output"
            aria-pressed={aiActive?.key === entry.key}
            title={`AI 命令输出（只读）${botLabel ? ` · ${botLabel}` : ""} · ${entry.command || entry.toolName} · ${aiStatusLabel(entry)}`}
            onClick={() => {
              select("");
              aiOutputs?.select(entry.key, isExpanded);
            }}
          >
            <span className={`term-ai-dot ${entry.status}`} aria-hidden="true" />
            <span className="term-ai-tab-tag">AI</span>
            <span className="term-ai-tab-label">{shortCommandTitle(entry.command, entry.toolName)}</span>
          </button>;
        })}
      </div>
      {state.available && <button className="icon-btn" title="新建终端" onClick={() => {
        aiOutputs?.select("");
        create();
      }}><IconPlus /></button>}
      {state.available && window.__HAOAGENT_TERMINAL__?.windows && <select className="term-shell" title="选择 Shell 新建终端" aria-label="选择 Shell 新建终端" value="" onChange={e => {
        aiOutputs?.select("");
        create(e.target.value as keyof typeof shellNames);
      }}>
        <option value="" disabled>⌄</option>{(Object.keys(shellNames) as (keyof typeof shellNames)[]).filter(k => k !== "shell").map(k => <option key={k} value={k} disabled={!prefs.shells.includes(k)}>{shellNames[k]}{!prefs.shells.includes(k) && "（未检测到）"}</option>)}
      </select>}
      {manualActive && <>
        <button className="icon-btn" title="左右分屏" onClick={() => state.split("x")}><IconColumns size={16} /></button>
        <button className="icon-btn" title="上下分屏" onClick={() => state.split("y")}><IconColumns size={16} className="term-rows" /></button>
        <button className="icon-btn" title="查找终端输出" onClick={() => setFindId(findId === manualActive.focus ? "" : manualActive.focus)}><IconSearch /></button>
        <button className="icon-btn" title="快捷命令" aria-expanded={panel === "commands"} onClick={() => setPanel(panel === "commands" ? null : "commands")}><IconZap /></button>
        <button className="icon-btn" title="终端设置" aria-expanded={panel === "settings"} onClick={() => setPanel(panel === "settings" ? null : "settings")}><IconSettings /></button>
        {!state.floating && <button className="icon-btn" title={isExpanded ? "停靠到底部" : "最大化终端"} onClick={() => select(manualActive.id, !isExpanded)}>{isExpanded ? <IconChevronDown /> : <IconChevronUp />}</button>}
        <button className="icon-btn" title="收起终端" onClick={() => select("")}><IconMinus /></button>
        <button className="icon-btn" title={manualActive.panes.length > 1 ? "结束并关闭全部窗格" : "结束并关闭当前终端"} onClick={() => close([manualActive.id])}><IconClose /></button>
      </>}
      {aiActive && aiOutputs && <>
        <button className="icon-btn" title="查找命令输出" onClick={() => setFindId(findId === `ai:${aiActive.key}` ? "" : `ai:${aiActive.key}`)}><IconSearch /></button>
        <button className="icon-btn" title="终端设置" aria-expanded={panel === "settings"} onClick={() => setPanel(panel === "settings" ? null : "settings")}><IconSettings /></button>
        <button className="icon-btn" title={isExpanded ? "停靠到底部" : "最大化终端"} onClick={() => aiOutputs.select(aiActive.key, !isExpanded)}>{isExpanded ? <IconChevronDown /> : <IconChevronUp />}</button>
        <button className="icon-btn" title="收起面板" onClick={() => aiOutputs.select("")}><IconMinus /></button>
        <button className="icon-btn" title="关闭此只读输出标签" onClick={() => aiOutputs.closeOutput(aiActive.key)}><IconClose /></button>
      </>}
    </div>
    {panel === "settings" && <TerminalSettings prefs={prefs} dismiss={dismiss} />}
    {panel === "commands" && manualActive && <TerminalCommands key={manualActive.focus} target={manualActive.panes.find(p => p.id === manualActive.focus)!} dismiss={dismiss} />}
    <div className="term-stage" data-dark={prefs.value.dark} ref={stage}>
      {tabs.flatMap(t => t.panes).map(p => <TerminalScreen key={p.id} insertDraft={insertDraft} openFile={openFile} prefs={prefs} tab={p} box={boxes.get(p.id)} state={state}
        focused={manualActive?.focus === p.id} expanded={isExpanded} update={update} find={findId === p.id} dismiss={() => setFindId("")} />)}
      {!state.floating && aiOutputs && aiOutputs.openEntries.map(entry => (
        <AiOutputScreen
          key={`ai:${entry.key}`}
          entry={entry}
          botName={botNames?.get(entry.botId)}
          visible={aiActive?.key === entry.key}
          prefs={prefs}
          openFile={openFile}
          insertDraft={insertDraft}
          find={findId === `ai:${entry.key}`}
          dismiss={() => setFindId("")}
          wsPhase={aiOutputs.wsPhase}
        />
      ))}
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
