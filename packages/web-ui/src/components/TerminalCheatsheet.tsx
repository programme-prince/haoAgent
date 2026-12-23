import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { shellNames } from "../terminal-preferences.js";
import {
  cheatCategories,
  cheatCategoryLabel,
  cheatEntryNote,
  cheatEntryTitle,
  commandFor,
  filterCheats,
  otherCommands,
  shellFamilyNames,
  shellTarget,
  type CheatCategory,
  type CheatEntry,
} from "../terminal-cheatsheet.js";
import { addFavorite, loadFavorites } from "../terminal-favorites.js";
import type { Pane } from "../use-terminals.js";
import { IconBook, IconBookmark, IconClose, IconFolder, IconPlay, IconSearch } from "../icons.js";

type CategoryFilter = CheatCategory | "all";

function groupByCategory(entries: CheatEntry[]): [CheatCategory, CheatEntry[]][] {
  const map = new Map<CheatCategory, CheatEntry[]>();
  for (const entry of entries) {
    const list = map.get(entry.category);
    if (list) list.push(entry);
    else map.set(entry.category, [entry]);
  }
  return cheatCategories.flatMap((category) => {
    const list = map.get(category);
    return list ? [[category, list] as [CheatCategory, CheatEntry[]]] : [];
  });
}

