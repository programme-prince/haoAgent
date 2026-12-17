import { type Annotate, type DiffAnchor, contentVersion, diffLabel, gitBases } from "../code-references.js";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { GitChange, GitCompareResult } from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconColumns,
  IconExternalLink,
  IconGitFork,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconWrapText,
} from "../icons.js";
import { GitMark, type useGitWorkspace } from "./GitPanel.js";
import {
  buildSideBySideRows,
  formatDiffCount,
  parseUnifiedDiff,
  renderVisibleWhitespace,
} from "./git-utils.js";
import "./git-panel.css";
import { type GuideFile, gitGuideFile, anchorKey } from "../review-guide.js";
import { ReviewGuide, revealAnchor } from "./ReviewGuide.js";
import { ReviewRead } from "./ReviewRead.js";
import { reviewKey, useReviewProgress } from "../review-progress.js";

export type GitChangesScope = "all" | "staged" | "unstaged" | "compare";

export interface GitChangesPaneProps {
  channelId: string;
  git: ReturnType<typeof useGitWorkspace>;
  scope: GitChangesScope;
  baseRef?: string;
  focusPath?: string;
  focusNonce?: number;
  hidden: boolean;
  onAnnotate?: Annotate;
  onOpenFile: (relPath: string) => void;
  onToast?: (msg: string) => void;
}

const MAX_RENDERED_LINES = 3000;

