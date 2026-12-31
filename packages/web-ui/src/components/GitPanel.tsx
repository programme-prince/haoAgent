import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { CODE_HOST_META } from "@haoagent/shared";
import type {
  GitChange,
  GitCommitEntry,
  GitCompareResult,
  GitPreferences,
  GitRefList,
  GitWorkspace,
} from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconExternalLink,
  IconFolderTree,
  IconGitFork,
  IconGitGraph,
  IconListTree,
  IconMinus,
  IconMoreHorizontal,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSparkles,
  IconUndo,
} from "../icons.js";
import type { GitChangesScope } from "./GitChangesPane.js";
import { FileTypeIcon, FolderIcon } from "./FileTypeIcon.js";
import {
  buildGitFileTree,
  formatDiffCount,
  splitFilePath,
  type GitFileTreeNode,
} from "./git-utils.js";
import "./git-panel.css";
import { CodeHostPullPanel } from "./CodeHostPullPanel.js";
import { ContextualHintBanner } from "./ContextualHintBanner.js";
import { ONBOARDING_HINT_IDS } from "./onboarding-utils.js";

const TREE_VIEW_STORAGE_KEY = "haoagent:gitTreeView";

type GitBusyAction =
  | "stage"
  | "unstage"
  | "discard"
  | "commit"
  | "commitPush"
  | "push"
  | "pull"
  | "fetch"
  | "suggest";

export function GitMark({ change }: { change: GitChange }) {
  const { t } = useTranslation("git");
  const statusLabel = t(`mark.${change.status}`);
  const label =
    statusLabel +
    (change.staged
      ? ` · ${change.unstaged ? t("mark.partiallyStaged") : t("mark.staged")}`
      : "");
  return (
    <span className="git-mark" data-status={change.status} title={label}>
      {change.status === "conflict" ? "!" : change.status === "!" ? "⊘" : change.status}
    </span>
  );
}

export function useGitWorkspace(
  channelId: string | undefined,
  directory: string,
  trigger: string,
  enabled = true
) {
  const [result, setResult] = useState<{
    id: string;
    directory: string;
    git?: GitWorkspace;
    error?: string;
  }>();
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);
  useEffect(() => {
    if (!channelId || !enabled) {
      setResult(undefined);
      return;
    }
    let request = 0;
    let disposed = false;
    let lastLoad = 0;
    const load = () => {
      lastLoad = Date.now();
      const token = ++request;
      api
        .gitWorkspace("channels", channelId)
        .then((git) => {
          if (!disposed && token === request) {
            setResult({ id: channelId, directory, git });
          }
        })
        .catch((e) => {
          if (disposed || token !== request) return;
          // Remote Git is desktop-only: non-authorized windows fail closed silently.
          if (e instanceof ApiError && e.code === "server.remoteGitDesktopOnly") {
            setResult({ id: channelId, directory });
          } else {
            setResult({ id: channelId, directory, error: e.message });
          }
        });
    };
    load();
    const onFocus = () => {
      if (Date.now() - lastLoad >= 1000) load();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [channelId, directory, trigger, revision, enabled]);

  const applyGit = useCallback(
    (git: GitWorkspace) => {
      if (!channelId || !enabled) return;
      setResult({ id: channelId, directory, git });
    },
    [channelId, directory, enabled]
  );

  const current =
    enabled && result?.id === channelId && result?.directory === directory ? result : undefined;
  const marks = useMemo(() => {
    const map = new Map<string, GitChange>();
    for (const change of current?.git?.changes || []) {
      map.set(change.path, change);
      if (change.status === "!") continue;
      let dir = change.path;
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        if (!map.has(dir) || change.status !== "U") map.set(dir, change);
      }
    }
    return map;
  }, [current]);

  return { ...current, marks, refresh, applyGit };
}

