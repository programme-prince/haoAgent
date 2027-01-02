import { fileDrag, fileListDrag } from "../terminal-files.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  RUNTIME_SHORT_LABELS,
  GROUP_SCAFFOLD_FILES,
  type AutomationRecord,
  type BotConfig,
  type BotFileNode,
  type ChannelRecord,
  type ExternalAgentSessionRecord,
  type GlobalMcpServerRecord,
  type LocalSkillInfo,
  type MessageRecord,
  type ProjectRecord,
  type RuntimeHealthInfo,
  type SystemInfoResponse,
  type WorkItemRecord,
} from "@haoagent/shared";
import { api, ApiError, downloadRemoteFileBridge, getChannelFileDownloadUrl, type FileTreeAction, type FileTreeBatchAction, type FileTreeBatchResult, type FileTreeMoveConflictStrategy, type FileTreeScope } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import {
  FILE_TREE_DRAG_MIME,
  canDropTreeItemsOnDir,
  clearActiveFileTreeDrag,
  getActiveFileTreeDrag,
  hasFileTreeDragMime,
  parentDirOf,
  parseFileTreeDragPayload,
  rewriteMovedPath,
  setActiveFileTreeDrag,
  type DraggedTreeItem,
  type FileTreeDragPayload,
} from "../file-tree-drag.js";
import { findExpandedLazyDirs, hydrateExpandedLazyDirs, mergeLazySubtree } from "../chat-files.js";
import { baseNameSelection, validateRename } from "../file-tree-rename.js";
import { matchShortcutEvent, resolveShortcutChord } from "../shortcuts/registry.js";
import {
  EMPTY_FILE_TREE_SELECTION,
  collectFilterAncestorPaths,
  collectTreePaths,
  dedupeNestedNodes,
  flattenVisiblePaths,
  orderSelectedNodes,
  pruneSelection,
  resolveContextSelection,
  resolveDeleteKeyTargets,
  selectAllVisible,
  selectPlain,
  selectRange,
  toggleSelect,
  type FileTreeSelectionState,
} from "../file-tree-selection.js";
import { BotAvatar, GroupAvatar } from "./BotAvatar.js";
import { AgentHistoryPanel } from "./AgentHistoryPanel.js";
import { CollaborationTimeline } from "./CollaborationTimeline.js";
import { GitMark, GitPanel, type useGitWorkspace } from "./GitPanel.js";
import type { GitChangesScope } from "./GitChangesPane.js";
import { useIdleScrollbar } from "../use-idle-scrollbar.js";
import { FileTreeActionDialog, FileTreeMenu, type FileTreeMenuTarget } from "./FileTreeMenu.js";
import {
  computeVirtualWindow,
  FILE_TREE_ROW_HEIGHT,
  flattenTreeForVirtualList,
  isDotfileName,
  VIRTUALIZE_MIN_ROWS,
} from "./file-tree-view.js";
import { FilePanelSearch } from "./FilePanelSearch.js";
import { mapTreePathToSearchScope } from "../file-search.js";
import { FileTypeIcon, FolderIcon } from "./FileTypeIcon.js";
import { GroupMembersModal } from "./GroupMembersModal.js";
import { GroupDigestPanel } from "./GroupDigestPanel.js";
import {
  compactPathLabel,
  InspectorAutomationsSubview,
  InspectorBotSettingsSubview,
  InspectorGroupSettingsSubview,
  InspectorMemorySubview,
  InspectorWorkItemsSection,
} from "./InspectorSubviews.js";
import {
  IconBrain,
  IconCheck,
  IconClock,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconFile,
  IconFilter,
  IconFolder,
  IconGroup,
  IconGitFork,
  IconCheckSquare,
  IconHome,
  IconListTree,
  IconMoreHorizontal,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSparkles,
  IconTimeline,
  IconTrash,
  IconZap,
} from "../icons.js";

export type InspectorTab = "overview" | "timeline" | "files" | "git" | "pr" | "agent-history";

/**
 * 计算实际展示的 tab。项目会话默认落在「文件」，但用户显式点过「主页」后要尊重该选择，
 * 否则项目会话里永远看不到主页（事项列表挂在这里）。
 */
export function computeBotDmChannelSignature(
  channels: ReadonlyArray<Pick<ChannelRecord, "id" | "type" | "memberBotIds">>,
  botId: string | undefined,
  scopedItems: boolean
): string {
  if (scopedItems || !botId) return "";
  return channels
    .filter((c) => c.type === "dm" && c.memberBotIds[0] === botId)
    .map((c) => c.id)
    .sort()
    .join("\0");
}

export function resolveInspectorTab(
  activeTab: InspectorTab,
  ctx: { hasGitTabs: boolean; projectSession: boolean; homeRequested: boolean; historyProject?: boolean },
): InspectorTab {
  const fallback: InspectorTab = ctx.projectSession ? "files" : "overview";
  if (activeTab === "agent-history" && !(ctx.historyProject ?? ctx.projectSession)) return fallback;
  const requested: InspectorTab =
    !ctx.hasGitTabs && (activeTab === "git" || activeTab === "pr") ? fallback : activeTab;
  return ctx.projectSession && requested === "overview" && !ctx.homeRequested ? "files" : requested;
}
type InspectorSubview = null | "settings" | "memory" | "automations";
type OpenPopover = null | "filter" | "more" | "fileScope" | "fileMore";

const RUNTIME_SHORT: Record<string, string> = RUNTIME_SHORT_LABELS;

function filterFileTree(nodes: BotFileNode[], query: string): BotFileNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: BotFileNode[] = [];
  for (const node of nodes) {
    if (node.type === "dir") {
      const filteredChildren = filterFileTree(node.children ?? [], q);
      if (node.name.toLowerCase().includes(q) || filteredChildren.length > 0) {
        const selfMatch = node.name.toLowerCase().includes(q);
        out.push({ ...node, children: filteredChildren, ...(selfMatch ? {} : { filterAncestor: true as const }) });
      }
    } else if (
      node.name.toLowerCase().includes(q) ||
      node.path.toLowerCase().includes(q)
    ) {
      out.push(node);
    }
  }
  return out;
}

function collectDirPaths(nodes: BotFileNode[]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  const walk = (list: BotFileNode[]) => {
    for (const node of list) {
      if (node.type === "dir") {
        map[node.path] = true;
        if (node.children) walk(node.children);
      }
    }
  };
  walk(nodes);
  return map;
}

/** 收集树中所有 lazy 目录的路径，用于「展开全部」时按需加载。 */
function collectLazyDirPaths(nodes: BotFileNode[]): string[] {
  const out: string[] = [];
  const walk = (list: BotFileNode[]) => {
    for (const node of list) {
      if (node.type !== "dir") continue;
      if (node.lazy) out.push(node.path);
      if (node.children) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

/**
 * In-place rename row. Keeps the file icon and indentation so the tree does not
 * jump, and commits on Enter or blur while Escape reverts.
 */
function InlineRename({ node, style, expanded, onSubmit, onCancel, onError }: {
  node: BotFileNode;
  style: React.CSSProperties;
  expanded: boolean;
  onSubmit: (name: string) => Promise<void>;
  onCancel: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(node.name);
  const [busy, setBusy] = useState(false);
  // Escape/blur both end the edit; the ref makes sure only one wins.
  const settled = useRef(false);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(...baseNameSelection(node.name));
  }, [node.name]);
  const submit = async () => {
    if (settled.current || busy) return;
    const check = validateRename(value, node.name);
    if (!check.ok) {
      if (!check.error) { settled.current = true; onCancel(); }
      else onError(check.error);
      return;
    }
    settled.current = true;
    setBusy(true);
    try {
      await onSubmit(check.name);
    } catch (error) {
      // Keep the editor open so the typed name is not lost on a rejected rename.
      settled.current = false;
      setBusy(false);
      onError(error instanceof Error ? error.message : t("inspector.renameFailed"));
      inputRef.current?.focus({ preventScroll: true });
    }
  };
  return (
    <div className="ins-file-row ins-file-row-renaming" style={style}>
      <span className="ins-file-chevron">
        {node.type === "dir" ? (expanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />) : null}
      </span>
      <span className="ins-file-icon">
        {node.type === "dir" ? <FolderIcon open={expanded} size={14} /> : <FileTypeIcon name={value || node.name} size={14} />}
      </span>
      <input
        ref={inputRef}
        className="ins-file-rename-input"
        value={value}
        disabled={busy}
        aria-label={t("inspector.renameAria", { name: node.name })}
        onChange={event => setValue(event.target.value)}
        onBlur={() => void submit()}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            void submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            settled.current = true;
            onCancel();
          }
        }}
      />
    </div>
  );
}

function formatNextRunShort(automations: AutomationRecord[], label: (time: string) => string): string {
  const upcoming = automations
    .filter((a) => a.enabled && a.nextRunAt)
    .map((a) => Date.parse(a.nextRunAt))
    .filter((ts) => !Number.isNaN(ts) && ts > Date.now())
    .sort((a, b) => a - b);
  if (upcoming.length === 0) return "";
  const dt = new Date(upcoming[0]);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return label(`${hh}:${mm}`);
}

