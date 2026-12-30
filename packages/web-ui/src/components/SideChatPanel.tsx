import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import { sideChatEngine, type RuntimeType, type SideChat, type SideChatTurn } from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconChat,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClose,
  IconCopy,
  IconMaximize,
  IconMinimize,
  IconReply,
} from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { buildQuotePreview, formatQuotePreviewLine, serializeRangeWithMath } from "./revision-highlight.js";
import "./side-chat.css";

export type SideSource = { parent: string; selectedId?: string; messageId?: string; selection?: string };

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString(i18n.language, { month: "numeric", day: "numeric" }) +
    " " +
    date.toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" });
}

function getThreadTriggerLabel(chat: SideChat | undefined, selectLabel: string, quotedLabel: string): string {
  if (!chat) return selectLabel;
  const firstQuestion = chat.turns[0]?.question?.trim();
  if (firstQuestion) {
    return firstQuestion.length > 26 ? `${firstQuestion.slice(0, 26).trimEnd()}…` : firstQuestion;
  }
  return formatQuotePreviewLine(chat.quote, 26) || quotedLabel;
}

function ThreadSwitcher({
  chats,
  current,
  onSelect,
}: {
  chats: SideChat[];
  current?: SideChat;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation("editor");
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const currentIdx = chats.findIndex((c) => c.id === current?.id);

  return (
    <div className="side-switcher" ref={rootRef}>
      <button
        type="button"
        className={`side-switcher-trigger${open ? " open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("sideChat.switcherAria")}
        title={t("sideChat.switcherTitle")}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="side-switcher-label">{getThreadTriggerLabel(current, t("sideChat.select"), t("sideChat.quotedSnippet"))}</span>
        <span className="side-switcher-count">
          {currentIdx >= 0 ? `${currentIdx + 1}/${chats.length}` : chats.length}
        </span>
        <IconChevronDown size={12} className="side-switcher-caret" />
      </button>

      {open && (
        <div className="side-switcher-menu" role="listbox" aria-label={t("sideChat.listAria")}>
          <div className="side-switcher-menu-head">{t("sideChat.menuHead", { count: chats.length })}</div>
          <div className="side-switcher-list">
            {chats.map((chat) => {
              const active = chat.id === current?.id;
              const firstQuestion = chat.turns[0]?.question?.trim();
              const quoteSnippet = buildQuotePreview(chat.quote, 260);
              return (
                <button
                  key={chat.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`side-switcher-option${active ? " active" : ""}`}
                  onClick={() => {
                    setOpen(false);
                    if (!active) onSelect(chat.id);
                  }}
                >
                  <div className="side-switcher-option-body">
                    {firstQuestion ? (
                      <div className="side-switcher-option-question">{firstQuestion}</div>
                    ) : (
                      <div className="side-switcher-option-quote">
                        <MarkdownContent content={quoteSnippet} className="side-switcher-quote-md" />
                      </div>
                    )}
                    <div className="side-switcher-option-meta">
                      <span>{chat.turns.length > 0 ? t("sideChat.turnsCount", { count: chat.turns.length }) : t("sideChat.noQuestionsYet")}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatShortTime(chat.sourceTime)}</span>
                    </div>
                  </div>
                  {active && <IconCheck size={13} className="side-switcher-check" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function QuoteBlock({
  chat,
  variant,
  onLocate,
}: {
  chat: SideChat;
  variant: "composer" | "bubble";
  onLocate: (id: string) => void;
}) {
  const { t } = useTranslation("editor");
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    setExpanded(false);
  }, [chat.id, variant]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      if (!expanded) {
        setOverflow(el.scrollHeight > el.clientHeight + 2);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [chat.id, chat.quote, variant, expanded]);

  const locateTitle = [
    t("sideChat.locateMain"),
    new Date(chat.sourceTime).toLocaleString(i18n.language),
    chat.worktreeBranch ? t("sideChat.branchLabel", { branch: chat.worktreeBranch }) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className={`${variant === "composer" ? "side-compose-quote" : "side-bubble-quote"}${expanded ? " expanded" : ""}`}
      aria-label={t("sideChat.quoteAria")}
    >
      <div className="side-quote-head">
        <div className="side-quote-meta">
          <IconReply size={12} className="side-compose-quote-icon" />
          <span className="side-quote-label">{t("sideChat.quoteLabel")}</span>
          {chat.worktreeBranch && (
            <span className="side-quote-branch" title={chat.workspaceRoot}>
              {chat.worktreeBranch}
            </span>
          )}
        </div>
        <div className="side-quote-actions">
          <button
            type="button"
            className="side-quote-action"
            title={locateTitle}
            onClick={() => onLocate(chat.sourceMessageId)}
          >
            {t("sideChat.locateOriginal")}
          </button>
          {overflow && (
            <button
              type="button"
              className="side-quote-action"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? t("sideChat.collapse") : t("sideChat.expand")}
              {expanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
            </button>
          )}
        </div>
      </div>
      <div
        ref={bodyRef}
        className={`side-quote-body${!expanded && overflow ? " clamped" : ""}`}
      >
        <MarkdownContent content={chat.quote} preserveLineBreaks className="side-quote-md" />
      </div>
      {chat.quote.length === 12000 && <small className="side-quote-limit">{t("sideChat.quoteLimit")}</small>}
    </div>
  );
}

function Answer({
  turn,
  quoteChat,
  onLocate,
  onReturn,
}: {
  turn: SideChatTurn;
  quoteChat?: SideChat;
  onLocate?: (id: string) => void;
  onReturn: (value: string) => void;
}) {
  const { t } = useTranslation("editor");
  const body = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState("");
  const [returned, setReturned] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const capture = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection("");
      return;
    }
    const range = sel.getRangeAt(0);
    if (!body.current?.contains(range.startContainer) || !body.current.contains(range.endContainer)) {
      setSelection("");
      return;
    }
    setSelection(serializeRangeWithMath(range, body.current));
  };

  const text = selection || turn.answer || "";

  const showCopyResult = (ok: boolean) => {
    setCopied(ok);
    setCopyFailed(!ok);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null;
      setCopied(false);
      setCopyFailed(false);
    }, 1600);
  };

  const handleCopy = () => {
    if (!text) return;
    const clipboard = navigator.clipboard;
    if (!clipboard?.writeText) {
      showCopyResult(false);
      return;
    }
    void clipboard.writeText(text).then(
      () => showCopyResult(true),
      () => showCopyResult(false)
    );
  };

  return (
    <article className="side-turn">
      <div className="side-msg-row user">
        <div className={`side-user-bubble${quoteChat ? " with-quote" : ""}`}>
          {quoteChat && onLocate && (
            <QuoteBlock chat={quoteChat} variant="bubble" onLocate={onLocate} />
          )}
          <div className="side-user-question">{turn.question}</div>
        </div>
      </div>
      <div className="side-msg-row bot">
        {turn.status === "running" && (
          <div className="side-status-running" role="status">
            <span className="side-pulse-dot" aria-hidden="true" />
            <span>{t("sideChat.answering")}</span>
          </div>
        )}
        {turn.status === "cancelled" && (
          <p className="side-status-note">{t("sideChat.cancelled")}</p>
        )}
        {turn.error && <p className="side-error" role="alert">{turn.error}</p>}
        {turn.answer && (
          <>
            <div className="side-answer" ref={body} onMouseUp={capture} onKeyUp={capture}>
              <MarkdownContent content={turn.answer} className="side-answer-md" />
            </div>
            <div className="side-msg-actions">
              <button
                type="button"
                className="side-action-btn"
                title={selection ? t("sideChat.copySelectionTitle") : t("sideChat.copyAnswerTitle")}
                onClick={handleCopy}
              >
                {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copied ? t("sideChat.copied") : copyFailed ? t("sideChat.copyFailed") : selection ? t("sideChat.copySelection") : t("sideChat.copy")}</span>
              </button>
              <button
                type="button"
                className={`side-action-btn${returned === text ? " done" : ""}`}
                disabled={returned === text}
                title={t("sideChat.returnTitle")}
                onClick={() => {
                  onReturn(text);
                  setReturned(text);
                }}
              >
                <IconReply size={12} />
                <span>
                  {returned === text ? t("sideChat.returned") : selection ? t("sideChat.returnSelection") : t("sideChat.returnToMain")}
                </span>
              </button>
            </div>
          </>
        )}
      </div>
    </article>
  );
}

interface RuntimeInfo {
  runtime?: RuntimeType;
  runtimeLabels: Record<string, string>;
}

function Conversation({ initial, onReturn, onLocate, onUpdated, runtime, runtimeLabels }: RuntimeInfo & {
  initial: SideChat;
  onReturn: (value: string) => void;
  onLocate: (id: string) => void;
  onUpdated?: (chat: SideChat) => void;
}) {
  const { t } = useTranslation("editor");
  const [chat, setChat] = useState(initial);
  const [draft, setDraft] = useState(initial.draft);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const latest = useRef(initial);
  const pending = useRef(Promise.resolve());
  const parent = initial.parentSessionId;
  const id = initial.id;
  const last = chat.turns.at(-1);
  const running = last?.status === "running";
  const engine = running && last.runtimeType ? last.runtimeType : runtime && sideChatEngine(runtime);
  const engineLabel = engine ? runtimeLabels[engine] || engine : t("sideChat.sourceModel");
  const engineFallback = Boolean(runtime && engine && runtime !== engine);

  function accept(next: SideChat) {
    if (next.revision <= latest.current.revision) return;
    latest.current = next;
    setChat(next);
    setDraft(next.draft);
    setError("");
    onUpdated?.(next);
  }

  useEffect(() => {
    if (scroll.current && chat.turns.length > 0) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
    if (!running) return;
    const wait = new AbortController();
    void api.sideChat(parent, { action: "wait", id }, wait.signal).then(({ chat }) => {
      if (!wait.signal.aborted) accept(chat);
    }).catch(() => { if (!wait.signal.aborted) setError(t("sideChat.disconnected")); });
    return () => wait.abort();
  }, [id, parent, running, last?.id, chat.turns.length]);

  // Serialize saves so a delayed response never replaces newer input. Flush
  // on unmount or send without tying the model request to the panel lifetime.
  const unsaved = useRef<string | null>(null);
  const saveError = useRef<unknown>(null);
  const flush = () => {
    const text = unsaved.current;
    unsaved.current = null;
    if (text === null) return pending.current;
    pending.current = pending.current.then(async () => {
      const { chat } = await api.sideChat(parent, { action: "draft", id, draft: text, revision: latest.current.revision });
      latest.current = chat;
      saveError.current = null;
    }).catch(err => { saveError.current = err; setError(String(err)); });
    return pending.current;
  };
  useEffect(() => {
    const save = (event: Event) => {
      const saves = (event as CustomEvent<Promise<void>[]>).detail;
      saves.push(flush().then(() => { if (saveError.current) throw saveError.current; }));
    };
    window.addEventListener("haoagent:flush-side", save);
    return () => { window.removeEventListener("haoagent:flush-side", save); void flush(); };
  }, []);
  useEffect(() => {
    if (unsaved.current === null) return;
    const timer = window.setTimeout(flush, 350);
    return () => window.clearTimeout(timer);
  }, [draft]);

  async function send() {
    if (sending || running || !draft.trim()) return;
    setSending(true);
    try {
      await flush();
      const { chat } = await api.sideChat(parent, { action: "ask", id, question: draft, revision: latest.current.revision });
      accept(chat);
    } catch (err) { setError(String(err)); }
    finally { setSending(false); }
  }

  const modeTooltip = t("sideChat.modeTooltip", {
    engine: engineLabel,
    fallback: engineFallback ? t("sideChat.fallbackTag") : "",
    budget: engine === "claude-sdk" ? t("sideChat.claudeBudgetNote") : "",
  });

  return (
    <>
      <div className={`side-history${!last ? " empty" : ""}`} ref={scroll}>
        <div className="side-history-inner">
          {!last && (
            <div className="side-empty-state">
              <IconChat size={18} className="side-empty-icon" />
              <p className="side-empty-hint">
                {t("sideChat.emptyHint")}
              </p>
            </div>
          )}
          {chat.turns.map((turn, idx) => (
            <Answer
              key={turn.id}
              turn={turn}
              quoteChat={idx === 0 ? chat : undefined}
              onLocate={idx === 0 ? onLocate : undefined}
              onReturn={onReturn}
            />
          ))}
        </div>
      </div>

      <div className="side-compose">
        <div className="side-compose-inner">
          {error && <p role="alert" className="side-error">{error}</p>}
          <div className="side-compose-box">
            {!last && <QuoteBlock chat={chat} variant="composer" onLocate={onLocate} />}
            <textarea
              aria-label={t("sideChat.questionAria")}
              placeholder={last ? t("sideChat.placeholderFollowUp") : t("sideChat.placeholderInitial")}
              value={draft}
              disabled={sending || running}
              maxLength={4000}
              rows={2}
              onChange={(e) => {
                unsaved.current = e.target.value;
                setDraft(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <footer className="side-compose-foot">
              <span className="side-mode-hint" title={modeTooltip}>
                {t("sideChat.modeHint")}
              </span>
              {running ? (
                <button
                  type="button"
                  className="btn sm danger"
                  onClick={() => {
                    void api.sideChat(parent, { action: "stop", id, turnId: last.id })
                      .then(({ chat }) => accept(chat))
                      .catch((err) => setError(String(err)));
                  }}
                >
                  {t("sideChat.stop")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={sending || !draft.trim()}
                  onClick={send}
                >
                  {t("sideChat.send")}
                </button>
              )}
            </footer>
          </div>
        </div>
      </div>
    </>
  );
}

export function SideChatPanel({
  source,
  name,
  hidden,
  wide,
  onToggleWide,
  resizeHandle,
  onClose,
  onReturn,
  onLocate,
  ...runtimeInfo
}: RuntimeInfo & {
  source: SideSource;
  name: string;
  hidden?: boolean;
  wide?: boolean;
  onToggleWide?: () => void;
  resizeHandle?: React.ReactNode;
  onClose: () => void;
  onReturn: (text: string) => void;
  onLocate: (id: string) => void;
}) {
  const { t } = useTranslation("editor");
  const [chats, setChats] = useState<SideChat[]>([]);
  const [current, setCurrent] = useState<SideChat>();
  const [status, setStatus] = useState(() => t("sideChat.opening"));
  const sequence = useRef(0);

  async function load(id?: string) {
    const seq = ++sequence.current;
    setCurrent(undefined);
    setStatus(t("sideChat.opening"));
    try {
      const { parent, messageId, selection } = source;
      const opened = !id && messageId ? (await api.sideChat(parent, { action: "open", messageId, selection })).chat : undefined;
      const { chats } = await api.sideChats(parent);
      if (seq !== sequence.current) return;
      setChats(chats);
      setCurrent(chats.find(c => c.id === (id ?? opened?.id)) ?? chats[0]);
      setStatus(t("sideChat.idleHint"));
    } catch (err) { if (seq === sequence.current) setStatus(String(err)); }
  }
  useEffect(() => {
    void load(source.selectedId);
    return () => { sequence.current++; };
  }, [source]);

  const handleChatUpdated = (updated: SideChat) => {
    setCurrent(updated);
    setChats((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  return (
    <aside
      hidden={hidden}
      data-chat-id={current?.id}
      className={`side-chat${wide ? " wide" : ""}`}
      aria-label={t("sideChat.aria")}
    >
      {resizeHandle}
      <header className="side-chat-head">
        <div className="side-chat-head-left">
          <IconChat size={15} className="side-chat-head-icon" />
          <strong className="side-chat-title">{t("sideChat.title")}</strong>
          {chats.length > 1 ? (
            <ThreadSwitcher
              chats={chats}
              current={current}
              onSelect={(id) => void load(id)}
            />
          ) : (
            <span className="side-chat-parent" title={t("sideChat.parentTitle", { name })}>
              {name}
            </span>
          )}
        </div>
        <div className="side-chat-head-actions">
          {onToggleWide && (
            <button
              className="icon-btn"
              type="button"
              aria-label={wide ? t("sideChat.restoreWidth") : t("sideChat.wideRead")}
              aria-pressed={Boolean(wide)}
              title={wide ? t("sideChat.restoreWidth") : t("sideChat.wideReadTitle")}
              onClick={onToggleWide}
            >
              {wide ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
            </button>
          )}
          <button
            className="icon-btn"
            type="button"
            aria-label={t("sideChat.closeAria")}
            title={t("sideChat.closeTitle")}
            onClick={onClose}
          >
            <IconClose size={14} />
          </button>
        </div>
      </header>

      {current ? (
        <Conversation
          key={current.id}
          initial={current}
          onReturn={onReturn}
          onLocate={onLocate}
          onUpdated={handleChatUpdated}
          {...runtimeInfo}
        />
      ) : (
        <div className="side-history">
          <div className="side-history-inner">
            <p className="side-empty-hint">{status}</p>
          </div>
        </div>
      )}
    </aside>
  );
}