export function GitChangesPane(props: GitChangesPaneProps) {
  const { channelId, git, scope, baseRef, focusPath, focusNonce, hidden } = props;
  const [compareData, setCompareData] = useState<GitCompareResult | null>(null);
  const [compareError, setCompareError] = useState("");
  const [compareRev, setCompareRev] = useState(0);

  const [expanded, setExpanded] = useState<Set<string>>(() =>
    focusPath ? new Set([focusPath]) : new Set()
  );
  const [sideBySide, setSideBySide] = useState(false);
  const [wordWrap, setWordWrap] = useState(true);
  const [showWhitespace, setShowWhitespace] = useState(false);
  const [diffs, setDiffs] = useState<Record<string, { loading?: boolean; text?: string; error?: string; guide?: GuideFile }>>({});
  const [busyPath, setBusyPath] = useState<string | null>(null);

  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (scope !== "compare" || !baseRef) {
      setCompareData(null);
      setCompareError("");
      return;
    }
    let live = true;
    setCompareError("");
    api
      .gitCompare(channelId, baseRef)
      .then((res) => {
        if (live) setCompareData(res);
      })
      .catch((err) => {
        if (live) setCompareError(err instanceof Error ? err.message : "分支比较失败");
      });
    return () => {
      live = false;
    };
  }, [channelId, scope, baseRef, compareRev, git.git]);

  const changes: GitChange[] = useMemo(() => {
    if (scope === "compare") return compareData?.changes ?? [];
    const all = (git.git?.changes ?? []).filter((c) => c.status !== "!");
    if (scope === "staged") return all.filter((c) => c.staged);
    if (scope === "unstaged") return all.filter((c) => c.unstaged);
    return all;
  }, [scope, compareData, git.git]);

  const progressKey = reviewKey(git.git?.directory ?? "", channelId, "git", scope, baseRef ?? "");
  const versions = useMemo(() => {
    const map = new Map<string, string>();
    for (const file of changes) {
      const guide = diffs[file.path]?.guide;
      if (guide) map.set(file.path, guide.version);
    }
    return map;
  }, [changes, diffs]);
  const progress = useReviewProgress(progressKey, versions);

  const guideFiles = useMemo(() => changes.map(({ path }) => diffs[path]?.guide ?? {
    path, anchors: [], version: "",
  }), [changes, diffs]);

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const c of changes) {
      if (scope === "staged") {
        additions += c.stagedAdditions ?? c.additions ?? 0;
        deletions += c.stagedDeletions ?? c.deletions ?? 0;
      } else if (scope === "unstaged") {
        additions += c.unstagedAdditions ?? c.additions ?? 0;
        deletions += c.unstagedDeletions ?? c.deletions ?? 0;
      } else {
        additions += c.additions ?? 0;
        deletions += c.deletions ?? 0;
      }
    }
    return { additions, deletions };
  }, [changes, scope]);

  // Clear cached diffs when workspace revision / scope / baseRef changes
  const cacheEpoch = useMemo(
    () =>
      `${channelId}:${scope}:${baseRef || ""}:${compareRev}:${changes
        .map((c) => `${c.path}:${c.status}:${c.staged ? 1 : 0}:${c.unstaged ? 1 : 0}:${c.additions ?? 0}:${c.deletions ?? 0}`)
        .join("|")}`,
    [channelId, scope, baseRef, compareRev, changes]
  );

  const diffRevision = useRef(0);
  useEffect(() => {
    diffRevision.current++;
    setDiffs({});
  }, [cacheEpoch, git.git]);

  // Focus & expand specific file when clicked from sidebar
  useEffect(() => {
    if (!focusPath) return;
    setExpanded((prev) => {
      const next = new Set(prev);
      next.add(focusPath);
      return next;
    });
    const timer = window.setTimeout(() => {
      const el = cardRefs.current.get(focusPath);
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusPath, focusNonce]);

  // Fetch diffs for expanded cards
  useEffect(() => {
    if (hidden) return;
    const revision = diffRevision.current;
    const validPaths = new Set(changes.map((c) => c.path));
    const requested = new Set(expanded);
    for (const path of validPaths) if (progress.has(path)) requested.add(path);
    let slots = 4 - Object.values(diffs).filter(entry => entry.loading).length;
    for (const filePath of requested) {
      if (slots <= 0) break;
      if (!validPaths.has(filePath)) continue;
      if (diffs[filePath]?.loading || diffs[filePath]?.text !== undefined || diffs[filePath]?.error) {
        continue;
      }
      slots--;
      setDiffs((prev) => ({ ...prev, [filePath]: { loading: true } }));
      const diffOpts =
        scope === "compare" && baseRef
          ? { base: baseRef }
          : { section: scope === "staged" ? ("staged" as const) : scope === "unstaged" ? ("unstaged" as const) : ("all" as const) };
      api
        .gitDiff(channelId, filePath, diffOpts)
        .then((res) => {
          if (revision !== diffRevision.current) return;
          const guide = gitGuideFile(filePath, res.diff, diffOpts);
          setDiffs((prev) => ({ ...prev, [filePath]: { text: res.diff, guide } }));
        })
        .catch((err) => {
          if (revision !== diffRevision.current) return;
          setDiffs((prev) => ({
            ...prev,
            [filePath]: { error: err instanceof Error ? err.message : "加载差异失败" },
          }));
        });
    }
  }, [expanded, diffs, changes, channelId, scope, baseRef, hidden]);

  const allExpanded = changes.length > 0 && changes.every((c) => expanded.has(c.path));

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpanded(new Set());
    } else {
      setExpanded(new Set(changes.map((c) => c.path)));
    }
  };

  const toggleFile = (filePath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  const handleStageToggle = async (change: GitChange, e: React.MouseEvent) => {
    e.stopPropagation();
    if (busyPath) return;
    setBusyPath(change.path);
    try {
      const next =
        scope === "staged" || (change.staged && !change.unstaged)
          ? await api.gitUnstage(channelId, [change.path])
          : await api.gitStage(channelId, [change.path]);
      git.applyGit(next);
    } catch (err) {
      props.onToast?.(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyPath(null);
    }
  };

  const handleRefresh = () => {
    git.refresh();
    setCompareRev((n) => n + 1);
  };

  const scopeTitle =
    scope === "compare" && baseRef
      ? `对比 ${baseRef}`
      : scope === "staged"
        ? "已暂存更改"
        : scope === "unstaged"
          ? "未暂存更改"
          : "所有更改";

  return (
    <div className="git-changes-pane" hidden={hidden}>
      <div className="git-changes-toolbar">
        <div className="git-changes-summary">
          <IconGitFork size={14} />
          <span>{changes.length} 个已更改文件</span>
          <span className="pill-tag">{scopeTitle}</span>
          {(totals.additions > 0 || totals.deletions > 0) && (
            <span className="git-stat-pair">
              {totals.additions > 0 && (
                <span className="git-stat-add">+{formatDiffCount(totals.additions)}</span>
              )}
              {totals.deletions > 0 && (
                <span className="git-stat-del">-{formatDiffCount(totals.deletions)}</span>
              )}
            </span>
          )}
        </div>

        <div className="git-changes-controls">
          <button
            type="button"
            className="git-toggle-btn"
            disabled={changes.length === 0}
            onClick={toggleExpandAll}
          >
            {allExpanded ? "全部折叠" : "全部展开"}
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${sideBySide ? "active" : ""}`}
            aria-pressed={sideBySide}
            onClick={() => setSideBySide((v) => !v)}
          >
            <IconColumns size={13} />
            <span>{sideBySide ? "行内" : "并排"}</span>
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${wordWrap ? "active" : ""}`}
            aria-pressed={wordWrap}
            onClick={() => setWordWrap((v) => !v)}
          >
            <IconWrapText size={13} />
            <span>{wordWrap ? "关闭换行" : "开启换行"}</span>
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${showWhitespace ? "active" : ""}`}
            aria-pressed={showWhitespace}
            onClick={() => setShowWhitespace((v) => !v)}
          >
            <span>{showWhitespace ? "关闭空白字符显示" : "显示空白字符"}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title="刷新更改"
            aria-label="刷新更改"
            onClick={handleRefresh}
          >
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      <div className="review-controls">
        {scope === "compare" ? `磁盘相对 ${baseRef} 的净变化 · 不含未跟踪文件` :
          scope === "all" ? "Git 暂存与未暂存分段统计 · 非磁盘净变化" : scopeTitle}
        <span className="review-count">已读 {progress.count}/{changes.length}{progress.temporary && " · 仅本次"}</span>
      </div>
      {changes.length > 0 && !hidden && <ReviewGuide key={progressKey} channelId={channelId}
        files={guideFiles} onAnnotate={props.onAnnotate}
        onJump={anchor => {
          setExpanded(prev => new Set(prev).add(anchor.path));
          revealAnchor(cardRefs.current.get(anchor.path) ?? null, anchor);
        }} />}
      <div className="git-changes-scroll">
        {compareError && (
          <div className="git-error-banner">
            <span>{compareError}</span>
          </div>
        )}
        {!compareError && changes.length === 0 && (
          <div className="git-empty-state">当前范围没有更改文件</div>
        )}
        {changes.map((change) => {
          const isOpen = expanded.has(change.path);
          const entry = diffs[change.path];
          const addCount =
            scope === "staged"
              ? change.stagedAdditions ?? change.additions ?? 0
              : scope === "unstaged"
                ? change.unstagedAdditions ?? change.additions ?? 0
                : change.additions ?? 0;
          const delCount =
            scope === "staged"
              ? change.stagedDeletions ?? change.deletions ?? 0
              : scope === "unstaged"
                ? change.unstagedDeletions ?? change.deletions ?? 0
                : change.deletions ?? 0;

          return (
            <div
              key={change.path}
              ref={(el) => {
                if (el) cardRefs.current.set(change.path, el);
                else cardRefs.current.delete(change.path);
              }}
              className={`git-diff-card ${isOpen ? "expanded" : ""}`}
            >
              <div className="git-diff-card-head">
                <button
                  type="button"
                  className="git-diff-card-trigger"
                  aria-expanded={isOpen}
                  onClick={() => toggleFile(change.path)}
                >
                  <span className="git-diff-card-path" title={change.path}>
                    {change.originalPath ? `${change.originalPath} → ` : ""}
                    {change.path}
                  </span>
                </button>
                <div className="git-diff-card-right">
                  <ReviewRead path={change.path} progress={progress} ready={versions.has(change.path)} />
                  {(addCount > 0 || delCount > 0) && (
                    <span className="git-stat-pair">
                      {addCount > 0 && <span className="git-stat-add">+{formatDiffCount(addCount)}</span>}
                      {delCount > 0 && <span className="git-stat-del">-{formatDiffCount(delCount)}</span>}
                    </span>
                  )}
                  <GitMark change={change} />
                  {scope !== "compare" && (
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={busyPath === change.path}
                      title={
                        scope === "staged" || (change.staged && !change.unstaged)
                          ? "取消暂存"
                          : "暂存文件"
                      }
                      aria-label={
                        scope === "staged" || (change.staged && !change.unstaged)
                          ? "取消暂存"
                          : "暂存文件"
                      }
                      onClick={(e) => void handleStageToggle(change, e)}
                    >
                      {scope === "staged" || (change.staged && !change.unstaged) ? (
                        <IconMinus size={13} />
                      ) : (
                        <IconPlus size={13} />
                      )}
                    </button>
                  )}
                  {change.status !== "D" && (
                    <button
                      type="button"
                      className="icon-btn"
                      title="打开文件"
                      aria-label={`打开 ${change.path}`}
                      onClick={() => props.onOpenFile(change.path)}
                    >
                      <IconExternalLink size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    title={isOpen ? "折叠差异" : "展开差异"}
                    aria-label={isOpen ? "折叠差异" : "展开差异"}
                    onClick={() => toggleFile(change.path)}
                  >
                    {isOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                  </button>
                </div>
              </div>

              {isOpen && (
                <DiffCardBody
                  path={change.path}
                  git={scope === "compare" ? { base: baseRef } : { section: scope }}
                  onAnnotate={props.onAnnotate}
                  loading={Boolean(entry?.loading)}
                  text={entry?.text}
                  error={entry?.error}
                  sideBySide={sideBySide}
                  wordWrap={wordWrap}
                  showWhitespace={showWhitespace}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DiffCardBody(props: {
  path: string;
  git: DiffAnchor["git"];
  onAnnotate?: Annotate;
  loading: boolean;
  text?: string;
  error?: string;
  sideBySide: boolean;
  wordWrap: boolean;
  showWhitespace: boolean;
}) {
  const { loading, text, error, sideBySide, wordWrap, showWhitespace } = props;
  const parsed = useMemo(() => (text ? parseUnifiedDiff(text) : []), [text]);
  const truncated = parsed.length > MAX_RENDERED_LINES;
  const visibleLines = useMemo(
    () => (truncated ? parsed.slice(0, MAX_RENDERED_LINES) : parsed),
    [parsed, truncated]
  );
  const splitRows = useMemo(
    () => (sideBySide ? buildSideBySideRows(visibleLines) : []),
    [sideBySide, visibleLines]
  );

  const version = useMemo(() => contentVersion(text ?? ""), [text]);
  const bases = useMemo(() => gitBases(sideBySide ? splitRows.map(row => row.metaText) : visibleLines.map(row =>
    row.kind === "meta" ? row.text : undefined), props.git), [sideBySide, splitRows, visibleLines, props.git]);
  const numberCell = (idx: number, line: number | undefined, kind: string, raw: string) => {
    if (!props.onAnnotate || !line || (kind !== "del" && kind !== "add")) return line ?? "";
    const anchor: DiffAnchor = { path: props.path, git: props.git, side: kind === "del" ? "remove" : "add",
      line, text: raw, version, base: bases[idx] };
    return <button className="diff-annotate" data-anchor={anchorKey(anchor)} type="button" title="添加行批注" aria-label={`批注 ${diffLabel(anchor)}`}
      onClick={() => props.onAnnotate?.(anchor)}>{line}</button>;
  };

  if (loading) return <div className="git-diff-loading">正在加载差异…</div>;
  if (error) return <div className="git-diff-loading">{error}</div>;
  if (!text) return <div className="git-diff-loading">没有可显示的文本差异</div>;

  const formatCode = (value: string) => (showWhitespace ? renderVisibleWhitespace(value) : value);

  return (
    <div className={`git-diff-body ${wordWrap ? "wrap" : ""}`}>
      {sideBySide ? (
        <table className="git-diff-table split">
          <colgroup>
            <col className="col-ln" />
            <col className="col-code" />
            <col className="col-ln" />
            <col className="col-code" />
          </colgroup>
          <tbody>
            {splitRows.map((row, idx) => {
              if (row.kind === "hunk" || row.kind === "meta") {
                return (
                  <tr key={idx} className={row.kind === "hunk" ? "git-diff-row-hunk" : "git-diff-row-meta"}>
                    <td colSpan={4}>{row.metaText}</td>
                  </tr>
                );
              }
              const left = row.left!;
              const right = row.right!;
              return (
                <tr key={idx}>
                  <td
                    className={`git-diff-ln ${
                      left.kind === "del"
                        ? "git-diff-cell-del"
                        : left.kind === "empty"
                          ? "git-diff-cell-empty"
                          : ""
                    }`}
                  >
                    {numberCell(idx, left.line, left.kind, left.text)}
                  </td>
                  <td
                    className={`git-diff-code ${
                      left.kind === "del"
                        ? "git-diff-cell-del"
                        : left.kind === "empty"
                          ? "git-diff-cell-empty"
                          : ""
                    }`}
                  >
                    {formatCode(left.text)}
                  </td>
                  <td
                    className={`git-diff-ln git-diff-split-divider ${
                      right.kind === "add"
                        ? "git-diff-cell-add"
                        : right.kind === "empty"
                          ? "git-diff-cell-empty"
                          : ""
                    }`}
                  >
                    {numberCell(idx, right.line, right.kind, right.text)}
                  </td>
                  <td
                    className={`git-diff-code ${
                      right.kind === "add"
                        ? "git-diff-cell-add"
                        : right.kind === "empty"
                          ? "git-diff-cell-empty"
                          : ""
                    }`}
                  >
                    {formatCode(right.text)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <table className="git-diff-table unified">
          <colgroup>
            <col className="col-ln" />
            <col className="col-ln" />
            <col className="col-sign" />
            <col />
          </colgroup>
          <tbody>
            {visibleLines.map((line, idx) => {
              if (line.kind === "hunk" || line.kind === "meta") {
                return (
                  <tr key={idx} className={line.kind === "hunk" ? "git-diff-row-hunk" : "git-diff-row-meta"}>
                    <td colSpan={4}>{line.text}</td>
                  </tr>
                );
              }
              return (
                <tr
                  key={idx}
                  className={
                    line.kind === "add"
                      ? "git-diff-row-add"
                      : line.kind === "del"
                        ? "git-diff-row-del"
                        : ""
                  }
                >
                  <td className="git-diff-ln">{numberCell(idx, line.oldLine, line.kind, line.text)}</td>
                  <td className="git-diff-ln">{numberCell(idx, line.newLine, line.kind, line.text)}</td>
                  <td className="git-diff-sign">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                  </td>
                  <td className="git-diff-code">{formatCode(line.text)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {truncated && (
        <div className="git-diff-loading">仅显示前 {MAX_RENDERED_LINES} 行差异</div>
      )}
    </div>
  );
}