export function TerminalCheatsheet({ target, dismiss, focusPane }: { target: Pane; dismiss: () => void; focusPane?: () => void }) {
  const { t, i18n } = useTranslation("terminal");
  const shell = shellTarget(target.shell);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  const [status, setStatus] = useState("");

  const matched = useMemo(() => filterCheats(query, shell), [query, shell, i18n.language]);
  const visible = useMemo(
    () => matched.filter((entry) => category === "all" || entry.category === category),
    [matched, category],
  );
  const groups = useMemo(() => groupByCategory(visible), [visible]);
  const counts = useMemo(() => {
    const result: Record<CategoryFilter, number> = { all: matched.length } as Record<CategoryFilter, number>;
    for (const c of cheatCategories) result[c] = 0;
    for (const entry of matched) result[entry.category] += 1;
    return result;
  }, [matched]);

  const locked = target.controlOwner === "agent";
  const running = target.status === "running";
  const blocked = !running || locked;
  const disabledReason = locked
    ? t("shared.lockedByBotHint")
    : target.status === "starting"
      ? t("cheatsheet.startingHint")
      : t("shared.notRunning");

  function send(command: string, enter: boolean) {
    if (!command || blocked) return;
    window.__HAOAGENT_TERMINAL__!.send(target.id, { type: "input", data: enter ? `${command}\r` : command });
    dismiss();
    // 插入后要把焦点交回终端，否则下一次按键会落在工具栏按钮上。
    // 必须等弹窗卸载：关闭时 useTerminalModal 的清理会先把焦点还给触发按钮。
    if (!enter) window.setTimeout(() => focusPane?.(), 0);
  }

  function bookmark(command: string) {
    const result = addFavorite(command);
    if (!result.ok) {
      setStatus(t("cheatsheet.status.bookmarkFailed"));
      return;
    }
    setFavorites(loadFavorites());
    setStatus(result.added ? t("cheatsheet.status.bookmarked") : t("cheatsheet.status.alreadyBookmarked"));
  }

  return (
    <div
      className="term-options term-cheatsheet"
      role="dialog"
      aria-modal="true"
      aria-label={t("cheatsheet.title")}
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconBook size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>{t("cheatsheet.title")}</strong>
            <div className="term-dialog-sub">
              {t("cheatsheet.subtitle", { shell: shellNames[target.shell] })}
            </div>
          </div>
        </div>
        <button type="button" className="icon-btn" title={t("cheatsheet.closeAria")} aria-label={t("cheatsheet.closeAria")} onClick={dismiss}>
          <IconClose />
        </button>
      </header>

      <div className="term-dialog-body">
        <div className="term-cheat-toolbar">
          <div className="term-cheat-search">
            <IconSearch size={13} />
            <input
              autoFocus
              maxLength={120}
              aria-label={t("cheatsheet.searchAria")}
              placeholder={t("cheatsheet.searchPlaceholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="icon-btn"
                title={t("cheatsheet.clearSearchAria")}
                aria-label={t("cheatsheet.clearSearchAria")}
                onClick={() => setQuery("")}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
          <div className="term-cheat-target">
            <div className="term-cheat-shell">{shellNames[target.shell]}</div>
            <IconFolder size={12} />
            <div className="term-cheat-cwd" title={target.cwd}>{target.cwd}</div>
            {target.pid && <div className="term-cheat-pid">PID {target.pid}</div>}
          </div>
        </div>

        <div className="term-cheat-cats" role="tablist" aria-label={t("cheatsheet.categoriesAria")}>
          {(["all", ...cheatCategories] as CategoryFilter[]).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={category === value}
              className={`term-cheat-cat${category === value ? " is-on" : ""}`}
              disabled={counts[value] === 0}
              onClick={() => setCategory(value)}
            >
              {value === "all" ? t("cheatsheet.allCategories") : cheatCategoryLabel(value)}
              <span className="term-cheat-cat-count">{counts[value]}</span>
            </button>
          ))}
        </div>

        {locked && (
          <div className="term-cheat-lock" role="note">
            {t("cheatsheet.lockedBanner")}
          </div>
        )}

        {visible.length === 0 ? (
          <div className="term-cheat-empty">
            <strong>{t("cheatsheet.emptyTitle")}</strong>
            <div>{t("cheatsheet.emptyHint")}</div>
          </div>
        ) : (
          <div className="term-cheat-list">
            {groups.map(([groupCategory, entries]) => (
              <section key={groupCategory} className="term-cheat-group" aria-label={cheatCategoryLabel(groupCategory)}>
                <h3 className="term-cheat-group-head">
                  <span>{cheatCategoryLabel(groupCategory)}</span>
                  <span className="term-cheat-group-count">{entries.length}</span>
                </h3>
                {entries.map((entry) => {
                  const command = commandFor(entry, shell);
                  const others = otherCommands(entry, shell);
                  const favorited = command !== "" && favorites.includes(command);
                  const title = cheatEntryTitle(entry);
                  const note = cheatEntryNote(entry);
                  return (
                    <div key={entry.id} className="term-cheat-row" data-cheat-id={entry.id}>
                      <div className="term-cheat-row-head">
                        <div className="term-cheat-title" title={title}>{title}</div>
                        <div className="term-cheat-actions">
                          <button
                            type="button"
                            className={`icon-btn term-cheat-bookmark${favorited ? " is-on" : ""}`}
                            disabled={!command}
                            title={favorited ? t("cheatsheet.bookmarkedAria") : t("cheatsheet.bookmarkAria")}
                            aria-label={favorited ? t("cheatsheet.bookmarkedAria") : t("cheatsheet.bookmarkAria")}
                            aria-pressed={favorited}
                            onClick={() => bookmark(command)}
                          >
                            <IconBookmark size={13} />
                          </button>
                          <button
                            type="button"
                            className="term-cheat-insert"
                            disabled={!command || blocked}
                            title={!command ? t("cheatsheet.noEquivalentTitle") : blocked ? disabledReason : t("cheatsheet.insertTitle")}
                            onClick={() => send(command, false)}
                          >
                            {t("cheatsheet.insert")}
                          </button>
                          <button
                            type="button"
                            className="term-cmd-run-btn"
                            disabled={!command || blocked}
                            title={!command ? t("cheatsheet.noEquivalentTitle") : blocked ? disabledReason : t("shared.runTitle")}
                            onClick={() => send(command, true)}
                          >
                            <IconPlay size={11} />
                            <span>{t("shared.run")}</span>
                          </button>
                        </div>
                      </div>
                      {command ? (
                        <code className="term-cheat-code">{command}</code>
                      ) : (
                        <div className="term-cheat-code is-missing">
                          {entry.category === "system" ? t("cheatsheet.missingSystem") : t("cheatsheet.missingOther")}
                        </div>
                      )}
                      {note && <p className="term-cheat-note">{note}</p>}
                      {entry.common ? (
                        <div className="term-cheat-common-tag">{t("cheatsheet.commonTag")}</div>
                      ) : (
                        others.length > 0 && (
                          <div className="term-cheat-alt" aria-label={t("cheatsheet.altAria")}>
                            {others.map((other) => (
                              <div key={other.target} className="term-cheat-alt-item" title={t("cheatsheet.altItemTitle", { shell: shellFamilyNames[other.target], command: other.command })}>
                                <em>{shellFamilyNames[other.target]}</em>
                                <code>{other.command}</code>
                              </div>
                            ))}
                          </div>
                        )
                      )}
                    </div>
                  );
                })}
              </section>
            ))}
          </div>
        )}

        <p className="term-cheat-status" role="status">{status}</p>
        <p className="term-field-hint">
          {t("cheatsheet.footerHint")}
        </p>
      </div>
    </div>
  );
}
