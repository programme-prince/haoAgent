import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { applyChatSearchHighlights, computeSearchMatches, isFindShortcut, shouldYieldFindShortcut, type ChatSearchMatch } from "./chat-search.js";

const MODAL = '[aria-modal="true"], .modal-backdrop';

export function useChatSearch({
  visibleChatId,
  loadedChannelId,
  scrollRef,
  onLocate,
}: {
  visibleChatId: string;
  loadedChannelId: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  onLocate: (match: ChatSearchMatch) => (() => void) | undefined;
}) {
  const [search, setSearch] = useState<{ channelId: string; query: string; focusNonce: number } | null>(null);
  const [position, setPosition] = useState({ current: 0, total: 0 });
  const open = Boolean(search && search.channelId === visibleChatId);
  const query = open ? search?.query ?? "" : "";
  const matches = useRef<ChatSearchMatch[]>([]);
  const index = useRef(-1);
  const clear = useRef<(() => void) | undefined>(undefined);
  const cancelScroll = useRef<(() => void) | undefined>(undefined);
  const previousFocus = useRef<HTMLElement | null>(null);
  const locate = useRef(onLocate);
  locate.current = onLocate;

  const activate = useCallback((nextIndex: number, shouldLocate: boolean) => {
    index.current = nextIndex;
    const active = matches.current[nextIndex];
    clear.current?.();
    clear.current = applyChatSearchHighlights(matches.current, active);
    const total = matches.current.length;
    setPosition((old) => old.current === nextIndex + 1 && old.total === total
      ? old
      : { current: nextIndex + 1, total });
    if (active && shouldLocate) {
      cancelScroll.current?.();
      cancelScroll.current = locate.current(active);
    }
  }, []);

  const close = useCallback((restoreFocus = true) => {
    const focus = previousFocus.current;
    previousFocus.current = null;
    setSearch(null);
    if (restoreFocus && focus?.isConnected) focus.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) close(false);
  }, [visibleChatId, open, close]);

  useEffect(() => {
    if (!visibleChatId) return;
    const onFind = (event: KeyboardEvent) => {
      if (!isFindShortcut(event) || event.defaultPrevented || event.isComposing ||
          shouldYieldFindShortcut(event.target) || document.querySelector(MODAL)) return;
      event.preventDefault();
      if (event.repeat) return;
      if (!open) {
        previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      const selection = window.getSelection();
      const chat = scrollRef.current;
      const insideChat = selection?.anchorNode && selection.focusNode &&
        chat?.contains(selection.anchorNode) && chat.contains(selection.focusNode);
      const prefill = insideChat ? selection.toString().trim() : "";
      setSearch((old) => old?.channelId === visibleChatId
        ? { ...old, focusNonce: old.focusNonce + 1 }
        : { channelId: visibleChatId, query: prefill.length <= 200 ? prefill : "", focusNonce: 0 });
    };
    window.addEventListener("keydown", onFind, true);
    return () => window.removeEventListener("keydown", onFind, true);
  }, [visibleChatId, open, scrollRef]);

  useEffect(() => {
    if (!open) return;
    const onBlur = () => close(false);
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          shouldYieldFindShortcut(event.target) || document.querySelector(MODAL)) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onEscape);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    const chat = scrollRef.current;
    if (!open || loadedChannelId !== visibleChatId || !chat || !query.trim()) {
      setPosition((old) => old.total ? { current: 0, total: 0 } : old);
      return;
    }

    const refresh = () => {
      const previous = matches.current;
      const old = previous[index.current];
      matches.current = computeSearchMatches(chat, query);
      let preserved = -1;
      if (old) {
        const oldRange = old.range;
        preserved = matches.current.findIndex(({ range }) => range.startContainer === oldRange.startContainer &&
          range.startOffset === oldRange.startOffset && range.endContainer === oldRange.endContainer &&
          range.endOffset === oldRange.endOffset);
        if (preserved < 0) {
          // Streaming Markdown may replace the text nodes for the active hit.
          const inSameMessage = ({ row }: ChatSearchMatch) => row.dataset.msgId === old.row.dataset.msgId;
          const oldOccurrence = previous.filter(inSameMessage).indexOf(old);
          const remaining = matches.current.filter(inSameMessage);
          if (remaining.length) {
            preserved = matches.current.indexOf(remaining[Math.min(oldOccurrence, remaining.length - 1)]);
          }
        }
      }
      const next = matches.current.length ? (preserved >= 0 ? preserved : 0) : -1;
      if (next < 0) cancelScroll.current?.();
      activate(next, preserved < 0);
    };

    refresh();
    let refreshTimer: number | undefined;
    const observer = new MutationObserver(() => {
      if (refreshTimer !== undefined) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        refresh();
      }, 32);
    });
    observer.observe(chat, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["open", "hidden"],
    });
    return () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      observer.disconnect();
      cancelScroll.current?.();
      cancelScroll.current = undefined;
      clear.current?.();
      clear.current = undefined;
      matches.current = [];
      index.current = -1;
    };
  }, [open, visibleChatId, loadedChannelId, query, scrollRef, activate]);

  function step(delta: number) {
    if (!matches.current.length) return;
    const total = matches.current.length;
    activate((index.current + delta + total) % total, true);
  }

  return {
    open,
    query,
    ...position,
    focusNonce: search?.focusNonce,
    onQueryChange: (value: string) => setSearch((old) => old && { ...old, query: value }),
    onNext: () => step(1),
    onPrev: () => step(-1),
    onClose: () => close(),
  };
}
