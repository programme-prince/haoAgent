import { ownsSession } from "../session-window.js";
import { alertDialog } from "../app-dialog.js";
import { localizeDaemonError } from "../i18n/daemon-compat.js";
import { clipboardImageFile, fileLinks, httpLinks, parseDraggedFilePaths, quotedPath, type OpenTerminalFile } from "../terminal-files.js";
import { uploadSshDroppedFiles, SSH_DROP_MAX_FILES } from "../ssh-terminal-drop.js";
import { useLinkRouting } from "./LinkRoutingContext.js";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { arrange, type Box } from "../terminal-layout.js";
import { createTerminalReflow } from "../terminal-reflow.js";
import {
  isStableTerminalLayout,
  shouldWaitForAgentWidth,
  type TerminalLayoutSize,
} from "../terminal-startup.js";
import type { Pane, TerminalState } from "../use-terminals.js";
import type { ToolOutputState } from "../use-tool-outputs.js";
import { formatByteCount, shortCommandTitle, stripAnsiForPreview, unwrapCommandLabel, type ToolOutputEntry } from "../tool-outputs.js";
import { decodeOsc52ClipboardPayload, dedentSelection } from "../terminal-copy.js";
import {
  resolveTerminalContrastRatio,
  type KeyboardShortcutPreferences,
  type RemoteHostSummary,
  type TerminalAgentId,
  type TerminalBotOperationRequest,
  type TerminalBotOperationResult,
  type TerminalControlOwner,
  type TerminalGrantRecord,
  type TerminalPreferencesConfig,
} from "@haoagent/shared";
import { api as daemonApi, type WsConnectionPhase } from "../api.js";
import { TerminalAgentLauncher, type TerminalAgentContext } from "./TerminalAgentLauncher.js";
import { TerminalAuthPanel, type TerminalAuthBotItem } from "./TerminalAuthPanel.js";
import { TerminalCommands } from "./TerminalCommands.js";
import { TerminalCheatsheet } from "./TerminalCheatsheet.js";
import { TerminalSettings } from "./TerminalSettings.js";
import { boundTerminalSnapshot } from "../terminal-recovery.js";
import {
  activitySourceLabel,
  formatActivityBadge,
  formatActivityTooltip,
  TerminalSignalTracker,
} from "../terminal-status.js";
import { shellNames, systemMonoFont, type TerminalPreferences } from "../terminal-preferences.js";
import { matchShortcutEvent, resolveShortcutChord } from "../shortcuts/registry.js";
import { IconBook, IconBot, IconChat, IconZap, IconSettings, IconShield, IconColumns, IconChevronUp, IconChevronDown, IconClose, IconMinus, IconPlus, IconSearch, IconTerminal, IconTrash, ShellBrandIcon } from "../icons.js";
import "./terminal.css";

export function terminalSelectionTheme(dark: boolean, color: (name: string) => string) {
  return dark
    ? {
        selectionBackground: color("accent-soft"),
        selectionForeground: color("primary"),
        selectionInactiveBackground: color("accent-soft"),
      }
    : { selectionBackground: color("accent-ring") };
}

function appearance(node: HTMLElement, { dark, font, size }: TerminalPreferences["value"]) {
  const styles = getComputedStyle(node);
  const color = (name: string) => styles.getPropertyValue(`--color-${name}`).trim();
  const fallback = styles.getPropertyValue("--font-code-sm-family").trim();
  return {
    fontFamily: `${font === systemMonoFont ? "" : `"${font}", `}${fallback}, "Microsoft YaHei", "PingFang SC"`,
    fontSize: size,
    theme: {
      background: color(dark ? "primary" : "surface"), foreground: color(dark ? "surface" : "primary"),
      cursor: color(dark ? "usage-jade" : "accent"), ...terminalSelectionTheme(dark, color),
      black: color("primary"), red: color(dark ? "error-border" : "error"), green: color(dark ? "usage-leaf" : "success"),
      yellow: color(dark ? "revision-border" : "warning"), blue: color("unread"), magenta: color("effort-purple"),
      cyan: color(dark ? "usage-jade" : "accent"), white: color("surface-active"), brightBlack: color("secondary"),
      brightRed: color("usage-heat"), brightGreen: color("usage-leaf"), brightYellow: color("usage-orange"),
      brightBlue: color("usage-iris"), brightMagenta: color("effort-purple-magenta"), brightCyan: color("usage-jade"), brightWhite: color("surface"),
    },
  };
}

type DraftAction = { insertDraft?: (text: string) => void };

function aiStatusLabel(entry: ToolOutputEntry, t: TFunction<"terminal">): string {
  if (entry.status === "running") return entry.live ? t("dock.ai.status.runningLive") : t("dock.ai.status.running");
  if (entry.status === "cancelled") return t("dock.ai.status.cancelled");
  if (entry.status === "error") {
    return typeof entry.exitCode === "number"
      ? t("dock.ai.status.errorCode", { code: entry.exitCode })
      : t("dock.ai.status.error");
  }
  if (!entry.live && entry.totalChars === 0) return t("dock.ai.status.preview");
  return typeof entry.exitCode === "number"
    ? t("dock.ai.status.completedCode", { code: entry.exitCode })
    : t("dock.ai.status.completed");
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
  shortcutPrefs,
}: DraftAction & {
  entry: ToolOutputEntry;
  botName?: string;
  visible: boolean;
  prefs: TerminalPreferences;
  openFile: OpenTerminalFile;
  find: boolean;
  dismiss: () => void;
  wsPhase: WsConnectionPhase;
  shortcutPrefs?: KeyboardShortcutPreferences;
}) {
  const { t } = useTranslation("terminal");
  const shortcutPrefsRef = useRef(shortcutPrefs);
  shortcutPrefsRef.current = shortcutPrefs;
  const currentOpen = useRef(openFile);
  currentOpen.current = openFile;
  const linkRouting = useLinkRouting();
  const linkRoutingRef = useRef(linkRouting);
  linkRoutingRef.current = linkRouting;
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
      scrollback: 3000,
      minimumContrastRatio: 5,
      cursorBlink: false,
      cursorInactiveStyle: "none",
      disableStdin: true,
      convertEol: true,
      reflowCursorLine: true,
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
      term.textarea.setAttribute("aria-label", t("dock.ai.surfaceAria"));
    }
    if (entry.cwd) {
      const cwd = entry.cwd;
      term.registerLinkProvider({
        provideLinks: (row, done) =>
          done(fileLinks(term, row, cwd, (path, line) => currentOpen.current(path, line), (event, path, line) => {
            const openFn = () => currentOpen.current(path, line);
            if (linkRoutingRef.current) {
              linkRoutingRef.current.handleFileLinkEvent(path, event, openFn, line, event.button === 1 ? "middle" : "primary");
            } else {
              openFn();
            }
          })),
      });
    }
    term.registerLinkProvider({
      provideLinks: (row, done) =>
        done(httpLinks(term, row, (event, url) => {
          if (linkRoutingRef.current) {
            linkRoutingRef.current.handleHttpLinkEvent(url, event, event.button === 1 ? "middle" : "primary");
          } else {
            window.open(url, "_blank", "noopener,noreferrer");
          }
        })),
    });
    term.onSelectionChange(() => setSelected(term.hasSelection()));
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return false;
      if (e.ctrlKey && e.code === "KeyC" && term.hasSelection()) {
        e.preventDefault();
        void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (
        matchShortcutEvent(e, resolveShortcutChord("terminal.find", shortcutPrefsRef.current)) ||
        matchShortcutEvent(e, resolveShortcutChord("terminal.newTab", shortcutPrefsRef.current))
      ) {
        return false;
      }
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
        <span className="term-ai-badge">{t("dock.ai.badge")}</span>
        <span className={`term-ai-status ${entry.status}`} role="status">
          {entry.status === "running" && <span className="activity-spinner" aria-hidden="true" />}
          {aiStatusLabel(entry, t)}
        </span>
        {botName && <span className="term-ai-bot">{botName}</span>}
        <code className="term-ai-cmd" title={entry.command || entry.toolName}>
          $ {commandLabel}
        </code>
        {entry.droppedChars > 0 && (
          <span
            className="term-ai-notice"
            title={t("dock.ai.droppedTitle", { total: formatByteCount(entry.totalChars), dropped: formatByteCount(entry.droppedChars) })}
          >
            {t("dock.ai.droppedBadge", { dropped: formatByteCount(entry.droppedChars) })}
          </span>
        )}
        {disconnectedWhileRunning && (
          <span className="term-ai-notice warn" role="alert">
            {t("dock.ai.disconnectedNotice")}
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
            {t("dock.ai.followTail")}
          </button>
        )}
        {effectiveText && (
          <button type="button" className="term-ai-action" onClick={handleCopyAll}>
            {copied ? t("shared.copied") : t("dock.ai.copyOutput")}
          </button>
        )}
      </div>
      {find && visible && (
        <div className="term-find">
          <input
            autoFocus
            placeholder={t("dock.ai.findPlaceholder")}
            aria-label={t("dock.ai.findPlaceholder")}
            value={query}
            onChange={(e) => searchFor(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") dismiss();
              if (e.key === "Enter") searchFor(query, e.shiftKey);
            }}
          />
          {missing && <span>{t("dock.find.noMatches")}</span>}
          <button className="icon-btn" title={t("dock.find.prev")} onClick={() => searchFor(query, true)}>
            <IconChevronUp />
          </button>
          <button className="icon-btn" title={t("dock.find.next")} onClick={() => searchFor(query)}>
            <IconChevronDown />
          </button>
          <button className="icon-btn" title={t("dock.find.close")} onClick={dismiss}>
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
                ? t("dock.ai.emptyRunningLive")
                : t("dock.ai.emptyRunningNoStream")
              : t("dock.ai.emptyDone")}
          </div>
        )}
      </div>
      {selected && visible && insertDraft && (
        <button
          className="term-to-draft btn"
          title={t("dock.insertDraft")}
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
          <IconChat /> {t("dock.insertDraft")}
        </button>
      )}
    </div>
  );
}

