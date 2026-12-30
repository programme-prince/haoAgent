import React, { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown, IconChevronUp, IconClose, IconSearch } from "../icons.js";

export function ChatSearchBar(props: {
  open: boolean;
  query: string;
  current: number;
  total: number;
  partialScope?: boolean;
  focusNonce?: number;
  onQueryChange: (query: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("editor");
  const inputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  useEffect(() => {
    if (!props.open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [props.open, props.focusNonce]);

  // Allow Esc to close search from anywhere in chat (outside Monaco/terminal/modals).
  useEffect(() => {
    if (!props.open) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest(".chat-search-bar, .monaco-editor, .monaco-diff-editor, .xterm, .term-dock")) return;
      if (el?.closest('[aria-modal="true"]') || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [props.open]);

  if (!props.open) return null;

  const hasQuery = props.query.trim().length > 0;
  const scopeLabel = props.partialScope ? t("chatSearch.scopeHint") : "";
  const countText = hasQuery
    ? props.total > 0
      ? t("chatSearch.count", { current: props.current, total: props.total })
      : t("chatSearch.noMatches")
    : "";

  return (
    <div
      className="chat-search-bar"
      role="search"
      aria-label={t("chatSearch.aria")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
        }
      }}
    >
      <IconSearch size={13} />
      <input
        ref={inputRef}
        type="text"
        className="chat-search-input"
        value={props.query}
        placeholder={t("chatSearch.placeholder")}
        aria-label={t("chatSearch.inputAria")}
        onChange={(e) => props.onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) props.onPrev();
            else props.onNext();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            props.onNext();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            props.onPrev();
          }
        }}
      />
      <span
        className={`chat-search-count mono ${hasQuery && props.total === 0 ? "empty" : ""}`}
        title={scopeLabel || t("chatSearch.scopeHint")}
        aria-live="polite"
      >
        {countText}
      </span>
      {scopeLabel && hasQuery && (
        <span className="chat-search-scope-note">{scopeLabel}</span>
      )}
      <button
        type="button"
        className="icon-btn chat-search-nav-btn"
        title={t("chatSearch.prev")}
        aria-label={t("chatSearch.prev")}
        disabled={props.total === 0}
        onClick={props.onPrev}
      >
        <IconChevronUp size={13} />
      </button>
      <button
        type="button"
        className="icon-btn chat-search-nav-btn"
        title={t("chatSearch.next")}
        aria-label={t("chatSearch.next")}
        disabled={props.total === 0}
        onClick={props.onNext}
      >
        <IconChevronDown size={13} />
      </button>
      <button
        type="button"
        className="icon-btn chat-search-close-btn"
        title={t("chatSearch.close")}
        aria-label={t("chatSearch.close")}
        onClick={props.onClose}
      >
        <IconClose size={13} />
      </button>
    </div>
  );
}
