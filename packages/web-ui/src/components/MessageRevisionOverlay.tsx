import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  MessageRecord,
  MessageRevisionRecord,
  ReviseMessageResult,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconChat,
  IconChevronDown,
  IconChevronUp,
  IconClose,
  IconEdit,
  IconReply,
} from "../icons.js";
import {
  extractSelectionAnchor,
  type SelectionAnchorInfo,
} from "./revision-highlight.js";
import { MarkdownContent } from "./MarkdownContent.js";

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
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
  const revisions = props.message.revisions ?? [];
  const [open, setOpen] = useState(false);
  const [revertingId, setRevertingId] = useState<string | null>(null);

  if (revisions.length === 0) return null;

  const appliedCount = revisions.filter((r) => r.status === "applied").length;
  const triggerLabel =
    appliedCount > 0
      ? `已修订 ${appliedCount} 处`
      : `修订记录 · 已撤销 (${revisions.length})`;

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
        <div className="msg-revision-timeline" role="region" aria-label="原位修订记录">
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
                title={canLocate ? "点击跳转到原文对应位置" : undefined}
              >
                <div className="msg-revision-item-head">
                  <span className={`msg-revision-status ${rev.status}`}>
                    {rev.status === "applied" ? "已生效" : "已撤销"}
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
                          定位原文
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
                        {revertingId === rev.id ? "撤销中…" : "撤销"}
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

interface AskDialogState {
  messageId: string;
  selectedText: string;
  prefixContext: string;
  suffixContext: string;
  rect: { top: number; bottom: number; left: number; width: number };
}

interface PersistedAskSession {
  dialog: AskDialogState;
  answerReply: string | null;
  lastAskedInstruction: string;
  instruction: string;
}

const ASK_SESSION_STORAGE_PREFIX = "haoagent:ask-popover:";

