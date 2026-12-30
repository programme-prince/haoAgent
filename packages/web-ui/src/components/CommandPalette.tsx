import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ProjectRecord, WorkItemRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { buildCommands, commandLabels, findCommands, isPaletteKey, shortcutError, shortcutStorage,
  type Catalog, type Command, type Scope } from "../command-palette.js";
import { matchShortcutEvent } from "../shortcuts/registry.js";
import { executeProjectAction } from "../project-actions.js";
import { IconArrowLeft, IconChat, IconCheckSquare, IconClose, IconFolder, IconSearch, IconSettings, IconSparkles, IconTerminal } from "../icons.js";
import { SETTINGS_TABS, type SettingsTab } from "./SettingsPage.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./command-palette.css";

const symbols = { session: IconChat, project: IconFolder, action: IconTerminal,
  run: IconTerminal, new: IconFolder, item: IconCheckSquare, settings: IconSettings, onboarding: IconSparkles };

export function useCommandPalette(customChord?: string | null) {
  const [shortcut, setShortcut] = useState(() => {
    try {
      const saved = localStorage.getItem(shortcutStorage);
      if (saved && !shortcutError(saved)) return saved;
    } catch { /* use default */ }
    return "P";
  });
  const [open, setOpen] = useState(false);
  const prior = useRef<HTMLElement | null>(null);
  const show = () => {
    if (document.querySelector('[aria-modal="true"]')) return;
    prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOpen(true);
  };
  const close = (restore = true) => {
    setOpen(false);
    const element = prior.current;
    if (restore && element) requestAnimationFrame(() => {
      if (element.isConnected && !document.querySelector('[aria-modal="true"]')) element.focus({ preventScroll: true });
    });
  };
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (document.querySelector('[aria-modal="true"]')) return;
      if (customChord === null) return;
      const matched =
        typeof customChord === "string" && customChord.trim().length > 0
          ? // Same exclusion as the legacy path: never hijack keys typed inside
            // terminals or Monaco editors.
            !(event.target as Element | null)?.closest?.(".xterm, .term-screen, .monaco-editor, .monaco-diff-editor, [role=menu]") &&
            matchShortcutEvent(event, customChord)
          : isPaletteKey(event, shortcut);
      if (!matched) return;
      event.preventDefault();
      show();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [shortcut, customChord]);
  return { shortcut, setShortcut, open, show, close };
}

type Props = Catalog & {
  palette: ReturnType<typeof useCommandPalette>;
  onOpen: (id: string) => void;
  onNew: (project: ProjectRecord) => void;
  onSettings: (id: SettingsTab) => void;
  onOnboarding?: () => void;
  onItem: (item: WorkItemRecord) => void;
  onSearch: (query: string) => void;
  toast: (message: string) => void;
  initialQuery?: string;
};