function DiffPreview({
  channelId,
  change,
  baseRef,
  onClose,
}: {
  channelId: string;
  change: GitChange;
  baseRef?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation("git");
  const [text, setText] = useState(() => t("diffPreview.loading"));
  useEffect(() => {
    let live = true;
    api
      .gitDiff(channelId, change.path, baseRef ? { base: baseRef } : undefined)
      .then((r) => {
        if (live) setText(r.diff);
      })
      .catch((e) => {
        if (live) setText(e.message);
      });
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", escape);
    return () => {
      live = false;
      window.removeEventListener("keydown", escape);
    };
  }, [channelId, change, baseRef, onClose]);
  const lines = text.split("\n");
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal git-diff"
        role="dialog"
        aria-label={t("diffPreview.dialogAria")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 className="project-text" title={change.path}>
            {change.path}
          </h3>
          <button className="icon-btn" autoFocus aria-label={t("diffPreview.closeAria")} onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <pre>
          {lines.slice(0, 4000).map((line, index) => (
            <span
              key={index}
              className={
                line.startsWith("+")
                  ? "added"
                  : line.startsWith("-")
                    ? "deleted"
                    : line.startsWith("@@")
                      ? "hunk"
                      : ""
              }
            >
              {line}
              {"\n"}
            </span>
          ))}
          {lines.length > 4000 && t("diffPreview.truncated")}
        </pre>
      </div>
    </div>
  );
}

function formatRelativeDate(iso: string, t: TFunction<"git">): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const diffMin = Math.floor((Date.now() - time) / 60000);
  if (diffMin < 1) return t("relative.justNow");
  if (diffMin < 60) return t("relative.minutesAgo", { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t("relative.hoursAgo", { count: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return t("relative.daysAgo", { count: diffDay });
  return iso.slice(0, 10);
}

function GitGraphModal({ channelId, onClose }: { channelId: string; onClose: () => void }) {
  const { t } = useTranslation("git");
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<GitCommitEntry | null>(null);
  const [detail, setDetail] = useState("");
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api
      .gitLog(channelId, 60)
      .then((res) => {
        if (!live) return;
        setCommits(res.commits);
        setLoading(false);
      })
      .catch((err) => {
        if (!live) return;
        setError(err instanceof Error ? err.message : t("graph.loadFailed"));
        setLoading(false);
      });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      live = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [channelId, onClose, t]);

  useEffect(() => {
    if (!selected) {
      setDetail("");
      return;
    }
    let live = true;
    setDetailLoading(true);
    api
      .gitDiff(channelId, "", { commit: selected.hash })
      .then((res) => {
        if (live) {
          setDetail(res.diff);
          setDetailLoading(false);
        }
      })
      .catch((err) => {
        if (live) {
          setDetail(err instanceof Error ? err.message : t("graph.detailFailed"));
          setDetailLoading(false);
        }
      });
    return () => {
      live = false;
    };
  }, [channelId, selected, t]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal git-graph-modal"
        role="dialog"
        aria-label={t("graph.dialogAria")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 className="project-text">{t("graph.title")}</h3>
          <button className="icon-btn" autoFocus aria-label={t("graph.closeAria")} onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <div className={`git-graph-body ${selected ? "with-detail" : ""}`}>
          <div className="git-graph-list">
            {loading && <div className="git-diff-loading">{t("graph.loading")}</div>}
            {error && <div className="git-diff-loading">{error}</div>}
            {!loading && !error && commits.length === 0 && (
              <div className="git-diff-loading">{t("graph.empty")}</div>
            )}
            {commits.map((commit) => (
              <button
                type="button"
                key={commit.hash}
                className={`git-graph-row ${selected?.hash === commit.hash ? "selected" : ""}`}
                onClick={() => setSelected((cur) => (cur?.hash === commit.hash ? null : commit))}
              >
                <span className="git-graph-lane" aria-hidden="true">
                  <span className={`git-graph-dot ${commit.parents.length > 1 ? "merge" : ""}`} />
                </span>
                <span className="git-graph-commit-info">
                  <span className="git-graph-subject" title={commit.subject}>
                    {commit.subject}
                  </span>
                  <span className="git-graph-meta">
                    <span className="mono">{commit.shortHash}</span>
                    <span>{commit.author}</span>
                    <span>{formatRelativeDate(commit.date, t)}</span>
                    {commit.refs.slice(0, 3).map((ref) => (
                      <span key={ref} className="git-ref-badge">
                        {ref}
                      </span>
                    ))}
                  </span>
                </span>
              </button>
            ))}
          </div>
          {selected && (
            <div className="git-graph-detail">
              {detailLoading ? (
                <div className="git-diff-loading">{t("graph.loadingDetail")}</div>
              ) : (
                <pre>{detail.slice(0, 120000)}</pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function BaseRefModal({
  channelId,
  currentBase,
  onSelect,
  onClose,
}: {
  channelId: string;
  currentBase: string;
  onSelect: (ref: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("git");
  const [refs, setRefs] = useState<GitRefList | null>(null);
  const [query, setQuery] = useState(currentBase);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api
      .gitRefs(channelId)
      .then((res) => {
        if (live) {
          setRefs(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (live) {
          setError(err instanceof Error ? err.message : t("baseRef.loadFailed"));
          setLoading(false);
        }
      });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      live = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [channelId, onClose, t]);

  const lower = query.trim().toLowerCase();
  const filterItems = (items: string[]) =>
    lower ? items.filter((item) => item.toLowerCase().includes(lower)) : items;

  const branches = filterItems(refs?.branches ?? []);
  const remotes = filterItems(refs?.remoteBranches ?? []);
  const tags = filterItems(refs?.tags ?? []);

  const submitCustom = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    onSelect(trimmed);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal git-ref-modal"
        role="dialog"
        aria-label={t("baseRef.dialogAria")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>{t("baseRef.title")}</h3>
          <button className="icon-btn" aria-label={t("baseRef.closeAria")} onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body">
          <form onSubmit={submitCustom} style={{ display: "flex", gap: "var(--space-sm)" }}>
            <input
              autoFocus
              className="field"
              style={{ flex: 1, minWidth: 0 }}
              placeholder={t("baseRef.placeholder")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" className="btn primary" disabled={!query.trim()}>
              {t("baseRef.compare")}
            </button>
          </form>
          {loading && <div className="git-diff-loading">{t("baseRef.loading")}</div>}
          {error && <div className="git-diff-loading">{error}</div>}
          {!loading && !error && (
            <div className="git-ref-list">
              {branches.length > 0 && (
                <>
                  <div className="git-ref-group-label">{t("baseRef.localBranches")}</div>
                  {branches.map((branch) => (
                    <button
                      type="button"
                      key={`b:${branch}`}
                      className={`git-popover-item ${branch === currentBase ? "active" : ""}`}
                      onClick={() => onSelect(branch)}
                    >
                      <IconGitFork size={13} />
                      <span className="project-text">{branch}</span>
                      {branch === currentBase && <IconCheck size={13} />}
                    </button>
                  ))}
                </>
              )}
              {remotes.length > 0 && (
                <>
                  <div className="git-ref-group-label">{t("baseRef.remoteBranches")}</div>
                  {remotes.map((branch) => (
                    <button
                      type="button"
                      key={`r:${branch}`}
                      className={`git-popover-item ${branch === currentBase ? "active" : ""}`}
                      onClick={() => onSelect(branch)}
                    >
                      <IconGitFork size={13} />
                      <span className="project-text">{branch}</span>
                      {branch === currentBase && <IconCheck size={13} />}
                    </button>
                  ))}
                </>
              )}
              {tags.length > 0 && (
                <>
                  <div className="git-ref-group-label">{t("baseRef.tags")}</div>
                  {tags.map((tag) => (
                    <button
                      type="button"
                      key={`t:${tag}`}
                      className={`git-popover-item ${tag === currentBase ? "active" : ""}`}
                      onClick={() => onSelect(tag)}
                    >
                      <span className="project-text">{tag}</span>
                      {tag === currentBase && <IconCheck size={13} />}
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface GitPanelProps {
  data: ReturnType<typeof useGitWorkspace>;
  channelId: string;
  pr: boolean;
  gitPrefs?: GitPreferences;
  /** Current Gitee connection state; drives the "connect to view PRs" empty state. */
  giteeState?: string;
  /** Opens the settings page on the Git tab (used by the "去连接" action). */
  onOpenGitSettings?: () => void;
  onAnalyzePull?: (text: string) => void;
  onWorktree: () => void;
  onFile: (path: string, line?: number) => void;
  onOpenChanges?: (opts: { scope: GitChangesScope; baseRef?: string; focusPath?: string }) => void;
  onToast?: (msg: string) => void;
  onPrAlertChange?: (count: number) => void;
  dismissedHints?: readonly string[];
  onDismissHint?: (hintId: string) => void;
  onFeatureExplored?: () => void;
}

export function GitPanel(props: GitPanelProps) {
  const { t } = useTranslation("git");
  const {
    data: { git, error, refresh, applyGit },
    channelId,
    pr,
  } = props;

  const [query, setQuery] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [treeView, setTreeView] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(TREE_VIEW_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [stagedOpen, setStagedOpen] = useState(true);
  const [unstagedOpen, setUnstagedOpen] = useState(true);

  const [commitMsg, setCommitMsg] = useState("");
  const [busyAction, setBusyAction] = useState<GitBusyAction | null>(null);
  const [actionError, setActionError] = useState("");

  const [openMenu, setOpenMenu] = useState<"split" | "scope" | "more" | null>(null);
  const [viewMode, setViewMode] = useState<"working" | "compare">("working");
  const [baseRef, setBaseRef] = useState("");
  const [compareData, setCompareData] = useState<GitCompareResult | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareRev, setCompareRev] = useState(0);

  const [showGraph, setShowGraph] = useState(false);
  const [showBaseRefModal, setShowBaseRefModal] = useState(false);
  const [fallbackSelected, setFallbackSelected] = useState<GitChange>();

  const paneRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const commitInputRef = useRef<HTMLTextAreaElement>(null);

  const defaultCompareTarget =
    props.gitPrefs?.defaultCompareBase === "upstream" && git?.upstream
      ? git.upstream
      : git?.baseBranch || "main";
  const effectiveBaseRef = baseRef || defaultCompareTarget;

  useEffect(() => {
    try {
      window.localStorage.setItem(TREE_VIEW_STORAGE_KEY, treeView ? "1" : "0");
    } catch {}
  }, [treeView]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!paneRef.current?.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (showFilter) {
      filterInputRef.current?.focus();
    }
  }, [showFilter]);

  const hasGit = Boolean(git && git.hasGit !== false);
  const hasManagedWorktree = Boolean(
    git &&
      ((git.registeredWorktrees?.length ?? 0) > 0 || (git.worktrees?.length ?? 0) > 1)
  );

  useEffect(() => {
    if (viewMode !== "compare" || !effectiveBaseRef || !hasGit) return;
    let live = true;
    setCompareLoading(true);
    setActionError("");
    api
      .gitCompare(channelId, effectiveBaseRef)
      .then((res) => {
        if (live) {
          setCompareData(res);
          setCompareLoading(false);
        }
      })
      .catch((err) => {
        if (live) {
          setCompareData(null);
          setCompareLoading(false);
          setActionError(err instanceof Error ? err.message : t("common.branchCompareFailed"));
        }
      });
    return () => {
      live = false;
    };
  }, [channelId, viewMode, effectiveBaseRef, compareRev, git?.branch, hasGit, t]);

  const closeFallback = useCallback(() => setFallbackSelected(undefined), []);

  const notify = (msg: string) => {
    props.onToast?.(msg);
  };

  const runAction = async (actionKey: GitBusyAction, fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(actionKey);
    setActionError("");
    try {
      await fn();
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : t("panel.actionFailed", { action: t(`panel.actions.${actionKey}`) })
      );
    } finally {
      setBusyAction(null);
    }
  };

  if (!git && pr) {
    return (
      <CodeHostPullPanel
        channelId={channelId}
        onAnalyze={props.onAnalyzePull}
        onFile={props.onFile}
        onWorktree={props.onWorktree}
        onToast={props.onToast}
        onAlertChange={props.onPrAlertChange}
      />
    );
  }
  if (!git) {
    return (
      <div className="git-line">
        <span className="project-location">{error || t("panel.readingStatus")}</span>
        <button className="icon-btn" title={t("panel.refreshGit")} aria-label={t("panel.refreshGit")} onClick={refresh}>
          <IconRefresh />
        </button>
      </div>
    );
  }

  const allWorkingChanges = git.changes.filter((c) => c.status !== "!");
  const normalizedQuery = query.trim().toLowerCase();
  const matchQuery = (c: GitChange) =>
    !normalizedQuery || c.path.toLowerCase().includes(normalizedQuery);

  const stagedChanges = allWorkingChanges.filter((c) => c.staged);
  const unstagedChanges = allWorkingChanges.filter((c) => c.unstaged);
  const filteredStaged = stagedChanges.filter(matchQuery);
  const filteredUnstaged = unstagedChanges.filter(matchQuery);
  const filteredCompare = (compareData?.changes ?? []).filter(matchQuery);

  const totalAdditions =
    viewMode === "compare"
      ? compareData?.totalAdditions ?? 0
      : git.totalAdditions ?? allWorkingChanges.reduce((sum, c) => sum + (c.additions ?? 0), 0);
  const totalDeletions =
    viewMode === "compare"
      ? compareData?.totalDeletions ?? 0
      : git.totalDeletions ?? allWorkingChanges.reduce((sum, c) => sum + (c.deletions ?? 0), 0);

  const totalFileCount =
    viewMode === "compare" ? compareData?.changes.length ?? 0 : allWorkingChanges.length;

  const openChangesView = (scope: GitChangesScope, focusPath?: string) => {
    if (props.onOpenChanges) {
      props.onOpenChanges({
        scope,
        baseRef: scope === "compare" ? effectiveBaseRef : undefined,
        focusPath,
      });
      return;
    }
    if (focusPath) {
      const target =
        (scope === "compare" ? compareData?.changes : allWorkingChanges)?.find(
          (c) => c.path === focusPath
        );
      if (target) setFallbackSelected(target);
    }
  };

  const handleStage = (paths?: string[]) =>
    runAction("stage", async () => {
      const next = await api.gitStage(channelId, paths);
      applyGit(next);
      notify(
        paths?.length
          ? t(paths.length === 1 ? "panel.toast.stagedFilesOne" : "panel.toast.stagedFilesOther", { count: paths.length })
          : t("panel.toast.stagedAll")
      );
    });

  const handleUnstage = (paths?: string[]) =>
    runAction("unstage", async () => {
      const next = await api.gitUnstage(channelId, paths);
      applyGit(next);
      notify(
        paths?.length
          ? t(paths.length === 1 ? "panel.toast.unstagedFilesOne" : "panel.toast.unstagedFilesOther", { count: paths.length })
          : t("panel.toast.unstagedAll")
      );
    });

  const handleDiscard = async (paths?: string[]) => {
    const promptText = paths?.length
      ? t("panel.discardConfirm.single", { path: paths[0] })
      : t("panel.discardConfirm.all", { count: unstagedChanges.length });
    if (
      !(await confirmDialog(promptText, {
        title: t("panel.discardConfirm.title"),
        confirmLabel: t("panel.discardConfirm.confirmLabel"),
        danger: true,
      }))
    ) {
      return;
    }
    return runAction("discard", async () => {
      const next = await api.gitDiscard(channelId, paths);
      applyGit(next);
      notify(paths?.length ? t("panel.toast.discardedFile") : t("panel.toast.discardedAll"));
    });
  };

  const handleCommit = (options?: { stageAll?: boolean; push?: boolean }) => {
    if (!commitMsg.trim()) {
      commitInputRef.current?.focus();
      setActionError(t("panel.errors.emptyCommitMessage"));
      return;
    }
    return runAction(options?.push ? "commitPush" : "commit", async () => {
      const res = await api.gitCommit(channelId, {
        message: commitMsg.trim(),
        stageAll: options?.stageAll,
        push: options?.push,
      });
      applyGit(res.workspace);
      setCommitMsg("");
      if (viewMode === "compare") setCompareRev((n) => n + 1);
      if (res.pushError) {
        setActionError(t("panel.errors.committedButPushFailed", { hash: res.hash, error: res.pushError }));
        notify(t("panel.toast.committedPushFailed", { hash: res.hash }));
      } else {
        notify(
          res.pushed
            ? t("panel.toast.committedAndPushed", { hash: res.hash })
            : t("panel.toast.committed", { hash: res.hash })
        );
      }
    });
  };

  const handleSync = (action: "push" | "pull" | "fetch") =>
    runAction(action, async () => {
      const res = await api.gitSync(channelId, action);
      applyGit(res.workspace);
      notify(
        action === "push"
          ? t("panel.toast.pushed")
          : action === "pull"
            ? t("panel.toast.pulled")
            : t("panel.toast.fetched")
      );
      if (viewMode === "compare") setCompareRev((n) => n + 1);
    });

  const handleSuggestMessage = () =>
    runAction("suggest", async () => {
      const res = await api.gitSuggestMessage(channelId);
      setCommitMsg(res.message);
      commitInputRef.current?.focus();
    });

  const handleRefreshAll = () => {
    refresh();
    if (viewMode === "compare") setCompareRev((n) => n + 1);
    notify(t("panel.statusRefreshed"));
  };

  // Determine split button primary behavior
  const hasStaged = stagedChanges.length > 0;
  const hasUnstaged = unstagedChanges.length > 0;
  const hasMsg = commitMsg.trim().length > 0;

  let splitLabel = t("panel.split.stageAll");
  let splitIsPrimary = false;
  let splitDisabled = false;
  let splitIcon: React.ReactNode = <IconPlus size={14} />;
  let onSplitMain = () => void handleStage();

  if (busyAction) {
    splitLabel = t(`panel.busy.${busyAction}`);
    splitDisabled = true;
    splitIcon = null;
  } else if (hasStaged) {
    splitLabel = t("panel.split.commitCount", { count: stagedChanges.length });
    splitIsPrimary = hasMsg;
    splitIcon = <IconCheck size={14} />;
    onSplitMain = () => void handleCommit({ stageAll: false });
  } else if (hasUnstaged && hasMsg) {
    splitLabel = t("panel.split.stageAllAndCommit");
    splitIsPrimary = true;
    splitIcon = <IconCheck size={14} />;
    onSplitMain = () => void handleCommit({ stageAll: true });
  } else if (hasUnstaged) {
    splitLabel = t("panel.split.stageAll");
    splitIcon = <IconPlus size={14} />;
    onSplitMain = () => void handleStage();
  } else if (git.ahead > 0) {
    splitLabel = t("panel.split.pushCount", { count: git.ahead });
    splitIsPrimary = true;
    splitIcon = null;
    onSplitMain = () => void handleSync("push");
  } else if (git.behind > 0) {
    splitLabel = t("panel.split.pullCount", { count: git.behind });
    splitIcon = null;
    onSplitMain = () => void handleSync("pull");
  } else {
    splitLabel = t("panel.split.nothingToCommit");
    splitDisabled = true;
    splitIcon = null;
  }

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const renderFileRow = (
    change: GitChange,
    section: "staged" | "unstaged" | "compare",
    depth = 0,
    hideDir = false
  ) => {
    const { name, dir } = splitFilePath(change.path);
    const addCount =
      section === "staged"
        ? change.stagedAdditions ?? change.additions ?? 0
        : section === "unstaged"
          ? change.unstagedAdditions ?? change.additions ?? 0
          : change.additions ?? 0;
    const delCount =
      section === "staged"
        ? change.stagedDeletions ?? change.deletions ?? 0
        : section === "unstaged"
          ? change.unstagedDeletions ?? change.deletions ?? 0
          : change.deletions ?? 0;

    return (
      <div
        key={`${section}:${change.path}`}
        className="git-file-row"
        style={depth > 0 ? { paddingLeft: `calc(var(--space-sm) + ${depth * 14}px)` } : undefined}
      >
        <button
          type="button"
          className="git-file-main"
          title={`${change.originalPath ? `${change.originalPath} → ` : ""}${change.path} · ${t("panel.file.viewDiff")}`}
          onClick={() => openChangesView(section, change.path)}
        >
          <FileTypeIcon name={name} size={13} />
          <span className="git-file-name">{name}</span>
          {!hideDir && dir && <span className="git-file-dir">{dir}</span>}
        </button>

        <span className="git-file-meta">
          <span className="git-row-actions">
            {section === "unstaged" && (
              <>
                <button
                  type="button"
                  className="git-row-btn danger"
                  disabled={Boolean(busyAction)}
                  title={t("common.discardChanges")}
                  aria-label={t("panel.file.discardAria", { path: change.path })}
                  onClick={() => void handleDiscard([change.path])}
                >
                  <IconUndo size={12} />
                </button>
                <button
                  type="button"
                  className="git-row-btn"
                  disabled={Boolean(busyAction)}
                  title={t("common.stage")}
                  aria-label={t("panel.file.stageAria", { path: change.path })}
                  onClick={() => void handleStage([change.path])}
                >
                  <IconPlus size={12} />
                </button>
              </>
            )}
            {section === "staged" && (
              <button
                type="button"
                className="git-row-btn"
                disabled={Boolean(busyAction)}
                title={t("common.unstage")}
                aria-label={t("panel.file.unstageAria", { path: change.path })}
                onClick={() => void handleUnstage([change.path])}
              >
                <IconMinus size={12} />
              </button>
            )}
            {change.status !== "D" && (
              <button
                type="button"
                className="git-row-btn"
                title={t("common.openFile")}
                aria-label={t("common.openPathAria", { path: change.path })}
                onClick={() => props.onFile(change.path)}
              >
                <IconExternalLink size={12} />
              </button>
            )}
          </span>

          {(addCount > 0 || delCount > 0) && (
            <span className="git-stat-pair git-file-stats">
              {addCount > 0 && <span className="git-stat-add">+{formatDiffCount(addCount)}</span>}
              {delCount > 0 && <span className="git-stat-del">-{formatDiffCount(delCount)}</span>}
            </span>
          )}
          <GitMark change={change} />
        </span>
      </div>
    );
  };

  const renderTreeNodes = (
    nodes: GitFileTreeNode[],
    section: "staged" | "unstaged" | "compare",
    depth = 0
  ): React.ReactNode =>
    nodes.map((node) => {
      if (node.kind === "file") {
        return renderFileRow(node.change, section, depth, true);
      }
      const key = `${section}:${node.path}`;
      const collapsed = collapsedDirs.has(key);
      return (
        <React.Fragment key={key}>
          <button
            type="button"
            className="git-tree-folder"
            aria-expanded={!collapsed}
            style={depth > 0 ? { paddingLeft: `calc(var(--space-sm) + ${depth * 14}px)` } : undefined}
            onClick={() => toggleDir(key)}
          >
            {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
            <FolderIcon open={!collapsed} size={13} />
            <span className="git-tree-folder-name" title={node.path}>
              {node.name}
            </span>
            <span className="git-count-muted">{node.fileCount}</span>
          </button>
          {!collapsed && renderTreeNodes(node.children, section, depth + 1)}
        </React.Fragment>
      );
    });

  const renderFileCollection = (
    list: GitChange[],
    section: "staged" | "unstaged" | "compare"
  ) => {
    if (treeView) {
      const tree = buildGitFileTree(list);
      return <div className="git-file-list">{renderTreeNodes(tree, section)}</div>;
    }
    return <div className="git-file-list">{list.map((c) => renderFileRow(c, section))}</div>;
  };

  const codeHostProvider = git.codeHostProvider ?? "github";
  const codeHostName = CODE_HOST_META[codeHostProvider].name;

  const compareLink = git.compareUrl && (
    <a
      className="btn primary xs git-pr-link"
      href={git.compareUrl}
      target="_blank"
      rel="noreferrer"
      title={t("panel.pr.createPrTitle", { host: codeHostName })}
    >
      {t("panel.pr.createPr")}
    </a>
  );

  if (git?.hasGit === false) return null;

  const giteeEmptyState =
    codeHostProvider === "gitee" && (props.giteeState === "not_configured" || props.giteeState === "invalid_token") ? (
      <div className="gh-wb-muted git-host-pr-empty" data-provider="gitee" data-state={props.giteeState}>
        <span>{t("pull.giteeEmptyState.hint")}</span>
        {props.onOpenGitSettings && (
          <button type="button" className="btn xs primary" onClick={props.onOpenGitSettings}>
            {t("pull.giteeEmptyState.action")}
          </button>
        )}
      </div>
    ) : undefined;

  if (pr) {
    return (
      <div className="git-pane" ref={paneRef} data-onboarding-anchor="git-panel-status">
        <div className="git-head-row">
          <button
            type="button"
            className="git-branch-btn"
            onClick={props.onWorktree}
            title={`${git.directory}\n${t("panel.pr.worktreeTitle")}`}
          >
            <IconGitFork size={14} />
            <span className="project-text">{git.branch}</span>
            <IconChevronDown size={12} />
          </button>
          {compareLink}
          <button
            type="button"
            className="git-tool-btn"
            title={t("panel.refreshGit")}
            aria-label={t("panel.refreshGit")}
            onClick={handleRefreshAll}
          >
            <IconRefresh size={14} />
          </button>
        </div>
        <CodeHostPullPanel
          channelId={channelId}
          provider={codeHostProvider}
          repo={codeHostProvider === "gitee" ? git.codeHostRepo : git.githubRepo}
          branch={git.branch}
          emptyState={giteeEmptyState}
          onAnalyze={props.onAnalyzePull}
          onFile={props.onFile}
          onWorktree={props.onWorktree}
          onToast={props.onToast}
          onAlertChange={props.onPrAlertChange}
        />
        <div className="git-summary">
          <strong>
            {git.branch === git.baseBranch
              ? t("panel.pr.onDefaultBranch")
              : git.branch === "(detached)"
                ? t("panel.pr.detachedHead")
                : t("panel.pr.branchComparison")}
          </strong>
          <span>
            {git.branch === git.baseBranch
              ? t("panel.pr.switchToFeatureBranch")
              : git.compareUrl
                ? t("panel.pr.pushedCommitsOnly", { branch: git.branch, base: git.baseBranch || t("panel.pr.defaultBranch") })
                : t("panel.pr.noCompareUrl", { host: codeHostName })}
          </span>
        </div>
        <button type="button" className="btn git-new" data-onboarding-anchor="git-panel-worktrees" onClick={props.onWorktree}>
          <IconGitFork size={14} />
          {t("common.worktreeSelect")}
        </button>
        {git.baseBranch && git.branch !== git.baseBranch && (
          <button
            type="button"
            className="btn"
            onClick={() => openChangesView("compare")}
          >
            {t("panel.pr.viewFullDiffVs", { base: git.baseBranch })}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="git-pane" ref={paneRef} data-onboarding-anchor="git-panel-status">
      {/* Top Row: Branch + Create PR */}
      <div className="git-head-row">
        <button
          type="button"
          className="git-branch-btn"
          data-onboarding-anchor="git-panel-worktrees"
          onClick={props.onWorktree}
          title={`${git.directory}\n${t("panel.pr.worktreeTitle")}`}
        >
          <IconGitFork size={14} />
          <span className="project-text">{git.branch}</span>
          <IconChevronDown size={12} />
        </button>
        {compareLink}
      </div>

      {/* Upstream + Total +/- Stats */}
      <div className="git-totals-row">
        <span className="git-upstream-meta" title={git.upstream || t("panel.upstream.noneTitle")}>
          {git.upstream
            ? `${git.upstream} · ↑${git.ahead} ↓${git.behind}`
            : t("panel.upstream.localBranch")}
        </span>
        {(totalAdditions > 0 || totalDeletions > 0) && (
          <span className="git-stat-pair" title={t("panel.upstream.totalsTitle", { add: totalAdditions, del: totalDeletions })}>
            {totalAdditions > 0 && (
              <span className="git-stat-add">+{formatDiffCount(totalAdditions)}</span>
            )}
            {totalDeletions > 0 && (
              <span className="git-stat-del">-{formatDiffCount(totalDeletions)}</span>
            )}
          </span>
        )}
      </div>

      {hasGit && !hasManagedWorktree && props.onDismissHint && (
        <ContextualHintBanner
          hintId={ONBOARDING_HINT_IDS.gitWorktree}
          dismissedHints={props.dismissedHints}
          icon={<IconGitFork size={14} />}
          title={t("panel.worktreeHintTitle")}
          description={t("panel.worktreeHintDesc")}
          actionLabel={t("panel.worktreeHintAction")}
          onAction={() => {
            props.onFeatureExplored?.();
            props.onWorktree();
          }}
          onDismiss={props.onDismissHint}
        />
      )}

      {/* Commit Message Box + Split Action */}
      <div className="git-commit-box">
        <textarea
          ref={commitInputRef}
          className="git-commit-input"
          placeholder={t("panel.commitBox.placeholder")}
          aria-label={t("panel.commitBox.ariaLabel")}
          value={commitMsg}
          onChange={(e) => setCommitMsg(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              void handleCommit({ stageAll: !hasStaged });
            }
          }}
        />
        <button
          type="button"
          className="git-suggest-btn"
          disabled={Boolean(busyAction) || allWorkingChanges.length === 0}
          title={t("panel.commitBox.suggestTitle")}
          aria-label={t("panel.commitBox.suggestAria")}
          onClick={() => void handleSuggestMessage()}
        >
          <IconSparkles size={14} />
        </button>
      </div>

      <div className="git-split-action">
        <button
          type="button"
          className={`git-split-main ${splitIsPrimary ? "primary-commit" : ""}`}
          disabled={splitDisabled}
          onClick={onSplitMain}
        >
          {splitIcon}
          <span>{splitLabel}</span>
        </button>
        <button
          type="button"
          className={`git-split-caret ${splitIsPrimary ? "primary-commit" : ""}`}
          disabled={Boolean(busyAction)}
          title={t("panel.split.moreActions")}
          aria-label={t("panel.split.moreActions")}
          aria-expanded={openMenu === "split"}
          onClick={() => setOpenMenu((m) => (m === "split" ? null : "split"))}
        >
          <IconChevronDown size={13} />
        </button>
        {openMenu === "split" && (
          <div className="git-popover" role="menu">
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              disabled={!hasStaged || !hasMsg}
              onClick={() => {
                setOpenMenu(null);
                void handleCommit({ stageAll: false });
              }}
            >
              <IconCheck size={13} />
              <span>{t("panel.split.commitStaged")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              disabled={allWorkingChanges.length === 0 || !hasMsg}
              onClick={() => {
                setOpenMenu(null);
                void handleCommit({ stageAll: true });
              }}
            >
              <IconCheck size={13} />
              <span>{t("panel.split.stageAllAndCommit")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              disabled={allWorkingChanges.length === 0 || !hasMsg}
              onClick={() => {
                setOpenMenu(null);
                void handleCommit({ stageAll: !hasStaged, push: true });
              }}
            >
              <IconCheck size={13} />
              <span>{t("panel.split.commitAndPush")}</span>
            </button>
            <div className="git-popover-sep" />
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              disabled={!hasUnstaged}
              onClick={() => {
                setOpenMenu(null);
                void handleStage();
              }}
            >
              <IconPlus size={13} />
              <span>{t("panel.split.stageAll")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              disabled={!hasStaged}
              onClick={() => {
                setOpenMenu(null);
                void handleUnstage();
              }}
            >
              <IconMinus size={13} />
              <span>{t("panel.split.unstageAll")}</span>
            </button>
            <div className="git-popover-sep" />
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              onClick={() => {
                setOpenMenu(null);
                void handleSync("push");
              }}
            >
              <span>{t("panel.split.push")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              onClick={() => {
                setOpenMenu(null);
                void handleSync("pull");
              }}
            >
              <span>{t("panel.split.pull")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="git-popover-item"
              onClick={() => {
                setOpenMenu(null);
                void handleSync("fetch");
              }}
            >
              <span>{t("panel.split.fetch")}</span>
            </button>
          </div>
        )}
      </div>

      {actionError && (
        <div className="git-error-banner" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="git-row-btn"
            aria-label={t("panel.commitBox.dismissErrorAria")}
            onClick={() => setActionError("")}
          >
            <IconClose size={12} />
          </button>
        </div>
      )}

      {/* All Changes Toolbar */}
      <div className="git-toolbar">
        <div className="git-scope-wrap">
          <button
            type="button"
            className="git-scope-btn"
            aria-expanded={openMenu === "scope"}
            onClick={() => setOpenMenu((m) => (m === "scope" ? null : "scope"))}
          >
            <span className="git-scope-label">
              {viewMode === "compare" ? t("common.compareRef", { ref: effectiveBaseRef }) : t("common.allChanges")}
            </span>
            <IconChevronDown size={12} />
            <span className="git-count-muted">{totalFileCount}</span>
          </button>
          {openMenu === "scope" && (
            <div className="git-popover align-left" role="menu">
              <button
                type="button"
                role="menuitem"
                className={`git-popover-item ${viewMode === "working" ? "active" : ""}`}
                onClick={() => {
                  setViewMode("working");
                  setOpenMenu(null);
                }}
              >
                <span>{t("panel.scope.workingTree")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={`git-popover-item ${viewMode === "compare" ? "active" : ""}`}
                onClick={() => {
                  setViewMode("compare");
                  setOpenMenu(null);
                }}
              >
                <span>{t("panel.scope.compareBaseRef", { ref: effectiveBaseRef })}</span>
              </button>
              <div className="git-popover-sep" />
              <button
                type="button"
                role="menuitem"
                className="git-popover-item"
                onClick={() => {
                  setOpenMenu(null);
                  setShowBaseRefModal(true);
                }}
              >
                <IconSliders size={13} />
                <span>{t("panel.scope.changeBaseRef")}</span>
              </button>
            </div>
          )}
        </div>

        <div className="git-toolbar-actions">
          <button
            type="button"
            className={`git-tool-btn ${showFilter || query ? "active" : ""}`}
            title={t("panel.toolbar.filterByFile")}
            aria-label={t("panel.toolbar.filterByFile")}
            aria-pressed={showFilter}
            onClick={() => {
              setShowFilter((v) => {
                if (v) setQuery("");
                return !v;
              });
            }}
          >
            <IconSearch size={14} />
          </button>
          <button
            type="button"
            className={`git-tool-btn ${treeView ? "active" : ""}`}
            title={treeView ? t("panel.toolbar.viewAsList") : t("panel.toolbar.viewAsTree")}
            aria-label={treeView ? t("panel.toolbar.viewAsList") : t("panel.toolbar.viewAsTree")}
            aria-pressed={treeView}
            onClick={() => setTreeView((v) => !v)}
          >
            {treeView ? <IconListTree size={14} /> : <IconFolderTree size={14} />}
          </button>
          <div className="git-more-wrap">
            <button
              type="button"
              className={`git-tool-btn ${openMenu === "more" ? "active" : ""}`}
              title={t("panel.toolbar.moreActions")}
              aria-label={t("panel.toolbar.moreActions")}
              aria-expanded={openMenu === "more"}
              onClick={() => setOpenMenu((m) => (m === "more" ? null : "more"))}
            >
              <IconMoreHorizontal size={14} />
            </button>
            {openMenu === "more" && (
              <div className="git-popover" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="git-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setShowGraph(true);
                  }}
                >
                  <IconGitGraph size={14} />
                  <span>{t("panel.toolbar.graph")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="git-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setShowBaseRefModal(true);
                  }}
                >
                  <IconSliders size={14} />
                  <span>{t("panel.scope.changeBaseRef")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="git-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    handleRefreshAll();
                  }}
                >
                  <IconRefresh size={14} />
                  <span>{t("panel.toolbar.refreshCompare")}</span>
                </button>
                <div className="git-popover-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="git-popover-item"
                  onClick={() => {
                    setOpenMenu(null);
                    props.onWorktree();
                  }}
                >
                  <IconGitFork size={14} />
                  <span>{t("common.worktreeSelect")}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Inline File Filter Input */}
      {showFilter && (
        <div className="git-filter-bar">
          <IconSearch size={13} />
          <input
            ref={filterInputRef}
            className="git-filter-input"
            aria-label={t("panel.toolbar.filterByFile")}
            placeholder={t("panel.toolbar.filterPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQuery("");
                setShowFilter(false);
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="git-row-btn"
              title={t("panel.toolbar.clearFilter")}
              aria-label={t("panel.toolbar.clearFilter")}
              onClick={() => setQuery("")}
            >
              <IconClose size={12} />
            </button>
          )}
        </div>
      )}

      {/* Changes Lists */}
      <div data-onboarding-anchor="git-panel-changes" style={{ display: "contents" }}>
      {viewMode === "compare" ? (
        <div className="git-section">
          <div className="git-section-header">
            <span className="git-section-toggle">
              <span>{t("panel.sections.vsRef", { ref: effectiveBaseRef })}</span>
              <span className="git-count-muted">{filteredCompare.length}</span>
            </span>
            <div className="git-section-actions">
              <button
                type="button"
                className="git-view-all-btn"
                disabled={filteredCompare.length === 0}
                onClick={() => openChangesView("compare")}
              >
                {t("common.viewAll")}
              </button>
            </div>
          </div>
          {compareLoading ? (
            <div className="git-empty-state">{t("panel.sections.computingDiff")}</div>
          ) : filteredCompare.length > 0 ? (
            renderFileCollection(filteredCompare, "compare")
          ) : (
            <div className="git-empty-state">
              {query ? t("common.noMatchingFiles") : t("panel.sections.noDiffVsRef", { ref: effectiveBaseRef })}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Staged Changes Section */}
          {(() => {
            const stagedSection = stagedChanges.length > 0 ? (
              <div key="staged" className="git-section" data-onboarding-anchor="git-panel-diff">
                <div className="git-section-header">
                  <button
                    type="button"
                    className="git-section-toggle"
                    aria-expanded={stagedOpen}
                    onClick={() => setStagedOpen((v) => !v)}
                  >
                    <span>{t("panel.sections.staged")}</span>
                    <span className="git-count-muted">{filteredStaged.length}</span>
                    {stagedOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  </button>
                  <div className="git-section-actions">
                    <button
                      type="button"
                      className="git-row-btn"
                      disabled={Boolean(busyAction)}
                      title={t("common.unstageAll")}
                      aria-label={t("common.unstageAll")}
                      onClick={() => void handleUnstage()}
                    >
                      <IconMinus size={13} />
                    </button>
                    <button
                      type="button"
                      className="git-view-all-btn"
                      onClick={() => openChangesView("staged")}
                    >
                      {t("common.viewAll")}
                    </button>
                  </div>
                </div>
                {stagedOpen && renderFileCollection(filteredStaged, "staged")}
              </div>
            ) : null;

            const unstagedSection = unstagedChanges.length > 0 ? (
              <div key="unstaged" className="git-section">
                <div className="git-section-header">
                  <button
                    type="button"
                    className="git-section-toggle"
                    aria-expanded={unstagedOpen}
                    onClick={() => setUnstagedOpen((v) => !v)}
                  >
                    <span>{t("panel.sections.changes")}</span>
                    <span className="git-count-muted">{filteredUnstaged.length}</span>
                    {unstagedOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  </button>
                  <div className="git-section-actions">
                    <button
                      type="button"
                      className="git-row-btn danger"
                      disabled={Boolean(busyAction)}
                      title={t("panel.sections.discardAll")}
                      aria-label={t("panel.sections.discardAll")}
                      onClick={() => void handleDiscard()}
                    >
                      <IconUndo size={13} />
                    </button>
                    <button
                      type="button"
                      className="git-row-btn"
                      disabled={Boolean(busyAction)}
                      title={t("panel.sections.stageAll")}
                      aria-label={t("panel.sections.stageAll")}
                      onClick={() => void handleStage()}
                    >
                      <IconPlus size={13} />
                    </button>
                    <button
                      type="button"
                      className="git-view-all-btn"
                      onClick={() => openChangesView("unstaged")}
                    >
                      {t("common.viewAll")}
                    </button>
                  </div>
                </div>
                {unstagedOpen && renderFileCollection(filteredUnstaged, "unstaged")}
              </div>
            ) : null;

            return props.gitPrefs?.scmGroupOrder === "changes-first"
              ? [unstagedSection, stagedSection]
              : [stagedSection, unstagedSection];
          })()}

          {allWorkingChanges.length === 0 && (
            <div className="git-empty-state">{t("panel.sections.cleanWorkingTree")}</div>
          )}
          {allWorkingChanges.length > 0 &&
            query &&
            filteredStaged.length === 0 &&
            filteredUnstaged.length === 0 && (
              <div className="git-empty-state">{t("panel.sections.noFilesMatching", { query })}</div>
            )}
        </>
      )}
      </div>

      {showGraph && <GitGraphModal channelId={channelId} onClose={() => setShowGraph(false)} />}
      {showBaseRefModal && (
        <BaseRefModal
          channelId={channelId}
          currentBase={effectiveBaseRef}
          onSelect={(ref) => {
            setBaseRef(ref);
            setViewMode("compare");
            setCompareRev((n) => n + 1);
            setShowBaseRefModal(false);
          }}
          onClose={() => setShowBaseRefModal(false)}
        />
      )}
      {fallbackSelected && (
        <DiffPreview
          change={fallbackSelected}
          channelId={channelId}
          baseRef={viewMode === "compare" ? effectiveBaseRef : undefined}
          onClose={closeFallback}
        />
      )}
    </div>
  );
}
