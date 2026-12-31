import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { INLINE_ANSWER_RETRY, unwrapInlineAnswer } from "@haoagent/shared";
import type {
  MessageRecord,
  MessageRevisionRecord,
  ReviseMessageResult,
} from "@haoagent/shared";
import { api } from "../api.js";
import { i18n } from "../i18n/index.js";
import zhCNEditor from "../locales/zh-CN/editor.json";
import {
  IconChat,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClose,
  IconCopy,
  IconEdit,
  IconReply,
  IconTrash,
} from "../icons.js";
import {
  extractSelectionAnchor,
  formatQuotePreviewLine,
  type SelectionAnchorInfo,
} from "./revision-highlight.js";
import { MarkdownContent } from "./MarkdownContent.js";
import {
  createAskSessionId,
  loadAskHistory,
  removeAskHistoryItem,
  saveAskHistory,
  upsertAskHistoryItem,
  type AskDialogState,
  type PersistedAskHistory,
  type PersistedAskSession,
} from "./ask-session.js";

function clampPopoverPosition(
  anchorRect: { top: number; bottom: number; left: number; width: number },
  popWidth: number,
  popHeight: number,
  preferAbove = false
): { top: number; left: number } {
  const pad = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const centerLeft = anchorRect.left + anchorRect.width / 2 - popWidth / 2;
  const left = Math.max(pad, Math.min(vw - popWidth - pad, centerLeft));

  if (preferAbove) {
    const aboveTop = anchorRect.top - popHeight - 8;
    if (aboveTop >= pad) return { top: aboveTop, left };
    return { top: Math.min(vh - popHeight - pad, anchorRect.bottom + 8), left };
  }

  const belowTop = anchorRect.bottom + 8;
  if (belowTop + popHeight <= vh - pad) return { top: Math.max(pad, belowTop), left };
  const aboveTop = anchorRect.top - popHeight - 8;
  if (aboveTop >= pad) return { top: aboveTop, left };
  return { top: Math.max(pad, vh - popHeight - pad), left };
}

function formatRevisionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" });
}

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{{${k}}}`
  );
}

function drawerText(
  getter: () => string,
  fallback: string,
  vars?: Record<string, string | number>
): string {
  return i18n.isInitialized ? getter() : interpolate(fallback, vars);
}

export interface InspectedRevisionState {
  messageId: string;
  revisionId: string;
  rect: DOMRect;
}

export function MessageRevisionDrawer(props: {
  message: MessageRecord;
  busy?: boolean;
  onRevert: (messageId: string, revisionId: string) => Promise<void>;
  onLocateRevision?: (messageId: string, revisionId: string, patchIndex?: number) => void;
}) {
  const { t } = useTranslation("editor");
  const revisions = props.message.revisions ?? [];
  const [open, setOpen] = useState(false);
  const [revertingId, setRevertingId] = useState<string | null>(null);

  if (revisions.length === 0) return null;

  const appliedCount = revisions.filter((r) => r.status === "applied").length;
  const triggerLabel =
    appliedCount > 0
      ? drawerText(
          () => t("revision.drawer.appliedCount", { count: appliedCount }),
          zhCNEditor.revision.drawer.appliedCount,
          { count: appliedCount }
        )
      : drawerText(
          () => t("revision.drawer.revertedCount", { count: revisions.length }),
          zhCNEditor.revision.drawer.revertedCount,
          { count: revisions.length }
        );

  const handleRevert = async (revisionId: string) => {
    setRevertingId(revisionId);
    try {
      await props.onRevert(props.message.id, revisionId);
    } finally {
      setRevertingId(null);
    }
  };

  return (
    <div className={`msg-revision-drawer ${open ? "open" : ""}`}>
      <button
        type="button"
        className={`msg-revision-toggle ${appliedCount > 0 ? "has-active" : ""}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <IconEdit size={11} />
        <span>{triggerLabel}</span>
        {open ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
      </button>

      {open && (
        <div className="msg-revision-timeline" role="region" aria-label={drawerText(() => t("revision.drawer.timelineAria"), zhCNEditor.revision.drawer.timelineAria)}>
          {revisions.map((rev) => {
            const canLocate = rev.status === "applied" && Boolean(props.onLocateRevision);
            return (
              <div
                key={rev.id}
                className={`msg-revision-item ${rev.status === "reverted" ? "reverted" : ""} ${canLocate ? "locatable" : ""}`.trim()}
                onClick={
                  canLocate
                    ? () => props.onLocateRevision?.(props.message.id, rev.id, 0)
                    : undefined
                }
                title={canLocate ? drawerText(() => t("revision.drawer.locateTitle"), zhCNEditor.revision.drawer.locateTitle) : undefined}
              >
                <div className="msg-revision-item-head">
                  <span className={`msg-revision-status ${rev.status}`}>
                    {rev.status === "applied"
                      ? drawerText(() => t("revision.drawer.statusApplied"), zhCNEditor.revision.drawer.statusApplied)
                      : drawerText(() => t("revision.drawer.statusReverted"), zhCNEditor.revision.drawer.statusReverted)}
                  </span>
                  <span className="msg-revision-time">{formatRevisionTime(rev.createdAt)}</span>
                  {rev.status === "applied" && (
                    <div className="msg-revision-head-actions">
                      {props.onLocateRevision && (
                        <button
                          type="button"
                          className="msg-revision-locate-link"
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onLocateRevision?.(props.message.id, rev.id, 0);
                          }}
                        >
                          {drawerText(() => t("revision.drawer.locate"), zhCNEditor.revision.drawer.locate)}
                        </button>
                      )}
                      <button
                        type="button"
                        className="msg-revision-undo-link"
                        disabled={props.busy || revertingId === rev.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRevert(rev.id);
                        }}
                      >
                        {revertingId === rev.id
                          ? drawerText(() => t("revision.drawer.undoing"), zhCNEditor.revision.drawer.undoing)
                          : drawerText(() => t("revision.drawer.undo"), zhCNEditor.revision.drawer.undo)}
                      </button>
                    </div>
                  )}
                </div>

                {rev.userInstruction && (
                  <div className="msg-revision-instruction">「{rev.userInstruction}」</div>
                )}

                <div className="msg-revision-patches">
                  {rev.patches.map((patch, idx) => (
                    <div
                      key={idx}
                      className={`msg-revision-diff-row ${canLocate ? "locatable" : ""}`.trim()}
                      onClick={
                        canLocate
                          ? (e) => {
                              e.stopPropagation();
                              props.onLocateRevision?.(props.message.id, rev.id, idx);
                            }
                          : undefined
                      }
                    >
                      <span className="msg-revision-old">{patch.originalText}</span>
                      <span className="msg-revision-arrow" aria-hidden="true">→</span>
                      <span className="msg-revision-new">{patch.revisedText}</span>
                    </div>
                  ))}
                </div>

                {rev.assistantNote && (
                  <div className="msg-revision-note">{rev.assistantNote}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function MessageRevisionOverlay(props: {
  channelId: string;
  channelCreatedAt: string;
  messages: MessageRecord[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  inspectedRevision: InspectedRevisionState | null;
  onCloseInspectedRevision: () => void;
  onSideChat: (message: MessageRecord, selectedText: string) => void;
  onQuoteSelection: (message: MessageRecord, selectedText: string) => void;
  onMoveQuestionToComposer: (message: MessageRecord, selectedText: string, question: string) => void;
  onMessageUpdated: (message: MessageRecord) => void;
  onRevertRevision: (messageId: string, revisionId: string) => Promise<void>;
  onNotify: (msg: string) => void;
}) {
  const { t } = useTranslation("editor");
  const [selectionAnchor, setSelectionAnchor] = useState<(SelectionAnchorInfo & { plainText: string }) | null>(null);
  const [copiedAnchor, setCopiedAnchor] = useState<typeof selectionAnchor>(null);
  const currentAnchorRef = useRef(selectionAnchor);
  currentAnchorRef.current = selectionAnchor;
  const copied = Boolean(selectionAnchor && selectionAnchor === copiedAnchor);
  const [hoveredRevision, setHoveredRevision] = useState<{
    messageId: string;
    revisionId: string;
    patchIndex: number;
    rect: DOMRect;
  } | null>(null);
  const [askDialog, setAskDialog] = useState<AskDialogState | null>(null);
  const [instruction, setInstruction] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState("");
  const [answerReply, setAnswerReply] = useState<string | null>(null);
  const [lastAskedInstruction, setLastAskedInstruction] = useState("");
  // The overlay is keyed by channel. Saved questions are stored as a per-channel
  // history list independent of an open selection so earlier questions stay accessible.
  const [askHistory, setAskHistory] = useState<PersistedAskHistory>(() =>
    loadAskHistory(props.channelId, props.channelCreatedAt)
  );
  const [activeAskId, setActiveAskId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const latestSavedAsk = askHistory.items[0] ?? null;
  const compact = askHistory.compact;
  const [reopened, setReopened] = useState(false);
  const [reverting, setReverting] = useState(false);
  const [quoteExpanded, setQuoteExpanded] = useState(false);
  const [quoteOverflow, setQuoteOverflow] = useState(false);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const askCardRef = useRef<HTMLDivElement>(null);
  const inspectCardRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const quoteBodyRef = useRef<HTMLDivElement>(null);

  const messageMap = useMemo(
    () => new Map(props.messages.map((m) => [m.id, m])),
    [props.messages]
  );
  const messageMapRef = useRef(messageMap);
  messageMapRef.current = messageMap;
  const askDialogRef = useRef(askDialog);
  askDialogRef.current = askDialog;
  const inspectedRevisionRef = useRef(props.inspectedRevision);
  inspectedRevisionRef.current = props.inspectedRevision;
  const onCloseInspectedRevisionRef = useRef(props.onCloseInspectedRevision);
  onCloseInspectedRevisionRef.current = props.onCloseInspectedRevision;

  // Keep the latest history in a ref so async callbacks never write stale snapshots.
  const askHistoryRef = useRef(askHistory);
  askHistoryRef.current = askHistory;

  const persistHistory = (
    next: PersistedAskHistory | ((prev: PersistedAskHistory) => PersistedAskHistory)
  ) => {
    const resolved = typeof next === "function" ? next(askHistoryRef.current) : next;
    askHistoryRef.current = resolved;
    setAskHistory(resolved);
    if (!saveAskHistory(props.channelId, props.channelCreatedAt, resolved)) {
      props.onNotify(
        resolved.items.length > 0
          ? t("revision.persist.saveFailed")
          : t("revision.persist.clearFailed")
      );
    }
  };

  const reopenAsk = (target?: PersistedAskSession | null) => {
    if (submitting) return;
    const item = target ?? latestSavedAsk;
    if (!item) return;
    props.onCloseInspectedRevision();
    setSelectionAnchor(null);
    setHoveredRevision(null);
    setHistoryOpen(false);
    setQuoteExpanded(false);
    setReopened(true);
    setActiveAskId(item.id || createAskSessionId());
    setAskDialog(item.dialog);
    const retry = item.answerReply === INLINE_ANSWER_RETRY;
    setAnswerReply(retry ? null : item.answerReply);
    setErrorText(retry ? INLINE_ANSWER_RETRY : "");
    setLastAskedInstruction(item.lastAskedInstruction);
    setInstruction(item.instruction || (retry ? item.lastAskedInstruction : ""));
  };

  // 监听已修订高亮片段的悬停预览（position: fixed，不受表格横向滚动容器裁剪）
  useEffect(() => {
    const container = props.scrollContainerRef.current;
    if (!container) return;

    const handleMouseOver = (e: MouseEvent) => {
      if (askDialogRef.current || inspectedRevisionRef.current) return;
      const target = e.target instanceof Element ? e.target : null;
      const mark = target?.closest<HTMLElement>(".msg-revision-mark[data-revision-id]");
      if (!mark || !container.contains(mark)) return;
      const msgRow = mark.closest<HTMLElement>("[data-msg-id]");
      const messageId = msgRow?.dataset.msgId;
      const revisionId = mark.dataset.revisionId;
      if (!messageId || !revisionId) return;
      const patchIndex = Number(mark.dataset.revisionPatch ?? 0) || 0;
      setHoveredRevision({
        messageId,
        revisionId,
        patchIndex,
        rect: mark.getBoundingClientRect(),
      });
    };

    const handleMouseOut = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const fromMark = target?.closest<HTMLElement>(".msg-revision-mark[data-revision-id]");
      if (!fromMark) return;
      const related = e.relatedTarget instanceof Element ? e.relatedTarget : null;
      if (related && fromMark.contains(related)) return;
      setHoveredRevision(null);
    };

    const handleScrollClear = () => setHoveredRevision(null);

    container.addEventListener("mouseover", handleMouseOver);
    container.addEventListener("mouseout", handleMouseOut);
    container.addEventListener("scroll", handleScrollClear, { passive: true });
    return () => {
      container.removeEventListener("mouseover", handleMouseOver);
      container.removeEventListener("mouseout", handleMouseOut);
      container.removeEventListener("scroll", handleScrollClear);
    };
  }, [props.scrollContainerRef]);

  // 监听聊天区域划词选区
  useEffect(() => {
    const container = props.scrollContainerRef.current;
    if (!container) return;

    const refreshSelection = () => {
      if (askDialogRef.current) return;
      const selection = window.getSelection();
      const anchor = extractSelectionAnchor(selection, container);
      if (!anchor) {
        setSelectionAnchor(null);
        return;
      }
      const msg = messageMapRef.current.get(anchor.messageId);
      if (!msg || msg.senderType === "system") {
        setSelectionAnchor(null);
        return;
      }
      if (selection) setSelectionAnchor({ ...anchor, plainText: selection.toString() });
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (toolbarRef.current?.contains(e.target as Node)) return;
      if (askCardRef.current?.contains(e.target as Node)) return;
      if (inspectCardRef.current?.contains(e.target as Node)) return;
      refreshSelection();
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectionAnchor(null);
        return;
      }
      if (e.shiftKey) requestAnimationFrame(refreshSelection);
    };

    const handleScroll = () => {
      setSelectionAnchor(null);
    };

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (toolbarRef.current?.contains(target)) return;
      if (askCardRef.current?.contains(target)) return;
      if (inspectCardRef.current?.contains(target)) return;
      setSelectionAnchor(null);
      if (inspectedRevisionRef.current) {
        onCloseInspectedRevisionRef.current();
      }
    };

    container.addEventListener("mouseup", handleMouseUp);
    container.addEventListener("scroll", handleScroll, { passive: true });
    document.addEventListener("keyup", handleKeyUp);
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      container.removeEventListener("mouseup", handleMouseUp);
      container.removeEventListener("scroll", handleScroll);
      document.removeEventListener("keyup", handleKeyUp);
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [props.scrollContainerRef]);

  useEffect(() => {
    if (askDialog) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [askDialog]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => {
      setSelectionAnchor((current) => current === copiedAnchor ? null : current);
      setCopiedAnchor(null);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [copied, copiedAnchor]);

  const closeAskDialog = () => {
    setAskDialog(null);
    setActiveAskId(null);
    setHistoryOpen(false);
    setErrorText("");
    setAnswerReply(null);
    setLastAskedInstruction("");
    setInstruction("");
    setReopened(false);
  };

  const collapseAskDialog = () => {
    if (!askDialog) return;
    const id = activeAskId || createAskSessionId();
    if (answerReply || lastAskedInstruction || instruction.trim()) {
      persistHistory((prev) => ({
        items: upsertAskHistoryItem(prev.items, {
          id,
          dialog: askDialog,
          answerReply,
          lastAskedInstruction,
          instruction,
        }),
        compact: false,
      }));
    } else if (reopened && activeAskId) {
      persistHistory((prev) => ({
        items: removeAskHistoryItem(prev.items, activeAskId),
        compact: prev.compact,
      }));
    }
    closeAskDialog();
  };

  // 全局 Esc 收起/关闭弹窗
  useEffect(() => {
    if (!askDialog && !props.inspectedRevision) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (askDialog && !submitting) {
        collapseAskDialog();
      } else if (props.inspectedRevision) {
        props.onCloseInspectedRevision();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    askDialog,
    activeAskId,
    askHistory,
    reopened,
    submitting,
    answerReply,
    lastAskedInstruction,
    instruction,
    props.channelId,
    props.inspectedRevision,
    props.onCloseInspectedRevision,
  ]);

  const handleQuoteClick = () => {
    if (!selectionAnchor) return;
    const msg = messageMap.get(selectionAnchor.messageId);
    if (!msg) return;
    props.onQuoteSelection(msg, selectionAnchor.selectedText);
    window.getSelection()?.removeAllRanges();
    setSelectionAnchor(null);
  };

  const handleCopyClick = async (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!selectionAnchor?.plainText || copied) return;
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(selectionAnchor.plainText);
      if (button.isConnected && currentAnchorRef.current === selectionAnchor) {
        setCopiedAnchor(selectionAnchor);
      }
    } catch {
      if (button.isConnected && currentAnchorRef.current === selectionAnchor) {
        props.onNotify(t("revision.toolbar.copyFailed"));
      }
    }
  };

  const openAskForSelection = () => {
    if (!selectionAnchor) return;
    props.onCloseInspectedRevision();
    setReopened(false);
    setHistoryOpen(false);
    setQuoteExpanded(false);
    setActiveAskId(createAskSessionId());
    setAskDialog({
      messageId: selectionAnchor.messageId,
      selectedText: selectionAnchor.selectedText,
      prefixContext: selectionAnchor.prefixContext,
      suffixContext: selectionAnchor.suffixContext,
      rect: {
        top: selectionAnchor.rect.top,
        bottom: selectionAnchor.rect.bottom,
        left: selectionAnchor.rect.left,
        width: selectionAnchor.rect.width,
      },
    });
    setInstruction("");
    setErrorText("");
    setAnswerReply(null);
    setLastAskedInstruction("");
    window.getSelection()?.removeAllRanges();
    setSelectionAnchor(null);
  };

  const submitRevision = async (overrideInstruction?: string) => {
    if (!askDialog || submitting) return;
    const text = (overrideInstruction ?? instruction).trim();
    if (!text) return;
    setSubmitting(true);
    setErrorText("");
    try {
      const result: ReviseMessageResult = await api.reviseMessage(
        props.channelId,
        askDialog.messageId,
        {
          selectedText: askDialog.selectedText,
          prefixContext: askDialog.prefixContext,
          suffixContext: askDialog.suffixContext,
          instruction: text,
        }
      );
      props.onMessageUpdated(result.message);
      if (result.mode === "revise") {
        if (activeAskId) {
          persistHistory((prev) =>
            prev.items.some((item) => item.id === activeAskId)
              ? {
                  items: removeAskHistoryItem(prev.items, activeAskId),
                  compact: prev.compact,
                }
              : prev
          );
        }
        closeAskDialog();
        props.onNotify(result.reply || t("revision.notify.revised"));
      } else {
        const reply = unwrapInlineAnswer(result.reply) ?? result.reply;
        if (reply === INLINE_ANSWER_RETRY) {
          setErrorText(reply);
          return;
        }
        const id = activeAskId || createAskSessionId();
        setActiveAskId(id);
        setAnswerReply(reply);
        setLastAskedInstruction(text);
        setInstruction("");
        const submittedDialog = askDialog;
        persistHistory((prev) => ({
          items: upsertAskHistoryItem(prev.items, {
            id,
            dialog: submittedDialog,
            answerReply: reply,
            lastAskedInstruction: text,
            instruction: "",
          }),
          compact: false,
        }));
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const inspectedData = useMemo<{
    message: MessageRecord;
    revision: MessageRevisionRecord;
  } | null>(() => {
    if (!props.inspectedRevision) return null;
    const message = messageMap.get(props.inspectedRevision.messageId);
    const revision = message?.revisions?.find(
      (r) => r.id === props.inspectedRevision?.revisionId
    );
    if (!message || !revision) return null;
    return { message, revision };
  }, [props.inspectedRevision, messageMap]);

  const hoveredData = useMemo(() => {
    if (!hoveredRevision || askDialog || props.inspectedRevision || selectionAnchor) return null;
    const msg = messageMap.get(hoveredRevision.messageId);
    const rev = msg?.revisions?.find((r) => r.id === hoveredRevision.revisionId);
    if (!rev) return null;
    const patch = rev.patches[hoveredRevision.patchIndex] ?? rev.patches[0];
    if (!patch) return null;
    return {
      originalText: patch.originalText,
      rect: hoveredRevision.rect,
    };
  }, [hoveredRevision, askDialog, props.inspectedRevision, selectionAnchor, messageMap]);

  const hoverTipPos = hoveredData
    ? clampPopoverPosition(hoveredData.rect, 280, 34, true)
    : null;

  const selected = selectionAnchor && messageMap.get(selectionAnchor.messageId);
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selectionAnchor) return;
    const position = () => {
      const { top, left } = clampPopoverPosition(selectionAnchor.rect, toolbar.offsetWidth, toolbar.offsetHeight, true);
      toolbar.style.top = top + "px";
      toolbar.style.left = left + "px";
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(toolbar);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [selectionAnchor]);

  const [askHeight, setAskHeight] = useState(210);
  useLayoutEffect(() => {
    setQuoteExpanded(false);
  }, [askDialog?.messageId, askDialog?.selectedText]);


  useLayoutEffect(() => {
    const el = quoteBodyRef.current;
    if (!el || !askDialog) {
      setQuoteOverflow(false);
      return;
    }
    if (!quoteExpanded) {
      setQuoteOverflow(el.scrollHeight > el.clientHeight + 2);
    }
  }, [askDialog, quoteExpanded]);

  useLayoutEffect(() => {
    if (askCardRef.current) {
      setAskHeight(askCardRef.current.offsetHeight);
    }
  }, [askDialog, answerReply, errorText, quoteExpanded, historyOpen]);

  const showHistoryToggle =
    askHistory.items.length > 1 ||
    (askHistory.items.length === 1 && askHistory.items[0].id !== activeAskId);

  const deleteHistoryItem = (id: string) => {
    if (submitting) return;
    const nextItems = removeAskHistoryItem(askHistoryRef.current.items, id);
    persistHistory((prev) => ({
      items: removeAskHistoryItem(prev.items, id),
      compact: prev.compact,
    }));
    if (activeAskId === id) {
      if (nextItems.length > 0 && reopened) {
        reopenAsk(nextItems[0]);
      } else {
        closeAskDialog();
      }
    }
  };

  const askPos = askDialog && !reopened
    ? clampPopoverPosition(askDialog.rect, 400, askHeight, false)
    : null;

  const inspectPos =
    inspectedData && props.inspectedRevision
      ? clampPopoverPosition(props.inspectedRevision.rect, 356, 220, false)
      : null;

  return (
    <>
      {hoveredData && hoverTipPos && (
        <div
          className="msg-revision-hover-tip"
          style={{ top: hoverTipPos.top, left: hoverTipPos.left }}
          role="tooltip"
        >
          <span className="msg-revision-hover-dot" aria-hidden="true" />
          <span className="msg-revision-hover-label">{t("revision.hover.label")}</span>
          <span className="msg-revision-hover-sep" aria-hidden="true">·</span>
          <span className="msg-revision-hover-old" title={hoveredData.originalText}>
            {t("revision.hover.originalPrefix", { text: hoveredData.originalText })}
          </span>
          <span className="msg-revision-hover-hint">{t("revision.hover.hint")}</span>
        </div>
      )}

      {selectionAnchor && !askDialog && (
        <div
          ref={toolbarRef}
          className="msg-selection-toolbar"
          role="toolbar"
          aria-label={t("revision.toolbar.aria")}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="msg-selection-btn"
            title={t("revision.toolbar.copyTitle")}
            aria-label={copied ? t("revision.toolbar.copied") : t("revision.toolbar.copy")}
            onClick={handleCopyClick}
          >
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            <span>{copied ? t("revision.toolbar.copied") : t("revision.toolbar.copy")}</span>
          </button>
          <button
            type="button"
            className="msg-selection-btn"
            onClick={handleQuoteClick}
            title={t("revision.toolbar.quoteTitle")}
          >
            <IconReply size={13} />
            <span>{t("revision.toolbar.quote")}</span>
          </button>
          <button type="button" className="msg-selection-btn" title={t("revision.toolbar.sideChatTitle")} onClick={() => {
            if (selected) props.onSideChat(selected, selectionAnchor.selectedText);
            window.getSelection()?.removeAllRanges();
            setSelectionAnchor(null);
          }}><IconChat size={13} />{t("revision.toolbar.sideChat")}</button>
          {selected?.senderType === "bot" && selected.status === "done" && <>
            <span className="msg-selection-divider" aria-hidden="true" />
            <button
              type="button"
              className="msg-selection-btn primary"
              disabled={props.disabled}
              onClick={openAskForSelection}
              title={props.disabled ? t("revision.toolbar.askDisabledTitle") : t("revision.toolbar.askTitle")}
            >
              <IconChat size={13} />
              <span>{t("revision.toolbar.ask")}</span>
            </button>
          </>}
        </div>
      )}

      {!askDialog && latestSavedAsk && (
        <div
          className={`msg-ask-collapsed${compact ? " compact" : ""}`}
          role="group"
          aria-label={t("revision.collapsed.aria")}
        >
          <button
            type="button"
            className="msg-ask-collapsed-main"
            title={
              askHistory.items.length > 1
                ? t("revision.collapsed.viewHistory", { count: askHistory.items.length })
                : latestSavedAsk.answerReply
                  ? t("revision.collapsed.viewLast")
                  : t("revision.collapsed.continueLast")
            }
            aria-label={
              askHistory.items.length > 1
                ? t("revision.collapsed.viewHistory", { count: askHistory.items.length })
                : latestSavedAsk.answerReply
                  ? t("revision.collapsed.viewLast")
                  : t("revision.collapsed.continueLast")
            }
            onClick={() => reopenAsk(latestSavedAsk)}
          >
            <IconChat size={13} />
            {compact && askHistory.items.length > 1 && (
              <span className="msg-ask-collapsed-badge">{askHistory.items.length}</span>
            )}
            {!compact && <>
              <span className="msg-ask-collapsed-title">
                {askHistory.items.length > 1
                  ? t("revision.collapsed.historyTitle")
                  : latestSavedAsk.answerReply
                    ? t("revision.collapsed.viewLast")
                    : t("revision.collapsed.continueLast")}
              </span>
              {askHistory.items.length > 1 && (
                <span className="msg-ask-collapsed-count">{askHistory.items.length}</span>
              )}
              <span className="msg-ask-collapsed-quote">
                {latestSavedAsk.lastAskedInstruction ||
                  latestSavedAsk.instruction ||
                  formatQuotePreviewLine(latestSavedAsk.dialog.selectedText, 48)}
              </span>
            </>}
          </button>
          {!compact && <button
            type="button"
            className="icon-btn"
            title={t("revision.collapsed.compactTitle")}
            aria-label={t("revision.collapsed.compactTitle")}
            onClick={() => persistHistory({ items: askHistory.items, compact: true })}
          >
            <IconClose size={12} />
          </button>}
        </div>
      )}

      {askDialog && (
        <div
          ref={askCardRef}
          className={`msg-ask-popover${reopened ? " reopened" : ""}`}
          style={askPos ?? undefined}
          role="dialog"
          aria-label={t("revision.ask.dialogAria")}
        >
          <div className="msg-ask-head">
            <div className="msg-ask-head-left">
              <span className="msg-ask-head-title">
                <IconChat size={13} />
                <span>{t("revision.ask.title")}</span>
              </span>
              {showHistoryToggle && (
                <button
                  type="button"
                  className={`msg-ask-history-btn${historyOpen ? " open" : ""}`}
                  aria-expanded={historyOpen}
                  disabled={submitting}
                  title={t("revision.ask.historyBtnTitle")}
                  onClick={() => setHistoryOpen((v) => !v)}
                >
                  <span>{t("revision.ask.historyBtn", { count: askHistory.items.length })}</span>
                  {historyOpen ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
                </button>
              )}
            </div>
            <div className="msg-ask-head-actions">
              {(reopened || answerReply) && (
                <button type="button" className="icon-btn" disabled={submitting}
                  title={t("revision.ask.deleteCurrent")} aria-label={t("revision.ask.deleteCurrent")}
                  onClick={() => {
                    if (activeAskId) deleteHistoryItem(activeAskId);
                    else closeAskDialog();
                  }}>
                  <IconTrash size={13} />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                title={t("revision.ask.closeKeepTitle")}
                aria-label={t("revision.ask.closeAria")}
                disabled={submitting}
                onClick={collapseAskDialog}
              >
                <IconClose size={13} />
              </button>
            </div>
          </div>

          {historyOpen && askHistory.items.length > 0 && (
            <div className="msg-ask-history-panel" role="listbox" aria-label={t("revision.ask.historyListAria")}>
              <div className="msg-ask-history-head">
                <span>{t("revision.ask.savedCount", { count: askHistory.items.length })}</span>
                {askHistory.items.length > 1 && (
                  <button
                    type="button"
                    className="msg-ask-history-clear"
                    disabled={submitting}
                    onClick={() => {
                      if (submitting) return;
                      persistHistory({ items: [], compact: false });
                      closeAskDialog();
                    }}
                  >
                    {t("revision.ask.clearAll")}
                  </button>
                )}
              </div>
              <div className="msg-ask-history-list">
                {askHistory.items.map((item, idx) => {
                  const itemId = item.id || `item_${idx}`;
                  const active = itemId === activeAskId;
                  const title =
                    item.lastAskedInstruction ||
                    item.instruction ||
                    formatQuotePreviewLine(item.dialog.selectedText, 42) ||
                    t("revision.ask.untitled");
                  const quotePreview = formatQuotePreviewLine(item.dialog.selectedText, 64);
                  return (
                    <div
                      key={itemId}
                      className={`msg-ask-history-row${active ? " active" : ""}`}
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        className="msg-ask-history-item"
                        disabled={submitting}
                        onClick={() => reopenAsk(item)}
                      >
                        <span className="msg-ask-history-q">{title}</span>
                        {quotePreview && (
                          <span className="msg-ask-history-quote">{quotePreview}</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="msg-ask-history-del"
                        aria-label={t("revision.ask.deleteItem")}
                        title={t("revision.ask.deleteItem")}
                        disabled={submitting}
                        onClick={() => deleteHistoryItem(itemId)}
                      >
                        <IconClose size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className={`msg-ask-quote-card${quoteExpanded ? " expanded" : ""}`}>
            <div className="msg-ask-quote-bar">
              <span className="msg-ask-quote-label">{t("revision.ask.selectedSnippet")}</span>
              {quoteOverflow && (
                <button
                  type="button"
                  className="msg-ask-quote-toggle"
                  onClick={() => setQuoteExpanded((v) => !v)}
                >
                  {quoteExpanded ? t("revision.ask.collapse") : t("revision.ask.expandAll")}
                  {quoteExpanded ? <IconChevronUp size={12} /> : <IconChevronDown size={12} />}
                </button>
              )}
            </div>
            <div
              ref={quoteBodyRef}
              className={`msg-ask-quote-body${!quoteExpanded && quoteOverflow ? " clamped" : ""}`}
            >
              <MarkdownContent
                content={askDialog.selectedText}
                preserveLineBreaks
                className="msg-ask-quote-md"
              />
            </div>
          </div>

          {answerReply && (
            <div className="msg-ask-answer">
              <div className="msg-ask-answer-scroll">
                <MarkdownContent content={answerReply} className="msg-ask-answer-md" />
              </div>
              <div className="msg-ask-answer-actions">
                <button
                  type="button"
                  className="btn xs"
                  disabled={submitting}
                  onClick={() =>
                    void submitRevision(
                      t("revision.ask.applyRevisionPrompt", { reply: answerReply })
                    )
                  }
                >
                  {t("revision.ask.applyRevisionBtn")}
                </button>
                <button
                  type="button"
                  className="btn xs"
                  disabled={submitting}
                  onClick={() => {
                    const msg = messageMap.get(askDialog.messageId);
                    if (msg) {
                      props.onMoveQuestionToComposer(
                        msg,
                        askDialog.selectedText,
                        lastAskedInstruction
                      );
                    }
                    collapseAskDialog();
                  }}
                >
                  {t("revision.ask.moveToMain")}
                </button>
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="msg-ask-input"
            rows={2}
            value={instruction}
            disabled={submitting}
            placeholder={t("revision.ask.placeholder")}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submitRevision();
              }
            }}
          />

          {errorText && <div className="msg-ask-error">{errorText}</div>}

          <div className="msg-ask-foot">
            <span className="msg-ask-hint">
              {t("revision.ask.hint")}
            </span>
            <button
              type="button"
              className="btn primary xs"
              disabled={submitting || !instruction.trim()}
              onClick={() => void submitRevision()}
            >
              {submitting ? t("revision.ask.sending") : t("revision.ask.send")}
            </button>
          </div>
        </div>
      )}

      {inspectedData && inspectPos && (
        <div
          ref={inspectCardRef}
          className="msg-inspect-popover"
          style={{ top: inspectPos.top, left: inspectPos.left }}
          role="dialog"
          aria-label={t("revision.inspect.dialogAria")}
        >
          <div className="msg-inspect-head">
            <span className="msg-inspect-title">
              <IconEdit size={12} /> {t("revision.inspect.title")}
            </span>
            <span className="msg-inspect-time">
              {formatRevisionTime(inspectedData.revision.createdAt)}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={t("revision.inspect.close")}
              aria-label={t("revision.inspect.closeAria")}
              onClick={props.onCloseInspectedRevision}
            >
              <IconClose size={12} />
            </button>
          </div>

          <div className="msg-inspect-diffs">
            {inspectedData.revision.patches.map((patch, idx) => (
              <div key={idx} className="msg-inspect-diff-block">
                <div className="msg-revision-old">{patch.originalText}</div>
                <div className="msg-revision-new">{patch.revisedText}</div>
              </div>
            ))}
          </div>

          {inspectedData.revision.userInstruction && (
            <div className="msg-inspect-meta">
              <span className="msg-inspect-meta-label">{t("revision.inspect.instructionLabel")}</span>
              <span>{inspectedData.revision.userInstruction}</span>
            </div>
          )}

          {inspectedData.revision.assistantNote && (
            <div className="msg-inspect-note">{inspectedData.revision.assistantNote}</div>
          )}

          <div className="msg-inspect-actions">
            <button
              type="button"
              className="btn xs"
              disabled={props.disabled || reverting}
              onClick={() => {
                const firstPatch = inspectedData.revision.patches[0];
                const rect = props.inspectedRevision!.rect;
                props.onCloseInspectedRevision();
                setReopened(false);
                setHistoryOpen(false);
                setActiveAskId(createAskSessionId());
                setLastAskedInstruction("");
                setAskDialog({
                  messageId: inspectedData.message.id,
                  selectedText: firstPatch?.revisedText || inspectedData.revision.selectedText,
                  prefixContext: firstPatch?.prefixContext || "",
                  suffixContext: firstPatch?.suffixContext || "",
                  rect: {
                    top: rect.top,
                    bottom: rect.bottom,
                    left: rect.left,
                    width: rect.width,
                  },
                });
                setInstruction("");
                setErrorText("");
                setAnswerReply(null);
              }}
            >
              {t("revision.inspect.continueEdit")}
            </button>
            {inspectedData.revision.status === "applied" && (
              <button
                type="button"
                className="btn danger xs"
                disabled={props.disabled || reverting}
                onClick={async () => {
                  setReverting(true);
                  try {
                    await props.onRevertRevision(
                      inspectedData.message.id,
                      inspectedData.revision.id
                    );
                    props.onCloseInspectedRevision();
                  } finally {
                    setReverting(false);
                  }
                }}
              >
                {reverting ? t("revision.inspect.undoing") : t("revision.inspect.undoEdit")}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
