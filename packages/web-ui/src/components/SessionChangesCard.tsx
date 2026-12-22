import { type Annotate, diffLabel, isWorkspacePath } from "../code-references.js";
import React, { useMemo, useState } from "react";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconExternalLink,
  IconFile,
  IconGitFork,
  IconSearch,
} from "../icons.js";
import { anchorKey, sessionRows } from "../review-guide.js";
import { ReviewGuide, revealAnchor } from "./ReviewGuide.js";
import type { MessageRecord } from "@haoagent/shared";
import { reviewKey, reviewVersion, useReviewProgress } from "../review-progress.js";
import { CheckpointButton } from "./CheckpointPreview.js";
import { FormSelect } from "./InspectorSelect.js";
import { ReviewRead } from "./ReviewRead.js";
import { api } from "../api.js";
import { collectSessionChanges, reviewCoverage, reviewTurns, type SessionFileChange } from "../session-changes.js";
import { formatDiffCount, splitFilePath } from "./git-utils.js";

const MAX_DIFF_ROWS = 200;
export const DEFAULT_VISIBLE_CHANGES = 6;
export const COLLAPSE_CHANGES_THRESHOLD = 8;

export function sliceSessionChanges(params: {
  changes: readonly SessionFileChange[];
  query: string;
  unreadOnly: boolean;
  isRead: (key: string) => boolean;
  showAll: boolean;
}): {
  filtered: SessionFileChange[];
  visible: SessionFileChange[];
  hiddenCount: number;
  canToggle: boolean;
  filterActive: boolean;
  showFilterBar: boolean;
  shouldScrollList: boolean;
} {
  const { changes, query, unreadOnly, isRead, showAll } = params;
  const trimmed = query.trim().toLowerCase();
  const filterActive = Boolean(trimmed || unreadOnly);
  const showFilterBar = changes.length > COLLAPSE_CHANGES_THRESHOLD;
  const filtered = changes.filter((change) => {
    if (unreadOnly && isRead(change.key)) return false;
    if (trimmed) {
      const hayRel = change.relPath.toLowerCase();
      const hayFull = change.path.toLowerCase();
      if (!hayRel.includes(trimmed) && !hayFull.includes(trimmed)) return false;
    }
    return true;
  });
  const canToggle = !filterActive && filtered.length > COLLAPSE_CHANGES_THRESHOLD;
  const visible = canToggle && !showAll ? filtered.slice(0, DEFAULT_VISIBLE_CHANGES) : filtered;
  const hiddenCount = Math.max(0, filtered.length - visible.length);
  const shouldScrollList = (showAll || filterActive) && visible.length > COLLAPSE_CHANGES_THRESHOLD;
  return {
    filtered,
    visible,
    hiddenCount,
    canToggle,
    filterActive,
    showFilterBar,
    shouldScrollList,
  };
}

function SessionChangeDiff({ file, onAnnotate }: { file: SessionFileChange; onAnnotate?: Annotate }) {
  const rows = useMemo(() => sessionRows(file), [file]);
  const visible = rows.slice(0, MAX_DIFF_ROWS);

  return (
    <div className="session-change-diff">
      <div className="file-change-lines">
        {visible.map(({ row, anchor }, index) => {
          if (row.kind === "hunk" || row.kind === "note") {
            return (
              <div key={index} className="file-change-range">
                {row.text}
              </div>
            );
          }
          return (
            <div key={index} className={`file-change-line ${row.kind}`}>
              {anchor && onAnnotate && isWorkspacePath(file.relPath) && (
                <button type="button" className="diff-annotate" data-anchor={anchorKey(anchor)} title="添加行批注" aria-label={`批注 ${diffLabel(anchor)}`}
                  onClick={() => onAnnotate(anchor)}>{anchor.line ?? "+"}</button>
              )}
              <span className="file-change-marker" aria-hidden="true">
                {row.kind === "add" ? "+" : row.kind === "remove" ? "−" : ""}
              </span>
              <code className="file-change-code">{row.text || " "}</code>
            </div>
          );
        })}
        {rows.length > MAX_DIFF_ROWS && (
          <div className="file-change-range">
            仅显示前 {MAX_DIFF_ROWS} 行，共 {rows.length} 行
          </div>
        )}
      </div>
    </div>
  );
}

