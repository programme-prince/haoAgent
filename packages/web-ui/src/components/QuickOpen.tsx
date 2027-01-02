import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChannelRecord, KeyboardShortcutPreferences } from "@haoagent/shared";
import { api } from "../api.js";
import { matchShortcutEvent, resolveShortcutChord } from "../shortcuts/registry.js";
import { filterQuickOpenPaths, parseQuickOpenInput, sliceQuickOpenResults } from "../quick-open.js";
import { IconClose, IconFile, IconSearch } from "../icons.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./quick-open.css";

const MAX_QUICK_OPEN_FILES = 10_000;

function channelHasWorkspace(channel: ChannelRecord | undefined): channel is ChannelRecord {
  if (!channel) return false;
  if (channel.hostId) return Boolean(channel.workspaceRoot.trim());
  return true;
}

export function useQuickOpen(shortcutPrefs?: KeyboardShortcutPreferences | null, enabled = true) {
  const [open, setOpen] = useState(false);
  const prior = useRef<HTMLElement | null>(null);
  const show = () => {
    if (!enabled || document.querySelector('[aria-modal="true"]')) return;
    prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    const element = prior.current;
    if (element) requestAnimationFrame(() => element.isConnected && element.focus({ preventScroll: true }));
  };
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      // Terminals own Ctrl+P (readline previous-line); Monaco has no Mod+P binding, so Quick Open works while editing code.
      if ((event.target as Element | null)?.closest?.(".xterm, .term-screen")) return;
      if (!matchShortcutEvent(event, resolveShortcutChord("files.quickOpen", shortcutPrefs))) return;
      event.preventDefault();
      show();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutPrefs, enabled]);
  return { open, show, close };
}

export interface QuickOpenProps {
  channel?: ChannelRecord;
  recentPaths: string[];
  shortcutPrefs?: KeyboardShortcutPreferences | null;
  onOpen: (channel: ChannelRecord, path: string, line?: number, column?: number) => void;
  onClose: () => void;
}

export function QuickOpen(props: QuickOpenProps) {
  const { t } = useTranslation("inspector");
  const [input, setInput] = useState("");
  const [paths, setPaths] = useState<string[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);
  const dialog = useWorkspaceDialog<HTMLElement>(props.onClose);
  const parsed = useMemo(() => parseQuickOpenInput(input), [input]);
  const results = useMemo(() => filterQuickOpenPaths(paths, parsed.query, props.recentPaths), [paths, parsed.query, props.recentPaths]);
  const { visible, hidden } = useMemo(() => sliceQuickOpenResults(results), [results]);
  const current = Math.min(index, Math.max(0, visible.length - 1));
  const hasWorkspace = channelHasWorkspace(props.channel);

  const load = async () => {
    const channelId = hasWorkspace ? props.channel?.id : undefined;
    const seq = ++loadSeq.current;
    if (!channelId) {
      setPaths([]);
      setTruncated(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await api.listWorkspaceFiles(channelId, { maxResults: MAX_QUICK_OPEN_FILES });
      if (seq !== loadSeq.current) return;
      setPaths(response.files.map(file => file.path));
      setTruncated(Boolean(response.truncated));
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    setInput("");
    setIndex(0);
    void load();
    requestAnimationFrame(() => search.current?.focus());
    return () => {
      loadSeq.current += 1;
    };
  }, [props.channel?.id, props.channel?.workspaceRoot, props.channel?.hostId]);

  useEffect(() => {
    const selected = dialog.current?.querySelector('[aria-selected="true"]');
    selected?.scrollIntoView({ block: "nearest" });
  }, [current, parsed.query, visible.length]);

  const choose = (path?: string) => {
    if (!path || !props.channel) return;
    props.onOpen(props.channel, path, parsed.location.line, parsed.location.column);
    props.onClose();
  };

  return (
    <div className="modal-backdrop quick-open-backdrop" onClick={event => { if (event.target === event.currentTarget) props.onClose(); }}>
      <section ref={dialog} tabIndex={-1} className="modal quick-open" role="dialog" aria-modal="true" aria-label={t("quickOpen.dialogAria")}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
            return;
          }
          if (event.key === "Tab") {
            // Result rows stay out of the tab order (navigated with arrow keys); keep Tab inside the dialog.
            const focusables = Array.from(dialog.current?.querySelectorAll<HTMLElement>(
              'button:enabled:not([tabindex="-1"]), input:enabled:not([tabindex="-1"])'
            ) ?? []);
            if (focusables.length === 0) return;
            event.preventDefault();
            const active = document.activeElement as HTMLElement | null;
            const position = active ? focusables.indexOf(active) : -1;
            const next = event.shiftKey
              ? focusables[(position <= 0 ? focusables.length : position) - 1]
              : focusables[(position + 1) % focusables.length];
            next?.focus();
            return;
          }
          if (event.target !== search.current) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const count = Math.max(visible.length, 1);
            setIndex((current + step + count) % count);
          }
          if (event.key === "Enter" && !event.repeat) { event.preventDefault(); choose(visible[current]); }
        }}>
        <div className="finder-input">
          <IconSearch size={18} />
          <input ref={search} autoFocus role="combobox" aria-label={t("quickOpen.searchAria")} value={input}
            aria-controls="quick-open-results" aria-expanded="true" aria-autocomplete="list"
            aria-activedescendant={visible.length ? `quick-open-option-${current}` : undefined}
            placeholder={t("quickOpen.placeholder")} onChange={event => { setInput(event.target.value); setIndex(0); }} />
          <button className="icon-btn" type="button" aria-label={t("quickOpen.closeAria")} onClick={props.onClose}><IconClose /></button>
        </div>
        <div className="quick-open-hint">{t("quickOpen.lineHint")}</div>
        {!loading && !error && truncated && (
          <div className="quick-open-hint quick-open-truncated" role="status">{t("quickOpen.truncatedHint", { count: MAX_QUICK_OPEN_FILES })}</div>
        )}
        <div className="finder-results" id="quick-open-results" role="listbox" aria-label={t("quickOpen.resultsAria")}>
          {loading && <div className="finder-empty">{t("quickOpen.loading")}</div>}
          {!loading && error && <div className="finder-empty" role="alert">{t("quickOpen.failed", { error })}<button className="btn-ghost" type="button" onClick={() => void load()}>{t("quickOpen.retry")}</button></div>}
          {!loading && !error && !hasWorkspace && <div className="finder-empty">{t("quickOpen.noWorkspace")}</div>}
          {!loading && !error && hasWorkspace && visible.map((path, rowIndex) => (
            <button key={path} id={`quick-open-option-${rowIndex}`} type="button" className="finder-result" role="option" tabIndex={-1} aria-selected={rowIndex === current} onClick={() => choose(path)}>
              <IconFile size={16} /><span className="finder-copy"><strong className="project-text">{path}</strong></span>
            </button>
          ))}
          {!loading && !error && hasWorkspace && hidden > 0 && <div className="finder-empty quick-open-more">{t("quickOpen.moreResults", { count: hidden })}</div>}
          {!loading && !error && hasWorkspace && paths.length === 0 && <div className="finder-empty">{t("quickOpen.noFiles")}</div>}
          {!loading && !error && hasWorkspace && paths.length > 0 && results.length === 0 && <div className="finder-empty">{t("quickOpen.empty")}</div>}
        </div>
      </section>
    </div>
  );
}
