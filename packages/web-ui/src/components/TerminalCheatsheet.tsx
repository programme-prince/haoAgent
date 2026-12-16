import { useMemo, useState } from "react";

import { shellNames } from "../terminal-preferences.js";
import {
  cheatCategories,
  cheatCategoryNames,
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
  const shell = shellTarget(target.shell);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  const [status, setStatus] = useState("");

  const matched = useMemo(() => filterCheats(query, shell), [query, shell]);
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
    ? "Bot 正在主导该终端，请先在终端点「人工接管」"
    : target.status === "starting"
      ? "终端正在启动，稍候再试"
      : "当前终端未运行";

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
      setStatus("收藏失败，请检查本地存储是否可用。");
      return;
    }
    setFavorites(loadFavorites());
    setStatus(result.added ? "已收藏到快捷命令（闪电按钮）。" : "该命令已在快捷命令中。");
  }

  return (
    <div
      className="term-options term-cheatsheet"
      role="dialog"
      aria-modal="true"
      aria-label="命令大全"
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconBook size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>命令大全</strong>
            <div className="term-dialog-sub">
              按当前 Shell（{shellNames[target.shell]}）展示写法，可一键插入或执行
            </div>
          </div>
        </div>
        <button type="button" className="icon-btn" title="关闭命令大全" aria-label="关闭命令大全" onClick={dismiss}>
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
              aria-label="搜索命令"
              placeholder="搜索命令、用途或别名，如 dir / ls / 端口"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="icon-btn"
                title="清空搜索"
                aria-label="清空搜索"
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

        <div className="term-cheat-cats" role="tablist" aria-label="命令分类">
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
              {value === "all" ? "全部" : cheatCategoryNames[value]}
              <span className="term-cheat-cat-count">{counts[value]}</span>
            </button>
          ))}
        </div>

        {locked && (
          <div className="term-cheat-lock" role="note">
            Bot 正在主导该终端输入，插入与执行已锁定；请在终端上点「人工接管」后再操作。
          </div>
        )}

        {visible.length === 0 ? (
          <div className="term-cheat-empty">
            <strong>没有匹配的命令</strong>
            <div>换个关键词，或切换到「全部」分类再试。</div>
          </div>
        ) : (
          <div className="term-cheat-list">
            {groups.map(([groupCategory, entries]) => (
              <section key={groupCategory} className="term-cheat-group" aria-label={cheatCategoryNames[groupCategory]}>
                <h3 className="term-cheat-group-head">
                  <span>{cheatCategoryNames[groupCategory]}</span>
                  <span className="term-cheat-group-count">{entries.length}</span>
                </h3>
                {entries.map((entry) => {
                  const command = commandFor(entry, shell);
                  const others = otherCommands(entry, shell);
                  const favorited = command !== "" && favorites.includes(command);
                  return (
                    <div key={entry.id} className="term-cheat-row" data-cheat-id={entry.id}>
                      <div className="term-cheat-row-head">
                        <div className="term-cheat-title" title={entry.title}>{entry.title}</div>
                        <div className="term-cheat-actions">
                          <button
                            type="button"
                            className={`icon-btn term-cheat-bookmark${favorited ? " is-on" : ""}`}
                            disabled={!command}
                            title={favorited ? "已收藏到快捷命令" : "收藏到快捷命令"}
                            aria-label={favorited ? "已收藏到快捷命令" : "收藏到快捷命令"}
                            aria-pressed={favorited}
                            onClick={() => bookmark(command)}
                          >
                            <IconBookmark size={13} />
                          </button>
                          <button
                            type="button"
                            className="term-cheat-insert"
                            disabled={!command || blocked}
                            title={!command ? "当前 Shell 无等价命令" : blocked ? disabledReason : "插入到当前终端但不回车，可先修改占位参数"}
                            onClick={() => send(command, false)}
                          >
                            插入
                          </button>
                          <button
                            type="button"
                            className="term-cmd-run-btn"
                            disabled={!command || blocked}
                            title={!command ? "当前 Shell 无等价命令" : blocked ? disabledReason : "发送到当前终端并回车执行"}
                            onClick={() => send(command, true)}
                          >
                            <IconPlay size={11} />
                            <span>执行</span>
                          </button>
                        </div>
                      </div>
                      {command ? (
                        <code className="term-cheat-code">{command}</code>
                      ) : (
                        <div className="term-cheat-code is-missing">
                          当前 Shell 无内置等价命令{entry.category === "system" ? "" : "，请参考下方其它 Shell 写法"}
                        </div>
                      )}
                      {entry.note && <p className="term-cheat-note">{entry.note}</p>}
                      {entry.common ? (
                        <div className="term-cheat-common-tag">各 Shell 写法一致</div>
                      ) : (
                        others.length > 0 && (
                          <div className="term-cheat-alt" aria-label="其它 Shell 的等价写法">
                            {others.map((other) => (
                              <div key={other.target} className="term-cheat-alt-item" title={`${shellFamilyNames[other.target]}：${other.command}`}>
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
          「执行」会立即写入当前终端并回车，示例里的路径、端口和分支名只是占位；不确定时先点「插入」修改再回车。命令仅作参考，请以本机实际 Shell 版本为准。
        </p>
      </div>
    </div>
  );
}