export function SessionReview({ checkpoints, onFork, onRecovered, dirty, terminal, messages, channelId, workspace, onOpenChange, onAnnotate, onNet }: {
  checkpoints?: boolean;
  onFork?: (message: MessageRecord) => void;
  onRecovered?: (paths: string[]) => void;
  dirty?: boolean;
  terminal?: boolean;
  messages: MessageRecord[];
  channelId: string;
  workspace: string;
  onOpenChange: (change: SessionFileChange) => void;
  onAnnotate: Annotate;
  onNet: () => void;
}) {
  const [scope, setScope] = useState("all");
  const [older, setOlder] = useState<MessageRecord[]>([]);
  const [limit, setLimit] = useState(100);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const all = useMemo(() => {
    const merged = new Map([...older, ...messages].map(m => [m.id, m]));
    return [...merged.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }, [older, messages]);
  const { turns, detached } = useMemo(() => reviewTurns(all), [all]);
  const selected = scope === "latest" ? turns.at(-1) : turns.find(turn => turn.user.id === scope);
  const replies = useMemo(() => selected?.replies ?? (scope === "all" ? all.filter(m => m.senderType === "bot") : []),
    [all, selected, scope]);
  const changes = useMemo(() => collectSessionChanges(replies, workspace), [replies, workspace]);
  const info = useMemo(() => reviewCoverage(replies), [replies]);
  const incomplete = all.length >= limit;
  const key = reviewKey(workspace, channelId, "log", selected?.user.id ?? scope);
  if (!turns.length && !changes.length && !detached.length) return null;
  if (!checkpoints && !incomplete && scope === "all" && !changes.length && !info.missing &&
    !replies.some(m => m.toolCalls?.length)) return null;

  async function loadMore() {
    setLoading(true);
    setError(false);
    try {
      const next = Math.max(1000, all.length + 500);
      setOlder((await api.listMessages(channelId, next)).messages);
      setLimit(next);
    }
    catch { setError(true); }
    finally { setLoading(false); }
  }

  return <SessionChangesCard key={key} channelId={channelId} progressKey={key} changes={changes} onOpenChange={onOpenChange}
    onAnnotate={onAnnotate} scopeLabel={scope === "all" ? "本次会话" : scope === "latest" ? "本轮记录" : "指定轮记录"}
    controls={<>
      <div className="review-controls">
        <FormSelect
          size="sm"
          className="review-scope-select"
          ariaLabel="审查范围"
          value={scope}
          popoverTitle="选择审查范围"
          popoverWidth={320}
          options={[
            { value: "all", label: "整场会话" },
            { value: "latest", label: "本轮", disabled: !turns.length },
            ...turns.map(({ user }, i) => ({
              value: user.id,
              label: `第 ${i + 1} 轮 · ${user.content.trim().slice(0, 42) || "附件消息"}`,
            })),
          ]}
          onChange={setScope}
        />
        <button type="button" className="btn xs" onClick={onNet}>磁盘净变化 · HEAD</button>
        {selected && <CheckpointButton key={selected.user.id} channelId={channelId} turnId={selected.user.id} dirty={dirty}
          turnLabel={`第 ${turns.indexOf(selected) + 1} 轮 · ${selected.user.content.trim().slice(0, 64) || "附件消息"}`}
          onFork={onFork && (() => onFork(selected.user))} onRecovered={onRecovered} terminal={terminal} />}
        {incomplete && <button type="button" className="btn xs" disabled={loading}
          onClick={loadMore}>{loading ? "加载中…" : error ? "重试加载" : "加载更早记录"}</button>}
      </div>
      <div className="review-note">
        工具补丁累计 · 已加载 {all.length} 条消息 · {replies.length} 条回复
        {info.bots.length > 0 && ` · ${info.bots.join("、")}`}。重复修改分别计数，Shell 等未提供补丁的写入可能遗漏。
        <span className="review-warning">
          {incomplete && " 历史可能不完整，轮次按已加载记录编号。"}
          {detached.length > 0 && ` ${detached.length} 条回复缺少关联，仅计入整场。`}
          {info.missing > 0 && ` ${info.missing} 次写入缺少补丁。`}
          {info.skipped > 0 && ` 已跳过 ${info.skipped} 次未完成或待确认的工具调用。`}
          {info.interrupted > 0 && ` ${info.interrupted} 条回复中断或未完成，仅统计已执行补丁。`}
          {!replies.length && " 未找到关联回复。"}
          {changes.some(file => file.changes.some(c => c.contentsOnly)) && " 部分写入缺少旧版本。"}
        </span>
      </div>
    </>} />;
}

export function SessionChangesCard({
  changes,
  controls,
  channelId,
  progressKey = "",
  scopeLabel = "本次会话",
  onAnnotate,
  onOpenChange,
}: {
  changes: SessionFileChange[];
  channelId?: string;
  progressKey?: string;
  scopeLabel?: string;
  controls?: React.ReactNode;
  onAnnotate?: Annotate;
  onOpenChange: (change: SessionFileChange) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);

  const versions = useMemo(() => new Map(changes.map(file => [file.key, reviewVersion(file.changes)])), [changes]);
  const progress = useReviewProgress(progressKey, versions);
  const container = React.useRef<HTMLElement>(null);
  const files = useMemo(() => changes.map(file => ({
    path: file.relPath, version: versions.get(file.key)!,
    anchors: sessionRows(file).slice(0, MAX_DIFF_ROWS).flatMap(item => item.anchor ? [item.anchor] : []),
  })), [changes, versions]);
  const {
    filtered,
    visible,
    hiddenCount,
    canToggle,
    filterActive,
    showFilterBar,
    shouldScrollList,
  } = sliceSessionChanges({
    changes,
    query,
    unreadOnly,
    isRead: progress.read,
    showAll,
  });
  if (!controls && !changes.length) return null;
  const additions = changes.reduce((sum, change) => sum + change.additions, 0);
  const deletions = changes.reduce((sum, change) => sum + change.deletions, 0);
  const unreadCount = Math.max(0, changes.length - progress.count);
  const toggleFile = (key: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const resetFilter = () => {
    setQuery("");
    setUnreadOnly(false);
  };

  return (
    <section ref={container} className="session-changes-card" aria-label="本次会话文件改动">
      <button
        type="button"
        className="session-changes-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
      >
        <IconGitFork size={13} />
        <span className="session-changes-count">{controls && "工具记录 · "}{changes.length} 个已更改的文件</span>
        <span className="session-changes-scope">{scopeLabel} · 已读 {progress.count}/{changes.length}</span>
        {(additions > 0 || deletions > 0) && (
          <span className="git-stat-pair session-changes-total">
            {additions > 0 && <span className="git-stat-add">+{formatDiffCount(additions)}</span>}
            {deletions > 0 && <span className="git-stat-del">-{formatDiffCount(deletions)}</span>}
          </span>
        )}
        <span className="session-changes-spacer" />
        <span className="session-changes-toggle">
          {collapsed ? "展开" : "收起"}
          <IconChevronDown size={12} className={collapsed ? undefined : "open"} />
        </span>
      </button>
      {!collapsed && (
        <div className="session-changes-list">
          {controls}
          {channelId && changes.length > 0 && <ReviewGuide channelId={channelId} files={files} onAnnotate={onAnnotate}
            onJump={anchor => {
              const file = changes.find(change => change.relPath === anchor.path);
              if (file) {
                if (!visible.some(item => item.key === file.key)) {
                  setShowAll(true);
                  const trimmed = query.trim().toLowerCase();
                  if (trimmed && !file.relPath.toLowerCase().includes(trimmed) && !file.path.toLowerCase().includes(trimmed)) {
                    setQuery("");
                  }
                  if (unreadOnly && progress.read(file.key)) {
                    setUnreadOnly(false);
                  }
                }
                setExpanded(prev => new Set(prev).add(file.key));
              }
              revealAnchor(container.current, anchor);
            }} />}
          {progress.temporary && <span className="review-note">本地存储不可用，进度仅本次有效。</span>}
          {!changes.length && <span className="review-note">此范围没有可展示的工具补丁。</span>}
          {showFilterBar && (
            <div className="session-changes-filter">
              <label className="session-changes-search">
                <IconSearch size={12} aria-hidden="true" />
                <input
                  type="text"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="筛选文件名或路径…"
                  aria-label="筛选已更改的文件"
                />
                {query && (
                  <button
                    type="button"
                    className="session-changes-search-clear"
                    aria-label="清空筛选词"
                    title="清空筛选词"
                    onClick={() => setQuery("")}
                  >
                    <IconClose size={11} />
                  </button>
                )}
              </label>
              <button
                type="button"
                className={`session-changes-unread-toggle ${unreadOnly ? "active" : ""}`}
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly(value => !value)}
              >
                仅看未读 ({unreadCount})
              </button>
              {filterActive && (
                <span className="session-changes-filter-meta">
                  显示 {filtered.length}/{changes.length}
                </span>
              )}
            </div>
          )}
          {filterActive && filtered.length === 0 ? (
            <div className="session-changes-empty">
              <span>{unreadOnly && !query.trim() ? "所有已更改的文件均已标记为已读。" : "没有匹配的已更改文件。"}</span>
              <button type="button" className="btn-link" onClick={resetFilter}>重置筛选</button>
            </div>
          ) : (
            <div className={`session-changes-items ${shouldScrollList ? "scrollable" : ""}`}>
              {visible.map((change) => {
                const isOpen = expanded.has(change.key);
                const { name, dir } = splitFilePath(change.relPath);
                return (
                  <div key={change.key} className={`session-change-item ${isOpen ? "open" : ""}`}>
                    <div className="session-change-row">
                      <button
                        type="button"
                        className="session-change-main"
                        aria-expanded={isOpen}
                        title={`${change.relPath} · ${isOpen ? "收起改动" : "展开改动"}`}
                        onClick={() => toggleFile(change.key)}
                      >
                        <IconFile size={13} />
                        <span className="session-change-name">{name}</span>
                        {dir && <span className="session-change-dir">{dir}</span>}
                        <span className="session-change-stats">
                          {change.additions > 0 && (
                            <span className="git-stat-add">+{formatDiffCount(change.additions)}</span>
                          )}
                          {change.deletions > 0 && (
                            <span className="git-stat-del">-{formatDiffCount(change.deletions)}</span>
                          )}
                        </span>
                        <IconChevronRight size={12} className="session-change-chevron" />
                      </button>
                      <ReviewRead path={change.key} progress={progress} />
                      <button
                        type="button"
                        className="session-change-open"
                        title="在编辑器中打开"
                        aria-label={`在编辑器中打开 ${change.relPath}`}
                        onClick={() => onOpenChange(change)}
                      >
                        <IconExternalLink size={12} />
                      </button>
                    </div>
                    {isOpen && <SessionChangeDiff file={change} onAnnotate={onAnnotate} />}
                  </div>
                );
              })}
            </div>
          )}
          {canToggle && (
            <button
              type="button"
              className="session-changes-more"
              aria-expanded={showAll}
              onClick={() => setShowAll(value => !value)}
            >
              <IconChevronRight
                size={12}
                className={`disclosure-chevron ${showAll ? "open" : ""}`}
              />
              <span>
                {showAll
                  ? `收起，仅显示前 ${DEFAULT_VISIBLE_CHANGES} 个`
                  : `展开其余 ${hiddenCount} 个文件`}
              </span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
