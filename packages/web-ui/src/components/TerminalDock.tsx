import { fileDrag, fileLinks, quotedPath, type OpenTerminalFile } from "../terminal-files.js";
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { arrange, type Box } from "../terminal-layout.js";
import type { Pane, TerminalState } from "../use-terminals.js";
import type { ToolOutputState } from "../use-tool-outputs.js";
import { formatByteCount, shortCommandTitle, stripAnsiForPreview, unwrapCommandLabel, type ToolOutputEntry } from "../tool-outputs.js";
import type {
  TerminalBotOperationRequest,
  TerminalBotOperationResult,
  TerminalControlOwner,
  TerminalGrantRecord,
} from "@haoagent/shared";
import { api as daemonApi, type WsConnectionPhase } from "../api.js";
import { TerminalAgentLauncher, type TerminalAgentContext } from "./TerminalAgentLauncher.js";
import { TerminalAuthPanel, type TerminalAuthBotItem } from "./TerminalAuthPanel.js";
import { TerminalCommands } from "./TerminalCommands.js";
import { TerminalSettings } from "./TerminalSettings.js";
import { boundTerminalSnapshot } from "../terminal-recovery.js";
import {
  activitySourceLabel,
  formatActivityBadge,
  formatActivityTooltip,
  TerminalSignalTracker,
} from "../terminal-status.js";
import { fonts, shellNames, type TerminalPreferences } from "../terminal-preferences.js";
import { IconBot, IconChat, IconZap, IconSettings, IconShield, IconColumns, IconChevronUp, IconChevronDown, IconClose, IconMinus, IconPlus, IconSearch, IconTerminal, IconTrash } from "../icons.js";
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

