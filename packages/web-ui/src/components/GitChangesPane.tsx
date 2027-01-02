import { type Annotate, type DiffAnchor, contentVersion, diffLabel, gitBases } from "../code-references.js";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GitChange, GitCompareResult, GitPreferences } from "@haoagent/shared";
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
  reviewDefaults?: GitPreferences["reviewDefaults"];
  onAnnotate?: Annotate;
  onOpenFile: (relPath: string) => void;
  onOpenDiffFile?: (relPath: string) => void;
  onToast?: (msg: string) => void;
}

const MAX_RENDERED_LINES = 3000;

export function GitChangesPane(props: GitChangesPaneProps) {
  const { t } = useTranslation("git");
  const { channelId, git, scope, baseRef, focusPath, focusNonce, hidden } = props;
  const [compareData, setCompareData] = useState<GitCompareResult | null>(null);
  const [compareError, setCompareError] = useState("");
  const [compareRev, setCompareRev] = useState(0);

  const [expanded, setExpanded] = useState<Set<string>>(() =>
    focusPath ? new Set([focusPath]) : new Set()
  );
  const [sideBySide, setSideBySide] = useState(
    () => props.reviewDefaults?.diffLayout === "side-by-side"
  );
  const [wordWrap, setWordWrap] = useState(() => props.reviewDefaults?.wordWrap ?? false);
  const [showWhitespace, setShowWhitespace] = useState(
    () => props.reviewDefaults?.showWhitespace ?? false
  );
  const [diffs, setDiffs] = useState<Record<string, { loading?: boolean; text?: string; error?: string; guide?: GuideFile }>>({});
  const [busyPath, setBusyPath] = useState<string | null>(null);

  const cardRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (scope !== "compare" || !baseRef || !git.git || git.git.hasGit === false) {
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
        if (live) setCompareError(err instanceof Error ? err.message : t("common.branchCompareFailed"));
      });
    return () => {
      live = false;
    };
  }, [channelId, scope, baseRef, compareRev, git.git, t]);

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
            [filePath]: { error: err instanceof Error ? err.message : t("changesPane.loadDiffFailed") },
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
      props.onToast?.(err instanceof Error ? err.message : t("changesPane.operationFailed"));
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
      ? t("common.compareRef", { ref: baseRef })
      : scope === "staged"
        ? t("common.stagedChanges")
        : scope === "unstaged"
          ? t("common.unstagedChanges")
          : t("common.allChanges");

  return (
    <div className="git-changes-pane" hidden={hidden}>
      <div className="git-changes-toolbar">
        <div className="git-changes-summary">
          <IconGitFork size={14} />
          <span>{t(changes.length === 1 ? "changesPane.changedFilesOne" : "changesPane.changedFilesOther", { count: changes.length })}</span>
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
            {allExpanded ? t("changesPane.collapseAll") : t("changesPane.expandAll")}
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${sideBySide ? "active" : ""}`}
            aria-pressed={sideBySide}
            onClick={() => setSideBySide((v) => !v)}
          >
            <IconColumns size={13} />
            <span>{sideBySide ? t("changesPane.inline") : t("changesPane.sideBySide")}</span>
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${wordWrap ? "active" : ""}`}
            aria-pressed={wordWrap}
            onClick={() => setWordWrap((v) => !v)}
          >
            <IconWrapText size={13} />
            <span>{wordWrap ? t("changesPane.disableWrap") : t("changesPane.enableWrap")}</span>
          </button>
          <button
            type="button"
            className={`git-toggle-btn ${showWhitespace ? "active" : ""}`}
            aria-pressed={showWhitespace}
            onClick={() => setShowWhitespace((v) => !v)}
          >
            <span>{showWhitespace ? t("changesPane.hideWhitespace") : t("changesPane.showWhitespace")}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("changesPane.refreshChanges")}
            aria-label={t("changesPane.refreshChanges")}
            onClick={handleRefresh}
          >
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      <div className="review-controls">
        {scope === "compare" ? t("changesPane.netCompareNote", { ref: baseRef }) :
          scope === "all" ? t("changesPane.sectionsNote") : scopeTitle}
        <span className="review-count">{t("changesPane.readProgress", { read: progress.count, total: changes.length })}{progress.temporary && ` · ${t("changesPane.thisSessionOnly")}`}</span>
      </div>
      {changes.length > 0 && !hidden && <ReviewGuide key={progressKey} channelId={channelId}
        files={guideFiles} defaultOpen={props.reviewDefaults?.autoOpenReviewGuide} onAnnotate={props.onAnnotate}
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
          <div className="git-empty-state">
            {git.git?.gitMissing
              ? t("changesPane.gitNotInstalled")
              : git.git?.hasGit === false
                ? t("changesPane.notGitRepository")
                : t("changesPane.empty")}
          </div>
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
                          ? t("common.unstage")
                          : t("changesPane.stageFile")
                      }
                      aria-label={
                        scope === "staged" || (change.staged && !change.unstaged)
                          ? t("common.unstage")
                          : t("changesPane.stageFile")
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
                  {change.status !== "D" && props.onOpenDiffFile && (
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ fontSize: 11, padding: "2px 6px" }}
                      title={t("changesPane.editInDiffTitle")}
                      onClick={() => props.onOpenDiffFile?.(change.path)}
                    >
                      {t("changesPane.editInDiff")}
                    </button>
                  )}
                  {change.status !== "D" && (
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("common.openFile")}
                      aria-label={t("common.openPathAria", { path: change.path })}
                      onClick={() => props.onOpenFile(change.path)}
                    >
                      <IconExternalLink size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    title={isOpen ? t("changesPane.collapseDiff") : t("changesPane.expandDiff")}
                    aria-label={isOpen ? t("changesPane.collapseDiff") : t("changesPane.expandDiff")}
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
  const { t } = useTranslation("git");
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
    return <button className="diff-annotate" data-anchor={anchorKey(anchor)} type="button" title={t("common.addLineAnnotation")} aria-label={t("common.annotateLine", { label: diffLabel(anchor) })}
      onClick={() => props.onAnnotate?.(anchor)}>{line}</button>;
  };

  if (loading) return <div className="git-diff-loading">{t("common.loadingDiff")}</div>;
  if (error) return <div className="git-diff-loading">{error}</div>;
  if (!text) return <div className="git-diff-loading">{t("common.noTextDiff")}</div>;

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
        <div className="git-diff-loading">{t("changesPane.truncatedLines", { max: MAX_RENDERED_LINES })}</div>
      )}
    </div>
  );
}