export function Inspector(props: {
  attentionChannels?: ReadonlySet<string>;
  resizeHandle?: React.ReactNode;
  activeTab: InspectorTab;
  onTabChange: (t: InspectorTab) => void;
  /** External request (e.g. Onboarding Guide) to open a nested subview. */
  subviewRequest?: { subview: "memory" | null } | null;
  activeChannel: ChannelRecord | null;
  messages?: MessageRecord[];
  activeMessageId?: string;
  project?: Awaited<ReturnType<typeof api.listChannelFiles>>;
  projectHydrationFailed?: { key: string; failed: Record<string, string> };
  onExpandedDirsChange?: (expandedDirs: Record<string, boolean>) => void;
  git: ReturnType<typeof useGitWorkspace>;
  onRefreshProject?: () => void;
  /** 项目工作区树由 App 持有，lazy 目录展开时经此回调按需加载并合并子树。 */
  onExpandProjectDir?: (dirPath: string) => Promise<void>;
  onWorktree: (channel: ChannelRecord) => void;
  channels: ChannelRecord[];
  bots: BotConfig[];
  projects?: ProjectRecord[];
  historyProjectId?: string;
  runtimes: RuntimeHealthInfo[];
  sessionRuntimes?: RuntimeHealthInfo[];
  mcpServers: GlobalMcpServerRecord[];
  systemInfo: SystemInfoResponse | null;
  developerMode?: boolean;
  activeFilePath?: string;
  itemsRefreshSignal?: number;
  automationsRefreshSignal?: number;
  onRefresh: () => Promise<void>;
  onOpenSettings?: (tab: "runtimes" | "mcp" | "bots" | "storage", botId?: string) => void;
  onOpenSkills?: (skillName?: string) => void;
  onOpenGitSettings?: () => void;
  onAnalyzePull?: (text: string) => void;
  onOpenChannel?: (channelId: string) => void;
  onOpenAgentHistoryChannel: (channelId: string) => Promise<void>;
  onAgentHistoryRestored: (channel: ChannelRecord) => void;
  onOpenAgentHistoryTerminal?: (session: ExternalAgentSessionRecord) => void;
  onJumpToMessage?: (messageId: string) => void;
  onJumpToSession?: (sessionId: string) => void;
  onOpenFile?: (bot: BotConfig, relPath: string, pin?: boolean) => void;
  onOpenChannelFile?: (channel: ChannelRecord, relPath: string, pin?: boolean, scope?: "workspace" | "channel", line?: number, column?: number) => void;
  /** Incremented by the files.searchInWorkspace shortcut to focus the combined search box. */
  focusFileSearchSignal?: number;
  fileSearchQueryRequest?: { query: string; nonce: number };
  onOpenGitChanges?: (channel: ChannelRecord, opts: { scope: GitChangesScope; baseRef?: string; focusPath?: string }) => void;
  onTerminal?: (directory: string) => void;
  onFileTreeMutation?: (
    scope: FileTreeScope,
    action: FileTreeAction,
    path: string,
    destination?: string,
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) => Promise<{ path: string; skipped?: boolean }>;
  onFileTreeBatchMutation?: (
    scope: FileTreeScope,
    action: FileTreeBatchAction,
    paths: string[],
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) => Promise<FileTreeBatchResult>;
  onChannelDeleted: (channelId: string) => void;
  onBotDeleted: (botId: string) => void;
  onDismissHint?: (hintId: string) => void;
  onFeatureExplored?: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);
  const isGroup = props.activeChannel?.type === "group";

  const defaultBotId =
    props.activeChannel?.type === "dm"
      ? props.activeChannel.memberBotIds[0] ?? ""
      : props.activeChannel?.masterBotId ??
        props.activeChannel?.memberBotIds[0] ??
        props.bots[0]?.id ??
        "";

  const [inspectedBotId, setInspectedBotId] = useState(defaultBotId);
  const [subview, setSubview] = useState<InspectorSubview>(null);
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [showCreateItem, setShowCreateItem] = useState(false);
  const [showMembersModal, setShowMembersModal] = useState(false);

  // Filters on Home tab
  const [filterBotId, setFilterBotId] = useState("");
  const [onlyNeedsYou, setOnlyNeedsYou] = useState(false);

  // Data state
  const [workItems, setWorkItems] = useState<WorkItemRecord[]>([]);
  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [globalMemoryCount, setGlobalMemoryCount] = useState<number>(0);
  const [localSkills, setLocalSkills] = useState<LocalSkillInfo[]>([]);

  // File tree state
  const [fileScope, setFileScope] = useState<"group" | "project" | "bot">(isGroup ? "group" : "project");
  const projectView = fileScope === "project" && props.activeChannel?.type === "dm";
  const groupFileChannel = isGroup && fileScope === "group" ? props.activeChannel : null;
  const groupFileId = groupFileChannel?.id;
  const fileSource = projectView ? "project:" + props.activeChannel?.id : groupFileId ? "group:" + groupFileId : "bot:" + inspectedBotId;
  // Gitee connection state for the Git panel empty state (only fetched when the
  // workspace remote resolves to a Gitee repository).
  const giteeRemote = props.git.git?.codeHostProvider === "gitee";
  const [giteeState, setGiteeState] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!giteeRemote) {
      setGiteeState(undefined);
      return;
    }
    let alive = true;
    api
      .getGitHostsStatus()
      .then((res) => {
        if (alive) setGiteeState(res.hosts.find((h) => h.provider === "gitee")?.state);
      })
      .catch(() => {
        if (alive) setGiteeState("unknown");
      });
    return () => {
      alive = false;
    };
  }, [giteeRemote]);
  const fileSourceRef = useRef(fileSource);
  fileSourceRef.current = fileSource;
  const fileRequest = useRef(0);
  const [listedFiles, setListedFiles] = useState<{ source: string; tree: BotFileNode[]; dir: string; managed: string[]; remote?: boolean; groupWorkspace?: boolean } | null>(null);
  const currentFiles = projectView ? props.project && { ...props.project, managed: [] as string[] } : listedFiles?.source === fileSource ? listedFiles : null;
  const fileTree = currentFiles?.tree ?? [];
  const fileDirPath = currentFiles?.dir ?? "";
  const [fileFilter, setFileFilter] = useState("");
  const [fileSearchScope, setFileSearchScope] = useState("");
  const fileSearchInputRef = useRef<HTMLInputElement>(null);
  const lastFocusSearchSignalRef = useRef(0);
  const searchChannel = projectView ? props.activeChannel : groupFileChannel;
  const searchSupported = Boolean(searchChannel);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [treePrefs, setTreePrefs] = useState<{ compactFolders: boolean; showDotfiles: boolean; showGitIgnored: boolean }>(() => {
    try {
      const raw = localStorage.getItem("haoagent.fileTree.prefs.v1");
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<{ compactFolders: boolean; showDotfiles: boolean; showGitIgnored: boolean }>;
        return {
          compactFolders: Boolean(parsed.compactFolders ?? true),
          showDotfiles: Boolean(parsed.showDotfiles ?? true),
          showGitIgnored: Boolean(parsed.showGitIgnored ?? true),
        };
      }
    } catch {
      // ignore
    }
    return { compactFolders: true, showDotfiles: true, showGitIgnored: true };
  });
  const updateTreePref = (key: "compactFolders" | "showDotfiles" | "showGitIgnored") => {
    setTreePrefs((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem("haoagent.fileTree.prefs.v1", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };
  const [treeScrollTop, setTreeScrollTop] = useState(0);
  const [treeViewportHeight, setTreeViewportHeight] = useState(480);
  const [expandedSource, setExpandedSource] = useState(fileSource);
  const expandedDirsRef = useRef<Record<string, boolean>>(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [failedDirs, setFailedDirs] = useState<Record<string, string>>({});
  const lazyDirEpoch = useRef(0);
  const autoAttemptedLazyNodesRef = useRef<WeakSet<BotFileNode>>(new WeakSet());
  const lazyDirSeq = useRef(0);
  const lazyDirRequests = useRef<Map<string, number>>(new Map());
  const [fileMenu, setFileMenu] = useState<FileTreeMenuTarget | null>(null);
  const [fileAction, setFileAction] = useState<{ action: FileTreeAction; node?: BotFileNode; nodes?: BotFileNode[] } | null>(null);
  const [selection, setSelection] = useState<FileTreeSelectionState>(EMPTY_FILE_TREE_SELECTION);
  /** Path of the tree row currently edited in place, if any. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [prAlertCount, setPrAlertCount] = useState(0);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const springExpandTimerRef = useRef<number | null>(null);
  const springExpandPathRef = useRef<string | null>(null);
  const closeFileMenu = useCallback(() => setFileMenu(null), []);

  const clearTreeDropState = useCallback(() => {
    setDropTargetDir(null);
    if (springExpandTimerRef.current !== null) {
      window.clearTimeout(springExpandTimerRef.current);
      springExpandTimerRef.current = null;
    }
    springExpandPathRef.current = null;
  }, []);

  useEffect(() => () => {
    if (springExpandTimerRef.current !== null) {
      window.clearTimeout(springExpandTimerRef.current);
    }
  }, []);

  const asideRef = useRef<HTMLElement>(null);

  // Sync inspected target and reset transient UI when channel switches
  useEffect(() => {
    setInspectedBotId(defaultBotId);
    setFileScope(isGroup ? "group" : "project");
    setSubview(null);
    setOpenPopover(null);
    setShowCreateItem(false);
    setFilterBotId("");
    setOnlyNeedsYou(false);
    setFileFilter("");
    setFileSearchScope("");
  }, [defaultBotId, isGroup, props.activeChannel?.id]);
  useEffect(() => {
    // The composer can open Git while a nested inspector view is showing.
    setSubview(null);
  }, [props.activeTab, props.historyProjectId]);
  useEffect(() => {
    if (props.subviewRequest) setSubview(props.subviewRequest.subview);
  }, [props.subviewRequest]);
  useEffect(() => {
    setFileMenu(null);
    setFileAction(null);
    setRenaming(null);
    setSelection(EMPTY_FILE_TREE_SELECTION);
  }, [props.activeTab, props.activeChannel?.id, fileScope, inspectedBotId]);
  // Reset directory expansion & lazy-load tracking whenever the active file source changes
  // so stale expanded flags never trap freshly fetched lazy folders in "加载中…".
  useEffect(() => {
    lazyDirEpoch.current += 1;
    lazyDirRequests.current.clear();
    setExpandedSource(fileSource);
    setExpandedDirs({});
    setLoadingDirs(new Set());
    setFailedDirs({});
    setFileSearchScope("");
  }, [fileSource]);

  useEffect(() => {
    const signal = props.focusFileSearchSignal ?? 0;
    if (!signal || signal === lastFocusSearchSignalRef.current) return;
    if (!searchSupported) {
      // Bot scope has no workspace search box (DM -> project, group -> workspace tree).
      setFileScope(isGroup ? "group" : "project");
      return;
    }
    lastFocusSearchSignalRef.current = signal;
    // Leave a nested subview (settings/memory/automations) so the files search box is mounted.
    setSubview(null);
    const frame = requestAnimationFrame(() => {
      fileSearchInputRef.current?.focus();
      fileSearchInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [props.focusFileSearchSignal, searchSupported, isGroup, props.activeChannel]);
  useEffect(() => {
    if (!props.fileSearchQueryRequest) return;
    setFileFilter(props.fileSearchQueryRequest.query);
    setFileSearchScope("");
    setFileScope(isGroup ? "group" : "project");
    setSubview(null);
  }, [props.fileSearchQueryRequest?.nonce, isGroup]);

  useEffect(() => {
    if (projectView && expandedSource === fileSource) {
      props.onExpandedDirsChange?.(expandedDirs);
    }
  }, [projectView, expandedSource, fileSource, expandedDirs, props.onExpandedDirsChange]);

  useEffect(() => {
    if (!projectView || !props.projectHydrationFailed) return;
    setFailedDirs(props.projectHydrationFailed.failed);
  }, [projectView, props.projectHydrationFailed]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".ins-popover-anchor")) return;
      setOpenPopover(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenPopover(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openPopover]);

  const bot = inspectedBotId ? botMap.get(inspectedBotId) ?? null : null;
  const projectSession = Boolean(props.activeChannel?.projectId);
  const historyProject = props.projects?.find((project) => project.id === (props.historyProjectId ?? props.activeChannel?.projectId));
  const historyWorktree = !props.historyProjectId && props.activeChannel?.worktreeBranch ? props.activeChannel.workspaceRoot : undefined;
  const channelBot = !props.historyProjectId ? props.activeChannel?.masterBotId || props.activeChannel?.memberBotIds[0] : undefined;
  const projectBot = historyProject?.preferences?.botId;
  const historyBotId = [botMap.get(channelBot ?? ""), botMap.get(projectBot ?? ""), !props.historyProjectId ? bot : null, ...props.bots]
    .find((candidate) => candidate?.enabled)?.id;
  const { git } = props;
  const gitChannel = git.git && git.git.hasGit !== false ? props.activeChannel : null;
  // 记录用户在哪个会话里显式点过「主页」；切换会话后重置，项目会话重新默认到「文件」。
  const [homeRequestedChannelId, setHomeRequestedChannelId] = useState<string | null>(null);
  useEffect(() => {
    setHomeRequestedChannelId(null);
  }, [props.activeChannel?.id]);
  const effectiveTab = resolveInspectorTab(props.activeTab, {
    hasGitTabs: Boolean(gitChannel),
    projectSession,
    historyProject: Boolean(historyProject),
    homeRequested: Boolean(props.activeChannel) && homeRequestedChannelId === props.activeChannel?.id,
  });
  const isFilesTab = !subview && effectiveTab === "files";
  const showingTimeline = !subview && effectiveTab === "timeline";
  const scrollViewKey = showingTimeline || isFilesTab
    ? null
    : `${props.activeChannel?.id ?? ""}:${subview ?? effectiveTab}`;
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const viewScrollTops = useRef<Map<string, number>>(new Map());
  const scrollRef = useIdleScrollbar(scrollBodyRef);
  const fileTreeScrollRef = useIdleScrollbar();

  useLayoutEffect(() => {
    const el = scrollBodyRef.current;
    if (!el || showingTimeline) return;
    el.scrollTop = scrollViewKey ? (viewScrollTops.current.get(scrollViewKey) ?? 0) : 0;
  }, [showingTimeline, scrollViewKey]);

  // Data loaders
  const itemRequest = useRef(0);
  const scopedItems = isGroup || effectiveTab === "timeline";
  // Depend only on a stable signature of this bot's DM channel IDs so session.busy / updatedAt
  // churn on props.channels never triggers redundant GET /api/v1/items?includeClosed=true requests.
  const botDmChannelSignature = useMemo(
    () => computeBotDmChannelSignature(props.channels, bot?.id, scopedItems),
    [scopedItems, bot?.id, props.channels]
  );
  const loadWorkItems = useCallback(async () => {
    const request = ++itemRequest.current;
    if (!props.activeChannel && !bot) {
      setWorkItems([]);
      return;
    }
    try {
      if (scopedItems && props.activeChannel) {
        const res = await api.listItems({
          channelId: props.activeChannel.id,
          includeClosed: true,
        });
        if (request === itemRequest.current) setWorkItems(res.items);
      } else if (bot) {
        const res = await api.listItems({ includeClosed: true });
        const botChannelIds = new Set(
          botDmChannelSignature ? botDmChannelSignature.split("\0") : []
        );
        if (props.activeChannel) botChannelIds.add(props.activeChannel.id);
        if (request === itemRequest.current) setWorkItems(
          res.items.filter(
            (i) => i.ownerBotId === bot.id || botChannelIds.has(i.channelId)
          )
        );
      }
    } catch {
      if (request === itemRequest.current) setWorkItems([]);
    }
  }, [scopedItems, props.activeChannel?.id, bot?.id, botDmChannelSignature]);

  const loadAutomations = useCallback(async () => {
    try {
      if (isGroup && props.activeChannel) {
        const res = await api.listAutomations({ channelId: props.activeChannel.id });
        setAutomations(res.automations);
      } else if (bot) {
        const res = await api.listAutomations({ botId: bot.id });
        setAutomations(res.automations);
      } else {
        setAutomations([]);
      }
    } catch {
      setAutomations([]);
    }
  }, [isGroup, props.activeChannel?.id, bot?.id]);

  const loadMemory = useCallback(async () => {
    try {
      const snap = await api.getMemorySnapshot("user");
      setGlobalMemoryCount(snap.counts.facts + snap.counts.experiences);
    } catch {
      setGlobalMemoryCount(0);
    }
  }, []);

  const loadSkills = useCallback(async () => {
    try {
      const res = await api.listLocalSkills();
      setLocalSkills(res.skills);
    } catch {
      setLocalSkills([]);
    }
  }, []);

  const loadFiles = useCallback(async () => {
    if (projectView) return;
    if (fileSourceRef.current !== fileSource || (!groupFileId && !inspectedBotId)) return;
    const requestId = ++fileRequest.current;
    try {
      const result = groupFileId ? await api.listChannelFiles(groupFileId) : await api.listBotFiles(inspectedBotId);
      if (fileRequest.current !== requestId || fileSourceRef.current !== fileSource) return;
      const groupWorkspace = Boolean(groupFileId && "groupDir" in result && result.groupDir !== result.dir);
      const managed = groupFileId
        ? groupWorkspace ? [] : GROUP_SCAFFOLD_FILES.map(name => name.toLowerCase())
        : ["bot.json", "memory.md", "persona.md", "sessions", "memory"];
      const expandedSnapshot = expandedDirsRef.current;
      const hydrated = await hydrateExpandedLazyDirs(
        result.tree,
        expandedSnapshot,
        async (dirPath) => {
          const sub = groupFileId
            ? await api.listChannelFiles(groupFileId, dirPath)
            : await api.listBotFiles(inspectedBotId, dirPath);
          if (sub.dirPath == null) throw new Error(t("inspector.dirLoadFailed"));
          return sub;
        },
        {
          isCancelled: () => fileRequest.current !== requestId || fileSourceRef.current !== fileSource,
        }
      );
      if (fileRequest.current !== requestId || fileSourceRef.current !== fileSource) return;
      setListedFiles({ source: fileSource, tree: hydrated.tree, dir: result.dir, managed, groupWorkspace, remote: "hostId" in result && Boolean(result.hostId) });
      setFailedDirs(hydrated.failed);
    } catch {
      if (fileRequest.current === requestId) setListedFiles(null);
    }
  }, [fileSource, groupFileId, inspectedBotId, projectView]);

  useEffect(() => {
    void loadWorkItems();
  }, [loadWorkItems, props.itemsRefreshSignal]);

  useEffect(() => {
    void loadAutomations();
  }, [loadAutomations, props.automationsRefreshSignal]);

  useEffect(() => {
    void loadMemory();
  }, [loadMemory]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (effectiveTab === "files") {
      void loadFiles();
    }
  }, [effectiveTab, loadFiles]);

  const copyText = async (text: string, label = t("inspector.copied")) => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(label);
    } catch {
      props.onToast(t("inspector.copyFailed"));
    }
  };

  const handleResetSession = async () => {
    if (!props.activeChannel) return;
    try {
      await api.resetChannelSession(props.activeChannel.id, "inspector_menu");
      await props.onRefresh();
      props.onToast(t("inspector.resetSuccess"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("inspector.resetFailed"));
    }
  };

  const toggleDir = (dirPath: string) => {
    const isCurrentlyExpanded = Boolean(expandedDirs[dirPath]);
    if (isCurrentlyExpanded) {
      setExpandedDirs((prev) => ({ ...prev, [dirPath]: false }));
      return;
    }
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: true }));
    void expandLazyDir(dirPath);
  };

  /** 展开标记为 lazy 的目录时按需加载其子树，再合并进当前树。 */
  const expandLazyDir = async (dirPath: string) => {
    const findNode = (nodes: BotFileNode[]): BotFileNode | null => {
      for (const node of nodes) {
        if (node.path === dirPath) return node;
        if (node.type === "dir") {
          const found = findNode(node.children ?? []);
          if (found) return found;
        }
      }
      return null;
    };
    const markLoading = (loading: boolean) => {
      setLoadingDirs((prev) => {
        if (loading === prev.has(dirPath)) return prev;
        const next = new Set(prev);
        if (loading) next.add(dirPath);
        else next.delete(dirPath);
        return next;
      });
    };
    const markFailed = (message: string | null) => {
      setFailedDirs((prev) => {
        if (message === null) {
          if (!(dirPath in prev)) return prev;
          const next = { ...prev };
          delete next[dirPath];
          return next;
        }
        return { ...prev, [dirPath]: message };
      });
    };

    const source = fileSource;
    const epoch = lazyDirEpoch.current;
    const reqSeq = ++lazyDirSeq.current;
    const isStale = () =>
      lazyDirEpoch.current !== epoch ||
      fileSourceRef.current !== source ||
      lazyDirRequests.current.get(dirPath) !== reqSeq;

    if (projectView) {
      if (!props.onExpandProjectDir) return;
      const target = findNode(props.project?.tree ?? []);
      if (target && !target.lazy) return;
      lazyDirRequests.current.set(dirPath, reqSeq);
      markFailed(null);
      markLoading(true);
      try {
        await props.onExpandProjectDir(dirPath);
      } catch (err) {
        if (!isStale()) {
          const msg = err instanceof Error ? err.message : t("inspector.dirLoadFailed");
          markFailed(msg);
          props.onToast(msg);
        }
      } finally {
        if (!isStale()) markLoading(false);
      }
      return;
    }

    if (!listedFiles || listedFiles.source !== source) {
      markFailed(t("inspector.dirStateStale"));
      return;
    }
    if (!findNode(listedFiles.tree)?.lazy) return;

    lazyDirRequests.current.set(dirPath, reqSeq);
    markFailed(null);
    markLoading(true);
    try {
      const sub = groupFileId
        ? await api.listChannelFiles(groupFileId, dirPath)
        : inspectedBotId
          ? await api.listBotFiles(inspectedBotId, dirPath)
          : null;
      if (isStale()) return;
      if (!sub || sub.dirPath == null) {
        markFailed(t("inspector.dirLoadFailed"));
        props.onToast(t("inspector.dirLoadFailed"));
        return;
      }
      setListedFiles((prev) =>
        prev && prev.source === source
          ? { ...prev, tree: mergeLazySubtree(prev.tree, sub.dirPath!, sub.tree) }
          : prev
      );
    } catch (err) {
      if (!isStale()) {
        const msg = err instanceof Error ? err.message : t("inspector.dirLoadFailed");
        markFailed(msg);
        props.onToast(msg);
      }
    } finally {
      if (!isStale()) markLoading(false);
    }
  };

  // Fallback hydration: if any expanded directory in the active tree is still marked lazy
  // (e.g. after a refresh race or remote workspace reload), trigger lazy loading automatically
  // while skipping in-flight, failed, and already-attempted node instances to avoid retry loops.
  useEffect(() => {
    if (effectiveTab !== "files" || !currentFiles || expandedSource !== fileSource) return;
    if (projectView && !props.onExpandProjectDir) return;
    const skip = new Set<string>(loadingDirs);
    for (const failedPath of Object.keys(failedDirs)) skip.add(failedPath);
    if (projectView && props.projectHydrationFailed) {
      for (const failedPath of Object.keys(props.projectHydrationFailed.failed)) skip.add(failedPath);
    }
    const missing = findExpandedLazyDirs(fileTree, expandedDirs, skip);
    if (missing.length === 0) return;
    const missingSet = new Set(missing);
    const nodesToLoad: Array<{ path: string; node: BotFileNode }> = [];
    const collect = (nodes: BotFileNode[]) => {
      for (const node of nodes) {
        if (node.type !== "dir") continue;
        if (node.lazy && missingSet.has(node.path) && !autoAttemptedLazyNodesRef.current.has(node)) {
          autoAttemptedLazyNodesRef.current.add(node);
          nodesToLoad.push({ path: node.path, node });
        }
        if (node.children && node.children.length > 0) collect(node.children);
      }
    };
    collect(fileTree);
    for (const { path: dirPath } of nodesToLoad) {
      void expandLazyDir(dirPath);
    }
  }, [
    effectiveTab,
    currentFiles,
    expandedSource,
    fileSource,
    projectView,
    props.onExpandProjectDir,
    props.projectHydrationFailed,
    fileTree,
    expandedDirs,
    loadingDirs,
    failedDirs,
  ]);

  /**
   * Maps a file-tree directory path to the workspace search scopePath. The DM
   * project tree and remote/custom group trees are rooted at the workspace; the
   * default group tree is rooted one level above its `workspace` subdirectory.
   */
  const fileTreePathToSearchScope = (treePath: string): string | null =>
    mapTreePathToSearchScope(treePath, {
      projectView,
      group: Boolean(groupFileChannel),
      treeIsWorkspaceRoot:
        listedFiles?.source === fileSource && Boolean(listedFiles.groupWorkspace || listedFiles.remote),
    });

  const openTreeFile = (relativePath: string, pin: boolean) => {
    if (projectView) props.onOpenChannelFile?.(props.activeChannel!, relativePath, pin, "workspace");
    else if (groupFileChannel) {
      const projectScaffoldName = listedFiles?.source === fileSource && listedFiles.groupWorkspace &&
        GROUP_SCAFFOLD_FILES.some(name => name.toLowerCase() === relativePath.toLowerCase());
      props.onOpenChannelFile?.(groupFileChannel, relativePath, pin, projectScaffoldName ? "workspace" : "channel");
    }
    else if (bot) props.onOpenFile?.(bot, relativePath, pin);
  };
  const filteredTree = useMemo(
    () => filterFileTree(fileTree, fileFilter),
    [fileTree, fileFilter]
  );

  const visibleRows = useMemo(
    () => flattenVisiblePaths(filteredTree, expandedDirs, Boolean(fileFilter.trim())),
    [filteredTree, expandedDirs, fileFilter]
  );

  const validTreePaths = useMemo(() => collectTreePaths(filteredTree), [filteredTree]);

  // Ancestor dirs kept by the filter purely to show matched children: never
  // batch-select them (deleting one would recursively remove unmatched files).
  const filterAncestorPaths = useMemo(() => collectFilterAncestorPaths(filteredTree), [filteredTree]);

  useEffect(() => {
    setSelection((prev) => pruneSelection(prev, validTreePaths, filterAncestorPaths));
  }, [validTreePaths, filterAncestorPaths]);

  const selectedNodes = useMemo(
    () => orderSelectedNodes(filteredTree, selection.selected),
    [filteredTree, selection.selected]
  );

  const filesReadOnly = projectView && props.project?.writable === false;
  const isManagedNode = (node: BotFileNode) =>
    !node.path.includes("/") && Boolean(currentFiles?.managed.includes(node.name.toLowerCase()));

  const deletableSelectedNodes = useMemo(
    () => dedupeNestedNodes(selectedNodes.filter((item) => !isManagedNode(item))),
    [selectedNodes, currentFiles]
  );

  const showFileMenu = (event: React.MouseEvent, node?: BotFileNode) => {
    event.preventDefault();
    event.stopPropagation();
    if (!fileDirPath) return;
    setOpenPopover(null);
    event.currentTarget instanceof HTMLElement && event.currentTarget.focus({ preventScroll: true });
    const bounds = event.currentTarget.getBoundingClientRect();
    let nodes: BotFileNode[] = [];
    if (node) {
      const nextSelection = resolveContextSelection(selection, node.path);
      if (nextSelection !== selection) setSelection(nextSelection);
      nodes = orderSelectedNodes(filteredTree, nextSelection.selected);
    }
    setFileMenu({ node, nodes, x: event.clientX || bounds.left, y: event.clientY || bounds.bottom });
  };
  const fileMenuAbsolutePath = (relativePath = "") => {
    if (!relativePath) return fileDirPath;
    const separator = fileDirPath.includes("\\") ? "\\" : "/";
    return fileDirPath.replace(/[\\/]+$/, "") + separator + relativePath.replaceAll("/", separator);
  };
  const revealFile = (window as Window & { __HAOAGENT_REVEAL_FILE__?: (file: string) => Promise<void> }).__HAOAGENT_REVEAL_FILE__;
  // Remote-tree only: the desktop main process streams the file behind its own
  // capability token, so a plain browser window has no bridge and no menu item.
  const isRemoteTree = Boolean(currentFiles &&
    (("remote" in currentFiles && currentFiles.remote) || ("hostId" in currentFiles && currentFiles.hostId)));
  const downloadBridge = isRemoteTree ? downloadRemoteFileBridge() : undefined;
  const downloadRemoteFile = downloadBridge && props.activeChannel ? async (node: BotFileNode) => {
    try {
      const result = await downloadBridge({
        url: getChannelFileDownloadUrl(props.activeChannel!.id, node.path),
        defaultName: node.name,
      });
      if (!result.saved) {
        if (!result.canceled) props.onToast(t("inspector.downloadFailed"));
        return;
      }
      props.onToast(t("inspector.downloadedTo", { name: node.name }));
    } catch (error) {
      props.onToast(error instanceof Error && error.message
        ? t("inspector.downloadFailedWithReason", { reason: error.message })
        : t("inspector.downloadFailed"));
    }
  } : undefined;
  const fileActionScope = (): FileTreeScope => projectView
    ? { kind: "channels", id: props.activeChannel!.id, workspace: true }
    : groupFileChannel
      ? { kind: "channels", id: groupFileChannel.id }
      : { kind: "bots", id: inspectedBotId };
  /** Runs one tree mutation, then refreshes whichever tree owns this view. */
  const runFileTreeAction = async (action: FileTreeAction, node: BotFileNode | undefined, name = "") => {
    if (action !== "delete" && (!name || /[\\/]/.test(name))) throw new Error(t("inspector.singleNameRequired"));
    const nodePath = node?.path ?? "";
    const parent = nodePath.slice(0, nodePath.lastIndexOf("/") + 1);
    const destination = parent + name;
    const creates = action === "create-file" || action === "create-folder";
    const target = creates ? (node?.type === "dir" ? nodePath + "/" + name : destination) : nodePath;
    const next = action === "rename" || action === "duplicate" ? destination : undefined;
    const operation = props.onFileTreeMutation ?? api.applyFileTreeAction;
    const result = await operation(fileActionScope(), action, target, next);
    if (fileSourceRef.current !== fileSource) return result;
    // A renamed folder must keep its expanded subtree under the new path.
    if (action === "rename" && nodePath && result.path !== nodePath) {
      const before = nodePath + "/";
      const after = result.path + "/";
      setExpandedDirs(previous => Object.fromEntries(Object.entries(previous).map(([key, open]) => [
        key === nodePath ? result.path : key.startsWith(before) ? after + key.slice(before.length) : key,
        open,
      ])));
    }
    const parentPath = result.path.slice(0, result.path.lastIndexOf("/"));
    if (parentPath) setExpandedDirs(previous => ({ ...previous, [parentPath]: true }));
    // The project tree is owned by App, so ask it to refetch instead of the bot listing.
    if (projectView) props.onRefreshProject?.();
    else void loadFiles();
    return result;
  };
  const runBatchFileTreeAction = async (action: FileTreeBatchAction, nodes: BotFileNode[]) => {
    const targets = action === "delete" ? dedupeNestedNodes(nodes) : nodes;
    const paths = targets.map(item => item.path);
    if (paths.length === 0) return;
    const operation = props.onFileTreeBatchMutation ?? api.applyFileTreeBatchAction;
    const result = await operation(fileActionScope(), action, paths);
    if (fileSourceRef.current !== fileSource) return;
    if (action === "delete" && result.succeeded > 0) {
      const removedRoots = result.results.filter(entry => entry.ok).map(entry => entry.path);
      setSelection(prev => {
        const next = new Set<string>();
        for (const item of prev.selected) {
          if (!removedRoots.some(root => item === root || item.startsWith(root + "/"))) next.add(item);
        }
        const nextAnchor = prev.anchor && !removedRoots.some(root => prev.anchor === root || prev.anchor!.startsWith(root + "/"))
          ? prev.anchor
          : null;
        return next.size === 0 && !nextAnchor ? EMPTY_FILE_TREE_SELECTION : { selected: next, anchor: nextAnchor };
      });
    }
    if (projectView) props.onRefreshProject?.();
    else void loadFiles();
    if (result.failed === 0) {
      props.onToast(action === "delete" ? t("inspector.deletedBatch", { count: result.succeeded }) : t("inspector.duplicatedBatch", { count: result.succeeded }));
    } else {
      const firstError = result.results.find(entry => !entry.ok)?.error || t("inspector.partialFailure");
      if (result.succeeded > 0) {
        props.onToast(t("inspector.batchSummary", { succeeded: result.succeeded, failed: result.failed, error: firstError }));
      } else {
        props.onToast(t("inspector.batchFailed", { action: t(action === "delete" ? "inspector.actionDelete" : "inspector.actionDuplicate"), error: firstError }));
      }
    }
  };
  const submitFileAction = async (name: string) => {
    if (!fileAction) return;
    const { action, node, nodes } = fileAction;
    if (action === "delete" && nodes && nodes.length > 1) {
      await runBatchFileTreeAction("delete", nodes);
      setFileAction(null);
      return;
    }
    const result = await runFileTreeAction(action, node, name);
    setFileAction(null);
    if (action === "create-file" || action === "duplicate") openTreeFile(result.path, true);
    if (action === "delete") props.onToast(t("inspector.deletedItem", { name: node?.name ?? result.path }));
  };
  const commitRename = async (node: BotFileNode, name: string) => {
    if (name === node.name) { setRenaming(null); return; }
    await runFileTreeAction("rename", node, name);
    setRenaming(null);
    props.onToast(t("inspector.renamedTo", { name }));
  };
  const openDeleteForNodes = (nodes: BotFileNode[]) => {
    if (filesReadOnly) return;
    const deletable = dedupeNestedNodes(nodes.filter(item => !isManagedNode(item)));
    if (deletable.length === 0) {
      props.onToast(t("inspector.managedDeleteDenied"));
      return;
    }
    if (deletable.length === 1) setFileAction({ action: "delete", node: deletable[0] });
    else setFileAction({ action: "delete", nodes: deletable });
  };
  const copySelectedPaths = (nodes: BotFileNode[], relative: boolean) => {
    if (nodes.length <= 1) {
      const targetPath = nodes[0]?.path;
      void copyText(relative ? targetPath ?? "" : fileMenuAbsolutePath(targetPath));
      return;
    }
    const text = nodes.map(item => (relative ? item.path : fileMenuAbsolutePath(item.path))).join("\n");
    void copyText(text, t(relative ? "inspector.copiedRelPaths" : "inspector.copiedPaths", { count: nodes.length }));
  };

  const scheduleSpringExpand = (dirPath: string) => {
    if (!dirPath || expandedDirs[dirPath]) {
      if (springExpandTimerRef.current !== null) {
        window.clearTimeout(springExpandTimerRef.current);
        springExpandTimerRef.current = null;
      }
      springExpandPathRef.current = null;
      return;
    }
    if (springExpandPathRef.current === dirPath) return;
    if (springExpandTimerRef.current !== null) {
      window.clearTimeout(springExpandTimerRef.current);
    }
    springExpandPathRef.current = dirPath;
    springExpandTimerRef.current = window.setTimeout(() => {
      springExpandTimerRef.current = null;
      springExpandPathRef.current = null;
      toggleDir(dirPath);
    }, 600);
  };

  const rewriteTreeUiStateAfterMoves = (moves: Array<{ from: string; to: string }>, targetDirRel: string) => {
    if (moves.length === 0) return;
    const isWin = navigator.platform.startsWith("Win");
    setExpandedDirs((prev) => {
      const next: Record<string, boolean> = {};
      for (const [key, open] of Object.entries(prev)) {
        let updated = key;
        for (const move of moves) {
          const rewritten = rewriteMovedPath(updated, move.from, move.to, isWin);
          if (rewritten !== null) {
            updated = rewritten;
            break;
          }
        }
        next[updated] = open;
      }
      if (targetDirRel) next[targetDirRel] = true;
      return next;
    });
    const nextSelected = new Set(moves.map((m) => m.to));
    setSelection({ selected: nextSelected, anchor: moves[0]?.to ?? null });
  };

  const executeTreeMove = async (
    items: readonly DraggedTreeItem[],
    targetDirRel: string,
    conflictStrategy: FileTreeMoveConflictStrategy = "error"
  ) => {
    const scope = fileActionScope();
    const destLabel = targetDirRel || t("inspector.rootFolderLabel");
    if (items.length === 1) {
      const item = items[0];
      const operation = props.onFileTreeMutation ?? api.applyFileTreeAction;
      try {
        const res = await operation(scope, "move", item.relPath, undefined, {
          destinationDir: targetDirRel,
          conflictStrategy,
        });
        if (fileSourceRef.current !== fileSource) return;
        if (!res.skipped) {
          rewriteTreeUiStateAfterMoves([{ from: item.relPath, to: res.path }], targetDirRel);
          if (projectView) props.onRefreshProject?.();
          else void loadFiles();
          props.onToast(t("inspector.movedItem", { name: item.name, dest: destLabel }));
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : t("inspector.moveFailed");
        // CodedError from the daemon carries a machine-readable code; fall back
        // to the localized text for remote/legacy paths.
        const isConflict =
          (error instanceof ApiError && error.code === "core.targetNameExists") ||
          /已存在|exists/i.test(message);
        if (conflictStrategy === "error" && isConflict) {
          if (await confirmDialog(t("inspector.moveConflictConfirm", { error: message }))) {
            await executeTreeMove(items, targetDirRel, "rename");
          }
          return;
        }
        props.onToast(message);
      }
      return;
    }

    const operation = props.onFileTreeBatchMutation ?? api.applyFileTreeBatchAction;
    try {
      const paths = items.map((i) => i.relPath);
      const res = await operation(scope, "move", paths, {
        destinationDir: targetDirRel,
        conflictStrategy,
      });
      if (fileSourceRef.current !== fileSource) return;
      const movedPairs = res.results
        .filter((entry) => entry.ok && entry.destination && entry.destination !== entry.path)
        .map((entry) => ({ from: entry.path, to: entry.destination! }));
      if (movedPairs.length > 0) {
        rewriteTreeUiStateAfterMoves(movedPairs, targetDirRel);
        if (projectView) props.onRefreshProject?.();
        else void loadFiles();
      }
      if (res.failed === 0) {
        props.onToast(t("inspector.movedBatch", { count: res.succeeded, dest: destLabel }));
      } else {
        const firstError = res.results.find((entry) => !entry.ok)?.error || t("inspector.partialFailure");
        const hasBatchConflict =
          res.results.some((entry) => !entry.ok && entry.errorCode === "core.targetNameExists") ||
          /已存在|exists/i.test(firstError);
        if (conflictStrategy === "error" && hasBatchConflict) {
          const remaining = items.filter((item) =>
            res.results.some((entry) => entry.path === item.relPath && !entry.ok)
          );
          if (remaining.length > 0 && (await confirmDialog(t("inspector.moveConflictConfirm", { error: firstError })))) {
            await executeTreeMove(remaining, targetDirRel, "rename");
            return;
          }
        }
        if (res.succeeded > 0) {
          props.onToast(t("inspector.batchSummary", { succeeded: res.succeeded, failed: res.failed, error: firstError }));
        } else {
          props.onToast(t("inspector.batchFailed", { action: t("inspector.actionMove"), error: firstError }));
        }
      }
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : t("inspector.moveFailed"));
    }
  };

  const uploadDroppedExternalFiles = async (fileList: FileList, targetDirRel: string) => {
    if (fileList.length === 0) return;
    if (filesReadOnly) {
      props.onToast(t("inspector.uploadReadOnlyToast"));
      return;
    }
    const readAsBase64 = (file: File) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === "string" ? reader.result : "";
          const comma = result.indexOf(",");
          resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error ?? new Error("read failed"));
        reader.readAsDataURL(file);
      });
    const payload: Array<{ name: string; dataBase64: string }> = [];
    const allFiles = Array.from(fileList);
    let readFailed = false;
    for (const file of allFiles.slice(0, 20)) {
      if (!file.name) continue;
      try {
        const dataBase64 = await readAsBase64(file);
        payload.push({ name: file.name, dataBase64 });
      } catch {
        // Directories or unreadable files are skipped, but surfaced if nothing succeeded.
        readFailed = true;
      }
    }
    if (payload.length === 0) {
      if (readFailed) props.onToast(t("inspector.uploadFailed"));
      return;
    }
    if (allFiles.length > 20) {
      props.onToast(t("inspector.uploadCapped", { skipped: allFiles.length - 20 }));
    }
    const requestSource = fileSource;
    try {
      // For SSH remote trees (`channel.hostId`), `/file-upload` uploads via SFTP
      // into `channel.workspaceRoot` (or `targetDirRel` beneath it). `fileActionScope`
      // carries the channelId; `api.ts` attaches the desktop SSH capability token.
      const res = await api.uploadFilesToTreeDir(fileActionScope(), targetDirRel, payload);
      if (fileSourceRef.current !== requestSource) return;
      if (targetDirRel) setExpandedDirs((prev) => ({ ...prev, [targetDirRel]: true }));
      if (projectView) props.onRefreshProject?.();
      else void loadFiles();
      props.onToast(
        t("inspector.uploadedToFolder", {
          count: res.paths.length,
          dest: targetDirRel || t("inspector.rootFolderLabel"),
        })
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      props.onToast(reason ? t("inspector.uploadFailedWithReason", { reason }) : t("inspector.uploadFailed"));
    }
  };

  const handleTreeTargetDragOver = (event: React.DragEvent, targetDirRel: string, hoverDirForExpand?: string) => {
    const scope = fileActionScope();
    const internalDrag = getActiveFileTreeDrag();
    if (internalDrag || hasFileTreeDragMime(event.dataTransfer)) {
      // Always stop propagation so a rejected row drop never bubbles up to the
      // root container and relocates the file to the workspace root.
      event.stopPropagation();
      if (!canDropTreeItemsOnDir(internalDrag, scope, targetDirRel, filesReadOnly)) {
        if (dropTargetDir === targetDirRel) setDropTargetDir(null);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      if (dropTargetDir !== targetDirRel) setDropTargetDir(targetDirRel);
      if (hoverDirForExpand) scheduleSpringExpand(hoverDirForExpand);
      return;
    }
    if (!filesReadOnly && event.dataTransfer?.types && Array.from(event.dataTransfer.types).includes("Files")) {
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      if (dropTargetDir !== targetDirRel) setDropTargetDir(targetDirRel);
      if (hoverDirForExpand) scheduleSpringExpand(hoverDirForExpand);
    }
  };

  const handleTreeTargetDrop = (event: React.DragEvent, targetDirRel: string) => {
    const scope = fileActionScope();
    const internalPayload = parseFileTreeDragPayload(event.dataTransfer);
    clearTreeDropState();
    clearActiveFileTreeDrag();
    if (internalPayload) {
      // Always stop propagation so a rejected row drop never bubbles up to the
      // root container (target "") and silently moves the item to the root.
      event.stopPropagation();
      if (!canDropTreeItemsOnDir(internalPayload, scope, targetDirRel, filesReadOnly)) return;
      event.preventDefault();
      void executeTreeMove(internalPayload.items, targetDirRel);
      return;
    }
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      if (filesReadOnly) {
        props.onToast(t("inspector.uploadReadOnlyToast"));
        return;
      }
      void uploadDroppedExternalFiles(event.dataTransfer.files, targetDirRel);
    }
  };

  const renderTreeNodes = (nodes: BotFileNode[], depth = 0): React.ReactNode => {
    return nodes
      .filter((node) => treePrefs.showDotfiles || !isDotfileName(node.name))
      .map((node) => {
      const isDir = node.type === "dir";
      const isExpanded = Boolean(fileFilter.trim()) || Boolean(expandedDirs[node.path]);
      const isActive = !isDir && props.activeFilePath === node.path;
      const isSelected = selection.selected.has(node.path);
      const showGitMarks = projectView || Boolean(groupFileChannel?.projectId);
      const mark = showGitMarks ? git.marks.get(node.path) : undefined;
      const editable = !filesReadOnly && !isManagedNode(node);
      const rowStyle = { paddingLeft: 6 + depth * 14 };
      return (
        <div key={node.path}>
          {renaming === node.path ? (
            <InlineRename
              node={node}
              style={rowStyle}
              expanded={isExpanded}
              onCancel={() => setRenaming(null)}
              onSubmit={name => commitRename(node, name)}
              onError={message => props.onToast(message)}
            />
          ) : (
            <button
              type="button"
              role="treeitem"
              aria-selected={isSelected}
              aria-expanded={isDir ? isExpanded : undefined}
              className={`ins-file-row${isSelected ? " selected" : ""}${isActive ? " active" : ""}${isDir && dropTargetDir === node.path ? " drop-target" : ""}`}
              style={rowStyle}
              title={isDir ? node.name : t("inspector.rowTitle", { path: node.path })}
              onClick={event => {
                const modKey = event.ctrlKey || event.metaKey;
                if (event.shiftKey) {
                  event.preventDefault();
                  setSelection(prev => selectRange(prev, node.path, visibleRows, modKey, filterAncestorPaths));
                  return;
                }
                if (modKey) {
                  event.preventDefault();
                  setSelection(prev => toggleSelect(prev, node.path, filterAncestorPaths));
                  return;
                }
                if (!filterAncestorPaths.has(node.path)) {
                  setSelection(selectPlain(node.path));
                }
                if (isDir) toggleDir(node.path);
                else openTreeFile(node.path, false);
              }}
              onDoubleClick={event => {
                if (event.ctrlKey || event.metaKey || event.shiftKey) return;
                if (!isDir) openTreeFile(node.path, true);
              }}
              draggable={renaming !== node.path}
              onDragStart={event => {
                const dragNodes =
                  isSelected && selectedNodes.length > 1
                    ? dedupeNestedNodes(selectedNodes.filter((item) => !isManagedNode(item)))
                    : [node];
                const effectiveNodes = dragNodes.length > 0 ? dragNodes : [node];
                const items: DraggedTreeItem[] = effectiveNodes.map((item) => ({
                  relPath: item.path,
                  absPath: fileMenuAbsolutePath(item.path),
                  name: item.name,
                  type: item.type,
                }));
                const payload: FileTreeDragPayload = {
                  scope: fileActionScope(),
                  rootDir: fileDirPath,
                  remote: Boolean(
                    currentFiles &&
                      (("remote" in currentFiles && currentFiles.remote) ||
                        ("hostId" in currentFiles && currentFiles.hostId))
                  ),
                  items,
                };
                setActiveFileTreeDrag(payload);
                const dragPaths = items.map((item) => item.absPath);
                event.dataTransfer.effectAllowed = filesReadOnly ? "copyLink" : "copyMove";
                event.dataTransfer.setData(FILE_TREE_DRAG_MIME, JSON.stringify(payload));
                event.dataTransfer.setData(fileListDrag, JSON.stringify(dragPaths));
                event.dataTransfer.setData(fileDrag, dragPaths[0]);
                event.dataTransfer.setData("text/plain", dragPaths.join("\n"));
              }}
              onDragEnd={() => {
                clearActiveFileTreeDrag();
                clearTreeDropState();
              }}
              onDragOver={event => {
                const targetDirRel = isDir ? node.path : parentDirOf(node.path);
                handleTreeTargetDragOver(event, targetDirRel, isDir ? node.path : undefined);
              }}
              onDragLeave={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  if (springExpandPathRef.current === node.path && springExpandTimerRef.current !== null) {
                    window.clearTimeout(springExpandTimerRef.current);
                    springExpandTimerRef.current = null;
                    springExpandPathRef.current = null;
                  }
                }
              }}
              onDrop={event => {
                const targetDirRel = isDir ? node.path : parentDirOf(node.path);
                handleTreeTargetDrop(event, targetDirRel);
              }}
              onContextMenu={event => showFileMenu(event, node)}
              onKeyDown={event => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setSelection(EMPTY_FILE_TREE_SELECTION);
                  return;
                }
                if (matchShortcutEvent(event.nativeEvent, resolveShortcutChord("files.delete", props.systemInfo?.settings.shortcuts))) {
                  event.preventDefault();
                  event.stopPropagation();
                  // Always follow the active selection set (never a deselected
                  // focused row after Ctrl+click toggle or Esc).
                  const targets = resolveDeleteKeyTargets(filteredTree, selection);
                  if (targets.length > 0) openDeleteForNodes(targets);
                  return;
                }
                if (matchShortcutEvent(event.nativeEvent, resolveShortcutChord("files.rename", props.systemInfo?.settings.shortcuts)) && editable && selection.selected.size <= 1 && (selection.selected.size === 0 || isSelected)) {
                  event.preventDefault();
                  setRenaming(node.path);
                }
              }}
            >
              <span className="ins-file-chevron">
                {isDir ? (
                  isExpanded ? (
                    <IconChevronDown size={11} />
                  ) : (
                    <IconChevronRight size={11} />
                  )
                ) : null}
              </span>
              <span className="ins-file-icon">
                {isDir ? <FolderIcon open={isExpanded} size={14} /> : <FileTypeIcon name={node.name} size={14} />}
              </span>
              <span className="ins-file-name" data-status={mark?.status}>{node.name}</span>
              {mark && <GitMark change={mark} />}
            </button>
          )}
          {isDir && isExpanded && (!node.children || node.children.length === 0) && node.lazy && (
            loadingDirs.has(node.path) ? (
              <div className="ins-file-row ins-file-loading" style={rowStyle}>{t("inspector.loading")}</div>
            ) : failedDirs[node.path] ? (
              <button
                type="button"
                className="ins-file-row ins-file-loading is-error"
                style={rowStyle}
                title={failedDirs[node.path]}
                onClick={(event) => {
                  event.stopPropagation();
                  void expandLazyDir(node.path);
                }}
              >
                {t("inspector.loadFailedRetry")}
              </button>
            ) : (
              <button
                type="button"
                className="ins-file-row ins-file-loading"
                style={rowStyle}
                onClick={(event) => {
                  event.stopPropagation();
                  void expandLazyDir(node.path);
                }}
              >
                {t("inspector.clickToLoad")}
              </button>
            )
          )}
          {isDir && isExpanded && node.children && node.children.length > 0 && (
            <div>{renderTreeNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });
  };

  // Derived metadata
  const groupMembers = useMemo(() => {
    if (!isGroup || !props.activeChannel) return [];
    return props.activeChannel.memberBotIds
      .map((id) => botMap.get(id))
      .filter((b): b is BotConfig => Boolean(b));
  }, [isGroup, props.activeChannel, botMap]);

  const busyGroupBot = groupMembers.find((b) => b.status === "busy");

  const botEffectiveWorkspace = bot
    ? props.activeChannel?.workspaceRoot ||
      bot.workspaceRoot ||
      props.systemInfo?.settings.defaultWorkspaceRoot ||
      (props.systemInfo?.botsDir
        ? `${props.systemInfo.botsDir}\\${bot.id}\\workspace`
        : t("inspector.defaultWorkspace"))
    : "";

  const groupEffectiveWorkspace =
    isGroup && props.activeChannel
      ? props.activeChannel.workspaceRoot ||
        (props.systemInfo?.groupsDir
          ? `${props.systemInfo.groupsDir}\\${props.activeChannel.id}\\workspace`
          : t("inspector.groupWorkspace"))
      : "";

  const joinedGroups = useMemo(
    () =>
      bot
        ? props.channels.filter((c) => c.type === "group" && c.memberBotIds.includes(bot.id))
        : [],
    [bot, props.channels]
  );

  const needsYouCount = useMemo(
    () =>
      workItems.filter(
        (i) =>
          i.status === "needs_you" && (!filterBotId || i.ownerBotId === filterBotId)
      ).length,
    [workItems, filterBotId]
  );

  const enabledAutoCount = automations.filter((a) => a.enabled).length;
  const nextAutoLabel = useMemo(
    () => formatNextRunShort(automations, (time) => t("inspector.nextRunShort", { time })),
    [automations, t]
  );

  const botSkillCount = useMemo(() => {
    if (!bot) return 0;
    const seen = new Set<string>();
    for (const skill of localSkills) {
      if (skill.sourceType === "bot" && skill.botId !== bot.id) continue;
      seen.add(skill.name.trim().toLowerCase());
    }
    return seen.size;
  }, [localSkills, bot?.id]);

  const enabledMcpCount = useMemo(
    () =>
      props.mcpServers.filter((s) => s.enabled).length + (bot?.extraMcpServers.length ?? 0),
    [props.mcpServers, bot?.id]
  );

  const activeTitle =
    isGroup && props.activeChannel ? props.activeChannel.name : bot?.name ?? "";

  const subviewTitleMap: Record<Exclude<InspectorSubview, null>, string> = {
    settings: t("inspector.subviews.settings"),
    memory: t("inspector.subviews.memory"),
    automations: t("inspector.subviews.automations"),
  };

  const botRuntimeLabel = bot
    ? RUNTIME_SHORT[props.activeChannel?.session?.runtimeType ?? bot.runtimeType] ||
      bot.runtimeType
    : "";

  const groupSubtitle = useMemo(() => {
    if (!isGroup || !props.activeChannel) return "";
    const parts: string[] = [busyGroupBot ? t("inspector.running", { name: busyGroupBot.name }) : t("inspector.idle")];
    if (nextAutoLabel) parts.push(nextAutoLabel);
    const master = props.activeChannel.masterBotId
      ? botMap.get(props.activeChannel.masterBotId)?.name
      : "";
    if (master) {
      parts.push(master);
    } else {
      parts.push(t("inspector.memberCount", { count: props.activeChannel.memberBotIds.length }));
    }
    return parts.join(" · ");
  }, [isGroup, props.activeChannel, busyGroupBot, nextAutoLabel, botMap, t]);

  const botSubtitle = useMemo(() => {
    if (!bot) return "";
    const parts = [botRuntimeLabel, compactPathLabel(botEffectiveWorkspace)];
    return parts.filter(Boolean).join(" · ");
  }, [bot, botRuntimeLabel, botEffectiveWorkspace]);

  const hasActiveFilter = Boolean(filterBotId) || onlyNeedsYou;

  const fileScopeLabel = projectView ? fileDirPath.split(/[\\/]/).filter(Boolean).pop() || t("inspector.sessionWorkspace") :
    isGroup && fileScope === "group" && props.activeChannel
      ? props.activeChannel.name
      : bot?.id || t("inspector.filesFallback");

  return (
    <aside className="inspector ins-v2" ref={asideRef}>
      {props.resizeHandle}
      {/* Top Bar: Drill-Down Header OR Clean Pill Tabs */}
      {subview ? (
        <div className="ins-topbar subview">
          <button
            type="button"
            className="ins-back-btn"
            onClick={() => setSubview(null)}
          >
            <IconChevronLeft size={15} />
            <span className="ins-back-parent">{activeTitle}</span>
            <span className="ins-back-slash">/</span>
            <span className="ins-back-current">{subviewTitleMap[subview]}</span>
          </button>
        </div>
      ) : (
        <div className={`ins-topbar ${gitChannel ? "with-git" : ""}`}>
          <div className="ins-tab-strip" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "overview"}
              title={t("inspector.tabs.home")} aria-label={t("inspector.tabs.home")}
              className={`ins-pill-tab ${effectiveTab === "overview" ? "active" : ""}`}
              onClick={() => {
                setSubview(null);
                if (props.activeChannel) setHomeRequestedChannelId(props.activeChannel.id);
                props.onTabChange("overview");
              }}
            >
              <IconHome size={14} />
              <span>{t("inspector.tabs.home")}</span>
            </button>
            {(projectSession || !isGroup) && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "files"}
                title={t("inspector.tabs.files")} aria-label={t("inspector.tabs.files")}
                className={`ins-pill-tab ${effectiveTab === "files" ? "active" : ""}`}
                onClick={() => {
                  setSubview(null);
                  props.onTabChange("files");
                }}
              >
                <IconFile size={14} />
                <span>{t("inspector.tabs.files")}</span>
              </button>
            )}
            {historyProject && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "agent-history"}
                title={t("agentHistory.title")}
                aria-label={t("agentHistory.title")}
                className={`ins-pill-tab ${effectiveTab === "agent-history" ? "active" : ""}`}
                onClick={() => props.onTabChange("agent-history")}
              >
                <IconClock size={14} />
                <span>{t("agentHistory.tab")}</span>
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "timeline"}
              title={t("inspector.tabs.timeline")} aria-label={t("inspector.tabs.timeline")}
              className={`ins-pill-tab ${effectiveTab === "timeline" ? "active" : ""}`}
              onClick={() => {
                setSubview(null);
                props.onTabChange("timeline");
              }}
            >
              <IconTimeline size={14} />
              <span>{t("inspector.tabs.timeline")}</span>
            </button>
            {isGroup && !projectSession && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "files"}
                title={t("inspector.tabs.files")} aria-label={t("inspector.tabs.files")}
                className={`ins-pill-tab ${effectiveTab === "files" ? "active" : ""}`}
                onClick={() => {
                  setSubview(null);
                  props.onTabChange("files");
                }}
              >
                <IconFile size={14} />
                <span>{t("inspector.tabs.files")}</span>
              </button>
            )}
            {gitChannel && <>
              <button role="tab" aria-label={t("inspector.tabs.gitChanges")} title={t("inspector.tabs.gitChanges")} aria-selected={effectiveTab === "git"}
                className={`ins-pill-tab ${effectiveTab === "git" ? "active" : ""}`} onClick={() => props.onTabChange("git")}>
                <IconGitFork size={15} /><span>Git</span>
              </button>
              <button role="tab" aria-label={t("inspector.tabs.pullRequests")} title={t("inspector.tabs.pullRequests")} aria-selected={effectiveTab === "pr"}
                className={`ins-pill-tab ${effectiveTab === "pr" ? "active" : ""}`} onClick={() => props.onTabChange("pr")}>
                <IconCheckSquare size={15} /><span>PR</span>
                {prAlertCount > 0 && <span className="gh-wb-tab-dot" aria-hidden="true" />}
              </button>
            </>}
          </div>
        </div>
      )}

      {/* Body */}
      <div
        className={`ins-scroll-body${isFilesTab ? " is-files-tab" : ""}`}
        ref={scrollRef}
        onScroll={scrollViewKey ? (event) => {
          viewScrollTops.current.set(scrollViewKey, event.currentTarget.scrollTop);
        } : undefined}
      >
        {/* ── In-Panel Subviews ── */}
        {subview === "settings" && isGroup && props.activeChannel ? (
          <InspectorGroupSettingsSubview
            channel={props.activeChannel}
            bots={props.bots}
            projects={props.projects}
            systemInfo={props.systemInfo}
            onRefresh={props.onRefresh}
            onOpenManageMembers={() => setShowMembersModal(true)}
            onOpenChannelFile={(relPath) =>
              props.onOpenChannelFile?.(props.activeChannel!, relPath, false)
            }
            onResetSession={handleResetSession}
            onChannelDeleted={props.onChannelDeleted}
            onBack={() => setSubview(null)}
            onToast={props.onToast}
          />
        ) : subview === "settings" && bot ? (
          <InspectorBotSettingsSubview
            bot={bot}
            activeChannel={props.activeChannel}
            runtimes={props.sessionRuntimes ?? props.runtimes}
            systemInfo={props.systemInfo}
            memoryCount={globalMemoryCount}
            onRefresh={props.onRefresh}
            onOpenMemory={() => setSubview("memory")}
            onOpenFile={(relPath) => props.onOpenFile?.(bot, relPath, false)}
            onOpenFullSettings={() => props.onOpenSettings?.("bots", bot.id)}
            onResetSession={handleResetSession}
            onBotDeleted={props.onBotDeleted}
            onBack={() => setSubview(null)}
            onToast={props.onToast}
          />
        ) : subview === "memory" ? (
          <InspectorMemorySubview
            bot={bot}
            bots={
              isGroup && props.activeChannel
                ? props.activeChannel.memberBotIds
                    .map((id) => botMap.get(id))
                    .filter((b): b is BotConfig => Boolean(b))
                : undefined
            }
            onSelectBot={setInspectedBotId}
            channelId={props.activeChannel?.id ?? null}
            dismissedHints={props.systemInfo?.settings.onboarding?.dismissedHints}
            onDismissHint={props.onDismissHint}
            onFeatureExplored={props.onFeatureExplored}
            onReload={loadMemory}
            onToast={props.onToast}
          />
        ) : subview === "automations" ? (
          <InspectorAutomationsSubview
            automations={automations}
            activeChannel={props.activeChannel}
            bots={props.bots}
            runtimes={props.runtimes}
            defaultBotId={
              isGroup
                ? props.activeChannel?.masterBotId ||
                  props.activeChannel?.memberBotIds[0] ||
                  props.bots[0]?.id ||
                  ""
                : bot?.id || ""
            }
            onOpenChannel={props.onOpenChannel}
            onReload={loadAutomations}
            onToast={props.onToast}
          />
        ) : historyProject && effectiveTab === "agent-history" ? (
          <AgentHistoryPanel
            key={JSON.stringify([historyProject.id, historyWorktree ?? ""])}
            project={historyProject}
            worktreePath={historyWorktree || undefined}
            worktreeBranch={historyWorktree ? props.activeChannel?.worktreeBranch : undefined}
            botId={historyBotId}
            onOpenChannel={props.onOpenAgentHistoryChannel}
            onRestored={props.onAgentHistoryRestored}
            onOpenTerminal={props.onOpenAgentHistoryTerminal}
            onToast={props.onToast}
          />
        ) : gitChannel && (effectiveTab === "git" || effectiveTab === "pr") ? (
          <GitPanel
            key={gitChannel.id}
            data={git}
            channelId={gitChannel.id}
            pr={effectiveTab === "pr"}
            gitPrefs={props.systemInfo?.settings.git}
            giteeState={giteeState}
            onOpenGitSettings={props.onOpenGitSettings}
            onAnalyzePull={props.onAnalyzePull}
            onWorktree={() => props.onWorktree(gitChannel)}
            onFile={(file, line) => props.onOpenChannelFile?.(gitChannel, file, true, "workspace", line)}
            onOpenChanges={(opts) => props.onOpenGitChanges?.(gitChannel, opts)}
            onToast={props.onToast}
            onPrAlertChange={setPrAlertCount}
            dismissedHints={props.systemInfo?.settings.onboarding?.dismissedHints}
            onDismissHint={props.onDismissHint}
            onFeatureExplored={props.onFeatureExplored}
          />
        ) : effectiveTab === "overview" ? (
          /* ── Tab 1: 主页 (Home) ── */
          isGroup && props.activeChannel ? (
            <div className="ins-home">
              {/* Group Minimal Header */}
              <div className="ins-entity-head">
                <GroupAvatar
                  members={props.activeChannel.memberBotIds.map(
                    (id) => botMap.get(id) ?? { id, name: id }
                  )}
                  size="md"
                />
                <div className="ins-entity-meta">
                  <div className="ins-entity-name" title={props.activeChannel.name}>
                    {props.activeChannel.name}
                  </div>
                  <div
                    className="ins-entity-sub"
                    title={`${groupSubtitle} · ${groupEffectiveWorkspace}`}
                  >
                    {groupSubtitle}
                  </div>
                </div>

                <div className="ins-entity-actions">
                  {/* Filter Popover */}
                  <div className="ins-popover-anchor">
                    <button
                      type="button"
                      className={`ins-icon-btn ${
                        openPopover === "filter" || hasActiveFilter ? "active" : ""
                      }`}
                      title={t("inspector.filterItems")}
                      aria-label={t("inspector.filterItems")}
                      onClick={() =>
                        setOpenPopover((v) => (v === "filter" ? null : "filter"))
                      }
                    >
                      <IconFilter size={15} />
                    </button>
                    {openPopover === "filter" && (
                      <div className="ins-popover align-right">
                        <div className="ins-popover-section-label">Bot</div>
                        {groupMembers.map((member) => {
                          const active = filterBotId === member.id;
                          return (
                            <button
                              key={member.id}
                              type="button"
                              className={`ins-popover-item ${active ? "selected" : ""}`}
                              onClick={() => {
                                setFilterBotId((cur) =>
                                  cur === member.id ? "" : member.id
                                );
                                setOpenPopover(null);
                              }}
                            >
                              <BotAvatar value={member.avatar} size="xs" />
                              <span className="ins-popover-item-label">{member.name}</span>
                              {active && <IconCheck size={13} />}
                            </button>
                          );
                        })}
                        <div className="ins-popover-sep" />
                        <button
                          type="button"
                          className={`ins-popover-item ${onlyNeedsYou ? "selected" : ""}`}
                          onClick={() => {
                            setOnlyNeedsYou((v) => !v);
                            setOpenPopover(null);
                          }}
                        >
                          <span className="ins-popover-item-label">{t("inspector.needsYouOnly")}</span>
                          <span className="ins-popover-count">{needsYouCount}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Settings */}
                  <button
                    type="button"
                    className="ins-icon-btn"
                    title={t("inspector.groupSettings")}
                    aria-label={t("inspector.groupSettings")}
                    onClick={() => {
                      setOpenPopover(null);
                      setSubview("settings");
                    }}
                  >
                    <IconSettings size={15} />
                  </button>

                  {/* More Popover */}
                  <div className="ins-popover-anchor">
                    <button
                      type="button"
                      className={`ins-icon-btn ${openPopover === "more" ? "active" : ""}`}
                      title={t("inspector.more")}
                      aria-label={t("inspector.more")}
                      onClick={() =>
                        setOpenPopover((v) => (v === "more" ? null : "more"))
                      }
                    >
                      <IconMoreHorizontal size={15} />
                    </button>
                    {openPopover === "more" && (
                      <div className="ins-popover align-right">
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            setShowCreateItem(true);
                          }}
                        >
                          <IconPlus size={14} />
                          <span className="ins-popover-item-label">{t("inspector.createWorkItem")}</span>
                        </button>
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            setShowMembersModal(true);
                          }}
                        >
                          <IconGroup size={14} />
                          <span className="ins-popover-item-label">{t("inspector.manageMembers")}</span>
                        </button>
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            void handleResetSession();
                          }}
                        >
                          <IconRefresh size={14} />
                          <span className="ins-popover-item-label">{t("inspector.resetGroupSession")}</span>
                        </button>
                        <div className="ins-popover-sep" />
                        <button
                          type="button"
                          className="ins-popover-item danger"
                          onClick={() => {
                            setOpenPopover(null);
                            setShowMembersModal(true);
                          }}
                        >
                          <IconTrash size={14} />
                          <span className="ins-popover-item-label">{t("inspector.deleteGroup")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Active filter chip */}
              {hasActiveFilter && (
                <div className="ins-active-filters">
                  {filterBotId && (
                    <button
                      type="button"
                      className="ins-active-filter-chip"
                      onClick={() => setFilterBotId("")}
                    >
                      {t("inspector.botLabel", { name: botMap.get(filterBotId)?.name || filterBotId })}
                    </button>
                  )}
                  {onlyNeedsYou && (
                    <button
                      type="button"
                      className="ins-active-filter-chip"
                      onClick={() => setOnlyNeedsYou(false)}
                    >
                      {t("inspector.needsYouChip")}
                    </button>
                  )}
                </div>
              )}

              {/* Group Work Items */}
              <InspectorWorkItemsSection
                items={workItems}
                activeChannel={props.activeChannel}
                bots={props.bots}
                isGroup
                filterBotId={filterBotId}
                onlyNeedsYou={onlyNeedsYou}
                showCreate={showCreateItem}
                onCloseCreate={() => setShowCreateItem(false)}
                onReload={loadWorkItems}
                onToast={props.onToast}
              />

              {(() => {
                const masterBot = botMap.get(
                  props.activeChannel.masterBotId ?? props.activeChannel.memberBotIds[0] ?? ""
                );
                const masterRuntimeType = masterBot?.runtimeType;
                const sessionMatchesRuntime =
                  !props.activeChannel.session?.runtimeType ||
                  !masterRuntimeType ||
                  props.activeChannel.session.runtimeType === masterRuntimeType;
                const masterModelId =
                  (sessionMatchesRuntime
                    ? props.activeChannel.session?.effectiveModel || props.activeChannel.session?.model
                    : undefined) || masterBot?.runtimeConfig.model;
                const masterRuntime = masterRuntimeType
                  ? (props.sessionRuntimes ?? props.runtimes).find((item) => item.type === masterRuntimeType)
                  : undefined;
                return (
                  <GroupDigestPanel
                    channelId={props.activeChannel.id}
                    masterModelId={masterModelId}
                    masterRuntimeType={masterRuntimeType}
                    masterRuntime={masterRuntime}
                    onToast={props.onToast}
                    onJumpToMessage={props.onJumpToMessage}
                  />
                );
              })()}

              {/* Group Drill-Down Footer */}
              <div className="ins-home-footer">
                <button
                  type="button"
                  className="ins-drill-row"
                  onClick={() => setSubview("automations")}
                >
                  <span className="ins-drill-left">
                    <span>{t("inspector.automations")}</span>
                    {enabledAutoCount > 0 && (
                      <span className="ins-muted-count">{enabledAutoCount}</span>
                    )}
                  </span>
                  <IconChevronRight size={13} />
                </button>
                <button
                  type="button"
                  className="ins-drill-row"
                  onClick={() => setSubview("memory")}
                >
                  <span className="ins-drill-left">
                    <IconBrain size={13} className="ins-drill-icon" />
                    <span>{t("inspector.longTermMemory")}</span>
                    {globalMemoryCount > 0 && (
                      <span className="ins-muted-count">{globalMemoryCount}</span>
                    )}
                  </span>
                  <IconChevronRight size={13} />
                </button>
              </div>
            </div>
          ) : bot ? (
            <div className="ins-home">
              {/* Bot Minimal Header */}
              <div className="ins-entity-head">
                <div className="ins-avatar-status-wrap">
                  <BotAvatar value={bot.avatar} size="md" />
                  <span
                    className={`ins-avatar-dot ${bot.status === "busy" ? "busy" : "idle"}`}
                    title={bot.status === "busy" ? t("inspector.runningSimple") : t("inspector.idle")}
                  />
                </div>
                <div className="ins-entity-meta">
                  <div className="ins-entity-name" title={bot.name}>
                    {bot.name}
                  </div>
                  <button
                    type="button"
                    className="ins-entity-sub clickable"
                    title={t("inspector.copyWorkspaceTitle", { path: botEffectiveWorkspace })}
                    onClick={() => void copyText(botEffectiveWorkspace, t("inspector.workspaceCopied"))}
                  >
                    {botSubtitle}
                  </button>
                </div>

                <div className="ins-entity-actions">
                  {/* Filter Popover */}
                  <div className="ins-popover-anchor">
                    <button
                      type="button"
                      className={`ins-icon-btn ${
                        openPopover === "filter" || onlyNeedsYou ? "active" : ""
                      }`}
                      title={t("inspector.filterItems")}
                      aria-label={t("inspector.filterItems")}
                      onClick={() =>
                        setOpenPopover((v) => (v === "filter" ? null : "filter"))
                      }
                    >
                      <IconFilter size={15} />
                    </button>
                    {openPopover === "filter" && (
                      <div className="ins-popover align-right">
                        <button
                          type="button"
                          className={`ins-popover-item ${!onlyNeedsYou ? "selected" : ""}`}
                          onClick={() => {
                            setOnlyNeedsYou(false);
                            setOpenPopover(null);
                          }}
                        >
                          <span className="ins-popover-item-label">{t("inspector.allItems")}</span>
                          {!onlyNeedsYou && <IconCheck size={13} />}
                        </button>
                        <button
                          type="button"
                          className={`ins-popover-item ${onlyNeedsYou ? "selected" : ""}`}
                          onClick={() => {
                            setOnlyNeedsYou(true);
                            setOpenPopover(null);
                          }}
                        >
                          <span className="ins-popover-item-label">{t("inspector.needsYouOnly")}</span>
                          <span className="ins-popover-count">{needsYouCount}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* In-Panel Settings */}
                  <button
                    type="button"
                    className="ins-icon-btn"
                    title={t("inspector.botSettings")}
                    aria-label={t("inspector.botSettings")}
                    onClick={() => {
                      setOpenPopover(null);
                      setSubview("settings");
                    }}
                  >
                    <IconSettings size={15} />
                  </button>

                  {/* More Popover */}
                  <div className="ins-popover-anchor">
                    <button
                      type="button"
                      className={`ins-icon-btn ${openPopover === "more" ? "active" : ""}`}
                      title={t("inspector.more")}
                      aria-label={t("inspector.more")}
                      onClick={() =>
                        setOpenPopover((v) => (v === "more" ? null : "more"))
                      }
                    >
                      <IconMoreHorizontal size={15} />
                    </button>
                    {openPopover === "more" && (
                      <div className="ins-popover align-right">
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            setShowCreateItem(true);
                          }}
                        >
                          <IconPlus size={14} />
                          <span className="ins-popover-item-label">{t("inspector.createWorkItem")}</span>
                        </button>
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            void copyText(botEffectiveWorkspace, t("inspector.workspaceCopied"));
                          }}
                        >
                          <IconCopy size={14} />
                          <span className="ins-popover-item-label">{t("inspector.copyWorkspacePath")}</span>
                        </button>
                        {props.activeChannel && (
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              setOpenPopover(null);
                              void handleResetSession();
                            }}
                          >
                            <IconRefresh size={14} />
                            <span className="ins-popover-item-label">{t("inspector.resetSession")}</span>
                          </button>
                        )}
                        <div className="ins-popover-sep" />
                        <button
                          type="button"
                          className="ins-popover-item"
                          onClick={() => {
                            setOpenPopover(null);
                            props.onOpenSettings?.("bots", bot.id);
                          }}
                        >
                          <IconExternalLink size={14} />
                          <span className="ins-popover-item-label">{t("inspector.editInFullSettings")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Active filter chip */}
              {onlyNeedsYou && (
                <div className="ins-active-filters">
                  <button
                    type="button"
                    className="ins-active-filter-chip"
                    onClick={() => setOnlyNeedsYou(false)}
                  >
                    {t("inspector.needsYouChip")}
                  </button>
                </div>
              )}

              {/* Bot Work Items */}
              <InspectorWorkItemsSection
                items={workItems}
                activeChannel={props.activeChannel}
                bots={props.bots}
                isGroup={false}
                filterBotId=""
                onlyNeedsYou={onlyNeedsYou}
                showCreate={showCreateItem}
                onCloseCreate={() => setShowCreateItem(false)}
                onReload={loadWorkItems}
                onToast={props.onToast}
              />

              {/* Bot Quiet Drill-Down Entries */}
              <div className="ins-home-footer">
                <button
                  type="button"
                  className="ins-drill-row"
                  onClick={() => setSubview("automations")}
                >
                  <span className="ins-drill-left">
                    <IconZap size={13} className="ins-drill-icon" />
                    <span>{t("inspector.automations")}</span>
                    {enabledAutoCount > 0 && (
                      <span className="ins-muted-count">{enabledAutoCount}</span>
                    )}
                  </span>
                  <IconChevronRight size={13} />
                </button>

                <button
                  type="button"
                  className="ins-drill-row"
                  onClick={() => setSubview("memory")}
                >
                  <span className="ins-drill-left">
                    <IconBrain size={13} className="ins-drill-icon" />
                    <span>{t("inspector.longTermMemory")}</span>
                    {globalMemoryCount > 0 && (
                      <span className="ins-muted-count">{globalMemoryCount}</span>
                    )}
                  </span>
                  <IconChevronRight size={13} />
                </button>

                {props.onOpenSkills && (
                  <button
                    type="button"
                    className="ins-drill-row"
                    title={t("inspector.openSkillsTitle")}
                    onClick={() => props.onOpenSkills?.()}
                  >
                    <span className="ins-drill-left">
                      <IconSparkles size={13} className="ins-drill-icon" />
                      <span>{t("inspector.skills")}</span>
                      {botSkillCount > 0 && (
                        <span className="ins-muted-count">{botSkillCount}</span>
                      )}
                    </span>
                    <IconChevronRight size={13} />
                  </button>
                )}

                <button
                  type="button"
                  className="ins-drill-row"
                  title={t("inspector.openMcpTitle")}
                  onClick={() => props.onOpenSettings?.("mcp")}
                >
                  <span className="ins-drill-left">
                    <IconPlug size={13} className="ins-drill-icon" />
                    <span>{t("inspector.mcpServers")}</span>
                    {enabledMcpCount > 0 && (
                      <span className="ins-muted-count">{enabledMcpCount}</span>
                    )}
                  </span>
                  <IconChevronRight size={13} />
                </button>

                {joinedGroups.length > 0 && (
                  <div className="ins-home-groups">
                    <div className="ins-section-label">{t("inspector.groupChats")}</div>
                    {joinedGroups.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        className="ins-drill-row group-jump"
                        onClick={() => props.onOpenChannel?.(g.id)}
                      >
                        <span className="ins-drill-left">
                          <GroupAvatar
                            members={g.memberBotIds.map(
                              (id) => botMap.get(id) ?? { id, name: id }
                            )}
                            size="xs"
                          />
                          <span className="ins-group-jump-name">{g.name}</span>
                        </span>
                        <IconChevronRight size={13} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="ins-empty">{t("inspector.emptySelection")}</div>
          )
        ) : effectiveTab === "timeline" ? (
          /* ── Tab 2: 时间线 (Collaboration Timeline) ── */
          <CollaborationTimeline
            items={workItems}
            attentionChannels={props.attentionChannels}
            activeChannel={props.activeChannel}
            messages={props.messages ?? []}
            channels={props.channels}
            bots={props.bots}
            activeMessageId={props.activeMessageId}
            onJumpToMessage={props.onJumpToMessage}
            onJumpToSession={props.onJumpToSession ?? props.onOpenChannel}
          />
        ) : (
          /* ── Tab 3 (Group Tab 2): 文件 (Minimal File Tree) ── */
          <div className="ins-files">
            {!(isGroup && fileScope === "group" && props.activeChannel) && !bot ? (
              <div className="ins-empty">{t("inspector.filesEmpty")}</div>
            ) : (
              <>
                <div className="ins-files-head">
                  <span className="ins-files-root" title={fileDirPath || fileScopeLabel}>
                    {fileScopeLabel}
                    {listedFiles?.remote && <small className="ins-files-remote" style={{ marginLeft: 6, fontSize: 10, opacity: 0.7 }} title={t("inspector.remoteTitle")}>{t("inspector.remote")}</small>}
                  </span>
                  <div className="ins-files-actions">
                    {/* Scope / Expand switcher */}
                    <div className="ins-popover-anchor">
                      <button
                        type="button"
                        className={`ins-icon-btn sm ${
                          openPopover === "fileScope" ? "active" : ""
                        }`}
                        title={isGroup ? t("inspector.switchGroupScopeTitle") : t("inspector.switchBotScopeTitle")}
                        aria-label={t("inspector.switchDirAria")}
                        onClick={() =>
                          setOpenPopover((v) => (v === "fileScope" ? null : "fileScope"))
                        }
                      >
                        <IconListTree size={14} />
                      </button>
                      {openPopover === "fileScope" && (
                        <div className="ins-popover align-right">
                          {!isGroup && props.activeChannel && (
                            <button type="button" className={`ins-popover-item ${projectView ? "selected" : ""}`}
                              title={props.project?.dir} onClick={() => { setFileScope("project"); setOpenPopover(null); }}>
                              <IconFolder size={13} /><span className="ins-popover-item-label">{t("inspector.sessionWorkspace")}</span>
                              {projectView && <IconCheck size={13} />}
                            </button>
                          )}
                          {isGroup && props.activeChannel && (
                            <>
                              <button
                                type="button"
                                className={`ins-popover-item ${
                                  fileScope === "group" ? "selected" : ""
                                }`}
                                onClick={() => {
                                  setFileScope("group");
                                  setOpenPopover(null);
                                }}
                              >
                                <IconGroup size={13} />
                                <span className="ins-popover-item-label">{t("inspector.groupSharedWorkspace")}</span>
                                {fileScope === "group" && <IconCheck size={13} />}
                              </button>
                              <div className="ins-popover-sep" />
                            </>
                          )}
                          <div className="ins-popover-section-label">{t("inspector.botDir")}</div>
                          {(isGroup ? groupMembers : props.bots).map((b) => {
                            const active =
                              fileScope === "bot" &&
                              inspectedBotId === b.id;
                            return (
                              <button
                                key={b.id}
                                type="button"
                                className={`ins-popover-item ${active ? "selected" : ""}`}
                                onClick={() => {
                                  setFileScope("bot");
                                  setInspectedBotId(b.id);
                                  setOpenPopover(null);
                                }}
                              >
                                <BotAvatar value={b.avatar} size="xs" />
                                <span className="ins-popover-item-label">{b.name}</span>
                                {active && <IconCheck size={13} />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      className="ins-icon-btn sm"
                      title={t("inspector.refreshTree")}
                      aria-label={t("inspector.refreshTree")}
                      onClick={() => projectView ? props.onRefreshProject?.() : void loadFiles()}
                    >
                      <IconRefresh size={13} />
                    </button>

                    <div className="ins-popover-anchor">
                      <button
                        type="button"
                        className={`ins-icon-btn sm ${
                          openPopover === "fileMore" ? "active" : ""
                        }`}
                        title={t("inspector.moreFileOps")}
                        aria-label={t("inspector.moreFileOps")}
                        onClick={() =>
                          setOpenPopover((v) => (v === "fileMore" ? null : "fileMore"))
                        }
                      >
                        <IconMoreHorizontal size={14} />
                      </button>
                      {openPopover === "fileMore" && (
                        <div className="ins-popover align-right">
                          <button type="button" className="ins-popover-item" onClick={(event) => showFileMenu(event)}>
                            <IconFolder size={13} />
                            <span className="ins-popover-item-label">{t("inspector.dirOps")}</span>
                          </button>
                          {fileDirPath && (
                            <button
                              type="button"
                              className="ins-popover-item"
                              onClick={() => {
                                setOpenPopover(null);
                                void copyText(fileDirPath, t("inspector.dirPathCopied"));
                              }}
                            >
                              <IconCopy size={13} />
                              <span className="ins-popover-item-label">{t("inspector.copyDirPath")}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              setExpandedDirs(collectDirPaths(fileTree));
                              for (const lazyPath of collectLazyDirPaths(fileTree)) void expandLazyDir(lazyPath);
                              setOpenPopover(null);
                            }}
                          >
                            <span className="ins-popover-item-label">{t("inspector.expandAllFolders")}</span>
                          </button>
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              setExpandedDirs({});
                              setOpenPopover(null);
                            }}
                          >
                            <span className="ins-popover-item-label">{t("inspector.collapseAllFolders")}</span>
                          </button>
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              updateTreePref("compactFolders");
                              setOpenPopover(null);
                            }}
                          >
                            <span className="ins-popover-item-label">{t("inspector.compactFolders")}</span>
                            {treePrefs.compactFolders && <IconCheck size={13} />}
                          </button>
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              updateTreePref("showDotfiles");
                              setOpenPopover(null);
                            }}
                          >
                            <span className="ins-popover-item-label">{t("inspector.showDotfiles")}</span>
                            {treePrefs.showDotfiles && <IconCheck size={13} />}
                          </button>
                          <button
                            type="button"
                            className="ins-popover-item"
                            onClick={() => {
                              updateTreePref("showGitIgnored");
                              setOpenPopover(null);
                            }}
                          >
                            <span className="ins-popover-item-label">{t("inspector.showGitIgnored")}</span>
                            {treePrefs.showGitIgnored && <IconCheck size={13} />}
                          </button>
                          {fileDirPath && !isRemoteTree && (
                            <button
                              type="button"
                              className="ins-popover-item"
                              onClick={() => {
                                setOpenPopover(null);
                                const bridge = (window as Window & { __HAOAGENT_OPEN_IN_EDITOR__?: (p: string) => Promise<void> }).__HAOAGENT_OPEN_IN_EDITOR__;
                                if (bridge) {
                                  void bridge(fileDirPath).catch((err) => {
                                    props.onToast(err instanceof Error ? err.message : String(err));
                                  });
                                } else {
                                  props.onToast(t("inspector.dirPathCopied"));
                                  void copyText(fileDirPath, t("inspector.dirPathCopied"));
                                }
                              }}
                            >
                              <span className="ins-popover-item-label">{t("inspector.openInExternalEditor")}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {searchSupported && searchChannel ? (
                  <FilePanelSearch
                    key={fileSource}
                    channel={searchChannel}
                    query={fileFilter}
                    onQueryChange={setFileFilter}
                    scopePath={fileSearchScope}
                    onClearScope={() => setFileSearchScope("")}
                    inputRef={fileSearchInputRef}
                    sourceKey={fileSource}
                    onOpenMatch={(path, line, column) =>
                      props.onOpenChannelFile?.(searchChannel, path, true, "workspace", line, column)
                    }
                  />
                ) : (
                  <div className="ins-search-pill">
                    <IconSearch size={13} />
                    <input
                      placeholder={t("inspector.searchPlaceholder")}
                      value={fileFilter}
                      onChange={(e) => setFileFilter(e.target.value)}
                    />
                  </div>
                )}

                {(!searchSupported || !fileFilter.trim()) && (<>
                {selectedNodes.length > 1 && (
                  <div className="ins-file-selection-bar" role="status" aria-live="polite">
                    <span className="ins-file-selection-count">{t("inspector.selectedCount", { count: selectedNodes.length })}</span>
                    <div className="ins-file-selection-actions">
                      <button
                        type="button"
                        className="ins-icon-btn sm"
                        title={t("inspector.copyPathsTitle", { count: selectedNodes.length })}
                        aria-label={t("inspector.copyPathsTitle", { count: selectedNodes.length })}
                        onClick={() => copySelectedPaths(selectedNodes, false)}
                      >
                        <IconCopy size={13} />
                      </button>
                      {!filesReadOnly && deletableSelectedNodes.length > 0 && (
                        <button
                          type="button"
                          className="ins-icon-btn sm danger"
                          title={t("inspector.deleteItemsTitle", { count: deletableSelectedNodes.length })}
                          aria-label={t("inspector.deleteItemsTitle", { count: deletableSelectedNodes.length })}
                          onClick={() => openDeleteForNodes(deletableSelectedNodes)}
                        >
                          <IconTrash size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="ins-icon-btn sm"
                        title={t("inspector.clearSelectionTitle")}
                        aria-label={t("inspector.clearSelectionAria")}
                        onClick={() => setSelection(EMPTY_FILE_TREE_SELECTION)}
                      >
                        <IconClose size={12} />
                      </button>
                    </div>
                  </div>
                )}

                <div
                  ref={fileTreeScrollRef}
                  className={`ins-file-tree${dropTargetDir === "" ? " drop-target-root" : ""}`}
                  role="tree"
                  aria-label={t("inspector.fileTreeAria")}
                  aria-multiselectable="true"
                  tabIndex={0}
                  onScroll={(e) => {
                    const el = e.currentTarget;
                    setTreeScrollTop(el.scrollTop);
                    if (el.clientHeight > 0 && el.clientHeight !== treeViewportHeight) {
                      setTreeViewportHeight(el.clientHeight);
                    }
                  }}
                  onContextMenu={event => showFileMenu(event)}
                  onDragOver={event => handleTreeTargetDragOver(event, "")}
                  onDragLeave={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      clearTreeDropState();
                    }
                  }}
                  onDrop={event => handleTreeTargetDrop(event, "")}
                  onKeyDown={event => {
                    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
                    if (event.key === "Escape" && selection.selected.size > 0) {
                      event.preventDefault();
                      setSelection(EMPTY_FILE_TREE_SELECTION);
                    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
                      event.preventDefault();
                      setSelection(selectAllVisible(visibleRows, filterAncestorPaths));
                    } else if (event.key === "Delete") {
                      const targets = resolveDeleteKeyTargets(filteredTree, selection);
                      if (targets.length > 0) {
                        event.preventDefault();
                        openDeleteForNodes(targets);
                      }
                    }
                  }}
                >
                  {filteredTree.length === 0 ? (
                    <div className="ins-quiet-note">{t("inspector.noMatchingFiles")}</div>
                  ) : (() => {
                    const flatRows = flattenTreeForVirtualList(filteredTree, {
                      expandedDirs,
                      showDotfiles: treePrefs.showDotfiles,
                      showGitIgnored: treePrefs.showGitIgnored,
                      compactFolders: treePrefs.compactFolders,
                      isFiltering: Boolean(fileFilter.trim()),
                    });
                    if (flatRows.length <= VIRTUALIZE_MIN_ROWS || renaming) {
                      return renderTreeNodes(filteredTree);
                    }
                    const win = computeVirtualWindow(treeScrollTop, treeViewportHeight, flatRows.length, FILE_TREE_ROW_HEIGHT);
                    const slice = flatRows.slice(win.startIndex, win.endIndex);
                    const showGitMarks = projectView || Boolean(groupFileChannel?.projectId);
                    return (
                      <div style={{ height: win.totalHeight, position: "relative" }}>
                        <div style={{ transform: `translateY(${win.offsetTop}px)` }}>
                          {slice.map((row) => {
                            const { node, depth, displayLabel, isExpanded, isIgnored } = row;
                            const isDir = node.type === "dir";
                            const isActive = !isDir && props.activeFilePath === node.path;
                            const isSelected = selection.selected.has(node.path);
                            const mark = showGitMarks ? git.marks.get(node.path) : undefined;
                            return (
                              <button
                                key={node.path}
                                type="button"
                                role="treeitem"
                                aria-selected={isSelected}
                                aria-expanded={isDir ? isExpanded : undefined}
                                className={`ins-file-row${isSelected ? " selected" : ""}${isActive ? " active" : ""}${isIgnored ? " git-ignored" : ""}`}
                                style={{ paddingLeft: 6 + depth * 14, height: FILE_TREE_ROW_HEIGHT }}
                                title={isDir ? displayLabel : t("inspector.rowTitle", { path: node.path })}
                                onClick={(event) => {
                                  const modKey = event.ctrlKey || event.metaKey;
                                  if (event.shiftKey) {
                                    event.preventDefault();
                                    setSelection((prev) => selectRange(prev, node.path, visibleRows, modKey, filterAncestorPaths));
                                    return;
                                  }
                                  if (modKey) {
                                    event.preventDefault();
                                    setSelection((prev) => toggleSelect(prev, node.path, filterAncestorPaths));
                                    return;
                                  }
                                  if (!filterAncestorPaths.has(node.path)) setSelection(selectPlain(node.path));
                                  if (isDir) toggleDir(node.path);
                                  else openTreeFile(node.path, false);
                                }}
                                onDoubleClick={() => {
                                  if (!isDir) openTreeFile(node.path, true);
                                }}
                                onContextMenu={(event) => showFileMenu(event, node)}
                              >
                                <span className="ins-file-chevron">
                                  {isDir ? (isExpanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />) : null}
                                </span>
                                <span className="ins-file-icon">
                                  {isDir ? <FolderIcon open={isExpanded} size={14} /> : <FileTypeIcon name={node.name} size={14} />}
                                </span>
                                <span className="ins-file-name">{displayLabel}</span>
                                {mark && <GitMark change={mark} />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                </div>
                </>)}
              </>
            )}
          </div>
        )}
      </div>

      {fileMenu && (
        <FileTreeMenu
          readOnly={filesReadOnly}
          key={`${fileMenu.node?.path ?? ""}:${fileMenu.nodes?.length ?? 0}:${fileMenu.x}:${fileMenu.y}`}
          target={fileMenu}
          onTerminal={props.onTerminal && fileMenu.node?.type !== "file" ? () => props.onTerminal?.(fileMenuAbsolutePath(fileMenu.node?.path)) : undefined}
          onClose={closeFileMenu}
          managed={Boolean(fileMenu.node && isManagedNode(fileMenu.node))}
          isManaged={isManagedNode}
          onAction={action => {
            // Rename edits the row in place; only create/duplicate/delete need a dialog.
            if (action === "rename" && fileMenu.node) setRenaming(fileMenu.node.path);
            else setFileAction({ action, node: fileMenu.node });
          }}
          onBatchAction={(action, nodes) => {
            if (action === "delete") {
              openDeleteForNodes(nodes);
            } else {
              void runBatchFileTreeAction("duplicate", nodes).catch(error =>
                props.onToast(error instanceof Error ? error.message : t("inspector.duplicateFailed"))
              );
            }
          }}
          onCopy={relative => {
            const targets = fileMenu.nodes && fileMenu.nodes.length > 0
              ? fileMenu.nodes
              : fileMenu.node ? [fileMenu.node] : [];
            copySelectedPaths(targets, relative);
          }}
          onOpen={() => {
            const node = fileMenu.node;
            if (node?.type === "dir") toggleDir(node.path);
            else if (node) openTreeFile(node.path, true);
          }}
          onSearchInFolder={searchSupported ? () => {
            const targetPath = fileMenu.node?.path;
            if (!targetPath) return;
            const scope = fileTreePathToSearchScope(targetPath);
            if (scope === null) return;
            setFileSearchScope(scope);
            requestAnimationFrame(() => fileSearchInputRef.current?.focus());
          } : undefined}
          onReveal={revealFile ? () => {
            void revealFile(fileMenuAbsolutePath(fileMenu.node?.path)).catch(() => props.onToast(t("inspector.revealFailed")));
          } : undefined}
          onDownload={downloadRemoteFile && fileMenu.node?.type === "file"
            ? () => { const node = fileMenu.node!; void downloadRemoteFile(node); }
            : undefined}
        />
      )}
      {fileAction && (
        <FileTreeActionDialog
          action={fileAction.action}
          node={fileAction.node}
          nodes={fileAction.nodes}
          onClose={() => setFileAction(null)}
          onSubmit={submitFileAction}
        />
      )}

      {/* Group Members Management Modal */}
      {showMembersModal && isGroup && props.activeChannel && (
        <GroupMembersModal
          channel={props.activeChannel}
          bots={props.bots}
          onClose={() => setShowMembersModal(false)}
          onSaved={props.onRefresh}
          onDeleted={props.onChannelDeleted}
          onToast={props.onToast}
        />
      )}
    </aside>
  );
}
