import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChannelRecord, KeyboardShortcutPreferences } from "@haoagent/shared";
import { api } from "../api.js";
import { matchShortcutEvent, resolveShortcutChord } from "../shortcuts/registry.js";
import { filterQuickOpenPaths, parseQuickOpenInput } from "../quick-open.js";
import { IconClose, IconFile, IconSearch } from "../icons.js";
import "./quick-open.css";

const MAX_QUICK_OPEN_FILES = 10_000;

export function useQuickOpen(shortcutPrefs?: KeyboardShortcutPreferences | null) {
  const [open, setOpen] = useState(false);
  const prior = useRef<HTMLElement | null>(null);
  const show = () => {
    if (document.querySelector('[aria-modal="true"]')) return;
    prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    const element = prior.current;
    if (element) requestAnimationFrame(() => element.isConnected && element.focus({ preventScroll: true }));
  };
  useEffect(() => {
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
  }, [shortcutPrefs]);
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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);
  const dialog = useRef<HTMLElement>(null);
  const parsed = useMemo(() => parseQuickOpenInput(input), [input]);
  const results = useMemo(() => filterQuickOpenPaths(paths, parsed.query, props.recentPaths), [paths, parsed.query, props.recentPaths]);
  const current = Math.min(index, Math.max(0, results.length - 1));

  const load = async () => {
    const channelId = props.channel?.id;
    const seq = ++loadSeq.current;
    if (!channelId) {
      setPaths([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await api.listWorkspaceFiles(channelId, { maxResults: MAX_QUICK_OPEN_FILES });
      if (seq !== loadSeq.current) return;
      setPaths(response.files.map(file => file.path));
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
  }, [props.channel?.id]);

  useEffect(() => {
    const selected = dialog.current?.querySelector('[aria-selected="true"]');
    selected?.scrollIntoView({ block: "nearest" });
  }, [current, parsed.query, results.length]);

  const choose = (path?: string) => {
    if (!path || !props.channel) return;
    props.onOpen(props.channel, path, parsed.location.line, parsed.location.column);
    props.onClose();
  };

  return (
    <div className="modal-backdrop quick-open-backdrop" onClick={event => { if (event.target === event.currentTarget) props.onClose(); }}>
      <section ref={dialog} className="modal quick-open" role="dialog" aria-modal="true" aria-label={t("quickOpen.dialogAria")}
        onKeyDown={event => {
          if (event.key === "Escape") { event.preventDefault(); props.onClose(); return; }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            const count = Math.max(results.length, 1);
            setIndex((current + step + count) % count);
          }
          if (event.key === "Enter") { event.preventDefault(); choose(results[current]); }
        }}>
        <div className="finder-input">
          <IconSearch size={18} />
          <input ref={search} autoFocus role="combobox" aria-label={t("quickOpen.searchAria")} value={input}
            aria-controls="quick-open-results" aria-expanded="true"
            aria-activedescendant={results.length ? `quick-open-option-${current}` : undefined}
            placeholder={t("quickOpen.placeholder")} onChange={event => { setInput(event.target.value); setIndex(0); }} />
          <button className="icon-btn" type="button" aria-label={t("quickOpen.closeAria")} onClick={props.onClose}><IconClose /></button>
        </div>
        <div className="quick-open-hint">{t("quickOpen.lineHint")}</div>
        <div className="finder-results" id="quick-open-results" role="listbox" aria-label={t("quickOpen.resultsAria")}>
          {loading && <div className="finder-empty">{t("quickOpen.loading")}</div>}
          {!loading && error && <div className="finder-empty" role="alert">{t("quickOpen.failed", { error })}<button className="btn-ghost" type="button" onClick={() => void load()}>{t("quickOpen.retry")}</button></div>}
          {!loading && !error && !props.channel && <div className="finder-empty">{t("quickOpen.noWorkspace")}</div>}
          {!loading && !error && props.channel && results.map((path, rowIndex) => (
            <button key={path} id={`quick-open-option-${rowIndex}`} type="button" className="finder-result" role="option" aria-selected={rowIndex === current} onClick={() => choose(path)}>
              <IconFile size={16} /><span className="finder-copy"><strong className="project-text">{path}</strong></span>
            </button>
          ))}
          {!loading && !error && props.channel && paths.length === 0 && <div className="finder-empty">{t("quickOpen.noFiles")}</div>}
          {!loading && !error && props.channel && paths.length > 0 && results.length === 0 && <div className="finder-empty">{t("quickOpen.empty")}</div>}
        </div>
      </section>
    </div>
  );
}
