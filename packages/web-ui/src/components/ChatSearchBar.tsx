import React, { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { IconChevronDown, IconChevronUp, IconClose, IconSearch } from "../icons.js";
import "./ChatSearchBar.css";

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
  const { t, i18n } = useTranslation("editor");
  const numberFormat = new Intl.NumberFormat(i18n.language);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!props.open) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [props.open, props.focusNonce]);

  if (!props.open) return null;

  const hasQuery = props.query.trim().length > 0;
  const scopeLabel = props.partialScope ? t("chatSearch.scopeHint") : "";
  const countText = hasQuery
    ? props.total > 0
      ? t("chatSearch.count", { current: numberFormat.format(props.current), total: numberFormat.format(props.total) })
      : t("chatSearch.noMatches")
    : "";

  return (
    <div
      className="chat-search-bar"
      role="search"
      aria-label={t("chatSearch.aria")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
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
          if (e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
          if (e.key !== "Enter" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "ArrowUp" || (e.key === "Enter" && e.shiftKey)) props.onPrev();
          else props.onNext();
        }}
      />
      <span
        className={`chat-search-count mono ${hasQuery && props.total === 0 ? "empty" : ""}`}
        title={scopeLabel || undefined}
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