export function CommandPalette(props: Props) {
  const { t } = useTranslation("misc");
  const { t: tCommon } = useTranslation("common");
  const { palette, channels, bots, projects } = props;
  const [scope, setScope] = useState<{ target: Scope; title: string; query: string }>();
  const [input, setInput] = useState(props.initialQuery ?? "");
  const [index, setIndex] = useState(0);
  const [items, setItems] = useState<WorkItemRecord[]>([]);
  const [itemsError, setItemsError] = useState(false);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState(palette.shortcut);
  const [error, setError] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const launched = useRef(false);
  const composing = useRef(false);
  const dialog = useWorkspaceDialog<HTMLElement>(() => palette.close());
  useEffect(() => {
    let alive = true;
    api.listItems({ includeClosed: true, limit: 200 }).then(result => {
      if (alive) setItems(result.items);
    }, () => { if (alive) setItemsError(true); });
    return () => { alive = false; };
  }, []);
  const settingsTabLabels = useMemo(() => {
    const out = {} as Record<SettingsTab, string>;
    for (const id of SETTINGS_TABS) {
      out[id] = tCommon(`settings.nav.tabs.${id}`);
    }
    return out;
  }, [tCommon]);
  const commands = useMemo(() => buildCommands({ channels, bots, projects }, settingsTabLabels, items, scope?.target),
    [channels, bots, projects, settingsTabLabels, items, scope]);
  const results = useMemo(() => findCommands(commands, input), [commands, input]);
  const current = Math.max(0, Math.min(index, results.length - 1));
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [current, input, scope]);
  const reset = (query = "") => { setInput(query); setIndex(0); search.current?.focus(); };
  const back = () => { reset(scope?.query); setScope(undefined); };
  const choose = (row?: Command) => {
    if (!row || launched.current) return;
    const dest = row.target;
    if (dest.kind === "project" || dest.kind === "action") {
      setScope({ target: dest, title: row.title, query: input });
      reset();
      return;
    }
    launched.current = true;
    palette.close(false);
    if (dest.kind === "session") return props.onOpen(dest.id);
    if (dest.kind === "settings") return props.onSettings(dest.id);
    if (dest.kind === "onboarding") return props.onOnboarding?.();
    if (dest.kind === "item") {
      const item = items.find(i => i.id === dest.id);
      if (item) props.onItem(item);
    } else if (dest.kind === "new") {
      const project = projects.find(p => p.id === dest.id);
      if (project) props.onNew(project);
    } else if (dest.kind === "run") {
      const channel = channels.get(dest.id);
      const project = projects.find(p => p.id === channel?.projectId);
      if (!project || !channel) return props.toast(t("commandPalette.sessionUnavailable"));
      props.onOpen(channel.id);
      void executeProjectAction(project, channel, dest.actionId).catch(e => props.toast(e.message));
    }
  };
  const conflict = shortcutError(key);
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) palette.close(); }}>
    <section ref={dialog} tabIndex={-1} className="modal session-finder command-palette" role="dialog" aria-label={t("commandPalette.dialogAria")} aria-modal="true"
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || composing.current || e.keyCode === 229) { e.stopPropagation(); return; }
        if (e.key === "Escape") {
          e.preventDefault(); e.stopPropagation();
          if (editing) { setEditing(false); search.current?.focus(); }
          else if (scope) back();
          else palette.close();
          return;
        }
        if (e.target !== search.current) return;
        if (e.key === "Backspace" && !input && scope) { e.preventDefault(); back(); }
        if (e.key === "Enter") { e.preventDefault(); if (!e.repeat) choose(results[current]); }
        if (results.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          setIndex((current + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length);
        }
      }}>
      <div className="finder-input">
        {scope ? <button className="icon-btn" aria-label={t("commandPalette.backAria")} onClick={back}><IconArrowLeft /></button> : <IconSearch size={18} />}
        <input ref={search} autoFocus role="combobox" aria-label={t("commandPalette.searchAria")} aria-controls="command-results" aria-expanded="true"
          aria-activedescendant={results.length ? "command-" + current : undefined} value={input} maxLength={128}
          placeholder={scope ? t("commandPalette.placeholderScoped") : t("commandPalette.placeholderAll")}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onChange={e => reset(e.target.value)} />
        <button className="icon-btn" aria-label={t("commandPalette.closeAria")} onClick={() => palette.close()}><IconClose /></button>
      </div>
      {scope && <strong className="cp-scope project-text">{scope.title} · {scope.target.kind === "action" ? t("commandPalette.scopePickDir") : t("commandPalette.scopePickSession")}</strong>}
      <div className="finder-results" id="command-results" role="listbox" aria-label={t("commandPalette.resultsAria")}>
        {results.map((row, i) => {
          const Icon = symbols[row.target.kind];
          return <button type="button" className="finder-result" tabIndex={-1} key={JSON.stringify(row.target)} role="option"
            id={"command-" + i} aria-selected={current === i} title={row.title + "\n" + row.detail} onClick={() => choose(row)}>
            <Icon size={16} />
            <span className="finder-copy"><strong className="project-text">{row.title}</strong><small>{row.detail}</small></span>
            <span className="pill-tag">{commandLabels[row.target.kind]}</span>
          </button>;
        })}
        {!results.length && <div className="finder-empty">{t("commandPalette.empty")}</div>}
      </div>
      {itemsError && <div className="project-error" role="alert">{t("commandPalette.itemsLoadError")}</div>}
      {editing && <div className="cp-edit">
        <label>Ctrl / ⌘ + Shift + <input autoFocus aria-label={t("commandPalette.shortcutInputAria")} maxLength={1} value={key}
          onFocus={e => e.target.select()} onChange={e => setKey(e.target.value.toUpperCase())} /></label>
        <button className="btn" disabled={!!conflict} onClick={() => {
          try { localStorage.setItem(shortcutStorage, key); }
          catch { setError(t("commandPalette.saveShortcutError")); return; }
          palette.setShortcut(key); setEditing(false); search.current?.focus();
        }}>{t("commandPalette.saveShortcut")}</button>
        {(conflict || error) && <span role="alert" className="project-error">{conflict || error}</span>}
      </div>}
      <div className="cp-foot">
        <button className="btn-ghost" onClick={() => { palette.close(false); props.onSearch(input); }}>{t("commandPalette.searchFullText")}</button>
        <span>{t("commandPalette.footerHints")}</span>
        <button className="btn-ghost" aria-label={t("commandPalette.editShortcutAria")} onClick={() => { setKey(palette.shortcut); setEditing(!editing); }}>Ctrl ⇧ {palette.shortcut}</button>
      </div>
    </section>
  </div>;
}