function resumeCommandPreview(agent: TerminalAgentId): string {
  if (agent === "codex") return "codex resume";
  if (agent === "claude") return "claude --resume";
  if (agent === "antigravity") return "agy --resume";
  return `${agent} --session`;
}

function agentShortTag(agent: TerminalAgentId): string {
  switch (agent) {
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "dsh":
      return "DSH";
    case "antigravity":
      return "Antigravity";
  }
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

function TerminalScreen({ insertDraft, openFile, prefs, terminalConfig, shortcutPrefs, tab, box, focused, state, expanded, update, find, dismiss, onOpenRuntimeSettings, opRegistry, paneGrants, focusRegistry }: DraftAction & {
  openFile: OpenTerminalFile; prefs: TerminalPreferences; terminalConfig?: TerminalPreferencesConfig; shortcutPrefs?: KeyboardShortcutPreferences; tab: Pane; box?: Box; focused: boolean; state: TerminalState; expanded: boolean; update: TerminalState["update"]; find: boolean; dismiss: () => void; onOpenRuntimeSettings?: () => void; opRegistry?: MutableRefObject<Map<string, TerminalOpHandler>>; paneGrants?: TerminalGrantRecord[]; focusRegistry?: MutableRefObject<Map<string, () => void>>;
}) {
  const terminalConfigRef = useRef(terminalConfig);
  terminalConfigRef.current = terminalConfig;
  const shortcutPrefsRef = useRef(shortcutPrefs);
  shortcutPrefsRef.current = shortcutPrefs;
  const { t } = useTranslation("terminal");
  const tRef = useRef(t);
  tRef.current = t;
  const currentOpen = useRef(openFile);
  currentOpen.current = openFile;
  const linkRouting = useLinkRouting();
  const linkRoutingRef = useRef(linkRouting);
  linkRoutingRef.current = linkRouting;
  const visible = !!box;
  const focusedRef = useRef(visible && focused);
  focusedRef.current = visible && focused;
  const controlOwnerRef = useRef<TerminalControlOwner>(tab.controlOwner);
  controlOwnerRef.current = tab.controlOwner;
  const hasBotWriteGrant = !state.floating && Boolean(paneGrants?.some(g => g.permissions.write || g.permissions.execute));
  const trackerRef = useRef<TerminalSignalTracker | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<{ term: Terminal; search: SearchAddon; fit: FitAddon; fitAndSync: () => void } | null>(null);
  const [selected, setSelected] = useState(false);
  const [missing, setMissing] = useState(false);
  const [query, setQuery] = useState("");
  const [sshDropStatus, setSshDropStatus] = useState<"idle" | "uploading" | "done" | "error">("idle");
  const [sshDropHint, setSshDropHint] = useState("");
  const [sshDropHover, setSshDropHover] = useState(false);
  const sshDropTimerRef = useRef<number | null>(null);
  const sshDropBusyRef = useRef(false);
  const tabRef = useRef(tab);
  tabRef.current = tab;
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
    const cfg = terminalConfigRef.current;
    const term = new Terminal({
      ...appearance(node, prefs.value),
      lineHeight: 1.35,
      scrollback: cfg?.scrollback ?? 10000,
      minimumContrastRatio: cfg ? resolveTerminalContrastRatio(cfg) : 4.5,
      drawBoldTextInBrightColors: cfg?.drawBoldTextInBrightColors ?? true,
      wordSeparator: cfg?.wordSeparator ?? " ()[]{}',\"`",
      scrollSensitivity: cfg?.scrollSensitivity ?? 1.15,
      fastScrollSensitivity: cfg?.fastScrollSensitivity ?? 5,
      scrollOnUserInput: cfg?.scrollOnUserInput ?? true,
      cursorBlink: true,
      disableStdin: true,
      reflowCursorLine: true,
      ...(api.windows && shell !== "ssh" ? { windowsPty: { backend: "conpty" as const, buildNumber: 22621 } } : {}),
    });
    const osc52Disposable = term.parser.registerOscHandler(52, (data) => {
      if (terminalConfigRef.current?.allowOsc52Clipboard === false) return true;
      const decoded = decodeOsc52ClipboardPayload(data);
      if (decoded !== null) {
        void navigator.clipboard.writeText(decoded).catch(() => {});
      }
      return true;
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    let started = false, disposed = false, exited = tab.recoveryKind === "readonly_history" || tab.status === "exited", replayingSnapshot = false;
    const reflow = createTerminalReflow(term, () => fit.fit());
    const fitAndSync = () => {
      if (!node.clientWidth || !node.clientHeight || disposed) return;
      if (started && !exited) reflow.fit();
      else fit.fit();
    };
    instance.current = { term, search, fit, fitAndSync };
    term.open(node);
    if (!tab.hostId) term.registerLinkProvider({ provideLinks: (row, done) => done(fileLinks(term, row, cwd, (path, line) => currentOpen.current(path, line), (event, path, line) => {
      const openFn = () => currentOpen.current(path, line);
      if (linkRoutingRef.current) {
        linkRoutingRef.current.handleFileLinkEvent(path, event, openFn, line, event.button === 1 ? "middle" : "primary");
      } else {
        openFn();
      }
    })) });
    term.registerLinkProvider({ provideLinks: (row, done) => done(httpLinks(term, row, (event, url) => {
      if (linkRoutingRef.current) {
        linkRoutingRef.current.handleHttpLinkEvent(url, event, event.button === 1 ? "middle" : "primary");
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    })) });
    const captureLocalSnapshot = () => {
      if (tab.hostId) return;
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
      if (terminalConfigRef.current?.scrollOnUserInput !== false) {
        term.scrollToBottom();
      }
      reflow.reset();
      const next = tracker.onUserInput(data);
      if (next) update(id, { activity: next });
      for (let i = 0; i < data.length; i += 65536) api.send(id, { type: "input", data: data.slice(i, i + 65536) });
    };
    const sendDirect = (data: string) => {
      if (!started || exited || disposed) return;
      reflow.reset();
      const next = tracker.onUserInput(data);
      if (next) update(id, { activity: next });
      for (let i = 0; i < data.length; i += 65536) api.send(id, { type: "input", data: data.slice(i, i + 65536) });
    };
    term.onData(send);
    term.onSelectionChange(() => setSelected(term.hasSelection()));
    term.onResize(({ cols, rows }) => { if (started && !exited) api.send(id, { type: "resize", cols, rows }); });
    // xterm's own paste listener only forwards text/plain and stops propagation, so a
    // clipboard holding an image would reach the CLI as nothing at all. Capture it first,
    // persist the image, and type its path instead. Text-only pastes are left to xterm.
    // OpenCode is excluded: it reads the system clipboard itself when it receives the empty
    // bracketed paste xterm sends for an image-only clipboard, and intercepting would break it.
    const onPaste = (e: ClipboardEvent) => {
      if (tab.agent?.agent === "opencode") return;
      const data = e.clipboardData;
      if (!data || data.getData("text/plain")) return;
      const image = clipboardImageFile(data);
      if (!image) return;
      e.preventDefault();
      e.stopPropagation();
      if (tab.hostId && !tab.wslDistro) {
        void alertDialog(tRef.current("dock.dialogs.sshPasteBody"), { title: tRef.current("dock.dialogs.sshPasteTitle") });
        return;
      }
      if (!started || exited || disposed || controlOwnerRef.current === "agent") return;
      const reader = new FileReader();
      reader.onerror = () => void alertDialog(tRef.current("dock.dialogs.pasteReadError"), { title: tRef.current("dock.dialogs.pasteFailedTitle") });
      reader.onload = () => {
        if (disposed || exited) return;
        void api.saveClipboardImage(String(reader.result)).then(async path => {
          if (disposed || exited || controlOwnerRef.current === "agent") return;
          const mountRoot = tab.wslDistro && api.resolveWslAutomountRoot
            ? (await api.resolveWslAutomountRoot(tab.wslDistro).catch(() => null)) ?? "/mnt/"
            : "/mnt/";
          const quoted = quotedPath(path, shell, mountRoot);
          if (!quoted) {
            void alertDialog(tRef.current("dock.dialogs.unsafePathBody"), { title: tRef.current("dock.dialogs.unsafePathTitle") });
            return;
          }
          term.focus();
          term.paste(quoted);
        }).catch(error => {
          if (!disposed) void alertDialog(String(error).replace(/^.*Error: /, ""), { title: tRef.current("dock.dialogs.pasteFailedTitle") });
        });
      };
      reader.readAsDataURL(image);
    };
    node.addEventListener("paste", onPaste, true);
    const copyTextWithPrefs = (raw: string) => {
      const text = terminalConfigRef.current?.dedentOnCopy ? dedentSelection(raw) : raw;
      if (text) void navigator.clipboard.writeText(text).catch(() => {});
    };
    const onMouseUp = () => {
      if (terminalConfigRef.current?.copyOnSelect && term.hasSelection()) {
        copyTextWithPrefs(term.getSelection());
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      if (!terminalConfigRef.current?.rightClickPaste || e.ctrlKey) return;
      if (!started || exited || disposed || controlOwnerRef.current === "agent") return;
      e.preventDefault();
      void navigator.clipboard.readText().then((text) => {
        if (text && !disposed && !exited && controlOwnerRef.current !== "agent") {
          term.focus();
          term.paste(text);
        }
      }).catch(() => {});
    };
    node.addEventListener("mouseup", onMouseUp);
    node.addEventListener("contextmenu", onContextMenu);
    term.attachCustomKeyEventHandler(e => {
      if (e.type !== "keydown") return true;
      if (
        matchShortcutEvent(e, resolveShortcutChord("terminal.find", shortcutPrefsRef.current)) ||
        matchShortcutEvent(e, resolveShortcutChord("terminal.newTab", shortcutPrefsRef.current))
      ) {
        return false;
      }
      if (!e.ctrlKey) return true;
      if (e.code === "KeyC" && term.hasSelection()) {
        e.preventDefault();
        copyTextWithPrefs(term.getSelection());
        return false;
      }
      if (e.code === "KeyV") return false;
      return true;
    });
    const unsubscribe = api.listen((target, event) => {
      if (id !== target || disposed) return;
      if (event.type === "output") {
        const next = tracker.ingest(event.data);
        if (next) update(id, { activity: next });
        scheduleQuietCheck();
        reflow.write(event.data, () => {
          if (!disposed && !exited) api.send(id, { type: "ack" });
        });
      } else if (event.type === "ready") {
        term.options.disableStdin = controlOwnerRef.current === "agent";
        const next = tracker.onReady();
        const pid = tab.hostId ? undefined : event.pid;
        update(id, { status: "running", pid, ...(next ? { activity: next } : {}) });
        if (!state.floating) {
          void daemonApi.registerTerminal({
            id,
            hostId: tab.hostId,
            channelId: tab.channelId,
            cwd,
            title: tab.title,
            shell,
            isAgentCli: Boolean(tab.agent),
            agentId: tab.agent?.agent,
            pid,
            alive: true,
            controlOwner: controlOwnerRef.current,
          }).catch(() => {});
        }
      } else {
        exited = true;
        reflow.cancel();
        clearQuietTimer();
        term.options.disableStdin = true;
        const error = tab.hostId && event.error ? localizeDaemonError(event.error) : event.error;
        const next = tracker.onExit(event.code, error);
        const snap = boundTerminalSnapshot(tab.hostId ? "" : readTerminalBufferTail(term, 400));
        update(id, {
          status: "exited",
          code: event.code,
          error,
          activity: next,
          controlOwner: "user",
          ...(snap.text ? { historySnapshot: snap.text, historyTruncated: snap.truncated } : {}),
        });
        if (!state.floating && !tab.hostId) {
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
    focusRegistry?.current.set(id, () => {
      if (!disposed && !exited) instance.current?.term.focus();
    });
    if (!state.floating && opRegistry) {
      opRegistry.current.set(id, (op) => {
        if (disposed || exited || !started) return { ok: false, error: tRef.current("dock.ops.notRunning") };
        if (op.channelId !== tab.channelId) return { ok: false, error: tRef.current("dock.ops.crossChannel") };
        if (op.hostId !== tab.hostId) return { ok: false, error: tRef.current("dock.ops.crossHost") };
        if (op.permission === "read") {
          const text = readTerminalBufferTail(term, op.maxLines ?? 80);
          return { ok: true, output: tab.hostId ? boundTerminalSnapshot(text).text : text };
        }
        if (controlOwnerRef.current === "human_takeover") {
          return { ok: false, error: tRef.current("dock.ops.humanTakeover") };
        }
        if (op.permission === "write") {
          const data = op.data ?? "";
          if (!data || data.length > 65536) return { ok: false, error: tRef.current("dock.ops.invalidWriteData") };
          sendDirect(data);
          return { ok: true, output: tRef.current("dock.ops.writeOk") };
        }
        if (op.permission === "execute") {
          const cmd = (op.data ?? "").trim();
          if (!cmd || /[\r\n]/.test(cmd) || cmd.length > 4096) {
            return { ok: false, error: tRef.current("dock.ops.invalidCommand") };
          }
          sendDirect(`${cmd}\r`);
          return { ok: true, output: tRef.current("dock.ops.executeOk", { command: cmd }) };
        }
        return { ok: false, error: tRef.current("dock.ops.unsupported") };
      });
    }
    // Wait for a stable layout before the first fit/start. Expanded docks and inspector
    // sidebars can report a transient narrow width during their layout transition.
    let lastStartupSize: TerminalLayoutSize | null = null;
    let startupWaitStartedAt: number | null = null;
    let startupFrame: number | null = null;
    const cancelStartupFrame = () => {
      if (startupFrame !== null) {
        window.cancelAnimationFrame(startupFrame);
        startupFrame = null;
      }
    };
    const launch = async () => {
        if (tab.recoveryKind === "readonly_history" || tab.status === "exited") {
          exited = true;
          term.options.disableStdin = true;
          const attached = await api.attach(id, term.cols, term.rows, tab.channelId).catch(() => ({ found: false as const }));
          const text = (attached.found && attached.snapshot) ? attached.snapshot : (tab.historySnapshot || "");
          if (!disposed && text) term.write(text);
          if (!disposed && attached.found) {
            update(id, {
              status: "exited",
              ...(tab.recoveryKind === "readonly_history" ? { recoveryKind: "readonly_history" as const } : {}),
              code: attached.exitCode ?? tab.code,
              error: attached.error ?? tab.error,
              historyTruncated: attached.truncated || tab.historyTruncated,
            });
          }
          return;
        }
        if (tab.recoveryKind === "reattached") {
          const attached = await api.attach(id, term.cols, term.rows, tab.channelId);
          if (disposed) return;
          if (attached.found && attached.status === "running") {
            if (attached.snapshot) {
              replayingSnapshot = true;
              const safeReplay = attached.snapshot.replace(/\x1b\[(?:0?c|6n|>0?c)/g, "");
              await new Promise<void>(resolve => reflow.write(safeReplay, () => resolve()));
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
          const errMsg = (attached.found && attached.error) || tab.error || tRef.current("dock.recovery.processEndedMsg");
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
        if (!tab.agent && shell === "wsl" && !(await api.shells()).includes(shell)) throw new Error(tRef.current("dock.ops.wslMissing"));
        const agentLaunch = tab.agent
          ? {
              agent: tab.agent.agent,
              mode: tab.agent.mode,
              resumeSessionId: tab.agent.resumeSessionId,
              binaryOverride: tab.agent.binaryOverride,
            }
          : undefined;
        const startSize = { width: node.clientWidth, height: node.clientHeight };
        if (!disposed) await api.start({
          id, channelId: tab.channelId, hostId: tab.hostId,
          ...(tab.wslDistro ? { wslDistro: tab.wslDistro } : {}),
          cwd, shell, cols: term.cols, rows: term.rows, agentLaunch,
          ...(tab.persist ? { persist: true } : {}),
          ...(tab.leaseId ? { leaseId: tab.leaseId } : {}),
        });
        // Guard against container layout shifts during async PTY startup by syncing once more.
        if (!disposed && !exited) {
          const postSize = { width: node.clientWidth, height: node.clientHeight };
          if (postSize.width > 0 && postSize.height > 0 && (postSize.width !== startSize.width || postSize.height !== startSize.height)) {
            fitAndSync();
            api.send(id, { type: "resize", cols: term.cols, rows: term.rows });
          }
        }
    };
    const checkStartupLayout = () => {
      startupFrame = null;
      if (disposed || started) return;
      const currentSize = { width: node.clientWidth, height: node.clientHeight };
      if (!currentSize.width || !currentSize.height) {
        lastStartupSize = null;
        startupWaitStartedAt = null;
        return;
      }
      if (startupWaitStartedAt === null) startupWaitStartedAt = performance.now();
      const elapsedMs = performance.now() - startupWaitStartedAt;
      if (
        !isStableTerminalLayout(lastStartupSize, currentSize) ||
        shouldWaitForAgentWidth(currentSize, Boolean(tab.agent), elapsedMs)
      ) {
        lastStartupSize = currentSize;
        startupFrame = window.requestAnimationFrame(checkStartupLayout);
        return;
      }
      fitAndSync();
      started = true;
      void launch().catch(error => {
        exited = true;
        reflow.cancel();
        clearQuietTimer();
        const message = String(error).replace(/^.*Error: /, "");
        const next = tracker.onExit(-1, message);
        if (!disposed) update(id, { status: "exited", error: message, activity: next });
      });
    };
    const observer = new ResizeObserver(() => {
      if (disposed || !node.clientWidth || !node.clientHeight) return;
      if (started) {
        fitAndSync();
        return;
      }
      if (startupFrame === null) startupFrame = window.requestAnimationFrame(checkStartupLayout);
    });
    observer.observe(node);
    return () => {
      disposed = true;
      reflow.cancel();
      window.removeEventListener("beforeunload", onBeforeUnload);
      node.removeEventListener("paste", onPaste, true);
      node.removeEventListener("mouseup", onMouseUp);
      node.removeEventListener("contextmenu", onContextMenu);
      osc52Disposable.dispose();
      clearQuietTimer();
      cancelStartupFrame();
      observer.disconnect();
      unsubscribe();
      opRegistry?.current.delete(id);
      focusRegistry?.current.delete(id);
      if (ownsSession(tab.channelId) && started) {
        if (!state.floating) void daemonApi.unregisterTerminal(id).catch(() => {});
        if (!exited) api.send(id, { type: "stop" });
      }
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
  const showControlBar = visible && tab.recoveryKind !== "readonly_history" && (
    (!state.floating && tab.status === "running" && (hasBotWriteGrant || tab.controlOwner === "agent" || tab.controlOwner === "human_takeover")) ||
    (tab.status === "exited" && (tab.code !== 0 || Boolean(tab.error)))
  );
  const showRecoveryBar = visible && (
    tab.recoveryKind === "readonly_history" ||
    (tab.recoveryKind === "reattached" && tab.status === "running")
  );
  useEffect(() => {
    const node = container.current!, current = instance.current;
    if (!current) return;
    current.term.options = {
      ...appearance(node, prefs.value),
      ...(terminalConfig
        ? {
            scrollback: terminalConfig.scrollback,
            minimumContrastRatio: resolveTerminalContrastRatio(terminalConfig),
            drawBoldTextInBrightColors: terminalConfig.drawBoldTextInBrightColors,
            wordSeparator: terminalConfig.wordSeparator,
            scrollSensitivity: terminalConfig.scrollSensitivity,
            fastScrollSensitivity: terminalConfig.fastScrollSensitivity,
            scrollOnUserInput: terminalConfig.scrollOnUserInput,
          }
        : {}),
    };
    if (visible && node.clientWidth && node.clientHeight) current.fitAndSync();
  }, [
    prefs.value.dark,
    prefs.value.font,
    prefs.value.size,
    terminalConfig?.scrollback,
    terminalConfig?.contrastMode,
    terminalConfig?.customContrastRatio,
    terminalConfig?.drawBoldTextInBrightColors,
    terminalConfig?.wordSeparator,
    terminalConfig?.scrollSensitivity,
    terminalConfig?.fastScrollSensitivity,
    terminalConfig?.scrollOnUserInput,
    visible,
  ]);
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
  return <div className={`term-screen${sshDropHover ? " ssh-drop-hover" : ""}`} hidden={!visible} style={box} data-active={focused} data-pid={tab.pid} data-status={tab.status} data-agent={tab.agent?.agent} data-activity-state={tab.activity.state} data-activity-source={tab.activity.source} data-unread={tab.activity.unread} data-control-owner={tab.controlOwner} data-recovery-kind={tab.recoveryKind}
    onDragOver={e => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
        e.dataTransfer.dropEffect = tab.status === "running" && tab.controlOwner !== "agent" ? "copy" : "none";
        if (tab.hostId && !tab.wslDistro) setSshDropHover(true);
      }
      e.preventDefault(); e.stopPropagation();
    }}
    onDragLeave={e => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSshDropHover(false);
    }}
    onDrop={e => {
      e.preventDefault(); e.stopPropagation();
      setSshDropHover(false);
      if (tab.hostId && !tab.wslDistro) {
        const cur = tabRef.current;
        const canWrite = cur.status === "running" && cur.controlOwner !== "agent";
        const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
        if (!canWrite || files.length === 0 || sshDropBusyRef.current) return;
        if (files.length > SSH_DROP_MAX_FILES) {
          void alertDialog(t("dock.dialogs.sshDropTooMany", { count: SSH_DROP_MAX_FILES }), { title: t("dock.dialogs.sshDropFailedTitle") });
          return;
        }
        sshDropBusyRef.current = true;
        setSshDropStatus("uploading");
        setSshDropHint(t("dock.dialogs.sshDropUploading", { count: files.length }));
        if (sshDropTimerRef.current !== null) window.clearTimeout(sshDropTimerRef.current);
        void uploadSshDroppedFiles(
          files,
          cur.cwd,
          (dir, payload) => daemonApi.uploadRemoteHostFiles(cur.hostId!, dir, payload)
        ).then(({ quotedText }) => {
          if (sshDropTimerRef.current !== null) window.clearTimeout(sshDropTimerRef.current);
          const latest = tabRef.current;
          if (!latest.hostId || latest.status !== "running" || latest.controlOwner === "agent") {
            setSshDropStatus("idle");
            return;
          }
          instance.current?.term.focus();
          // Paste path text only — never auto-execute Enter.
          instance.current?.term.paste(quotedText);
          setSshDropStatus("done");
          setSshDropHint(t("dock.dialogs.sshDropDone"));
          sshDropTimerRef.current = window.setTimeout(() => setSshDropStatus("idle"), 2500);
        }).catch(error => {
          setSshDropStatus("error");
          const detail = localizeDaemonError(error instanceof Error ? error.message : String(error));
          setSshDropHint(t("dock.dialogs.sshDropFailed", { error: detail }));
          sshDropTimerRef.current = window.setTimeout(() => setSshDropStatus("idle"), 6000);
        }).finally(() => {
          sshDropBusyRef.current = false;
        });
        return;
      }
      if (tab.status !== "running" || tab.controlOwner === "agent") return;
      const paths = e.dataTransfer.files.length ? Array.from(e.dataTransfer.files, f => window.__HAOAGENT_TERMINAL__!.filePath(f)) : parseDraggedFilePaths(e.dataTransfer);
      if (paths.length === 0) return;
      const applyDrop = (mountRoot: string) => {
        const quoted = paths.map(path => quotedPath(path, tab.shell, mountRoot));
        if (quoted.some(s => !s)) {
          void alertDialog(t("dock.dialogs.unsafePathBody"), { title: t("dock.dialogs.unsafePathTitle") });
          return;
        }
        instance.current?.term.focus();
        instance.current?.term.paste(quoted.join(" "));
      };
      if (tab.wslDistro && window.__HAOAGENT_TERMINAL__?.resolveWslAutomountRoot) {
        void window.__HAOAGENT_TERMINAL__.resolveWslAutomountRoot(tab.wslDistro).catch(() => null).then(root => applyDrop(root ?? "/mnt/"));
      } else {
        applyDrop("/mnt/");
      }
    }}
    onPointerEnter={() => {
      if (terminalConfig?.focusFollowsMouse && !document.querySelector('[aria-modal="true"]')) {
        state.focus(tab.id);
        instance.current?.term.focus();
      }
    }}
    onFocusCapture={() => state.focus(tab.id)} onPointerDownCapture={() => state.focus(tab.id)}>
    {visible && state.active!.panes.length > 1 && <div className="term-pane-title">
      <button title={`${tab.cwd} · ${tab.hostId ? tab.title : "PID " + (tab.pid ?? "…")} · ${formatActivityTooltip(tab.activity)}`} onClick={() => instance.current?.term.focus()}>
        <span className={`term-status-dot ${tab.activity.state}`} aria-hidden="true" /> {tab.title}
      </button>
      <button className="icon-btn" title={t("dock.closePane")} onClick={() => state.closePane(tab.id)}><IconClose size={12} /></button>
    </div>}
    {sshDropStatus !== "idle" && (
      <div className={`term-ssh-drop-status ${sshDropStatus}`} role="status" aria-live="polite">{sshDropHint}</div>
    )}
    {visible && tab.agent && <div className="term-agent-head" role="region" aria-label={t("dock.agentHead.ariaLabel")}>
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
            ? t("dock.agentHead.resumeTitle", { command: resumeCommandPreview(tab.agent.agent), sessionId: tab.agent.resumeSessionId })
            : t("dock.agentHead.standaloneTitle")
        }
      >
        {tab.agent.mode === "resume" && tab.agent.resumeSessionId
          ? t("dock.agentHead.resumeLabel", { sessionId: shortAgentSession(tab.agent.resumeSessionId) })
          : t("dock.agentHead.standaloneLabel")}
      </span>
      <span className="term-agent-cwd" title={tab.cwd}>{tab.cwd}</span>
      {tab.pid && <span className="term-agent-pid">PID {tab.pid}</span>}
    </div>}
    {showControlBar && <div className={`term-control-bar ${tab.status === "exited" ? "exited" : tab.controlOwner}`} role="region" aria-label={t("dock.control.ariaLabel")}>
      {tab.status === "running" && tab.controlOwner === "agent" && <>
        <span className="term-control-badge agent">{t("dock.control.agentBadge")}</span>
        <span className="term-control-hint">{t("dock.control.agentHint")}</span>
        <button type="button" className="term-ai-action term-control-takeover-btn" onClick={() => applyControlOwner("human_takeover")}>{t("dock.control.takeoverBtn")}</button>
      </>}
      {tab.status === "running" && tab.controlOwner === "human_takeover" && <>
        <span className="term-control-badge takeover">{t("dock.control.takeoverBadge")}</span>
        <span className="term-control-hint">{t("dock.control.takeoverHint")}</span>
        <button type="button" className="term-ai-action term-control-handback-btn" onClick={() => applyControlOwner("agent")}>{t("dock.control.handbackBtn")}</button>
        <button type="button" className="term-ai-action term-control-cancel-btn" onClick={cancelTakeover}>{t("dock.control.cancelBtn")}</button>
      </>}
      {tab.status === "exited" && <>
        <span className="term-control-badge error">{t("dock.control.errorBadge")}</span>
        <span className="term-control-hint">{tab.error || t("dock.control.errorHint", { code: tab.code ?? "—" })}</span>
        <button type="button" className="term-ai-action term-control-recover-btn" onClick={() => state.restartPane(tab.id)}>{t("dock.control.restartBtn")}</button>
      </>}
    </div>}
    {showRecoveryBar && <div className={`term-recovery-bar ${tab.recoveryKind}`} role="region" aria-label={t("dock.recovery.ariaLabel")}>
      {tab.recoveryKind === "reattached" ? <>
        <span className="term-recovery-badge reattached">{t("dock.recovery.reattachedBadge")}</span>
        <span className="term-control-hint">
          {t("dock.recovery.reattachedHint", { pid: tab.pid ?? "…" })}{tab.historyTruncated ? t("dock.recovery.historyTruncatedSuffix") : ""}
        </span>
      </> : <>
        <span className="term-recovery-badge readonly">{t("dock.recovery.readonlyBadge")}</span>
        <span className="term-control-hint">
          {tab.error || t("dock.recovery.readonlyFallback", { code: tab.code ?? "—" })}
          {tab.historyTruncated ? t("dock.recovery.outputTruncatedSuffix") : ""}
        </span>
        <button type="button" className="term-ai-action term-recovery-restart-btn" onClick={() => state.restartPane(tab.id)}>{t("dock.recovery.restartNewBtn")}</button>
        <button type="button" className="term-ai-action term-recovery-clear-btn" onClick={() => state.clearPaneHistory(tab.id)}>{t("dock.recovery.clearHistoryBtn")}</button>
      </>}
    </div>}
    {find && visible && <div className="term-find">
      <input autoFocus placeholder={t("dock.find.placeholder")} aria-label={t("dock.find.placeholder")} value={query} onChange={e => searchFor(e.target.value)}
        onKeyDown={e => { if (e.key === "Escape") dismiss(); if (e.key === "Enter") searchFor(query, e.shiftKey); }} />
      {missing && <span>{t("dock.find.noMatches")}</span>}
      <button className="icon-btn" title={t("dock.find.prev")} onClick={() => searchFor(query, true)}><IconChevronUp /></button>
      <button className="icon-btn" title={t("dock.find.next")} onClick={() => searchFor(query)}><IconChevronDown /></button>
      <button className="icon-btn" title={t("dock.find.close")} onClick={dismiss}><IconClose /></button>
    </div>}
    <div ref={container} className="term-surface" />
    {tab.status === "exited" && <div className="term-end" role="status">
      <span>{tab.error || t("dock.end.exited", { code: tab.code ?? "—" })}</span>
      {tab.agent && tab.error && onOpenRuntimeSettings && (
        <button type="button" className="term-ai-action" onClick={onOpenRuntimeSettings}>{t("dock.end.openRuntimeSettings")}</button>
      )}
    </div>}
    {selected && visible && insertDraft && <button className="term-to-draft btn" title={t("dock.insertDraft")} onClick={() => {
      const text = instance.current?.term.getSelection();
      if (text) {
        instance.current?.term.blur();
        instance.current?.term.clearSelection();
        dismiss();
        insertDraft(text);
      }
    }}><IconChat /> {t("dock.insertDraft")}</button>}
    {visible && <button className="icon-btn term-clear" title={t("dock.clearScreen")} onClick={() => {
      instance.current?.term.clear(); instance.current?.term.focus();
    }}><IconTrash /></button>}
  </div>;
}

const FLOATING_RECT_KEY = "haoagent:terminal:floating-rect";
const FLOATING_MIN_W = 380;
const FLOATING_MIN_H = 200;
const FLOATING_TOP_SAFE = 44;

type FloatingRect = { x: number; y: number; width: number; height: number };
type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

function clampFloatingRect(rect: FloatingRect): FloatingRect {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const maxW = Math.max(FLOATING_MIN_W, vw - 16);
  const maxH = Math.max(FLOATING_MIN_H, vh - FLOATING_TOP_SAFE - 12);
  const width = Math.round(Math.min(Math.max(rect.width, FLOATING_MIN_W), maxW));
  const height = Math.round(Math.min(Math.max(rect.height, FLOATING_MIN_H), maxH));
  const minTop = Math.min(FLOATING_TOP_SAFE, Math.max(8, vh - height - 8));
  const maxTop = Math.max(minTop, vh - 56);
  const minLeft = -(width - 160);
  const maxLeft = Math.max(minLeft, vw - 160);
  const x = Math.round(Math.min(Math.max(rect.x, minLeft), maxLeft));
  const y = Math.round(Math.min(Math.max(rect.y, minTop), maxTop));
  return { x, y, width, height };
}

function loadFloatingRect(): FloatingRect | null {
  try {
    const raw = JSON.parse(localStorage.getItem(FLOATING_RECT_KEY) || "null");
    if (
      raw &&
      typeof raw.x === "number" &&
      typeof raw.y === "number" &&
      typeof raw.width === "number" &&
      typeof raw.height === "number" &&
      Number.isFinite(raw.x) &&
      Number.isFinite(raw.y) &&
      Number.isFinite(raw.width) &&
      Number.isFinite(raw.height)
    ) {
      return clampFloatingRect(raw);
    }
  } catch { /* ignore invalid saved rect */ }
  return null;
}

function saveFloatingRect(rect: FloatingRect | null) {
  try {
    if (!rect) localStorage.removeItem(FLOATING_RECT_KEY);
    else localStorage.setItem(FLOATING_RECT_KEY, JSON.stringify(rect));
  } catch { /* ignore storage failure */ }
}

const RESIZE_EDGES: Array<{ edge: ResizeEdge; labelKey: `dock.resizeEdges.${ResizeEdge}` }> = [
  { edge: "n", labelKey: "dock.resizeEdges.n" },
  { edge: "s", labelKey: "dock.resizeEdges.s" },
  { edge: "e", labelKey: "dock.resizeEdges.e" },
  { edge: "w", labelKey: "dock.resizeEdges.w" },
  { edge: "nw", labelKey: "dock.resizeEdges.nw" },
  { edge: "ne", labelKey: "dock.resizeEdges.ne" },
  { edge: "sw", labelKey: "dock.resizeEdges.sw" },
  { edge: "se", labelKey: "dock.resizeEdges.se" },
];

interface RemoteTerminalActions {
  remoteHosts?: RemoteHostSummary[];
  onOpenRemoteTerminal?: (host: RemoteHostSummary) => void;
  onManageHosts?: () => void;
}

function ShellPickerMenu({
  remoteHosts, onOpenRemoteTerminal, onManageHosts,
  open,
  anchorRef,
  shells,
  defaultShell,
  onSelect,
  onClose,
}: {
  open: boolean;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  shells: (keyof typeof shellNames)[];
  defaultShell: keyof typeof shellNames;
  onSelect: (shell: keyof typeof shellNames) => void;
  onClose: () => void;
} & RemoteTerminalActions) {
  const { t } = useTranslation("terminal");
  const menuRef = useRef<HTMLDivElement>(null);
  const [geom, setGeom] = useState<{ top?: number; bottom?: number; left: number; maxHeight: number } | null>(null);
  const items = (Object.keys(shellNames) as (keyof typeof shellNames)[]).filter((k) =>
    k !== "ssh" && (window.__HAOAGENT_TERMINAL__?.windows ? k !== "shell" : k === "shell"));

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const update = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = 196;
      const margin = 8;
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      const spaceBelow = window.innerHeight - rect.bottom - margin - 6;
      const spaceAbove = rect.top - margin - 6;
      if (spaceBelow >= 340 || spaceBelow >= spaceAbove) {
        setGeom({ top: rect.bottom + 6, left, maxHeight: spaceBelow });
      } else {
        setGeom({ bottom: window.innerHeight - rect.top + 6, left, maxHeight: spaceAbove });
      }
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current && !menuRef.current.contains(target) && anchorRef.current && !anchorRef.current.contains(target)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        anchorRef.current?.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const opts = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? []);
        if (!opts.length) return;
        e.preventDefault();
        e.stopPropagation();
        const idx = opts.indexOf(document.activeElement as HTMLButtonElement);
        const next = idx < 0 ? (e.key === "ArrowDown" ? 0 : opts.length - 1) : (idx + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length;
        opts[next].focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorRef, onClose]);

  if (!open || !geom) return null;

  return createPortal(
    <div
      ref={menuRef}
      className="term-shell-menu"
      role="menu"
      aria-label={t("dock.shellMenu.ariaLabel")}
      style={{
        left: geom.left,
        maxHeight: geom.maxHeight,
        overflowY: "auto",
        ...(geom.top !== undefined ? { top: geom.top } : { bottom: geom.bottom }),
      }}
    >
      <div className="term-shell-menu-head">{t("dock.shellMenu.head")}</div>
      <div className="term-shell-menu-list">
        {items.map((k) => {
          const available = shells.includes(k);
          const isDefault = k === defaultShell;
          return (
            <button
              key={k}
              type="button"
              role="menuitem"
              className={`term-shell-menu-item${isDefault ? " is-default" : ""}`}
              data-shell={k}
              disabled={!available}
              onClick={() => {
                onSelect(k);
                onClose();
              }}
            >
              <ShellBrandIcon shell={k} size={15} />
              <span className="term-shell-menu-name">{shellNames[k]}</span>
              {!available ? (
                <span className="term-shell-menu-badge missing">{t("shared.notDetected")}</span>
              ) : isDefault ? (
                <span className="term-shell-menu-badge default">{t("dock.shellMenu.defaultBadge")}</span>
              ) : null}
            </button>
          );
        })}
      </div>
      {onManageHosts && <>
        <div className="term-shell-menu-head">{t("dock.shellMenu.remoteHead")}</div>
        <div className="term-shell-menu-list">
          {remoteHosts?.filter(host => host.state === "connected").map(host =>
            <button type="button" role="menuitem" key={host.id} className="term-shell-menu-item"
              title={host.username + "@" + host.host + ":" + host.port}
              onClick={() => { onClose(); onOpenRemoteTerminal?.(host); }}>
              <IconTerminal size={15} /><span className="term-shell-menu-name">{host.label}</span>
              <span className="term-shell-menu-badge default">SSH</span>
            </button>)}
          <button type="button" role="menuitem" className="term-shell-menu-item"
            onClick={() => { onClose(); onManageHosts(); }}>
            <IconSettings size={15} />{t("dock.shellMenu.manageHosts")}
          </button>
        </div>
      </>}
    </div>,
    document.body
  );
}

function modalControls(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]"))
    .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
}

function useTerminalModal(open: boolean, dismiss: () => void) {
  const backdrop = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const root = backdrop.current;
    if (!open || !root) return;
    const opener = trigger.current;
    const focusInitial = () => {
      const items = modalControls(root);
      (items.find(el => el.matches("input:not([type=checkbox])")) ?? items[0])?.focus();
    };
    focusInitial();
    const containFocus = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || root.contains(event.target)) return;
      // InspectorCompactSelect portals its listbox (including search) to body.
      const listId = root.querySelector('[aria-haspopup="listbox"][aria-expanded="true"]')?.getAttribute("aria-controls");
      if (listId && document.getElementById(listId)?.contains(event.target)) return;
      focusInitial();
    };
    document.addEventListener("focusin", containFocus);
    return () => {
      document.removeEventListener("focusin", containFocus);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
    } else if (event.key === "Tab") {
      event.preventDefault();
      // A portalled picker restores its anchor in its capture handler first.
      const items = modalControls(event.currentTarget);
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length;
      items[next]?.focus();
    }
  }
  return { backdrop, trigger, onKeyDown };
}

export default function TerminalDock({
  remoteHosts, onOpenRemoteTerminal, onManageHosts,
  state,
  aiOutputs,
  botNames,
  agentContext,
  channelBots,
  terminalGrants,
  onGrantsChanged,
  terminalOpHandlerRef,
  prefs,
  terminalConfig,
  shortcutPrefs,
  openFile,
  insertDraft,
}: DraftAction & RemoteTerminalActions & {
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
  terminalConfig?: TerminalPreferencesConfig;
  shortcutPrefs?: KeyboardShortcutPreferences;
}) {
  const { t } = useTranslation("terminal");
  const tRef = useRef(t);
  tRef.current = t;
  const [panel, setPanel] = useState<"commands" | "cheatsheet" | "settings" | "agent" | "auth" | null>(null);
  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const shellTriggerRef = useRef<HTMLButtonElement>(null);
  const dockRef = useRef<HTMLElement>(null);
  const [floatingRect, setFloatingRect] = useState<FloatingRect | null>(() => (state.floating ? loadFloatingRect() : null));
  const floatingRectRef = useRef<FloatingRect | null>(floatingRect);
  floatingRectRef.current = floatingRect;
  const [floatingInteraction, setFloatingInteraction] = useState<"move" | "resize" | null>(null);
  const floatingDragRef = useRef<{
    mode: "move" | ResizeEdge;
    startX: number;
    startY: number;
    startRect: FloatingRect;
  } | null>(null);
  const opRegistryRef = useRef<Map<string, TerminalOpHandler>>(new Map());
  const focusRegistryRef = useRef<Map<string, () => void>>(new Map());
  useEffect(() => {
    if (!terminalOpHandlerRef || state.floating) return;
    terminalOpHandlerRef.current = (op: TerminalBotOperationRequest) => {
      const handler = opRegistryRef.current.get(op.terminalId);
      const result: TerminalBotOperationResult = handler
        ? handler(op)
        : { ok: false, error: tRef.current("dock.ops.notFound") };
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

  useEffect(() => { setPanel(null); setShellMenuOpen(false); }, [activeKey]);
  useEffect(() => {
    if (!state.floating) return;
    const onResize = () => {
      setFloatingRect((prev) => (prev ? clampFloatingRect(prev) : null));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [state.floating]);
  function startFloatingMove(e: ReactPointerEvent<HTMLElement>) {
    if (!state.floating || isExpanded || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, select, input, a, [role='menu'], [role='listbox']")) return;
    const node = dockRef.current;
    if (!node) return;
    const box = node.getBoundingClientRect();
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    floatingDragRef.current = {
      mode: "move",
      startX: e.clientX,
      startY: e.clientY,
      startRect: { x: box.left, y: box.top, width: box.width, height: box.height },
    };
    setFloatingInteraction("move");
  }
  function moveFloating(e: ReactPointerEvent<HTMLElement>) {
    const activeDrag = floatingDragRef.current;
    if (!activeDrag || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - activeDrag.startX;
    const dy = e.clientY - activeDrag.startY;
    const { startRect, mode } = activeDrag;
    if (mode === "move") {
      setFloatingRect(clampFloatingRect({ ...startRect, x: startRect.x + dx, y: startRect.y + dy }));
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let { x, y, width, height } = startRect;
    if (mode.includes("e")) {
      width = Math.min(Math.max(FLOATING_MIN_W, startRect.width + dx), vw - startRect.x - 8);
    }
    if (mode.includes("s")) {
      height = Math.max(FLOATING_MIN_H, Math.min(startRect.height + dy, vh - startRect.y - 8));
    }
    if (mode.includes("w")) {
      const right = startRect.x + startRect.width;
      const nextX = Math.max(8, Math.min(startRect.x + dx, right - FLOATING_MIN_W));
      x = nextX;
      width = right - nextX;
    }
    if (mode.includes("n")) {
      const bottom = startRect.y + startRect.height;
      const nextY = Math.max(FLOATING_TOP_SAFE, Math.min(startRect.y + dy, bottom - FLOATING_MIN_H));
      y = nextY;
      height = bottom - nextY;
    }
    setFloatingRect({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  }
  function endFloatingGesture() {
    if (!floatingDragRef.current) return;
    floatingDragRef.current = null;
    setFloatingInteraction(null);
    saveFloatingRect(floatingRectRef.current);
  }
  function startFloatingResize(edge: ResizeEdge, e: ReactPointerEvent<HTMLDivElement>) {
    if (!state.floating || isExpanded || e.button !== 0) return;
    const node = dockRef.current;
    if (!node) return;
    const box = node.getBoundingClientRect();
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    floatingDragRef.current = {
      mode: edge,
      startX: e.clientX,
      startY: e.clientY,
      startRect: { x: box.left, y: box.top, width: box.width, height: box.height },
    };
    setFloatingInteraction("resize");
  }
  function resetFloatingRect() {
    setFloatingRect(null);
    saveFloatingRect(null);
  }
  const dismiss = () => setPanel(null);
  const modal = useTerminalModal(Boolean(panel), dismiss);
  const togglePanel = (name: NonNullable<typeof panel>) => (event: React.MouseEvent<HTMLButtonElement>) => {
    modal.trigger.current = event.currentTarget;
    setPanel(panel === name ? null : name);
  };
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
  const floatingStyle = state.floating && !isExpanded && floatingRect
    ? { left: floatingRect.x, top: floatingRect.y, width: floatingRect.width, height: floatingRect.height }
    : { height: isExpanded ? "100%" : state.floating ? "56vh" : height };
  return <section ref={dockRef} aria-label={state.floating ? t("dock.floatingAriaLabel") : t("dock.ariaLabel")} hidden={!visible}
    className={`term-dock${state.floating ? " floating" : ""}${isExpanded ? " full" : ""}${floatingInteraction ? ` is-${floatingInteraction}` : ""}`}
    style={floatingStyle} onKeyDown={e => {
      e.stopPropagation();
      if (matchShortcutEvent(e.nativeEvent, resolveShortcutChord("terminal.find", shortcutPrefs))) {
        if (aiActive) { e.preventDefault(); setFindId(`ai:${aiActive.key}`); }
        else if (manualActive) { e.preventDefault(); setFindId(manualActive.focus); }
        return;
      }
      if (matchShortcutEvent(e.nativeEvent, resolveShortcutChord("terminal.newTab", shortcutPrefs))) {
        e.preventDefault();
        create();
      }
    }}>
    {!isExpanded && !state.floating && <div className="term-divider" role="separator" aria-label={t("dock.resizeHeightAria")} onPointerDown={e => {
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { y: e.clientY, height: e.currentTarget.parentElement!.clientHeight };
    }} onPointerMove={e => {
      if (drag.current) setHeight(Math.max(120, Math.min(window.innerHeight, drag.current.height + drag.current.y - e.clientY)));
    }} onLostPointerCapture={() => { drag.current = null; }} />}
    {!isExpanded && state.floating && RESIZE_EDGES.map(({ edge, labelKey }) => (
      <div
        key={edge}
        className={`term-float-resize term-float-resize-${edge}`}
        role="separator"
        aria-label={t(labelKey)}
        onPointerDown={(e) => startFloatingResize(edge, e)}
        onPointerMove={moveFloating}
        onPointerUp={endFloatingGesture}
        onPointerCancel={endFloatingGesture}
        onLostPointerCapture={endFloatingGesture}
      />
    ))}
    <div
      className="term-bar"
      onPointerDown={state.floating ? startFloatingMove : undefined}
      onPointerMove={state.floating ? moveFloating : undefined}
      onPointerUp={state.floating ? endFloatingGesture : undefined}
      onPointerCancel={state.floating ? endFloatingGesture : undefined}
      onLostPointerCapture={state.floating ? endFloatingGesture : undefined}
    >
      {state.floating && (
        <div
          className="term-caption"
          title={t("dock.floatingDragHint")}
          onDoubleClick={resetFloatingRect}
        >
          <span className="term-drag-grip" aria-hidden="true">
            <i /><i /><i /><i /><i /><i />
          </span>
          <strong>{t("dock.floatingTitle")}</strong>
        </div>
      )}
      {!state.floating && isExpanded && manualActive && local.length + aiLocal.length <= 1 ? (
        <div className="term-expanded-meta" title={`${manualActive.cwd}${manualActive.pid ? ` · PID ${manualActive.pid}` : ""} · ${formatActivityTooltip(manualActive.activity)}`}>
          <span className={`term-status-dot ${manualActive.activity.state}`} aria-hidden="true" />
          <span className="term-expanded-cwd">{manualActive.panes.some(p => p.hostId) && manualActive.title + " · "}{manualActive.cwd}</span>
          {manualActive.pid && <span className="term-expanded-pid">PID {manualActive.pid}</span>}
        </div>
      ) : (
        <div className="term-tabs" ref={strip} onWheel={e => { e.currentTarget.scrollLeft += e.deltaY; }}>
          {local.map(tab => {
            const focusedPane = tab.panes.find(p => p.id === tab.focus) ?? tab.panes[0];
            const agentTag = focusedPane?.agent ? agentShortTag(focusedPane.agent.agent) : null;
            const isReadonlyHist = focusedPane?.recoveryKind === "readonly_history";
            const isReattached = focusedPane?.recoveryKind === "reattached" && focusedPane.status === "running";
            return <button key={tab.id} className={`term-tab${agentTag ? " agent-cli" : ""}${tab.activity.unread ? " unread" : ""}${isReadonlyHist ? " readonly-history" : ""}`} aria-pressed={manualActive?.id === tab.id}
              data-activity-state={tab.activity.state} data-activity-source={tab.activity.source} data-unread={tab.activity.unread} data-recovery-kind={focusedPane?.recoveryKind}
              title={`${tab.cwd}${tab.pid ? ` · PID ${tab.pid}` : ""}${isReattached ? ` · ${t("dock.recovery.reattachedBadge")}` : isReadonlyHist ? ` · ${t("dock.recovery.readonlyBadge")}` : ""} · ${formatActivityTooltip(tab.activity)}`} onClick={() => {
                aiOutputs?.select("");
                select(tab.id, isExpanded);
              }}>
              <span className={`term-status-dot ${tab.activity.state}`} aria-hidden="true" />
              {agentTag ? <span className="term-agent-tab-tag">{agentTag}</span> : <IconTerminal />}
              <span className="term-tab-label">{tab.title}</span>
              {isReadonlyHist && <span className="term-recovery-tab-tag">{t("dock.recovery.historyTabTag")}</span>}
              {tab.activity.unread && <span className="term-unread-dot" title={t("dock.tab.unreadTitle")} aria-label={t("shared.unread")} />}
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
              title={t("dock.ai.tabTooltip", {
                botPart: botLabel ? ` · ${botLabel}` : "",
                command: entry.command || entry.toolName,
                status: aiStatusLabel(entry, t),
                unreadPart: unread ? ` · ${t("shared.unread")}` : "",
              })}
              onClick={() => {
                select("");
                aiOutputs?.select(entry.key, isExpanded);
              }}
            >
              <span className={`term-ai-dot ${entry.status}`} aria-hidden="true" />
              <span className="term-ai-tab-tag">AI</span>
              <span className="term-ai-tab-label">{shortCommandTitle(entry.command, entry.toolName)}</span>
              {unread && <span className="term-unread-dot" title={t("dock.ai.tabUnreadTitle")} aria-label={t("shared.unread")} />}
            </button>;
          })}
        </div>
      )}
      {state.available && (
        <div className={`term-new-group${shellMenuOpen ? " open" : ""}`}>
          <button
            type="button"
            className="term-new-btn"
            title={state.remoteHost
              ? t("dock.toolbar.newRemoteTitle", { label: state.remoteHost.label })
              : state.remoteHostId
                ? t("dock.toolbar.newRemoteUnavailableTitle")
                : t("dock.toolbar.newLocalTitle", { shell: shellNames[prefs.value.shell] })}
            aria-label={t("dock.toolbar.newAria")}
            onClick={() => {
              aiOutputs?.select("");
              create();
            }}
          >
            <IconPlus size={14} />
          </button>
          {(window.__HAOAGENT_TERMINAL__?.windows || onManageHosts) && (
            <>
              <span className="term-new-sep" aria-hidden="true" />
              <button
                ref={shellTriggerRef}
                type="button"
                className="term-shell-btn"
                title={t("dock.shellMenu.ariaLabel")}
                aria-label={t("dock.shellMenu.ariaLabel")}
                aria-haspopup="menu"
                aria-expanded={shellMenuOpen}
                onClick={() => setShellMenuOpen((v) => !v)}
              >
                <IconChevronDown size={11} />
              </button>
              <ShellPickerMenu
                remoteHosts={remoteHosts}
                onOpenRemoteTerminal={onOpenRemoteTerminal}
                onManageHosts={onManageHosts}
                open={shellMenuOpen}
                anchorRef={shellTriggerRef}
                shells={prefs.shells}
                defaultShell={prefs.value.shell}
                onSelect={(shell) => {
                  aiOutputs?.select("");
                  create(shell);
                }}
                onClose={() => setShellMenuOpen(false)}
              />
            </>
          )}
        </div>
      )}
      {window.__HAOAGENT_TERMINAL__ && <button className="term-bar-agent-btn" title={t("dock.toolbar.agentTitle")} aria-label={t("dock.toolbar.agentAria")} aria-expanded={panel === "agent"} onClick={togglePanel("agent")}>
        <IconBot size={14} /><span>AI CLI</span>
      </button>}
      {manualActive && <>
        {!state.floating && channelBots && channelBots.length > 0 && (() => {
          const activePaneGrants = terminalGrants?.[manualActive.focus] ?? [];
          return <button
            className={`term-bar-auth-btn${activePaneGrants.length > 0 ? " granted" : ""}`}
            title={activePaneGrants.length > 0 ? t("dock.toolbar.authGrantedTitle", { count: activePaneGrants.length }) : t("dock.toolbar.authDefaultTitle")}
            aria-label={t("auth.title")}
            aria-expanded={panel === "auth"}
            data-grant-count={activePaneGrants.length}
            onClick={togglePanel("auth")}
          >
            <IconShield size={13} />
            <span>{activePaneGrants.length > 0 ? t("dock.toolbar.authGrantedLabel", { count: activePaneGrants.length }) : t("dock.toolbar.authDefaultLabel")}</span>
          </button>;
        })()}
        <button className="icon-btn" title={t("dock.toolbar.splitHorizontal")} onClick={() => state.split("x")}><IconColumns size={16} /></button>
        <button className="icon-btn" title={t("dock.toolbar.splitVertical")} onClick={() => state.split("y")}><IconColumns size={16} className="term-rows" /></button>
        <button className="icon-btn" title={t("dock.toolbar.findOutput")} onClick={() => setFindId(findId === manualActive.focus ? "" : manualActive.focus)}><IconSearch /></button>
        <button className="icon-btn" title={t("dock.toolbar.cheatsheet")} aria-expanded={panel === "cheatsheet"} onClick={togglePanel("cheatsheet")}><IconBook /></button>
        <button className="icon-btn" title={t("dock.toolbar.commands")} aria-expanded={panel === "commands"} onClick={togglePanel("commands")}><IconZap /></button>
        <button className="icon-btn" title={t("dock.toolbar.settings")} aria-expanded={panel === "settings"} onClick={togglePanel("settings")}><IconSettings /></button>
        {!state.floating && <button className="icon-btn" title={isExpanded ? t("dock.toolbar.dockBottom") : t("dock.toolbar.maximize")} onClick={() => select(manualActive.id, !isExpanded)}>{isExpanded ? <IconChevronDown /> : <IconChevronUp />}</button>}
        <button className="icon-btn" title={t("dock.toolbar.collapse")} onClick={() => select("")}><IconMinus /></button>
        <button className="icon-btn" title={manualActive.panes.length > 1 ? t("dock.toolbar.closeAllPanes") : t("dock.toolbar.closeCurrent")} onClick={() => close([manualActive.id])}><IconClose /></button>
      </>}
      {aiActive && aiOutputs && <>
        <button className="icon-btn" title={t("dock.ai.findPlaceholder")} onClick={() => setFindId(findId === `ai:${aiActive.key}` ? "" : `ai:${aiActive.key}`)}><IconSearch /></button>
        <button className="icon-btn" title={t("dock.toolbar.settings")} aria-expanded={panel === "settings"} onClick={togglePanel("settings")}><IconSettings /></button>
        <button className="icon-btn" title={isExpanded ? t("dock.toolbar.dockBottom") : t("dock.toolbar.maximize")} onClick={() => aiOutputs.select(aiActive.key, !isExpanded)}>{isExpanded ? <IconChevronDown /> : <IconChevronUp />}</button>
        <button className="icon-btn" title={t("dock.toolbar.collapsePanel")} onClick={() => aiOutputs.select("")}><IconMinus /></button>
        <button className="icon-btn" title={t("dock.ai.closeTabTitle")} onClick={() => aiOutputs.closeOutput(aiActive.key)}><IconClose /></button>
      </>}
    </div>
    {panel && createPortal(
      <div
        ref={modal.backdrop}
        className="term-modal-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) dismiss();
        }}
        onKeyDown={modal.onKeyDown}
      >
        {panel === "settings" && <TerminalSettings prefs={prefs} onClearRecovery={state.clearRecoveryHistory} dismiss={dismiss} />}
        {panel === "agent" && <TerminalAgentLauncher
          context={agentContext}
          defaultCwd={(state.floating && manualActive?.panes.some(p => p.hostId)
            ? agentContext?.directoryPresets[0]?.path
            : (manualActive?.panes.some(p => p.hostId) ? manualActive.root : manualActive?.cwd)) || agentContext?.directoryPresets[0]?.path || ""}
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
        {panel === "commands" && manualActive && <TerminalCommands key={manualActive.focus} target={manualActive.panes.find(p => p.id === manualActive.focus)!} quickCommands={terminalConfig?.quickCommands} dismiss={dismiss} />}
        {panel === "cheatsheet" && manualActive && <TerminalCheatsheet key={manualActive.focus} target={manualActive.panes.find(p => p.id === manualActive.focus)!} dismiss={dismiss} focusPane={() => focusRegistryRef.current.get(manualActive.focus)?.()} />}
      </div>,
      document.body
    )}
    <div className="term-stage" data-dark={prefs.value.dark} ref={stage}>
      {tabs.flatMap(t => t.panes).filter(p => p.status !== "exited" || boxes.has(p.id)).map(p => <TerminalScreen key={p.id} insertDraft={insertDraft} openFile={openFile} prefs={prefs} terminalConfig={terminalConfig} shortcutPrefs={shortcutPrefs} tab={p} box={boxes.get(p.id)} state={state}
        focused={manualActive?.focus === p.id} expanded={isExpanded} update={update} find={findId === p.id} dismiss={() => setFindId("")} onOpenRuntimeSettings={agentContext?.onOpenRuntimeSettings} opRegistry={opRegistryRef} paneGrants={terminalGrants?.[p.id]} focusRegistry={focusRegistryRef} />)}
      {!state.floating && aiOutputs && aiActive && (
        <AiOutputScreen
          key={`ai:${aiActive.key}`}
          entry={aiActive}
          botName={botNames?.get(aiActive.botId)}
          visible={true}
          prefs={prefs}
          openFile={openFile}
          insertDraft={insertDraft}
          find={findId === `ai:${aiActive.key}`}
          dismiss={() => setFindId("")}
          wsPhase={aiOutputs.wsPhase}
          shortcutPrefs={shortcutPrefs}
        />
      )}
      {dividers.map(({ id, axis, box, start, span, ratio }) => <div key={`split:${id}`} className={`term-split ${axis}`}
        role="separator" tabIndex={0} aria-orientation={axis === "x" ? "vertical" : "horizontal"} aria-label={t("dock.resizeSplitAria")}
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
