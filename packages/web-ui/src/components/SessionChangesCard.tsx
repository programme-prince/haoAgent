import { type Annotate, diffLabel, isWorkspacePath } from "../code-references.js";
import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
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
  const { t } = useTranslation("git");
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
                <button type="button" className="diff-annotate" data-anchor={anchorKey(anchor)} title={t("common.addLineAnnotation")} aria-label={t("common.annotateLine", { label: diffLabel(anchor) })}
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
            {t("sessionChanges.truncatedRows", { max: MAX_DIFF_ROWS, total: rows.length })}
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
  const { t } = useTranslation("git");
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
    onAnnotate={onAnnotate} scopeLabel={scope === "all" ? t("sessionChanges.scopeSession") : scope === "latest" ? t("sessionChanges.scopeLatest") : t("sessionChanges.scopeTurn")}
    controls={<>
      <div className="review-controls">
        <FormSelect
          size="sm"
          className="review-scope-select"
          ariaLabel={t("sessionChanges.reviewScopeAria")}
          value={scope}
          popoverTitle={t("sessionChanges.reviewScopePopover")}
          popoverWidth={320}
          options={[
            { value: "all", label: t("sessionChanges.fullSession") },
            { value: "latest", label: t("sessionChanges.thisTurn"), disabled: !turns.length },
            ...turns.map(({ user }, i) => ({
              value: user.id,
              label: t("sessionChanges.turnLabel", { turn: i + 1, preview: user.content.trim().slice(0, 42) || t("sessionChanges.attachmentMessage") }),
            })),
          ]}
          onChange={setScope}
        />
        <button type="button" className="btn xs" onClick={onNet}>{t("sessionChanges.netDiskChanges")}</button>
        {selected && <CheckpointButton key={selected.user.id} channelId={channelId} turnId={selected.user.id} dirty={dirty}
          turnLabel={t("sessionChanges.turnLabel", { turn: turns.indexOf(selected) + 1, preview: selected.user.content.trim().slice(0, 64) || t("sessionChanges.attachmentMessage") })}
          onFork={onFork && (() => onFork(selected.user))} onRecovered={onRecovered} terminal={terminal} />}
        {incomplete && <button type="button" className="btn xs" disabled={loading}
          onClick={loadMore}>{loading ? t("sessionChanges.loading") : error ? t("sessionChanges.retryLoad") : t("sessionChanges.loadEarlier")}</button>}
      </div>
      <div className="review-note">
        {t("sessionChanges.reviewNotePrefix", { messages: all.length, replies: replies.length })}
        {info.bots.length > 0 && ` · ${info.bots.join(t("common.listSep"))}`}{t("sessionChanges.reviewNoteSuffix")}
        <span className="review-warning">
          {incomplete && ` ${t("sessionChanges.warnIncomplete")}`}
          {detached.length > 0 && ` ${t("sessionChanges.warnDetached", { count: detached.length })}`}
          {info.missing > 0 && ` ${t("sessionChanges.warnMissing", { count: info.missing })}`}
          {info.skipped > 0 && ` ${t("sessionChanges.warnSkipped", { count: info.skipped })}`}
          {info.interrupted > 0 && ` ${t("sessionChanges.warnInterrupted", { count: info.interrupted })}`}
          {!replies.length && ` ${t("sessionChanges.warnNoReplies")}`}
          {changes.some(file => file.changes.some(c => c.contentsOnly)) && ` ${t("sessionChanges.warnContentsOnly")}`}
        </span>
      </div>
    </>} />;
}

export function SessionChangesCard({
  changes,
  controls,
  channelId,
  progressKey = "",
  scopeLabel,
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
  const { t } = useTranslation("git");
  const resolvedScopeLabel = scopeLabel ?? t("sessionChanges.scopeSession");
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
    <section ref={container} className="session-changes-card" aria-label={t("sessionChanges.sectionAria")}>
      <button
        type="button"
        className="session-changes-head"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
      >
        <IconGitFork size={13} />
        <span className="session-changes-count">{controls && t("sessionChanges.toolRecordsPrefix")}{t(changes.length === 1 ? "sessionChanges.changedFilesOne" : "sessionChanges.changedFilesOther", { count: changes.length })}</span>
        <span className="session-changes-scope">{t("sessionChanges.scopeRead", { scope: resolvedScopeLabel, read: progress.count, total: changes.length })}</span>
        {(additions > 0 || deletions > 0) && (
          <span className="git-stat-pair session-changes-total">
            {additions > 0 && <span className="git-stat-add">+{formatDiffCount(additions)}</span>}
            {deletions > 0 && <span className="git-stat-del">-{formatDiffCount(deletions)}</span>}
          </span>
        )}
        <span className="session-changes-spacer" />
        <span className="session-changes-toggle">
          {collapsed ? t("sessionChanges.expand") : t("sessionChanges.collapse")}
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
          {progress.temporary && <span className="review-note">{t("sessionChanges.storageUnavailable")}</span>}
          {!changes.length && <span className="review-note">{t("sessionChanges.noPatches")}</span>}
          {showFilterBar && (
            <div className="session-changes-filter">
              <label className="session-changes-search">
                <IconSearch size={12} aria-hidden="true" />
                <input
                  type="text"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder={t("sessionChanges.filterPlaceholder")}
                  aria-label={t("sessionChanges.filterAria")}
                />
                {query && (
                  <button
                    type="button"
                    className="session-changes-search-clear"
                    aria-label={t("sessionChanges.clearFilter")}
                    title={t("sessionChanges.clearFilter")}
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
                {t("sessionChanges.unreadOnly", { count: unreadCount })}
              </button>
              {filterActive && (
                <span className="session-changes-filter-meta">
                  {t("sessionChanges.filterMeta", { shown: filtered.length, total: changes.length })}
                </span>
              )}
            </div>
          )}
          {filterActive && filtered.length === 0 ? (
            <div className="session-changes-empty">
              <span>{unreadOnly && !query.trim() ? t("sessionChanges.allRead") : t("sessionChanges.noMatching")}</span>
              <button type="button" className="btn-link" onClick={resetFilter}>{t("sessionChanges.resetFilter")}</button>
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
                        title={`${change.relPath} · ${isOpen ? t("sessionChanges.collapseChanges") : t("sessionChanges.expandChanges")}`}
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
                        title={t("sessionChanges.openInEditor")}
                        aria-label={t("sessionChanges.openInEditorAria", { path: change.relPath })}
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
                  ? t("sessionChanges.showTop", { count: DEFAULT_VISIBLE_CHANGES })
                  : t(hiddenCount === 1 ? "sessionChanges.showMoreOne" : "sessionChanges.showMoreOther", { count: hiddenCount })}
              </span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
