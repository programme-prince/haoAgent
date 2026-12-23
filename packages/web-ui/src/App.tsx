import { host, child, ownsSession, useSessionWindow, type BufferState } from "./session-window.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultNotificationPreferences,
  CODEX_THREAD_BUSY_NOTICE,
  DEFAULT_COMPOSER_ASSIST_PREFERENCES,
  EMPTY_REPLY_NOTICE,
  getTokenMilestoneIndex,
  normalizeMcpServerPayload,
  piSessionId,
  RUNTIME_SHORT_LABELS,
  type ApprovalRecord,
  type AttachmentRecord,
  type BotConfig,
  type ChannelRecord,
  type ChannelSessionStats,
  type CreateGlobalMcpInput,
  type ProjectRecord,
  type GlobalMcpServerRecord,
  type GroupReplyInput,
  type MessageRecord,
  type MessageTimelineBlock,
  type NotificationPreferences,
  type NotificationRecord,
  type OfferRecord,
  type QueuedMessageRecord,
  InteractiveRuntimeTypeSchema,
  type InteractiveRuntimeType,
  type RuntimeHealthInfo,
  type SystemInfoResponse,
  type TerminalBotOperationRequest,
  type TerminalGrantRecord,
  type BrowserAgentOpRequest,
  type BrowserAgentOpResult,
  type BrowserControlOwner,
  type BrowserCursorEvent,
  type BrowserHistoryEntry,
  type BrowserProfileId,
  type BrowserTabDescriptor,
  type DesktopBrowserBridge,
  type TokenMilestoneId,
  type TokenMilestonesResponse,
  type WsServerEnvelope,
} from "@haoagent/shared";
import { parseGroupMentions } from "@haoagent/shared/mentions";
import { isHiddenNoReplyMessage, shouldKeepLocalOnlyMessage } from "./message-sync.js";
import {
  api,
  connectDaemonWs,
  getApiBase,
  getChannelFileRawUrl,
  type FileTreeAction,
  type FileTreeBatchAction,
  type FileTreeScope,
  type DaemonWsHandle,
  type WsConnectionState,
} from "./api.js";
import {
  buildPastedImageName,
  copyRichMessageToClipboard,
  extractClipboardFiles,
  formatAttachmentTypeLabel,
  formatFileSize,
  isImageAttachment,
  isLargeImageSize,
  MAX_ATTACHMENT_BYTES,
  readFileAsDataUrl,
} from "./attachment-utils.js";
import { ImageLightbox, type LightboxImageItem } from "./components/ImageLightbox.js";
import type { ToolImageRoots, ToolImageTarget } from "./tool-image.js";
import { shellNames, useTerminalPreferences } from "./terminal-preferences.js";
import { chatAppearanceStyle, useChatAppearance } from "./chat-appearance.js";
import type { TerminalAgentContext, TerminalAgentDirectoryPreset } from "./components/TerminalAgentLauncher.js";
import { TerminalStatusBar, type BackgroundTaskStatusItem } from "./components/TerminalStatusBar.js";
import { CliUpdateStatusBar } from "./components/CliUpdateStatusBar.js";
import { summarizeCliUpdateCheck, useCliUpdates } from "./use-cli-updates.js";
import { shortCommandTitle } from "./tool-outputs.js";
import { summarizeActivities } from "./terminal-status.js";
import { useTerminals, type ShellTab } from "./use-terminals.js";
import { useCostCurrency } from "./session-stats.js";
import { useToolOutputs } from "./use-tool-outputs.js";
import { ApplicationMenu } from "./components/ApplicationMenu.js";
import { ProjectSidebar, WorkspaceDialog, type WorkspaceTarget } from "./components/Projects.js";
import { InlineRenameInput, type InlineRenameTarget } from "./components/InlineRenameInput.js";
import { ProjectSettings } from "./components/ProjectSettings.js";
import { BotActions } from "./components/SidebarActions.js";
import { SessionGroups, SessionGroupDialog, useSessionGroups } from "./components/SessionGroups.js";
import { CommandPalette, useCommandPalette } from "./components/CommandPalette.js";
import { SessionSearch, SidebarMessageSearch } from "./components/SessionSearch.js";
import { extractFinalReplyText, MessageTimeline } from "./components/ActivityTrace.js";
import { parseSystemSubsessionNotice, SubsessionCard } from "./components/SubsessionCard.js";
import { SubsessionLogoStrip } from "./components/SubsessionLogoStrip.js";
import { orderTaskNotices } from "./task-notice-order.js";
import { ThoughtTranslation, useThoughtTranslation } from "./components/ThoughtTranslation.js";
import { AutomationsPanel } from "./components/AutomationsPanel.js";
import { ContextMeter } from "./components/ContextMeter.js";
import { UsagePanel } from "./components/UsagePanel.js";
import { StatusUsage, useStatusUsage } from "./components/StatusUsage.js";
import { pickStatusUsageSummary } from "./components/ai-account-shared.js";
import { TokenBadgeModal } from "./components/TokenBadgeModal.js";
import { indexProject, mergeLazySubtree, planChatFileOpen, resolveChatFile } from "./chat-files.js";
import type { SessionFileChange } from "./session-changes.js";
import { SideChatPanel, type SideSource } from "./components/SideChatPanel.js";
import { SessionReview } from "./components/SessionChangesCard.js";
import { FileTypeIcon, resolveFileIconKind } from "./components/FileTypeIcon.js";
import { UserQuestionForm } from "./components/UserQuestionForm.js";
import { PrivateMemoryApprovalCard } from "./components/PrivateMemoryApprovalCard.js";
import { IssueDraftCard } from "./components/IssueDraftCard.js";
import { useLiveList } from "./use-live-list.js";
import { useIdleScrollbar } from "./use-idle-scrollbar.js";
import {
  captureChannelScrollSnapshot,
  isNearBottom,
  resolveRestoredScrollTop,
  type ChannelScrollSnapshot,
} from "./channel-scroll.js";
import { useGitWorkspace } from "./components/GitPanel.js";
import { GitChangesPane, type GitChangesScope } from "./components/GitChangesPane.js";
import { ProjectActionBar } from "./components/ProjectActions.js";
import { executeProjectAction, recoverProjectRuns, useProjectRun, waiting } from "./project-actions.js";
import { ComposerWorkspace } from "./components/ComposerWorkspace.js";
import { ComposerPlanDock } from "./components/ComposerPlanDock.js";
import { resolveActiveChannelPlan } from "./plan-steps.js";
import { AnnotationDialog, CodeReferences, useCodeReferences } from "./components/CodeReferences.js";
import { type Annotate, type CodeReference, type CodeSelection, type DiffAnchor, formatReferences } from "./code-references.js";
import { FileEditorPane, type OpenFileTab } from "./components/FileEditorPane.js";
import type { BrowserChatCapturePayload } from "./components/BrowserPreviewPane.js";
import { dataUrlToFile } from "./components/browser-utils.js";
import { GroupReplyComposer, GroupReplyList } from "./components/GroupReplies.js";
import { GroupDigestEntry } from "./components/GroupDigestPanel.js";
import { Inspector, type InspectorTab } from "./components/Inspector.js";
import { MarkdownContent } from "./components/MarkdownContent.js";
import { clearAskSession } from "./components/ask-session.js";
import {
  MessageRevisionDrawer,
  MessageRevisionOverlay,
  type InspectedRevisionState,
} from "./components/MessageRevisionOverlay.js";
import {
  buildQuotePreview,
  formatQuotedReplyMarkdown,
  formatQuotePreviewLine,
} from "./components/revision-highlight.js";
import { RichComposer, type RichComposerHandle } from "./components/RichComposer.js";
import { BotAvatar, GroupAvatar } from "./components/BotAvatar.js";
import { PanelResizeHandle, usePanelWidth } from "./components/PanelResizeHandle.js";
import { Collapsible } from "./components/Collapsible.js";
import { MessageJumpRail } from "./components/MessageJumpRail.js";
import { animateScrollTop, cancelScrollAnimation } from "./smooth-scroll.js";
import { SessionPermissions } from "./components/SessionPermissions.js";
import { CreateBotModal, CreateGroupModal } from "./components/Modals.js";
import { AppDialogHost } from "./components/AppDialogHost.js";
import { confirmDialog, promptDialog } from "./app-dialog.js";
import { validRemoteCwd, type RemoteHostSummary } from "@haoagent/shared";
import { isRemoteCli, remoteChoices, remoteRuntimeIssue, sessionInput, useRemotePool, useRemotePoolHosts, type SessionWorkspace } from "./remote-cli.js";
import { useRemoteHosts } from "./use-remote-hosts.js";
import { SshHostKeyDialog } from "./components/SshHostKeyDialog.js";
import { SshPassphraseDialog } from "./components/SshPassphraseDialog.js";
import { ModelPicker } from "./components/ModelPicker.js";
import { NotificationCenter } from "./components/NotificationCenter.js";
import { SettingsPage, type SettingsTab } from "./components/SettingsPage.js";
import { BackgroundFxLayer } from "./bgfx/BackgroundFxLayer.js";
import { useBgFxPrefs } from "./bgfx/prefs.js";
import {
  applyNotificationEvent,
  pendingActionable,
  shouldShowSystemNotification,
  unreadByChannel,
  unreadCount,
} from "./notifications.js";
import {
  onDesktopNotificationClick,
  setAppBadge,
  showSystemNotification,
} from "./system-notify.js";
import {
  SidebarContextMenu,
  type SidebarContextMenuState,
  type SidebarContextTarget,
} from "./components/SidebarContextMenu.js";
import {
  TabContextMenu,
  type TabContextMenuState,
  type TabContextTarget,
} from "./components/TabContextMenu.js";
import {
  computeClosableTabKeys,
  fileTabKey,
  mergeRefreshedChannels,
  orderWorkspaceTabs,
  parsePersistedWorkspaceTabs,
  pruneChannelRefreshMutations,
  reconcileWorkspaceTabs,
  serializePersistedWorkspaceTabs,
  WORKSPACE_TABS_STORAGE_KEY,
  type ChannelRefreshMutation,
} from "./tab-utils.js";
import { SkillsPage } from "./components/SkillsPage.js";
import { suggestContinuation } from "./composer-completion.js";
import { collectComposerHistory } from "./composer-history.js";
import { useComposerAssist } from "./use-composer-assist.js";
import { ComposerSuggestions } from "./components/ComposerSuggestions.js";
import { EnhancePreview } from "./components/EnhancePreview.js";
import {
  archiveTimestamp,
  buildArchivedMeta,
  buildArchivedMetaTooltip,
  deriveArchivedTitle,
  formatArchivedRelative,
  groupArchivedChannels,
} from "./archived-sessions.js";
import {
  formatSubsessionToggleTitle,
  resolveBotClickSessionId,
  resolvePrimarySessionForChannel,
  resolveRootSubsessionState,
  sliceVisibleBotSessions,
} from "./sidebar-sessions.js";
import { FeedbackDialog, PROJECT_URL as GITHUB_PROJECT_URL, type FeedbackDraft } from "./components/FeedbackDialog.js";
import { WorkItemsPanel } from "./components/WorkItemsPanel.js";
import { BrowserTabHost, type BrowserTabHostHandle } from "./components/BrowserTabHost.js";
import { BrowserDataImportModal } from "./components/BrowserDataImportModal.js";
import type { BrowserPaneMeta } from "./components/BrowserPreviewPane.js";
import {
  browserTabKey,
  getBrowserProfileById,
  isSafeHttpOrFileUrl,
  loadBrowserHistory,
  mergeBrowserHistory,
  recordBrowserHistoryEntry,
} from "./components/browser-utils.js";
import {
  IconArrowDown,
  IconArrowUp,
  IconAt,
  IconBell,
  IconBot,
  IconChat,
  IconCheck,
  IconCheckSquare,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconMaximize,
  IconFile,
  IconPin,
  IconFolder,
  IconGitFork,
  IconGithub,
  IconGlobe,
  IconGroup,
  IconHome,
  IconImport,
  IconPaperclip,
  IconPlus,
  IconRefresh,
  IconReply,
  IconRotateCcw,
  IconSearch,
  IconSettings,
  IconSidebarLeft,
  IconSidebarRight,
  IconTerminal,
  IconSparkles,
  IconStop,
  IconSubSession,
  IconXSocial,
  IconZap,
  RuntimeBrandIcon,
  ShellBrandIcon,
} from "./icons.js";

type WorkspaceView = "chat" | "items" | "automations" | "skills";

export interface PendingAttachment extends AttachmentRecord {
  id: string;
  previewUrl?: string;
  uploading?: boolean;
  /**
   * 本地原始文件；发送时才上传到工作区，未发送的附件不会落盘。
   * 只保留 File 引用（磁盘句柄），不在这里存 dataURL，避免几十 MB 的附件常驻内存。
   */
  file?: File;
}

export interface ReplyTarget {
  messageId: string;
  senderName: string;
  senderBotId?: string | null;
  preview: string;
}

function sidebarTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const minutes = Math.floor((Date.now() - date.getTime()) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时`;
  if (minutes < 43200) return `${Math.floor(minutes / 1440)} 天`;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function formatMessageTimestamp(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (date.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日 ${hh}:${mm}`;
  }
  return `${date.getFullYear()}年${month}月${day}日 ${hh}:${mm}`;
}


const TerminalDock = React.lazy(() => import("./components/TerminalDock.js"));

const X_PROFILE_URL = "https://x.com/Haooah2003";

declare global {
  interface Window {
    readonly __HAOAGENT_WINDOWS_TITLEBAR__?: true;
  }
}

function appendMessageBlock(
  blocks: MessageTimelineBlock[] | undefined,
  kind: "thought" | "text",
  delta: string
): MessageTimelineBlock[] {
  const next = blocks ? [...blocks] : [];
  if (!delta) return next;
  const last = next[next.length - 1];
  if (last && last.type === kind) {
    next[next.length - 1] = { ...last, text: last.text + delta };
  } else {
    next.push({ type: kind, text: delta });
  }
  return next;
}

function ensureToolMessageBlock(
  blocks: MessageTimelineBlock[] | undefined,
  callId: string
): MessageTimelineBlock[] {
  const next = blocks ? [...blocks] : [];
  if (!next.some((b) => b.type === "tool" && b.callId === callId)) {
    next.push({ type: "tool", callId });
  }
  return next;
}

function appendCustomMessageBlock(
  blocks: MessageTimelineBlock[] | undefined,
  block: MessageTimelineBlock
): MessageTimelineBlock[] {
  const next = blocks ? [...blocks] : [];
  if (block.type === "subsession") {
    const exists = next.some(
      (b) =>
        b.type === "subsession" &&
        b.kind === block.kind &&
        b.sessionId === block.sessionId &&
        (block.taskId ? b.taskId === block.taskId : true)
    );
    if (exists) return next;
  } else if (block.type === "bot_dispatch") {
    const exists = next.some(
      (b) =>
        b.type === "bot_dispatch" &&
        b.kind === block.kind &&
        b.dispatchId === block.dispatchId
    );
    if (exists) return next;
  } else if (block.type === "steering") {
    const exists = next.some((b) => b.type === "steering" && b.id === block.id);
    if (exists) return next;
  }
  next.push(block);
  return next;
}

function blocksCompleteness(blocks: MessageTimelineBlock[] | undefined): number {
  if (!blocks || blocks.length === 0) return 0;
  let score = 0;
  for (const b of blocks) {
    if (b.type === "tool") score += 20;
    else if (b.type === "subsession") score += 25;
    else if (b.type === "bot_dispatch") score += 25;
    else if (b.type === "group_milestone") score += 25;
    else if (b.type === "steering") score += 25;
    else if (b.type === "plan" || b.type === "compaction") score += 20;
    else score += b.text.length;
  }
  return score;
}

function formatWorkDuration(start: string, end: string): string {
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "耗时不到 1 秒";
  const seconds = Math.floor(ms / 1000);
  const parts = [seconds >= 3600 && `${Math.floor(seconds / 3600)} 小时`,
    seconds >= 60 && `${Math.floor(seconds / 60) % 60} 分`, `${seconds % 60} 秒`];
  return `耗时 ${parts.filter(Boolean).join(" ")}`;
}

function isAppForeground(): boolean {
  return document.hasFocus() && document.visibilityState === "visible";
}

export function App() {
  const { t } = useTranslation("common");
  const [leftPanelWidth, setLeftPanelWidth] = usePanelWidth("left");
  const [rightPanelWidth, setRightPanelWidth] = usePanelWidth("right");
  const [sideChatWidth, setSideChatWidth] = usePanelWidth("side-chat");
  const [sideChatWide, setSideChatWide] = useState(false);
  const pendingSends = useRef(new Map<string, number>());
  const [wsState, setWsState] = useState<WsConnectionState>({
    phase: "connecting",
    attempt: 0,
    maxAttempts: 5,
    wasConnected: false,
  });
  const wsConnected = wsState.phase === "connected";
  const [wsReconnectedNotice, setWsReconnectedNotice] = useState(false);
  const [wsDetailExpanded, setWsDetailExpanded] = useState(false);
  const wsHandleRef = useRef<DaemonWsHandle | null>(null);
  const prevWsPhaseRef = useRef<WsConnectionState["phase"]>("connecting");
  const reconnectBannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [systemInfo, setSystemInfo] = useState<SystemInfoResponse | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeHealthInfo[]>([]);
  const [mcpServers, setMcpServers] = useState<GlobalMcpServerRecord[]>([]);
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [channels, setChannels] = useState<ChannelRecord[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [workspaceTarget, setWorkspaceTarget] = useState<WorkspaceTarget | null>(null);
  const [archivedChannels, setArchivedChannels] = useState<ChannelRecord[]>([]);
  const initialWorkspaceTabsRef = useRef<ReturnType<typeof parsePersistedWorkspaceTabs> | null>(null);
  if (!initialWorkspaceTabsRef.current) {
    let raw: string | null = null;
    try {
      raw = child ? JSON.stringify({ openTabIds: [child], activeChannelId: child }) : localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY);
    } catch {
      raw = null;
    }
    const tabs = parsePersistedWorkspaceTabs(raw);
    tabs.openFileTabs = tabs.openFileTabs.filter(t => !t.channelId || ownsSession(t.channelId));
    initialWorkspaceTabsRef.current = tabs;
  }
  const [openTabIds, setOpenTabIds] = useState<string[]>(
    () => initialWorkspaceTabsRef.current?.openTabIds ?? []
  );
  const [activeChannelId, setActiveChannelId] = useState<string>(
    () => initialWorkspaceTabsRef.current?.activeChannelId ?? ""
  );
  const [openFileTabs, setOpenFileTabs] = useState<OpenFileTab[]>(
    () => initialWorkspaceTabsRef.current?.openFileTabs ?? []
  );
  const [activeFileTabId, setActiveFileTabId] = useState<string>(
    () => initialWorkspaceTabsRef.current?.activeFileTabId ?? ""
  );
  const [openBrowserTabs, setOpenBrowserTabs] = useState<BrowserTabDescriptor[]>([]);
  const [activeBrowserTabId, setActiveBrowserTabId] = useState<string>("");
  const [browserLayoutMode, setBrowserLayoutMode] = useState<"full" | "split" | "pip">("split");
  const browserLayoutModeRef = useRef(browserLayoutMode);
  browserLayoutModeRef.current = browserLayoutMode;
  const [browserSplitWidth, setBrowserSplitWidth] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem("haoagent:browser-split-width"));
      return Number.isFinite(v) && v >= 320 ? v : null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    try {
      if (browserSplitWidth === null) localStorage.removeItem("haoagent:browser-split-width");
      else localStorage.setItem("haoagent:browser-split-width", String(browserSplitWidth));
    } catch {
      // ignore
    }
  }, [browserSplitWidth]);
  const openBrowserTabsRef = useRef<BrowserTabDescriptor[]>([]);
  openBrowserTabsRef.current = openBrowserTabs;
  const activeBrowserTabIdRef = useRef(activeBrowserTabId);
  activeBrowserTabIdRef.current = activeBrowserTabId;
  const browserHostRef = useRef<BrowserTabHostHandle | null>(null);
  const [browserHistory, setBrowserHistory] = useState<BrowserHistoryEntry[]>(() => loadBrowserHistory());
  const [browserImportModal, setBrowserImportModal] = useState<{ partition: string; profileLabel: string } | null>(null);
  const [browserCursorByTab, setBrowserCursorByTab] = useState<Record<string, BrowserCursorEvent | null>>({});
  const [browserAuthNoticeByTab, setBrowserAuthNoticeByTab] = useState<Record<string, string | null>>({});
  const browserOpHandlerRef = useRef<((op: BrowserAgentOpRequest) => void) | null>(null);
  const openTabIdsRef = useRef(openTabIds);
  openTabIdsRef.current = openTabIds;
  const openFileTabsRef = useRef(openFileTabs);
  openFileTabsRef.current = openFileTabs;
  const activeFileTabIdRef = useRef(activeFileTabId);
  activeFileTabIdRef.current = activeFileTabId;
  const refreshCoreSeqRef = useRef(0);
  const refreshRuntimesSeqRef = useRef(0);
  const channelMutationEpochRef = useRef(0);
  const channelRefreshMutationsRef = useRef<Map<string, ChannelRefreshMutation<ChannelRecord>>>(new Map());
  const recordChannelUpsert = (channel: ChannelRecord) => {
    const epoch = ++channelMutationEpochRef.current;
    channelRefreshMutationsRef.current.set(channel.id, { epoch, kind: "upsert", channel });
  };
  const recordChannelRemove = (channelId: string) => {
    const epoch = ++channelMutationEpochRef.current;
    channelRefreshMutationsRef.current.set(channelId, { epoch, kind: "remove" });
  };
  const [messageRows, setMessages] = useState<MessageRecord[]>([]);
  const messages = useMemo(
    () => orderTaskNotices(messageRows.filter((message) => message.channelId === activeChannelId)),
    [messageRows, activeChannelId]
  );
  // 渲染层防御：静默收口的裸 NO_REPLY 消息即使删除事件丢失也不显示
  const visibleMessages = useMemo(
    () => messages.filter((message) => !isHiddenNoReplyMessage(message)),
    [messages]
  );

  const [creatingSession, setCreatingSession] = useState(false);
  const { list: approvals, update: setApprovals, refresh: refreshApprovals } = useLiveList<ApprovalRecord>();
  const [selectedQuestionId, setSelectedQuestionId] = useState("");
  const [offers, setOffers] = useState<OfferRecord[]>([]);
  const { list: notifications, update: setNotifications, refresh: refreshNotifications } = useLiveList<NotificationRecord>();
  const [finishedChannels, setFinishedChannels] = useState<Set<string>>(() => new Set());
  const [showNotifications, setShowNotifications] = useState(false);
  const [channelQueues, setChannelQueues] = useState<Record<string, QueuedMessageRecord[]>>({});
  const [steeringQueueId, setSteeringQueueId] = useState<string | null>(null);
  const [pendingSteeringsByChannel, setPendingSteeringsByChannel] = useState<
    Record<
      string,
      Array<{ tempId: string; content: string; attachments: AttachmentRecord[]; createdAt: string }>
    >
  >({});
  const [itemsRefreshSignal, setItemsRefreshSignal] = useState(0);
  const [automationsRefreshSignal, setAutomationsRefreshSignal] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [groupReplyDrafts, setGroupReplyDrafts] = useState<Record<string, GroupReplyInput | undefined>>({});
  const draft = drafts[activeChannelId] || "";
  const setDraft = (value: string | ((prior: string) => string)) => setDrafts((previous) => ({
    ...previous, [activeChannelId]: typeof value === "function" ? value(previous[activeChannelId] || "") : value,
  }));
  const [searchQuery, setSearchQuery] = useState("");

  // 布局折叠与弹窗状态
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("chat");
  const [focusedSkillName, setFocusedSkillName] = useState<string>("");
  const [showSidebar, setShowSidebar] = useState(!child);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("runtimes");
  const [settingsFocusSection, setSettingsFocusSection] = useState<{ id: string; nonce: number } | null>(null);
  const [bgfxPrefs] = useBgFxPrefs();
  const workbenchStageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const chatStageRef = useRef<HTMLDivElement>(null);
  const [settingsBotId, setSettingsBotId] = useState("");
  const [botsOpen, setBotsOpen] = useState(true);
  const [paletteQuery, setPaletteQuery] = useState("");
  const sidebarSearchRef = useRef<HTMLInputElement>(null);
  const palette = useCommandPalette();
  const [searchText, setSearchText] = useState("");
  const [itemTarget, setItemTarget] = useState<{ id: string; closed: boolean }>();
  const [searchScope, setSearchScope] = useState<string | null>(null);
  const [projectSettings, setProjectSettings] = useState<ProjectRecord | null>(null);
  const [hidePaused, setHidePaused] = useState(false);
  const [sortBots, setSortBots] = useState(false);
  const [draggingBotId, setDraggingBotId] = useState<string | null>(null);
  const [botDragOver, setBotDragOver] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [searchTarget, setSearchTarget] = useState<{ channelId: string; id: string } | null>(null);
  const searchTargetRef = useRef(searchTarget);
  searchTargetRef.current = searchTarget;
  const [historyContext, setHistoryContext] = useState<MessageRecord[]>([]);
  const [loadedChannelId, setLoadedChannelId] = useState("");
  const loadedChannelIdRef = useRef(loadedChannelId);
  loadedChannelIdRef.current = loadedChannelId;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [subsessionOverrides, setSubsessionOverrides] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setSubsessionOverrides({});
  }, [activeChannelId]);
  const [collapsedBotIds, setCollapsedBotIds] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem("haoagent:collapsedBots");
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const [expandedSessionLists, setExpandedSessionLists] = useState<Record<string, boolean>>({});
  const [lastPrimarySessionByBot, setLastPrimarySessionByBot] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem("haoagent:lastPrimarySessionByBot");
      return raw ? (JSON.parse(raw) as Record<string, string>) : {};
    } catch {
      return {};
    }
  });
  const [sidebarContextMenu, setSidebarContextMenu] = useState<SidebarContextMenuState | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<TabContextMenuState | null>(null);
  const [pinnedTabKeys, setPinnedTabKeys] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("haoagent:pinnedTabs");
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      // 会话标签已不在顶部显示，历史遗留的 `ch:` 固定项不再有意义。
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string" && !x.startsWith("ch:"))
        : [];
    } catch {
      return [];
    }
  });
  const [closedTabHistory, setClosedTabHistory] = useState<OpenFileTab[]>([]);
  const reopenLastClosedTabRef = useRef<() => void>(() => {});
  const [inlineRename, setInlineRename] = useState<InlineRenameTarget | null>(null);
  const [renameSaving, setRenameSaving] = useState(false);
  const [deleteDialog, setDeleteDialog] = useState<{
    kind: "bot" | "channel";
    id: string;
    title: string;
    description: string;
    name: string;
  } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deletingChannelIds, setDeletingChannelIds] = useState<Record<string, boolean>>({});
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showCreateGroup, setShowCreateGroup] = useState(false);
  const [showMentionMenu, setShowMentionMenu] = useState(false);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionSelectedIdx, setMentionSelectedIdx] = useState(0);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const [feedback, setFeedback] = useState<FeedbackDraft | null>(null);
  const [atDraftEnd, setAtDraftEnd] = useState(false);
  const [composing, setComposing] = useState(false);
  const [hideSuggestion, setHideSuggestion] = useState(false);
  const composerAssistPrefs = systemInfo?.settings.composerAssist ?? DEFAULT_COMPOSER_ASSIST_PREFERENCES;
  const completion = atDraftEnd && !composing && !hideSuggestion && !showMentionMenu && composerAssistPrefs.ghostCompletion
    ? suggestContinuation(draft, messages) : "";
  const composerHistory = useMemo(() => collectComposerHistory(messages), [messages]);
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [checkingCliUpdates, setCheckingCliUpdates] = useState(false);
  const [showNewSessionMenu, setShowNewSessionMenu] = useState(false);
  const [newSessionMenuPos, setNewSessionMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [pendingAttachments, setPendingAttachments] = useState<Record<string, PendingAttachment[]>>({});
  const [replyTargets, setReplyTargets] = useState<Record<string, ReplyTarget | null>>({});
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [sideSource, setSideSource] = useState<SideSource>();
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const [inspectedRevision, setInspectedRevision] = useState<InspectedRevisionState | null>(null);
  const [activeJumpMsgId, setActiveJumpMsgId] = useState<string>("");
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [composerDragOver, setComposerDragOver] = useState(false);
  const composerDragDepthRef = useRef(0);
  const [lightboxState, setLightboxState] = useState<{
    images: LightboxImageItem[];
    index: number;
  } | null>(null);
  const [toast, setToast] = useState("");
  const [tokenMilestones, setTokenMilestones] = useState<TokenMilestonesResponse | null>(null);
  const [channelStats, setChannelStats] = useState<ChannelSessionStats | null>(null);
  const [costCurrency, toggleCostCurrency] = useCostCurrency();
  const [activeBadgeId, setActiveBadgeId] = useState<TokenMilestoneId | null>(null);
  const celebratedRef = useRef<TokenMilestoneId | null>(null);
  const milestoneCheckTimerRef = useRef<number | null>(null);
  const [daemonError, setDaemonError] = useState("");
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const channelAttachments = pendingAttachments[activeChannelId] ?? [];
  const activeReplyTarget = replyTargets[activeChannelId] ?? null;
  const activeQueue = channelQueues[activeChannelId] ?? [];
  const [dismissedPlanIds, setDismissedPlanIds] = useState<Record<string, boolean>>({});
  const activeChannelPlan = useMemo(() => {
    const plan = resolveActiveChannelPlan(messages);
    if (!plan) return null;
    if (plan.messageStatus !== "streaming" && dismissedPlanIds[plan.messageId]) return null;
    return plan;
  }, [messages, dismissedPlanIds]);
  const activeChannelRef = useRef(activeChannelId);
  activeChannelRef.current = activeChannelId;
  const messageRowsRef = useRef(messageRows);
  messageRowsRef.current = messageRows;
  const showSidebarRef = useRef(showSidebar);
  showSidebarRef.current = showSidebar;
  const showSettingsRef = useRef(showSettings);
  showSettingsRef.current = showSettings;
  const botMap = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const mentionTokens = useMemo(
    () => ["所有人", "全体成员", "all", "everyone", ...bots.flatMap((b) => [b.id, b.name])],
    [bots]
  );
  const channelMap = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const [dispatchProgressMap, setDispatchProgressMap] = useState<
    Map<
      string,
      {
        status: import("@haoagent/shared").BotDispatchStatus;
        activity?: string;
        pendingApprovals?: number;
        needsHumanInput?: boolean;
      }
    >
  >(() => new Map());
  const [syncingToGroup, setSyncingToGroup] = useState(false);
  const away = !!activeChannelId && !ownsSession(activeChannelId);
  const activeChannel = activeChannelId ? channelMap.get(activeChannelId) ?? null : null;
  const resolveBotWorkspacePath = (bot: BotConfig) =>
    bot.workspaceRoot ||
    systemInfo?.settings.defaultWorkspaceRoot ||
    (systemInfo?.botsDir ? `${systemInfo.botsDir}\\${bot.id}\\workspace` : "");

  const resolveChannelWorkspacePath = (channel: ChannelRecord) =>
    channel.workspaceRoot ||
    (systemInfo?.groupsDir ? `${systemInfo.groupsDir}\\${channel.id}\\workspace` : "");

  const activeDmBot = activeChannel?.type === "dm" ? botMap.get(activeChannel.memberBotIds[0]) ?? null : null;
  const workspaceDir = activeChannel?.type === "group" ? resolveChannelWorkspacePath(activeChannel) :
    activeChannel?.workspaceRoot || (activeDmBot ? resolveBotWorkspacePath(activeDmBot) : "");
  const [annotation, setAnnotation] = useState<{ anchor: DiffAnchor; channel: ChannelRecord; workspace: string }>();
  const isBrowserFull = Boolean(activeBrowserTabId) && browserLayoutMode === "full";
  const isBrowserSplit = Boolean(activeBrowserTabId) && browserLayoutMode === "split";
  const codeRefs = useCodeReferences(activeChannelId, workspaceDir, !activeFileTabId && !isBrowserFull);
  const buffers = useRef(new Map<string, BufferState>());
  const backupDirty = useRef(false);
  const trackBuffer = useCallback((id: string, content?: string, original?: string) => {
    if (content === undefined) buffers.current.delete(id);
    else buffers.current.set(id, { content, original: original ?? "" });
    backupDirty.current = true;
    codeRefs.setBuffer(id, content);
  }, [codeRefs.setBuffer]);
  const checkingRefs = useRef(new Set<string>());
  const sendInputs = { channel: activeChannelId, workspaceDir, draft, refs: codeRefs.items,
    attachments: pendingAttachments[activeChannelId], reply: replyTargets[activeChannelId], group: groupReplyDrafts[activeChannelId] };
  const currentSendInputs = useRef(sendInputs);
  currentSendInputs.current = sendInputs;
  const terminalPrefs = useTerminalPreferences();
  const { prefs: chatAppearance } = useChatAppearance();
  const floating = useTerminals("floating", terminalPrefs.value.directory || terminalPrefs.home, true, terminalPrefs.value.shell, true);
  useEffect(() => {
    if (!floating.available || !terminalPrefs.value.key) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.getModifierState("AltGraph") || e.metaKey || e.shiftKey || !e.ctrlKey || !e.altKey ||
        e.code !== `Key${terminalPrefs.value.key}` || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) floating.toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });
  const toolOutputsRef = useRef<ReturnType<typeof useToolOutputs> | null>(null);
  const terminalOpHandlerRef = useRef<((op: TerminalBotOperationRequest) => void) | null>(null);
  const remote = useRemoteHosts(op => {
    if (op.hostId && ownsSession(op.channelId)) terminalOpHandlerRef.current?.(op);
  });
  const activeChannelRemoteHost = activeChannel?.hostId
    ? remote.hosts.find((host) => host.id === activeChannel.hostId)
    : undefined;
  useRemotePoolHosts(remote.hosts);
  const remoteCli = isRemoteCli(activeChannel);
  const activePool = useRemotePool(remoteCli ? activeChannelRemoteHost : undefined, activeChannelId);
  const activeRuntime = activeChannel?.session?.runtimeType;
  const sessionHealth = remoteCli ? activePool.runtimes : runtimes;
  const activeHealth = sessionHealth.find(r => r.type === activeRuntime);
  const remoteIssue = remoteCli && !activePool.loading
    ? activePool.error || remoteRuntimeIssue(activeHealth)
    : "";
  const menuTarget = sidebarContextMenu?.target;
  const menuChannel = menuTarget?.kind === "session" ? menuTarget.channel
    : menuTarget?.kind === "bot" ? menuTarget.primary : undefined;
  const parent = menuChannel && channelMap.get(menuChannel.id);
  const childPool = useRemotePool(isRemoteCli(parent) && parent?.session?.primary
    ? remote.hosts.find(h => h.id === parent.hostId) : undefined, parent?.id);
  const remoteChildChoices = isRemoteCli(parent) ? remoteChoices(childPool.runtimes) : undefined;
  const activeTerminalDir = activeChannel?.worktreeBranch && !activeChannel.workspaceRoot ? "" : workspaceDir;
  const terminals = useTerminals(
    activeChannelId,
    activeTerminalDir,
    !away && !showSettings && workspaceView === "chat",
    terminalPrefs.value.shell,
    false,
    () => toolOutputsRef.current?.select(""),
    activeChannel?.hostId
      ? {
          hostId: activeChannel.hostId,
          host: activeChannelRemoteHost,
          onDisconnected: (hostId) => {
            const target = remote.hosts.find((h) => h.id === hostId);
            if (!target) {
              showToastMsg("未找到该远程主机，请先在「设置 → 远程主机」检查配置");
              return;
            }
            if (target.state === "connecting" || target.state === "reconnecting") {
              showToastMsg(`正在连接远程主机「${target.label}」，请稍候…`);
              return;
            }
            showToastMsg(`远程主机「${target.label}」未连接，正在自动连接…`);
            void api.connectRemoteHost(hostId).then(() => remote.refresh()).catch((err) => {
              showToastMsg(err instanceof Error ? err.message : String(err));
            });
          },
        }
      : undefined
  );
  const terminalsSelectRef = useRef(terminals.select);
  terminalsSelectRef.current = terminals.select;
  const terminalsUpdateRef = useRef(terminals.update);
  terminalsUpdateRef.current = terminals.update;
  const toolOutputs = useToolOutputs(
    activeChannelId,
    !showSettings && workspaceView === "chat",
    wsState.phase,
    () => terminalsSelectRef.current("")
  );
  toolOutputsRef.current = toolOutputs;
  const [terminalGrants, setTerminalGrants] = useState<Record<string, TerminalGrantRecord[]>>({});
  const handleTerminalGrantsChanged = useCallback((terminalId: string, grants: TerminalGrantRecord[]) => {
    setTerminalGrants((prev) => ({ ...prev, [terminalId]: grants }));
  }, []);
  const activeChannelBots = useMemo(
    () =>
      (activeChannel?.memberBotIds ?? [])
        .map((id) => botMap.get(id))
        .filter((b): b is BotConfig => Boolean(b))
        .map((b) => ({ id: b.id, name: b.name })),
    [activeChannel, botMap]
  );
  const botNameMap = useMemo(() => new Map(bots.map((b) => [b.id, b.name])), [bots]);
  const terminalBinaryOverrides = useMemo(() => ({
    codex: systemInfo?.settings.runtimeBinaryOverrides?.["codex-app"] || undefined,
    claude: systemInfo?.settings.runtimeBinaryOverrides?.["claude-sdk"] || undefined,
    opencode: systemInfo?.settings.runtimeBinaryOverrides?.["opencode"] || undefined,
    pi: systemInfo?.settings.runtimeBinaryOverrides?.["pi"] || undefined,
  }), [systemInfo?.settings.runtimeBinaryOverrides]);
  const awaitingInitialization = waiting(useProjectRun(activeChannelId, activeChannel?.workspaceRoot ?? ""));
  const activeChannelProject = activeChannel?.projectId ? projects.find((p) => p.id === activeChannel.projectId) : undefined;
  const workspaceAgentContext = useMemo<TerminalAgentContext>(() => {
    const presets: TerminalAgentDirectoryPreset[] = [];
    const pushPreset = (label: string, dir?: string) => {
      const cleaned = dir?.trim();
      if (!cleaned) return;
      if (presets.some((p) => p.path === cleaned)) return;
      presets.push({ label, path: cleaned });
    };
    const effectiveWorkspace = activeChannel?.worktreeBranch && !activeChannel.workspaceRoot ? "" : workspaceDir;
    pushPreset(
      activeChannel?.worktreeBranch ? `Worktree · ${activeChannel.worktreeBranch}` : activeChannel?.type === "group" ? "群聊工作区" : "当前会话目录",
      effectiveWorkspace
    );
    if (activeChannelProject?.root) {
      pushPreset(`项目 · ${activeChannelProject.name}`, activeChannelProject.root);
    }
    if (activeDmBot) {
      pushPreset(`Bot · ${activeDmBot.name}`, resolveBotWorkspacePath(activeDmBot));
    }
    const extId = activeChannel?.session?.externalSessionId;
    const extRt = activeChannel?.session?.externalSessionRuntime;
    const resumeAgent =
      extRt === "codex-app"
        ? ("codex" as const)
        : extRt === "claude-sdk"
          ? ("claude" as const)
          : extRt === "opencode"
            ? ("opencode" as const)
            : extRt === "pi"
              ? ("pi" as const)
              : undefined;
    const resumeOption = extId && resumeAgent
      ? {
          agent: resumeAgent,
          sessionId: resumeAgent === "pi" ? piSessionId(extId) : extId,
          cwd: activeChannel.session?.externalSessionCwd || effectiveWorkspace || undefined,
          busy: Boolean(activeChannel.session?.busy),
          channelName: activeChannel.name,
        }
      : undefined;
    return {
      directoryPresets: presets,
      binaryOverrides: terminalBinaryOverrides,
      resumeOption,
      onOpenRuntimeSettings: () => openSettings("runtimes"),
    };
  }, [activeChannel, activeChannelProject, activeDmBot, workspaceDir, terminalBinaryOverrides, systemInfo]);
  const floatingAgentContext = useMemo<TerminalAgentContext>(() => {
    const presets: TerminalAgentDirectoryPreset[] = [];
    const floatDir = (terminalPrefs.value.directory || terminalPrefs.home || "").trim();
    if (floatDir) presets.push({ label: "浮动终端目录", path: floatDir });
    if (workspaceDir && workspaceDir !== floatDir) presets.push({ label: "当前工作区", path: workspaceDir });
    return {
      directoryPresets: presets,
      binaryOverrides: terminalBinaryOverrides,
      onOpenRuntimeSettings: () => openSettings("runtimes"),
    };
  }, [terminalPrefs.value.directory, terminalPrefs.home, workspaceDir, terminalBinaryOverrides]);
  const backgroundTerminalItems = useMemo<BackgroundTaskStatusItem[]>(() => {
    const list: BackgroundTaskStatusItem[] = [];
    for (const tab of terminals.tabs) {
      const ch = channelMap.get(tab.channelId);
      list.push({
        id: `term:${tab.id}`,
        kind: "terminal",
        channelId: tab.channelId,
        workspaceLabel: ch?.name || tab.channelId,
        title: tab.title,
        activity: tab.activity,
        onActivate: () => {
          if (tab.channelId !== activeChannelId) openChannelTabRef.current(tab.channelId);
          toolOutputsRef.current?.select("");
          terminals.select(tab.id, Boolean(terminals.expanded), JSON.stringify([tab.channelId, tab.root]));
        },
      });
    }
    for (const tab of floating.tabs) {
      list.push({
        id: `float:${tab.id}`,
        kind: "floating",
        channelId: "floating",
        workspaceLabel: "浮动终端",
        title: tab.title,
        activity: tab.activity,
        onActivate: () => {
          floating.select(tab.id, false, JSON.stringify(["floating", ""]));
        },
      });
    }
    for (const entry of toolOutputs.openEntries) {
      const ch = channelMap.get(entry.channelId);
      const state = entry.status === "running" ? "running" : entry.status === "completed" ? "completed" : "error";
      list.push({
        id: `ai:${entry.key}`,
        kind: "ai-output",
        channelId: entry.channelId,
        workspaceLabel: ch?.name || entry.channelId,
        title: `AI · ${shortCommandTitle(entry.command, entry.toolName)}`,
        activity: {
          state,
          source: "structured",
          reason: entry.status === "cancelled" ? "AI 命令已取消" : `AI 命令状态：${entry.status}`,
          unread: Boolean(toolOutputs.unreadKeys[entry.key]),
          updatedAt: Date.now(),
        },
        onActivate: () => {
          if (entry.channelId !== activeChannelId) openChannelTabRef.current(entry.channelId);
          terminals.select("");
          toolOutputs.select(entry.key, Boolean(toolOutputs.expanded), entry.channelId);
        },
      });
    }
    return list;
  }, [terminals.tabs, floating.tabs, toolOutputs.openEntries, toolOutputs.unreadKeys, channelMap, activeChannelId, terminals, floating, toolOutputs]);
  const terminalTopbarSummary = useMemo(
    () => summarizeActivities(backgroundTerminalItems.map((i) => i.activity)),
    [backgroundTerminalItems]
  );
  const terminalTopbarTone =
    terminalTopbarSummary.unread > 0
      ? "unread"
      : terminalTopbarSummary.error > 0
        ? "error"
        : terminalTopbarSummary.waitingInput > 0
          ? "waiting_input"
          : terminalTopbarSummary.running > 0
            ? "running"
            : "";
  const expandedTerminal = terminals.active && terminals.expanded ? terminals.active.id : "";
  const expandedAiOutput = toolOutputs.active && toolOutputs.expanded ? toolOutputs.active.key : "";
  const visibleChatId = !away && !showSettings && workspaceView === "chat" && !activeFileTabId && !isBrowserFull && !expandedTerminal && !expandedAiOutput && activeChannel
    ? activeChannel.id
    : "";
  const visibleChatIdRef = useRef(visibleChatId);
  visibleChatIdRef.current = visibleChatId;
  const notificationPrefs = useMemo<NotificationPreferences>(
    () => systemInfo?.settings.notifications ?? cloneDefaultNotificationPreferences(),
    [systemInfo?.settings.notifications]
  );
  const notifPrefsRef = useRef<NotificationPreferences>(notificationPrefs);
  notifPrefsRef.current = notificationPrefs;
  const openChannelTabRef = useRef<(channelId: string) => void>(() => {});
  const bellBtnRef = useRef<HTMLButtonElement>(null);
  const sidebarBeforeSettingsRef = useRef<boolean | null>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const bindChatScroll = useIdleScrollbar(chatScrollRef);
  const bindSidebarScroll = useIdleScrollbar();
  const scrollRafRef = useRef<number | null>(null);
  const programmaticScrollRef = useRef(false);
  const highlightTimerRef = useRef<number | null>(null);
  const autoFollowRef = useRef(true);
  const channelScrollSnapshotsRef = useRef<Map<string, ChannelScrollSnapshot>>(new Map());
  const pendingRestoreChannelRef = useRef<string>("");
  const prevVisibleChatIdRef = useRef<string>("");
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<RichComposerHandle>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const fileUploadRef = useRef<HTMLInputElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const newSessionMenuRef = useRef<HTMLDivElement>(null);

  const saveVisibleChatScroll = (container?: HTMLDivElement | null) => {
    const channelId = visibleChatIdRef.current;
    const el = container ?? chatScrollRef.current;
    if (
      !channelId ||
      !el ||
      loadedChannelIdRef.current !== channelId ||
      pendingRestoreChannelRef.current === channelId
    ) {
      return;
    }
    channelScrollSnapshotsRef.current.set(
      channelId,
      captureChannelScrollSnapshot(el, autoFollowRef.current),
    );
  };

  const openSettings = (tab?: SettingsTab, botId?: string, section?: string) => {
    saveVisibleChatScroll();
    if (tab) setSettingsTab(tab);
    if (botId !== undefined) setSettingsBotId(botId);
    setSettingsFocusSection(section ? { id: section, nonce: Date.now() } : null);
    if (!showSettingsRef.current) {
      sidebarBeforeSettingsRef.current = showSidebarRef.current;
      setShowSidebar(false);
      setShowSettings(true);
    }
  };

  const closeSettings = () => {
    if (!showSettingsRef.current) return;
    setShowSettings(false);
    const shouldRestore = sidebarBeforeSettingsRef.current ?? true;
    sidebarBeforeSettingsRef.current = null;
    if (shouldRestore) {
      setShowSidebar(true);
    }
  };

  const toggleSettings = () => {
    if (showSettingsRef.current) closeSettings();
    else openSettings();
  };

  useEffect(() => {
    if (child) return;
    try {
      localStorage.setItem("haoagent:collapsedBots", JSON.stringify(collapsedBotIds));
    } catch {
      // ignore storage errors
    }
  }, [collapsedBotIds]);

  useEffect(() => {
    if (child) return;
    try {
      localStorage.setItem(
        "haoagent:lastPrimarySessionByBot",
        JSON.stringify(lastPrimarySessionByBot)
      );
    } catch {
      // ignore storage errors
    }
  }, [lastPrimarySessionByBot]);

  const toggleBotCollapsed = (botId: string) => {
    setCollapsedBotIds((prev) => ({ ...prev, [botId]: !prev[botId] }));
  };

  const toggleSessionList = (botId: string) => {
    setExpandedSessionLists((prev) => ({ ...prev, [botId]: !prev[botId] }));
  };

  const expandBot = (botId: string) => {
    setBotsOpen(true);
    setCollapsedBotIds((prev) => (prev[botId] ? { ...prev, [botId]: false } : prev));
  };

  useEffect(() => {
    if (child) return;
    try {
      localStorage.setItem("haoagent:pinnedTabs", JSON.stringify(pinnedTabKeys.filter(key => !key.startsWith("term:"))));
    } catch {
      // ignore storage errors
    }
  }, [pinnedTabKeys]);

  useEffect(() => {
    if (child) return;
    try {
      localStorage.setItem(
        WORKSPACE_TABS_STORAGE_KEY,
        serializePersistedWorkspaceTabs({
          openTabIds,
          activeChannelId,
          openFileTabs,
          activeFileTabId,
        })
      );
    } catch {
      // ignore storage errors
    }
  }, [openTabIds, activeChannelId, openFileTabs, activeFileTabId]);

  useEffect(() => {
    if (child) return;
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey || e.defaultPrevented || e.isComposing || e.keyCode === 229 ||
          (e.target as HTMLElement | null)?.closest?.(".monaco-editor, .monaco-diff-editor, .xterm, .term-screen")) return;
      const target = e.target as HTMLElement | null;
      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);

      const key = e.key.toLowerCase();
      if (document.querySelector("[aria-modal=true]")) return;
      if (key === "f" && e.shiftKey) {
        e.preventDefault();
        setSearchScope("");
        return;
      }
      if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        setShowSidebar((v) => !v);
      } else if (key === "," && !e.shiftKey) {
        e.preventDefault();
        toggleSettings();
      } else if (key === "t" && e.shiftKey) {
        e.preventDefault();
        reopenLastClosedTabRef.current();
      } else if (!isEditing && key === "n" && e.shiftKey) {
        e.preventDefault();
        setShowCreateGroup(true);
      } else if (!isEditing && key === "n" && !e.shiftKey) {
        e.preventDefault();
        setShowCreateBot(true);
      } else if (!isEditing && key === "k" && !e.shiftKey) {
        e.preventDefault();
        closeSettings();
        setWorkspaceView((v) => (v === "skills" ? "chat" : "skills"));
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, []);

  useEffect(() => {
    if (!palette.open) setPaletteQuery("");
  }, [palette.open]);

  useEffect(() => {
    if (!showUserMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setShowUserMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowUserMenu(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showUserMenu]);

  useEffect(() => {
    if (!showNewSessionMenu) return;
    const updatePosition = () => {
      const el = newSessionMenuRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const menuWidth = 328;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuWidth - 12));
      setNewSessionMenuPos({ top: rect.bottom + 6, left });
    };
    updatePosition();
    const onMouseDown = (e: MouseEvent) => {
      if (newSessionMenuRef.current && !newSessionMenuRef.current.contains(e.target as Node)) {
        setShowNewSessionMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowNewSessionMenu(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", updatePosition);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", updatePosition);
    };
  }, [showNewSessionMenu]);

  useEffect(() => {
    const strip = tabsRef.current;
    const tab = strip?.querySelector(".tab-item.active");
    if (!strip || !tab) return;
    const viewport = strip.getBoundingClientRect();
    const bounds = tab.getBoundingClientRect();
    if (bounds.left < viewport.left) strip.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) strip.scrollLeft += bounds.right - viewport.right;
  }, [activeChannelId, activeFileTabId, expandedTerminal, showSettings, showSidebar]);

  useEffect(() => {
    const resolved = resolvePrimarySessionForChannel(activeChannel, channelMap);
    if (!resolved || activeChannel?.projectId) return;
    setLastPrimarySessionByBot((prev) =>
      prev[resolved.botId] === resolved.primaryId
        ? prev
        : { ...prev, [resolved.botId]: resolved.primaryId }
    );
  }, [activeChannel, channelMap]);

  const showToastMsg = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2600);
  };

  const refreshTokenMilestones = async (allowAutoCelebrate = false) => {
    try {
      const data = await api.usageMilestones();
      if (
        getTokenMilestoneIndex(data.celebratedId) > getTokenMilestoneIndex(celebratedRef.current)
      ) {
        celebratedRef.current = data.celebratedId;
      }
      setTokenMilestones(data);
      if (
        !child && allowAutoCelebrate &&
        data.highestUnlockedId &&
        getTokenMilestoneIndex(data.highestUnlockedId) >
          Math.max(
            getTokenMilestoneIndex(data.celebratedId),
            getTokenMilestoneIndex(celebratedRef.current)
          )
      ) {
        const nextTier = data.highestUnlockedId;
        celebratedRef.current = nextTier;
        setActiveBadgeId(nextTier);
        void api
          .celebrateTokenMilestone(nextTier)
          .then(({ celebratedId }) => {
            setTokenMilestones((prev) => (prev ? { ...prev, celebratedId } : prev));
          })
          .catch(() => {});
      }
    } catch {
      // Non-critical background check
    }
  };

  const refreshTokenMilestonesRef = useRef(refreshTokenMilestones);
  refreshTokenMilestonesRef.current = refreshTokenMilestones;

  useEffect(() => {
    void refreshTokenMilestonesRef.current(true);
    return () => {
      if (milestoneCheckTimerRef.current !== null) {
        window.clearTimeout(milestoneCheckTimerRef.current);
      }
    };
  }, []);

  const openTokenBadge = (id: TokenMilestoneId, snapshot?: TokenMilestonesResponse) => {
    if (snapshot) setTokenMilestones(snapshot);
    setActiveBadgeId(id);
    void refreshTokenMilestones(false);
  };

  const openChannelTab = (channelId: string) => {
    if (child && channelId !== child) return host?.focus(channelId);
    terminals.setExpanded("");
    toolOutputs.setExpanded("");
    saveVisibleChatScroll();
    closeSettings();
    setWorkspaceView("chat");
    setActiveFileTabId("");
    // Keep browser alive as PiP when user switches back to chat so running Agent ops stay visible.
    if (browserLayoutModeRef.current === "full" && activeBrowserTabIdRef.current) {
      setBrowserLayoutMode("pip");
    }
    if (!openTabIdsRef.current.includes(channelId)) {
      openTabIdsRef.current = [...openTabIdsRef.current, channelId];
    }
    setOpenTabIds((prev) => (prev.includes(channelId) ? prev : [...prev, channelId]));
    activeChannelRef.current = channelId;
    setShowMentionMenu(false);
    setMentionQuery("");
    setMentionSelectedIdx(0);
    setActiveChannelId(channelId);
  };
  openChannelTabRef.current = openChannelTab;
  // 关闭会话视图：仅隐藏中间区的聊天界面并回到默认工作区首页，会话本身保留在侧边栏，
  // 草稿、未读、通知与后台任务均不受影响；重新点击会话即可恢复视图。
  const closeSessionView = () => {
    if (child) return host?.focus(activeChannelId);
    if (!activeChannelId) return;
    saveVisibleChatScroll();
    closeSettings();
    setWorkspaceView("chat");
    terminals.setExpanded("");
    toolOutputs.setExpanded("");
    setShowMentionMenu(false);
    setMentionQuery("");
    setMentionSelectedIdx(0);
    activeChannelRef.current = "";
    setActiveChannelId("");
  };
  const openNotificationChannel = (channelId: string, approvalId?: string) => {
    if (!ownsSession(channelId)) return host?.focus(channelId);
    if (approvalId) setSelectedQuestionId(approvalId);
    if (channelId) openChannelTabRef.current(channelId);
  };
  const openNotification = (notification: NotificationRecord) => {
    const approvalId = notification.kind === "approval_requested" && !notification.resolvedAt ? notification.refId : undefined;
    openNotificationChannel(notification.channelId, approvalId);
    if (notification.kind === "github_pull") {
      setShowInspector(true);
      setInspectorTab("pr");
    }
  };

  const jumpToSession = (channelId: string) => {
    const target = channelMap.get(channelId);
    if (!target) {
      showToastMsg("该会话已不存在或已归档");
      return;
    }
    if (target.type === "dm" && !target.projectId && target.memberBotIds[0]) {
      expandBot(target.memberBotIds[0]);
    }
    const parentId = target.session?.parentSessionId;
    if (parentId) {
      setSubsessionOverrides((prev) => {
        if (!(parentId in prev)) return prev;
        const next = { ...prev };
        delete next[parentId];
        return next;
      });
    }
    openChannelTab(channelId);
  };

  const jumpToMessage = async (channelId: string, messageId: string) => {
    const activeTarget = channelMap.get(channelId);
    if (activeTarget) {
      setHistoryContext([]);
      jumpToSession(channelId);
      setSearchTarget({ channelId, id: messageId });
      return;
    }
    const archivedTarget = archivedChannels.find((ch) => ch.id === channelId);
    if (archivedTarget) {
      try {
        await api.restoreChannel(channelId);
        await refreshCore();
        if (!archivedTarget.projectId && archivedTarget.memberBotIds[0]) {
          expandBot(archivedTarget.memberBotIds[0]);
        }
        setHistoryContext([]);
        openChannelTab(channelId);
        setSearchTarget({ channelId, id: messageId });
        showToastMsg(`已恢复归档会话「${archivedTarget.name}」并定位消息`);
      } catch (err) {
        showToastMsg(err instanceof Error ? err.message : "无法打开已归档会话");
      }
      return;
    }
    showToastMsg("该历史会话已不存在");
  };

  const openFileInCenter = (bot: BotConfig, relPath: string, pin = false, line?: number) => {
    saveVisibleChatScroll();
    const tabId = `file:${bot.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    closeSettings();
    setWorkspaceView("chat");
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (line || (pin && prev[existingIdx].isPreview)) {
          return prev.map((t, i) => (i === existingIdx ? { ...t, isPreview: false, jump: line ? { line } : undefined } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope: "bot",
        jump: line ? { line } : undefined,
        botId: bot.id,
        botName: bot.name,
        relPath,
        fileName,
        isPreview: !pin,
        isDirty: false,
      };
      if (!pin) {
        const previewIdx = prev.findIndex((t) => t.isPreview && !t.isDirty);
        if (previewIdx !== -1) {
          const next = [...prev];
          next[previewIdx] = nextTab;
          return next;
        }
      }
      return [...prev, nextTab];
    });
    terminals.setExpanded("");
    toolOutputs.setExpanded("");
    setActiveBrowserTabId("");
    setActiveFileTabId(tabId);
  };

  const openChannelFileInCenter = (channel: ChannelRecord, relPath: string, pin = false, scope: "channel" | "workspace" = "channel", line?: number) => {
    saveVisibleChatScroll();
    if (!ownsSession(channel.id)) return host?.focus(channel.id);
    const tabId = `${scope === "workspace" ? "wsfile" : "chfile"}:${channel.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    closeSettings();
    setWorkspaceView("chat");
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (line || (pin && prev[existingIdx].isPreview)) {
          return prev.map((t, i) => (i === existingIdx ? { ...t, isPreview: false, jump: line ? { line } : undefined } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope,
        jump: line ? { line } : undefined,
        botId: "",
        botName: channel.name,
        channelId: channel.id,
        channelName: channel.name,
        relPath,
        fileName,
        isPreview: !pin,
        isDirty: false,
      };
      if (!pin) {
        const previewIdx = prev.findIndex((t) => t.isPreview && !t.isDirty);
        if (previewIdx !== -1) {
          const next = [...prev];
          next[previewIdx] = nextTab;
          return next;
        }
      }
      return [...prev, nextTab];
    });
    terminals.setExpanded("");
    toolOutputs.setExpanded("");
    setActiveBrowserTabId("");
    setActiveFileTabId(tabId);
  };

  const openGitChangesInCenter = (
    channel: ChannelRecord,
    opts: { scope: GitChangesScope; baseRef?: string; focusPath?: string }
  ) => {
    saveVisibleChatScroll();
    if (!ownsSession(channel.id)) return host?.focus(channel.id);
    const tabId = `gitchanges:${channel.id}`;
    const gitChanges = {
      scope: opts.scope,
      baseRef: opts.baseRef,
      focusPath: opts.focusPath,
      focusNonce: Date.now(),
    };
    closeSettings();
    setWorkspaceView("chat");
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        return prev.map((t, i) =>
          i === existingIdx ? { ...t, isPreview: false, gitChanges } : t
        );
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope: "git-changes",
        botId: "",
        botName: channel.name,
        channelId: channel.id,
        channelName: channel.name,
        relPath: "__git_changes__",
        fileName: "Changes",
        isPreview: false,
        isDirty: false,
        gitChanges,
      };
      return [...prev, nextTab];
    });
    terminals.setExpanded("");
    toolOutputs.setExpanded("");
    setActiveBrowserTabId("");
    setActiveFileTabId(tabId);
  };

  const pinFileTab = (tabId: string) => {
    setOpenFileTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, isPreview: false } : t))
    );
  };

  const setFileTabDirty = (tabId: string, dirty: boolean) => {
    setOpenFileTabs((prev) => {
      const idx = prev.findIndex((t) => t.tabId === tabId);
      if (idx === -1) return prev;
      const current = prev[idx];
      const nextPreview = dirty ? false : current.isPreview;
      if (Boolean(current.isDirty) === dirty && current.isPreview === nextPreview) {
        return prev;
      }
      return prev.map((t, i) =>
        i === idx ? { ...t, isDirty: dirty, isPreview: nextPreview } : t
      );
    });
  };

  const recordClosedTabs = (entries: OpenFileTab[]) => {
    if (entries.length === 0) return;
    setClosedTabHistory((prev) => {
      const next = [...prev];
      for (const entry of entries) {
        const entryKey = fileTabKey(entry.tabId);
        const existingIdx = next.findIndex((item) => fileTabKey(item.tabId) === entryKey);
        if (existingIdx !== -1) next.splice(existingIdx, 1);
        next.push(entry);
      }
      return next.slice(-15);
    });
  };

  const closeFileTab = async (tabId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const closing = openFileTabsRef.current.find((t) => t.tabId === tabId);
    if (
      closing?.isDirty &&
      !(await confirmDialog(`放弃「${closing.fileName}」未保存的修改？`, {
        title: "关闭未保存文件",
        confirmLabel: "放弃修改",
        danger: true,
      }))
    ) {
      return;
    }
    const latestClosing = openFileTabsRef.current.find((t) => t.tabId === tabId);
    if (latestClosing) {
      recordClosedTabs([{ ...latestClosing, isDirty: false }]);
    }
    setPinnedTabKeys((prev) => prev.filter((k) => k !== fileTabKey(tabId)));
    const next = openFileTabsRef.current.filter((t) => t.tabId !== tabId);
    setOpenFileTabs(next);
    setActiveFileTabId((currentActive) =>
      currentActive === tabId ? next[next.length - 1]?.tabId ?? "" : currentActive
    );
  };

  const pinnedTabSet = useMemo(() => new Set(pinnedTabKeys), [pinnedTabKeys]);

  // 会话不在顶部标签栏显示（侧边栏已有完整列表），这里只排文件与终端标签。
  const orderedWorkspaceTabs = useMemo(() => {
    type RawTab =
      | { key: string; kind: "terminal"; terminal: ShellTab; title: string; active: boolean }
      | { key: string; kind: "file"; fileTab: OpenFileTab; title: string; active: boolean }
      | { key: string; kind: "browser"; browserTab: BrowserTabDescriptor; title: string; active: boolean };
    const raw: RawTab[] = [];
    for (const ft of openFileTabs) {
      const active = !showSettings && workspaceView === "chat" && activeFileTabId === ft.tabId && !isBrowserFull;
      raw.push({ key: fileTabKey(ft.tabId), kind: "file", fileTab: ft, title: ft.fileName, active: active && !expandedTerminal });
    }
    for (const bt of openBrowserTabs) {
      const active = !showSettings && workspaceView === "chat" && activeBrowserTabId === bt.tabId && !expandedTerminal;
      raw.push({ key: browserTabKey(bt.tabId), kind: "browser", browserTab: bt, title: bt.title || "新标签", active });
    }
    for (const terminal of terminals.tabs) {
      if (expandedTerminal === terminal.id) {
        raw.push({ key: `term:${terminal.id}`, kind: "terminal", terminal, title: terminal.title, active: true });
      }
    }
    return orderWorkspaceTabs(raw, pinnedTabSet);
  }, [
    openFileTabs,
    openBrowserTabs,
    showSettings,
    workspaceView,
    activeFileTabId,
    activeBrowserTabId,
    isBrowserFull,
    pinnedTabSet,
    terminals.tabs,
    expandedTerminal,
  ]);

  const activateTerminal = (tab: ShellTab) => {
    const channel = channelMap.get(tab.channelId);
    if (!channel) return showToastMsg("原会话已不存在，请关闭此终端");
    const owner = channel.type === "dm" ? botMap.get(channel.memberBotIds[0]) : undefined;
    const path = channel.type === "group" ? resolveChannelWorkspacePath(channel) : channel.workspaceRoot || (owner ? resolveBotWorkspacePath(owner) : "");
    if (tab.root !== path) return showToastMsg("会话目录已变更，请关闭旧终端并新建终端");
    openChannelTab(tab.channelId);
    toolOutputs.select("");
    terminals.setExpanded(tab.id);
  };
  const activeWorkspaceTabKey = useMemo(() => {
    if (expandedTerminal) return `term:${expandedTerminal}`;
    if (activeBrowserTabId) return browserTabKey(activeBrowserTabId);
    if (activeFileTabId) return fileTabKey(activeFileTabId);
    return "";
  }, [activeBrowserTabId, activeFileTabId, expandedTerminal]);

  const togglePinTab = (tabKey: string) => {
    setPinnedTabKeys((prev) =>
      prev.includes(tabKey) ? prev.filter((k) => k !== tabKey) : [...prev, tabKey]
    );
    if (tabKey.startsWith("ft:")) {
      pinFileTab(tabKey.slice(3));
    }
  };

  const closeTabsByKeys = async (keysToClose: string[], focusKey?: string): Promise<boolean> => {
    if (keysToClose.length === 0) return true;
    const closeSet = new Set(keysToClose);
    const dirty = openFileTabsRef.current.filter(t => t.isDirty && closeSet.has(fileTabKey(t.tabId)));
    if (
      dirty.length &&
      !(await confirmDialog(`放弃 ${dirty.length} 个文件未保存的修改？`, {
        title: "关闭未保存文件",
        confirmLabel: "放弃修改",
        danger: true,
      }))
    ) {
      return false;
    }
    const closing = terminals.tabs.filter(t => closeSet.has(`term:${t.id}`));
    if (closing.length && !(await terminals.close(closing.map(t => t.id)))) return false;
    const closedEntries: OpenFileTab[] = [];
    for (const tab of orderedWorkspaceTabs) {
      if (!closeSet.has(tab.key) || tab.kind !== "file") continue;
      closedEntries.push({ ...tab.fileTab, isDirty: false });
    }
    recordClosedTabs(closedEntries);

    const remainingFileTabs = openFileTabsRef.current.filter((ft) => !closeSet.has(fileTabKey(ft.tabId)));
    setOpenFileTabs(remainingFileTabs);
    const remainingBrowserTabs = openBrowserTabsRef.current.filter((bt) => !closeSet.has(browserTabKey(bt.tabId)));
    if (remainingBrowserTabs.length !== openBrowserTabsRef.current.length) {
      setOpenBrowserTabs(remainingBrowserTabs);
      setActiveBrowserTabId((curr) =>
        curr && closeSet.has(browserTabKey(curr))
          ? remainingBrowserTabs[remainingBrowserTabs.length - 1]?.tabId ?? ""
          : curr
      );
    }
    setPinnedTabKeys((prev) => prev.filter((k) => !closeSet.has(k)));

    if (focusKey && !closeSet.has(focusKey)) {
      if (focusKey.startsWith("term:")) {
        const keep = terminals.tabs.find(t => `term:${t.id}` === focusKey);
        if (keep) activateTerminal(keep);
      } else if (focusKey.startsWith("ft:")) {
        terminals.setExpanded("");
        toolOutputs.setExpanded("");
        closeSettings();
        setWorkspaceView("chat");
        setActiveFileTabId(focusKey.slice(3));
      }
      return true;
    }

    setActiveFileTabId((currentActive) =>
      currentActive && closeSet.has(fileTabKey(currentActive))
        ? remainingFileTabs[remainingFileTabs.length - 1]?.tabId ?? ""
        : currentActive
    );
    return true;
  };

  const handleCloseOtherTabs = async (keepKey?: string) => {
    const anchor = keepKey || activeWorkspaceTabKey;
    if (!anchor) return;
    const keys = computeClosableTabKeys(
      orderedWorkspaceTabs.map((t) => t.key),
      pinnedTabSet,
      "others",
      anchor
    );
    if (!(await closeTabsByKeys(keys, anchor))) return;
    if (keys.length > 0) {
      showToastMsg(`已关闭其他 ${keys.length} 个标签页`);
    }
  };

  const handleCloseLeftTabs = async (targetKey: string) => {
    const keys = computeClosableTabKeys(
      orderedWorkspaceTabs.map((t) => t.key),
      pinnedTabSet,
      "left",
      targetKey
    );
    if (!(await closeTabsByKeys(keys))) return;
    if (keys.length > 0) {
      showToastMsg(`已关闭左侧 ${keys.length} 个标签页`);
    }
  };

  const handleCloseRightTabs = async (targetKey: string) => {
    const keys = computeClosableTabKeys(
      orderedWorkspaceTabs.map((t) => t.key),
      pinnedTabSet,
      "right",
      targetKey
    );
    if (!(await closeTabsByKeys(keys))) return;
    if (keys.length > 0) {
      showToastMsg(`已关闭右侧 ${keys.length} 个标签页`);
    }
  };

  const handleCloseAllTabs = async () => {
    const keys = computeClosableTabKeys(
      orderedWorkspaceTabs.map((t) => t.key),
      pinnedTabSet,
      "all"
    );
    if (!(await closeTabsByKeys(keys))) return;
    if (keys.length > 0) {
      showToastMsg(`已关闭 ${keys.length} 个标签页`);
    }
  };

  const reopenLastClosedTab = () => {
    for (let i = closedTabHistory.length - 1; i >= 0; i--) {
      const entry = closedTabHistory[i];
      if (entry.channelId && !ownsSession(entry.channelId)) continue;
      if (openFileTabs.some((t) => t.tabId === entry.tabId)) continue;
      setClosedTabHistory((prev) => prev.filter((_, idx) => idx !== i));
      closeSettings();
      setWorkspaceView("chat");
      setOpenFileTabs((prev) => [...prev, { ...entry, isPreview: false, isDirty: false }]);
      terminals.setExpanded("");
      toolOutputs.setExpanded("");
      setActiveFileTabId(entry.tabId);
      return;
    }
    showToastMsg("没有可恢复的已关闭标签页");
  };

  reopenLastClosedTabRef.current = reopenLastClosedTab;

  const openTabContextMenu = (e: React.MouseEvent, target: TabContextTarget) => {
    e.preventDefault();
    e.stopPropagation();
    setSidebarContextMenu(null);
    setTabContextMenu({ x: e.clientX, y: e.clientY, target });
  };

  const activeFileTab = activeFileTabId
    ? openFileTabs.find((t) => t.tabId === activeFileTabId) ?? null
    : null;
  const fileOwnerId = activeFileTab?.scope === "workspace" ? activeFileTab.channelId : undefined;
  useEffect(() => {
    if (!fileOwnerId || !channelMap.has(fileOwnerId) || fileOwnerId === activeChannelId) return;
    setOpenTabIds(prev => prev.includes(fileOwnerId) ? prev : [...prev, fileOwnerId]);
    setActiveChannelId(fileOwnerId);
  }, [fileOwnerId, channelMap, activeChannelId]);

  const isChatWorkspace = !showSettings && workspaceView === "chat";
  const isFileTabVisible = isChatWorkspace && (Boolean(activeFileTab) || Boolean(activeBrowserTabId));

  // Sync persisted desktop browser history on mount
  const refreshDesktopBrowserHistory = useCallback(async () => {
    const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
    if (!bridge?.listBrowserHistory) return;
    try {
      const persisted = await bridge.listBrowserHistory();
      if (Array.isArray(persisted) && persisted.length > 0) {
        setBrowserHistory((prev) => mergeBrowserHistory(prev, persisted));
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshDesktopBrowserHistory();
  }, [refreshDesktopBrowserHistory]);

  const handleBrowserHistoryRecord = useCallback((url: string, title?: string, favicon?: string) => {
    const next = recordBrowserHistoryEntry(url, title, favicon);
    setBrowserHistory(next);
  }, []);

  const openBrowserTab = useCallback(
    (
      url = "",
      profileId: BrowserProfileId = "default",
      channelIdOverride?: string,
      preferredMode: "full" | "split" | "pip" = "full"
    ): string => {
      const targetChannelId = channelIdOverride || activeChannelRef.current || "";
      const profile = getBrowserProfileById(profileId);
      const tabId = `bt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nextTab: BrowserTabDescriptor = {
        tabId,
        channelId: targetChannelId,
        url,
        title: url ? (() => { try { return new URL(url).host.replace(/^www\./i, ""); } catch { return "网页"; } })() : "新标签",
        profileId: profile.id,
        profilePartition: profile.partition,
        loading: Boolean(url),
        isNewTab: !url,
        controlOwner: "user",
        agentControlled: false,
      };
      setOpenBrowserTabs((prev) => [...prev, nextTab]);
      setActiveBrowserTabId(tabId);
      const resolvedMode =
        preferredMode === "split" && window.innerWidth < 960 ? "pip" : preferredMode;
      setBrowserLayoutMode(resolvedMode);
      if (resolvedMode === "full") {
        setActiveFileTabId("");
      }
      terminalsSelectRef.current("");
      closeSettings();
      setWorkspaceView("chat");
      if (!url) {
        window.setTimeout(() => browserHostRef.current?.focusAddressBar(tabId), 60);
      }
      return tabId;
    },
    []
  );

  const closeBrowserTab = useCallback((tabId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const next = openBrowserTabsRef.current.filter((t) => t.tabId !== tabId);
    setOpenBrowserTabs(next);
    setActiveBrowserTabId((curr) => (curr === tabId ? next[next.length - 1]?.tabId ?? "" : curr));
    setPinnedTabKeys((prev) => prev.filter((k) => k !== browserTabKey(tabId)));
  }, []);

  const handleBrowserMetaChange = useCallback((tabId: string, meta: BrowserPaneMeta) => {
    setOpenBrowserTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? {
              ...t,
              url: meta.url,
              title: meta.title || t.title,
              favicon: meta.favicon ?? t.favicon,
              guestId: meta.guestId ?? t.guestId,
              loading: meta.loading,
              isNewTab: !meta.url,
              profileId: meta.profileId,
              profilePartition: meta.profilePartition,
            }
          : t
      )
    );
  }, []);

  const handleBrowserToggleTakeover = useCallback((tabId: string) => {
    const target = openBrowserTabsRef.current.find((t) => t.tabId === tabId);
    if (!target) return;
    const nextOwner: BrowserControlOwner = target.controlOwner === "human_takeover" ? "agent" : "human_takeover";
    setOpenBrowserTabs((prev) =>
      prev.map((t) => (t.tabId === tabId ? { ...t, controlOwner: nextOwner } : t))
    );
    void api.setBrowserControlOwner(tabId, nextOwner, "user").catch(() => {});
  }, []);

  // Sync open browser tabs per channel to daemon (including clearing channels whose last tab closed)
  const syncedBrowserChannelsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const byChannel = new Map<string, BrowserTabDescriptor[]>();
    for (const tab of openBrowserTabs) {
      if (!tab.channelId) continue;
      const list = byChannel.get(tab.channelId) ?? [];
      list.push(tab);
      byChannel.set(tab.channelId, list);
    }
    for (const [chId, tabs] of byChannel.entries()) {
      syncedBrowserChannelsRef.current.add(chId);
      void api.syncBrowserTabs(chId, tabs).catch(() => {});
    }
    for (const prevChId of Array.from(syncedBrowserChannelsRef.current)) {
      if (!byChannel.has(prevChId)) {
        syncedBrowserChannelsRef.current.delete(prevChId);
        void api.syncBrowserTabs(prevChId, []).catch(() => {});
      }
    }
    if (activeChannelId && !byChannel.has(activeChannelId)) {
      void api.syncBrowserTabs(activeChannelId, []).catch(() => {});
    }
  }, [openBrowserTabs, activeChannelId]);

  // Phase 2: Agent browser operation dispatcher (WS browser.op_requested -> Electron CDP -> POST result)
  browserOpHandlerRef.current = (op: BrowserAgentOpRequest) => {
    const run = async () => {
      const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
      const { action } = op.payload;

      if (action === "open_tab") {
        const rawUrl = (op.payload.url || "").trim();
        if (rawUrl && !isSafeHttpOrFileUrl(rawUrl)) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: `无效或不允许的 URL：${rawUrl}` });
          return;
        }
        const defaultAgentMode = window.innerWidth < 960 ? "pip" : "split";
        const createdId = openBrowserTab(
          rawUrl,
          op.payload.profile || "default",
          op.channelId,
          defaultAgentMode
        );
        if (rawUrl) {
          await browserHostRef.current?.waitForGuestReady(createdId, 8000);
        }
        await api.submitBrowserOpResult(op.opId, {
          ok: true,
          data: { tabId: createdId, url: rawUrl },
        });
        return;
      }

      if (action === "focus_tab") {
        if (!op.tabId) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: "切换标签页需要指定 tab_id" });
          return;
        }
        const exists = openBrowserTabsRef.current.some((t) => t.tabId === op.tabId);
        if (!exists) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: "未找到目标浏览器标签页" });
          return;
        }
        setActiveBrowserTabId(op.tabId);
        if (browserLayoutModeRef.current === "pip") {
          setBrowserLayoutMode(window.innerWidth < 960 ? "pip" : "split");
        }
        terminalsSelectRef.current("");
        closeSettings();
        setWorkspaceView("chat");
        await api.submitBrowserOpResult(op.opId, { ok: true, data: { tabId: op.tabId } });
        return;
      }

      if (action === "close_tab") {
        if (!op.tabId) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: "关闭标签页需要指定 tab_id" });
          return;
        }
        closeBrowserTab(op.tabId);
        await api.submitBrowserOpResult(op.opId, { ok: true, data: { closed: op.tabId } });
        return;
      }

      const isGotoNav =
        action === "navigate" &&
        op.payload.navAction !== "back" &&
        op.payload.navAction !== "forward" &&
        op.payload.navAction !== "reload";
      const gotoUrl = isGotoNav ? (op.payload.url || "").trim() : "";
      if (isGotoNav && (!gotoUrl || !isSafeHttpOrFileUrl(gotoUrl))) {
        await api.submitBrowserOpResult(op.opId, { ok: false, error: `无效或不允许的 URL：${gotoUrl}` });
        return;
      }

      // Locate or auto-open a browser tab for this channel (default to split view so chat stays visible!)
      const hadActiveBrowser = Boolean(activeBrowserTabIdRef.current);
      let targetTabId = op.tabId || "";
      let alreadyNavigatedByMount = false;
      if (!targetTabId) {
        const existing = openBrowserTabsRef.current.find((t) => t.channelId === op.channelId);
        if (existing) {
          targetTabId = existing.tabId;
        } else {
          if (!isGotoNav) {
            await api.submitBrowserOpResult(op.opId, {
              ok: false,
              error: "当前会话还没有已打开的网页标签，请先调用 browser_navigate 打开目标网址",
            });
            return;
          }
          targetTabId = openBrowserTab(
            gotoUrl,
            op.payload.profile || "default",
            op.channelId,
            window.innerWidth < 960 ? "pip" : "split"
          );
          alreadyNavigatedByMount = true;
        }
      }

      const targetTab = openBrowserTabsRef.current.find((t) => t.tabId === targetTabId);
      if (targetTab?.controlOwner === "human_takeover" && action !== "snapshot") {
        await api.submitBrowserOpResult(op.opId, {
          ok: false,
          code: "human_takeover",
          error: "用户正在人工接管此浏览器标签页，已暂停 AI 操作，请等待用户恢复",
        });
        return;
      }

      // Respect user's current mode if already viewing/minimized; otherwise open in split (never cover chat).
      setActiveBrowserTabId(targetTabId);
      if (!hadActiveBrowser) {
        setBrowserLayoutMode(window.innerWidth < 960 ? "pip" : "split");
      }
      terminalsSelectRef.current("");
      closeSettings();
      setWorkspaceView("chat");

      // Mark tab as agentControlled
      setOpenBrowserTabs((prev) =>
        prev.map((t) => (t.tabId === targetTabId ? { ...t, agentControlled: true } : t))
      );

      try {
        const existingGuestId = browserHostRef.current?.getGuestId(targetTabId);
        if (!alreadyNavigatedByMount && !existingGuestId) {
          if (isGotoNav && gotoUrl) {
            browserHostRef.current?.navigateTab(targetTabId, gotoUrl);
            alreadyNavigatedByMount = true;
          } else if (targetTab && !targetTab.url) {
            await api.submitBrowserOpResult(op.opId, {
              ok: false,
              error: "当前标签页仍是新标签页，请先调用 browser_navigate 打开网址",
            });
            return;
          }
        }
        const guestId = await browserHostRef.current?.waitForGuestReady(targetTabId, 12_000);
        if (!guestId || !bridge?.execAgentOp) {
          await api.submitBrowserOpResult(op.opId, {
            ok: false,
            error: "内置浏览器尚未就绪或不在桌面端环境中",
          });
          return;
        }
        const result: BrowserAgentOpResult = alreadyNavigatedByMount
          ? await (async (): Promise<BrowserAgentOpResult> => {
              const snap = await bridge.execAgentOp!(guestId, {
                action: "snapshot",
                interactiveOnly: true,
                maxChars: 4000,
              });
              const tabState = browserHostRef.current?.getTabState(targetTabId);
              const url = snap.effects?.url || tabState?.url || gotoUrl;
              const title = snap.effects?.title || tabState?.title || "";
              return {
                ok: snap.ok,
                code: snap.code,
                error: snap.error,
                data: { tabId: targetTabId, url, title },
                effects: snap.effects
                  ? { ...snap.effects, urlChanged: true }
                  : { url, title, loading: false, urlChanged: true },
              };
            })()
          : await bridge.execAgentOp(guestId, op.payload);
        if (result.effects?.authNotice) {
          setBrowserAuthNoticeByTab((prev) => ({ ...prev, [targetTabId]: result.effects!.authNotice! }));
        }
        if (result.cursor) {
          const cursorEvent: BrowserCursorEvent = {
            tabId: targetTabId,
            ...result.cursor,
            at: Date.now(),
          };
          setBrowserCursorByTab((prev) => ({ ...prev, [targetTabId]: cursorEvent }));
          window.setTimeout(() => {
            setBrowserCursorByTab((prev) =>
              prev[targetTabId]?.at === cursorEvent.at ? { ...prev, [targetTabId]: null } : prev
            );
          }, 1200);
        }
        await api.submitBrowserOpResult(op.opId, result);
      } catch (err) {
        await api.submitBrowserOpResult(op.opId, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setOpenBrowserTabs((prev) =>
          prev.map((t) => (t.tabId === targetTabId ? { ...t, agentControlled: false } : t))
        );
      }
    };
    void run();
  };
  const hasVisibleSidePanel = showSidebar || (showInspector && isChatWorkspace);
  const workbenchFxActive =
    bgfxPrefs.enabled &&
    bgfxPrefs.scope === "workbench" &&
    isChatWorkspace &&
    (!isFileTabVisible ||
      bgfxPrefs.fileViewMode === "translucent" ||
      (bgfxPrefs.fileViewMode === "sides" && hasVisibleSidePanel));
  const chatOnlyFxActive =
    bgfxPrefs.enabled &&
    bgfxPrefs.scope === "chat" &&
    isChatWorkspace &&
    !isFileTabVisible;
  const canvasFileFxActive =
    bgfxPrefs.enabled &&
    bgfxPrefs.scope === "chat" &&
    isFileTabVisible &&
    bgfxPrefs.fileViewMode === "translucent";
  const chatFxVisualOn = workbenchFxActive || chatOnlyFxActive;
  const fileTranslucentActive =
    isFileTabVisible &&
    bgfxPrefs.enabled &&
    bgfxPrefs.fileViewMode === "translucent" &&
    (workbenchFxActive || canvasFileFxActive);
  const fileAvoidActive =
    workbenchFxActive && isFileTabVisible && bgfxPrefs.fileViewMode === "sides";

  const loadApprovals = () => refreshApprovals(async () => (await api.listPendingApprovals()).approvals);
  const loadNotifications = () => refreshNotifications(async () => (await api.listNotifications({ limit: 200 })).notifications);
  const refreshRuntimes = async (forceRefresh = false): Promise<boolean> => {
    const reqSeq = ++refreshRuntimesSeqRef.current;
    try {
      const rRes = await api.getRuntimesHealth(forceRefresh);
      if (reqSeq !== refreshRuntimesSeqRef.current) return true;
      setRuntimes(rRes.runtimes);
      return true;
    } catch {
      return false;
    }
  };
  const refreshCore = async (forceRuntimeRefresh = false) => {
    const reqSeq = ++refreshCoreSeqRef.current;
    const startEpoch = channelMutationEpochRef.current;
    void recoverProjectRuns().catch(error => showToastMsg(error.message));
    // Kick off runtime health check in parallel without blocking fast local SQLite data
    // (bots, projects, channels). Only await it when the caller explicitly requested a forced probe.
    const runtimeRefreshPromise = refreshRuntimes(forceRuntimeRefresh);
    try {
      const [bRes, cRes, aRes, sRes, mRes, oRes] = await Promise.all([
        api.listBots(),
        api.listChannels(),
        api.listArchivedChannels(),
        api.getSystemInfo(),
        api.listMcpServers(),
        api.listOffers({ status: "pending" }),
        loadApprovals(),
        loadNotifications(),
      ]);
      // Drop superseded refresh responses so an older slow refresh never overwrites a newer one.
      if (reqSeq !== refreshCoreSeqRef.current) {
        return forceRuntimeRefresh ? await runtimeRefreshPromise : true;
      }
      const effectiveChannels = mergeRefreshedChannels(
        cRes.channels,
        channelRefreshMutationsRef.current,
        startEpoch
      );
      pruneChannelRefreshMutations(channelRefreshMutationsRef.current, startEpoch);
      setBots(bRes.bots);
      setChannels(effectiveChannels);
      setProjects(cRes.projects ?? []);
      setArchivedChannels(aRes.channels);
      setSystemInfo(sRes);
      setMcpServers(mRes.servers);
      setOffers(oRes.offers);
      setDaemonError("");

      // 清理已不存在的会话与文件标签页，并在当前激活标签被删时平滑回退到剩余有效标签
      const validChannelIds = new Set(effectiveChannels.map((c) => c.id));
      const validBotIds = new Set(bRes.bots.map((b) => b.id));
      const reconciled = reconcileWorkspaceTabs(
        {
          openTabIds: openTabIdsRef.current,
          activeChannelId: activeChannelRef.current,
          openFileTabs: openFileTabsRef.current,
          activeFileTabId: activeFileTabIdRef.current,
        },
        validChannelIds,
        validBotIds
      );
      if (
        reconciled.openTabIds.length !== openTabIdsRef.current.length ||
        reconciled.openTabIds.some((id, idx) => id !== openTabIdsRef.current[idx])
      ) {
        openTabIdsRef.current = reconciled.openTabIds;
        setOpenTabIds(reconciled.openTabIds);
      }
      if (reconciled.activeChannelId !== activeChannelRef.current) {
        activeChannelRef.current = reconciled.activeChannelId;
        setActiveChannelId(reconciled.activeChannelId);
      }
      if (
        reconciled.openFileTabs.length !== openFileTabsRef.current.length ||
        reconciled.openFileTabs.some((t, idx) => t.tabId !== openFileTabsRef.current[idx]?.tabId)
      ) {
        openFileTabsRef.current = reconciled.openFileTabs;
        setOpenFileTabs(reconciled.openFileTabs);
      }
      if (reconciled.activeFileTabId !== activeFileTabIdRef.current) {
        activeFileTabIdRef.current = reconciled.activeFileTabId;
        setActiveFileTabId(reconciled.activeFileTabId);
      }
      if (forceRuntimeRefresh) {
        return await runtimeRefreshPromise;
      }
      return true;
    } catch (err) {
      setDaemonError(
        `无法连接 haoAgent Daemon (${err instanceof Error ? err.message : String(err)})`
      );
      return false;
    }
  };

  useEffect(() => {
    void refreshCore();
    type BufferedStreamChunk = {
      channelId: string;
      messageId: string;
      kind: "delta" | "thought";
      delta: string;
    };
    let pendingStreamChunks: BufferedStreamChunk[] = [];
    let streamFlushTimer: number | null = null;

    const flushStreamChunks = () => {
      if (streamFlushTimer !== null) {
        window.clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      if (pendingStreamChunks.length === 0) return;
      const batch = pendingStreamChunks;
      pendingStreamChunks = [];
      const activeId = activeChannelRef.current;
      const relevant = batch.filter((item) => item.channelId === activeId);
      if (relevant.length === 0) return;
      const byMessage = new Map<string, BufferedStreamChunk[]>();
      for (const item of relevant) {
        const list = byMessage.get(item.messageId);
        if (list) list.push(item);
        else byMessage.set(item.messageId, [item]);
      }
      setMessages((prev) => {
        let changed = false;
        const next = prev.map((m) => {
          const chunks = byMessage.get(m.id);
          if (!chunks) return m;
          changed = true;
          let content = m.content;
          let thought = m.thought;
          let blocks = m.blocks;
          for (const chunk of chunks) {
            if (chunk.kind === "delta") {
              const lastBlock = blocks?.[blocks.length - 1];
              const needsBreak =
                Boolean(lastBlock && lastBlock.type !== "text") &&
                content.trim().length > 0 &&
                !content.endsWith("\n") &&
                !chunk.delta.startsWith("\n") &&
                chunk.delta.trim().length > 0;
              content += needsBreak ? `\n\n${chunk.delta}` : chunk.delta;
              blocks = appendMessageBlock(blocks, "text", chunk.delta);
            } else {
              thought += chunk.delta;
              blocks = appendMessageBlock(blocks, "thought", chunk.delta);
            }
          }
          return { ...m, content, thought, blocks };
        });
        return changed ? next : prev;
      });
    };

    const enqueueStreamChunk = (chunk: BufferedStreamChunk) => {
      const last = pendingStreamChunks[pendingStreamChunks.length - 1];
      if (
        last &&
        last.channelId === chunk.channelId &&
        last.messageId === chunk.messageId &&
        last.kind === chunk.kind
      ) {
        last.delta += chunk.delta;
      } else {
        pendingStreamChunks.push(chunk);
      }
      if (streamFlushTimer === null) {
        streamFlushTimer = window.setTimeout(flushStreamChunks, 48);
      }
    };

    const disconnect = connectDaemonWs((env: WsServerEnvelope) => {
      const ev = env.event;
      if (ev.type === "bot.status") {
        setBots((prev) =>
          prev.map((b) => (b.id === ev.botId ? { ...b, status: ev.status } : b))
        );
      } else if (ev.type === "bot.updated") {
        setBots((prev) =>
          prev.some((b) => b.id === ev.bot.id)
            ? prev.map((b) => (b.id === ev.bot.id ? ev.bot : b))
            : [...prev, ev.bot]
        );
      } else if (ev.type === "session.busy") {
        setChannels(previous => previous.map(channel => {
          if (channel.id !== env.channelId) return channel;
          return channel.session ? { ...channel, session: { ...channel.session, busy: ev.busy } }
            : { ...channel, busy: ev.busy };
        }));
      } else if (ev.type === "message.done" && (ev.status === "done" || ev.status === "error")) {
        if (env.channelId !== visibleChatIdRef.current || !isAppForeground()) {
          setFinishedChannels(previous => previous.has(env.channelId)
            ? previous
            : new Set(previous).add(env.channelId));
        }
        if (ev.status === "done") {
          if (milestoneCheckTimerRef.current !== null) {
            window.clearTimeout(milestoneCheckTimerRef.current);
          }
          milestoneCheckTimerRef.current = window.setTimeout(() => {
            milestoneCheckTimerRef.current = null;
            void refreshTokenMilestonesRef.current(true);
          }, 900);
        }
      } else if (ev.type === "channel.created") {
        recordChannelUpsert(ev.channel);
        setChannels((previous) => [
          ev.channel,
          ...previous.filter((item) => item.id !== ev.channel.id),
        ]);
        if (!ev.channel.projectId && ev.channel.type === "dm" && ev.channel.memberBotIds[0]) {
          const ownerBotId = ev.channel.memberBotIds[0];
          setCollapsedBotIds((prev) => {
            if (!prev[ownerBotId]) return prev;
            const next = { ...prev };
            delete next[ownerBotId];
            return next;
          });
        }
      } else if (ev.type === "channel.updated") {
        if (ev.channel.archived) {
          recordChannelRemove(ev.channel.id);
          void refreshCore();
        } else {
          recordChannelUpsert(ev.channel);
          setArchivedChannels((previous) => previous.filter((item) => item.id !== ev.channel.id));
        }
        setChannels((previous) => {
          if (ev.channel.archived) {
            return previous.filter((item) => item.id !== ev.channel.id);
          }
          const exists = previous.some((item) => item.id === ev.channel.id);
          if (!exists) return [ev.channel, ...previous];
          return previous.map((item) =>
            item.id === ev.channel.id
              ? {
                  ...ev.channel,
                  session: ev.channel.session
                    ? {
                        ...ev.channel.session,
                        busy: item.session?.busy ?? ev.channel.session.busy,
                      }
                    : ev.channel.session,
                }
              : item
          );
        });
      } else if (ev.type === "queue.updated") {
        setChannelQueues((prev) => ({ ...prev, [env.channelId]: ev.queue }));
      } else if (ev.type === "dispatch.progress") {
        setDispatchProgressMap((prev) => {
          const next = new Map(prev);
          next.set(ev.dispatchId, {
            status: ev.status,
            activity: ev.activity,
            pendingApprovals: ev.pendingApprovals,
            needsHumanInput: ev.needsHumanInput,
          });
          return next;
        });
      } else if (ev.type === "approval.requested") {
        setApprovals((prev) => [ev.approval, ...prev.filter((a) => a.id !== ev.approval.id)]);
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
        setSelectedQuestionId(current => current === ev.approvalId ? "" : current);
      } else if (ev.type === "offer.created") {
        setOffers((prev) => [ev.offer, ...prev.filter((o) => o.id !== ev.offer.id)]);
      } else if (ev.type === "offer.resolved") {
        setOffers((prev) => prev.filter((o) => o.id !== ev.offer.id));
        if (ev.offer.status === "accepted") {
          void refreshCore();
          setAutomationsRefreshSignal((n) => n + 1);
        }
      } else if (ev.type === "item.created" || ev.type === "item.updated" || ev.type === "item.commented") {
        setItemsRefreshSignal((n) => n + 1);
      } else if (ev.type === "automation.updated" || ev.type === "automation.triggered") {
        setAutomationsRefreshSignal((n) => n + 1);
      } else if (ev.type === "accounts.updated") {
        window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", { detail: ev }));
        if (ev.reason === "auto-switch" || ev.reason === "selected") {
          void refreshRuntimes(false);
        }
      } else if (ev.type === "group.digest.updated") {
        window.dispatchEvent(new CustomEvent("haoagent:group-digest-updated", { detail: ev }));
      } else if (ev.type === "runtimes.updated") {
        void refreshRuntimes(false);
      } else if (
        ev.type === "notification.created" ||
        ev.type === "notification.updated" ||
        ev.type === "notification.read_all" ||
        ev.type === "notification.cleared"
      ) {
        setNotifications((prev) => applyNotificationEvent(prev, ev));
        if (!child && ev.type === "notification.created") {
          const n = ev.notification;
          if (shouldShowSystemNotification(n, notifPrefsRef.current, {
            windowFocused: isAppForeground(),
            activeChannelId: visibleChatIdRef.current,
          })) {
            void showSystemNotification(
              {
                id: n.id,
                title: n.title,
                body: n.body,
                channelId: n.channelId,
                approvalId: n.kind === "approval_requested" ? n.refId : undefined,
                silent: !notifPrefsRef.current.sound,
              },
              () => openNotification(n)
            );
          }
        }
      }

      toolOutputsRef.current?.onEnvelope(env);
      if (ev.type === "terminal.grants_updated") {
        setTerminalGrants((prev) => ({ ...prev, [ev.terminalId]: ev.grants }));
      } else if (ev.type === "terminal.op_requested") {
        if (!ev.op.hostId && ownsSession(ev.op.channelId)) terminalOpHandlerRef.current?.(ev.op);
      } else if (ev.type === "terminal.control_updated") {
        terminalsUpdateRef.current(ev.terminalId, { controlOwner: ev.controlOwner });
      } else if (ev.type === "browser.op_requested") {
        if (ownsSession(ev.op.channelId)) browserOpHandlerRef.current?.(ev.op);
      } else if (ev.type === "browser.control_updated") {
        setOpenBrowserTabs((prev) =>
          prev.map((t) => (t.tabId === ev.tabId ? { ...t, controlOwner: ev.controlOwner } : t))
        );
      } else if (ev.type === "browser.cursor_event") {
        const cursor = ev.cursor;
        setBrowserCursorByTab((prev) => {
          const existing = prev[cursor.tabId];
          // Avoid double-flashing when the local op handler just rendered the same ripple.
          if (existing && Math.abs(cursor.at - existing.at) < 400 && existing.x === cursor.x && existing.y === cursor.y) {
            return prev;
          }
          return { ...prev, [cursor.tabId]: cursor };
        });
        window.setTimeout(() => {
          setBrowserCursorByTab((prev) =>
            prev[cursor.tabId]?.at === cursor.at ? { ...prev, [cursor.tabId]: null } : prev
          );
        }, 1200);
      }

      if (env.channelId !== activeChannelRef.current) return;

      if (ev.type === "channel.stats_updated") {
        setChannelStats(ev.stats);
        return;
      }

      if (ev.type === "message.delta") {
        enqueueStreamChunk({
          channelId: env.channelId,
          messageId: ev.messageId,
          kind: "delta",
          delta: ev.delta,
        });
        return;
      }
      if (ev.type === "message.thought") {
        enqueueStreamChunk({
          channelId: env.channelId,
          messageId: ev.messageId,
          kind: "thought",
          delta: ev.delta,
        });
        return;
      }

      // Preserve strict ordering whenever a structural message event arrives.
      flushStreamChunks();

      if (ev.type === "message.created") {
        setMessages((prev) =>
          prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
        );
      } else if (ev.type === "message.updated") {
        setMessages((prev) => prev.some((m) => m.id === ev.message.id)
          ? prev.map((m) => m.id === ev.message.id ? ev.message : m)
          : [...prev, ev.message]);
      } else if (ev.type === "message.suppressed") {
        setMessages((prev) => prev.filter((m) => m.id !== ev.messageId));
      } else if (ev.type === "message.runtime_notice") {
        setMessages(previous => previous.map(message => message.id === ev.messageId
          ? { ...message, runtimeNotice: ev.notice, runtimeNoticeMeta: ev.notice ? ev.meta : undefined } : message));
      } else if (ev.type === "message.tool") {
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== ev.messageId) return m;
            const idx = m.toolCalls.findIndex((t) => t.callId === ev.toolCall.callId);
            if (idx >= 0) {
              const next = [...m.toolCalls];
              const existing = next[idx];
              next[idx] = {
                ...existing,
                ...ev.toolCall,
                thoughtOffset: existing.thoughtOffset ?? ev.toolCall.thoughtOffset,
              };
              return {
                ...m,
                toolCalls: next,
                blocks: ensureToolMessageBlock(m.blocks, ev.toolCall.callId),
              };
            }
            const withOffset =
              typeof ev.toolCall.thoughtOffset === "number"
                ? ev.toolCall
                : { ...ev.toolCall, thoughtOffset: m.thought.length };
            return {
              ...m,
              toolCalls: [...m.toolCalls, withOffset],
              blocks: ensureToolMessageBlock(m.blocks, ev.toolCall.callId),
            };
          })
        );
      } else if (ev.type === "message.block") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.messageId
              ? {
                  ...m,
                  blocks: appendCustomMessageBlock(m.blocks, ev.block),
                }
              : m
          )
        );
      } else if (ev.type === "message.done") {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === ev.messageId
              ? {
                  ...m,
                  status: ev.status,
                  runtimeNotice: undefined,
                  runtimeNoticeMeta: undefined,
                  updatedAt: ev.finishedAt ?? env.timestamp,
                  content: ev.finalContent ?? m.content,
                  blocks: ev.blocks && ev.blocks.length > 0 ? ev.blocks : m.blocks,
                }
              : m
          )
        );
      }
    }, (nextState) => {
      const prevPhase = prevWsPhaseRef.current;
      prevWsPhaseRef.current = nextState.phase;
      setWsState(nextState);
      if (nextState.phase === "connected") {
        setWsDetailExpanded(false);
        const recovered = prevPhase === "reconnecting" || prevPhase === "disconnected";
        if (recovered) {
          setWsReconnectedNotice(true);
          if (reconnectBannerTimerRef.current) clearTimeout(reconnectBannerTimerRef.current);
          reconnectBannerTimerRef.current = setTimeout(() => {
            setWsReconnectedNotice(false);
          }, 3500);
          void refreshCore();
          const currentChannelId = activeChannelRef.current;
          if (currentChannelId) {
            void syncChannelState(currentChannelId);
          }
        } else {
          void Promise.allSettled([loadApprovals(), loadNotifications()]);
        }
      } else {
        setWsReconnectedNotice(false);
      }
    });
    wsHandleRef.current = disconnect;
    return () => {
      if (streamFlushTimer !== null) {
        window.clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      pendingStreamChunks = [];
      if (reconnectBannerTimerRef.current) {
        clearTimeout(reconnectBannerTimerRef.current);
        reconnectBannerTimerRef.current = null;
      }
      wsHandleRef.current = null;
      disconnect.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!activeChannelId) {
      setChannelStats(null);
      return;
    }
    let cancelled = false;
    setChannelStats(null);
    void api
      .getChannelStats(activeChannelId)
      .then((res) => {
        if (!cancelled && activeChannelRef.current === activeChannelId) {
          setChannelStats(res.stats);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeChannelId]);

  const syncChannelState = async (
    channelId: string,
    options?: { markLoaded?: boolean; notifyOnError?: boolean }
  ) => {
    // 记录请求发起前本地已有的消息 id：只有这些“旧消息”才允许按服务端快照清理，
    // 请求在途期间新到达的消息要保留，避免快照竞态把流式气泡误删。
    const existedBeforeSync = new Set(
      messageRowsRef.current
        .filter((message) => message.channelId === channelId)
        .map((message) => message.id)
    );
    try {
      const [msgRes, queueRes, statsRes] = await Promise.all([
        api.listMessages(channelId),
        api.listChannelQueue(channelId).catch(() => null),
        api.getChannelStats(channelId).catch(() => null),
        toolOutputsRef.current?.syncChannel(channelId),
      ]);
      if (activeChannelRef.current !== channelId) return;
      if (statsRes?.stats) {
        setChannelStats(statsRes.stats);
      }
      setMessages((previous) => {
        const snapshot = new Map(msgRes.messages.map((message) => [message.id, message]));
        const snapshotOldestId = msgRes.messages[0]?.id;
        for (const localMsg of previous.filter((item) => item.channelId === channelId)) {
          const serverMsg = snapshot.get(localMsg.id);
          if (!serverMsg) {
            if (shouldKeepLocalOnlyMessage(localMsg, existedBeforeSync.has(localMsg.id), snapshotOldestId)) {
              snapshot.set(localMsg.id, localMsg);
            }
          } else if (serverMsg.groupReplyMode && (
            localMsg.updatedAt > serverMsg.updatedAt ||
            (localMsg.updatedAt === serverMsg.updatedAt && (
              serverMsg.status === "queued" || (serverMsg.status === "streaming" && localMsg.status !== "queued" && localMsg.status !== "streaming")
            ))
          )) {
            snapshot.set(localMsg.id, localMsg);
          } else if (serverMsg.status === "streaming" && localMsg.status === "streaming") {
            // 合并服务端实时快照与拉取期间到达的增量事件，保留更完整的一份
            const mergedTools = new Map(serverMsg.toolCalls.map((tc) => [tc.callId, tc]));
            for (const ltc of localMsg.toolCalls) {
              const stc = mergedTools.get(ltc.callId);
              if (!stc) {
                mergedTools.set(ltc.callId, ltc);
              } else {
                mergedTools.set(ltc.callId, {
                  ...stc,
                  ...ltc,
                  args: ltc.args && Object.keys(ltc.args).length > 0 ? ltc.args : stc.args,
                  resultPreview: ltc.resultPreview ?? stc.resultPreview,
                  thoughtOffset: stc.thoughtOffset ?? ltc.thoughtOffset,
                });
              }
            }
            const mergedBlocks =
              blocksCompleteness(localMsg.blocks) > blocksCompleteness(serverMsg.blocks)
                ? localMsg.blocks
                : serverMsg.blocks ?? localMsg.blocks;
            snapshot.set(localMsg.id, {
              ...serverMsg,
              content: localMsg.content.length > serverMsg.content.length ? localMsg.content : serverMsg.content,
              thought: localMsg.thought.length > serverMsg.thought.length ? localMsg.thought : serverMsg.thought,
              toolCalls: Array.from(mergedTools.values()),
              ...(mergedBlocks && mergedBlocks.length > 0 ? { blocks: mergedBlocks } : {}),
            });
          }
        }
        return [...snapshot.values()].sort((a, b) => a.id.localeCompare(b.id));
      });
      if (queueRes) {
        setChannelQueues((prev) => ({ ...prev, [channelId]: queueRes.queue }));
      }
      if (options?.markLoaded) {
        loadedChannelIdRef.current = channelId;
        setLoadedChannelId(channelId);
      }
    } catch (err) {
      if (options?.notifyOnError) {
        showToastMsg(`刷新进度失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const handleReconnectNow = () => {
    wsHandleRef.current?.reconnectNow();
  };

  const handleRefreshProgress = async () => {
    await refreshCore();
    if (activeChannelRef.current) {
      await syncChannelState(activeChannelRef.current, { notifyOnError: true });
      showToastMsg("已刷新当前会话状态");
    }
  };

  const scrollToBottom = (smooth = false) => {
    const el = chatScrollRef.current;
    if (!el) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (!smooth) {
      cancelScrollAnimation(el);
      programmaticScrollRef.current = false;
      el.scrollTop = targetTop;
      if (
        visibleChatIdRef.current &&
        loadedChannelIdRef.current === visibleChatIdRef.current &&
        pendingRestoreChannelRef.current === ""
      ) {
        channelScrollSnapshotsRef.current.set(visibleChatIdRef.current, {
          scrollTop: targetTop,
          atBottom: true,
        });
      }
      return;
    }
    animateScrollTop(el, targetTop, {
      onStart: () => {
        programmaticScrollRef.current = true;
      },
      onComplete: (interrupted) => {
        programmaticScrollRef.current = false;
        const nearBottom = isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
        autoFollowRef.current = nearBottom;
        setShowScrollBottom((prev) => (prev === !nearBottom ? prev : !nearBottom));
        if (interrupted) {
          syncActiveJumpMessage(el);
        } else if (userMessages.length > 0) {
          const lastId = userMessages[userMessages.length - 1].id;
          setActiveJumpMsgId((prev) => (prev === lastId ? prev : lastId));
        }
        saveVisibleChatScroll(el);
      },
    });
  };

  useEffect(() => {
    setHistoryContext([]);
    loadedChannelIdRef.current = "";
    setLoadedChannelId("");
    if (!activeChannelId) {
      setMessages([]);
      setShowScrollBottom(false);
      return;
    }
    void syncChannelState(activeChannelId, { markLoaded: true });
  }, [activeChannelId]);

  useLayoutEffect(() => {
    const channelChanged = prevVisibleChatIdRef.current !== visibleChatId;
    if (channelChanged) {
      prevVisibleChatIdRef.current = visibleChatId;
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      cancelScrollAnimation(chatScrollRef.current);
      programmaticScrollRef.current = false;
      if (!visibleChatId) {
        pendingRestoreChannelRef.current = "";
        return;
      }
      pendingRestoreChannelRef.current = visibleChatId;
      const saved = channelScrollSnapshotsRef.current.get(visibleChatId);
      const isSearchJump = searchTargetRef.current?.channelId === visibleChatId;
      autoFollowRef.current = isSearchJump ? false : (saved ? saved.atBottom : true);
      setShowScrollBottom(isSearchJump ? false : (saved ? !saved.atBottom : false));
    }

    if (
      !visibleChatId ||
      loadedChannelId !== visibleChatId ||
      pendingRestoreChannelRef.current !== visibleChatId
    ) {
      return;
    }

    if (searchTargetRef.current?.channelId === visibleChatId) {
      pendingRestoreChannelRef.current = "";
      return;
    }

    const el = chatScrollRef.current;
    if (!el) return;
    pendingRestoreChannelRef.current = "";
    const saved = channelScrollSnapshotsRef.current.get(visibleChatId);

    const applySnapshot = () => {
      const { targetTop, atBottom } = resolveRestoredScrollTop(el, saved);
      const moved = Math.abs(el.scrollTop - targetTop) >= 1;
      if (moved) {
        el.scrollTop = targetTop;
      }
      const actualNearBottom =
        atBottom || isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
      autoFollowRef.current = atBottom;
      setShowScrollBottom((prev) => (prev === !actualNearBottom ? prev : !actualNearBottom));
      syncActiveJumpMessage(el);
      channelScrollSnapshotsRef.current.set(
        visibleChatId,
        captureChannelScrollSnapshot(el, atBottom),
      );
      return moved;
    };

    programmaticScrollRef.current = true;
    applySnapshot();

    let settled = false;
    let raf1: number | null = null;
    let raf2: number | null = null;
    const stopGuarding = () => {
      if (settled) return;
      settled = true;
      if (raf1 !== null) {
        cancelAnimationFrame(raf1);
        raf1 = null;
      }
      if (raf2 !== null) {
        cancelAnimationFrame(raf2);
        raf2 = null;
      }
      el.removeEventListener("wheel", stopGuarding);
      el.removeEventListener("touchstart", stopGuarding);
      el.removeEventListener("pointerdown", stopGuarding);
      window.removeEventListener("keydown", stopGuarding);
      programmaticScrollRef.current = false;
    };

    el.addEventListener("wheel", stopGuarding, { passive: true });
    el.addEventListener("touchstart", stopGuarding, { passive: true });
    el.addEventListener("pointerdown", stopGuarding, { passive: true });
    window.addEventListener("keydown", stopGuarding, { passive: true });

    raf1 = requestAnimationFrame(() => {
      raf1 = null;
      if (settled) return;
      if (
        visibleChatIdRef.current !== visibleChatId ||
        loadedChannelIdRef.current !== visibleChatId
      ) {
        stopGuarding();
        return;
      }
      const moved = applySnapshot();
      if (moved) {
        raf2 = requestAnimationFrame(() => {
          raf2 = null;
          stopGuarding();
        });
      } else {
        stopGuarding();
      }
    });

    return () => {
      stopGuarding();
    };
  }, [visibleChatId, loadedChannelId]);

  useEffect(() => {
    if (
      !visibleChatId ||
      loadedChannelId !== visibleChatId ||
      pendingRestoreChannelRef.current === visibleChatId
    ) {
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (
        visibleChatIdRef.current !== visibleChatId ||
        loadedChannelIdRef.current !== visibleChatId ||
        pendingRestoreChannelRef.current !== ""
      ) {
        return;
      }
      if (autoFollowRef.current) {
        scrollToBottom(false);
        return;
      }
      const el = chatScrollRef.current;
      if (el) {
        const nearBottom = isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
        setShowScrollBottom((prev) => (prev === !nearBottom ? prev : !nearBottom));
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [messageRows, visibleChatId, loadedChannelId]);

  const userMessages = useMemo(
    () => messages.filter((m) => m.senderType === "user"),
    [messages]
  );

  const syncActiveJumpMessage = (el?: HTMLDivElement | null) => {
    const container = el ?? chatScrollRef.current;
    if (!container || userMessages.length === 0) {
      setActiveJumpMsgId((prev) => (prev === "" ? prev : ""));
      return;
    }
    const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distFromBottom <= 48) {
      const lastId = userMessages[userMessages.length - 1].id;
      setActiveJumpMsgId((prev) => (prev === lastId ? prev : lastId));
      return;
    }
    const containerTop = container.getBoundingClientRect().top;
    const anchorOffset = Math.min(180, container.clientHeight * 0.35);
    let currentId = userMessages[0].id;
    for (const msg of userMessages) {
      const node = container.querySelector(`[data-msg-id="${msg.id}"]`) as HTMLElement | null;
      if (!node) continue;
      const relTop = node.getBoundingClientRect().top - containerTop;
      if (relTop <= anchorOffset) {
        currentId = msg.id;
      } else {
        break;
      }
    }
    setActiveJumpMsgId((prev) => (prev === currentId ? prev : currentId));
  };

  useEffect(() => {
    const id = requestAnimationFrame(() => syncActiveJumpMessage());
    return () => cancelAnimationFrame(id);
  }, [activeChannelId, userMessages.length]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      cancelScrollAnimation(chatScrollRef.current);
    };
  }, []);

  const handleChatScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const channelId = visibleChatIdRef.current;
    if (
      programmaticScrollRef.current ||
      !channelId ||
      loadedChannelIdRef.current !== channelId ||
      pendingRestoreChannelRef.current === channelId
    ) {
      return;
    }
    const el = e.currentTarget;
    const scrollTop = Math.max(0, el.scrollTop);
    const nearBottom = isNearBottom(el.scrollHeight, scrollTop, el.clientHeight);
    autoFollowRef.current = nearBottom;
    channelScrollSnapshotsRef.current.set(channelId, {
      scrollTop,
      atBottom: nearBottom,
    });
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (
        programmaticScrollRef.current ||
        visibleChatIdRef.current !== channelId ||
        loadedChannelIdRef.current !== channelId ||
        pendingRestoreChannelRef.current === channelId
      ) {
        return;
      }
      const nextNearBottom = isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
      autoFollowRef.current = nextNearBottom;
      setShowScrollBottom((prev) => (prev === !nextNearBottom ? prev : !nextNearBottom));
      channelScrollSnapshotsRef.current.set(
        channelId,
        captureChannelScrollSnapshot(el, nextNearBottom),
      );
      syncActiveJumpMessage(el);
    });
  };

  const handleUploadFiles = async (
    fileList: FileList | File[] | null,
    options?: { fromPaste?: boolean }
  ) => {
    const channelId = activeChannelId;
    if (!fileList || fileList.length === 0 || !channelId) return;
    const files = Array.from(fileList);
    const now = new Date();
    const prepared: Array<{
      tempId: string;
      name: string;
      mimeType?: string;
      size: number;
      isImg: boolean;
      file: File;
    }> = [];
    let largeCount = 0;

    setUploadingFiles(true);
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const isImg =
          file.type.startsWith("image/") ||
          isImageAttachment({ name: file.name, mimeType: file.type });
        const resolvedName =
          options?.fromPaste && isImg
            ? buildPastedImageName(file, i, now)
            : file.name || `upload-${i + 1}`;
        if (file.size > MAX_ATTACHMENT_BYTES) {
          showToastMsg(`文件「${resolvedName}」超过 25MB 限制，已跳过`);
          continue;
        }
        if (isImg && isLargeImageSize(file.size)) {
          largeCount += 1;
        }
        prepared.push({
          tempId: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}_${i}`,
          name: resolvedName,
          mimeType: file.type || undefined,
          size: file.size,
          isImg,
          file,
        });
      }
      if (prepared.length === 0) return;

      // 图片才读取缩略预览（dataURL 只用于显示）；文件本身只保留 File 引用，
      // 等用户真正点发送时再上传到工作区，未发送的附件不会落盘。
      // 预览失败不影响附件本身，仍然允许发送。
      const withPreview = await Promise.all(
        prepared.map(async (item) => ({
          ...item,
          previewUrl: item.isImg
            ? await readFileAsDataUrl(item.file, item.name).catch(() => undefined)
            : undefined,
        }))
      );

      setPendingAttachments((prev) => ({
        ...prev,
        [channelId]: [
          ...(prev[channelId] ?? []),
          ...withPreview.map((item) => ({
            id: item.tempId,
            type: item.isImg ? ("image" as const) : ("file" as const),
            path: item.tempId,
            name: item.name,
            mimeType: item.mimeType,
            size: item.size,
            previewUrl: item.previewUrl,
            file: item.file,
          })),
        ],
      }));
      if (largeCount > 0) {
        showToastMsg(`有 ${largeCount} 张图片超过 5MB，发送或加载可能较慢`);
      } else {
        showToastMsg(`已附带 ${prepared.length} 个文件，发送时上传`);
      }
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : "读取文件失败");
    } finally {
      setUploadingFiles(false);
    }
  };

  /**
   * 发送前把仍停留在本地的待发送附件上传到会话工作区。
   * 已上传过的附件（带真实 path、没有本地 file）直接原样复用，不重复上传。
   */
  const uploadPendingAttachments = async (
    channelId: string,
    list: PendingAttachment[]
  ): Promise<AttachmentRecord[]> => {
    const local = list.filter((item) => Boolean(item.file));
    if (local.length === 0) {
      return list.map(({ type, path, name, mimeType, size }) => ({
        type,
        path,
        name,
        mimeType,
        ...(typeof size === "number" ? { size } : {}),
      }));
    }
    const localIds = new Set(local.map((item) => item.id));
    setPendingAttachments((prev) => ({
      ...prev,
      [channelId]: (prev[channelId] ?? []).map((item) =>
        localIds.has(item.id) ? { ...item, uploading: true } : item
      ),
    }));
    // 到发送这一刻才把本地文件读成 base64，避免大附件长期占用内存。
    const payload = await Promise.all(
      local.map(async (item) => ({
        name: item.name || item.path,
        dataBase64: await readFileAsDataUrl(item.file!, item.name || item.path),
        mimeType: item.mimeType,
      }))
    );
    const res = await api.uploadChannelFiles(channelId, payload);
    const uploadedById = new Map<string, AttachmentRecord>();
    local.forEach((item, idx) => {
      const att = res.attachments[idx];
      if (!att) return;
      uploadedById.set(item.id, {
        ...att,
        size: att.size ?? item.size,
      });
    });
    if (uploadedById.size !== local.length) {
      throw new Error("附件上传失败，请重试");
    }
    return list.map((item) => {
      const uploaded = uploadedById.get(item.id);
      if (uploaded) return uploaded;
      return {
        type: item.type,
        path: item.path,
        name: item.name,
        mimeType: item.mimeType,
        ...(typeof item.size === "number" ? { size: item.size } : {}),
      };
    });
  };

  const removePendingAttachment = (idx: number) => {
    if (!activeChannelId) return;
    setPendingAttachments((prev) => ({
      ...prev,
      [activeChannelId]: (prev[activeChannelId] ?? []).filter((_, i) => i !== idx),
    }));
  };

  const openComposerImageLightbox = (attId: string) => {
    const list = pendingAttachments[activeChannelId] ?? [];
    const imgItems = list.filter((item) => isImageAttachment(item) && item.previewUrl);
    const targetIdx = imgItems.findIndex((item) => item.id === attId);
    if (targetIdx < 0) return;
    setLightboxState({
      images: imgItems.map((item) => ({
        src: item.previewUrl!,
        name: item.name || item.path,
        size: item.size,
      })),
      index: targetIdx,
    });
  };

  const openMessageImageLightbox = (
    channelId: string,
    attachments: AttachmentRecord[],
    targetPath: string,
    targetIdxInMsg: number,
    targetScope?: "workspace"
  ) => {
    const imgEntries: Array<{ origIdx: number; item: LightboxImageItem }> = [];
    attachments.forEach((att, idx) => {
      if (isImageAttachment(att)) {
        imgEntries.push({
          origIdx: idx,
          item: {
            src: getChannelFileRawUrl(channelId, att.path, att.scope),
            name: att.name || att.path,
            size: att.size,
          },
        });
      }
    });
    const matchedIdx = imgEntries.findIndex(
      (entry) => entry.origIdx === targetIdxInMsg || entry.item.src === getChannelFileRawUrl(channelId, targetPath, targetScope)
    );
    if (matchedIdx < 0) return;
    setLightboxState({
      images: imgEntries.map((e) => e.item),
      index: matchedIdx,
    });
  };

  const openToolImageLightbox = (target: ToolImageTarget, group: ToolImageTarget[] = [target]) => {
    // Open the whole strip so a batch of reads can be paged with ← →.
    const images = (group.length > 0 ? group : [target]).map((item) => ({
      src: item.url,
      name: item.name,
    }));
    const index = Math.max(0, images.findIndex((image) => image.src === target.url));
    setLightboxState({ images, index });
  };

  const handleBrowserSendToChat = (payload: BrowserChatCapturePayload) => {
    if (!activeChannelId) {
      showToastMsg("请先打开一个会话再附带内容");
      return;
    }
    if (payload.recording) {
      if (payload.recording.channelId !== activeChannelId) {
        showToastMsg("会话已切换，录屏未附加");
        return;
      }
      void handleUploadFiles([payload.recording.file]);
    }
    if (payload.text?.trim()) {
      const snippet = payload.text.trim();
      setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${snippet}` : snippet));
    }
    if (payload.imageDataUrl) {
      try {
        const file = dataUrlToFile(
          payload.imageDataUrl,
          payload.imageFileName || `browser-capture-${Date.now()}.png`
        );
        void handleUploadFiles([file]);
      } catch {
        showToastMsg("截图附件生成失败，已保留文本信息");
      }
    }
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    setTimeout(() => composerRef.current?.focus(), 60);
    showToastMsg("已附带到当前会话输入框");
  };

  const handleComposerDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    composerDragDepthRef.current += 1;
    setComposerDragOver(true);
  };

  const handleComposerDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!composerDragOver) setComposerDragOver(true);
  };

  const handleComposerDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
    if (composerDragDepthRef.current === 0) {
      setComposerDragOver(false);
    }
  };

  const handleComposerDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    composerDragDepthRef.current = 0;
    setComposerDragOver(false);
    const { files, skippedDirectoryCount } = extractClipboardFiles(e.dataTransfer);
    if (skippedDirectoryCount > 0) {
      showToastMsg(files.length > 0 ? "已跳过文件夹，仅附带文件" : "暂不支持直接拖入文件夹，请选择文件上传");
    }
    if (files.length > 0) {
      void handleUploadFiles(files);
    }
  };

  const handleSteerQueuedItem = async (item: QueuedMessageRecord) => {
    const channelId = activeChannelId;
    if (!channelId || awaitingInitialization || steeringQueueId !== null) return;
    const tempId = `qsteer_${item.id}_${Date.now()}`;
    setSteeringQueueId(item.id);
    setPendingSteeringsByChannel((prev) => ({
      ...prev,
      [channelId]: [
        ...(prev[channelId] ?? []),
        {
          tempId,
          content: item.content,
          attachments: item.attachments ?? [],
          createdAt: item.createdAt || new Date().toISOString(),
        },
      ],
    }));
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    requestAnimationFrame(() => scrollToBottom(true));
    try {
      const res = await api.steerQueuedMessage(channelId, item.id);
      if (res.steeredInTurn && res.steeringBlock && res.botMessageId) {
        const block = res.steeringBlock;
        const targetBotMsgId = res.botMessageId;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetBotMsgId ? { ...m, blocks: appendCustomMessageBlock(m.blocks, block) } : m
          )
        );
      } else if (res.userMessage) {
        const createdUserMsg = res.userMessage;
        setMessages((prev) => (prev.some((m) => m.id === createdUserMsg.id) ? prev : [...prev, createdUserMsg]));
      }
      showToastMsg(res.steeredInTurn ? "已插话介入当前轮次" : "已打断当前轮次并立即介入");
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingSteeringsByChannel((prev) => ({
        ...prev,
        [channelId]: (prev[channelId] ?? []).filter((entry) => entry.tempId !== tempId),
      }));
      setSteeringQueueId((curr) => (curr === item.id ? null : curr));
    }
  };

  const handleCheckCliUpdates = async () => {
    setShowUserMenu(false);
    if (checkingCliUpdates) return;
    setCheckingCliUpdates(true);
    const reqSeq = ++refreshRuntimesSeqRef.current;
    try {
      const rRes = await api.getRuntimesHealth(true);
      if (reqSeq === refreshRuntimesSeqRef.current) {
        setRuntimes(rRes.runtimes);
      }
      const summary = summarizeCliUpdateCheck(rRes.runtimes);
      showToastMsg(summary.message);
    } catch {
      showToastMsg("检查更新失败，无法连接 Daemon 或查询版本信息");
    } finally {
      setCheckingCliUpdates(false);
    }
  };

  const handleRelaunch = async () => {
    setShowUserMenu(false);
    if (window.__HAOAGENT_RUN_MENU_COMMAND__) {
      await window.__HAOAGENT_RUN_MENU_COMMAND__("relaunch");
    } else {
      window.location.reload();
    }
  };

  const handleSend = async (explicitMode?: "normal" | "queue" | "steer") => {
    if (!ownsSession(activeChannelId) || pendingSends.current.has(activeChannelId)) return;
    const text = draft.trim();
    const attached = pendingAttachments[activeChannelId] ?? [];
    const replyTarget = replyTargets[activeChannelId] ?? null;
    if ((!text && !codeRefs.items.length && attached.length === 0) || !activeChannelId) return;
    if (attached.some((a) => a.uploading)) {
      showToastMsg("附件正在上传，请稍候再发送");
      return;
    }
    if (activeChannel?.hostId && activeChannelRemoteHost?.state !== "connected") {
      if (!activeChannelRemoteHost) {
        showToastMsg("未找到关联的远程主机，请先在「设置 → 远程主机」检查配置");
        return;
      }
      if (activeChannelRemoteHost.state === "connecting" || activeChannelRemoteHost.state === "reconnecting") {
        showToastMsg(`正在连接远程主机「${activeChannelRemoteHost.label}」，连接成功后可再次发送`);
        return;
      }
      showToastMsg(`远程主机「${activeChannelRemoteHost.label}」未连接，正在自动连接，连接成功后可再次发送`);
      void connectRemoteHostById(activeChannelRemoteHost.id).catch((err) => {
        showToastMsg(err instanceof Error ? err.message : String(err));
      });
      return;
    }
    if (remoteCli && !remoteIssue && !activePool.loading && activeChannel?.session?.model &&
        !activeHealth?.models?.some(m => m.id === activeChannel.session?.model)) {
      showToastMsg("原模型不在远端列表中，请重选或恢复远端 CLI 默认。");
      return;
    }
    if (remoteCli && (activePool.loading || remoteIssue)) {
      showToastMsg(remoteIssue || "正在探测远端 CLI，请稍后发送。");
      return;
    }
    const mode: "normal" | "queue" | "steer" =
      explicitMode ?? (isStreaming ? "queue" : "normal");
    let references = "";
    if (codeRefs.items.length) {
      if (checkingRefs.current.has(activeChannelId)) return;
      checkingRefs.current.add(activeChannelId);
      try {
        const stale = await codeRefs.check();
        // A slow disk read must not clear a newer draft or send to a different session.
        if ((Object.keys(sendInputs) as (keyof typeof sendInputs)[]).some(key => currentSendInputs.current[key] !== sendInputs[key])) {
          return showToastMsg("会话或草稿已更改，请重新发送");
        }
        codeRefs.setStale(stale);
        if (
          stale.size &&
          !(await confirmDialog(`${stale.size} 条引用的原片段可能已过期，仍发送引用时的快照？`, {
            title: "引用快照可能已过期",
            confirmLabel: "仍然发送",
          }))
        ) {
          return;
        }
        if ((Object.keys(sendInputs) as (keyof typeof sendInputs)[]).some(key => currentSendInputs.current[key] !== sendInputs[key])) {
          return showToastMsg("会话或草稿已更改，请重新发送");
        }
        references = formatReferences(codeRefs.items, stale);
      } finally {
        checkingRefs.current.delete(activeChannelId);
      }
    }
    const baseContent =
      [text, references].filter(Boolean).join("\n\n") ||
      `请查看我上传的 ${attached.length} 个文件：${attached.map((a) => a.name || a.path).join("、")}`;
    const finalContent = replyTarget
      ? `${formatQuotedReplyMarkdown(replyTarget.senderName, replyTarget.preview)}\n\n${baseContent}`
      : baseContent;
    const groupReply = draftReplyOrder.length > 1 ? {
      mode: draftReplyMode,
      ...(draftReplyMode === "sequential" ? { order: draftReplyOrder } : {}),
    } : undefined;
    const channelId = activeChannelId;
    const sentIds = new Set(attached.map((item) => item.id));
    let uploadedAttachments: AttachmentRecord[] | null = null;
    pendingSends.current.set(channelId, (pendingSends.current.get(channelId) ?? 0) + 1);
    setDraft("");
    if (references) codeRefs.clear(channelId);
    setGroupReplyDrafts((prev) => ({ ...prev, [channelId]: undefined }));
    if (replyTarget) {
      setReplyTargets((prev) => ({ ...prev, [channelId]: null }));
    }
    setShowMentionMenu(false);
    autoFollowRef.current = true;
    setShowScrollBottom(false);
    channelScrollSnapshotsRef.current.set(channelId, {
      scrollTop: chatScrollRef.current?.scrollHeight ?? 0,
      atBottom: true,
    });
    requestAnimationFrame(() => scrollToBottom(true));
    const pendingSteerTempId = mode === "steer" ? `steer_${Date.now()}_${Math.random().toString(36).slice(2, 7)}` : null;
    if (pendingSteerTempId) {
      setPendingSteeringsByChannel((prev) => ({
        ...prev,
        [channelId]: [
          ...(prev[channelId] ?? []),
          { tempId: pendingSteerTempId, content: finalContent, attachments: attached, createdAt: new Date().toISOString() },
        ],
      }));
    }
    try {
      // 附件在发送时才落盘：上传成功后再发消息，上传失败则保留在输入框等待重试。
      const sendAttachments = await uploadPendingAttachments(channelId, attached);
      uploadedAttachments = sendAttachments;
      setPendingAttachments((prev) => ({
        ...prev,
        [channelId]: (prev[channelId] ?? []).filter((item) => !sentIds.has(item.id)),
      }));
      const res = await api.sendMessage(channelId, finalContent, draftMentions, sendAttachments, mode, groupReply);
      if (res.steeredInTurn && res.steeringBlock && res.botMessageId) {
        const block = res.steeringBlock;
        const targetBotMsgId = res.botMessageId;
        setMessages((prev) =>
          prev.map((m) =>
            m.id === targetBotMsgId ? { ...m, blocks: appendCustomMessageBlock(m.blocks, block) } : m
          )
        );
      } else if (res.userMessage) {
        const createdUserMsg = res.userMessage;
        setMessages((prev) => (prev.some((m) => m.id === createdUserMsg.id) ? prev : [...prev, createdUserMsg]));
      }
      if (pendingSteerTempId) {
        setPendingSteeringsByChannel((prev) => ({
          ...prev,
          [channelId]: (prev[channelId] ?? []).filter((entry) => entry.tempId !== pendingSteerTempId),
        }));
      }
      if (res.queued) {
        if (res.queueItem) {
          const added = res.queueItem;
          setChannelQueues((prev) => {
            const list = prev[channelId] ?? [];
            if (list.some((item) => item.id === added.id)) return prev;
            return { ...prev, [channelId]: [...list, added] };
          });
        }
        showToastMsg(awaitingInitialization ? "已排队，等待 Worktree 初始化完成" : `已加入排队（第 ${res.queueLength ?? 1} 条），点「插话」或按 Ctrl/Cmd+Enter 可立即介入`);
      } else if (mode === "steer") {
        showToastMsg(res.steeredInTurn ? "已插话介入当前轮次" : "已打断当前轮次并立即介入");
      }
    } catch (err) {
      if (pendingSteerTempId) {
        setPendingSteeringsByChannel((prev) => ({
          ...prev,
          [channelId]: (prev[channelId] ?? []).filter((entry) => entry.tempId !== pendingSteerTempId),
        }));
      }
      setDraft((current) => current || text);
      if (references) codeRefs.restore();
      if (groupReply) setGroupReplyDrafts((prev) => ({ ...prev, [channelId]: prev[channelId] ?? groupReply }));
      if (attached.length > 0) {
        const restored = attached.map((item, idx) => {
          const uploaded = uploadedAttachments?.[idx];
          if (!uploaded) return { ...item, uploading: false };
          // 已经上传成功的附件复用服务端路径，避免重试时再传一份重复文件。
          return {
            ...uploaded,
            id: item.id,
            previewUrl: item.previewUrl,
            uploading: false,
          };
        });
        setPendingAttachments((prev) => ({
          ...prev,
          [channelId]: [...restored, ...(prev[channelId] ?? []).filter((item) => !sentIds.has(item.id))],
        }));
      }
      if (replyTarget) {
        setReplyTargets((prev) => ({ ...prev, [channelId]: replyTarget }));
      }
      showToastMsg(err instanceof Error ? err.message : String(err));
    } finally {
      const remaining = (pendingSends.current.get(channelId) ?? 1) - 1;
      if (remaining) pendingSends.current.set(channelId, remaining);
      else pendingSends.current.delete(channelId);
    }
  };

  const handleCopyMessage = async (message: MessageRecord) => {
    const text =
      message.senderType === "bot"
        ? extractFinalReplyText(message)
        : message.content?.trim() || "";
    const copyChannelId = message.channelId || activeChannelId || "";
    const imageSources = copyChannelId
      ? (message.attachments ?? [])
          .filter((att) => isImageAttachment(att) && att.path)
          .map((att) => getChannelFileRawUrl(copyChannelId, att.path, att.scope))
      : [];
    if (!text && imageSources.length === 0) {
      showToastMsg("该消息没有可复制的文本内容");
      return;
    }
    try {
      const result = await copyRichMessageToClipboard({ text, imageSources });
      setCopiedMessageId(message.id);
      setTimeout(() => {
        setCopiedMessageId((cur) => (cur === message.id ? null : cur));
      }, 1800);
      let toast = "已复制消息内容";
      if (result.copiedImages > 0) {
        const skipped = result.skippedImages > 0 ? `（其余 ${result.skippedImages} 张图片未复制）` : "";
        toast = text ? `已复制文字和图片${skipped}` : `已复制图片${skipped}`;
      } else if (result.imageError) {
        toast = text ? "已复制文字，图片复制失败" : "图片复制失败";
      }
      showToastMsg(toast);
    } catch {
      showToastMsg("复制失败，请手动选中复制");
    }
  };

  const handleQuoteMessage = (message: MessageRecord, senderName: string) => {
    if (!activeChannelId) return;
    const preview = buildQuotePreview(message.content || "", 160) || "(附件消息)";
    setReplyTargets((prev) => ({
      ...prev,
      [activeChannelId]: {
        messageId: message.id,
        senderName,
        senderBotId: message.senderBotId,
        preview,
      },
    }));
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const handleQuoteSelection = (message: MessageRecord, selectedText: string) => {
    if (!activeChannelId) return;
    const senderName = message.senderType === "user" ? "你" :
      (message.senderBotId ? botMap.get(message.senderBotId)?.name : null) ||
      message.senderBotId ||
      "助手";
    const preview = buildQuotePreview(selectedText, 260);
    if (!preview) return;
    setReplyTargets((prev) => ({
      ...prev,
      [activeChannelId]: {
        messageId: message.id,
        senderName,
        senderBotId: message.senderBotId,
        preview,
      },
    }));
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const handleMoveQuestionToComposer = (
    message: MessageRecord,
    selectedText: string,
    question: string
  ) => {
    handleQuoteSelection(message, selectedText);
    if (question.trim()) {
      setDraft((prev) => (prev.trim() ? `${prev}\n${question.trim()}` : question.trim()));
    }
  };

  const handleMessageUpdatedLocally = (updated: MessageRecord) => {
    setMessages((prev) =>
      prev.some((item) => item.id === updated.id)
        ? prev.map((item) => (item.id === updated.id ? updated : item))
        : prev
    );
  };

  const handleRevertRevision = async (messageId: string, revisionId: string) => {
    if (!activeChannelId) return;
    try {
      const res = await api.revertMessageRevision(activeChannelId, messageId, revisionId);
      handleMessageUpdatedLocally(res.message);
      showToastMsg("已撤销原位修订，后续对话将按原内容执行");
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : "撤销修订失败");
    }
  };

  const handleLocateRevision = (messageId: string, revisionId: string, patchIndex = 0) => {
    const container = chatScrollRef.current;
    if (!container) return;
    const msgEl = container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(messageId)}"]`);
    if (!msgEl) return;

    const revEsc = CSS.escape(revisionId);
    const exactMarks = Array.from(
      msgEl.querySelectorAll<HTMLElement>(
        `.msg-revision-mark[data-revision-id="${revEsc}"][data-revision-patch="${patchIndex}"]`
      )
    );
    const marks =
      exactMarks.length > 0
        ? exactMarks
        : Array.from(msgEl.querySelectorAll<HTMLElement>(`.msg-revision-mark[data-revision-id="${revEsc}"]`));

    if (marks.length === 0) {
      jumpToMessageById(messageId);
      showToastMsg("该处修订已被后续修改覆盖，已定位到对应消息");
      return;
    }

    autoFollowRef.current = false;
    marks[0].scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    marks.forEach((mark) => {
      mark.classList.remove("msg-revision-locate-pulse");
      void mark.offsetWidth;
      mark.classList.add("msg-revision-locate-pulse");
      window.setTimeout(() => {
        mark.classList.remove("msg-revision-locate-pulse");
      }, 1700);
    });
  };

  const handleForkFromMessage = async (message: MessageRecord) => {
    if (!activeChannel || forkingMessageId) return;
    setForkingMessageId(message.id);
    try {
      const res = await api.forkChannelSession(activeChannel.id, message.id);
      recordChannelUpsert(res.channel);
      setChannels((current) => [res.channel, ...current.filter((item) => item.id !== res.channel.id)]);
      if (res.channel.type === "dm" && res.channel.memberBotIds[0]) {
        expandBot(res.channel.memberBotIds[0]);
      }
      openChannelTab(res.channel.id);
      showToastMsg(`已从此处分支创建「${res.channel.name}」（保留 ${res.copiedCount} 条上下文）`);
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setForkingMessageId(null);
    }
  };

  const jumpToMessageById = (targetId: string) => {
    const container = chatScrollRef.current;
    if (!container) return;
    const el = container.querySelector(`[data-msg-id="${targetId}"]`) as HTMLElement | null;
    if (!el) return;

    pendingRestoreChannelRef.current = "";
    autoFollowRef.current = false;
    setActiveJumpMsgId(targetId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedMessageId(null);

    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const targetTop = elRect.top - containerRect.top + container.scrollTop - 16;

    animateScrollTop(container, targetTop, {
      onStart: () => {
        programmaticScrollRef.current = true;
      },
      onComplete: (interrupted) => {
        programmaticScrollRef.current = false;
        const nearBottom = isNearBottom(container.scrollHeight, container.scrollTop, container.clientHeight);
        autoFollowRef.current = nearBottom;
        setShowScrollBottom((prev) => (prev === !nearBottom ? prev : !nearBottom));
        if (interrupted) {
          syncActiveJumpMessage(container);
          saveVisibleChatScroll(container);
          return;
        }
        saveVisibleChatScroll(container);
        setHighlightedMessageId(targetId);
        highlightTimerRef.current = window.setTimeout(() => {
          highlightTimerRef.current = null;
          setHighlightedMessageId((cur) => (cur === targetId ? null : cur));
        }, 1400);
      },
    });
  };

  const handleJumpToPrompt = (messageIndex: number, fallbackMessageId: string) => {
    let targetId = fallbackMessageId;
    for (let i = messageIndex - 1; i >= 0; i--) {
      if (messages[i].senderType === "user") {
        targetId = messages[i].id;
        break;
      }
    }
    jumpToMessageById(targetId);
  };

  useEffect(() => {
    if (!showMentionMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        mentionMenuRef.current?.contains(target) ||
        composerRef.current?.containsNode(target)
      ) {
        return;
      }
      setShowMentionMenu(false);
      setMentionQuery("");
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [showMentionMenu]);

  const insertMention = (token: string) => {
    composerRef.current?.insertMention(token);
    setShowMentionMenu(false);
    setMentionQuery("");
    setMentionSelectedIdx(0);
  };

  const recentHit = !!searchTarget && messages.some(m => m.id === searchTarget.id);
  const olderMessages = useMemo(() => {
    if (!historyContext.length || historyContext[0].channelId !== activeChannelId) return [];
    const recent = new Set(messages.map(m => m.id));
    return historyContext.filter(m => !recent.has(m.id));
  }, [activeChannelId, messages, historyContext]);
  const historicalHit = !!searchTarget && olderMessages.some(m => m.id === searchTarget.id);
  useEffect(() => {
    if (!searchTarget) return;
    const { channelId, id } = searchTarget;
    if (activeChannelId !== channelId) { setSearchTarget(null); return; }
    autoFollowRef.current = false;
    if (loadedChannelId !== channelId) return;
    if (recentHit || historicalHit) {
      jumpToMessageById(id);
      setSearchTarget(null);
      return;
    }
    // Only request an older window once the normal channel snapshot has settled.
    let live = true;
    api.messageContext(channelId, id).then(res => {
      if (!live) return;
      if (!res.messages.some(m => m.id === id)) throw new Error("消息已不存在");
      setHistoryContext(res.messages);
    }).catch(e => { if (live) { showToastMsg(e.message); setSearchTarget(null); autoFollowRef.current = true; } });
    return () => { live = false; };
  }, [searchTarget, activeChannelId, loadedChannelId, recentHit, historicalHit]);

  const saveProject = async (project: ProjectRecord) => {
    const result = await api.updateProject(project);
    setProjects(prev => prev.map(p => p.id === project.id ? result.project : p));
  };
  const removeProject = async (project: ProjectRecord) => {
    if (
      !(await confirmDialog(
        `从列表移除「${project.name}」？会话将保留在各自的 Bot 下，文件和 Worktree 不会删除。`,
        { title: "移除项目", confirmLabel: "移除项目", danger: true }
      ))
    ) {
      return;
    }
    try { await api.removeProject(project.id); setProjectSettings(null); await refreshCore(); }
    catch (e) { showToastMsg(String(e)); }
  };
  const handleReorderBot = async (bot: BotConfig, direction: "up" | "down") => {
    if (bot.isMaster || sortBots || searchQuery.trim()) return;
    if (hidePaused) {
      const movableIds = bots.filter((item) => !item.isMaster).map((item) => item.id);
      const visibleIds = bots
        .filter((item) => !item.isMaster && item.enabled)
        .map((item) => item.id);
      const visIdx = visibleIds.indexOf(bot.id);
      const swapVisIdx = direction === "up" ? visIdx - 1 : visIdx + 1;
      if (visIdx < 0 || swapVisIdx < 0 || swapVisIdx >= visibleIds.length) return;
      const fromIdx = movableIds.indexOf(bot.id);
      const toIdx = movableIds.indexOf(visibleIds[swapVisIdx]);
      if (fromIdx < 0 || toIdx < 0) return;
      const next = movableIds.slice();
      [next[fromIdx], next[toIdx]] = [next[toIdx], next[fromIdx]];
      await handleSetBotsOrder(next);
      return;
    }
    try {
      const res = await api.reorderBot(bot.id, direction);
      setBots(res.bots);
    } catch (e) {
      showToastMsg(e instanceof Error ? e.message : "调整 Bot 顺序失败");
    }
  };
  const canReorderBot = (bot: BotConfig, direction: "up" | "down") => {
    if (bot.isMaster || sortBots || searchQuery.trim()) return false;
    const movable = bots.filter((item) => !item.isMaster && (!hidePaused || item.enabled));
    const idx = movable.findIndex((item) => item.id === bot.id);
    if (idx < 0) return false;
    return direction === "up" ? idx > 0 : idx < movable.length - 1;
  };
  const handleReorderProject = async (project: ProjectRecord, direction: "up" | "down") => {
    try {
      const res = await api.reorderProject(project.id, direction);
      setProjects(res.projects);
    } catch (e) {
      showToastMsg(e instanceof Error ? e.message : "调整项目顺序失败");
    }
  };
  const handleSetBotsOrder = async (orderedIds: string[]) => {
    const prevBots = bots;
    const masterBots = prevBots.filter((b) => b.isMaster);
    const nonMasterById = new Map(prevBots.filter((b) => !b.isMaster).map((b) => [b.id, b]));
    const nextNonMaster: BotConfig[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      const found = nonMasterById.get(id);
      if (found && !seen.has(id)) {
        seen.add(id);
        nextNonMaster.push(found);
      }
    }
    for (const b of prevBots) {
      if (!b.isMaster && !seen.has(b.id)) nextNonMaster.push(b);
    }
    setBots([...masterBots, ...nextNonMaster]);
    try {
      const res = await api.setBotsOrder(nextNonMaster.map((b) => b.id));
      setBots(res.bots);
    } catch (e) {
      setBots(prevBots);
      showToastMsg(e instanceof Error ? e.message : "调整 Bot 顺序失败");
    }
  };
  const handleSetProjectsOrder = async (orderedIds: string[]) => {
    const prevProjects = projects;
    const byId = new Map(prevProjects.map((p) => [p.id, p]));
    const nextProjects: ProjectRecord[] = [];
    const seen = new Set<string>();
    for (const id of orderedIds) {
      const found = byId.get(id);
      if (found && !seen.has(id)) {
        seen.add(id);
        nextProjects.push(found);
      }
    }
    for (const p of prevProjects) {
      if (!seen.has(p.id)) nextProjects.push(p);
    }
    setProjects(nextProjects);
    try {
      const res = await api.setProjectsOrder(nextProjects.map((p) => p.id));
      setProjects(res.projects);
    } catch (e) {
      setProjects(prevProjects);
      showToastMsg(e instanceof Error ? e.message : "调整项目顺序失败");
    }
  };
  const computeMovedIds = (ids: string[], draggedId: string, targetId: string, pos: "before" | "after"): string[] | null => {
    const fromIdx = ids.indexOf(draggedId);
    const targetIdx = ids.indexOf(targetId);
    if (fromIdx < 0 || targetIdx < 0 || draggedId === targetId) return null;
    const next = ids.slice();
    next.splice(fromIdx, 1);
    const insertBase = next.indexOf(targetId);
    const insertIdx = pos === "before" ? insertBase : insertBase + 1;
    next.splice(insertIdx, 0, draggedId);
    return next.every((id, i) => id === ids[i]) ? null : next;
  };

  const sessionGroups = useSessionGroups(showToastMsg);
  const groupProps = { model: sessionGroups, channels: channelMap, bots: botMap, projects };
  const q = searchQuery.trim().toLowerCase();
  const dmChannels = channels.filter((c) => c.type === "dm" && !c.projectId);
  const filteredBots = bots.filter((b) => {
    if (hidePaused && !b.enabled && !q) return false;
    if (!q) return true;
    if (b.name.toLowerCase().includes(q) || b.role.toLowerCase().includes(q)) return true;
    return dmChannels.some(
      (ch) =>
        ch.id !== `ch_dm_${b.id}` &&
        ch.memberBotIds[0] === b.id &&
        ch.name.toLowerCase().includes(q)
    );
  });
  if (sortBots) filteredBots.sort((a, b) => a.name.localeCompare(b.name));
  const botsCollapsed = filteredBots.every(b => collapsedBotIds[b.id]);
  const filteredGroups = channels
    .filter((c) => c.type === "group" && (!q || c.name.toLowerCase().includes(q)))
    .sort((a, b) => {
      if (q) return 0;
      const ap = a.pinnedAt ? 1 : 0;
      const bp = b.pinnedAt ? 1 : 0;
      if (ap !== bp) return bp - ap;
      if (a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
        return b.pinnedAt.localeCompare(a.pinnedAt);
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  const filteredArchivedChannels = archivedChannels.filter((channel) => {
    if (!q) return true;
    const bot = botMap.get(channel.memberBotIds[0]);
    return [channel.name, bot?.name, channel.worktreeBranch, projects.find(p => p.id === channel.projectId)?.name]
      .some(value => value?.toLowerCase().includes(q));
  });

  const translation = useThoughtTranslation(
    `${activeChannelId}:${activeChannel?.createdAt}`,
    () => openSettings("appearance", undefined, "thought-translation")
  );
  const isStreaming = activeChannel?.session?.busy ?? messages.some((m) => m.status === "streaming" || m.status === "queued");
  const composerAssist = useComposerAssist({
    channelId: activeChannelId,
    messages,
    draft,
    isStreaming,
    historyLoaded: loadedChannelId === activeChannelId,
    prefs: composerAssistPrefs,
    setDraft: (value) => setDraft(value),
    focusComposer: () => requestAnimationFrame(() => composerRef.current?.focus()),
    onToast: showToastMsg,
  });
  const lastReply = messages.slice().reverse().find(m => m.senderType !== "system");
  const effectiveMessageStatus = (message: MessageRecord): MessageRecord["status"] => {
    if (
      message.status === "streaming" &&
      activeChannel?.type === "dm" &&
      activeChannel.session?.busy === false &&
      lastReply &&
      lastReply.id !== message.id
    ) {
      return "cancelled";
    }
    return message.status;
  };
  const retryEmptyReply = (message: MessageRecord) => {
    if (!activeChannel || activeChannel.type !== "dm" || isStreaming || lastReply?.id !== message.id ||
        message.status !== "error" || !message.content.includes(EMPTY_REPLY_NOTICE) || message.toolCalls.length) return;
    const wake = message.traceId.startsWith("wake_task_");
    const parent = messages.find(m => m.id === message.parentMessageId && m.senderType === "user");
    if (!wake && !parent) return;
    return async () => {
      try {
        if (wake) await api.retryWake(activeChannel.id, message.id);
        else if (parent) await api.sendMessage(activeChannel.id, parent.content, [], parent.attachments, "normal");
      } catch (error) { showToastMsg(error instanceof Error ? error.message : "重试失败"); }
    };
  };
  const retryBusyThread = (message: MessageRecord) => {
    if (!activeChannel || activeChannel.type !== "dm" || isStreaming || lastReply?.id !== message.id ||
        message.status !== "error" || !message.content.includes(CODEX_THREAD_BUSY_NOTICE) ||
        message.toolCalls.length || message.traceId.startsWith("wake_task_")) return;
    const parent = messages.find(m => m.id === message.parentMessageId && m.senderType === "user");
    if (!parent) return;
    return async () => {
      try { await api.sendMessage(activeChannel.id, parent.content, [], parent.attachments, "normal"); }
      catch (error) { showToastMsg(error instanceof Error ? error.message : "重试失败"); }
    };
  };
  const resumeInterruptedTask = (message: MessageRecord) => {
    if (!activeChannel || activeChannel.archived || isStreaming || lastReply?.id !== message.id ||
        message.senderType !== "bot" || effectiveMessageStatus(message) !== "cancelled") return;
    if (activeChannel.type === "group" && !message.senderBotId) return;
    const mentionBotIds = activeChannel.type === "group" && message.senderBotId ? [message.senderBotId] : [];
    return async () => {
      try {
        await api.sendMessage(activeChannel.id, "继续上次中断的任务", mentionBotIds, [], "normal");
      } catch (error) {
        showToastMsg(error instanceof Error ? error.message : "继续任务失败");
      }
    };
  };
  const activeApprovals = approvals.filter((approval) => approval.channelId === activeChannelId);
  const privateMemoryRequests = activeApprovals
    .filter((approval) => approval.actionType === "private_memory")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const toolApprovals = activeApprovals.filter(
    (approval) =>
      approval.detail.toolName !== "AskUserQuestion" && approval.actionType !== "private_memory"
  );
  const questionRequests = activeApprovals.filter(approval => approval.detail.toolName === "AskUserQuestion")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const visibleQuestionId = questionRequests.find(approval => approval.id === selectedQuestionId)?.id ?? questionRequests[0]?.id;
  const activeIssueOffers = offers
    .filter((offer) => offer.kind === "draft_issue" && offer.channelId === activeChannelId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const topOffers = offers.filter((offer) => offer.kind !== "draft_issue");
  const createSession = async (botId: string, runtimeType: InteractiveRuntimeType, parentSessionId?: string,
    workspace?: SessionWorkspace) => {
    const parentSession = parentSessionId ? channelMap.get(parentSessionId) : undefined;
    if (parentSessionId && !parentSession) return showToastMsg("父会话已不可用，请刷新后重试");
    if (isRemoteCli(parentSession) && (parentSessionId !== parent?.id || !remoteChildChoices?.some(r => r.type === runtimeType))) {
      return showToastMsg("远端引擎不可用，请刷新远端 CLI 后重试");
    }
    setCreatingSession(true);
    try {
      const { channel, reused, initialization } = await api.createBotSession(botId, sessionInput(runtimeType, workspace, parentSession));
      recordChannelUpsert(channel);
      setChannels((current) =>
        reused && current.some((item) => item.id === channel.id)
          ? current.map((item) => (item.id === channel.id ? channel : item))
          : [channel, ...current.filter((item) => item.id !== channel.id)]
      );
      if (parentSessionId) {
        setSubsessionOverrides((prev) => {
          if (!(parentSessionId in prev)) return prev;
          const next = { ...prev };
          delete next[parentSessionId];
          return next;
        });
      }
      setShowNewSessionMenu(false);
      if (!channel.projectId) expandBot(botId);
      if (workspace) {
        setWorkspaceTarget(null);
        setShowInspector(true);
        setInspectorTab(workspace.worktree ? "git" : "files");
      }
      openChannelTab(channel.id);
      const project = projects.find(p => p.id === channel.projectId);
      if (initialization && project) {
        void executeProjectAction(project, channel, initialization.action.id, initialization).catch(e => showToastMsg(e.message));
      }
      if (reused) {
        showToastMsg(`已切换到现有空会话「${channel.name}」`);
      }
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch (error) {
      if (workspace) throw error;
      showToastMsg(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingSession(false);
    }
  };

  const cleanupDeletedBotTabs = (botId: string) => {
    const botChannelIds = new Set([
      `ch_dm_${botId}`,
      ...[...channels, ...archivedChannels]
        .filter((c) => c.type === "dm" && c.memberBotIds[0] === botId)
        .map((c) => c.id),
    ]);
    setPendingSteeringsByChannel((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of botChannelIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const id of botChannelIds) {
      recordChannelRemove(id);
      clearAskSession(id);
      channelScrollSnapshotsRef.current.delete(id);
    }
    openTabIdsRef.current = openTabIdsRef.current.filter((x) => !botChannelIds.has(x));
    setOpenTabIds((prev) => prev.filter((x) => !botChannelIds.has(x)));
    setOpenFileTabs((prev) => prev.filter((t) => t.botId !== botId));
    setLastPrimarySessionByBot((prev) => {
      if (!(botId in prev)) return prev;
      const next = { ...prev };
      delete next[botId];
      return next;
    });
    if (botChannelIds.has(activeChannelRef.current) || botChannelIds.has(activeChannelId)) {
      activeChannelRef.current = "";
      setActiveChannelId("");
    }
    if (activeFileTab?.botId === botId) {
      activeFileTabIdRef.current = "";
      setActiveFileTabId("");
    }
  };

  const cleanupChannelTabs = (channelId: string) => {
    openTabIdsRef.current = openTabIdsRef.current.filter((x) => x !== channelId);
    setOpenTabIds((prev) => prev.filter((x) => x !== channelId));
    setOpenFileTabs((prev) => prev.filter((t) => t.channelId !== channelId));
    setLastPrimarySessionByBot((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [bId, chId] of Object.entries(prev)) {
        if (chId === channelId) {
          changed = true;
        } else {
          next[bId] = chId;
        }
      }
      return changed ? next : prev;
    });
    setPendingSteeringsByChannel((prev) => {
      if (!(channelId in prev)) return prev;
      const next = { ...prev };
      delete next[channelId];
      return next;
    });
    channelScrollSnapshotsRef.current.delete(channelId);
    if (activeChannelRef.current === channelId || activeChannelId === channelId) {
      activeChannelRef.current = "";
      setActiveChannelId("");
    }
    if (activeFileTab?.channelId === channelId) {
      activeFileTabIdRef.current = "";
      setActiveFileTabId("");
    }
  };

  const copyPathToClipboard = async (pathText: string) => {
    if (!pathText) {
      showToastMsg("当前暂无可复制的工作区路径");
      return;
    }
    try {
      await navigator.clipboard.writeText(pathText);
      showToastMsg("已复制路径到剪贴板");
    } catch {
      showToastMsg("复制失败，请手动复制");
    }
  };

  const handleFileTreeBatchMutation = async (scope: FileTreeScope, action: FileTreeBatchAction, paths: string[]) => {
    if (action !== "delete") return api.applyFileTreeBatchAction(scope, action, paths);
    const key = (value: string) => navigator.platform.startsWith("Win") ? value.toLowerCase() : value;
    const matchesAny = (roots: string[]) => (tab: OpenFileTab) => {
      const sameScope = scope.kind === "bots"
        ? tab.botId === scope.id
        : tab.channelId === scope.id && tab.scope === (scope.workspace ? "workspace" : "channel");
      if (!sameScope) return false;
      const filePath = key(tab.relPath);
      return roots.some(root => filePath === root || filePath.startsWith(root + "/"));
    };
    const requestedRoots = paths.map(key);
    if (openFileTabs.some(tab => matchesAny(requestedRoots)(tab) && tab.isDirty)) {
      throw new Error("请先保存所选文件或文件夹中已打开的改动");
    }
    const result = await api.applyFileTreeBatchAction(scope, "delete", paths);
    const deletedRoots = result.results.filter(entry => entry.ok).map(entry => key(entry.path));
    if (deletedRoots.length > 0) {
      const matchesDeleted = matchesAny(deletedRoots);
      const removed = new Set(openFileTabs.filter(matchesDeleted).map(tab => tab.tabId));
      setOpenFileTabs(previous => previous.filter(tab => !matchesDeleted(tab)));
      setActiveFileTabId(current => removed.has(current) ? "" : current);
      setPinnedTabKeys(previous => previous.filter(tabKey => !tabKey.startsWith("ft:") || !removed.has(tabKey.slice(3))));
      setClosedTabHistory(previous => previous.filter(entry => !matchesDeleted(entry)));
    }
    return result;
  };

  const handleFileTreeMutation = async (scope: FileTreeScope, action: FileTreeAction, relative: string, destination?: string) => {
    if (action !== "rename" && action !== "delete") return api.applyFileTreeAction(scope, action, relative, destination);
    const key = (value: string) => navigator.platform.startsWith("Win") ? value.toLowerCase() : value;
    const root = key(relative);
    const matches = (tab: OpenFileTab) => {
      const sameScope = scope.kind === "bots"
        ? tab.botId === scope.id
        : tab.channelId === scope.id && tab.scope === (scope.workspace ? "workspace" : "channel");
      const filePath = key(tab.relPath);
      return sameScope && (filePath === root || filePath.startsWith(root + "/"));
    };
    if (openFileTabs.some(tab => matches(tab) && tab.isDirty)) {
      throw new Error("请先保存这个文件或文件夹中已打开的改动");
    }
    const result = await api.applyFileTreeAction(scope, action, relative, destination);
    const removed = new Set(openFileTabs.filter(matches).map(tab => tab.tabId));
    setOpenFileTabs(previous => previous.filter(tab => !matches(tab)));
    setActiveFileTabId(current => removed.has(current) ? "" : current);
    setPinnedTabKeys(previous => previous.filter(tabKey => !tabKey.startsWith("ft:") || !removed.has(tabKey.slice(3))));
    setClosedTabHistory(previous => previous.filter(entry => !matches(entry)));
    return result;
  };

  const [project, setProject] = useState<{ key: string; data: Awaited<ReturnType<typeof api.listChannelFiles>> }>();
  const [projectRefresh, refreshProject] = React.useReducer(n => n + 1, 0);
  const dmId = activeChannel?.type === "dm" ? activeChannel.id : "";
  const projectKey = `${dmId}|${workspaceDir}`;
  const projectKeyRef = useRef(projectKey);
  projectKeyRef.current = projectKey;
  const projectExpandSeqRef = useRef<Map<string, number>>(new Map());
  const projectExpandEpochRef = useRef(0);
  const projectExpandCounterRef = useRef(0);
  useEffect(() => {
    projectExpandEpochRef.current += 1;
    projectExpandSeqRef.current.clear();
  }, [projectKey, projectRefresh]);
  // Only a finished bot message can change the project tree; user edits and streaming do not.
  const lastDone = [...messages].reverse().find(m => m.senderType === "bot" && m.status !== "streaming")?.id;
  // The Git changes tab renders from this shared fetch, so keep it alive while that tab is open.
  const git = useGitWorkspace(
    isChatWorkspace && (showInspector || !activeFileTab || activeFileTab.scope === "git-changes")
      ? activeChannel?.id : undefined,
    workspaceDir, `${lastDone ?? ""}|${projectRefresh}`);
  useEffect(() => {
    if (!dmId) return;
    let cancelled = false;
    api.listChannelFiles(dmId).then(data => { if (!cancelled) setProject({ key: projectKey, data }); })
      .catch(() => { if (!cancelled) setProject(undefined); });
    return () => { cancelled = true; };
  }, [projectKey, lastDone, projectRefresh]);
  const currentProject = project?.key === projectKey ? project.data : undefined;
  const fileIndex = useMemo(() => currentProject && indexProject(currentProject.dir, currentProject.tree), [currentProject]);
  const chatWorkspace = currentProject?.dir || workspaceDir;
  // Roots the transcript may read image bytes from when a tool reports a path.
  const toolImageRoots = useMemo<ToolImageRoots>(() => ({
    botsDir: systemInfo?.botsDir,
    groupsDir: systemInfo?.groupsDir,
    channelId: activeChannel?.type === "group" || activeChannel?.type === "dm" ? activeChannel.id : undefined,
    workspace: chatWorkspace,
  }), [systemInfo?.botsDir, systemInfo?.groupsDir, activeChannel?.id, activeChannel?.type, chatWorkspace]);
  const openChatFileImpl = async (
    absolutePath: string,
    line?: number,
    mode: "editor" | "reveal" = "editor"
  ) => {
    const reveal = (window as Window & { __HAOAGENT_REVEAL_FILE__?: (file: string) => Promise<void> }).__HAOAGENT_REVEAL_FILE__;
    const plan = planChatFileOpen({
      absolutePath,
      workspace: chatWorkspace,
      hasActiveChannel: Boolean(activeChannel),
      hasDesktopReveal: Boolean(reveal),
      line,
      mode,
    });
    if (plan.action === "center" && activeChannel) {
      openChannelFileInCenter(activeChannel, plan.relPath, true, "workspace", plan.line);
      return;
    }
    if (plan.action === "reveal" && reveal) {
      try { await reveal(plan.path); }
      catch { showToastMsg(`无法定位文件，请确认文件仍在 ${plan.path}`); }
      return;
    }
    if (plan.action === "toast") {
      showToastMsg(plan.message);
    }
  };
  const openChatFileRef = useRef(openChatFileImpl);
  openChatFileRef.current = openChatFileImpl;
  const openChatFile = useCallback(
    (absolutePath: string, line?: number, mode: "editor" | "reveal" = "editor") =>
      openChatFileRef.current(absolutePath, line, mode),
    []
  );

  const insertTerminalSelection = activeChannel ? (text: string) => {
    if (!text.trim()) return;
    // Treat output as literal code, including embedded markdown and backtick fences.
    const fence = "`".repeat((text.match(/`+/g) ?? []).reduce<number>((n, run) => Math.max(n, run.length + 1), 3));
    if (floating.active) floating.select("");
    if (terminals.active) terminals.select("");
    if (toolOutputs.active) toolOutputs.select("");
    openChannelTab(activeChannel.id);
    setDraft(prior => `${prior}${prior ? "\n\n" : ""}${fence}text\n${text}\n${fence}\n`);
    requestAnimationFrame(() => composerRef.current?.focus());
  } : undefined;

  const channelWorkspace = (target: ChannelRecord) => {
    if (target.type === "group") return resolveChannelWorkspacePath(target);
    const owner = botMap.get(target.memberBotIds[0]);
    return target.workspaceRoot || (owner && resolveBotWorkspacePath(owner));
  };
  const annotate = (target: ChannelRecord, anchor: DiffAnchor) => {
    const workspace = channelWorkspace(target);
    if (!workspace) return showToastMsg("工作区尚未就绪");
    setAnnotation({ anchor, channel: target, workspace });
  };
  const referenceSelection = async (tab: OpenFileTab, selection: CodeSelection, savedVersion: string) => {
    const target = tab.channelId ? channelMap.get(tab.channelId) : activeChannel;
    if (!target) return showToastMsg("请先打开接收引用的会话");
    const scope = tab.channelId ? tab.scope === "workspace" ? "workspace" : "channel" : "bot";
    if (!systemInfo) return showToastMsg("工作区尚未就绪");
    let workspace = channelWorkspace(target);
    if (scope === "bot") workspace = `${systemInfo.botsDir}/${tab.botId}`;
    if (scope === "channel") {
      const groupDir = `${systemInfo.groupsDir}/${target.id}`.replaceAll("\\", "/");
      if (workspace?.replaceAll("\\", "/") === `${groupDir}/workspace`) workspace = groupDir;
    }
    if (!workspace) return showToastMsg("工作区尚未就绪");
    if (
      (target.id !== activeChannelId || scope !== "workspace") &&
      !(await confirmDialog(`将 ${workspace}/${tab.relPath} 的选区加入「${target.name}」的草稿？`, {
        title: "跨会话引用代码",
        confirmLabel: "加入草稿",
      }))
    ) {
      return;
    }
    codeRefs.add({ ...selection, savedVersion, workspace, scope, botId: tab.botId, channelId: target.id,
      id: crypto.randomUUID(), tabId: tab.tabId, path: tab.relPath });
    openChannelTab(target.id);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  const jumpToReference = (ref: CodeReference) => {
    if (!activeChannel || ref.channelId !== activeChannel.id) return;
    if (ref.scope === "bot") {
      const bot = botMap.get(ref.botId!);
      if (bot) openFileInCenter(bot, ref.path, true, ref.start);
      return;
    }
    if (ref.scope === "workspace" && ref.workspace !== workspaceDir) return showToastMsg("原工作区已变化，请查看引用快照");
    openChannelFileInCenter(activeChannel, ref.path, true, ref.scope, ref.start);
  };

  const openTerminalFile = (absolutePath: string, line?: number) => {
    const plan = planChatFileOpen({ absolutePath, workspace: workspaceDir, line,
      hasActiveChannel: !!activeChannel, hasDesktopReveal: false });
    if (plan.action !== "center" || !activeChannel) return showToastMsg("仅可打开当前工作区内的文件");
    if (floating.active) floating.select("");
    openChannelFileInCenter(activeChannel, plan.relPath, true, "workspace", line);
  };

  const openSessionChange = (change: SessionFileChange) => {
    if (!activeChannel) return;
    const resolved =
      resolveChatFile(change.path, { root: chatWorkspace, paths: [], index: fileIndex, open: () => {} }) ??
      (/^(?:[a-z]:[\\/]|\/)/i.test(change.path)
        ? change.path
        : chatWorkspace
          ? `${chatWorkspace.replace(/[\\/]+$/, "")}/${change.relPath}`
          : undefined);
    if (!resolved) {
      showToastMsg(`无法定位文件：${change.relPath}`);
      return;
    }
    void openChatFile(resolved, undefined, "editor");
  };

  const totalUnreadNotifications = useMemo(() => unreadCount(notifications), [notifications]);
  const channelUnreadMap = useMemo(() => unreadByChannel(notifications), [notifications]);
  const pendingActionableList = useMemo(() => pendingActionable(notifications), [notifications]);
  const attentionChannelSet = useMemo(() => {
    const set = new Set<string>();
    for (const a of approvals) set.add(a.channelId);
    for (const n of pendingActionableList) {
      if (n.channelId) set.add(n.channelId);
    }
    return set;
  }, [approvals, pendingActionableList]);

  useEffect(() => {
    return onDesktopNotificationClick(openNotificationChannel);
  }, []);

  const visibleChatUnreadCount = channelUnreadMap[visibleChatId] ?? 0;
  useEffect(() => {
    if (!visibleChatId) return;
    const markCurrentChannelRead = () => {
      if (!isAppForeground() || visibleChatIdRef.current !== visibleChatId) return;
      setFinishedChannels(previous => {
        if (!previous.has(visibleChatId)) return previous;
        const next = new Set(previous);
        next.delete(visibleChatId);
        return next;
      });
      if (visibleChatUnreadCount) {
        void api.markAllNotificationsRead(visibleChatId).catch(() => {});
      }
    };
    markCurrentChannelRead();
    window.addEventListener("focus", markCurrentChannelRead);
    document.addEventListener("visibilitychange", markCurrentChannelRead);
    return () => {
      window.removeEventListener("focus", markCurrentChannelRead);
      document.removeEventListener("visibilitychange", markCurrentChannelRead);
    };
  }, [visibleChatId, visibleChatUnreadCount]);

  useEffect(() => {
    if (child) { document.title = (activeChannel?.name || "独立会话") + " · haoAgent"; return; }
    setAppBadge(totalUnreadNotifications);
    if (typeof document !== "undefined") {
      document.title =
        totalUnreadNotifications > 0
          ? `(${totalUnreadNotifications > 99 ? "99+" : totalUnreadNotifications}) haoAgent`
          : "haoAgent";
    }
  }, [totalUnreadNotifications, activeChannel?.name]);

  const handleToggleMuteChannel = async (channelId: string) => {
    const current = notificationPrefs.mutedChannelIds;
    const isMuted = current.includes(channelId);
    const next = isMuted ? current.filter((id) => id !== channelId) : [...current, channelId];
    try {
      await api.updateSettings({ notifications: { mutedChannelIds: next } });
      await refreshCore();
      showToastMsg(isMuted ? "已取消该会话静音" : "已静音该会话的非审批通知");
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const openSidebarContextMenu = (e: React.MouseEvent, target: SidebarContextTarget) => {
    e.preventDefault();
    e.stopPropagation();
    setSidebarContextMenu({ x: e.clientX, y: e.clientY, target });
  };

  const handleToggleBotEnabled = async (bot: BotConfig) => {
    try {
      await api.updateBot(bot.id, { enabled: !bot.enabled });
      await refreshCore();
      showToastMsg(bot.enabled ? `已暂停 Bot「${bot.name}」` : `已恢复 Bot「${bot.name}」`);
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetChannelContext = async (channelId: string, label: string) => {
    try {
      await api.resetChannelSession(channelId, "user_context_menu");
      showToastMsg(`已重置「${label}」的上下文会话`);
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePinChannel = async (channel: ChannelRecord) => {
    const nextPinned = !channel.pinnedAt;
    try {
      await api.updateChannel(channel.id, { pinned: nextPinned });
      showToastMsg(nextPinned ? `已置顶「${channel.name}」` : `已取消置顶「${channel.name}」`);
      await refreshCore();
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveChannel = async (channel: ChannelRecord) => {
    if (channels.some(ch => !ownsSession(ch.id) && (ch.id === channel.id || ch.session?.parentSessionId === channel.id)))
      return showToastMsg("请先收回独立窗口，再归档");
    if (openFileTabs.some(tab => tab.isDirty && tab.channelId && (tab.channelId === channel.id ||
        channelMap.get(tab.channelId)?.session?.parentSessionId === channel.id))) {
      showToastMsg("请先保存会话中的文件修改，再归档");
      return;
    }
    const linkedSessionCount =
      channel.type === "group"
        ? channels.filter((ch) => ch.type === "dm" && ch.sourceGroupId === channel.id && !ch.archived).length
        : 0;
    try {
      await api.archiveChannel(channel.id);
      recordChannelRemove(channel.id);
      if (activeChannelId === channel.id) cleanupChannelTabs(channel.id);
      showToastMsg(
        linkedSessionCount > 0
          ? `已归档群聊「${channel.name}」（关联的 ${linkedSessionCount} 个项目主会话未受影响）`
          : `已归档「${channel.name}」`
      );
      await refreshCore();
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestoreChannel = async (channel: ChannelRecord) => {
    try {
      await api.restoreChannel(channel.id);
      if (!channel.projectId) expandBot(channel.memberBotIds[0]);
      showToastMsg(`已恢复「${channel.name}」`);
      await refreshCore();
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommitInlineRename = async (target: InlineRenameTarget, nextRaw: string) => {
    const trimmed = nextRaw.trim();
    if (!trimmed || trimmed === target.initialValue.trim()) {
      setInlineRename(null);
      return;
    }
    setRenameSaving(true);
    try {
      if (target.kind === "bot") {
        const res = await api.updateBot(target.id, { name: trimmed });
        setBots((prev) => prev.map((b) => (b.id === target.id ? res.bot : b)));
      } else if (target.kind === "project") {
        const project = projects.find((p) => p.id === target.id);
        if (project) {
          await saveProject({ ...project, name: trimmed });
        }
      } else {
        const res = await api.updateChannel(target.id, { name: trimmed });
        if (res.channel.archived) {
          setArchivedChannels((prev) =>
            prev.map((item) => (item.id === res.channel.id ? { ...item, ...res.channel } : item))
          );
        } else {
          recordChannelUpsert(res.channel);
          setChannels((prev) =>
            prev.map((item) =>
              item.id === res.channel.id
                ? {
                    ...res.channel,
                    session: res.channel.session
                      ? {
                          ...res.channel.session,
                          busy: item.session?.busy ?? res.channel.session.busy,
                        }
                      : res.channel.session,
                  }
                : item
            )
          );
        }
      }
      setInlineRename(null);
      showToastMsg(`已重命名为「${trimmed}」`);
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
      setInlineRename(null);
    } finally {
      setRenameSaving(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteDialog) return;
    if (channels.some(ch => !ownsSession(ch.id) && (deleteDialog.kind === "channel"
      ? ch.id === deleteDialog.id || ch.session?.parentSessionId === deleteDialog.id : ch.memberBotIds.includes(deleteDialog.id)))) {
      setDeleteDialog(null);
      return showToastMsg("请先收回独立窗口，再删除");
    }
    if (openFileTabs.some(tab => tab.isDirty && (deleteDialog.kind === "channel"
      ? tab.channelId === deleteDialog.id
      : tab.botId === deleteDialog.id || (tab.channelId && channelMap.get(tab.channelId)?.memberBotIds[0] === deleteDialog.id)))) {
      setDeleteDialog(null);
      showToastMsg("请先保存文件修改，再删除");
      return;
    }
    if (deleteDialog.kind === "bot") {
      setDeleteBusy(true);
      try {
        await api.deleteBot(deleteDialog.id);
        cleanupDeletedBotTabs(deleteDialog.id);
        showToastMsg(`已删除 Bot「${deleteDialog.name}」`);
        await refreshCore();
        setDeleteDialog(null);
      } catch (err) {
        showToastMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setDeleteBusy(false);
      }
      return;
    }

    const { id, name } = deleteDialog;
    setDeleteDialog(null);
    setDeletingChannelIds((prev) => ({ ...prev, [id]: true }));

    const minAnimDelay = new Promise<void>((resolve) => {
      window.setTimeout(resolve, 220);
    });

    try {
      await Promise.all([api.deleteChannel(id), minAnimDelay]);
      recordChannelRemove(id);
      clearAskSession(id);
      cleanupChannelTabs(id);
      setMessages(prev => prev.filter(row => row.channelId !== id));
      codeRefs.clear(id);
      setDrafts(prev => { const next = { ...prev }; delete next[id]; return next; });
      setPendingAttachments(prev => { const next = { ...prev }; delete next[id]; return next; });
      setChannels((prev) => prev.filter((ch) => ch.id !== id));
      setDeletingChannelIds((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      showToastMsg(`已删除「${name}」`);
      void refreshCore();
    } catch (err) {
      setDeletingChannelIds((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };
  const activeGroupBots = useMemo(() =>
    activeChannel?.type === "group"
      ? activeChannel.memberBotIds
          .map((id) => botMap.get(id))
          .filter((b): b is BotConfig => Boolean(b))
      : [],
    [activeChannel, botMap]
  );

  const enabledGroupBots = useMemo(() => activeGroupBots.filter((b) => b.enabled !== false), [activeGroupBots]);
  const draftMentions = useMemo(() => activeChannel?.type === "group" ? parseGroupMentions(draft, activeGroupBots) : undefined,
    [activeChannel?.type, activeGroupBots, draft]);
  const enabledGroupIds = enabledGroupBots.map((bot) => bot.id);
  const draftTargets = draftMentions?.includes("all")
    ? enabledGroupIds
    : draftMentions?.filter((id) => enabledGroupIds.includes(id)) ?? [];
  const draftGroupReply = groupReplyDrafts[activeChannelId];
  const draftReplyMode = draftGroupReply?.mode ?? "parallel";
  const draftReplyOrder = [...new Set([...(draftGroupReply?.order ?? []), ...draftTargets])]
    .filter((id) => draftTargets.includes(id));
  const moveDraftReply = (index: number, direction: -1 | 1) => {
    const order = [...draftReplyOrder];
    const next = index + direction;
    [order[index], order[next]] = [order[next], order[index]];
    setGroupReplyDrafts((prev) => ({ ...prev, [activeChannelId]: { mode: "sequential", order } }));
  };
  const mentionCandidates = useMemo(() => {
    if (activeChannel?.type !== "group" || enabledGroupBots.length === 0) return [];
    const mq = mentionQuery.trim().toLowerCase();
    const list: Array<
      | { kind: "all"; token: string; label: string; meta: string }
      | { kind: "bot"; token: string; bot: BotConfig; label: string; meta: string }
    > = [];
    const allKeywords = "所有人 全体成员 all everyone suoyouren quanbu";
    if (!mq || allKeywords.includes(mq)) {
      list.push({
        kind: "all",
        token: "所有人",
        label: "所有人",
        meta: `通知全部 ${enabledGroupBots.length} 位 Bot`,
      });
    }
    for (const b of enabledGroupBots) {
      if (
        !mq ||
        b.name.toLowerCase().includes(mq) ||
        b.id.toLowerCase().includes(mq) ||
        b.role.toLowerCase().includes(mq)
      ) {
        list.push({
          kind: "bot",
          token: b.id,
          bot: b,
          label: b.name,
          meta: b.role,
        });
      }
    }
    return list;
  }, [activeChannel?.type, enabledGroupBots, mentionQuery]);

  const enabledBots = bots.filter((b) => b.enabled !== false);
  const projectSessionChannel =
    activeChannel?.projectId || activeChannel?.worktreeBranch ? activeChannel : null;
  const terminalBridgeAvailable = Boolean(window.__HAOAGENT_TERMINAL__);
  const canCreateTerminal = Boolean(!away && terminalBridgeAvailable && activeChannelId && activeTerminalDir);
  const canCreateRemoteTerminal = Boolean(!away && terminalBridgeAvailable && activeChannelId);
  const terminalUnavailableHint = away ? "请在独立窗口新建终端" : !activeChannelId || !activeChannel ? "请先打开一个会话" : "当前会话缺少工作目录";
  const remoteTerminalUnavailableHint = away ? "请在独立窗口新建终端" : !activeChannelId || !activeChannel ? "请先打开一个会话窗口" : "当前环境不支持桌面终端";
  const terminalShellChoices = (Object.keys(shellNames) as Array<keyof typeof shellNames>)
    .filter((shell) => shell !== "ssh" && (window.__HAOAGENT_TERMINAL__?.windows ? shell !== "shell" : shell === "shell"))
    .map((shell) => ({ shell, available: terminalPrefs.shells.includes(shell) }));
  const connectRemoteHostById = async (hostId: string) => {
    await api.connectRemoteHost(hostId);
    await remote.refresh();
  };
  const openRemoteTerminal = async (host: RemoteHostSummary) => {
    setShowNewSessionMenu(false);
    if (!canCreateRemoteTerminal) return showToastMsg(remoteTerminalUnavailableHint);
    const cwd = await promptDialog(
      host.username + "@" + host.host + ":" + host.port + " · 请输入远程主机上的绝对目录。",
      "/", { title: "打开 SSH 终端", confirmLabel: "打开终端", placeholder: "/home/user/project" }
    );
    if (cwd === null) return;
    if (!validRemoteCwd(cwd)) return showToastMsg("请输入以 / 开头且不含 .. 路径段的远程目录");
    if (!ownsSession(activeChannelId)) return showToastMsg("请在当前会话所属的窗口打开终端");
    closeSettings();
    setWorkspaceView("chat");
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    toolOutputs.select("");
    terminals.createRemote(host, cwd);
  };
  const openProjectRemoteTerminal = async (project: ProjectRecord, directory?: string) => {
    if (!project.hostId) return;
    const host = remote.hosts.find((item) => item.id === project.hostId);
    if (!host) return showToastMsg("未找到该远程主机，请先在设置中检查远程主机");
    if (!canCreateRemoteTerminal) return showToastMsg(remoteTerminalUnavailableHint);
    if (!ownsSession(activeChannelId)) return showToastMsg("请在当前会话所属的窗口打开远程终端");
    let ready = host;
    if (host.state !== "connected") {
      try {
        const res = await api.connectRemoteHost(host.id);
        ready = { ...host, state: res.state };
        void remote.refresh();
      } catch (e) {
        return showToastMsg(e instanceof Error ? e.message : String(e));
      }
      if (ready.state !== "connected") return showToastMsg("远程主机尚未连接，请先在设置中完成连接");
    }
    setShowNewSessionMenu(false);
    closeSettings();
    setProjectSettings(null);
    setWorkspaceView("chat");
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    toolOutputs.select("");
    terminals.createRemote(ready, directory || project.root);
  };
  const createTerminalFromMenu = (shell: keyof typeof shellNames) => {
    if (!canCreateTerminal) return;
    setShowNewSessionMenu(false);
    saveVisibleChatScroll();
    closeSettings();
    setWorkspaceView("chat");
    toolOutputs.select("");
    terminals.create(shell);
  };
  const sessionRuntimes = InteractiveRuntimeTypeSchema.options
    .filter(type => runtimes.some(runtime => runtime.type === type && runtime.available))
    .map(type => ({ type, label: RUNTIME_SHORT_LABELS[type] }));

  const showRemoteStatus = remoteCli && !showSettings && workspaceView === "chat";
  const availableRuntimes = showRemoteStatus ? remoteChoices(activePool.runtimes) : runtimes
    .filter((r) => r.available && r.type !== "mock")
    .map((r) => ({
      type: r.type,
      label: RUNTIME_SHORT_LABELS[r.type] || r.displayName || r.type,
    }));
  const statusUsage = useStatusUsage(showToastMsg);
  // The bar attaches to the icon of the engine whose quota is closest to its limit,
  // so only engines that actually have an icon in the status bar are candidates.
  const usageSummary = !showRemoteStatus && statusUsage.snapshot
    ? pickStatusUsageSummary(statusUsage.snapshot, availableRuntimes.map((r) => r.type))
    : null;
  const cliUpdates = useCliUpdates({
    runtimes,
    onRefresh: refreshRuntimes,
    onToast: showToastMsg,
  });
  const updatableRuntimes = cliUpdates.updatable;
  const developerMode = systemInfo?.settings.developerMode ?? false;
  const sessionWindow = useSessionWindow({
    backupDirty,
    channel: activeChannelId, ready: !!systemInfo && wsConnected && !daemonError && (!child || !!activeChannel),
    busy: () => uploadingFiles || pendingSends.current.has(activeChannelId) || checkingRefs.current.has(activeChannelId) ||
      !!annotation || !!document.querySelector(".preview-recording-live, .preview-recording-dialog") ||
      terminals.local.some(g => g.panes.some(p => p.status === "starting")),
    inventory: () => {
      const ids = new Set([activeChannelId, ...openTabIds, ...openFileTabs.map(t => t.channelId)]);
      const rows = [...ids].filter((id): id is string => !!id && ownsSession(id)).map(id => {
        const channel = channelMap.get(id);
        return { channelId: id, cwd: channel && channelWorkspace(channel) || "",
          dirty: openFileTabs.some(t => t.channelId === id && !!t.isDirty) };
      });
      if (openFileTabs.some(t => !t.channelId && t.isDirty)) rows.push({ channelId: "", cwd: "", dirty: true });
      return [...rows, ...[...terminals.groups, ...floating.groups].flatMap(g => g.panes.filter(p => !p.hostId && p.status !== "exited")
        .map(p => ({ channelId: p.channelId, cwd: p.cwd, terminal: true, dirty: false })))];
    },
    snapshot: () => {
      const files = openFileTabs.filter(t => t.channelId === activeChannelId);
      const groups = terminals.groups.filter(g => g.channelId === activeChannelId);
      return { draft, refs: codeRefs.items, reply: activeReplyTarget, group: draftGroupReply, files, groups,
        active: terminals.active?.id, attachments: channelAttachments,
        side: sideSource?.parent === activeChannelId ? { ...sideSource,
          selectedId: document.querySelector<HTMLElement>(".side-chat")?.dataset.chatId || sideSource.selectedId } : undefined,
        grants: Object.fromEntries(groups.flatMap(g => g.panes.map(p => [p.id, terminalGrants[p.id] ?? []]))),
        buffers: Object.fromEntries(files.flatMap(t => buffers.current.has(t.tabId) ? [[t.tabId, buffers.current.get(t.tabId)!]] : [])) };
    },
    restore: (id, view) => {
      setDrafts(prev => ({ ...prev, [id]: view.draft }));
      setPendingAttachments(prev => ({ ...prev, [id]: view.attachments }));
      setGroupReplyDrafts(prev => ({ ...prev, [id]: view.group }));
      setReplyTargets(prev => ({ ...prev, [id]: view.reply ?? null }));
      codeRefs.replace(id, view.refs);
      for (const [key, value] of Object.entries(view.buffers)) buffers.current.set(key, value);
      setOpenFileTabs(prev => [...prev.filter(t => t.channelId !== id), ...view.files]);
      setSideSource(view.side);
      setTerminalGrants(prev => ({ ...prev, ...view.grants }));
      terminals.receive(id, view.groups, view.active);
      openChannelTab(id);
      if (!child) queueMicrotask(() => void recoverProjectRuns().catch(error => showToastMsg(error.message)));
    },
    remove: id => {
      setOpenFileTabs(prev => prev.filter(t => t.channelId !== id));
      setDrafts(prev => ({ ...prev, [id]: "" }));
      setPendingAttachments(prev => ({ ...prev, [id]: [] }));
      codeRefs.clear(id);
      terminals.receive(id, []);
      if (activeChannelId === id) setActiveFileTabId("");
      setSideSource(prev => prev?.parent === id ? undefined : prev);
    },
    error: showToastMsg,
  });
  const sideVisible = !!visibleChatId && sideSource?.parent === visibleChatId;
  const openSideChat = (msg: MessageRecord, selection?: string) =>
    setSideSource({ parent: msg.channelId, messageId: msg.id, selection });
  const sideAction = (msg: MessageRecord) => msg.content.trim() && (
    <button type="button" className="msg-action-btn" title="从此消息开启旁聊" aria-label="从此消息开启旁聊"
      onClick={() => openSideChat(msg)}><IconChat size={14} /></button>
  );
  const inspectorVisible = !away && showInspector && !showSettings && workspaceView === "chat";
  const daemonEndpointLabel = (() => {
    try {
      const url = new URL(getApiBase());
      return url.port ? `:${url.port}` : url.host;
    } catch {
      return getApiBase();
    }
  })();

  return (
    <div className={`shell${child ? " single-session" : ""}${showSidebar ? " sidebar-open" : ""}${window.__HAOAGENT_WINDOWS_TITLEBAR__ ? " windows-titlebar" : ""}`}
      style={{
        "--sidebar-user-width": leftPanelWidth === null ? undefined : `${leftPanelWidth}px`,
        "--inspector-user-width": rightPanelWidth === null ? undefined : `${rightPanelWidth}px`,
        "--side-chat-user-width": sideChatWidth === null ? undefined : `${sideChatWidth}px`,
        ...chatAppearanceStyle(chatAppearance),
        ...(chatAppearance.fontFamily ? {} : { "--chat-ui-font": undefined }),
      } as React.CSSProperties}>
      <header className="topbar">
        <div className="topbar-left">
          <img className="app-logo" src="./haoagent-logo.svg" width={26} height={22} alt="haoAgent" draggable={false} />
          <ApplicationMenu
            onCommands={palette.show}
            onCreateBot={() => setShowCreateBot(true)}
            onCreateGroup={() => setShowCreateGroup(true)}
            onToggleSidebar={() => setShowSidebar((v) => !v)}
            onToggleInspector={showSettings || workspaceView !== "chat" ? undefined : () => setShowInspector((v) => !v)}
          />
          <button
            className="chrome-button sidebar-toggle"
            onClick={() => setShowSidebar((v) => !v)}
            aria-label="切换左侧栏"
            aria-expanded={showSidebar}
            title="切换左侧栏"
          >
            <IconSidebarLeft size={17} />
          </button>
        </div>

        <div className="topbar-main">
        <div
          className={`tabs-strip${orderedWorkspaceTabs.length === 0 ? " is-empty" : ""}`}
          ref={tabsRef}
          role="group"
          aria-label="工作区标签"
          onWheel={(e) => {
            const el = tabsRef.current;
            if (!el) return;
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
              el.scrollLeft += e.deltaY;
            }
          }}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest(".tab-item")) return;
            openTabContextMenu(e, { kind: "strip" });
          }}
        >
          {orderedWorkspaceTabs.map((item, idx) => {
            const pinned = pinnedTabSet.has(item.key);
            if (item.kind === "terminal") {
              const t = item.terminal;
              return <div key={item.key} className={`tab-item ${item.active ? "active" : ""} ${pinned ? "pinned" : ""}`}
                onContextMenu={e => openTabContextMenu(e, { kind: "terminal", tabKey: item.key, tabId: t.id, pinned, index: idx })}
                onAuxClick={e => { if (e.button === 1) terminals.close([t.id]); }}>
                <button className="tab-select" title={`${t.title} · ${t.cwd}`} aria-pressed={item.active} onClick={() => activateTerminal(t)}>
                  <IconTerminal /><span className="tab-label">{t.title}{t.status === "exited" && " · 已退出"}</span>
                </button>
                {pinned ? <button className="tab-pin-btn" title="取消固定标签页" onClick={() => togglePinTab(item.key)}><IconPin size={11} /></button>
                  : <button className="tab-close" aria-label={`关闭 ${t.title}`} onClick={() => terminals.close([t.id])}><IconClose size={12} /></button>}
              </div>;
            }
            if (item.kind === "browser") {
              const bt = item.browserTab;
              return (
                <div
                  key={item.key}
                  className={`tab-item browser-tab ${item.active ? "active" : ""} ${pinned ? "pinned" : ""}${bt.agentControlled ? " is-agent" : ""}`}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      closeBrowserTab(bt.tabId, e);
                    }
                  }}
                >
                  <button
                    className="tab-select"
                    aria-pressed={item.active}
                    title={bt.url || "新标签"}
                    onClick={() => {
                      closeSettings();
                      setWorkspaceView("chat");
                      terminals.setExpanded("");
                      toolOutputs.setExpanded("");
                      setActiveFileTabId("");
                      setActiveBrowserTabId(bt.tabId);
                      setBrowserLayoutMode((curr) => (curr === "pip" ? "split" : curr));
                    }}
                  >
                    {bt.agentControlled && <span className="browser-tab-agent-dot" aria-hidden="true" />}
                    {bt.favicon ? (
                      <img src={bt.favicon} alt="" width={14} height={14} className="browser-tab-favicon" />
                    ) : (
                      <IconGlobe size={14} />
                    )}
                    <span className="tab-label">{bt.title || "新标签"}</span>
                  </button>
                  <button
                    className="tab-close"
                    aria-label={`关闭 ${bt.title || "新标签"}`}
                    onClick={(e) => closeBrowserTab(bt.tabId, e)}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              );
            }
            const ft = item.fileTab;
            return (
              <div
                key={item.key}
                className={`tab-item file-tab ${ft.isPreview ? "preview" : ""} ${item.active ? "active" : ""} ${pinned ? "pinned" : ""}`}
                onContextMenu={(e) =>
                  openTabContextMenu(e, {
                    kind: "file",
                    tabKey: item.key,
                    tabId: ft.tabId,
                    fileName: ft.fileName,
                    relPath: ft.relPath,
                    isPreview: Boolean(ft.isPreview),
                    pinned,
                    index: idx,
                  })
                }
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    closeFileTab(ft.tabId, e);
                  }
                }}
              >
                <button
                  className="tab-select"
                  aria-pressed={item.active}
                  title={
                    ft.scope === "git-changes"
                      ? `${ft.channelName || ft.channelId} · Git 更改${pinned ? " · 已固定" : ""}`
                      : `${ft.botId ? `${ft.botId}/` : ""}${ft.relPath}${ft.isPreview ? "（预览标签，双击固定）" : ""}${pinned ? " · 已固定" : ""}`
                  }
                  onClick={() => {
                    closeSettings();
                    setWorkspaceView("chat");
                    terminals.setExpanded("");
                    toolOutputs.setExpanded("");
                    setActiveBrowserTabId("");
                    setActiveFileTabId(ft.tabId);
                  }}
                  onDoubleClick={() => pinFileTab(ft.tabId)}
                >
                  {ft.scope === "git-changes" ? <IconGitFork size={14} /> : <FileTypeIcon name={ft.fileName} size={14} />}
                  <span className="tab-label">{ft.fileName}</span>
                  {ft.isDirty && <span className="file-dirty-dot" />}
                </button>
                {pinned ? (
                  <button
                    type="button"
                    className="tab-pin-btn"
                    title="取消固定标签页"
                    aria-label={`取消固定 ${ft.fileName}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePinTab(item.key);
                    }}
                  >
                    <IconPin size={11} />
                  </button>
                ) : (
                  <button
                    className="tab-close"
                    aria-label={`关闭 ${ft.fileName}`}
                    onClick={(e) => closeFileTab(ft.tabId, e)}
                  >
                    <IconClose size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div className="tab-add-anchor" ref={newSessionMenuRef}>
          <button
            type="button"
            className={`chrome-button tab-add ${showNewSessionMenu ? "open" : ""}`}
            aria-label="新建会话或终端"
            title="新建会话或终端"
            aria-expanded={showNewSessionMenu}
            aria-haspopup="menu"
            onClick={() => setShowNewSessionMenu((v) => !v)}
          >
            <IconPlus size={15} />
          </button>
          {showNewSessionMenu && (
            <div
              className="new-session-popover"
              role="menu"
              aria-label="新建"
              style={
                newSessionMenuPos
                  ? { top: newSessionMenuPos.top, left: newSessionMenuPos.left }
                  : undefined
              }
            >
              <div className="new-session-popover-head">
                <div className="new-session-popover-title">新建</div>
                <div className="new-session-popover-sub">开启会话、内置浏览器，或在当前目录启动终端</div>
              </div>
              <div className="new-session-section new-session-browser">
                <div className="new-session-section-head">
                  <span className="new-session-section-title">内置浏览器</span>
                  <span className="new-session-section-sub">多标签网页浏览 · 支持 AI 协同操控</span>
                </div>
                <div className="new-session-browser-actions">
                  <button
                    type="button"
                    className="new-session-bot-main new-session-project-main"
                    onClick={() => {
                      setShowNewSessionMenu(false);
                      openBrowserTab("");
                    }}
                  >
                    <IconGlobe size={15} />
                    <span className="new-session-bot-info">
                      <span className="new-session-bot-name">新建浏览器标签页</span>
                      <span className="new-session-bot-role">打开新标签或导入 Chrome / Edge 数据</span>
                    </span>
                    <IconChevronRight size={13} />
                  </button>
                </div>
              </div>
              {terminalBridgeAvailable && (
                <div className="new-session-section new-session-terminal">
                  <div className="new-session-section-head">
                    <span className="new-session-section-title">新建终端</span>
                    <span className="new-session-section-sub">
                      {canCreateTerminal
                        ? `默认 ${shellNames[terminalPrefs.value.shell]}`
                        : terminalUnavailableHint}
                    </span>
                  </div>
                  <div className="new-session-shell-list" role="group" aria-label="选择 Shell 新建终端">
                    {terminalShellChoices.map(({ shell, available }) => {
                      const isDefault = shell === terminalPrefs.value.shell;
                      const disabled = !canCreateTerminal || !available;
                      const title = !canCreateTerminal
                        ? terminalUnavailableHint
                        : !available
                          ? `未检测到 ${shellNames[shell]}`
                          : `在当前会话目录新建 ${shellNames[shell]} 终端${isDefault ? "（默认）" : ""}`;
                      return (
                        <button
                          key={shell}
                          type="button"
                          className={`new-session-shell-btn${isDefault ? " is-default" : ""}`}
                          data-shell={shell}
                          disabled={disabled}
                          title={title}
                          aria-label={`新建 ${shellNames[shell]} 终端`}
                          onClick={() => createTerminalFromMenu(shell)}
                        >
                          <ShellBrandIcon shell={shell} size={15} />
                          <span className="new-session-shell-name">{shellNames[shell]}</span>
                        </button>
                      );
                    })}
                    {remote.ready && <button className="new-session-shell-btn" type="button"
                      onClick={() => { setShowNewSessionMenu(false); openSettings("hosts"); }}
                      title="管理 SSH 主机或打开远程终端">
                      <IconGlobe size={15} /><span className="new-session-shell-name">SSH</span>
                    </button>}
                  </div>
                </div>
              )}
              <div className="new-session-section new-session-chat">
                <div className="new-session-section-head">
                  <span className="new-session-section-title">新建会话</span>
                  <span className="new-session-section-sub">
                    {projectSessionChannel ? "沿用当前项目与工作目录" : "选择智能体开启独立对话"}
                  </span>
                </div>
                {projectSessionChannel ? (
                  <div className="new-session-bot-list">
                    <div className="new-session-bot-row">
                      <button
                        type="button"
                        className="new-session-bot-main new-session-project-main"
                        title="选择 Bot、引擎与工作目录"
                        onClick={() => {
                          setShowNewSessionMenu(false);
                          setWorkspaceTarget({ kind: "channel", channel: projectSessionChannel, current: true });
                        }}
                      >
                        <IconFolder size={15} />
                        <span className="new-session-bot-info">
                          <span className="new-session-bot-name">
                            {projectSessionChannel.worktreeBranch ? "在当前 Worktree 新建会话" : "在当前项目新建会话"}
                          </span>
                          <span className="new-session-bot-role">选择 Bot、引擎与工作目录</span>
                        </span>
                        <IconChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                ) : enabledBots.length === 0 ? (
                  <div className="new-session-popover-empty">
                    <span>暂无可用智能体</span>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={() => {
                        setShowNewSessionMenu(false);
                        setShowCreateBot(true);
                      }}
                    >
                      <IconPlus size={13} /> 创建新 Bot
                    </button>
                  </div>
                ) : (
                  <div className="new-session-bot-list">
                    {enabledBots.map((bot) => {
                      const defaultRt = sessionRuntimes.find(rt => rt.type === bot.runtimeType) ?? sessionRuntimes[0];
                      return (
                        <div key={bot.id} className="new-session-bot-row">
                          <button
                            type="button"
                            className="new-session-bot-main"
                            disabled={creatingSession || !defaultRt}
                            title={defaultRt ? `使用 ${defaultRt.label} 为 ${bot.name} 新建会话` : "未检测到可用 Agent"}
                            onClick={() => defaultRt && void createSession(bot.id, defaultRt.type)}
                          >
                            <BotAvatar value={bot.avatar} size="sm" />
                            <div className="new-session-bot-info">
                              <span className="new-session-bot-name">{bot.name}</span>
                              <span className="new-session-bot-role">{bot.role}</span>
                            </div>
                          </button>
                          <div className="new-session-rt-pills" role="group" aria-label={`为 ${bot.name} 选择引擎`}>
                            {sessionRuntimes.map(rt => (
                              <button key={rt.type} type="button"
                                className={`new-session-rt-btn ${rt === defaultRt ? "is-default" : ""}`}
                                disabled={creatingSession}
                                title={`使用 ${rt.label} 为 ${bot.name} 新建会话`}
                                onClick={() => void createSession(bot.id, rt.type)}>
                                <RuntimeBrandIcon type={rt.type} size={14} />
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="new-session-popover-foot">
                <button
                  type="button"
                  className="new-session-foot-btn"
                  onClick={() => {
                    setShowNewSessionMenu(false);
                    setShowCreateBot(true);
                  }}
                >
                  <IconPlus size={12} /> 新建智能体 (Bot)
                </button>
              </div>
            </div>
          )}
        </div>
        </div>
        <div className={`topbar-right${inspectorVisible ? " inspector-open" : ""}`}>
        {host && (child || visibleChatId) && <button className="chrome-button session-window-action"
          aria-label={child ? "收回主窗口" : "弹出会话"} title={child ? "收回主窗口" : "弹出会话"}
          disabled={sessionWindow.moving} onClick={() => void sessionWindow.move()}>
          {child ? <IconRotateCcw size={16} /> : <IconMaximize size={16} />}
        </button>}
        {floating.available && <button className="chrome-button" aria-label="浮动终端" aria-expanded={!!floating.active}
          title={`浮动终端${terminalPrefs.value.key ? ` (Ctrl + Alt + ${terminalPrefs.value.key})` : ""}`} onClick={floating.toggle}><IconExternalLink size={16} /></button>}
        {(terminals.available || toolOutputs.localTabs.length > 0) && <button className="chrome-button term-topbar-btn" aria-label="切换终端" title="切换终端 (Ctrl + `)" aria-expanded={Boolean(terminals.active || toolOutputs.active)}
          data-unread={terminalTopbarSummary.unread}
          onClick={() => {
            if (toolOutputs.active) {
              toolOutputs.select("");
            } else if (terminals.active) {
              terminals.select("");
            } else if (terminals.local.length > 0 || terminals.available) {
              terminals.toggle();
            } else if (toolOutputs.localTabs.length > 0) {
              toolOutputs.select(toolOutputs.localTabs[toolOutputs.localTabs.length - 1].key);
            }
          }}><IconTerminal size={17} />{terminalTopbarTone && <span className={`term-topbar-badge term-status-dot ${terminalTopbarTone}`} aria-hidden="true" />}</button>}
        {visibleChatId && <button type="button" className="chrome-button" aria-label="旁聊" title="旁聊"
          aria-expanded={sideVisible} onClick={() => setSideSource(sideVisible ? undefined : { parent: visibleChatId })}>
          <IconChat size={16} />
        </button>}
        {!showSettings && workspaceView === "chat" && (
          <button
            className="chrome-button inspector-toggle"
            onClick={() => { if (sideVisible) { setSideSource(undefined); setShowInspector(true); } else setShowInspector(v => !v); }}
            aria-label="切换右侧检查器"
            aria-expanded={showInspector && !sideVisible}
            title="切换右侧检查器"
          >
            <IconSidebarRight size={16} />
          </button>
        )}
        </div>
      </header>

      {/* 2. Middle 4-Column Body */}
      <div className="workspace-body">
        {/* Far-Left Activity Rail */}
        <nav className="rail">
          <div className="rail-top">
            <button
              className={`rail-btn ${!showSettings && workspaceView === "chat" ? "active" : ""}`}
              title="对话工作台"
              onClick={() => {
                closeSettings();
                setWorkspaceView("chat");
                setShowSidebar(true);
              }}
            >
              <IconBot size={17} />
            </button>
            <button
              className={`rail-btn ${!showSettings && workspaceView === "items" ? "active" : ""}`}
              title="工作事项看板"
              onClick={() => {
                closeSettings();
                setWorkspaceView((v) => (v === "items" ? "chat" : "items"));
              }}
            >
              <IconCheckSquare size={16} />
            </button>
            <button
              className={`rail-btn ${!showSettings && workspaceView === "automations" ? "active" : ""}`}
              title="自动化与定时巡检"
              onClick={() => {
                closeSettings();
                setWorkspaceView((v) => (v === "automations" ? "chat" : "automations"));
              }}
            >
              <IconZap size={16} />
            </button>
            <button
              className={`rail-btn ${!showSettings && workspaceView === "skills" ? "active" : ""}`}
              title="本机技能库（Skills）"
              onClick={() => {
                closeSettings();
                setWorkspaceView((v) => (v === "skills" ? "chat" : "skills"));
              }}
            >
              <IconSparkles size={16} />
            </button>
            <button
              ref={bellBtnRef}
              type="button"
              className={`rail-btn ${showNotifications ? "active" : ""}`}
              title={`通知 (${totalUnreadNotifications})`}
              aria-label={`通知 (${totalUnreadNotifications})`}
              aria-expanded={showNotifications}
              onClick={() => setShowNotifications((v) => !v)}
            >
              <IconBell size={16} />
              {totalUnreadNotifications > 0 ? (
                <span className="rail-badge is-count">
                  {totalUnreadNotifications > 99 ? "99+" : totalUnreadNotifications}
                </span>
              ) : pendingActionableList.length > 0 ? (
                <span className="rail-badge" />
              ) : null}
            </button>
          </div>
          <div className="rail-bottom">
            <div className="user-menu-anchor" ref={userMenuRef}>
              <button
                type="button"
                className={`user-badge user-badge-btn ${showUserMenu || showSettings ? "open" : ""}`}
                title="haoAgent 菜单（设置 / GitHub / X / 重启）"
                aria-expanded={showUserMenu}
                aria-haspopup="menu"
                onClick={() => setShowUserMenu((v) => !v)}
              >
                H
              </button>
              {showUserMenu && (
                <div className="user-menu-popover" role="menu" aria-label="haoAgent 快捷菜单">
                  <div className="user-menu-header">
                    <span className="user-badge user-menu-avatar">H</span>
                    <div className="user-menu-brand">
                      <strong>haoAgent</strong>
                    </div>
                    {systemInfo?.version && (
                      <span className="user-menu-version">v{systemInfo.version}</span>
                    )}
                  </div>
                  <div className="user-menu-sep" />
                  <div className="user-menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="user-menu-item"
                      onClick={() => {
                        setShowUserMenu(false);
                        openSettings();
                      }}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconSettings size={15} />
                      </span>
                      <span className="user-menu-item-text">设置</span>
                    </button>
                  </div>
                  <div className="user-menu-sep" />
                  <div className="user-menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="user-menu-item"
                      onClick={() => {
                        setShowUserMenu(false);
                        setFeedback({
                          title: "",
                          body: `### 复现步骤\n\n\n### 实际结果\n\n\n### 预期结果\n\n${systemInfo?.version ? `\nhaoAgent ${systemInfo.version}` : ""}`,
                        });
                      }}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconChat size={14.5} />
                      </span>
                      <span className="user-menu-item-text">发送反馈</span>
                    </button>
                    <a
                      role="menuitem"
                      className="user-menu-item"
                      href={GITHUB_PROJECT_URL}
                      target="_blank"
                      rel="noreferrer"
                      title="programme-prince/haoAgent"
                      onClick={() => setShowUserMenu(false)}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconGithub size={14.5} />
                      </span>
                      <span className="user-menu-item-text">GitHub</span>
                      <IconExternalLink size={12.5} className="user-menu-ext" />
                    </a>
                    <a
                      role="menuitem"
                      className="user-menu-item"
                      href={X_PROFILE_URL}
                      target="_blank"
                      rel="noreferrer"
                      title="@Haooah2003"
                      onClick={() => setShowUserMenu(false)}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconXSocial size={13} />
                      </span>
                      <span className="user-menu-item-text">X</span>
                      <IconExternalLink size={12.5} className="user-menu-ext" />
                    </a>
                  </div>
                  <div className="user-menu-sep" />
                  <div className="user-menu-group">
                    <button
                      type="button"
                      role="menuitem"
                      className="user-menu-item"
                      disabled={checkingCliUpdates}
                      onClick={() => void handleCheckCliUpdates()}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        {checkingCliUpdates ? (
                          <IconRefresh size={14} className="cli-update-spin" />
                        ) : (
                          <IconImport size={14} />
                        )}
                      </span>
                      <span className="user-menu-item-text">
                        {checkingCliUpdates ? "正在检查更新…" : "检查更新"}
                      </span>
                      {!checkingCliUpdates && updatableRuntimes.length > 0 && (
                        <span className="user-menu-badge">{updatableRuntimes.length}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="user-menu-item"
                      onClick={() => void handleRelaunch()}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconRefresh size={14} />
                      </span>
                      <span className="user-menu-item-text">重启 haoAgent</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </nav>

        <div
          ref={workbenchStageRef}
          className={`workspace-stage ${workbenchFxActive ? "bgfx-workbench-on" : ""} ${fileTranslucentActive && workbenchFxActive ? "bgfx-file-translucent" : ""}`}
        >
          {workbenchFxActive && (
            <BackgroundFxLayer
              prefs={bgfxPrefs}
              stageRef={workbenchStageRef}
              variant="workbench"
              busy={!!activeChannel?.session?.busy}
              avoidElementRef={canvasRef}
              avoidActive={fileAvoidActive}
            />
          )}

        {/* Left Sidebar */}
        {!child && showSidebar && (
          <aside className="sidebar">
            <PanelResizeHandle side="left" onResize={setLeftPanelWidth} />
            <div className="sidebar-search-bar" role="search">
              <IconSearch size={15} />
              <input
                ref={sidebarSearchRef}
                aria-label="搜索会话、Bot、消息内容，或在开头输入 > 打开命令面板"
                placeholder={t("sidebar.searchPlaceholder", "搜索会话、消息或 > 命令")}
                title="输入即实时搜索会话与消息内容；Enter 打开筛选弹窗 (Ctrl+Shift+F)；以 > 开头打开命令面板"
                maxLength={128}
                value={searchQuery}
                onChange={e => {
                  const value = e.target.value;
                  if (value.startsWith(">")) {
                    if (document.querySelector('[aria-modal="true"]')) return;
                    setSearchQuery("");
                    setPaletteQuery(value.slice(1).trimStart());
                    palette.show();
                    return;
                  }
                  setSearchQuery(value);
                }}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape") { setSearchQuery(""); e.currentTarget.blur(); return; }
                  if (e.key === "Enter" && searchQuery.trim()) {
                    e.preventDefault();
                    setSearchText(searchQuery.trim());
                    setSearchScope("");
                  }
                }}
              />
              {searchQuery
                ? <button type="button" className="sidebar-search-clear" aria-label={t("sidebar.clearSearch", "清空搜索")}
                    onClick={() => { setSearchQuery(""); sidebarSearchRef.current?.focus(); }}><IconClose size={12} /></button>
                : <kbd className="sidebar-search-kbd" title={`命令面板 (Ctrl+Shift+${palette.shortcut})`} aria-hidden="true">Ctrl ⇧ {palette.shortcut}</kbd>}
            </div>
            <div className="sidebar-scroll" ref={bindSidebarScroll} onScroll={() => setSidebarContextMenu(null)}>
              {q && (
                <SidebarMessageSearch
                  query={searchQuery}
                  channels={channelMap}
                  projects={projects}
                  bots={botMap}
                  onOpenHit={(channelId, messageId) => void jumpToMessage(channelId, messageId)}
                  onOpenAll={() => {
                    setSearchText(searchQuery.trim());
                    setSearchScope("");
                  }}
                />
              )}
              <SessionGroups {...groupProps} activeId={activeChannelId} onOpen={jumpToSession} query={q} />
              <div className="sec-header">
                <button type="button" className="sec-toggle" aria-expanded={botsOpen || !!q} onClick={() => setBotsOpen(v => !v)}>
                  <IconChevronRight size={12} className={`disclosure-chevron ${botsOpen || q ? "open" : ""}`} />
                  <span>{t("sidebar.bots", "Bots")}</span>
                </button>
                <BotActions hidePaused={hidePaused} togglePaused={() => setHidePaused(!hidePaused)} sorted={sortBots} toggleSort={() => setSortBots(!sortBots)}
                  collapsed={botsCollapsed} toggleAll={() => setCollapsedBotIds(prev => ({ ...prev, ...Object.fromEntries(filteredBots.map(b => [b.id, !botsCollapsed])) }))}
                  addBot={() => setShowCreateBot(true)} addGroup={() => setShowCreateGroup(true)} />
              </div>
              <Collapsible open={botsOpen || !!q} className="sec-collapsible">
                <div className="sec-list">
                  {filteredGroups.map((ch) => {
                      const isActive = activeChannelId === ch.id;
                      const isRenamingGroup =
                        inlineRename?.kind === "channel" && inlineRename.id === ch.id;
                      const isGroupContextOpen =
                        sidebarContextMenu?.target.kind === "group" &&
                        sidebarContextMenu.target.channel.id === ch.id;
                      const memberBots = ch.memberBotIds.map(
                        (id) => botMap.get(id) ?? { id, name: id }
                      );
                      const groupAvatar = memberBots.length >= 2 ? (
                        <span className="sidebar-group-stack" aria-hidden="true">
                          <BotAvatar value={botMap.get(ch.memberBotIds[1])?.avatar} size="xs" />
                          <BotAvatar value={botMap.get(ch.memberBotIds[0])?.avatar} size="xs" />
                        </span>
                      ) : <GroupAvatar members={memberBots} size="md" />;
                      if (isRenamingGroup) {
                        return (
                          <div
                            key={ch.id}
                            className={`bot-row group-card ${isActive ? "active" : ""} is-renaming`}
                          >
                            {groupAvatar}
                            <div className="bot-row-info">
                              <div className="bot-row-top">
                                <InlineRenameInput
                                  initialValue={ch.name}
                                  ariaLabel={`重命名群聊 ${ch.name}`}
                                  disabled={renameSaving}
                                  onCommit={(next) => void handleCommitInlineRename(inlineRename, next)}
                                  onCancel={() => setInlineRename(null)}
                                />
                              </div>
                              <div className="bot-row-sub">
                                {memberBots.map((m) => m.name || m.id).join(", ")}
                              </div>
                            </div>
                          </div>
                        );
                      }
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          className={`bot-row group-card ${isActive ? "active" : ""} ${isGroupContextOpen ? "context-open" : ""} ${deletingChannelIds[ch.id] ? "is-deleting" : ""}`}
                          onClick={() => openChannelTab(ch.id)}
                          onContextMenu={(e) =>
                            openSidebarContextMenu(e, { kind: "group", channel: ch })
                          }
                        >
                          {groupAvatar}
                          <div className="bot-row-info">
                            <div className="bot-row-top">
                              <span className="bot-row-name">{ch.name}</span>
                              {ch.pinnedAt && <IconPin size={11} className="sidebar-pin-indicator" />}
                            </div>
                            <div className="bot-row-sub">
                              {memberBots.map((m) => m.name || m.id).join(", ")}
                            </div>
                          </div>
                          {attentionChannelSet.has(ch.id) ? (
                            <span className="session-attention-dot" title="等待审批或确认" />
                          ) : ch.busy ? (
                            <span className="activity-spinner" title="运行中" aria-label="运行中" />
                          ) : finishedChannels.has(ch.id) ? (
                            <span className="session-unread-dot" title="有新的任务结果" />
                          ) : (channelUnreadMap[ch.id] ?? 0) > 0 ? (
                            <span className="session-unread-dot" title="有未读通知" />
                          ) : null}
                        </button>
                      );
                    })}
                  {filteredBots.length === 0 ? (
                    !filteredGroups.length && <div className="sidebar-quiet">{bots.length ? t("sidebar.noMatchingBots", "无匹配 Bot 或群聊") : t("sidebar.noBots", "暂无 Bot")}</div>
                  ) : (
                    filteredBots.map((bot) => {
                      const dmId = `ch_dm_${bot.id}`;
                      const dmChannel = channelMap.get(dmId) ?? null;
                      const sessions = dmChannels.filter(
                        (channel) => channel.id !== dmId && channel.memberBotIds[0] === bot.id
                      );
                      const totalSessionsCount = sessions.length + (dmChannel ? 1 : 0);
                      const botDirectMatch =
                        !q ||
                        bot.name.toLowerCase().includes(q) ||
                        bot.role.toLowerCase().includes(q);
                      const matchingSessions =
                        q && !botDirectMatch
                          ? sessions.filter((s) => s.name.toLowerCase().includes(q))
                          : sessions;
                      const matched = new Set(matchingSessions.map((c) => c.id));
                      const children = new Map<string, ChannelRecord[]>();
                      for (const child of sessions) {
                        const parentId = child.session?.parentSessionId;
                        if (parentId && (matched.has(child.id) || matched.has(parentId))) {
                          const siblings = children.get(parentId) ?? [];
                          siblings.push(child);
                          children.set(parentId, siblings);
                        }
                      }
                      const dmChildren = children.get(dmId) ?? [];
                      const showDmRoot =
                        sessions.length > 0 &&
                        Boolean(dmChannel) &&
                        (!q ||
                          botDirectMatch ||
                          dmChildren.length > 0 ||
                          Boolean(dmChannel?.name.toLowerCase().includes(q)) ||
                          "默认主会话".includes(q));
                      const primaryRoots = [
                        ...(showDmRoot && dmChannel ? [dmChannel] : []),
                        ...sessions.filter(
                          (c) => c.session?.primary && (matched.has(c.id) || children.has(c.id))
                        ),
                      ].sort((a, b) => {
                        if (q) return 0;
                        const ap = a.pinnedAt ? 1 : 0;
                        const bp = b.pinnedAt ? 1 : 0;
                        if (ap !== bp) return bp - ap;
                        if (a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
                          return b.pinnedAt.localeCompare(a.pinnedAt);
                        }
                        return 0;
                      });
                      const orphanDmChildren = !showDmRoot && !dmChannel ? dmChildren : [];
                      const showAllSessions = Boolean(q || expandedSessionLists[bot.id]);
                      const {
                        visiblePrimaryRoots,
                        visibleOrphanDmChildren,
                        hiddenSessionCount,
                        sessionListCanToggle,
                      } = sliceVisibleBotSessions({
                        primaryRoots,
                        orphanDmChildren,
                        showAll: showAllSessions,
                        queryActive: Boolean(q),
                      });
                      const isCollapsed = Boolean(collapsedBotIds[bot.id]) && !q;
                      const hasVisibleSessions =
                        visiblePrimaryRoots.length > 0 || visibleOrphanDmChildren.length > 0;
                      const isActive = activeChannelId === dmId;
                      const hasActiveSubSession = sessions.some((s) => s.id === activeChannelId);
                      const hasAnyActiveSession = isActive || hasActiveSubSession;
                      const hasBusySubSession = sessions.some((s) => s.session?.busy);
                      const isContextOpen =
                        sidebarContextMenu?.target.kind === "bot" &&
                        sidebarContextMenu.target.bot.id === bot.id;

                      const renderSessionRow = (
                        channel: ChannelRecord,
                        opts?: {
                          isHome?: boolean;
                          nested?: boolean;
                          childCount?: number;
                          isRootCollapsed?: boolean;
                          hasActiveDescendant?: boolean;
                          childBusyCount?: number;
                          childAttentionCount?: number;
                          onToggleRoot?: () => void;
                        }
                      ) => {
                        const isPrimary = Boolean(opts?.isHome || channel.session?.primary);
                        const displayName =
                          opts?.isHome && channel.name.trim() === bot.name.trim()
                            ? "默认主会话"
                            : channel.name;
                        const sessionContextOpen =
                          sidebarContextMenu?.target.kind === "session" &&
                          sidebarContextMenu.target.channel.id === channel.id;
                        const sessionRtLabel =
                          (channel.session?.runtimeType &&
                            RUNTIME_SHORT_LABELS[channel.session.runtimeType]) ||
                          "";
                        const progress = channel.session?.taskProgress;
                        const stateLabel =
                          progress?.state === "done"
                            ? "已完成"
                            : progress?.state === "error"
                              ? "失败"
                              : progress?.state === "cancelled"
                                ? "已中断"
                                : "运行中";
                        const progressLabel = progress
                          ? `${stateLabel} · ${progress.activity} · ${new Date(progress.updatedAt).toLocaleTimeString()}`
                          : "";
                        const sessionTooltip = [
                          opts?.isHome ? "默认主会话" : isPrimary ? "主会话" : "分会话",
                          progressLabel,
                          displayName,
                          channel.workspaceRoot,
                          sessionRtLabel ? `引擎: ${sessionRtLabel}` : "",
                          channel.session?.model ? `模型: ${channel.session.model}` : "",
                          channel.session?.reasoningEffort
                            ? `推理: ${channel.session.reasoningEffort}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");

                        const isRenamingSession =
                          inlineRename?.kind === "channel" && inlineRename.id === channel.id;
                        const hasRuntimeLogo = Boolean(
                          channel.session?.runtimeType && channel.session.runtimeType !== "mock",
                        );
                        const isBusySession = Boolean(channel.session?.busy);
                        return (
                          <div
                            key={channel.id}
                            role={isRenamingSession ? undefined : "button"}
                            tabIndex={isRenamingSession ? undefined : 0}
                            className={`bot-session-row ${isPrimary ? "is-primary" : "is-sub"} ${opts?.nested ? "is-nested" : ""} ${channel.id === activeChannelId ? "active" : ""} ${channel.session?.busy ? "is-busy" : ""} ${opts?.hasActiveDescendant && opts?.isRootCollapsed ? "has-active-child" : ""} ${sessionContextOpen ? "context-open" : ""} ${deletingChannelIds[channel.id] ? "is-deleting" : ""} ${isRenamingSession ? "is-renaming" : ""}`}
                            aria-pressed={isRenamingSession ? undefined : channel.id === activeChannelId}
                            title={isRenamingSession ? undefined : sessionTooltip}
                            onClick={isRenamingSession ? undefined : () => openChannelTab(channel.id)}
                            onKeyDown={
                              isRenamingSession
                                ? undefined
                                : (e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      openChannelTab(channel.id);
                                    }
                                  }
                            }
                            onContextMenu={(e) =>
                              openSidebarContextMenu(e, {
                                kind: "session",
                                channel,
                                bot,
                              })
                            }
                          >
                            {opts?.isHome || !isPrimary ? (
                              <span
                                className={`session-type-icon ${isPrimary ? "primary" : "sub"}`}
                                aria-hidden="true"
                              >
                                {opts?.isHome ? (
                                  <IconHome size={13.5} />
                                ) : (
                                  <IconSubSession size={13} />
                                )}
                              </span>
                            ) : null}
                            <span className="bot-session-name">
                              {isRenamingSession ? (
                                <InlineRenameInput
                                  initialValue={channel.name}
                                  ariaLabel={`重命名会话 ${channel.name}`}
                                  disabled={renameSaving}
                                  onCommit={(next) => void handleCommitInlineRename(inlineRename, next)}
                                  onCancel={() => setInlineRename(null)}
                                />
                              ) : (
                                <span className="bot-session-title">
                                  {channel.pinnedAt && <IconPin size={11} className="sidebar-pin-indicator" />}{" "}
                                  {channel.worktreeBranch && `${channel.worktreeBranch} · `}{displayName}
                                </span>
                              )}
                              {!isRenamingSession && progressLabel && (
                                <small className="task-activity">{progressLabel}</small>
                              )}
                              {!isRenamingSession && !!channel.session?.pendingTasks && (
                                <small className="task-activity">
                                  分会话 · {channel.session.finishedPendingTasks ?? 0}/{channel.session.pendingTasks} 已结束
                                </small>
                              )}
                            </span>
                            {!isRenamingSession && (
                            <div
                              className="bot-session-meta"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {opts?.childCount && opts.childCount > 0 && !q && opts.onToggleRoot ? (
                                <button
                                  type="button"
                                  className={`bot-session-count is-toggle ${!opts.isRootCollapsed ? "is-open" : ""} ${opts.hasActiveDescendant ? "has-active" : ""} ${(opts.childAttentionCount ?? 0) > 0 ? "has-attention" : (opts.childBusyCount ?? 0) > 0 ? "has-busy" : ""}`}
                                  aria-expanded={!opts.isRootCollapsed}
                                  aria-label={`${opts.isRootCollapsed ? "展开" : "收起"}「${displayName}」的 ${opts.childCount} 个分会话`}
                                  title={formatSubsessionToggleTitle({
                                    count: opts.childCount,
                                    isOpen: !opts.isRootCollapsed,
                                    busyCount: opts.childBusyCount ?? 0,
                                    attentionCount: opts.childAttentionCount ?? 0,
                                  })}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    opts.onToggleRoot!();
                                  }}
                                  onKeyDown={(e) => e.stopPropagation()}
                                >
                                  {((opts.childAttentionCount ?? 0) > 0 || (opts.childBusyCount ?? 0) > 0) && (
                                    <span
                                      className={`bot-session-count-dot ${(opts.childAttentionCount ?? 0) > 0 ? "attention" : "busy"}`}
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span>{opts.childCount}</span>
                                </button>
                              ) : null}
                              {attentionChannelSet.has(channel.id) ? (
                                <span className="session-attention-dot" title="等待审批或确认" />
                              ) : isBusySession ? (
                                !hasRuntimeLogo ? (
                                  <span className="activity-spinner" title="运行中" aria-label="运行中" />
                                ) : null
                              ) : finishedChannels.has(channel.id) ? (
                                <span className="session-unread-dot" title="有新的任务结果" />
                              ) : (channelUnreadMap[channel.id] ?? 0) > 0 ? (
                                <span className="session-unread-dot" title="有未读通知" />
                              ) : null}
                              {hasRuntimeLogo && channel.session?.runtimeType && (
                                  <span
                                    className={`session-rt-logo ${
                                      channel.session.runtimeType === "claude-sdk"
                                        ? "claude"
                                        : channel.session.runtimeType === "codex-app"
                                          ? "codex"
                                          : ""
                                    }`}
                                    title={`${RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType}${isBusySession ? " · 运行中" : ""}`}
                                    aria-label={`${RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType}${isBusySession ? " · 运行中" : ""}`}
                                  >
                                    <RuntimeBrandIcon type={channel.session.runtimeType} size={13} />
                                  </span>
                                )}
                            </div>
                            )}
                          </div>
                        );
                      };

                      const targetBotSessionId = resolveBotClickSessionId({
                        botId: bot.id,
                        channels: dmChannels,
                        lastPrimarySessionByBot,
                      });
                      const recent = sessions[0] && (!dmChannel || sessions[0].updatedAt > dmChannel.updatedAt) ? sessions[0] : dmChannel;
                      const openBot = async () => {
                        if (channelMap.has(targetBotSessionId)) return openChannelTab(targetBotSessionId);
                        try {
                          const { channel } = await api.ensureBotHome(bot.id);
                          recordChannelUpsert(channel);
                          setChannels(prev => [channel, ...prev.filter(c => c.id !== channel.id)]);
                          openChannelTab(channel.id);
                        } catch (error) {
                          showToastMsg(error instanceof Error ? error.message : "无法打开主会话");
                        }
                      };

                      const isRenamingBot =
                        inlineRename?.kind === "bot" && inlineRename.id === bot.id;
                      const canDragBot = !bot.isMaster && !sortBots && !isRenamingBot && !q && bots.filter(b => !b.isMaster).length > 1;
                      const isDraggingThisBot = draggingBotId === bot.id;
                      const botDropPos = botDragOver?.id === bot.id && draggingBotId && draggingBotId !== bot.id ? botDragOver.pos : null;

                      return (
                        <div
                          key={bot.id}
                          className={`bot-session-list ${isCollapsed ? "collapsed" : ""} ${!bot.enabled ? "paused" : ""} ${isDraggingThisBot ? "is-dragging" : ""} ${botDropPos === "before" ? "drag-over-before" : ""} ${botDropPos === "after" ? "drag-over-after" : ""}`}
                          onDragOver={(e) => {
                            if (!draggingBotId || bot.isMaster || sortBots || draggingBotId === bot.id) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = "move";
                            const rect = e.currentTarget.getBoundingClientRect();
                            const pos = e.clientY - rect.top < Math.min(rect.height / 2, 26) ? "before" : "after";
                            setBotDragOver((prev) => (prev?.id === bot.id && prev.pos === pos ? prev : { id: bot.id, pos }));
                          }}
                          onDragLeave={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                              setBotDragOver((prev) => (prev?.id === bot.id ? null : prev));
                            }
                          }}
                          onDrop={(e) => {
                            if (!draggingBotId || bot.isMaster || sortBots) return;
                            e.preventDefault();
                            const pos = botDragOver?.id === bot.id ? botDragOver.pos : "after";
                            const sourceId = draggingBotId;
                            setDraggingBotId(null);
                            setBotDragOver(null);
                            const movableIds = bots.filter((b) => !b.isMaster).map((b) => b.id);
                            const nextOrder = computeMovedIds(movableIds, sourceId, bot.id, pos);
                            if (nextOrder) void handleSetBotsOrder(nextOrder);
                          }}
                        >
                          <div
                            role={isRenamingBot ? undefined : "button"}
                            tabIndex={isRenamingBot ? undefined : 0}
                            draggable={canDragBot}
                            onDragStart={(e) => {
                              if (!canDragBot) {
                                e.preventDefault();
                                return;
                              }
                              setSidebarContextMenu(null);
                              setDraggingBotId(bot.id);
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("application/x-haoagent-bot-id", bot.id);
                              e.dataTransfer.setData("text/plain", bot.name);
                            }}
                            onDragEnd={() => {
                              setDraggingBotId(null);
                              setBotDragOver(null);
                            }}
                            className={`bot-row bot-card ${canDragBot ? "is-draggable" : ""} ${isActive && (!showDmRoot || isCollapsed) ? "active" : ""} ${hasAnyActiveSession && isCollapsed && !(isActive && !showDmRoot) ? "has-active-child" : ""} ${isContextOpen ? "context-open" : ""} ${isRenamingBot ? "is-renaming" : ""}`}
                            onClick={isRenamingBot ? undefined : () => void openBot()}
                            onKeyDown={
                              isRenamingBot
                                ? undefined
                                : (e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                      e.preventDefault();
                                      void openBot();
                                    }
                                  }
                            }
                            onContextMenu={(e) =>
                              openSidebarContextMenu(e, {
                                kind: "bot",
                                bot,
                                primary: dmChannel ?? channelMap.get(targetBotSessionId),
                                sessionsCount: sessions.length > 0 ? totalSessionsCount : 0,
                                collapsed: isCollapsed,
                              })
                            }
                          >
                            {sessions.length > 0 ? (
                              <button
                                type="button"
                                className={`bot-disclosure ${isCollapsed ? "is-collapsed" : "is-expanded"} ${hasAnyActiveSession && isCollapsed ? "has-active" : ""}`}
                                aria-label={
                                  isCollapsed
                                    ? `展开 ${bot.name} 的 ${totalSessionsCount} 个会话`
                                    : `收起 ${bot.name} 的会话`
                                }
                                title={
                                  isCollapsed
                                    ? `展开会话 (${totalSessionsCount})`
                                    : `收起会话 (${totalSessionsCount})`
                                }
                                aria-expanded={!isCollapsed}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleBotCollapsed(bot.id);
                                }}
                                onKeyDown={(e) => e.stopPropagation()}
                              >
                                <IconChevronRight
                                  size={12}
                                  className={`disclosure-chevron ${!isCollapsed ? "open" : ""}`}
                                />
                              </button>
                            ) : (
                              <span className="bot-disclosure-spacer" aria-hidden="true" />
                            )}
                            <div className="bot-avatar-wrap">
                              <BotAvatar value={bot.avatar} />
                              {!showDmRoot && finishedChannels.has(dmId) ? (
                                <span className="bot-avatar-status session-unread-dot" title="有新的任务结果" />
                              ) : null}
                            </div>
                            <div className="bot-row-info">
                              <div className="bot-row-top">
                                {isRenamingBot ? (
                                  <InlineRenameInput
                                    initialValue={bot.name}
                                    ariaLabel={`重命名 Bot ${bot.name}`}
                                    disabled={renameSaving}
                                    onCommit={(next) => void handleCommitInlineRename(inlineRename, next)}
                                    onCancel={() => setInlineRename(null)}
                                  />
                                ) : (
                                  <>
                                    <span className="bot-row-name">{bot.name}</span>
                                    {!bot.enabled ? (
                                      <span className="bot-state-pill paused">已暂停</span>
                                    ) : bot.status === "busy" || (isCollapsed && hasBusySubSession) ? (
                                      <span className="bot-state-pill busy">运行中</span>
                                    ) : null}
                                  </>
                                )}
                              </div>
                              <div className="bot-row-sub">{recent && recent.id !== dmId ? recent.name : bot.role}</div>
                            </div>
                            {!isRenamingBot && (
                            <div className="bot-row-controls">
                              {recent && <time dateTime={recent.updatedAt} title={formatMessageTimestamp(recent.updatedAt)}>{sidebarTime(recent.updatedAt)}</time>}
                              {sessions.length > 0 && isCollapsed && (
                                <span
                                  className={`bot-session-count ${hasAnyActiveSession ? "has-active" : ""}`}
                                  aria-hidden="true"
                                >
                                  {totalSessionsCount}
                                </span>
                              )}
                            </div>
                            )}
                          </div>

                          {hasVisibleSessions && (
                            <Collapsible
                              open={!isCollapsed}
                              className="bot-sessions-collapse"
                            >
                              <div className="bot-sessions-tree">
                                {visiblePrimaryRoots.map((root) => {
                                  const isHome = root.id === dmId;
                                  const allRootChildren = children.get(root.id) ?? [];
                                  const rootChildren = allRootChildren;
                                  const subState = resolveRootSubsessionState({
                                    rootId: root.id,
                                    descendants: rootChildren,
                                    activeChannelId,
                                    attention: attentionChannelSet,
                                    queryActive: Boolean(q),
                                    manualOverride: subsessionOverrides[root.id],
                                  });
                                  const isRootCollapsed = !subState.isOpen;
                                  return (
                                    <div key={root.id} className="session-root-group">
                                      {renderSessionRow(root, {
                                        isHome,
                                        childCount: allRootChildren.length,
                                        isRootCollapsed,
                                        hasActiveDescendant: subState.hasActiveDescendant,
                                        childBusyCount: subState.busyCount,
                                        childAttentionCount: subState.attentionCount,
                                        onToggleRoot: () =>
                                          setSubsessionOverrides((prev) => ({
                                            ...prev,
                                            [root.id]: !subState.isOpen,
                                          })),
                                      })}
                                      {rootChildren.length > 0 && (
                                        <Collapsible
                                          open={subState.isOpen}
                                          className="session-children-collapse"
                                        >
                                          <SubsessionLogoStrip
                                            sessions={rootChildren}
                                            activeId={activeChannelId}
                                            attention={attentionChannelSet}
                                            onOpen={openChannelTab}
                                            onMenu={(e, channel) =>
                                              openSidebarContextMenu(e, {
                                                kind: "session",
                                                channel,
                                                bot,
                                              })
                                            }
                                            className="bot-subsession-strip"
                                          />
                                        </Collapsible>
                                      )}
                                    </div>
                                  );
                                })}
                                {visibleOrphanDmChildren.map((channel) => renderSessionRow(channel))}
                              </div>
                            </Collapsible>
                          )}
                          {sessionListCanToggle && !isCollapsed && (
                            <button
                              type="button"
                              className="bot-session-more"
                              aria-expanded={showAllSessions}
                              onClick={() => toggleSessionList(bot.id)}
                            >
                              <span>
                                {showAllSessions ? "收起" : `查看全部（${hiddenSessionCount}）`}
                              </span>
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </Collapsible>

              <div className="sec-divider" />
              <ProjectSidebar projects={projects} channels={channels} bots={bots} query={q} active={activeChannel}
                remoteHosts={remote.hosts}
                attention={attentionChannelSet} inlineRename={inlineRename} renameSaving={renameSaving}
                onOpen={openChannelTab} onNew={setWorkspaceTarget}
                onMenu={(e, channel) => openSidebarContextMenu(e, { kind: "session", channel, bot: botMap.get(channel.memberBotIds[0]) })}
                onStartRenameProject={project => setInlineRename({ kind: "project", id: project.id, initialValue: project.name })}
                onCommitRename={(target, next) => void handleCommitInlineRename(target, next)}
                onCancelRename={() => setInlineRename(null)}
                onSettings={setProjectSettings} onOpenRemoteTerminal={openProjectRemoteTerminal}
                onConnectRemoteHost={hostId => void connectRemoteHostById(hostId).catch(e => showToastMsg(String(e)))}
                onSearch={setSearchScope} onRemove={removeProject}
                onReorder={(project, dir) => void handleReorderProject(project, dir)}
                onSetOrder={(ids) => void handleSetProjectsOrder(ids)}
                onVisibility={project => void saveProject({ ...project, preferences: { ...project.preferences, hidden: !project.preferences?.hidden } })
                  .catch(e => showToastMsg(String(e)))} />
              {archivedChannels.length > 0 && (!q || filteredArchivedChannels.length > 0) && (
                <>
                  <div className="sec-divider" />
                  <div className="sec-header">
                    <button type="button" className="sec-toggle" aria-expanded={archivedOpen || !!q} onClick={() => setArchivedOpen(v => !v)}>
                      <IconChevronRight size={12} className={`disclosure-chevron ${archivedOpen || q ? "open" : ""}`} />
                      <span>{t("sidebar.archived", "已归档")}</span><span className="sec-count">{filteredArchivedChannels.length}</span>
                    </button>
                  </div>
                  <Collapsible open={archivedOpen || !!q} className="sec-collapsible">
                    <div className="archived-list">
                      {groupArchivedChannels(filteredArchivedChannels).map(group => (
                        <div key={group.key} className="archived-group">
                          <div className="archived-group-label">{group.label}</div>
                          <div className="archived-group-list">
                            {group.rows.map(channel => {
                              const bot = botMap.get(channel.memberBotIds[0]);
                              const botName = bot?.name || channel.memberBotIds[0];
                              const projectName = projects.find(p => p.id === channel.projectId)?.name;
                              const isRenamingArchived = inlineRename?.kind === "channel" && inlineRename.id === channel.id;
                              const titleParts = deriveArchivedTitle(channel.name);
                              const isGroupChannel = channel.type === "group";
                              const archivedGroupMembers = isGroupChannel
                                ? channel.memberBotIds.map((id) => botMap.get(id) ?? { id, name: id })
                                : [];
                              const meta = isGroupChannel
                                ? `群聊 · ${channel.memberBotIds.length} Bot`
                                : buildArchivedMeta({
                                    stamp: titleParts.stamp,
                                    botName,
                                    projectName,
                                    branch: channel.worktreeBranch,
                                  });
                              const metaTooltip = isGroupChannel
                                ? [meta, projectName].filter(Boolean).join(" · ")
                                : buildArchivedMetaTooltip({
                                    stamp: titleParts.stamp,
                                    botName,
                                    projectName,
                                    branch: channel.worktreeBranch,
                                  });
                              const archivedAt = archiveTimestamp(channel);
                              const archivedTimeLabel = formatArchivedRelative(archivedAt);
                              const archivedTimeTooltip = `${channel.archivedAt ? "归档于" : "最后更新于"} ${formatMessageTimestamp(archivedAt)}`;
                              return (
                                <div
                                  key={channel.id}
                                  className={`archived-session-row${isRenamingArchived ? " is-renaming" : ""}`}
                                  onContextMenu={e =>
                                    openSidebarContextMenu(
                                      e,
                                      isGroupChannel
                                        ? { kind: "group", channel }
                                        : { kind: "session", channel, bot }
                                    )
                                  }
                                >
                                  {isGroupChannel ? (
                                    <GroupAvatar members={archivedGroupMembers} size="sm" />
                                  ) : (
                                    <BotAvatar value={bot?.avatar} size="sm" />
                                  )}
                                  <div className="bot-row-info archived-row-info">
                                    <div className="archived-row-title-line">
                                      {isRenamingArchived ? (
                                        <InlineRenameInput
                                          initialValue={channel.name}
                                          ariaLabel={`重命名会话 ${channel.name}`}
                                          disabled={renameSaving}
                                          onCommit={(next) => void handleCommitInlineRename(inlineRename, next)}
                                          onCancel={() => setInlineRename(null)}
                                        />
                                      ) : (
                                        <>
                                          <span className="archived-row-title" title={titleParts.fullTitle}>
                                            {titleParts.title}
                                          </span>
                                          {titleParts.scheduled && (
                                            <span className="archived-badge" title="由定时任务创建">
                                              <IconClock size={10} />
                                              <span>定时</span>
                                            </span>
                                          )}
                                        </>
                                      )}
                                    </div>
                                    <div className="archived-row-meta-line">
                                      <span className="archived-row-sub" title={metaTooltip}>{meta}</span>
                                      {!isRenamingArchived && (
                                        <time dateTime={archivedAt} title={archivedTimeTooltip}>{archivedTimeLabel}</time>
                                      )}
                                    </div>
                                  </div>
                                  {!isRenamingArchived && (
                                    <button
                                      type="button"
                                      className="archived-restore-btn"
                                      aria-label={isGroupChannel ? `恢复群聊 ${channel.name}` : `恢复会话 ${channel.name}`}
                                      title={isGroupChannel ? `恢复群聊「${channel.name}」` : `恢复会话「${channel.name}」`}
                                      onClick={() => void handleRestoreChannel(channel)}
                                    >
                                      <IconRotateCcw size={13} />
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </Collapsible>
                </>
              )}
            </div>
          </aside>
        )}

        {/* Center Main White Canvas */}
        <main
          ref={canvasRef}
          className={`canvas ${canvasFileFxActive ? "bgfx-canvas-on" : ""} ${fileTranslucentActive && canvasFileFxActive ? "bgfx-file-translucent" : ""}${isBrowserFull && !showSettings && workspaceView === "chat" && !expandedTerminal ? " is-browser-full-hidden" : ""}${isBrowserSplit && !showSettings && workspaceView === "chat" && !expandedTerminal ? " is-browser-split-chat" : ""}`}
        >
          {canvasFileFxActive && (
            <BackgroundFxLayer
              prefs={bgfxPrefs}
              stageRef={canvasRef}
              variant="chat"
              busy={!!activeChannel?.session?.busy}
            />
          )}
          {showSettings ? (
            <SettingsPage
              activeTab={settingsTab}
              initialBotId={settingsBotId}
              focusSection={settingsFocusSection}
              onTabChange={setSettingsTab}
              onClose={closeSettings}
              systemInfo={systemInfo}
              runtimes={runtimes}
              cliUpdates={cliUpdates}
              mcpServers={mcpServers}
              remoteHosts={remote.hosts}
              onRemoteHostsChange={remote.refresh}
              remoteReady={remote.ready}
              remoteError={remote.error}
              onRemoteRetry={remote.retry}
              onOpenRemoteTerminal={canCreateRemoteTerminal ? openRemoteTerminal : undefined}
              onAddRemoteProject={(host) => {
                closeSettings();
                setWorkspaceTarget({ kind: "add", source: "remote", hostId: host.id });
              }}
              bots={bots}
              channels={channels}
              milestones={tokenMilestones}
              onRefresh={refreshCore}
              onOpenCreateBot={() => setShowCreateBot(true)}
              onOpenSkills={() => {
                setShowSettings(false);
                setWorkspaceView("skills");
              }}
              onOpenAutomations={() => {
                setShowSettings(false);
                setWorkspaceView("automations");
              }}
              onOpenBadge={openTokenBadge}
              onBotDeleted={cleanupDeletedBotTabs}
              onToast={showToastMsg}
            />
          ) : workspaceView === "skills" ? (
            <SkillsPage
              bots={bots}
              initialSkillName={focusedSkillName || undefined}
              onClose={() => setWorkspaceView("chat")}
              onToast={showToastMsg}
            />
          ) : workspaceView === "items" ? (
            <div className="hub-view">
              <div className="hub-view-head">
                <div className="hub-view-title-group">
                  <div className="hub-view-icon">
                    <IconCheckSquare size={18} />
                  </div>
                  <div>
                    <h2>工作事项看板</h2>
                    <p>集中跟踪所有会话的任务进展、待拍板问题与验收闭环</p>
                  </div>
                </div>
              </div>
              <div className="hub-view-scroll">
                <WorkItemsPanel
                  key={activeChannelId}
                  channels={channels}
                  onOpenChannel={jumpToSession}
                  target={itemTarget} onLocated={() => setItemTarget(undefined)}
                  activeChannel={activeChannel}
                  bots={bots}
                  refreshSignal={itemsRefreshSignal}
                  showAllByDefault
                  onToast={showToastMsg}
                />
              </div>
            </div>
          ) : workspaceView === "automations" ? (
            <div className="hub-view">
              <div className="hub-view-head">
                <div className="hub-view-title-group">
                  <div className="hub-view-icon">
                    <IconZap size={18} />
                  </div>
                  <div>
                    <h2>自动化与定时巡检</h2>
                    <p>统一管理跨会话定时任务、间隔巡检与 Cron 触发器</p>
                  </div>
                </div>
              </div>
              <div className="hub-view-scroll">
                <AutomationsPanel
                  activeChannel={activeChannel}
                  bots={bots}
                  runtimes={runtimes}
                  refreshSignal={automationsRefreshSignal}
                  onJumpToSession={jumpToSession}
                  onToast={showToastMsg}
                />
              </div>
            </div>
          ) : away ? (
            <section className="session-away">
              <strong>{activeChannel?.name} 已在独立窗口打开</strong>
              <p>消息和终端仍在运行。收回时会带回草稿和附件。</p>
              <button className="btn primary" onClick={() => host?.focus(activeChannelId)}>聚焦独立窗口</button>
              <button className="btn" onClick={() => host?.recall(activeChannelId)}>收回会话</button>
            </section>
          ) : activeFileTab || isBrowserFull || expandedTerminal ? null : (
            <>
          {daemonError && (
            <div className="approval-strip" style={{ background: "#fef2f2", borderColor: "#fecaca" }}>
              <div className="approval-row">
                <span style={{ color: "var(--red)" }}>{daemonError}</span>
                <button className="btn xs" onClick={() => void refreshCore()}>
                  重试连接
                </button>
              </div>
            </div>
          )}

          {topOffers.length > 0 && (
            <div className="approval-strip offer-strip">
              {topOffers.map((ofr) => {
                const b = botMap.get(ofr.botId);
                const opts = Array.isArray(ofr.payload.options)
                  ? (ofr.payload.options as string[])
                  : [];
                const offerKindLabel: Record<OfferRecord["kind"], string> = {
                  create_bot: "创建 Bot",
                  create_group: "创建群聊",
                  add_mcp_server: "配置 MCP",
                  create_automation: "创建自动化",
                  human_decision: "确认决策",
                  draft_issue: "产品反馈",
                };
                let mcpPreviewServers: CreateGlobalMcpInput[] = [];
                if (ofr.kind === "add_mcp_server") {
                  try {
                    mcpPreviewServers = normalizeMcpServerPayload(ofr.payload);
                  } catch {
                    mcpPreviewServers = [];
                  }
                }
                const existingMcpNameSet = new Set(mcpServers.map((s) => s.name.trim().toLowerCase()));
                return (
                  <div key={ofr.id} className="approval-row offer-row">
                    <div className="offer-row-main">
                      <div className="offer-row-title-line">
                        <span className="pill-tag">{offerKindLabel[ofr.kind] || ofr.kind}</span>
                        <span className="status-pill">
                          待确认 · {ofr.kind === "add_mcp_server" ? "尚未写入" : "尚未执行"}
                        </span>
                        <strong>{b?.name || ofr.botId}</strong>
                        <span>提议：</span>
                        <strong>{ofr.title}</strong>
                      </div>
                      {ofr.summary && (
                        <div className="offer-row-summary">{ofr.summary}</div>
                      )}
                      {mcpPreviewServers.length > 0 && (
                        <div className="offer-mcp-preview-list">
                          {mcpPreviewServers.map((srv) => {
                            const willUpdate = existingMcpNameSet.has(srv.name.trim().toLowerCase());
                            const endpointText =
                              srv.transport === "http"
                                ? srv.url || ""
                                : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");
                            const envKeys = Object.keys(srv.env ?? {});
                            const headerKeys = Object.keys(srv.headers ?? {});
                            return (
                              <div key={srv.name} className="offer-mcp-preview-item">
                                <div className="offer-mcp-preview-head">
                                  <strong className="mono">{srv.name}</strong>
                                  <span className="pill-tag">{srv.transport}</span>
                                  {willUpdate && <span className="status-pill">将更新同名配置</span>}
                                </div>
                                {endpointText && (
                                  <div className="offer-mcp-preview-cmd mono" title={endpointText}>
                                    {endpointText}
                                  </div>
                                )}
                                {(envKeys.length > 0 || headerKeys.length > 0) && (
                                  <div className="offer-mcp-preview-meta mono">
                                    {envKeys.length > 0 && `ENV: ${envKeys.join(", ")}`}
                                    {envKeys.length > 0 && headerKeys.length > 0 && " · "}
                                    {headerKeys.length > 0 && `Headers: ${headerKeys.join(", ")}`}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div className="offer-row-actions">
                      {ofr.kind === "draft_issue" ? (
                        <button className="btn primary xs" onClick={() => setFeedback({
                          offerId: ofr.id, title: ofr.title, body: String(ofr.payload.body || ofr.summary),
                        })}>编辑反馈草稿</button>
                      ) : ofr.kind === "human_decision" && opts.length > 0 ? (
                        opts.map((opt) => (
                          <button
                            key={opt}
                            className="btn primary xs"
                            onClick={async () => {
                              await api.decideOffer(ofr.id, "accept", { selectedOption: opt });
                              showToastMsg(`已选择：${opt}`);
                            }}
                          >
                            {opt}
                          </button>
                        ))
                      ) : (
                        <button
                          className="btn primary xs"
                          onClick={async () => {
                            try {
                              await api.decideOffer(ofr.id, "accept");
                              await refreshCore();
                              setAutomationsRefreshSignal((n) => n + 1);
                              showToastMsg(
                                ofr.kind === "add_mcp_server"
                                  ? `已配置 MCP（新会话或重置当前会话后生效）`
                                  : `已执行提议：${ofr.title}`
                              );
                            } catch (err) {
                              showToastMsg(err instanceof Error ? err.message : String(err));
                            }
                          }}
                        >
                          {ofr.kind === "add_mcp_server" ? "一键确认配置" : "一键确认执行"}
                        </button>
                      )}
                      <button
                        className="btn xs"
                        onClick={async () => {
                          await api.decideOffer(ofr.id, "reject");
                          showToastMsg("已拒绝该提议");
                        }}
                      >
                        拒绝
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {!activeChannel ? (
            <div className="empty-workspace-stage">
              <div className="empty-workspace-spacer" />
              <div className="empty-workspace-hero">
                <div className="empty-app-tile" aria-hidden="true">
                  <svg viewBox="0 0 28 24" width="34" height="30" fill="#ffffff">
                    <path d="M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z" />
                    <circle cx="12.2" cy="4.3" r="1.7" />
                    <circle cx="23.2" cy="17" r="1.6" />
                  </svg>
                </div>
                <h1 className="empty-brand-title">haoAgent</h1>
                <p className="empty-brand-sub">选择项目、Bot 或协作群聊</p>

                <div className="empty-actions">
                  <button type="button" className="empty-action-btn" onClick={() => setWorkspaceTarget({ kind: "add" })}>
                    <IconFolder size={15} /><span>添加项目</span>
                  </button>
                  <button
                    type="button"
                    className="empty-action-btn"
                    onClick={() => setShowCreateBot(true)}
                  >
                    <IconBot size={15} />
                    <span>创建 Bot</span>
                  </button>
                  <button
                    type="button"
                    className="empty-action-btn"
                    onClick={() => setShowCreateGroup(true)}
                  >
                    <IconGroup size={15} />
                    <span>新建协作群聊</span>
                  </button>
                </div>

                <div className="empty-shortcuts" aria-label="快捷键">
                  <div className="empty-shortcut-row">
                    <span>创建 Bot</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>N</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>新建协作群聊</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>⇧</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>N</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>打开本机技能库</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>K</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>切换左侧栏</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>B</kbd>
                    </span>
                  </div>
                </div>
              </div>
              <div className="empty-workspace-spacer" />
              <div className="empty-workspace-footer">
                <a
                  href={GITHUB_PROJECT_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="empty-github-pill"
                >
                  <IconExternalLink size={14} />
                  <span>打开 GitHub</span>
                </a>
              </div>
            </div>
          ) : (
            <>
              {(wsState.phase === "reconnecting" ||
                wsState.phase === "disconnected" ||
                (wsReconnectedNotice && wsState.phase === "connected")) && (
                <div
                  className={`ws-conn-banner ${
                    wsState.phase === "disconnected"
                      ? "error"
                      : wsState.phase === "reconnecting"
                        ? "warn"
                        : "ok"
                  }`}
                  role={wsState.phase === "disconnected" ? "alert" : "status"}
                >
                  <div className="ws-conn-banner-main">
                    <span
                      className={`status-dot ${
                        wsState.phase === "connected"
                          ? "ok"
                          : wsState.phase === "reconnecting"
                            ? "busy"
                            : "err"
                      }`}
                    />
                    <span className="ws-conn-banner-text">
                      {wsState.phase === "reconnecting"
                        ? `连接已断开，正在重连（第 ${Math.max(1, wsState.attempt)}/${wsState.maxAttempts} 次）…`
                        : wsState.phase === "disconnected"
                          ? `与 Daemon 连接已中断（已连续重连 ${wsState.maxAttempts} 次失败），实时输出已暂停`
                          : "已重新连接，已自动同步当前会话进度"}
                    </span>
                    <div className="ws-conn-banner-actions">
                      {wsState.phase === "reconnecting" && (
                        <button type="button" className="btn xs" onClick={handleReconnectNow}>
                          立即重连
                        </button>
                      )}
                      {wsState.phase === "disconnected" && (
                        <>
                          <button type="button" className="btn primary xs" onClick={handleReconnectNow}>
                            重新连接
                          </button>
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => void handleRefreshProgress()}
                          >
                            刷新进度
                          </button>
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => setWsDetailExpanded((v) => !v)}
                          >
                            {wsDetailExpanded ? "收起详情" : "查看详情"}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {wsState.phase === "disconnected" && wsDetailExpanded && (
                    <div className="ws-conn-banner-detail">
                      <span>地址：{getApiBase()}</span>
                      <span>原因：{wsState.lastError || "WebSocket 连接中断"}</span>
                      {wsState.lastDisconnectedAt && (
                        <span>
                          断线时间：{new Date(wsState.lastDisconnectedAt).toLocaleTimeString()}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeChannel.type === "dm" &&
                activeChannel.session &&
                !activeChannel.session.primary &&
                activeChannel.session.parentSessionId && (() => {
                  const parentChannel = channelMap.get(activeChannel.session.parentSessionId);
                  if (!parentChannel) return null;
                  const parentBot = parentChannel.memberBotIds[0]
                    ? botMap.get(parentChannel.memberBotIds[0])
                    : null;
                  const isHomeParent =
                    Boolean(parentBot) &&
                    parentChannel.id === `ch_dm_${parentBot!.id}` &&
                    parentChannel.name.trim() === parentBot!.name.trim();
                  const parentLabel = isHomeParent ? "默认主会话" : parentChannel.name;
                  const subRtLabel =
                    RUNTIME_SHORT_LABELS[activeChannel.session.runtimeType] || "";
                  const subProgress = activeChannel.session.taskProgress;
                  const subStatusLabel = activeChannel.session.busy
                    ? "运行中"
                    : subProgress?.state === "done"
                      ? "已完成"
                      : subProgress?.state === "error"
                        ? "执行失败"
                        : subProgress?.state === "cancelled"
                          ? "已中断"
                          : "";
                  return (
                    <div className="subsession-context-bar">
                      <nav className="subsession-nav" aria-label="分会话导航">
                        <button
                          type="button"
                          className="subsession-back-btn"
                          title={`返回主会话「${parentLabel}」`}
                          onClick={() => jumpToSession(parentChannel.id)}
                        >
                          <IconChevronLeft size={13} className="subsession-back-arrow" />
                          <span>返回主会话</span>
                        </button>
                        <div className="subsession-breadcrumb">
                          <button
                            type="button"
                            className="subsession-crumb-parent"
                            title={`切换到主会话「${parentLabel}」`}
                            onClick={() => jumpToSession(parentChannel.id)}
                          >
                            {parentLabel}
                          </button>
                          {activeChannel.name && activeChannel.name !== parentLabel && (
                            <>
                              <IconChevronRight size={11} className="subsession-crumb-sep" />
                              <span
                                className="subsession-crumb-current"
                                title={activeChannel.name}
                              >
                                {activeChannel.name}
                              </span>
                            </>
                          )}
                        </div>
                      </nav>
                      <div className="subsession-context-meta">
                        {subRtLabel && (
                          <span
                            className={`subsession-meta-rt ${
                              activeChannel.session.runtimeType === "claude-sdk"
                                ? "claude"
                                : activeChannel.session.runtimeType === "codex-app"
                                  ? "codex"
                                  : ""
                            }`.trim()}
                          >
                            <RuntimeBrandIcon
                              type={activeChannel.session.runtimeType}
                              size={12}
                            />
                            <span>{subRtLabel}</span>
                          </span>
                        )}
                        {subRtLabel && subStatusLabel && (
                          <span className="subsession-meta-sep" aria-hidden="true">·</span>
                        )}
                        {subStatusLabel && (
                          <span
                            className={`subsession-context-status ${activeChannel.session.busy ? "busy" : subProgress?.state || ""}`}
                          >
                            <span className="subsession-status-dot" aria-hidden="true" />
                            <span>{subStatusLabel}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })()}
              {activeChannel &&
                activeChannel.type === "dm" &&
                activeChannel.sourceGroupId &&
                (() => {
                  const sourceGroup = channelMap.get(activeChannel.sourceGroupId);
                  const groupLabel =
                    sourceGroup?.name || activeChannel.sourceGroupName || activeChannel.sourceGroupId;
                  return (
                    <div className="subsession-context-bar">
                      <nav className="subsession-nav" aria-label="来源群聊导航">
                        <button
                          type="button"
                          className="subsession-back-btn"
                          title={`返回群聊「${groupLabel}」`}
                          onClick={() => jumpToSession(activeChannel.sourceGroupId!)}
                        >
                          <IconChevronLeft size={13} className="subsession-back-arrow" />
                          <span>返回群聊「{groupLabel}」</span>
                        </button>
                      </nav>
                      <div className="subsession-context-meta">
                        <span className="subsession-crumb-current">
                          由主 Bot 派发{activeChannel.worktreeBranch ? ` · 分支 ${activeChannel.worktreeBranch}` : ""}
                        </span>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={syncingToGroup}
                          onClick={async () => {
                            setSyncingToGroup(true);
                            try {
                              await api.syncSessionToGroup(activeChannel.id, { wakeMaster: true });
                              showToastMsg(`已将最新结果同步回群聊「${groupLabel}」`);
                            } catch (err) {
                              showToastMsg(err instanceof Error ? err.message : "同步失败");
                            } finally {
                              setSyncingToGroup(false);
                            }
                          }}
                        >
                          {syncingToGroup ? "同步中…" : "将最新结果同步回群聊"}
                        </button>
                      </div>
                    </div>
                  );
                })()}
              <div ref={chatStageRef} className={`chat-stage ${chatFxVisualOn ? "bgfx-on" : ""}`}>
                {activeChannel && !child && (
                  <button
                    type="button"
                    className="session-view-close"
                    aria-label={`关闭会话视图 ${activeChannel.name}`}
                    title="关闭会话视图（会话保留在侧边栏）"
                    onClick={() => closeSessionView()}
                  >
                    <IconClose size={13} />
                  </button>
                )}
                {chatOnlyFxActive && (
                  <BackgroundFxLayer
                    prefs={bgfxPrefs}
                    stageRef={chatStageRef}
                    variant="chat"
                    busy={!!activeChannel?.session?.busy}
                  />
                )}
                <div
                  ref={bindChatScroll}
                  className="canvas-scroll"
                  onScroll={handleChatScroll}
                >
                {visibleMessages.length === 0 && !olderMessages.length ? (
                  <div className="welcome-center">
                    {activeChannel.type === "group" ? (
                      <GroupAvatar members={activeGroupBots} size="lg" />
                    ) : (
                      <BotAvatar value={activeDmBot?.avatar} size="lg" />
                    )}
                    <h2 className="welcome-title">
                      开始与 {activeDmBot?.name || activeChannel.name} 聊天
                    </h2>
                    <p className="welcome-sub">
                      {activeChannel.type === "group"
                        ? `当前群内共 ${activeGroupBots.length} 个 Bot：${activeGroupBots.map((b) => b.name).join("、")}。直接发消息由主 Bot 统筹，或输入 @ 点名任意 Bot、@所有人 通知全部成员。`
                        : activeDmBot?.role || "你的专属本地智能体助手"}
                    </p>
                    <UsagePanel
                      compact
                      bots={bots}
                      milestones={tokenMilestones}
                      onOpen={() => openSettings("usage")}
                      onOpenBadge={openTokenBadge}
                      onToast={showToastMsg}
                    />
                    {activeChannel.type === "group" && (
                      <div className="welcome-actions">
                        {activeGroupBots.length > 1 && (
                          <button
                            className="btn xs mention-all-pill"
                            onClick={() => insertMention("所有人")}
                          >
                            @所有人
                          </button>
                        )}
                        {activeGroupBots.map((b) => (
                          <button
                            key={b.id}
                            className="btn xs"
                            onClick={() => insertMention(b.id)}
                          >
                            @{b.name}
                          </button>
                        ))}
                        <button
                          className="btn xs"
                          onClick={() => {
                            setShowInspector(true);
                            setInspectorTab("overview");
                          }}
                        >
                          <IconPlus size={12} /> 管理群成员
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="chat-stream">
                    <ThoughtTranslation.Provider value={translation}>
                    {olderMessages.length > 0 && <>
                      {olderMessages.map(m =>
                        <div key={m.id} data-msg-id={m.id} className={`msg-row search-history-row ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}>
                          <small>{m.senderType === "user" ? "我" : m.senderType === "system" ? "系统" : botMap.get(m.senderBotId ?? "")?.name || "Bot"} · {formatMessageTimestamp(m.createdAt)}</small>
                          <MarkdownContent content={m.content} mentionTokens={mentionTokens} />
                        </div>)}
                      <div className="search-history-end">搜索上下文结束 · 以下为最近消息</div>
                    </>}
                    <GroupReplyList messages={visibleMessages} grouped={activeChannel.type === "group"} bots={botMap} renderMessage={(m, msgIndex, waitingFor) => {
                      if (m.senderType === "user") {
                        return (
                          <div
                            key={m.id}
                            data-msg-id={m.id}
                            className={`msg-row user ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}
                          >
                            <div className="msg-user-bubble">
                              <MarkdownContent
                                content={m.content}
                                mentionTokens={mentionTokens}
                                preserveLineBreaks
                                className="md-body-user"
                              />
                              {m.attachments && m.attachments.length > 0 && (
                                <div className="msg-user-attachments">
                                  {m.attachments.map((att, idx) => {
                                    const imgAtt = isImageAttachment(att);
                                    const sizeText = formatFileSize(att.size);
                                    if (imgAtt) {
                                      const rawUrl = getChannelFileRawUrl(activeChannel.id, att.path, att.scope);
                                      return (
                                        <button
                                          key={`${att.path}-${idx}`}
                                          type="button"
                                          className="msg-att-image-card"
                                          title={`点击查看大图：${att.name || att.path}${sizeText ? ` (${sizeText})` : ""}`}
                                          onClick={() =>
                                            openMessageImageLightbox(activeChannel.id, m.attachments, att.path, idx, att.scope)
                                          }
                                        >
                                          <img
                                            src={rawUrl}
                                            alt={att.name || "图片附件"}
                                            loading="lazy"
                                            className="msg-att-image-thumb"
                                          />
                                          {sizeText && <span className="msg-att-image-size">{sizeText}</span>}
                                        </button>
                                      );
                                    }
                                    return (
                                      <button
                                        key={`${att.path}-${idx}`}
                                        type="button"
                                        className="msg-att-chip"
                                        title={`点击预览 ${att.path}`}
                                        onClick={() => {
                                          if (att.scope === "workspace") {
                                            void openChannelFileInCenter(activeChannel, att.path, true, "workspace");
                                          } else if (activeChannel.type === "group") {
                                            void openChannelFileInCenter(activeChannel, att.path, true);
                                          } else if (activeDmBot) {
                                            void openFileInCenter(activeDmBot, att.path, true);
                                          }
                                        }}
                                      >
                                        <IconPaperclip size={11} />
                                        <span>{att.name || att.path}</span>
                                        {sizeText && <em className="msg-att-chip-size">{sizeText}</em>}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                            <div className="msg-actions-bar user-bar">
                              {(() => {
                                const dispatchBlock = m.blocks?.find(
                                  (b): b is Extract<typeof b, { type: "bot_dispatch" }> =>
                                    b.type === "bot_dispatch" && Boolean(b.sourceGroupId)
                                );
                                if (!dispatchBlock?.sourceGroupId) return null;
                                return (
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    title="查看群聊原消息"
                                    onClick={() =>
                                      dispatchBlock.originMessageId
                                        ? void jumpToMessage(dispatchBlock.sourceGroupId!, dispatchBlock.originMessageId)
                                        : jumpToSession(dispatchBlock.sourceGroupId!)
                                    }
                                  >
                                    <span>查看群聊原消息 ↗</span>
                                  </button>
                                );
                              })()}
                              {sideAction(m)}
                              <span
                                className="msg-timestamp"
                                title={m.createdAt ? new Date(m.createdAt).toLocaleString() : ""}
                              >
                                {formatMessageTimestamp(m.createdAt)}
                              </span>
                              <button
                                type="button"
                                className={`msg-action-btn ${copiedMessageId === m.id ? "copied" : ""}`}
                                title={copiedMessageId === m.id ? "已复制" : "复制"}
                                aria-label="复制消息"
                                onClick={() => void handleCopyMessage(m)}
                              >
                                {copiedMessageId === m.id ? <IconCheck size={13} /> : <IconCopy size={13} />}
                              </button>
                              <button
                                type="button"
                                className="msg-action-btn"
                                title="引用回复"
                                aria-label="引用回复"
                                onClick={() => handleQuoteMessage(m, "你")}
                              >
                                <IconReply size={13} />
                              </button>
                            </div>
                          </div>
                        );
                      }
                      if (m.senderType === "system") {
                        const milestoneBlock = m.blocks?.find(
                          (b): b is import("@haoagent/shared").GroupMilestoneTimelineBlock =>
                            b.type === "group_milestone"
                        );
                        if (milestoneBlock) {
                          return (
                            <div
                              key={m.id}
                              data-msg-id={m.id}
                              className={`msg-row system-notice ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}
                            >
                              <div className="group-milestone-card">
                                <div className="group-milestone-head">
                                  <span className="group-milestone-badge">Epoch #{milestoneBlock.epoch}</span>
                                  <span className="group-milestone-title">{milestoneBlock.title}</span>
                                  <span className="group-milestone-meta">
                                    归档 {milestoneBlock.archivedMessageCount} 条消息
                                  </span>
                                </div>
                                {milestoneBlock.summary && (
                                  <div className="group-milestone-summary">
                                    <MarkdownContent content={milestoneBlock.summary} mentionTokens={mentionTokens} />
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        }
                        const parsedNotice = parseSystemSubsessionNotice(m, channelMap, activeChannel.id);
                        if (parsedNotice) {
                          return (
                            <div
                              key={m.id}
                              data-msg-id={m.id}
                              className={`msg-row system-subsession ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}
                            >
                              <SubsessionCard
                                block={parsedNotice.block}
                                revealFullText={highlightedMessageId === m.id}
                                targetChannel={channelMap.get(parsedNotice.block.sessionId)}
                                fullText={parsedNotice.fullText}
                                mentionTokens={mentionTokens}
                                onJumpToSession={jumpToSession}
                              />
                            </div>
                          );
                        }
                        return (
                          <div
                            key={m.id}
                            data-msg-id={m.id}
                            className={`msg-row system-notice ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}
                          >
                            <div className="msg-system-card">
                              <MarkdownContent content={m.content} mentionTokens={mentionTokens} />
                            </div>
                          </div>
                        );
                      }
                      const sender = m.senderBotId ? botMap.get(m.senderBotId) : null;
                      const target = m.targetBotId ? botMap.get(m.targetBotId) : null;
                      const displayStatus = effectiveMessageStatus(m);
                      const parentId = m.groupReplyMode && m.parentMessageId &&
                        visibleMessages.some((message) => message.id === m.parentMessageId) ? m.parentMessageId : null;
                      const hasPrevUserMsg = parentId || visibleMessages
                        .slice(0, msgIndex)
                        .some((prev) => prev.senderType === "user");
                      return (
                        <div
                          key={m.id}
                          data-msg-id={m.id}
                          className={`msg-row bot ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}
                        >
                          <div className="msg-bot-wrap">
                            <BotAvatar value={sender?.avatar} size="sm" />
                            <div className="msg-bot-body">
                              <div className="msg-bot-head">
                                <span className="msg-bot-name">
                                  {sender?.name || m.senderBotId || "Bot"}
                                </span>
                                {(m.groupReplyMode ? displayStatus === "done" || displayStatus === "error" : displayStatus !== "streaming") && (
                                  <span className="msg-work-duration">{formatWorkDuration(m.createdAt, m.updatedAt)}</span>
                                )}
                                {displayStatus === "queued" && <span className="pill-tag">{waitingFor ? `等待 ${waitingFor}` : "排队中"}</span>}
                                {displayStatus === "blocked" && <span className="pill-tag pill-warn">未执行</span>}
                                {m.groupReplyMode && displayStatus === "done" && <span className="pill-tag">已完成</span>}
                                {m.groupReplyMode && displayStatus === "error" && <span className="pill-tag pill-err">失败</span>}
                                {target && (
                                  <span className="mention-tag">→ @{target.name}</span>
                                )}
                                {displayStatus === "streaming" && (
                                  <span
                                    className={`pill-tag ${
                                      wsState.phase === "reconnecting" ||
                                      (m.runtimeNotice &&
                                        m.runtimeNoticeMeta?.kind !== "stall_tool" &&
                                        m.runtimeNoticeMeta?.kind !== "thinking" &&
                                        m.runtimeNoticeMeta?.kind !== "compacting")
                                        ? "pill-warn"
                                        : wsState.phase === "disconnected"
                                          ? "pill-err"
                                          : ""
                                    }`}
                                  >
                                    {wsState.phase === "reconnecting"
                                      ? "连接断开，重连中..."
                                      : wsState.phase === "disconnected"
                                        ? "连接中断"
                                      : m.runtimeNoticeMeta?.kind === "compacting"
                                        ? "压缩上下文中"
                                      : m.runtimeNoticeMeta?.kind === "thinking"
                                        ? "等待响应"
                                      : m.runtimeNoticeMeta?.kind === "stall_tool"
                                        ? "长耗时工具运行中"
                                      : m.runtimeNoticeMeta?.kind === "stall_model"
                                        ? "等待响应较久"
                                      : m.runtimeNotice ? "等待智能体响应" : m.groupReplyMode ? "生成中" : "正在处理..."}
                                  </span>
                                )}
                                {displayStatus === "cancelled" && (
                                  <span className="pill-tag">已停止</span>
                                )}
                              </div>
                              <MessageTimeline
                                onRetryEmpty={retryEmptyReply(m)}
                                onRetryBusy={retryBusyThread(m)}
                                onResumeTask={resumeInterruptedTask(m)}
                                workspace={chatWorkspace}
                                fileIndex={fileIndex}
                                onOpenFile={openChatFile}
                                imageRoots={toolImageRoots}
                                onOpenImage={openToolImageLightbox}
                                getToolOutput={toolOutputs.getEntry}
                                onOpenToolOutput={(messageId, tc) => {
                                  if (!activeChannel) return;
                                  toolOutputs.openOutput({
                                    channelId: activeChannel.id,
                                    messageId,
                                    traceId: m.traceId,
                                    botId: m.senderBotId || "",
                                    toolCall: tc,
                                  });
                                }}
                                messageId={m.id}
                                status={displayStatus}
                                content={m.content}
                                thought={m.thought}
                                toolCalls={m.toolCalls}
                                blocks={m.blocks}
                                revisions={m.revisions}
                                onClickRevision={(revisionId, rect) =>
                                  setInspectedRevision({ messageId: m.id, revisionId, rect })
                                }
                                hasAttachments={m.attachments.length > 0}
                                mentionTokens={mentionTokens}
                                channelMap={channelMap}
                                botMap={botMap}
                                dispatchProgressMap={dispatchProgressMap}
                                pendingApprovals={
                                  activeChannel
                                    ? approvals.filter(
                                        (a) =>
                                          a.originGroupChannelId === activeChannel.id ||
                                          a.channelId === activeChannel.id
                                      )
                                    : undefined
                                }
                                onCancelDispatch={
                                  activeChannel
                                    ? async (dispatchId) => {
                                        await api.cancelGroupDispatch(activeChannel.id, dispatchId);
                                        showToastMsg("已取消派活任务");
                                      }
                                    : undefined
                                }
                                onDecideApproval={async (approvalId, decision, note) => {
                                  await api.decideApproval(approvalId, decision, note);
                                }}
                                onReworkDispatch={(block) => {
                                  const targetBot = botMap.get(block.targetBotId);
                                  const name = targetBot?.name || block.targetBotId;
                                  const hint = block.targetChannelId
                                    ? `请让「${name}」在原会话（target_session_id="${block.targetChannelId}"）继续返工修改：`
                                    : `请让「${name}」返工修改：`;
                                  setDraft((prev) => (prev ? `${prev}\n${hint}` : hint));
                                }}
                                onJumpToSession={(sessionId, messageId) => {
                                  if (messageId) {
                                    void jumpToMessage(sessionId, messageId);
                                  } else {
                                    jumpToSession(sessionId);
                                  }
                                }}
                                onJumpToMessage={(channelId, messageId) => void jumpToMessage(channelId, messageId)}
                                connectionState={wsState}
                                runtimeNotice={m.runtimeNotice}
                                runtimeNoticeMeta={m.runtimeNoticeMeta}
                                onReconnectNow={handleReconnectNow}
                                onRefreshProgress={() => void handleRefreshProgress()}
                                onCopyPartial={() => void handleCopyMessage(m)}
                                onStopTurn={
                                  displayStatus === "streaming" && activeChannel
                                    ? () => void api.cancelChannel(activeChannel.id)
                                    : undefined
                                }
                                onStopAndRetry={
                                  displayStatus === "streaming" && activeChannel
                                    ? () => {
                                        const chId = activeChannel.id;
                                        const idx = visibleMessages.findIndex((item) => item.id === m.id);
                                        const parentMsg =
                                          (m.parentMessageId
                                            ? visibleMessages.find((item) => item.id === m.parentMessageId)
                                            : undefined) ??
                                          (idx > 0
                                            ? [...visibleMessages.slice(0, idx)].reverse().find((item) => item.senderType === "user")
                                            : undefined);
                                        void (async () => {
                                          try {
                                            await api.cancelChannel(chId);
                                            if (parentMsg && parentMsg.senderType === "user") {
                                              await api.sendMessage(
                                                chId,
                                                parentMsg.content,
                                                [],
                                                parentMsg.attachments,
                                                "normal"
                                              );
                                              showToastMsg("已停止当前轮次并重新发送");
                                            } else {
                                              showToastMsg("已停止当前运行");
                                            }
                                          } catch (err) {
                                            showToastMsg(err instanceof Error ? err.message : "停止重试失败");
                                          }
                                        })();
                                      }
                                    : undefined
                                }
                              />
                              {m.attachments && m.attachments.length > 0 && (
                                <div className="msg-bot-attachments">
                                  {m.attachments.map((att, idx) => {
                                    const imgAtt = isImageAttachment(att);
                                    const sizeText = formatFileSize(att.size);
                                    if (imgAtt) {
                                      const rawUrl = getChannelFileRawUrl(activeChannel.id, att.path, att.scope);
                                      return (
                                        <button
                                          key={`${att.path}-${idx}`}
                                          type="button"
                                          className="msg-att-image-card"
                                          title={`点击查看大图：${att.name || att.path}${sizeText ? ` (${sizeText})` : ""}`}
                                          onClick={() =>
                                            openMessageImageLightbox(activeChannel.id, m.attachments, att.path, idx, att.scope)
                                          }
                                        >
                                          <img
                                            src={rawUrl}
                                            alt={att.name || "图片附件"}
                                            loading="lazy"
                                            className="msg-att-image-thumb"
                                          />
                                          {sizeText && <span className="msg-att-image-size">{sizeText}</span>}
                                        </button>
                                      );
                                    }
                                    return (
                                      <button
                                        key={`${att.path}-${idx}`}
                                        type="button"
                                        className="btn xs"
                                        style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                                        title={`点击预览 ${att.path}`}
                                        onClick={() => {
                                          if (att.scope === "workspace") {
                                            void openChannelFileInCenter(activeChannel, att.path, true, "workspace");
                                          } else if (activeChannel.type === "group") {
                                            void openChannelFileInCenter(activeChannel, att.path, true);
                                          } else if (activeDmBot) {
                                            void openFileInCenter(activeDmBot, att.path, true);
                                          }
                                        }}
                                      >
                                        <IconFile size={12} /> {att.name || att.path}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                              {displayStatus !== "streaming" && displayStatus !== "queued" && displayStatus !== "blocked" &&
                                (!m.groupReplyMode || Boolean(m.content || m.attachments.length || m.blocks?.length)) && (
                                <div className="msg-actions-bar">
                                  {sideAction(m)}
                                  <button
                                    type="button"
                                    className={`msg-action-btn ${copiedMessageId === m.id ? "copied" : ""}`}
                                    title={copiedMessageId === m.id ? "已复制" : "复制回复"}
                                    aria-label="复制回复"
                                    onClick={() => void handleCopyMessage(m)}
                                  >
                                    {copiedMessageId === m.id ? (
                                      <IconCheck size={14} />
                                    ) : (
                                      <IconCopy size={14} />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    title="引用回复"
                                    aria-label="引用回复"
                                    onClick={() =>
                                      handleQuoteMessage(m, sender?.name || m.senderBotId || "助手")
                                    }
                                  >
                                    <IconReply size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    title="从此处分支新建会话"
                                    aria-label="从此处分支新建会话"
                                    disabled={forkingMessageId !== null}
                                    onClick={() => void handleForkFromMessage(m)}
                                  >
                                    <IconGitFork size={14} />
                                  </button>
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    title={hasPrevUserMsg ? "回到对应提问" : "回到本条顶部"}
                                    aria-label={hasPrevUserMsg ? "回到对应提问" : "回到本条顶部"}
                                    onClick={() => parentId ? jumpToMessageById(parentId) : handleJumpToPrompt(msgIndex, m.id)}
                                  >
                                    <IconArrowUp size={14} />
                                  </button>
                                  <span
                                    className="msg-timestamp"
                                    title={
                                      m.updatedAt || m.createdAt
                                        ? new Date(m.updatedAt || m.createdAt).toLocaleString()
                                        : ""
                                    }
                                  >
                                    {formatMessageTimestamp(m.updatedAt || m.createdAt)}
                                  </span>
                                </div>
                              )}
                              {m.status === "done" && m.revisions && m.revisions.length > 0 && (
                                <MessageRevisionDrawer
                                  message={m}
                                  busy={isStreaming}
                                  onRevert={handleRevertRevision}
                                  onLocateRevision={handleLocateRevision}
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    }} />
                    {(pendingSteeringsByChannel[activeChannel.id] ?? []).map((pending) => (
                      <div key={pending.tempId} className="msg-row user">
                        <div className="msg-user-bubble">
                          <MarkdownContent
                            content={pending.content}
                            mentionTokens={mentionTokens}
                            preserveLineBreaks
                            className="md-body-user"
                          />
                        </div>
                      </div>
                    ))}
                    {!isStreaming && loadedChannelId === activeChannel.id && (
                      <SessionReview key={JSON.stringify([activeChannel.id, chatWorkspace])} messages={messages}
                        checkpoints={activeChannel.type === "dm" && !!(activeChannel.projectId || activeChannel.worktreeBranch)}
                        onFork={message => void handleForkFromMessage(message)}
                        onRecovered={paths => {
                          setOpenFileTabs(tabs => tabs.filter(tab => tab.isDirty || tab.channelId !== activeChannel.id ||
                            (tab.scope !== "git-changes" && (tab.scope !== "workspace" || !paths.includes(tab.relPath)))));
                          void refreshProject();
                        }}
                        dirty={openFileTabs.some(tab => tab.isDirty)}
                        terminal={terminals.inUse(chatWorkspace) || floating.inUse(chatWorkspace)}
                        channelId={activeChannel.id} workspace={chatWorkspace} onOpenChange={openSessionChange}
                        onNet={() => openGitChangesInCenter(activeChannel, { scope: "compare", baseRef: "HEAD" })}
                        onAnnotate={anchor => annotate(activeChannel, anchor)} />
                    )}
                    </ThoughtTranslation.Provider>
                    <div ref={bottomRef} />
                  </div>
                )}
                </div>
                {userMessages.length > 0 && (
                  <MessageJumpRail
                    userMessages={userMessages}
                    activeMessageId={activeJumpMsgId}
                    onJump={jumpToMessageById}
                  />
                )}
                {activeChannelId && (
                  <MessageRevisionOverlay
                    key={`${activeChannelId}:${activeChannel.createdAt}`}
                    channelId={activeChannelId}
                    channelCreatedAt={activeChannel.createdAt}
                    messages={messages}
                    scrollContainerRef={chatScrollRef}
                    disabled={isStreaming}
                    inspectedRevision={inspectedRevision}
                    onCloseInspectedRevision={() => setInspectedRevision(null)}
                    onSideChat={openSideChat}
                    onQuoteSelection={handleQuoteSelection}
                    onMoveQuestionToComposer={handleMoveQuestionToComposer}
                    onMessageUpdated={handleMessageUpdatedLocally}
                    onRevertRevision={handleRevertRevision}
                    onNotify={showToastMsg}
                  />
                )}
              </div>

              {/* Floating Composer */}
              <div className="composer-outer">
                {questionRequests.map(request => (
                  <div key={request.id} hidden={request.id !== visibleQuestionId}>
                    <UserQuestionForm
                      request={request}
                      botName={botMap.get(request.botId)?.name || request.botId}
                      onResolved={(id, notice) => {
                        setApprovals(prev => prev.filter(approval => approval.id !== id));
                        setSelectedQuestionId(current => current === id ? "" : current);
                        if (notice) showToastMsg(notice);
                      }}
                    />
                  </div>
                ))}
                {privateMemoryRequests.length > 0 && questionRequests.length === 0 && (
                  <PrivateMemoryApprovalCard
                    key={privateMemoryRequests[0].id}
                    approval={privateMemoryRequests[0]}
                    botName={botMap.get(privateMemoryRequests[0].botId)?.name || privateMemoryRequests[0].botId}
                    onResolved={(id, notice) => {
                      setApprovals(prev => prev.filter(approval => approval.id !== id));
                      if (notice) showToastMsg(notice);
                    }}
                  />
                )}
                {activeIssueOffers.length > 0 && questionRequests.length === 0 && privateMemoryRequests.length === 0 && (
                  <IssueDraftCard
                    offers={activeIssueOffers}
                    botMap={botMap}
                    onResolved={(id, notice) => {
                      setOffers(prev => prev.filter(offer => offer.id !== id));
                      if (notice) showToastMsg(notice);
                    }}
                    onOpenFullEditor={(draft) => setFeedback(draft)}
                  />
                )}
                {activeChannel?.hostId && activeChannelRemoteHost?.state !== "connected" && (
                  <div className="composer-approval-stack" role="status" aria-live="polite">
                    <div className="composer-remote-offline-card">
                      <div className="composer-approval-text">
                        <strong>
                          {activeChannelRemoteHost ? `远程主机「${activeChannelRemoteHost.label}」` : "关联远程主机"}
                          {activeChannelRemoteHost?.state === "connecting" || activeChannelRemoteHost?.state === "reconnecting"
                            ? "正在连接…"
                            : "尚未连接"}
                        </strong>
                        <span className="composer-remote-offline-sub">
                          {activeChannelRemoteHost?.error
                            ? activeChannelRemoteHost.error
                            : "当前可查看历史消息，连接后即可发消息、操作文件或打开远程终端。"}
                        </span>
                      </div>
                      <div className="composer-approval-actions">
                        {activeChannelRemoteHost ? (
                          <button
                            type="button"
                            className="btn primary xs"
                            disabled={activeChannelRemoteHost.state === "connecting" || activeChannelRemoteHost.state === "reconnecting"}
                            onClick={() =>
                              void connectRemoteHostById(activeChannelRemoteHost.id).catch((err) => {
                                showToastMsg(err instanceof Error ? err.message : String(err));
                              })
                            }
                          >
                            {activeChannelRemoteHost.state === "connecting" || activeChannelRemoteHost.state === "reconnecting"
                              ? "连接中…"
                              : "一键连接"}
                          </button>
                        ) : (
                          <button type="button" className="btn xs" onClick={() => openSettings("hosts")}>
                            主机设置
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {remoteIssue && activePool.connected && (
                  <div className="composer-approval-stack" role="status">
                    <div className="composer-remote-offline-card">
                      <div className="composer-approval-text"><strong>{remoteIssue}</strong></div>
                      <button className="btn xs" type="button" onClick={() => void activePool.refresh()}>刷新远端 CLI</button>
                    </div>
                  </div>
                )}
                {toolApprovals.length > 0 && (
                  <div className="composer-approval-stack" role="region" aria-label="待确认操作">
                    {toolApprovals.map((apr) => {
                      const b = botMap.get(apr.botId);
                      const opts = Array.isArray(apr.detail.options) ? (apr.detail.options as string[]) : [];
                      return (
                        <div key={apr.id} className="composer-approval-card">
                          <div className="composer-approval-text">
                            <strong>{b?.name || apr.botId}</strong> 请求确认：{apr.summary}
                          </div>
                          <div className="composer-approval-actions">
                            {opts.length > 0 ? (
                              opts.map((opt) => (
                                <button
                                  key={opt}
                                  type="button"
                                  className="btn primary xs"
                                  onClick={() => void api.decideApproval(apr.id, "allow", opt)}
                                >
                                  {opt}
                                </button>
                              ))
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="btn primary xs"
                                  onClick={() => void api.decideApproval(apr.id, "allow")}
                                >
                                  允许
                                </button>
                                <button
                                  type="button"
                                  className="btn danger xs"
                                  onClick={() => void api.decideApproval(apr.id, "deny")}
                                >
                                  拒绝
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {showScrollBottom && messages.length > 0 && (
                  <button
                    type="button"
                    className="scroll-bottom-btn"
                    title="回到底部"
                    onClick={() => {
                      autoFollowRef.current = true;
                      setShowScrollBottom(false);
                      scrollToBottom(true);
                    }}
                  >
                    <IconArrowDown size={15} />
                  </button>
                )}

                {showMentionMenu && activeChannel.type === "group" && mentionCandidates.length > 0 && (
                  <div className="mention-menu" ref={mentionMenuRef} role="listbox" aria-label="选择提及成员">
                    {mentionCandidates.map((item, idx) => {
                      const isSelected = idx === Math.min(mentionSelectedIdx, mentionCandidates.length - 1);
                      return (
                        <React.Fragment key={item.kind === "all" ? "__all__" : item.bot.id}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={`mention-item ${item.kind === "all" ? "mention-item-all" : ""} ${isSelected ? "selected" : ""}`}
                            onMouseEnter={() => setMentionSelectedIdx(idx)}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => insertMention(item.token)}
                          >
                            {item.kind === "all" ? (
                              <GroupAvatar members={activeGroupBots} size="xs" />
                            ) : (
                              <BotAvatar value={item.bot.avatar} size="xs" />
                            )}
                            <span className="mention-item-name">
                              {item.kind === "all" ? "@所有人" : item.label}
                            </span>
                            {item.meta && <span className="mention-item-meta">{item.meta}</span>}
                          </button>
                          {item.kind === "all" && mentionCandidates.length > 1 && (
                            <div className="mention-menu-divider" />
                          )}
                        </React.Fragment>
                      );
                    })}
                  </div>
                )}

                {activeQueue.length > 0 && (
                  <div className="composer-queue-bar" aria-label="排队消息">
                    <div className="composer-queue-head">
                      <span>排队中 ({activeQueue.length})</span>
                      <span className="composer-queue-hint">{awaitingInitialization ? "完成或跳过 Worktree 初始化后发送" : "当前轮次完成后自动发送 · 点「插话」或空输入框按 Ctrl/Cmd+Enter 立即介入"}</span>
                    </div>
                    <div className="composer-queue-list">
                      {activeQueue.map((item, idx) => {
                        const isSteeringThis = steeringQueueId === item.id;
                        return (
                          <div key={item.id} className="composer-queue-item">
                            <span className="composer-queue-idx">#{idx + 1}</span>
                            <span className="composer-queue-text" title={item.content}>
                              {item.content.replace(/\s+/g, " ").trim()}
                            </span>
                            {item.attachments && item.attachments.length > 0 && (
                              <span className="composer-queue-att" title={`${item.attachments.length} 个附件`}>
                                <IconPaperclip size={11} />
                                {item.attachments.length}
                              </span>
                            )}
                            <button
                              type="button"
                              className="composer-queue-steer"
                              disabled={awaitingInitialization || steeringQueueId !== null}
                              title="立即插话介入（支持原生插话的引擎不会中断当前回复）"
                              onClick={() => void handleSteerQueuedItem(item)}
                            >
                              <IconArrowUp size={11} />
                              <span>{isSteeringThis ? "插话中…" : "插话"}</span>
                            </button>
                            <button
                              type="button"
                              className="composer-queue-remove"
                              aria-label="取消排队"
                              title="移出队列"
                              disabled={isSteeringThis}
                              onClick={async () => {
                                try {
                                  await api.removeQueuedMessage(activeChannelId, item.id);
                                } catch (err) {
                                  showToastMsg(err instanceof Error ? err.message : String(err));
                                }
                              }}
                            >
                              <IconClose size={12} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {activeChannelPlan && (
                  <ComposerPlanDock
                    key={activeChannelPlan.messageId}
                    plan={activeChannelPlan}
                    onDismiss={() =>
                      setDismissedPlanIds((prev) => ({
                        ...prev,
                        [activeChannelPlan.messageId]: true,
                      }))
                    }
                  />
                )}

                {composerAssistPrefs.suggestions && (composerAssist.suggestionsLoading || composerAssist.suggestions.length > 0) && (
                  <ComposerSuggestions
                    suggestions={composerAssist.suggestions}
                    loading={composerAssist.suggestionsLoading}
                    onPick={composerAssist.pickSuggestion}
                    onDismiss={composerAssist.dismissSuggestions}
                    onRefresh={composerAssist.refreshSuggestions}
                  />
                )}
                <div
                  className={`composer-card ${composerDragOver ? "drag-over" : ""}`}
                  onDragEnter={handleComposerDragEnter}
                  onDragOver={handleComposerDragOver}
                  onDragLeave={handleComposerDragLeave}
                  onDrop={handleComposerDrop}
                >
                  {composerDragOver && (
                    <div className="composer-drop-overlay" aria-hidden="true">
                      松开鼠标以添加图片或文件附件
                    </div>
                  )}
                  <input
                    ref={fileUploadRef}
                    type="file"
                    multiple
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const list = e.target.files;
                      void handleUploadFiles(list);
                      e.target.value = "";
                    }}
                  />
                  {activeReplyTarget && (
                    <div className="composer-reply-bar">
                      <IconReply size={13} className="composer-reply-icon" />
                      <span className="composer-reply-sender">
                        引用 {activeReplyTarget.senderName}：
                      </span>
                      <div
                        className="composer-reply-preview"
                        title={formatQuotePreviewLine(activeReplyTarget.preview, 200)}
                      >
                        <MarkdownContent
                          content={activeReplyTarget.preview}
                          preserveLineBreaks
                          className="composer-reply-md"
                        />
                      </div>
                      <button
                        type="button"
                        className="composer-reply-close"
                        aria-label="取消引用"
                        title="取消引用"
                        onClick={() =>
                          setReplyTargets((prev) => ({ ...prev, [activeChannelId]: null }))
                        }
                      >
                        <IconClose size={12} />
                      </button>
                    </div>
                  )}
                  {draftReplyOrder.length > 1 && (
                    <GroupReplyComposer
                      mode={draftReplyMode}
                      order={draftReplyOrder}
                      bots={botMap}
                      onModeChange={(replyMode) => setGroupReplyDrafts((prev) => ({
                        ...prev,
                        [activeChannelId]: { mode: replyMode, order: prev[activeChannelId]?.order },
                      }))}
                      onMove={moveDraftReply}
                    />
                  )}
                  {codeRefs.items.length > 0 && (
                    <CodeReferences refs={codeRefs} receiver={activeChannel.name} onJump={jumpToReference}
                      onSideChat={messages.length ? ref => {
                        const point = [...messages].reverse().find(m => m.senderType !== "system");
                        if (point) openSideChat(point, formatReferences([ref], codeRefs.stale));
                      } : undefined} />
                  )}
                  {channelAttachments.length > 0 && (
                    <div className="composer-attachments" aria-label="已添加附件列表">
                      {channelAttachments.map((att, idx) => {
                        const imgAtt = isImageAttachment(att) && Boolean(att.previewUrl);
                        const sizeText = formatFileSize(att.size);
                        const largeWarn = imgAtt && isLargeImageSize(att.size);
                        if (imgAtt) {
                          return (
                            <div
                              key={att.id || `${att.path}-${idx}`}
                              className={`composer-att-card image ${att.uploading ? "uploading" : ""} ${largeWarn ? "large-warn" : ""}`}
                            >
                              <button
                                type="button"
                                className="composer-att-thumb-btn"
                                title={`点击放大查看 ${att.name || att.path}${sizeText ? ` (${sizeText})` : ""}`}
                                onClick={() => openComposerImageLightbox(att.id)}
                              >
                                <img
                                  src={att.previewUrl}
                                  alt={att.name || "图片缩略图"}
                                  className="composer-att-thumb-img"
                                />
                                {att.uploading && (
                                  <span className="composer-att-uploading-mask">上传中</span>
                                )}
                                {largeWarn && !att.uploading && (
                                  <span
                                    className="composer-att-image-badge"
                                    title="图片超过 5MB，上传或发送可能较慢"
                                  >
                                    较大
                                  </span>
                                )}
                              </button>
                              <button
                                type="button"
                                className="composer-att-card-remove"
                                aria-label={`移除 ${att.name || att.path}`}
                                title="移除此图片"
                                onClick={() => removePendingAttachment(idx)}
                              >
                                <IconClose size={10} />
                              </button>
                            </div>
                          );
                        }
                        const displayName = att.name || att.path;
                        const fileKind = resolveFileIconKind(displayName);
                        const typeLabel = formatAttachmentTypeLabel(displayName);
                        const metaText = att.uploading
                          ? "上传中…"
                          : [typeLabel, sizeText].filter(Boolean).join(" · ") || "文件";
                        return (
                          <div
                            key={att.id || `${att.path}-${idx}`}
                            className={`composer-att-card file ${att.uploading ? "uploading" : ""}`}
                            title={displayName}
                          >
                            <div className="composer-att-file-icon" data-kind={fileKind}>
                              <FileTypeIcon name={displayName} size={17} />
                            </div>
                            <div className="composer-att-file-info">
                              <span className="composer-att-name">{displayName}</span>
                              <span className="composer-att-card-size">{metaText}</span>
                            </div>
                            <button
                              type="button"
                              className="composer-att-file-remove"
                              aria-label={`移除 ${displayName}`}
                              title="移除此附件"
                              onClick={() => removePendingAttachment(idx)}
                            >
                              <IconClose size={12} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {composerAssist.enhance && (
                    <EnhancePreview
                      original={composerAssist.enhance.original}
                      enhanced={composerAssist.enhance.enhanced}
                      busy={composerAssist.enhance.busy}
                      error={composerAssist.enhance.error}
                      onAccept={composerAssist.acceptEnhance}
                      onDiscard={composerAssist.discardEnhance}
                    />
                  )}
                  <RichComposer
                    key={activeChannel.id}
                    ref={composerRef}
                    channelId={activeChannel.id}
                    value={draft}
                    onChange={(nextDraft) => {
                      setHideSuggestion(false);
                      setDraft(nextDraft);
                    }}
                    history={composerHistory}
                    placeholder={
                      isStreaming
                        ? activeQueue.length > 0
                          ? "会话运行中：Enter 排队，Ctrl/Cmd+Enter 立即插话（空输入按 Ctrl/Cmd+Enter 插话首条排队消息）"
                          : "会话运行中：Enter 排队，Ctrl/Cmd+Enter 立即插话（Shift+Enter 换行）"
                        : activeChannel.type === "group"
                          ? "随心输入，支持富文本粘贴与 Markdown，@ 提及 Bot 或 @所有人，Enter 发送 / Shift+Enter 换行"
                          : "随心输入，支持富文本粘贴与 Markdown，Enter 发送 / Shift+Enter 换行"
                    }
                    mentionTokens={mentionTokens}
                    enableMentionMenu={activeChannel.type === "group"}
                    showMentionMenu={showMentionMenu}
                    mentionCandidateCount={mentionCandidates.length}
                    completion={completion}
                    onAcceptCompletion={() => setHideSuggestion(true)}
                    onDismissCompletion={() => setHideSuggestion(false)}
                    onEnhance={() => void composerAssist.requestEnhance()}
                    enhanceEnabled={composerAssistPrefs.enhance}
                    onAtEndChange={setAtDraftEnd}
                    onComposingChange={setComposing}
                    onMentionQueryChange={(query) => {
                      if (query !== null) {
                        setShowMentionMenu(true);
                        setMentionQuery(query);
                        setMentionSelectedIdx(0);
                      } else {
                        setShowMentionMenu(false);
                        setMentionQuery("");
                      }
                    }}
                    onMentionNavigate={(delta) => {
                      if (mentionCandidates.length === 0) return;
                      setMentionSelectedIdx(
                        (i) => (i + delta + mentionCandidates.length) % mentionCandidates.length
                      );
                    }}
                    onMentionConfirm={() => {
                      const picked =
                        mentionCandidates[
                          Math.min(mentionSelectedIdx, mentionCandidates.length - 1)
                        ] ?? mentionCandidates[0];
                      if (picked) insertMention(picked.token);
                    }}
                    onCloseMentionMenu={() => {
                      setShowMentionMenu(false);
                      setMentionQuery("");
                    }}
                    onEscape={() => {
                      if (completion) {
                        setHideSuggestion(true);
                        return;
                      }
                      if (showMentionMenu) {
                        setShowMentionMenu(false);
                        setMentionQuery("");
                      } else if (activeReplyTarget) {
                        setReplyTargets((prev) => ({ ...prev, [activeChannelId]: null }));
                      }
                    }}
                    onSend={() => {
                      void handleSend(isStreaming ? "queue" : "normal");
                    }}
                    onSteerSend={() => {
                      if (isStreaming) {
                        if (draft.trim() || channelAttachments.length > 0 || codeRefs.items.length > 0) {
                          void handleSend("steer");
                        } else if (activeQueue.length > 0) {
                          void handleSteerQueuedItem(activeQueue[0]);
                        }
                      } else {
                        void handleSend("normal");
                      }
                    }}
                    onPasteFiles={(files, meta) => {
                      if (meta?.skippedDirectoryCount) {
                        showToastMsg(
                          files.length > 0
                            ? "已跳过文件夹，仅附带文件"
                            : "暂不支持直接粘贴文件夹，请粘贴文件或点击 + 上传"
                        );
                      }
                      if (files.length > 0) {
                        void handleUploadFiles(files, { fromPaste: true });
                      }
                    }}
                  />
                  <div className="composer-toolbar">
                    <div className="composer-left">
                      <button
                        type="button"
                        className="composer-attach-btn"
                        title={uploadingFiles ? "正在读取文件..." : "添加文件或图片（发送时上传到工作区）"}
                        aria-label="上传文件"
                        disabled={uploadingFiles}
                        onClick={() => fileUploadRef.current?.click()}
                      >
                        <IconPlus size={16} />
                      </button>
                      {activeChannel.session && (
                        <SessionPermissions
                          key={activeChannel.id}
                          session={activeChannel.session}
                          runtime={activeHealth}
                          onError={showToastMsg}
                          onSelect={async (policy) => {
                            const { channel } = await api.updateSessionPermissions(activeChannel.id, policy);
                            setChannels((current) =>
                              current.map((item) =>
                                item.id === channel.id && item.session && channel.session
                                  ? {
                                      ...item,
                                      session: { ...item.session, approvalPolicy: channel.session.approvalPolicy },
                                    }
                                  : item
                              )
                            );
                          }}
                        />
                      )}
                      {composerAssistPrefs.enhance && (
                        <button
                          type="button"
                          className={`icon-btn ${composerAssist.enhance ? "active" : ""}`}
                          title="提示词增强（Ctrl+J）：结合上下文把草稿改写得更清晰，先预览再决定是否替换"
                          aria-label="提示词增强"
                          disabled={!draft.trim() || composerAssist.enhance?.busy}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void composerAssist.requestEnhance()}
                        >
                          <IconSparkles size={15} />
                        </button>
                      )}
                      {activeChannel.type === "group" && (
                        <button
                          type="button"
                          className={`icon-btn ${showMentionMenu ? "active" : ""}`}
                          title="@ 提及群内 Bot 或 @所有人"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setShowMentionMenu((v) => {
                              const next = !v;
                              if (next) {
                                setMentionQuery("");
                                setMentionSelectedIdx(0);
                              }
                              return next;
                            });
                            composerRef.current?.focus();
                          }}
                        >
                          <IconAt size={15} />
                        </button>
                      )}
                    </div>
                    <div className="composer-right">
                      {activeDmBot && activeChannel.session ? (
                        <ModelPicker
                          key={`${activeChannel.id}:${activeChannel.session.runtimeType}:${remoteCli ? activeChannel.hostId : "local"}`}
                          bot={activeDmBot}
                          runtimeType={activeChannel.session.runtimeType}
                          selectedModel={activeChannel.session.model}
                          selectedEffort={activeChannel.session.reasoningEffort}
                          orchestrator={remoteCli ? undefined : activeChannel.session.orchestrator}
                          align="right"
                          runtime={remoteIssue ? undefined : activeHealth}
                          remote={remoteCli ? {
                            host: activeChannelRemoteHost?.label,
                            issue: remoteIssue,
                            loading: activePool.loading,
                            refresh: activePool.connected ? activePool.refresh : undefined,
                          } : undefined}
                          modelGovernance={remoteCli ? undefined : systemInfo?.settings.subsessionRouting?.modelGovernance}
                          onSelect={async (patch) => {
                            const { channel } = await api.updateSessionConfig(activeChannel.id, {
                              ...(remoteCli ? { remoteExecutionMode: "remote-cli" } : {}),
                              model: patch.model ?? null,
                              reasoningEffort: patch.reasoningEffort ?? null,
                              orchestrator: patch.orchestrator ?? null,
                            }).catch(error => {
                              showToastMsg(error instanceof Error ? error.message : "切换模型失败");
                              throw error;
                            });
                            recordChannelUpsert(channel);
                            setChannels((current) =>
                              current.map((item) => (item.id === channel.id ? channel : item))
                            );
                            if (patch.orchestrator) {
                              if (!channel.session?.orchestrator) {
                                throw new Error("当前后台未保存双模型配置，请重启 haoAgent 后重试");
                              }
                              showToastMsg("已应用 Orchestrator 组合（仅当前会话）");
                              return;
                            }
                            if (!remoteCli && !patch.model && activeChannel.session?.orchestrator) {
                              showToastMsg("已恢复会话默认模型");
                              return;
                            }
                            if (
                              !remoteCli && activeChannel.id === `ch_dm_${activeDmBot.id}` &&
                              activeChannel.session?.runtimeType === activeDmBot.runtimeType
                            ) {
                              await api.updateBot(activeDmBot.id, {
                                runtimeConfig: {
                                  ...activeDmBot.runtimeConfig,
                                  model: patch.model,
                                  reasoningEffort: patch.reasoningEffort,
                                },
                              });
                              await refreshCore();
                            }
                            const modelText = patch.model || (remoteCli ? "远端 CLI 默认" : "本机 CLI 默认");
                            const effText = patch.reasoningEffort ? ` · ${patch.reasoningEffort}` : "";
                            const scopeText = !remoteCli && activeChannel.id === `ch_dm_${activeDmBot.id}` ? "" : "（仅当前会话）";
                            showToastMsg(`已切换模型：${modelText}${effText}${scopeText}`);
                          }}
                        />
                      ) : activeChannel.type === "group" ? (
                        <>
                          <GroupDigestEntry
                            channelId={activeChannel.id}
                            onOpen={() => {
                              setShowInspector(true);
                              setInspectorTab("overview");
                            }}
                          />
                          <button
                            type="button"
                            className="runtime-chip"
                            title="查看群聊成员与配置"
                            onClick={() => {
                              setShowInspector(true);
                              setInspectorTab("overview");
                            }}
                          >
                            <span className="runtime-chip-label">
                              群聊 · {activeGroupBots.length} Bots
                            </span>
                            <IconChevronDown size={12} className="runtime-chip-chevron" />
                          </button>
                        </>
                      ) : null}
                      <ContextMeter
                        key={activeChannel.id}
                        channelId={activeChannel.id}
                        busy={isStreaming}
                        messages={messages}
                        nativeContextEnabled={activeChannel.type === "group"}
                        remoteCli={remoteCli}
                        modelId={
                          activeChannel.session?.model ||
                          (!remoteCli && activeDmBot?.runtimeConfig.model) ||
                          (activeChannel.type === "group"
                            ? botMap.get(activeChannel.masterBotId ?? activeChannel.memberBotIds[0] ?? "")?.runtimeConfig.model
                            : undefined)
                        }
                        runtimeType={
                          activeRuntime ||
                          activeDmBot?.runtimeType ||
                          (activeChannel.type === "group"
                            ? botMap.get(activeChannel.masterBotId ?? activeChannel.memberBotIds[0] ?? "")?.runtimeType
                            : undefined)
                        }
                        runtime={sessionHealth.find(
                          (item) =>
                            item.type ===
                            (activeRuntime ||
                              activeDmBot?.runtimeType ||
                              (activeChannel.type === "group"
                                ? botMap.get(activeChannel.masterBotId ?? activeChannel.memberBotIds[0] ?? "")?.runtimeType
                                : undefined))
                        )}
                        stats={channelStats?.channelId === activeChannel.id ? channelStats : null}
                        currency={costCurrency}
                        onToggleCurrency={toggleCostCurrency}
                        systemPromptText={
                          activeDmBot
                            ? `${activeDmBot.role}\n${activeDmBot.persona}`
                            : activeGroupBots.map((b) => `${b.role}\n${b.persona}`).join("\n")
                        }
                        mcpServerCount={
                          mcpServers.filter((s) => s.enabled).length +
                          (activeDmBot?.extraMcpServers?.length ?? 0)
                        }
                      />
                      {isStreaming && !draft.trim() && !channelAttachments.length && !codeRefs.items.length ? (
                        <button type="button" className="send-circle stop" title="停止当前运行" aria-label="停止当前运行"
                          onClick={() => void api.cancelChannel(activeChannel.id)}><IconStop size={11} /></button>
                      ) : (
                        <button type="button" className="send-circle" disabled={!draft.trim() && !channelAttachments.length && !codeRefs.items.length}
                          title={isStreaming ? "发送并排队（Ctrl/Cmd+Enter 立即插话）" : "发送"} aria-label={isStreaming ? "发送并排队" : "发送"}
                          onClick={() => void handleSend(isStreaming ? "queue" : "normal")}><IconArrowUp size={15} /></button>
                      )}
                    </div>
                  </div>
                </div>
                <ComposerWorkspace
                  actions={activeChannel && activeChannelProject && <ProjectActionBar key={activeChannel.id}
                    project={activeChannelProject} channel={activeChannel} onSettings={() => setProjectSettings(activeChannelProject)} />}
                  bot={activeDmBot?.name}
                  directory={git.git?.directory || chatWorkspace}
                  git={git.git}
                  stats={channelStats?.channelId === activeChannel.id ? channelStats : null}
                  busy={isStreaming}
                  currency={costCurrency}
                  onToggleCurrency={toggleCostCurrency}
                  onCopy={copyPathToClipboard}
                  onOpenGit={dmId ? () => { setShowInspector(true); setInspectorTab("git"); } : undefined}
                />
              </div>
            </>
          )}
            </>
          )}
          {annotation && <AnnotationDialog anchor={annotation.anchor} receiver={annotation.channel.name}
            channelId={annotation.channel.id} workspace={annotation.workspace} onCancel={() => setAnnotation(undefined)}
            onAdd={ref => {
              setAnnotation(undefined);
              const target = channelMap.get(ref.channelId);
              if (!target || channelWorkspace(target) !== ref.workspace) return showToastMsg("原会话或工作区已变化，请重新批注");
              codeRefs.add(ref);
              showToastMsg(`批注已加入「${target.name}」草稿`);
            }} />}
          {openFileTabs.filter(tab => tab.isDirty || tab === activeFileTab).map(tab => {
            const isHidden = showSettings || workspaceView !== "chat" || isBrowserFull || tab !== activeFileTab;
            if (tab.scope === "git-changes" && tab.channelId) {
              const targetChannel = channelMap.get(tab.channelId);
              return (
                <GitChangesTabHost
                  key={tab.tabId}
                  tab={tab}
                  channel={targetChannel}
                  onAnnotate={targetChannel ? anchor => annotate(targetChannel, anchor) : undefined}
                  sharedGit={tab.channelId === activeChannelId ? git : undefined}
                  hidden={isHidden}
                  onOpenFile={(relPath) => {
                    if (targetChannel) openChannelFileInCenter(targetChannel, relPath, true, "workspace");
                  }}
                  onToast={showToastMsg}
                />
              );
            }
            return (
              <FileEditorPane
                key={tab.tabId}
                tab={tab}
                hidden={isHidden}
                onClose={() => closeFileTab(tab.tabId)}
                onDirtyChange={setFileTabDirty}
                onReference={(selection, saved) => referenceSelection(tab, selection, saved)}
                resume={buffers.current.get(tab.tabId)}
                onBuffer={trackBuffer}
                workspaceLabel={tab.scope === "workspace" && tab.channelId ? channelMap.get(tab.channelId)?.worktreeBranch ||
                  projects.find(p => p.id === channelMap.get(tab.channelId!)?.projectId)?.name : undefined}
                onSaved={tab.scope === "workspace" ? async () => refreshProject() : async () => { await refreshCore(); }}
                recordingChannelId={activeChannelId}
                onSendToChat={activeChannelId ? handleBrowserSendToChat : undefined}
                onToast={showToastMsg}
              />
            );
          })}
          {(terminals.tabs.length > 0 || toolOutputs.hasOpenTabs) && <React.Suspense fallback={null}><TerminalDock state={terminals} aiOutputs={toolOutputs} botNames={botNameMap} agentContext={workspaceAgentContext} channelBots={activeChannelBots} terminalGrants={terminalGrants} onGrantsChanged={handleTerminalGrantsChanged} terminalOpHandlerRef={terminalOpHandlerRef} prefs={terminalPrefs} openFile={openTerminalFile} insertDraft={insertTerminalSelection}
            remoteHosts={remote.hosts} onOpenRemoteTerminal={openRemoteTerminal}
            onManageHosts={remote.ready ? () => openSettings("hosts") : undefined} /></React.Suspense>}
        </main>
        <BrowserTabHost
          ref={browserHostRef}
          tabs={openBrowserTabs}
          activeTabId={activeBrowserTabId}
          hidden={showSettings || workspaceView !== "chat" || !activeBrowserTabId || Boolean(expandedTerminal)}
          layoutMode={browserLayoutMode}
          splitWidth={browserSplitWidth}
          resizeHandle={
            <PanelResizeHandle
              side="right"
              onResize={(w) => setBrowserSplitWidth(w)}
            />
          }
          onSetLayoutMode={(nextMode) => {
            setBrowserLayoutMode(nextMode);
            if (nextMode === "full") setActiveFileTabId("");
          }}
          history={browserHistory}
          cursorByTab={browserCursorByTab}
          authNoticeByTab={browserAuthNoticeByTab}
          onMetaChange={handleBrowserMetaChange}
          onHistoryRecord={handleBrowserHistoryRecord}
          onOpenImport={(partition) => {
            const label =
              partition === "persist:haoagent-browser-work"
                ? "工作"
                : partition === "haoagent-browser-isolated"
                  ? "临时无痕"
                  : "默认";
            setBrowserImportModal({ partition, profileLabel: label });
          }}
          onToggleTakeover={handleBrowserToggleTakeover}
          onDismissAuthNotice={(tabId) =>
            setBrowserAuthNoticeByTab((prev) => ({ ...prev, [tabId]: null }))
          }
          onNewTab={(url, profileId) =>
            openBrowserTab(
              url || "",
              profileId || "default",
              undefined,
              activeBrowserTabIdRef.current ? browserLayoutModeRef.current : "full"
            )
          }
          onCloseTab={(tabId) => closeBrowserTab(tabId)}
          onSendToChat={activeChannelId ? handleBrowserSendToChat : undefined}
          onToast={showToastMsg}
        />
        {browserImportModal && (
          <BrowserDataImportModal
            partition={browserImportModal.partition}
            profileLabel={browserImportModal.profileLabel}
            onClose={() => setBrowserImportModal(null)}
            onHistoryImported={() => void refreshDesktopBrowserHistory()}
            onToast={showToastMsg}
          />
        )}

        {floating.tabs.length > 0 && <React.Suspense fallback={null}><TerminalDock state={floating} agentContext={floatingAgentContext} prefs={terminalPrefs} openFile={openTerminalFile} insertDraft={insertTerminalSelection} /></React.Suspense>}
        {/* Right Inspector Panel */}
        {sideVisible && sideSource && activeChannel && (
          <SideChatPanel key={sideSource.parent} source={sideSource} name={activeChannel.name}
            runtime={activeRuntime || activeDmBot?.runtimeType}
            runtimeLabels={RUNTIME_SHORT_LABELS}
            wide={sideChatWide}
            onToggleWide={() => setSideChatWide(v => !v)}
            resizeHandle={
              <PanelResizeHandle
                side="right"
                onResize={width => {
                  setSideChatWide(false);
                  setSideChatWidth(width);
                }}
              />
            }
            onClose={() => setSideSource(undefined)} onLocate={jumpToMessageById}
            onReturn={text => {
              if (activeChannelRef.current !== sideSource.parent) return;
              setDraft(prior => `${prior}${prior ? "\n\n" : ""}${text}`);
              requestAnimationFrame(() => composerRef.current?.focus());
              showToastMsg("已加入主线草稿，确认后发送");
            }} />
        )}
        {inspectorVisible && !sideVisible && (
          <Inspector
            git={git}
            onWorktree={channel => setWorkspaceTarget({ kind: "channel", channel })}
            project={currentProject}
            onRefreshProject={refreshProject}
            onExpandProjectDir={async (dirPath) => {
              if (!dmId || !currentProject) return;
              const reqKey = projectKey;
              const reqEpoch = projectExpandEpochRef.current;
              const reqSeq = ++projectExpandCounterRef.current;
              projectExpandSeqRef.current.set(dirPath, reqSeq);
              const sub = await api.listChannelFiles(dmId, dirPath);
              if (
                projectExpandEpochRef.current !== reqEpoch ||
                projectKeyRef.current !== reqKey ||
                projectExpandSeqRef.current.get(dirPath) !== reqSeq
              ) {
                return;
              }
              if (sub.dirPath == null) {
                throw new Error("目录内容加载失败");
              }
              setProject(prev => prev && prev.key === reqKey
                ? { ...prev, data: { ...prev.data, tree: mergeLazySubtree(prev.data.tree, sub.dirPath!, sub.tree) } }
                : prev);
            }}
            attentionChannels={attentionChannelSet}
            resizeHandle={<PanelResizeHandle side="right" onResize={setRightPanelWidth} />}
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            activeChannel={activeChannel}
            messages={messages}
            activeMessageId={activeJumpMsgId}
            channels={channels}
            bots={bots}
            projects={projects}
            runtimes={runtimes}
            sessionRuntimes={sessionHealth}
            mcpServers={mcpServers}
            systemInfo={systemInfo}
            developerMode={systemInfo?.settings.developerMode ?? false}
            activeFilePath={activeFileTab?.relPath}
            itemsRefreshSignal={itemsRefreshSignal}
            automationsRefreshSignal={automationsRefreshSignal}
            onRefresh={async () => { await refreshCore(); }}
            onOpenSettings={(tab, botId) => {
              openSettings(tab, botId || "");
            }}
            onOpenSkills={(skillName) => {
              setShowSettings(false);
              setFocusedSkillName(skillName || "");
              setWorkspaceView("skills");
            }}
            onOpenChannel={openChannelTab}
            onJumpToMessage={jumpToMessageById}
            onJumpToSession={jumpToSession}
            onOpenFile={openFileInCenter}
            onOpenChannelFile={openChannelFileInCenter}
            onAnalyzePull={(text) => {
              openChannelTab(activeChannelId);
              setDraft(prev => prev ? prev.trimEnd() + "\n\n" + text : text);
              requestAnimationFrame(() => composerRef.current?.focus());
              showToastMsg("分析请求已填入草稿，确认后发送");
            }}
            onOpenGitChanges={openGitChangesInCenter}
            onTerminal={terminals.available ? path => terminals.create(undefined, path) : undefined}
            onFileTreeMutation={handleFileTreeMutation}
            onFileTreeBatchMutation={handleFileTreeBatchMutation}
            onChannelDeleted={id => { clearAskSession(id); cleanupChannelTabs(id); }}
            onBotDeleted={cleanupDeletedBotTabs}
            onToast={showToastMsg}
          />
        )}
        </div>
      </div>

      {/* 3. Bottom Minimal Status Bar */}
      <footer className="statusbar">
        <div className="status-group">
          <button
            type="button"
            className="status-conn-btn"
            title={
              wsState.phase === "connected"
                ? `Daemon 在线 (${getApiBase()})`
                : wsState.lastError || `点击尝试重新连接${developerMode ? " Daemon" : "本地服务"}`
            }
            onClick={() => {
              if (wsState.phase !== "connected") handleReconnectNow();
            }}
          >
            <span
              className={`status-dot ${
                wsState.phase === "connected"
                  ? "ok"
                  : wsState.phase === "reconnecting" || wsState.phase === "connecting"
                    ? "busy"
                    : "err"
              }`}
            />
            <span>
              {wsState.phase === "connected"
                ? wsReconnectedNotice
                  ? developerMode
                    ? `已重新连接 · Daemon 在线 · ${daemonEndpointLabel}`
                    : "已重新连接"
                  : developerMode
                    ? `Daemon 在线 · ${daemonEndpointLabel}`
                    : "已连接"
                : wsState.phase === "reconnecting"
                  ? `连接断开，正在重连 (${Math.max(1, wsState.attempt)}/${wsState.maxAttempts})…`
                  : wsState.phase === "connecting"
                    ? developerMode ? "正在连接 Daemon…" : "正在连接本地服务…"
                    : developerMode ? "Daemon 连接中断（点击重连）" : "本地服务连接中断（点击重连）"}
            </span>
          </button>
          {availableRuntimes.length > 0 && (
            <span
              className="status-runtimes"
              aria-label={`${showRemoteStatus ? "远端" : "本机"}可用运行时：${availableRuntimes.map((runtime) => runtime.label).join("、")}`}
            >
              {showRemoteStatus && <span title={activeChannelRemoteHost?.label}>远端 CLI</span>}
              {availableRuntimes.map((runtime) => (
                <span key={runtime.type} className="status-runtime" title={`${runtime.label} · 可用`}>
                  <RuntimeBrandIcon type={runtime.type} size={12} />
                  {usageSummary?.provider === runtime.type && (
                    <StatusUsage
                      usage={statusUsage}
                      summary={usageSummary}
                      onOpenUsage={() => openSettings("usage")}
                      onOpenAccounts={() => openSettings("accounts")}
                    />
                  )}
                </span>
              ))}
            </span>
          )}
        </div>
        <div className="status-group">
          <TerminalStatusBar items={backgroundTerminalItems} />
          {developerMode && <span>Bots: {bots.length}</span>}
          {developerMode && <span>群聊: {channels.filter((c) => c.type === "group").length}</span>}
          {(developerMode || approvals.length > 0) && <span>待处理: {approvals.length}</span>}
          <CliUpdateStatusBar
            updates={cliUpdates}
            onOpenSettings={() => openSettings("runtimes")}
          />
        </div>
      </footer>

      {/* Modals */}
      {!child && palette.open && <CommandPalette palette={palette} initialQuery={paletteQuery} channels={channelMap} bots={botMap} projects={projects}
        groups={sessionGroups.groups} onOpen={jumpToSession} toast={showToastMsg}
        onSettings={openSettings} onNew={project => setWorkspaceTarget({ kind: "project", project })}
        onItem={item => {
          closeSettings(); setWorkspaceView("items");
          setItemTarget({ id: item.id, closed: item.status === "done" || item.status === "cancelled" });
        }}
        onSearch={text => { setSearchText(text); setSearchScope(""); }} />}
      {searchScope !== null && <SessionSearch initialQuery={searchText} channels={channels} bots={botMap} projects={projects} active={activeChannel}
        initialScope={searchScope} onClose={() => { setSearchText(""); setSearchScope(null); }} onOpen={(channel, id) => {
          setSearchText("");
          setSearchScope(null); setHistoryContext([]); jumpToSession(channel.id);
          setSearchTarget(id ? { channelId: channel.id, id } : null);
        }} />}
      {projectSettings && <ProjectSettings project={projectSettings} bots={enabledBots} runtimes={sessionRuntimes}
        remoteHostLabel={remote.hosts.find(host => host.id === projectSettings.hostId)?.label}
        onOpenRemoteTerminal={projectSettings.hostId ? (directory) => { const target = projectSettings; setProjectSettings(null); void openProjectRemoteTerminal(target, directory); } : undefined}
        terminalInUse={path => terminals.inUse(path) || floating.inUse(path)}
        onSave={saveProject} onRemove={() => void removeProject(projectSettings)} onClose={() => setProjectSettings(null)} />}
      {workspaceTarget && <WorkspaceDialog key={workspaceTarget.kind === "project" ? workspaceTarget.project.id : workspaceTarget.kind === "add" ? `add:${workspaceTarget.source ?? "local"}:${workspaceTarget.hostId ?? ""}` : workspaceTarget.kind}
        target={workspaceTarget} bots={enabledBots} projects={projects} remoteHosts={remote.hosts}
        onConnectRemoteHost={connectRemoteHostById}
        onProject={project => setWorkspaceTarget({ kind: "project", project })}
        onOpenRemoteTerminal={openProjectRemoteTerminal}
        runtimes={sessionRuntimes} busy={creatingSession} onClose={() => setWorkspaceTarget(null)}
        onAdded={project => {
          setProjects(prev => [project, ...prev.filter(p => p.id !== project.id)]);
          setWorkspaceTarget({ kind: "project", project });
        }} onCreate={(id, runtime, binding) => createSession(id, runtime, undefined, binding)} />}
      {showCreateBot && (
        <CreateBotModal
          runtimes={runtimes}
          developerMode={systemInfo?.settings.developerMode ?? false}
          defaultApprovalPolicy={systemInfo?.settings.defaultApprovalPolicy ?? "ask-all"}
          botsDir={systemInfo?.botsDir}
          hasExistingBots={bots.length > 0}
          onClose={() => setShowCreateBot(false)}
          onSubmit={async (input) => {
            const res = await api.createBot(input);
            await refreshCore();
            openChannelTab(`ch_dm_${res.bot.id}`);
            showToastMsg(`已创建 Bot「${res.bot.name}」(@${res.bot.id})`);
          }}
        />
      )}

      {showCreateGroup && (
        <CreateGroupModal
          bots={bots}
          projects={projects}
          onClose={() => setShowCreateGroup(false)}
          onJumpCreateBot={() => {
            setShowCreateGroup(false);
            setShowCreateBot(true);
          }}
          onSubmit={async (input) => {
            const res = await api.createChannel(input);
            recordChannelUpsert(res.channel);
            await refreshCore();
            openChannelTab(res.channel.id);
            showToastMsg(`已创建协作群聊「${res.channel.name}」`);
          }}
        />
      )}

      {sessionGroups.draft && <SessionGroupDialog {...groupProps} />}
      <SidebarContextMenu
        onGroupSession={channel => sessionGroups.edit({ channel })}
        menu={sidebarContextMenu}
        onClose={() => setSidebarContextMenu(null)}
        onRenameBot={(bot) =>
          setInlineRename({
            kind: "bot",
            id: bot.id,
            initialValue: bot.name,
          })
        }
        onCreateChild={(botId, parentId, rt) => void createSession(botId, rt, parentId)}
        sessionRuntimes={sessionRuntimes}
        childRuntimes={remoteChildChoices}
        childRuntimeHint={childPool.loading ? "正在探测远端 CLI…" : childPool.error || "无可用远端引擎"}
        creatingSession={creatingSession}
        onCreateSession={(bot, rt) => void createSession(bot.id, rt)}
        onWorktree={bot => setWorkspaceTarget({ kind: "bot", bot })}
        onOpenBotSettings={(bot) => openSettings("bots", bot.id)}
        onToggleBotEnabled={(bot) => void handleToggleBotEnabled(bot)}
        onToggleBotCollapsed={(bot) => toggleBotCollapsed(bot.id)}
        onReorderBot={(bot, dir) => void handleReorderBot(bot, dir)}
        canReorderBot={canReorderBot}
        onCopyBotPath={(bot) => void copyPathToClipboard(resolveBotWorkspacePath(bot))}
        onResetChannel={(channelId, label) => void handleResetChannelContext(channelId, label)}
        onDeleteBot={(bot) =>
          setDeleteDialog({
            kind: "bot",
            id: bot.id,
            name: bot.name,
            title: `删除 Bot「${bot.name}」`,
            description: "删除后将移除该 Bot 及其所有私聊会话记录，此操作不可撤销。",
          })
        }
        onRenameChannel={(channel) =>
          setInlineRename({
            kind: "channel",
            id: channel.id,
            initialValue: channel.name,
          })
        }
        onCopyChannelPath={(channel) =>
          void copyPathToClipboard(resolveChannelWorkspacePath(channel))
        }
        onDeleteChannel={(channel) =>
          setDeleteDialog({
            kind: "channel",
            id: channel.id,
            name: channel.name,
            title: channel.type === "group" ? `删除群聊「${channel.name}」` : channel.id === `ch_dm_${channel.memberBotIds[0]}`
              ? `删除「${channel.name}」的默认主会话` : `删除会话「${channel.name}」`,
            description:
              channel.type === "group"
                ? "删除后将移除该协作群聊及其消息记录，此操作不可撤销。"
                : "将永久删除本会话的消息、工作项、自动化和网关绑定。Bot 和其他会话会保留，已有分会话将独立为主会话。此操作不可撤销。",
          })
        }
        onArchiveChannel={(channel) => void handleArchiveChannel(channel)}
        onRestoreChannel={(channel) => void handleRestoreChannel(channel)}
        mutedChannelIds={notificationPrefs.mutedChannelIds}
        onToggleMuteChannel={(channelId) => void handleToggleMuteChannel(channelId)}
        onTogglePinChannel={(channel) => void handleTogglePinChannel(channel)}
        onCloseSessionView={(channelId) => {
          // 仅当该会话正占据中间区视图时才需要收起；未打开的会话无视图可关，
          // 也不应为了“关闭”而切换用户当前正在看的其他会话。
          if (activeChannelRef.current === channelId) closeSessionView();
        }}
      />

      <NotificationCenter
        open={showNotifications}
        anchorRef={bellBtnRef}
        notifications={notifications}
        offers={offers}
        bots={bots}
        mutedChannelIds={notificationPrefs.mutedChannelIds}
        onClose={() => setShowNotifications(false)}
        onOpenNotification={openNotification}
        onOpenSettings={() => openSettings("notifications")}
        onRefresh={async () => { await refreshCore(); }}
        showToast={showToastMsg}
      />

      <TabContextMenu
        menu={tabContextMenu}
        closableOtherCount={
          tabContextMenu
            ? computeClosableTabKeys(
                orderedWorkspaceTabs.map((t) => t.key),
                pinnedTabSet,
                "others",
                tabContextMenu.target.kind === "strip"
                  ? activeWorkspaceTabKey
                  : tabContextMenu.target.tabKey
              ).length
            : 0
        }
        closableLeftCount={
          tabContextMenu && tabContextMenu.target.kind !== "strip"
            ? computeClosableTabKeys(
                orderedWorkspaceTabs.map((t) => t.key),
                pinnedTabSet,
                "left",
                tabContextMenu.target.tabKey
              ).length
            : 0
        }
        closableRightCount={
          tabContextMenu && tabContextMenu.target.kind !== "strip"
            ? computeClosableTabKeys(
                orderedWorkspaceTabs.map((t) => t.key),
                pinnedTabSet,
                "right",
                tabContextMenu.target.tabKey
              ).length
            : 0
        }
        closableAllCount={
          computeClosableTabKeys(
            orderedWorkspaceTabs.map((t) => t.key),
            pinnedTabSet,
            "all"
          ).length
        }
        hasClosedHistory={closedTabHistory.length > 0}
        onClose={() => setTabContextMenu(null)}
        onTogglePinTab={togglePinTab}
        onKeepPreviewFileTab={pinFileTab}
        onCloseTab={(target) => {
          if (target.kind === "terminal") terminals.close([target.tabId]);
          else closeFileTab(target.tabId);
        }}
        onCloseOtherTabs={handleCloseOtherTabs}
        onCloseLeftTabs={handleCloseLeftTabs}
        onCloseRightTabs={handleCloseRightTabs}
        onCloseAllTabs={handleCloseAllTabs}
        onReopenClosedTab={reopenLastClosedTab}
        onCopyFilePath={(relPath) => void copyPathToClipboard(relPath)}
      />

      {deleteDialog && (
        <div
          className="modal-backdrop"
          onClick={() => !deleteBusy && setDeleteDialog(null)}
        >
          <div className="modal compact-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>{deleteDialog.title}</h3>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
                aria-label="关闭"
                disabled={deleteBusy}
                onClick={() => setDeleteDialog(null)}
              >
                <IconClose size={14} />
              </button>
            </div>
            <div className="modal-body">
              <p className="compact-modal-desc">{deleteDialog.description}</p>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn"
                  disabled={deleteBusy}
                  onClick={() => setDeleteDialog(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn danger"
                  disabled={deleteBusy}
                  onClick={() => void handleConfirmDelete()}
                >
                  {deleteBusy ? "删除中..." : "确认删除"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {lightboxState && (
        <ImageLightbox
          images={lightboxState.images}
          index={lightboxState.index}
          onIndexChange={(nextIndex) =>
            setLightboxState((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setLightboxState(null)}
        />
      )}

      {feedback && <FeedbackDialog initial={feedback} onClose={() => setFeedback(null)} onOpen={() => {
        if (!feedback.offerId) return;
        const id = feedback.offerId;
        setFeedback({ ...feedback, offerId: undefined });
        void api.decideOffer(id, "accept", { note: "用户已打开 GitHub 填写页，提交状态未知" })
          .catch(err => showToastMsg(`反馈卡片状态更新失败：${String(err)}`));
      }} />}
      {activeBadgeId && tokenMilestones && (
        <TokenBadgeModal
          data={tokenMilestones}
          milestoneId={activeBadgeId}
          onSelectMilestone={setActiveBadgeId}
          onClose={() => setActiveBadgeId(null)}
          onToast={showToastMsg}
        />
      )}
      <AppDialogHost />
      {remote.prompt?.type === "ssh.host_key_verification_required" &&
        <SshHostKeyDialog key={remote.prompt.requestId} request={remote.prompt} />}
      {remote.prompt?.type === "ssh.credential_requested" &&
        <SshPassphraseDialog key={remote.prompt.requestId} request={remote.prompt}
          host={remote.hosts.find(h => h.id === remote.prompt?.hostId)} />}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function GitChangesTabHost(props: {
  tab: OpenFileTab;
  channel?: ChannelRecord;
  sharedGit?: ReturnType<typeof useGitWorkspace>;
  onAnnotate?: Annotate;
  hidden: boolean;
  onOpenFile: (relPath: string) => void;
  onToast: (msg: string) => void;
}) {
  const ownGit = useGitWorkspace(
    props.sharedGit ? undefined : props.tab.channelId,
    props.channel?.workspaceRoot || "",
    ""
  );
  const git = props.sharedGit ?? ownGit;
  return (
    <GitChangesPane
      channelId={props.tab.channelId!}
      git={git}
      scope={props.tab.gitChanges?.scope ?? "all"}
      baseRef={props.tab.gitChanges?.baseRef}
      focusPath={props.tab.gitChanges?.focusPath}
      focusNonce={props.tab.gitChanges?.focusNonce}
      hidden={props.hidden}
      onOpenFile={props.onOpenFile}
      onAnnotate={props.onAnnotate}
      onToast={props.onToast}
    />
  );
}