function loadAskSession(channelId: string): PersistedAskSession | null {
  try {
    const raw = window.sessionStorage.getItem(ASK_SESSION_STORAGE_PREFIX + channelId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAskSession> | null;
    const dialog = parsed?.dialog;
    if (
      !dialog ||
      typeof dialog.messageId !== "string" ||
      typeof dialog.selectedText !== "string" ||
      !dialog.rect ||
      typeof dialog.rect.top !== "number" ||
      typeof dialog.rect.left !== "number"
    ) {
      return null;
    }
    return {
      dialog,
      answerReply: typeof parsed?.answerReply === "string" ? parsed.answerReply : null,
      lastAskedInstruction:
        typeof parsed?.lastAskedInstruction === "string" ? parsed.lastAskedInstruction : "",
      instruction: typeof parsed?.instruction === "string" ? parsed.instruction : "",
    };
  } catch {
    return null;
  }
}

function saveAskSession(channelId: string, session: PersistedAskSession | null): void {
  try {
    const key = ASK_SESSION_STORAGE_PREFIX + channelId;
    if (session) window.sessionStorage.setItem(key, JSON.stringify(session));
    else window.sessionStorage.removeItem(key);
  } catch {
    // 忽略隐私模式或存储配额异常，弹窗仍可在当前页面内收起/恢复
  }
}

export function MessageRevisionOverlay(props: {
  channelId: string;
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
  const [selectionAnchor, setSelectionAnchor] = useState<SelectionAnchorInfo | null>(null);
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
  const [askCollapsed, setAskCollapsed] = useState(false);
  const [reverting, setReverting] = useState(false);

  const toolbarRef = useRef<HTMLDivElement>(null);
  const askCardRef = useRef<HTMLDivElement>(null);
  const inspectCardRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const messageMap = useMemo(
    () => new Map(props.messages.map((m) => [m.id, m])),
    [props.messages]
  );

  // 切换频道时清理浮窗，并恢复该会话上次收起/未关闭的局部提问
  useEffect(() => {
    setSelectionAnchor(null);
    setHoveredRevision(null);
    setAskDialog(null);
    setInstruction("");
    setErrorText("");
    setAnswerReply(null);
    setLastAskedInstruction("");
    setAskCollapsed(false);
    const saved = loadAskSession(props.channelId);
    if (saved) {
      setAskDialog(saved.dialog);
      setAnswerReply(saved.answerReply);
      setLastAskedInstruction(saved.lastAskedInstruction);
      setInstruction(saved.instruction);
      setAskCollapsed(true);
    }
  }, [props.channelId]);

  // 监听已修订高亮片段的悬停预览（position: fixed，不受表格横向滚动容器裁剪）
  useEffect(() => {
    const container = props.scrollContainerRef.current;
    if (!container) return;

    const handleMouseOver = (e: MouseEvent) => {
      if (askDialog || props.inspectedRevision) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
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
      const target = e.target instanceof HTMLElement ? e.target : null;
      const fromMark = target?.closest<HTMLElement>(".msg-revision-mark[data-revision-id]");
      if (!fromMark) return;
      const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null;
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
  }, [props.scrollContainerRef, askDialog, props.inspectedRevision]);

  // 监听聊天区域划词选区
  useEffect(() => {
    const container = props.scrollContainerRef.current;
    if (!container) return;

    const refreshSelection = () => {
      if (askDialog) return;
      const anchor = extractSelectionAnchor(window.getSelection(), container);
      if (!anchor) {
        setSelectionAnchor(null);
        return;
      }
      const msg = messageMap.get(anchor.messageId);
      if (!msg || msg.senderType === "system") {
        setSelectionAnchor(null);
        return;
      }
      setSelectionAnchor(anchor);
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
      if (props.inspectedRevision) {
        props.onCloseInspectedRevision();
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
  }, [props.scrollContainerRef, messageMap, askDialog, props.inspectedRevision, props.onCloseInspectedRevision]);

  useEffect(() => {
    if (askDialog) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [askDialog]);

  const discardAskDialog = () => {
    saveAskSession(props.channelId, null);
    setAskDialog(null);
    setErrorText("");
    setAnswerReply(null);
    setLastAskedInstruction("");
    setInstruction("");
    setAskCollapsed(false);
  };

  const collapseAskDialog = () => {
    if (!askDialog) return;
    if (answerReply || lastAskedInstruction || instruction.trim()) {
      saveAskSession(props.channelId, { dialog: askDialog, answerReply, lastAskedInstruction, instruction });
      setAskCollapsed(true);
      return;
    }
    discardAskDialog();
  };

  // 全局 Esc 收起/关闭弹窗
  useEffect(() => {
    if (!askDialog && !props.inspectedRevision) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (askDialog && !submitting) {
        if (askCollapsed) return;
        collapseAskDialog();
      } else if (props.inspectedRevision) {
        props.onCloseInspectedRevision();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    askDialog,
    askCollapsed,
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

  const openAskForSelection = () => {
    if (!selectionAnchor) return;
    props.onCloseInspectedRevision();
    setAskCollapsed(false);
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
        discardAskDialog();
        props.onNotify(result.reply || "已完成原位修订");
      } else {
        setAnswerReply(result.reply);
        setLastAskedInstruction(text);
        setInstruction("");
        setAskCollapsed(false);
        saveAskSession(props.channelId, {
          dialog: askDialog,
          answerReply: result.reply,
          lastAskedInstruction: text,
          instruction: "",
        });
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
  const toolbarPos = selectionAnchor
    ? clampPopoverPosition(selectionAnchor.rect, 216, 34, true)
    : null;

  const [askHeight, setAskHeight] = useState(210);
  useLayoutEffect(() => {
    if (askCardRef.current) {
      setAskHeight(askCardRef.current.offsetHeight);
    }
  }, [askDialog, askCollapsed, answerReply, errorText]);

  const askPos = askDialog
    ? clampPopoverPosition(askDialog.rect, 380, askHeight, false)
    : null;
  const collapsedAskPos = askDialog
    ? clampPopoverPosition(askDialog.rect, 300, 36, false)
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
          <span className="msg-revision-hover-label">已修订</span>
          <span className="msg-revision-hover-sep" aria-hidden="true">·</span>
          <span className="msg-revision-hover-old" title={hoveredData.originalText}>
            原：{hoveredData.originalText}
          </span>
          <span className="msg-revision-hover-hint">点击对比</span>
        </div>
      )}

      {selectionAnchor && toolbarPos && !askDialog && (
        <div
          ref={toolbarRef}
          className="msg-selection-toolbar"
          style={{ top: toolbarPos.top, left: toolbarPos.left }}
          role="toolbar"
          aria-label="划词操作"
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="msg-selection-btn"
            onClick={handleQuoteClick}
            title="将选中内容引用到输入框"
          >
            <IconReply size={13} />
            <span>引用</span>
          </button>
          <button type="button" className="msg-selection-btn" title="在只读旁聊中追问" onClick={() => {
            if (selected) props.onSideChat(selected, selectionAnchor.selectedText);
            window.getSelection()?.removeAllRanges();
            setSelectionAnchor(null);
          }}><IconChat size={13} />旁聊</button>
          {selected?.senderType === "bot" && selected.status === "done" && <>
            <span className="msg-selection-divider" aria-hidden="true" />
            <button
              type="button"
              className="msg-selection-btn primary"
              disabled={props.disabled}
              onClick={openAskForSelection}
              title={props.disabled ? "当前会话运行中，请稍候" : "针对选中内容提问或原位修改"}
            >
              <IconChat size={13} />
              <span>提问</span>
            </button>
          </>}
        </div>
      )}

      {askDialog && askCollapsed && collapsedAskPos && (
        <div
          className="msg-ask-collapsed"
          style={{ top: collapsedAskPos.top, left: collapsedAskPos.left }}
          role="dialog"
          aria-label="已收起的局部提问"
        >
          <button
            type="button"
            className="msg-ask-collapsed-main"
            title="展开局部提问弹窗"
            onClick={() => setAskCollapsed(false)}
          >
            <IconChat size={13} />
            <span className="msg-ask-collapsed-title">
              {answerReply ? "查看上次提问" : "继续上次提问"}
            </span>
            <span className="msg-ask-collapsed-quote">{askDialog.selectedText}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title="丢弃本次提问"
            aria-label="丢弃本次提问"
            onClick={discardAskDialog}
          >
            <IconClose size={12} />
          </button>
        </div>
      )}

      {askDialog && !askCollapsed && askPos && (
        <div
          ref={askCardRef}
          className="msg-ask-popover"
          style={{ top: askPos.top, left: askPos.left }}
          role="dialog"
          aria-label="局部提问或原位修订"
        >
          <div className="msg-ask-head">
            <div className="msg-ask-quote" title={askDialog.selectedText}>
              <span className="msg-ask-quote-label">选中片段</span>
              <span className="msg-ask-quote-text">{askDialog.selectedText}</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              title="关闭（保留本次问答，可随时重新打开）"
              aria-label="关闭弹窗"
              disabled={submitting}
              onClick={collapseAskDialog}
            >
              <IconClose size={13} />
            </button>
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
                      `请直接按你刚才的说明，把选中片段做最小化的原位修订：${answerReply}`
                    )
                  }
                >
                  按此修订原文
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
                    discardAskDialog();
                  }}
                >
                  转入主对话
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
            placeholder='输入修改意见或追问，例如：我希望的是"会话 → hook记录"'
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
              修改意见将原位更新并同步后续上下文 · Enter 发送
            </span>
            <button
              type="button"
              className="btn primary xs"
              disabled={submitting || !instruction.trim()}
              onClick={() => void submitRevision()}
            >
              {submitting ? "处理中…" : "发送"}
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
          aria-label="原位修订对比"
        >
          <div className="msg-inspect-head">
            <span className="msg-inspect-title">
              <IconEdit size={12} /> 已原位修订
            </span>
            <span className="msg-inspect-time">
              {formatRevisionTime(inspectedData.revision.createdAt)}
            </span>
            <button
              type="button"
              className="icon-btn"
              title="关闭"
              aria-label="关闭对比"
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
              <span className="msg-inspect-meta-label">修订意见：</span>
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
                setAskCollapsed(false);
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
              继续修改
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
                {reverting ? "撤销中…" : "撤销修改"}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
