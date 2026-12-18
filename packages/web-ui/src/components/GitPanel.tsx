import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitChange,
  GitCommitEntry,
  GitCompareResult,
  GitRefList,
  GitWorkspace,
} from "@haoagent/shared";
import { api } from "../api.js";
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
import { GitHubPullPanel } from "./GitHubPullPanel.js";

const TREE_VIEW_STORAGE_KEY = "haoagent:gitTreeView";

const labels = {
  M: "已修改",
  U: "未跟踪",
  D: "已删除",
  A: "已添加",
  R: "已重命名",
  C: "已复制",
  "!": "已忽略",
  conflict: "冲突",
};

export function GitMark({ change }: { change: GitChange }) {
  const label =
    labels[change.status] +
    (change.staged ? (change.unstaged ? " · 部分暂存" : " · 已暂存") : "");
  return (
    <span className="git-mark" data-status={change.status} title={label}>
      {change.status === "conflict" ? "!" : change.status === "!" ? "⊘" : change.status}
    </span>
  );
}

export function useGitWorkspace(channelId: string | undefined, directory: string, trigger: string) {
  const [result, setResult] = useState<{
    id: string;
    directory: string;
    git?: GitWorkspace;
    error?: string;
  }>();
  const [revision, refresh] = React.useReducer((n) => n + 1, 0);

  useEffect(() => {
    if (!channelId) return;
    let request = 0;
    const load = () => {
      const token = ++request;
      api
        .gitWorkspace("channels", channelId)
        .then((git) => {
          if (token === request) setResult({ id: channelId, directory, git });
        })
        .catch((e) => {
          if (token === request) setResult({ id: channelId, directory, error: e.message });
        });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      request++;
      window.removeEventListener("focus", load);
    };
  }, [channelId, directory, trigger, revision]);

  const applyGit = useCallback(
    (git: GitWorkspace) => {
      if (!channelId) return;
      setResult({ id: channelId, directory, git });
    },
    [channelId, directory]
  );

  const current =
    result?.id === channelId && result?.directory === directory ? result : undefined;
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
  const [text, setText] = useState("加载差异…");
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
        aria-label="文件差异"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 className="project-text" title={change.path}>
            {change.path}
          </h3>
          <button className="icon-btn" autoFocus aria-label="关闭差异" onClick={onClose}>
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
          {lines.length > 4000 && "仅显示前 4000 行"}
        </pre>
      </div>
    </div>
  );
}