function shortAgentSession(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function readTerminalBufferTail(term: Terminal, maxLines = 80): string {
  const buf = term.buffer.active;
  const total = buf.length;
  const lines: string[] = [];
  for (let i = Math.max(0, total - maxLines); i < total; i++) {
    const line = buf.getLine(i);
    if (line) lines.push(line.translateToString(true));
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const joined = lines.join("\n");
  return joined.length > 8192 ? joined.slice(-8192) : joined;
}

type TerminalOpHandler = (op: TerminalBotOperationRequest) => TerminalBotOperationResult;

function TerminalScreen({ insertDraft, openFile, prefs, tab, box, focused, state, expanded, update, find, dismiss, onOpenRuntimeSettings, opRegistry, paneGrants }: DraftAction & {
  openFile: OpenTerminalFile; prefs: TerminalPreferences; tab: Pane; box?: Box; focused: boolean; state: TerminalState; expanded: boolean; update: TerminalState["update"]; find: boolean; dismiss: () => void; onOpenRuntimeSettings?: () => void; opRegistry?: MutableRefObject<Map<string, TerminalOpHandler>>; paneGrants?: TerminalGrantRecord[];
}) {
  const currentOpen = useRef(openFile);
  currentOpen.current = openFile;
  const visible = !!box;
  const focusedRef = useRef(visible && focused);
  focusedRef.current = visible && focused;
  const controlOwnerRef = useRef<TerminalControlOwner>(tab.controlOwner);
  controlOwnerRef.current = tab.controlOwner;
  const hasBotWriteGrant = !state.floating && Boolean(paneGrants?.some(g => g.permissions.write || g.permissions.execute));
  const trackerRef = useRef<TerminalSignalTracker | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; search: SearchAddon; fit: FitAddon } | null>(null);
  const [selected, setSelected] = useState(false);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    const node = container.current!;
    const api = window.__HAOAGENT_TERMINAL__!;
    const { id, shell, cwd } = tab;
    const tracker = new TerminalSignalTracker({
      isAgentCli: Boolean(tab.agent),
      focused: focusedRef.current,
    });
    trackerRef.current = tracker;
    let quietTimer: number | null = null;
    const clearQuietTimer = () => {
      if (quietTimer !== null) {
        window.clearTimeout(quietTimer);
        quietTimer = null;
      }
    };
    const scheduleQuietCheck = () => {
      clearQuietTimer();
      quietTimer = window.setTimeout(() => {
        quietTimer = null;
        if (disposed || exited) return;
        const next = tracker.onQuiet();
        if (next) update(id, { activity: next });
      }, 2500);
    };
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
    let started = false, disposed = false, exited = tab.recoveryKind === "readonly_history", replayingSnapshot = false;
    const captureLocalSnapshot = () => {
      const raw = readTerminalBufferTail(term, 400);
      if (!raw) return;
      const bounded = boundTerminalSnapshot(raw);
      update(id, { historySnapshot: bounded.text, historyTruncated: bounded.truncated });
    };
    const onBeforeUnload = () => {
      if (!disposed) captureLocalSnapshot();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const send = (data: string) => {
      if (!started || exited || disposed || replayingSnapshot) return;
      if (controlOwnerRef.current === "agent") return;
      const next = tracker.onUserInput(data);
      if (next) update(id, { activity: next });
      for (let i = 0; i < data.length; i += 65536) api.send(id, { type: "input", data: data.slice(i, i + 65536) });
    };
    const sendDirect = (data: string) => {
      if (!started || exited || disposed) return;
      const next = tracker.onUserInput(data);
      if (next) update(id, { activity: next });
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
      if (event.type === "output") {
        const next = tracker.ingest(event.data);
        if (next) update(id, { activity: next });
        scheduleQuietCheck();
        term.write(event.data, () => {
          if (!disposed && !exited) api.send(id, { type: "ack" });
        });
      } else if (event.type === "ready") {
        term.options.disableStdin = controlOwnerRef.current === "agent";
        const next = tracker.onReady();
        update(id, { status: "running", pid: event.pid, ...(next ? { activity: next } : {}) });
        if (!state.floating) {
          void daemonApi.registerTerminal({
            id,
            channelId: tab.channelId,
            cwd,
            title: tab.title,
            shell,
            isAgentCli: Boolean(tab.agent),
            agentId: tab.agent?.agent,
            pid: event.pid,
            alive: true,
            controlOwner: controlOwnerRef.current,
          }).catch(() => {});
        }
      } else {
        exited = true;
        clearQuietTimer();
        term.options.disableStdin = true;
        const next = tracker.onExit(event.code, event.error);
        const snap = boundTerminalSnapshot(readTerminalBufferTail(term, 400));
        update(id, {
          status: "exited",
          code: event.code,
          error: event.error,
          activity: next,
          controlOwner: "user",
          ...(snap.text ? { historySnapshot: snap.text, historyTruncated: snap.truncated } : {}),
        });
        if (!state.floating) {
          void daemonApi.registerTerminal({
            id,
            channelId: tab.channelId,
            cwd,
            title: tab.title,
            shell,
            isAgentCli: Boolean(tab.agent),
            agentId: tab.agent?.agent,
            alive: false,
            controlOwner: "user",
          }).catch(() => {});
        }
      }
    });
    if (!state.floating && opRegistry) {
      opRegistry.current.set(id, (op) => {
        if (disposed || exited || !started) return { ok: false, error: "终端未运行" };
        if (op.channelId !== tab.channelId) return { ok: false, error: "禁止跨会话操作终端" };
        if (op.permission === "read") {
          return { ok: true, output: readTerminalBufferTail(term, op.maxLines ?? 80) };
        }
        if (controlOwnerRef.current === "human_takeover") {
          return { ok: false, error: "终端当前处于人工接管状态，已阻止 Bot 自动写入或执行" };
        }
        if (op.permission === "write") {
          const data = op.data ?? "";
          if (!data || data.length > 65536) return { ok: false, error: "写入数据为空或超出长度限制" };
          sendDirect(data);
          return { ok: true, output: "已写入终端输入" };
        }
        if (op.permission === "execute") {
          const cmd = (op.data ?? "").trim();
          if (!cmd || /[\r\n]/.test(cmd) || cmd.length > 4096) {
            return { ok: false, error: "命令格式非法（仅支持单行命令）" };
          }
          sendDirect(`${cmd}\r`);
          return { ok: true, output: `已执行命令：${cmd}` };
        }
        return { ok: false, error: "不支持的操作类型" };
      });
    }
    // Wait for layout. This also avoids spawning twice during StrictMode's probe mount.
    const observer = new ResizeObserver(() => {
      if (!node.clientWidth || !node.clientHeight || disposed) return;
      fit.fit();
      if (started) return;
      started = true;
      const launch = async () => {
        if (tab.recoveryKind === "readonly_history") {
          exited = true;
          term.options.disableStdin = true;
          const attached = await api.attach(id, term.cols, term.rows).catch(() => ({ found: false as const }));
          const text = (attached.found && attached.snapshot) ? attached.snapshot : (tab.historySnapshot || "");
          if (!disposed && text) term.write(text);
          if (!disposed && attached.found) {
            update(id, {
              status: "exited",
              recoveryKind: "readonly_history",
              code: attached.exitCode ?? tab.code,
              error: attached.error ?? tab.error,
              historyTruncated: attached.truncated || tab.historyTruncated,
            });
          }
          return;
        }
        if (tab.recoveryKind === "reattached") {
          const attached = await api.attach(id, term.cols, term.rows);
          if (disposed) return;
          if (attached.found && attached.status === "running") {
            if (attached.snapshot) {
              replayingSnapshot = true;
              const safeReplay = attached.snapshot.replace(/\x1b\[(?:0?c|6n|>0?c)/g, "");
              await new Promise<void>(resolve => term.write(safeReplay, () => resolve()));
              replayingSnapshot = false;
            }
            if (disposed) return;
            term.options.disableStdin = controlOwnerRef.current === "agent";
            const next = tracker.onReady();
            update(id, {
              status: "running",
              pid: attached.pid,
              recoveryKind: "reattached",
              historyTruncated: attached.truncated,
              ...(next ? { activity: next } : {}),
            });
            if (!state.floating && attached.pid) {
              void daemonApi.registerTerminal({
                id,
                channelId: tab.channelId,
                cwd,
                title: tab.title,
                shell,
                isAgentCli: Boolean(tab.agent),
                agentId: tab.agent?.agent,
                pid: attached.pid,
                alive: true,
                controlOwner: controlOwnerRef.current,
              }).catch(() => {});
            }
            return;
          }
          exited = true;
          term.options.disableStdin = true;
          const fallbackText = (attached.found && attached.snapshot) ? attached.snapshot : (tab.historySnapshot || "");
          if (fallbackText) term.write(fallbackText);
          const exitCode = attached.found ? (attached.exitCode ?? -1) : (tab.code ?? -1);
          const errMsg = (attached.found && attached.error) || tab.error || "原终端进程已结束（只读历史快照，不会自动重放历史命令）";
          const next = tracker.onExit(exitCode, errMsg);
          update(id, {
            status: "exited",
            recoveryKind: "readonly_history",
            code: exitCode,
            error: errMsg,
            historyTruncated: (attached.found && attached.truncated) || tab.historyTruncated,
            activity: next,
            controlOwner: "user",
          });
          return;
        }
        if (!tab.agent && shell === "wsl" && !(await api.shells()).includes(shell)) throw new Error("未检测到 WSL 发行版，请安装后重启或选择其他 Shell");
        const agentLaunch = tab.agent
          ? {
              agent: tab.agent.agent,
              mode: tab.agent.mode,
              resumeSessionId: tab.agent.resumeSessionId,
              binaryOverride: tab.agent.binaryOverride,
            }
          : undefined;
        if (!disposed) await api.start({ id, cwd, shell, cols: term.cols, rows: term.rows, agentLaunch });
      };
      void launch().catch(error => {
        exited = true;
        clearQuietTimer();
        const message = String(error).replace(/^.*Error: /, "");
        const next = tracker.onExit(-1, message);
        if (!disposed) update(id, { status: "exited", error: message, activity: next });
      });
    });
    observer.observe(node);
    return () => {
      disposed = true;
      window.removeEventListener("beforeunload", onBeforeUnload);
      clearQuietTimer();
      observer.disconnect();
      unsubscribe();
      opRegistry?.current.delete(id);
      if (!state.floating) {
        void daemonApi.unregisterTerminal(id).catch(() => {});
      }
      if (started && !exited) api.send(id, { type: "stop" });
      trackerRef.current = null;
      instance.current = null;
      term.dispose();
    };
  }, [tab.id]);
  useEffect(() => {
    const next = trackerRef.current?.setFocused(visible && focused);
    if (next) update(tab.id, { activity: next });
  }, [visible, focused, tab.id]);
  useEffect(() => {
    if (state.floating) return;
    if (tab.status === "running") {
      if (hasBotWriteGrant && tab.controlOwner === "user") {
        update(tab.id, { controlOwner: "agent" });
        void daemonApi.setTerminalControlOwner(tab.id, "agent", "system").catch(() => {});
      } else if (!hasBotWriteGrant && tab.controlOwner !== "user") {
        update(tab.id, { controlOwner: "user" });
        void daemonApi.setTerminalControlOwner(tab.id, "user", "system").catch(() => {});
      }
    }
  }, [hasBotWriteGrant, tab.status, tab.controlOwner, tab.id, state.floating]);
  useEffect(() => {
    const current = instance.current;
    if (!current) return;
    current.term.options.disableStdin = !(tab.status === "running" && tab.controlOwner !== "agent");
  }, [tab.status, tab.controlOwner]);
  const applyControlOwner = (nextOwner: TerminalControlOwner) => {
    if (tab.status !== "running") return;
    update(tab.id, { controlOwner: nextOwner });
    void daemonApi.setTerminalControlOwner(tab.id, nextOwner, "user").catch(() => {});
    if (nextOwner === "human_takeover") {
      window.setTimeout(() => instance.current?.term.focus(), 0);
    }
  };
  const cancelTakeover = () => {
    if (tab.status !== "running") return;
    window.__HAOAGENT_TERMINAL__?.send(tab.id, { type: "input", data: "\x03" });
    applyControlOwner("agent");
  };
  const showControlBar = visible && !state.floating && tab.recoveryKind !== "readonly_history" && (
    (tab.status === "running" && (hasBotWriteGrant || tab.controlOwner === "agent" || tab.controlOwner === "human_takeover")) ||
    (tab.status === "exited" && (tab.code !== 0 || Boolean(tab.error)))
  );
  const showRecoveryBar = visible && (
    tab.recoveryKind === "readonly_history" ||
    (tab.recoveryKind === "reattached" && tab.status === "running")
  );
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
  return <div className="term-screen" hidden={!visible} style={box} data-active={focused} data-pid={tab.pid} data-status={tab.status} data-agent={tab.agent?.agent} data-activity-state={tab.activity.state} data-activity-source={tab.activity.source} data-unread={tab.activity.unread} data-control-owner={tab.controlOwner} data-recovery-kind={tab.recoveryKind}
    onDragOver={e => { e.preventDefault(); e.stopPropagation(); }}
    onDrop={e => {
      e.preventDefault(); e.stopPropagation();
      if (tab.status !== "running" || tab.controlOwner === "agent") return;
      const paths = e.dataTransfer.files.length ? Array.from(e.dataTransfer.files, f => window.__HAOAGENT_TERMINAL__!.filePath(f)) : [e.dataTransfer.getData(fileDrag)];
      const quoted = paths.map(path => quotedPath(path, tab.shell));
      if (quoted.some(s => !s)) return window.alert("无法安全插入此路径，请使用其他 Shell 或检查文件名");
      instance.current?.term.focus();
      instance.current?.term.paste(quoted.join(" "));
    }}
    onFocusCapture={() => state.focus(tab.id)} onPointerDownCapture={() => state.focus(tab.id)}>
    {visible && state.active!.panes.length > 1 && <div className="term-pane-title">
      <button title={`${tab.cwd} · PID ${tab.pid ?? "…"} · ${formatActivityTooltip(tab.activity)}`} onClick={() => instance.current?.term.focus()}>
        <span className={`term-status-dot ${tab.activity.state}`} aria-hidden="true" /> {tab.title}
      </button>
      <button className="icon-btn" title="关闭窗格" onClick={() => state.closePane(tab.id)}><IconClose size={12} /></button>
    </div>}
    {visible && tab.agent && <div className="term-agent-head" role="region" aria-label="智能体 CLI 会话信息">
      <span className="term-agent-badge">{tab.agent.displayName}</span>
      <span
        className={`term-status-pill ${tab.activity.state}`}
        title={formatActivityTooltip(tab.activity)}
        data-source={tab.activity.source}
      >
        <span className={`term-status-dot ${tab.activity.state}`} aria-hidden="true" />
        {formatActivityBadge(tab.activity)}
      </span>
      <span className={`term-source-tag ${tab.activity.source}`} title={tab.activity.reason}>
        {activitySourceLabel(tab.activity.source)}
      </span>
      <span
        className={`term-agent-mode${tab.agent.mode === "resume" ? " resume" : ""}`}
        title={
          tab.agent.mode === "resume" && tab.agent.resumeSessionId
            ? `已以 ${tab.agent.agent === "codex" ? "codex resume" : "claude --resume"} ${tab.agent.resumeSessionId} 启动；终端内交互不会自动同步回 haoAgent 聊天气泡`
            : "独立交互式 CLI 会话，与当前 haoAgent 聊天会话隔离"
        }
      >
        {tab.agent.mode === "resume" && tab.agent.resumeSessionId
          ? `续接底层会话 · ${shortAgentSession(tab.agent.resumeSessionId)}`
          : "独立 CLI 会话 · 非当前聊天"}
      </span>
      <span className="term-agent-cwd" title={tab.cwd}>{tab.cwd}</span>
      {tab.pid && <span className="term-agent-pid">PID {tab.pid}</span>}
    </div>}
    {showControlBar && <div className={`term-control-bar ${tab.status === "exited" ? "exited" : tab.controlOwner}`} role="region" aria-label="终端输入控制权">
      {tab.status === "running" && tab.controlOwner === "agent" && <>
        <span className="term-control-badge agent">控制权：Bot / 智能体</span>
        <span className="term-control-hint">单一写入方保护：键盘已锁定，避免与 Bot 并发串写</span>
        <button type="button" className="term-ai-action term-control-takeover-btn" onClick={() => applyControlOwner("human_takeover")}>人工接管</button>
      </>}
      {tab.status === "running" && tab.controlOwner === "human_takeover" && <>
        <span className="term-control-badge takeover">控制权：人工接管中</span>
        <span className="term-control-hint">已阻止智能体自动写入与执行，当前仅人工键盘有效</span>
        <button type="button" className="term-ai-action term-control-handback-btn" onClick={() => applyControlOwner("agent")}>归还控制权</button>
        <button type="button" className="term-ai-action term-control-cancel-btn" onClick={cancelTakeover}>取消并中断 (Ctrl+C)</button>
      </>}
      {tab.status === "exited" && <>
        <span className="term-control-badge error">异常恢复</span>
        <span className="term-control-hint">{tab.error || `进程异常退出（退出码 ${tab.code}），输入控制权已释放`}</span>
        <button type="button" className="term-ai-action term-control-recover-btn" onClick={() => state.restartPane(tab.id)}>重新启动终端</button>
      </>}
    </div>}
    {showRecoveryBar && <div className={`term-recovery-bar ${tab.recoveryKind}`} role="region" aria-label="终端恢复状态">
      {tab.recoveryKind === "reattached" ? <>
        <span className="term-recovery-badge reattached">已重连存活进程</span>
        <span className="term-control-hint">
          已重新连接到独立 PTY 守护进程中的存活终端（PID {tab.pid ?? "…"}）{tab.historyTruncated ? " · 历史缓冲已按上限截断" : ""}
        </span>
      </> : <>
        <span className="term-recovery-badge readonly">只读历史快照</span>
        <span className="term-control-hint">
          {tab.error || `原进程已退出（退出码 ${tab.code ?? "—"}），不会自动重放历史命令`}
          {tab.historyTruncated ? " · 输出已按上限截断" : ""}
        </span>
        <button type="button" className="term-ai-action term-recovery-restart-btn" onClick={() => state.restartPane(tab.id)}>重新启动新终端</button>
        <button type="button" className="term-ai-action term-recovery-clear-btn" onClick={() => state.clearPaneHistory(tab.id)}>清除历史</button>
      </>}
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
    {tab.status === "exited" && <div className="term-end" role="status">
      <span>{tab.error || `进程已退出 · 退出码 ${tab.code}`}</span>
      {tab.agent && tab.error && onOpenRuntimeSettings && (
        <button type="button" className="term-ai-action" onClick={onOpenRuntimeSettings}>打开引擎设置</button>
      )}
    </div>}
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
  agentContext,
  channelBots,
  terminalGrants,
  onGrantsChanged,
  terminalOpHandlerRef,
  prefs,
  openFile,
  insertDraft,
}: DraftAction & {
  openFile: OpenTerminalFile;
  state: TerminalState;
  aiOutputs?: ToolOutputState;
  botNames?: Map<string, string>;
  agentContext?: TerminalAgentContext;
  channelBots?: TerminalAuthBotItem[];
  terminalGrants?: Record<string, TerminalGrantRecord[]>;
  onGrantsChanged?: (terminalId: string, grants: TerminalGrantRecord[]) => void;
  terminalOpHandlerRef?: MutableRefObject<((op: TerminalBotOperationRequest) => void) | null>;
  prefs: TerminalPreferences;
}) {
  const [panel, setPanel] = useState<"commands" | "settings" | "agent" | "auth" | null>(null);
  const opRegistryRef = useRef<Map<string, TerminalOpHandler>>(new Map());
  useEffect(() => {
    if (!terminalOpHandlerRef || state.floating) return;
    terminalOpHandlerRef.current = (op: TerminalBotOperationRequest) => {
      const handler = opRegistryRef.current.get(op.terminalId);
      const result: TerminalBotOperationResult = handler
        ? handler(op)
        : { ok: false, error: "本地桌面窗口未找到目标活跃终端" };
      void daemonApi.submitTerminalOpResult(op.terminalId, op.opId, result).catch(() => {});
    };
    return () => {
      if (terminalOpHandlerRef) terminalOpHandlerRef.current = null;
    };
  }, [terminalOpHandlerRef, state.floating]);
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
  const height = state.dockHeight;
  const setHeight = state.setDockHeight;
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
        {local.map(t => {
          const focusedPane = t.panes.find(p => p.id === t.focus) ?? t.panes[0];
          const agentTag = focusedPane?.agent ? (focusedPane.agent.agent === "codex" ? "Codex" : "Claude") : null;
          const isReadonlyHist = focusedPane?.recoveryKind === "readonly_history";
          const isReattached = focusedPane?.recoveryKind === "reattached" && focusedPane.status === "running";
          return <button key={t.id} className={`term-tab${agentTag ? " agent-cli" : ""}${t.activity.unread ? " unread" : ""}${isReadonlyHist ? " readonly-history" : ""}`} aria-pressed={manualActive?.id === t.id}
            data-activity-state={t.activity.state} data-activity-source={t.activity.source} data-unread={t.activity.unread} data-recovery-kind={focusedPane?.recoveryKind}
            title={`${t.cwd}${t.pid ? ` · PID ${t.pid}` : ""}${isReattached ? " · 已重连存活进程" : isReadonlyHist ? " · 只读历史快照" : ""} · ${formatActivityTooltip(t.activity)}`} onClick={() => {
              aiOutputs?.select("");
              select(t.id, isExpanded);
            }}>
            <span className={`term-status-dot ${t.activity.state}`} aria-hidden="true" />
            {agentTag ? <span className="term-agent-tab-tag">{agentTag}</span> : <IconTerminal />}
            <span className="term-tab-label">{t.title}</span>
            {isReadonlyHist && <span className="term-recovery-tab-tag">历史</span>}
            {t.activity.unread && <span className="term-unread-dot" title="有未读状态更新" aria-label="未读" />}
          </button>;
        })}
        {aiLocal.map(entry => {
          const botLabel = botNames?.get(entry.botId);
          const unread = Boolean(aiOutputs?.unreadKeys[entry.key]);
          return <button
            key={`ai:${entry.key}`}
            className={`term-tab ai-output${unread ? " unread" : ""}`}
            aria-pressed={aiActive?.key === entry.key}
            data-unread={unread}
            title={`AI 命令输出（只读）${botLabel ? ` · ${botLabel}` : ""} · ${entry.command || entry.toolName} · ${aiStatusLabel(entry)}${unread ? " · 未读" : ""}`}
            onClick={() => {
              select("");
              aiOutputs?.select(entry.key, isExpanded);
            }}
          >
            <span className={`term-ai-dot ${entry.status}`} aria-hidden="true" />
            <span className="term-ai-tab-tag">AI</span>
            <span className="term-ai-tab-label">{shortCommandTitle(entry.command, entry.toolName)}</span>
            {unread && <span className="term-unread-dot" title="后台任务有未读结果" aria-label="未读" />}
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
      {window.__HAOAGENT_TERMINAL__ && <button className="term-bar-agent-btn" title="启动智能体 CLI（Codex CLI / Claude Code）" aria-label="启动智能体 CLI" aria-expanded={panel === "agent"} onClick={() => setPanel(panel === "agent" ? null : "agent")}>
        <IconBot size={14} /><span>AI CLI</span>
      </button>}
      {manualActive && <>
        {!state.floating && channelBots && channelBots.length > 0 && (() => {
          const activePaneGrants = terminalGrants?.[manualActive.focus] ?? [];
          return <button
            className={`term-bar-auth-btn${activePaneGrants.length > 0 ? " granted" : ""}`}
            title={activePaneGrants.length > 0 ? `已授权 ${activePaneGrants.length} 个 Bot 操作当前终端（点击管理或撤销）` : "Bot 终端操作授权（默认禁止）"}
            aria-label="Bot 终端操作授权"
            aria-expanded={panel === "auth"}
            data-grant-count={activePaneGrants.length}
            onClick={() => setPanel(panel === "auth" ? null : "auth")}
          >
            <IconShield size={13} />
            <span>{activePaneGrants.length > 0 ? `已授权 ${activePaneGrants.length}` : "Bot 授权"}</span>
          </button>;
        })()}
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
    {panel === "settings" && <TerminalSettings prefs={prefs} onClearRecovery={state.clearRecoveryHistory} dismiss={dismiss} />}
    {panel === "agent" && <TerminalAgentLauncher
      context={agentContext}
      defaultCwd={manualActive?.cwd || agentContext?.directoryPresets[0]?.path || ""}
      onLaunch={(options) => {
        aiOutputs?.select("");
        state.createAgent(options);
      }}
      dismiss={dismiss}
    />}
    {panel === "auth" && manualActive && !state.floating && (
      <TerminalAuthPanel
        key={manualActive.focus}
        target={manualActive.panes.find(p => p.id === manualActive.focus)!}
        channelBots={channelBots ?? []}
        onGrantsChanged={onGrantsChanged}
        dismiss={dismiss}
      />
    )}
    {panel === "commands" && manualActive && <TerminalCommands key={manualActive.focus} target={manualActive.panes.find(p => p.id === manualActive.focus)!} dismiss={dismiss} />}
    <div className="term-stage" data-dark={prefs.value.dark} ref={stage}>
      {tabs.flatMap(t => t.panes).map(p => <TerminalScreen key={p.id} insertDraft={insertDraft} openFile={openFile} prefs={prefs} tab={p} box={boxes.get(p.id)} state={state}
        focused={manualActive?.focus === p.id} expanded={isExpanded} update={update} find={findId === p.id} dismiss={() => setFindId("")} onOpenRuntimeSettings={agentContext?.onOpenRuntimeSettings} opRegistry={opRegistryRef} paneGrants={terminalGrants?.[p.id]} />)}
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