function formatRelativeDate(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const diffMin = Math.floor((Date.now() - time) / 60000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return iso.slice(0, 10);
}

function GitGraphModal({ channelId, onClose }: { channelId: string; onClose: () => void }) {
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
        setError(err instanceof Error ? err.message : "加载提交图谱失败");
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
  }, [channelId, onClose]);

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
          setDetail(err instanceof Error ? err.message : "无法读取提交详情");
          setDetailLoading(false);
        }
      });
    return () => {
      live = false;
    };
  }, [channelId, selected]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal git-graph-modal"
        role="dialog"
        aria-label="Git 提交图谱"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 className="project-text">提交图谱</h3>
          <button className="icon-btn" autoFocus aria-label="关闭提交图谱" onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <div className={`git-graph-body ${selected ? "with-detail" : ""}`}>
          <div className="git-graph-list">
            {loading && <div className="git-diff-loading">正在加载提交记录…</div>}
            {error && <div className="git-diff-loading">{error}</div>}
            {!loading && !error && commits.length === 0 && (
              <div className="git-diff-loading">暂无提交记录</div>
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
                    <span>{formatRelativeDate(commit.date)}</span>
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
                <div className="git-diff-loading">正在加载提交差异…</div>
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
          setError(err instanceof Error ? err.message : "读取引用列表失败");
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
  }, [channelId, onClose]);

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
        aria-label="更改基础参考"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>更改基础参考</h3>
          <button className="icon-btn" aria-label="关闭" onClick={onClose}>
            <IconClose />
          </button>
        </div>
        <div className="modal-body">
          <form onSubmit={submitCustom} style={{ display: "flex", gap: "var(--space-sm)" }}>
            <input
              autoFocus
              className="field"
              style={{ flex: 1, minWidth: 0 }}
              placeholder="输入分支、标签或提交（如 main、HEAD~1）"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="submit" className="btn primary" disabled={!query.trim()}>
              比较
            </button>
          </form>
          {loading && <div className="git-diff-loading">正在加载分支与标签…</div>}
          {error && <div className="git-diff-loading">{error}</div>}
          {!loading && !error && (
            <div className="git-ref-list">
              {branches.length > 0 && (
                <>
                  <div className="git-ref-group-label">本地分支</div>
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
                  <div className="git-ref-group-label">远程分支</div>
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
                  <div className="git-ref-group-label">标签</div>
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
  onAnalyzePull?: (text: string) => void;
  onWorktree: () => void;
  onFile: (path: string) => void;
  onOpenChanges?: (opts: { scope: GitChangesScope; baseRef?: string; focusPath?: string }) => void;
  onToast?: (msg: string) => void;
}

export function GitPanel(props: GitPanelProps) {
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
  const [busyAction, setBusyAction] = useState<string | null>(null);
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

  const effectiveBaseRef = baseRef || git?.baseBranch || "main";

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

  useEffect(() => {
    if (viewMode !== "compare" || !effectiveBaseRef) return;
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
          setActionError(err instanceof Error ? err.message : "分支比较失败");
        }
      });
    return () => {
      live = false;
    };
  }, [channelId, viewMode, effectiveBaseRef, compareRev, git?.branch]);

  const closeFallback = useCallback(() => setFallbackSelected(undefined), []);

  const notify = (msg: string) => {
    props.onToast?.(msg);
  };

  const runAction = async (label: string, fn: () => Promise<void>) => {
    if (busyAction) return;
    setBusyAction(label);
    setActionError("");
    try {
      await fn();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : `${label}失败`);
    } finally {
      setBusyAction(null);
    }
  };

  if (!git && pr) return <GitHubPullPanel channelId={channelId} onAnalyze={props.onAnalyzePull} />;
  if (!git) {
    return (
      <div className="git-line">
        <span className="project-location">{error || "正在读取 Git 状态…"}</span>
        <button className="icon-btn" title="刷新 Git" aria-label="刷新 Git" onClick={refresh}>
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
    runAction("暂存", async () => {
      const next = await api.gitStage(channelId, paths);
      applyGit(next);
      notify(paths?.length ? `已暂存 ${paths.length} 个文件` : "已暂存全部更改");
    });

  const handleUnstage = (paths?: string[]) =>
    runAction("取消暂存", async () => {
      const next = await api.gitUnstage(channelId, paths);
      applyGit(next);
      notify(paths?.length ? `已取消暂存 ${paths.length} 个文件` : "已取消暂存全部更改");
    });

  const handleDiscard = async (paths?: string[]) => {
    const promptText = paths?.length
      ? `确定丢弃「${paths[0]}」的未暂存更改吗？未跟踪文件将被删除且无法恢复。`
      : `确定丢弃全部 ${unstagedChanges.length} 个未暂存更改吗？未跟踪文件将被删除且无法恢复。`;
    if (
      !(await confirmDialog(promptText, {
        title: "丢弃未暂存更改",
        confirmLabel: "丢弃更改",
        danger: true,
      }))
    ) {
      return;
    }
    return runAction("丢弃更改", async () => {
      const next = await api.gitDiscard(channelId, paths);
      applyGit(next);
      notify(paths?.length ? "已丢弃文件更改" : "已丢弃全部未暂存更改");
    });
  };

  const handleCommit = (options?: { stageAll?: boolean; push?: boolean }) => {
    if (!commitMsg.trim()) {
      commitInputRef.current?.focus();
      setActionError("请先在上方输入框填写提交信息");
      return;
    }
    return runAction(options?.push ? "提交并推送" : "提交", async () => {
      const res = await api.gitCommit(channelId, {
        message: commitMsg.trim(),
        stageAll: options?.stageAll,
        push: options?.push,
      });
      applyGit(res.workspace);
      setCommitMsg("");
      if (viewMode === "compare") setCompareRev((n) => n + 1);
      if (res.pushError) {
        setActionError(`已提交 ${res.hash}，但推送失败：${res.pushError}`);
        notify(`已提交 ${res.hash}，推送失败可重试推送`);
      } else {
        notify(res.pushed ? `已提交 ${res.hash} 并推送` : `已提交 ${res.hash}`);
      }
    });
  };

  const handleSync = (action: "push" | "pull" | "fetch") =>
    runAction(action === "push" ? "推送" : action === "pull" ? "拉取" : "获取", async () => {
      const res = await api.gitSync(channelId, action);
      applyGit(res.workspace);
      notify(action === "push" ? "推送完成" : action === "pull" ? "拉取完成" : "已同步远程引用");
      if (viewMode === "compare") setCompareRev((n) => n + 1);
    });

  const handleSuggestMessage = () =>
    runAction("生成提交信息", async () => {
      const res = await api.gitSuggestMessage(channelId);
      setCommitMsg(res.message);
      commitInputRef.current?.focus();
    });

  const handleRefreshAll = () => {
    refresh();
    if (viewMode === "compare") setCompareRev((n) => n + 1);
    notify("已刷新 Git 状态");
  };

  // Determine split button primary behavior
  const hasStaged = stagedChanges.length > 0;
  const hasUnstaged = unstagedChanges.length > 0;
  const hasMsg = commitMsg.trim().length > 0;

  let splitLabel = "全部暂存";
  let splitIsPrimary = false;
  let splitDisabled = false;
  let splitIcon: React.ReactNode = <IconPlus size={14} />;
  let onSplitMain = () => void handleStage();

  if (busyAction) {
    splitLabel = `${busyAction}中…`;
    splitDisabled = true;
    splitIcon = null;
  } else if (hasStaged) {
    splitLabel = `提交 (${stagedChanges.length})`;
    splitIsPrimary = hasMsg;
    splitIcon = <IconCheck size={14} />;
    onSplitMain = () => void handleCommit({ stageAll: false });
  } else if (hasUnstaged && hasMsg) {
    splitLabel = "全部暂存并提交";
    splitIsPrimary = true;
    splitIcon = <IconCheck size={14} />;
    onSplitMain = () => void handleCommit({ stageAll: true });
  } else if (hasUnstaged) {
    splitLabel = "全部暂存";
    splitIcon = <IconPlus size={14} />;
    onSplitMain = () => void handleStage();
  } else if (git.ahead > 0) {
    splitLabel = `推送 (${git.ahead})`;
    splitIsPrimary = true;
    splitIcon = null;
    onSplitMain = () => void handleSync("push");
  } else if (git.behind > 0) {
    splitLabel = `拉取 (${git.behind})`;
    splitIcon = null;
    onSplitMain = () => void handleSync("pull");
  } else {
    splitLabel = "暂无待提交更改";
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
          title={`${change.originalPath ? `${change.originalPath} → ` : ""}${change.path} · 查看差异`}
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
                  title="丢弃更改"
                  aria-label={`丢弃 ${change.path}`}
                  onClick={() => void handleDiscard([change.path])}
                >
                  <IconUndo size={12} />
                </button>
                <button
                  type="button"
                  className="git-row-btn"
                  disabled={Boolean(busyAction)}
                  title="暂存"
                  aria-label={`暂存 ${change.path}`}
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
                title="取消暂存"
                aria-label={`取消暂存 ${change.path}`}
                onClick={() => void handleUnstage([change.path])}
              >
                <IconMinus size={12} />
              </button>
            )}
            {change.status !== "D" && (
              <button
                type="button"
                className="git-row-btn"
                title="打开文件"
                aria-label={`打开 ${change.path}`}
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

  const compareLink = git.compareUrl && (
    <a
      className="btn primary xs git-pr-link"
      href={git.compareUrl}
      target="_blank"
      rel="noreferrer"
      title="在 GitHub 创建 Pull Request"
    >
      创建 PR
    </a>
  );

  if (pr) {
    return (
      <div className="git-pane" ref={paneRef}>
        <div className="git-head-row">
          <button
            type="button"
            className="git-branch-btn"
            onClick={props.onWorktree}
            title={`${git.directory}\n选择或新建 Worktree`}
          >
            <IconGitFork size={14} />
            <span className="project-text">{git.branch}</span>
            <IconChevronDown size={12} />
          </button>
          {compareLink}
          <button
            type="button"
            className="git-tool-btn"
            title="刷新 Git"
            aria-label="刷新 Git"
            onClick={handleRefreshAll}
          >
            <IconRefresh size={14} />
          </button>
        </div>
        <GitHubPullPanel channelId={channelId} repo={git.githubRepo} onAnalyze={props.onAnalyzePull} />
        <div className="git-summary">
          <strong>
            {git.branch === git.baseBranch
              ? "在默认分支上"
              : git.branch === "(detached)"
                ? "HEAD 已分离"
                : "分支比较"}
          </strong>
          <span>
            {git.branch === git.baseBranch
              ? "请在创建 PR 之前切换到功能分支"
              : git.compareUrl
                ? `${git.branch} → ${git.baseBranch || "默认分支"} · 仅比较已推送的提交`
                : "当前分支没有可用的 GitHub 比较地址"}
          </span>
        </div>
        <button type="button" className="btn git-new" onClick={props.onWorktree}>
          <IconGitFork size={14} />
          新建或选择 Worktree
        </button>
        {git.baseBranch && git.branch !== git.baseBranch && (
          <button
            type="button"
            className="btn"
            onClick={() => openChangesView("compare")}
          >
            查看相对 {git.baseBranch} 的完整差异
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="git-pane" ref={paneRef}>
      {/* Top Row: Branch + Create PR */}
      <div className="git-head-row">
        <button
          type="button"
          className="git-branch-btn"
          onClick={props.onWorktree}
          title={`${git.directory}\n选择或新建 Worktree`}
        >
          <IconGitFork size={14} />
          <span className="project-text">{git.branch}</span>
          <IconChevronDown size={12} />
        </button>
        {compareLink}
      </div>

      {/* Upstream + Total +/- Stats */}
      <div className="git-totals-row">
        <span className="git-upstream-meta" title={git.upstream || "未设置上游分支"}>
          {git.upstream
            ? `${git.upstream} · ↑${git.ahead} ↓${git.behind}`
            : "本地分支"}
        </span>
        {(totalAdditions > 0 || totalDeletions > 0) && (
          <span className="git-stat-pair" title={`共新增 ${totalAdditions} 行，删除 ${totalDeletions} 行`}>
            {totalAdditions > 0 && (
              <span className="git-stat-add">+{formatDiffCount(totalAdditions)}</span>
            )}
            {totalDeletions > 0 && (
              <span className="git-stat-del">-{formatDiffCount(totalDeletions)}</span>
            )}
          </span>
        )}
      </div>

      {/* Commit Message Box + Split Action */}
      <div className="git-commit-box">
        <textarea
          ref={commitInputRef}
          className="git-commit-input"
          placeholder="信息"
          aria-label="提交信息"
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
          title="根据当前更改生成提交信息"
          aria-label="生成提交信息"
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
          title="更多提交与同步操作"
          aria-label="更多提交与同步操作"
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
              <span>提交已暂存更改</span>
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
              <span>全部暂存并提交</span>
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
              <span>提交并推送</span>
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
              <span>全部暂存</span>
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
              <span>取消暂存全部</span>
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
              <span>推送 (Push)</span>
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
              <span>拉取 (Pull)</span>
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
              <span>获取远程更新 (Fetch)</span>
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
            aria-label="关闭错误提示"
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
              {viewMode === "compare" ? `对比 ${effectiveBaseRef}` : "所有更改"}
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
                <span>所有更改（工作区）</span>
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
                <span>对比基础参考 ({effectiveBaseRef})</span>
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
                <span>更改基础参考…</span>
              </button>
            </div>
          )}
        </div>

        <div className="git-toolbar-actions">
          <button
            type="button"
            className={`git-tool-btn ${showFilter || query ? "active" : ""}`}
            title="按文件名筛选"
            aria-label="按文件名筛选"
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
            title={treeView ? "以列表查看" : "以树形查看"}
            aria-label={treeView ? "以列表查看" : "以树形查看"}
            aria-pressed={treeView}
            onClick={() => setTreeView((v) => !v)}
          >
            {treeView ? <IconListTree size={14} /> : <IconFolderTree size={14} />}
          </button>
          <div className="git-more-wrap">
            <button
              type="button"
              className={`git-tool-btn ${openMenu === "more" ? "active" : ""}`}
              title="更多源代码管理操作"
              aria-label="更多源代码管理操作"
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
                  <span>图谱</span>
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
                  <span>更改基础参考…</span>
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
                  <span>刷新分支比较</span>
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
                  <span>新建或选择 Worktree</span>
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
            aria-label="按文件名筛选"
            placeholder="按文件名筛选…"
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
              title="清除筛选"
              aria-label="清除筛选"
              onClick={() => setQuery("")}
            >
              <IconClose size={12} />
            </button>
          )}
        </div>
      )}

      {/* Changes Lists */}
      {viewMode === "compare" ? (
        <div className="git-section">
          <div className="git-section-header">
            <span className="git-section-toggle">
              <span>相对 {effectiveBaseRef}</span>
              <span className="git-count-muted">{filteredCompare.length}</span>
            </span>
            <div className="git-section-actions">
              <button
                type="button"
                className="git-view-all-btn"
                disabled={filteredCompare.length === 0}
                onClick={() => openChangesView("compare")}
              >
                查看全部
              </button>
            </div>
          </div>
          {compareLoading ? (
            <div className="git-empty-state">正在计算分支差异…</div>
          ) : filteredCompare.length > 0 ? (
            renderFileCollection(filteredCompare, "compare")
          ) : (
            <div className="git-empty-state">
              {query ? "没有匹配的更改文件" : `相对 ${effectiveBaseRef} 没有差异`}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Staged Changes Section */}
          {stagedChanges.length > 0 && (
            <div className="git-section">
              <div className="git-section-header">
                <button
                  type="button"
                  className="git-section-toggle"
                  aria-expanded={stagedOpen}
                  onClick={() => setStagedOpen((v) => !v)}
                >
                  <span>已暂存的更改</span>
                  <span className="git-count-muted">{filteredStaged.length}</span>
                  {stagedOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                </button>
                <div className="git-section-actions">
                  <button
                    type="button"
                    className="git-row-btn"
                    disabled={Boolean(busyAction)}
                    title="取消暂存全部"
                    aria-label="取消暂存全部"
                    onClick={() => void handleUnstage()}
                  >
                    <IconMinus size={13} />
                  </button>
                  <button
                    type="button"
                    className="git-view-all-btn"
                    onClick={() => openChangesView("staged")}
                  >
                    查看全部
                  </button>
                </div>
              </div>
              {stagedOpen && renderFileCollection(filteredStaged, "staged")}
            </div>
          )}

          {/* Unstaged Changes Section */}
          {unstagedChanges.length > 0 && (
            <div className="git-section">
              <div className="git-section-header">
                <button
                  type="button"
                  className="git-section-toggle"
                  aria-expanded={unstagedOpen}
                  onClick={() => setUnstagedOpen((v) => !v)}
                >
                  <span>更改</span>
                  <span className="git-count-muted">{filteredUnstaged.length}</span>
                  {unstagedOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                </button>
                <div className="git-section-actions">
                  <button
                    type="button"
                    className="git-row-btn danger"
                    disabled={Boolean(busyAction)}
                    title="全部丢弃"
                    aria-label="全部丢弃"
                    onClick={() => void handleDiscard()}
                  >
                    <IconUndo size={13} />
                  </button>
                  <button
                    type="button"
                    className="git-row-btn"
                    disabled={Boolean(busyAction)}
                    title="暂存全部"
                    aria-label="暂存全部"
                    onClick={() => void handleStage()}
                  >
                    <IconPlus size={13} />
                  </button>
                  <button
                    type="button"
                    className="git-view-all-btn"
                    onClick={() => openChangesView("unstaged")}
                  >
                    查看全部
                  </button>
                </div>
              </div>
              {unstagedOpen && renderFileCollection(filteredUnstaged, "unstaged")}
            </div>
          )}

          {allWorkingChanges.length === 0 && (
            <div className="git-empty-state">工作区干净，暂无未提交更改</div>
          )}
          {allWorkingChanges.length > 0 &&
            query &&
            filteredStaged.length === 0 &&
            filteredUnstaged.length === 0 && (
              <div className="git-empty-state">没有匹配 “{query}” 的文件</div>
            )}
        </>
      )}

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
