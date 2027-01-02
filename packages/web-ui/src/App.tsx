import { DEFAULT_MAIN_SESSION_LEGACY, ONBOARDING_SCHEMA_VERSION, mergeOnboardingState, type OnboardingChecklistState, type OnboardingGuideStatePatch, type OnboardingStepId } from "@haoagent/shared";
import { host, child, ownsSession, useSessionWindow, type BufferState } from "./session-window.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatTime } from "./i18n/format.js";
import { BoundedStreamChunkBuffer, type BufferedStreamChunk } from "./stream-chunks.js";
import { evaluateRendererMemory, readChromiumMemory, startRendererMemoryMonitor } from "./memory-guard.js";
import {
  CORE_HYDRATION_DEADLINE_MS,
  CORE_OPTIONAL_REQUEST_TIMEOUT_MS,
  CORE_REQUIRED_REQUEST_TIMEOUT_MS,
  CoreRefreshCoordinator,
  settleOptionalCoreRequest,
} from "./startup/core-refresh.js";
import {
  addFinishedChannel,
  isSameDispatchProgress,
  pruneDispatchProgressMap,
  pruneFinishedChannels,
  syncActiveDispatchProgressState,
  type DispatchProgressEntry,
  type TrackedDispatchProgressEntry,
} from "./state-bounds.js";
import { i18n, readLanguagePref, useLocale, type ResolvedLocale } from "./i18n/index.js";
import { formatMessageError, localizeDaemonError } from "./i18n/daemon-compat.js";
import { localizeNotification } from "./i18n/localize-notification.js";
import {
  cloneDefaultNotificationPreferences,
  cloneDefaultKeyboardShortcuts,
  DEFAULT_COMPOSER_ASSIST_PREFERENCES,
  getTokenMilestoneIndex,
  isCodexThreadBusyMessage,
  isEmptyReplyMessage,
  piSessionId,
  RUNTIME_SHORT_LABELS,
  type ApprovalRecord,
  type AttachmentRecord,
  type BotConfig,
  type ChannelRecord,
  type ChannelSessionStats,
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
  type RuntimeType,
  type SystemInfoResponse,
  type TerminalBotOperationRequest,
  type TerminalGrantRecord,
  type ToolCallSnapshot,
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
import { MENTION_ALL_TOKENS, parseGroupMentions } from "@haoagent/shared/mentions";
import {
  extendMessageHistoryRange,
  isHiddenNoReplyMessage,
  prependMessageHistory,
  readLatestMessageHistory,
  shouldKeepLocalOnlyMessage,
  type MessageHistoryRange,
} from "./message-sync.js";
import {
  api,
  ApiError,
  connectDaemonWs,
  DEFAULT_RENDERER_GLOBAL_EVENTS,
  formatWsConnectionError,
  getApiBase,
  getBotFileRawUrl,
  getChannelFileRawUrl,
  syncUiLocaleToDaemon,
  type ApiRequestOptions,
  type FileTreeAction,
  type FileTreeBatchAction,
  type FileTreeMoveConflictStrategy,
  type FileTreeScope,
  type DaemonWsHandle,
  type WsConnectionState,
} from "./api.js";
import {
  clearActiveFileTreeDrag,
  formatTreeDropReferences,
  hasFileTreeDragMime,
  isImageFileName,
  parseFileTreeDragPayload,
  rewriteMovedPath,
  type FileTreeDragPayload,
} from "./file-tree-drag.js";
import {
  buildPastedImageName,
  copyRichMessageToClipboard,
  downloadAttachment,
  extractClipboardFiles,
  extractHtmlEmbeddedImages,
  formatAttachmentTypeLabel,
  formatFileSize,
  isImageAttachment,
  isLargeImageSize,
  isRichMessageClipboardHtml,
  MAX_ATTACHMENT_BYTES,
  readFileAsDataUrl,
  shouldAttachPastedFiles,
} from "./attachment-utils.js";
import { ImageLightbox, type LightboxImageItem } from "./components/ImageLightbox.js";
import { FilePreviewThumbnail } from "./components/FilePreviewThumbnail.js";
import { fetchPreviewFile } from "./file-preview.js";
import { resolveSyncToGroupToast, SyncToGroupButton } from "./components/SyncToGroupButton.js";
import type { ToolImageRoots, ToolImageTarget } from "./tool-image.js";
import { shellNames, useTerminalPreferences } from "./terminal-preferences.js";
import { chatAppearanceStyle, useChatAppearance } from "./chat-appearance.js";
import type { TerminalAgentContext, TerminalAgentDirectoryPreset } from "./components/TerminalAgentLauncher.js";
import { TerminalStatusBar, type BackgroundTaskStatusItem } from "./components/TerminalStatusBar.js";
import { CliUpdateStatusBar } from "./components/CliUpdateStatusBar.js";
import { summarizeCliUpdateCheck, useCliUpdates } from "./use-cli-updates.js";
import { shortCommandTitle } from "./tool-outputs.js";
import { summarizeActivities } from "./terminal-status.js";
import { useTerminals, resolveRemoteTerminalDir, type ShellTab } from "./use-terminals.js";
import { useCostCurrency } from "./session-stats.js";
import { areChatMessageRowPropsEqual, computeMentionBotSignature } from "./chat-row-memo.js";
import { useToolOutputs } from "./use-tool-outputs.js";
import { ApplicationMenu } from "./components/ApplicationMenu.js";
import { ProjectSidebar, WorkspaceDialog, type WorkspaceTarget } from "./components/Projects.js";
import { InlineRenameInput, type InlineRenameTarget } from "./components/InlineRenameInput.js";
import { ProjectSettings } from "./components/ProjectSettings.js";
import { BotActions } from "./components/SidebarActions.js";
import { CommandPalette, useCommandPalette } from "./components/CommandPalette.js";
import { QuickOpen, useQuickOpen } from "./components/QuickOpen.js";
import {
  formatShortcutLabel,
  getBrowserShortcutBindings,
  matchShortcutEvent,
  resolveShortcutChord,
} from "./shortcuts/registry.js";
import { SessionSearch, SidebarMessageSearch } from "./components/SessionSearch.js";
import { extractFinalReplyText, MessageTimeline } from "./components/ActivityTrace.js";
import { parseSystemSubsessionNotice, SubsessionCard } from "./components/SubsessionCard.js";
import { FormationCapsule } from "./components/FormationCapsule.js";
import { SubsessionLogoStrip } from "./components/SubsessionLogoStrip.js";
import { orderTaskNotices } from "./task-notice-order.js";
import { ThoughtTranslation, useThoughtTranslation } from "./components/ThoughtTranslation.js";
import { AutomationsPanel } from "./components/AutomationsPanel.js";
import { ContextMeter } from "./components/ContextMeter.js";
import { UsagePanel } from "./components/UsagePanel.js";
import { StatusUsageChip, StatusUsagePopover, useStatusUsage } from "./components/StatusUsage.js";
import { PortsStatusBar } from "./components/PortsStatusBar.js";
import { ResourceStatusBar } from "./components/ResourceStatusBar.js";
import { pickStatusUsageItems } from "./components/ai-account-shared.js";
import { LinkedHistoryTranscript } from "./components/LinkedHistoryTranscript.js";
import { TokenBadgeModal } from "./components/TokenBadgeModal.js";
import { hydrateExpandedLazyDirs, indexProject, mergeLazySubtree, planChatFileOpen, resolveChatFile } from "./chat-files.js";
import type { SessionFileChange } from "./session-changes.js";
import { SideChatPanel, type SideSource } from "./components/SideChatPanel.js";
import { SessionReview } from "./components/SessionChangesCard.js";
import { FileTypeIcon, resolveFileIconKind } from "./components/FileTypeIcon.js";
import { ConversationPrompts } from "./components/ConversationPrompts.js";
import { PromptCard } from "./components/PromptCard.js";
import { useLiveList } from "./use-live-list.js";
import { useIdleScrollbar } from "./use-idle-scrollbar.js";
import {
  captureChannelScrollSnapshot,
  captureHistoryPrependScroll,
  findUserMessageAtScrollAnchor,
  isNearBottom,
  resolveHistoryPrependScrollTop,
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
import { globalNavHistory, invalidateWorkspaceNavCaches, registerWorkspaceNavHost, type NavLocation } from "./code-nav/index.js";
import type { BrowserChatCapturePayload } from "./components/BrowserPreviewPane.js";
import { dataUrlToFile } from "./components/browser-utils.js";
import { LinkRoutingProvider } from "./components/LinkRoutingContext.js";
import {
  resolveBrowserTabPartition,
  sanitizeBrowserHomepage,
} from "./browser-link-routing.js";
import { GroupReplyComposer, GroupReplyList } from "./components/GroupReplies.js";
import { GroupDigestEntry } from "./components/GroupDigestPanel.js";
import { readStartupPrefs, syncStartupPrefsFromServer } from "./startup/prefs.js";
import { StartupScreen } from "./startup/StartupScreen.js";
import {
  STARTUP_CORE_RETRY_MAX_ATTEMPTS,
  createInitialBootTelemetry,
  getCoreBootRetryDelayMs,
  resolveCoreBootFailureAction,
  type BootProgressWsEvent,
} from "./startup/useBootProgress.js";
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
import { ChatColumnResize } from "./components/ChatColumnResize.js";
import { Collapsible } from "./components/Collapsible.js";
import { MessageJumpRail } from "./components/MessageJumpRail.js";
import { ChatSearchBar } from "./components/ChatSearchBar.js";
import type { ChatSearchMatch } from "./chat-search.js";
import { useChatSearch } from "./use-chat-search.js";
import { animateScrollTop, cancelScrollAnimation } from "./smooth-scroll.js";
import { SessionPermissions } from "./components/SessionPermissions.js";
import { CreateBotModal, CreateGroupModal } from "./components/Modals.js";
import { AppDialogHost } from "./components/AppDialogHost.js";
import { confirmDialog, promptDialog } from "./app-dialog.js";
import {
  ChannelStateLedger,
  reconcileChannelSnapshot,
  validRemoteCwd,
  type RemoteHostSummary,
} from "@haoagent/shared";
import { isRemoteCli, loadRemotePool, remoteChoices, remoteRuntimeIssue, sessionInput, useRemotePool, useRemotePoolHosts, type SessionWorkspace } from "./remote-cli.js";
import { useRemoteHostAutoConnect, useRemoteHosts } from "./use-remote-hosts.js";
import { SshHostKeyDialog } from "./components/SshHostKeyDialog.js";
import { SshPassphraseDialog } from "./components/SshPassphraseDialog.js";
import { ModelPicker } from "./components/ModelPicker.js";
import { NotificationCenter } from "./components/NotificationCenter.js";
import { SettingsPage, type SettingsTab } from "./components/SettingsPage.js";
import { OnboardingWizard } from "./components/OnboardingWizard.js";
import { OnboardingChecklist } from "./components/OnboardingChecklist.js";
import { OnboardingHubView } from "./components/OnboardingHubView.js";
import {
  isQuickStartCompleted,
  shouldShowGuideRailDot,
  type OnboardingGuideModuleDefinition,
} from "./components/onboarding-guide-registry.js";
import { StarterMissionCards } from "./components/StarterMissionCards.js";
import { OnboardingTourOverlay } from "./components/OnboardingTourOverlay.js";
import { useOnboardingTour } from "./components/useOnboardingTour.js";
import { mergeGuideStatePatches, planTourTargetNavigation } from "./components/onboarding-tour-controller.js";
import type { OnboardingGuideTarget } from "./components/onboarding-guide-registry.js";
import {
  appendDismissedHint,
  ONBOARDING_HINT_IDS,
  ONBOARDING_STEPS,
  shouldAutoOpenOnboarding,
  shouldShowOnboardingChecklist,
} from "./components/onboarding-utils.js";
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
import {
  readComposerCollapsedPreference,
  writeComposerCollapsedPreference,
} from "./composer-collapse.js";
import { ComposerSuggestions } from "./components/ComposerSuggestions.js";
import { ComposerCollapsedBar } from "./components/ComposerCollapsedBar.js";
import { EnhancePreview } from "./components/EnhancePreview.js";
import { TasksHubView, type TasksTab } from "./components/TasksHubView.js";
import { BrowserPip } from "./components/BrowserPip.js";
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
  isBotPrimarySession,
  resolveBotClickSessionId,
  resolvePrimarySessionForChannel,
  resolveRootSubsessionState,
  sliceVisibleBotSessions,
} from "./sidebar-sessions.js";
import {
  filterSidebarBots,
  filterSidebarGroupChats,
  isSidebarSectionOpen,
  readSidebarSectionState,
  resolveBotsEmptyKey,
  resolveGroupChatsEmptyKey,
  resolveSidebarRevealTarget,
  serializeSidebarSectionState,
  SIDEBAR_SECTION_STORAGE_KEY,
} from "./sidebar-sections.js";
import { FeedbackDialog, PROJECT_URL as GITHUB_PROJECT_URL, type FeedbackDraft } from "./components/FeedbackDialog.js";
import { BrowserTabHost, type BrowserTabHostHandle } from "./components/BrowserTabHost.js";
import { BrowserDataImportModal } from "./components/BrowserDataImportModal.js";
import { BrowserDownloadGuardModal } from "./components/BrowserPromptCards.js";
import type { BrowserPaneMeta } from "./components/BrowserPreviewPane.js";
import {
  browserTabKey,
  getBrowserProfileById,
  isSafeHttpOrFileUrl,
  loadBrowserHistory,
  mergeBrowserHistory,
  recordBrowserHistoryEntry,
  resolveAutoOpenTabForOp,
} from "./components/browser-utils.js";
import {
  IconArrowDown,
  IconArrowUp,
  IconAt,
  IconBell,
  IconBook,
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

type WorkspaceView = "chat" | "tasks" | "automations" | "skills" | "onboarding";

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
  if (minutes < 1) return i18n.t("chat:time.justNow");
  if (minutes < 60) return i18n.t("chat:time.minutesAgo", { count: minutes });
  if (minutes < 1440) return i18n.t("chat:time.hoursAgo", { count: Math.floor(minutes / 60) });
  if (minutes < 43200) return i18n.t("chat:time.daysAgo", { count: Math.floor(minutes / 1440) });
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

const CURRENT_YEAR_TIMESTAMP_OPTIONS: Intl.DateTimeFormatOptions = {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
};
const OTHER_YEAR_TIMESTAMP_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
};

function formatMessageTimestamp(iso?: string, locale: ResolvedLocale = "zh-CN"): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  return formatDateTime(
    date,
    locale,
    date.getFullYear() === now.getFullYear()
      ? CURRENT_YEAR_TIMESTAMP_OPTIONS
      : OTHER_YEAR_TIMESTAMP_OPTIONS
  );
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
  } else if (block.type === "context_injection") {
    const existingIdx = next.findIndex((b) => b.type === "context_injection");
    if (existingIdx >= 0) {
      next[existingIdx] = block;
      return next;
    }
    next.unshift(block);
    return next;
  }
  next.push(block);
  return next;
}

function blocksCompleteness(blocks: MessageTimelineBlock[] | undefined): number {
  if (!blocks || blocks.length === 0) return 0;
  let score = 0;
  for (const b of blocks) {
    if (b.type === "tool") score += 20;
    else if (b.type === "context_injection") score += 20;
    else if (b.type === "subsession") score += 25;
    else if (b.type === "bot_dispatch") score += 25;
    else if (b.type === "group_milestone") score += 25;
    else if (b.type === "formation") score += 25;
    else if (b.type === "steering") score += 25;
    else if (b.type === "plan" || b.type === "compaction") score += 20;
    else if (b.type === "text" || b.type === "thought") score += b.text.length;
  }
  return score;
}

function formatWorkDuration(start: string, end: string): string {
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return i18n.t("chat:time.durationUnderSecond");
  const seconds = Math.floor(ms / 1000);
  const parts = [
    seconds >= 3600 && i18n.t("chat:time.durationHours", { count: Math.floor(seconds / 3600) }),
    seconds >= 60 && i18n.t("chat:time.durationMinutes", { count: Math.floor(seconds / 60) % 60 }),
    i18n.t("chat:time.durationSeconds", { count: seconds % 60 }),
  ];
  return i18n.t("chat:time.durationTotal", { duration: parts.filter(Boolean).join(" ") });
}

function isAppForeground(): boolean {
  return document.hasFocus() && document.visibilityState === "visible";
}

export interface AppBootCallbacks {
  onCoreReady?: (info: { version?: string }) => void;
  onCoreError?: (message: string | null) => void;
  registerCoreRetry?: (retryFn: (() => Promise<boolean>) | null) => void;
  onRuntimesReady?: (runtimes: RuntimeHealthInfo[]) => void;
  onBootProgress?: (event: BootProgressWsEvent) => void;
  onWsConnected?: () => void;
}

type TimelineProps = React.ComponentProps<typeof MessageTimeline>;

interface ChatMessageRowData {
  message: MessageRecord;
  remoteChannel: boolean;
  waitingFor?: string;
  highlighted: boolean;
  copied: boolean;
  forking: boolean;
  promptId?: string;
  displayStatus: MessageRecord["status"];
  sender?: BotConfig;
  target?: BotConfig;
  channelMap?: TimelineProps["channelMap"];
  botMap?: TimelineProps["botMap"];
  dispatchProgressMap?: TimelineProps["dispatchProgressMap"];
  pendingApprovals?: TimelineProps["pendingApprovals"];
  wsState?: WsConnectionState;
  getToolOutput?: TimelineProps["getToolOutput"];
  subscribeToolOutput?: TimelineProps["subscribeToolOutput"];
  loadToolOutput?: TimelineProps["onLoadToolOutput"];
  retryEmpty?: TimelineProps["onRetryEmpty"];
  retryBusy?: TimelineProps["onRetryBusy"];
  resumeTask?: TimelineProps["onResumeTask"];
  revisionBusy: boolean;
}

const ChatMessageRow = React.memo(function ChatMessageRow({ render, ...row }: ChatMessageRowData & {
  render: (row: ChatMessageRowData) => React.ReactNode;
}) {
  return render(row);
}, areChatMessageRowPropsEqual);

export function App({ bootCallbacks, startupOverlayActive = false }: { bootCallbacks?: AppBootCallbacks; startupOverlayActive?: boolean } = {}) {
  const bootCallbacksRef = useRef(bootCallbacks);
  bootCallbacksRef.current = bootCallbacks;
  const [startupPreviewOpen, setStartupPreviewOpen] = useState(false);
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false);
  const [manualOnboardingInitialStep, setManualOnboardingInitialStep] = useState<OnboardingStepId | undefined>(undefined);
  const [onboardingReturnStep, setOnboardingReturnStep] = useState<OnboardingStepId | null>(null);
  const [onboardingSessionDismissed, setOnboardingSessionDismissed] = useState(false);
  const onboardingOpenedFromHubRef = useRef(false);
  const guideSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const guidePendingPatchRef = useRef<OnboardingGuideStatePatch>({});
  const guideWritesRef = useRef(Promise.resolve());
  const quickStartGuideSyncedForRef = useRef<string | null>(null);
  const firstDispatchRecordedRef = useRef(false);
  const exploredFeatureRecordedRef = useRef(false);
  const [hasAppliedRuntimes, setHasAppliedRuntimes] = useState(false);
  const { t } = useTranslation("common");
  const { t: tc } = useTranslation("chat");
  const { t: ti } = useTranslation("inspector");
  const { t: tm } = useTranslation("misc");
  const { t: tob } = useTranslation(["onboarding"]);
  const locale = useLocale();
  const [leftPanelWidth, setLeftPanelWidth] = usePanelWidth("left");
  const [rightPanelWidth, setRightPanelWidth] = usePanelWidth("right");
  const [sideChatWidth, setSideChatWidth] = usePanelWidth("side-chat");
  const [sideChatWide, setSideChatWide] = useState(false);
  const pendingSends = useRef(new Map<string, number>());
  const preparingRemoteSends = useRef(new Set<string>());
  const [wsState, setWsState] = useState<WsConnectionState>({
    phase: "connecting",
    attempt: 0,
    maxAttempts: 5,
    wasConnected: false,
  });
  const wsConnected = wsState.phase === "connected";
  const wsError = formatWsConnectionError(wsState.lastError);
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
  // Most-recently-opened workspace files first; Quick Open gives newer entries a higher match boost.
  const [recentWorkspacePaths, setRecentWorkspacePaths] = useState<string[]>([]);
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
  const closeFileTabRef = useRef<((tabId: string) => void)>(() => {});
  const closeBrowserTabRef = useRef<((tabId: string) => void)>(() => {});
  const openBrowserTabRef = useRef<((forTour?: boolean) => void)>(() => {});
  const createTerminalTabRef = useRef<(() => void)>(() => {});
  activeBrowserTabIdRef.current = activeBrowserTabId;
  const browserHostRef = useRef<BrowserTabHostHandle | null>(null);
  const [browserHistory, setBrowserHistory] = useState<BrowserHistoryEntry[]>(() => loadBrowserHistory());
  const [browserImportModal, setBrowserImportModal] = useState<{ partition: string; profileLabel: string } | null>(null);
  const [browserCursorByTab, setBrowserCursorByTab] = useState<Record<string, BrowserCursorEvent | null>>({});
  const [browserAuthNoticeByTab, setBrowserAuthNoticeByTab] = useState<Record<string, string | null>>({});
  const [browserDownloads, setBrowserDownloads] = useState<import("@haoagent/shared").BrowserDownloadRecord[]>([]);
  const [browserSecurityBlocksByPartition, setBrowserSecurityBlocksByPartition] = useState<
    Record<string, import("@haoagent/shared").BrowserSecurityBlockEvent[]>
  >({});
  const [manualDownloadGuard, setManualDownloadGuard] = useState<import("@haoagent/shared").BrowserDownloadRecord | null>(null);
  const guardedDownloadIdsRef = useRef<Set<string>>(new Set());
  const browserOpHandlerRef = useRef<((op: BrowserAgentOpRequest) => void) | null>(null);
  const openTabIdsRef = useRef(openTabIds);
  openTabIdsRef.current = openTabIds;
  const openFileTabsRef = useRef(openFileTabs);
  openFileTabsRef.current = openFileTabs;
  const activeFileTabIdRef = useRef(activeFileTabId);
  activeFileTabIdRef.current = activeFileTabId;
  const refreshCoreSeqRef = useRef(0);
  const coreRefreshCoordinatorRef = useRef<CoreRefreshCoordinator | null>(null);
  if (!coreRefreshCoordinatorRef.current) {
    coreRefreshCoordinatorRef.current = new CoreRefreshCoordinator(CORE_HYDRATION_DEADLINE_MS);
  }
  const coreInFlightCountRef = useRef(0);
  const hasAppliedCoreRef = useRef(false);
  const coreRetryTimerRef = useRef<number | null>(null);
  const coreRetryPendingRef = useRef(false);
  const coreRetryAttemptRef = useRef(0);
  const finishedChannelTimestampsRef = useRef<Map<string, number>>(new Map());
  const refreshRuntimesSeqRef = useRef(0);
  const refreshFullRuntimesSeqRef = useRef(0);
  const refreshRuntimeTypeSeqRef = useRef<Partial<Record<RuntimeType, number>>>({});
  const runtimesInFlightCountRef = useRef(0);
  const hasAppliedRuntimesRef = useRef(false);
  const runtimesRetryTimerRef = useRef<number | null>(null);
  const runtimesRetryAttemptRef = useRef(0);
  const appUnmountedRef = useRef(false);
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
  const userMessagesRef = useRef<MessageRecord[]>([]);
  const userMessages = useMemo(() => {
    const next = messages.filter((m) => m.senderType === "user");
    const prev = userMessagesRef.current;
    if (prev.length === next.length && prev.every((m, i) => m === next[i])) {
      return prev;
    }
    userMessagesRef.current = next;
    return next;
  }, [messages]);

  const [creatingSession, setCreatingSession] = useState(false);
  const { list: approvals, update: setApprovals, refresh: refreshApprovals } = useLiveList<ApprovalRecord>();
  const [selectedPromptId, setSelectedPromptId] = useState("");
  const { list: offers, update: setOffers, refresh: refreshOffers } = useLiveList<OfferRecord>();
  const { list: notifications, update: setNotifications, refresh: refreshNotifications } = useLiveList<NotificationRecord>();
  const [finishedChannels, setFinishedChannels] = useState<Set<string>>(() => new Set());
  const [userNotificationsOpen, setUserNotificationsOpen] = useState(false);
  const [tourNotificationsOpen, setTourNotificationsOpen] = useState(false);
  const showNotifications = userNotificationsOpen || tourNotificationsOpen;
  const closeNotifications = useCallback(() => {
    setUserNotificationsOpen(false);
    setTourNotificationsOpen(false);
  }, []);
  const [channelQueues, setChannelQueues] = useState<Record<string, QueuedMessageRecord[]>>({});
  const [steeringQueueId, setSteeringQueueId] = useState<string | null>(null);
  const [pendingSteeringsByChannel, setPendingSteeringsByChannel] = useState<
    Record<
      string,
      Array<{ tempId: string; content: string; attachments: AttachmentRecord[]; createdAt: string }>
    >
  >({});
  const [itemsRefreshSignal, setItemsRefreshSignal] = useState(0);
  const [needsYouRefreshSignal, setNeedsYouRefreshSignal] = useState(0);
  const [pipDismissedTabId, setPipDismissedTabId] = useState("");
  const channelLedgerRef = useRef(new ChannelStateLedger());
  const [automationsRefreshSignal, setAutomationsRefreshSignal] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [groupReplyDrafts, setGroupReplyDrafts] = useState<Record<string, GroupReplyInput | undefined>>({});
  const draft = drafts[activeChannelId] || "";
  const setDraft = (value: string | ((prior: string) => string)) => setDrafts((previous) => ({
    ...previous, [activeChannelId]: typeof value === "function" ? value(previous[activeChannelId] || "") : value,
  }));
  const [composerCollapsed, setComposerCollapsed] = useState(() =>
    readComposerCollapsedPreference(typeof window === "undefined" ? undefined : window),
  );
  const [searchQuery, setSearchQuery] = useState("");

  // 布局折叠与弹窗状态
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("chat");
  const [tasksTab, setTasksTab] = useState<TasksTab>("items");
  const [focusedSkillName, setFocusedSkillName] = useState<string>("");
  const [showSidebar, setShowSidebar] = useState(!child);
  const [showInspector, setShowInspector] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [fileSearchFocusSignal, setFileSearchFocusSignal] = useState(0);
  const [fileSearchQueryRequest, setFileSearchQueryRequest] = useState<{ query: string; nonce: number } | undefined>();
  const [inspectorSubviewRequest, setInspectorSubviewRequest] = useState<{ subview: "memory" | null } | null>(null);
  const [tourAutomationsCreateOpen, setTourAutomationsCreateOpen] = useState(false);
  const [tourInspectorRevealed, setTourInspectorRevealed] = useState(false);
  const [historyProjectId, setHistoryProjectId] = useState<string>();
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("runtimes");
  const [settingsFocusSection, setSettingsFocusSection] = useState<{ id: string; nonce: number } | null>(null);
  const [bgfxPrefs] = useBgFxPrefs();
  const workbenchStageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLElement>(null);
  const chatStageRef = useRef<HTMLDivElement>(null);
  const [settingsBotId, setSettingsBotId] = useState("");
  const [groupChatsOpen, setGroupChatsOpen] = useState(() => readSidebarSectionState().groupChatsOpen);
  const [botsOpen, setBotsOpen] = useState(() => readSidebarSectionState().botsOpen);
  const [paletteQuery, setPaletteQuery] = useState("");
  const sidebarSearchRef = useRef<HTMLInputElement>(null);
  const shortcutPrefs = systemInfo?.settings.shortcuts ?? cloneDefaultKeyboardShortcuts();
  const shortcutPrefsRef = useRef(shortcutPrefs);
  shortcutPrefsRef.current = shortcutPrefs;
  // undefined: no user binding (fall back to each consumer's built-in default);
  // null: user explicitly unbound the action.
  const hasOwnBinding = (prefs: typeof shortcutPrefs, id: string) =>
    Object.prototype.hasOwnProperty.call(prefs.bindings ?? {}, id);
  const commandPaletteChord = hasOwnBinding(shortcutPrefs, "app.commandPalette")
    ? resolveShortcutChord("app.commandPalette", shortcutPrefs)
    : undefined;
  const palette = useCommandPalette(commandPaletteChord);
  const quickOpen = useQuickOpen(shortcutPrefs, !child);
  const quickOpenKeyLabel = formatShortcutLabel(resolveShortcutChord("files.quickOpen", shortcutPrefs));
  const [navHistoryState, setNavHistoryState] = useState({ canGoBack: false, canGoForward: false });
  const [diskChangeSignals, setDiskChangeSignals] = useState<Record<string, number>>({});
  const [editorSplitActive, setEditorSplitActive] = useState(false);
  const [editorSplitWidth, setEditorSplitWidth] = useState(560);
  useEffect(() => {
    const sync = () =>
      setNavHistoryState({
        canGoBack: globalNavHistory.canGoBack,
        canGoForward: globalNavHistory.canGoForward,
      });
    sync();
    return globalNavHistory.subscribe(sync);
  }, []);

  const browserSettingsConfig = systemInfo?.settings.browser;
  const browserSettingsConfigRef = useRef(browserSettingsConfig);
  browserSettingsConfigRef.current = browserSettingsConfig;
  useEffect(() => {
    const bridge = (window as Window & { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
    if (!bridge || !browserSettingsConfig) return;
    void bridge.setIdentityMode?.(browserSettingsConfig.identityMode).catch(() => {});
    void bridge.setSitePermissions?.(browserSettingsConfig.sitePermissions).catch(() => {});
    void bridge.setRequireBiometric?.(Boolean(browserSettingsConfig.passwords?.requireBiometric)).catch(() => {});
    void bridge.setExtensionsEnabled?.(Boolean(browserSettingsConfig.extensions?.enabled)).catch(() => {});
  }, [
    browserSettingsConfig?.identityMode,
    browserSettingsConfig?.sitePermissions,
    browserSettingsConfig?.passwords?.requireBiometric,
    browserSettingsConfig?.extensions?.enabled,
  ]);

  useEffect(() => {
    const bridge = (window as Window & { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
    if (bridge?.updateShortcuts) {
      void bridge.updateShortcuts(getBrowserShortcutBindings(shortcutPrefs)).catch(() => {});
    }
  }, [shortcutPrefs]);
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
  const channelHistoryRef = useRef<{
    channelId: string;
    syncVersion: number;
    range?: MessageHistoryRange;
    loadingOlder?: boolean;
  } | null>(null);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const hasMoreOlder = loadedChannelId === activeChannelId && historyHasMore;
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
  const composerHistory = useMemo(() => collectComposerHistory(userMessages), [userMessages]);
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
  const [composerDragOver, setComposerDragOver] = useState<null | "files" | "tree">(null);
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
  const mentionBotSignature = computeMentionBotSignature(bots);
  const mentionTokens = useMemo(
    () => [...MENTION_ALL_TOKENS, ...bots.flatMap((b) => [b.id, b.name])],
    // Ignore bot.status updates so mentionTokens / renderMessage / RichComposer stay stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mentionBotSignature]
  );
  const channelMap = useMemo(() => new Map(channels.map((c) => [c.id, c])), [channels]);
  const allChannelMap = useMemo(() => new Map([...channels, ...archivedChannels].map((c) => [c.id, c])), [channels, archivedChannels]);
  const dispatchProgressRef = useRef<Map<string, TrackedDispatchProgressEntry>>(new Map());
  const [dispatchProgressMap, setDispatchProgressMap] = useState<Map<string, DispatchProgressEntry>>(
    () => new Map()
  );
  const activeDispatchIdsRef = useRef<Set<string>>(new Set());
  const activeDispatchIds = useMemo(() => {
    const next = new Set<string>();
    for (const message of visibleMessages) {
      if (message.senderType !== "bot" || !message.blocks) continue;
      for (const block of message.blocks) {
        if (block.type === "bot_dispatch") next.add(block.dispatchId);
      }
    }
    const prev = activeDispatchIdsRef.current;
    if (prev.size === next.size && [...prev].every((id) => next.has(id))) {
      return prev;
    }
    activeDispatchIdsRef.current = next;
    return next;
  }, [visibleMessages]);
  useEffect(() => {
    pruneDispatchProgressMap(dispatchProgressRef.current, activeDispatchIds);
    setDispatchProgressMap((prev) =>
      syncActiveDispatchProgressState(prev, dispatchProgressRef.current, activeDispatchIds)
    );
  }, [activeDispatchIds]);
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
    hostId: activeChannel?.hostId, runtime: activeChannel?.session?.runtimeType, model: activeChannel?.session?.model,
    remoteExecutionMode: activeChannel?.session?.remoteExecutionMode,
    attachments: pendingAttachments[activeChannelId], reply: replyTargets[activeChannelId], group: groupReplyDrafts[activeChannelId] };
  const currentSendInputs = useRef(sendInputs);
  currentSendInputs.current = sendInputs;
  const terminalSettingsConfig = systemInfo?.settings.terminal;
  const saveTerminalConfig = useCallback(async (patch: import("@haoagent/shared").TerminalPreferencesPatch) => {
    const res = await api.updateSettings({ terminal: patch });
    if (res?.settings) {
      setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
    }
  }, []);
  const terminalPrefs = useTerminalPreferences(terminalSettingsConfig, saveTerminalConfig);
  useEffect(() => {
    if (!terminalSettingsConfig || !window.__HAOAGENT_TERMINAL__?.setRuntimeConfig) return;
    void window.__HAOAGENT_TERMINAL__.setRuntimeConfig({
      maxTerminals: terminalSettingsConfig.maxTerminals,
      powershellVersion: terminalSettingsConfig.powershellVersion,
      workspaceShellHistory: terminalSettingsConfig.workspaceShellHistory,
    }).catch(() => {});
  }, [
    terminalSettingsConfig?.maxTerminals,
    terminalSettingsConfig?.powershellVersion,
    terminalSettingsConfig?.workspaceShellHistory,
  ]);
  const { prefs: chatAppearance } = useChatAppearance();
  const toolOutputsRef = useRef<ReturnType<typeof useToolOutputs> | null>(null);
  const terminalOpHandlerRef = useRef<((op: TerminalBotOperationRequest) => void) | null>(null);
  const remote = useRemoteHosts(op => {
    if (op.hostId && ownsSession(op.channelId)) terminalOpHandlerRef.current?.(op);
  }, Boolean(child));
  const activateRemoteHost = useRemoteHostAutoConnect(
    remote,
    activeChannel?.archived ? undefined : activeChannel?.hostId,
    workspaceTarget?.kind === "project" ? workspaceTarget.project.hostId
      : workspaceTarget?.kind === "channel" && !workspaceTarget.channel.archived ? workspaceTarget.channel.hostId : undefined,
    projectSettings?.hostId,
  );
  const activeChannelRemoteHost = activeChannel?.hostId
    ? remote.hosts.find((host) => host.id === activeChannel.hostId)
    : undefined;
  useRemotePoolHosts(remote.hosts);
  const remoteCli = isRemoteCli(activeChannel);
  const activePool = useRemotePool(remoteCli ? activeChannelRemoteHost : undefined, activeChannelId);
  const detachedHostLoading = Boolean(child && activeChannel?.hostId && !remote.hostsReady && !remote.error);
  const remotePoolLoading = detachedHostLoading || activePool.loading;
  const activeRuntime = activeChannel?.session?.runtimeType;
  const syncComposerBotDefault = Boolean(
    !remoteCli && activeChannel && activeDmBot &&
    isBotPrimarySession(activeChannel, activeDmBot.id) && activeRuntime === activeDmBot.runtimeType
  );
  const sessionHealth = remoteCli ? activePool.runtimes : runtimes;
  const activeHealth = sessionHealth.find(r => r.type === activeRuntime);
  const remoteIssue = remoteCli && !remotePoolLoading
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
  const activeChannelRemoteContext = activeChannel?.hostId ? {
    hostId: activeChannel.hostId,
    host: activeChannelRemoteHost,
    onHostUnavailable: () => showToastMsg(tc("toast.remoteHostNotFound")),
  } : undefined;
  const floatingLocalDir = terminalPrefs.value.directory || terminalPrefs.home;
  const floatingCwd = activeChannel?.hostId
    ? resolveRemoteTerminalDir(activeChannel.workspaceRoot)
    : floatingLocalDir;
  const floating = useTerminals(
    "floating",
    floatingCwd,
    true,
    terminalPrefs.value.shell,
    true,
    undefined,
    activeChannelRemoteContext
  );
  useEffect(() => {
    if (!floating.available) return;
    const configured = resolveShortcutChord("terminal.toggleFloating", shortcutPrefs);
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.getModifierState("AltGraph") || document.querySelector('[aria-modal="true"]')) return;
      const matched = configured
        ? matchShortcutEvent(e, configured)
        : Boolean(
            terminalPrefs.value.key &&
              !e.metaKey &&
              !e.shiftKey &&
              e.ctrlKey &&
              e.altKey &&
              e.code === `Key${terminalPrefs.value.key}`
          );
      if (!matched) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) floating.toggle();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [floating.available, floating.toggle, shortcutPrefs, terminalPrefs.value.key]);
  const terminals = useTerminals(
    activeChannelId,
    activeTerminalDir,
    !away && !showSettings && workspaceView === "chat",
    terminalPrefs.value.shell,
    false,
    () => toolOutputsRef.current?.select(""),
    activeChannelRemoteContext,
    hasOwnBinding(shortcutPrefs, "terminal.toggleDock")
      ? resolveShortcutChord("terminal.toggleDock", shortcutPrefs)
      : undefined
  );
  const terminalsSelectRef = useRef(terminals.select);
  terminalsSelectRef.current = terminals.select;
  const terminalsUpdateRef = useRef(terminals.update);
  terminalsUpdateRef.current = terminals.update;
  const openLocalTerminalIds = useMemo(() => {
    const ids: string[] = [];
    for (const g of terminals.groups) {
      for (const p of g.panes) {
        if ((!p.hostId || Boolean(p.wslDistro)) && p.recoveryKind !== "readonly_history" && p.status !== "exited") {
          ids.push(p.id);
        }
      }
    }
    for (const g of floating.groups) {
      for (const p of g.panes) {
        if ((!p.hostId || Boolean(p.wslDistro)) && p.recoveryKind !== "readonly_history" && p.status !== "exited") {
          ids.push(p.id);
        }
      }
    }
    return ids;
  }, [terminals.groups, floating.groups]);
  useEffect(() => {
    window.__HAOAGENT_TERMINAL__?.reportOpenTabs?.(openLocalTerminalIds);
  }, [openLocalTerminalIds]);
  const handleGoToTerminalById = useCallback((paneId: string) => {
    for (const g of terminals.groups) {
      if (g.panes.some((p) => p.id === paneId)) {
        if (g.channelId !== activeChannelId) openChannelTabRef.current(g.channelId);
        toolOutputsRef.current?.select("");
        terminals.select(g.id, Boolean(terminals.expanded), JSON.stringify([g.channelId, g.root]));
        terminals.focus(paneId);
        return;
      }
    }
    for (const g of floating.groups) {
      if (g.panes.some((p) => p.id === paneId)) {
        floating.select(g.id, false, JSON.stringify(["floating", ""]));
        floating.focus(paneId);
        return;
      }
    }
  }, [activeChannelId, floating, terminals]);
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
    dsh: systemInfo?.settings.runtimeBinaryOverrides?.["dsh"] || undefined,
    antigravity: systemInfo?.settings.runtimeBinaryOverrides?.["antigravity"] || undefined,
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
      activeChannel?.worktreeBranch ? `Worktree · ${activeChannel.worktreeBranch}` : activeChannel?.type === "group" ? tc("terminal.groupWorkspace") : tc("terminal.currentSessionDir"),
      effectiveWorkspace
    );
    if (activeChannelProject?.root) {
      pushPreset(tc("terminal.projectPrefix", { name: activeChannelProject.name }), activeChannelProject.root);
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
  }, [activeChannel, activeChannelProject, activeDmBot, workspaceDir, terminalBinaryOverrides, systemInfo, tc]);
  const floatingAgentContext = useMemo<TerminalAgentContext>(() => {
    const presets: TerminalAgentDirectoryPreset[] = [];
    const floatDir = (terminalPrefs.value.directory || terminalPrefs.home || "").trim();
    if (floatDir) presets.push({ label: tc("terminal.floatingDir"), path: floatDir });
    if (!activeChannel?.hostId && workspaceDir && workspaceDir !== floatDir) presets.push({ label: tc("terminal.currentWorkspace"), path: workspaceDir });
    return {
      directoryPresets: presets,
      binaryOverrides: terminalBinaryOverrides,
      onOpenRuntimeSettings: () => openSettings("runtimes"),
    };
  }, [activeChannel?.hostId, terminalPrefs.value.directory, terminalPrefs.home, workspaceDir, terminalBinaryOverrides, tc]);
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
        workspaceLabel: tc("terminal.floatingLabel"),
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
          reason: entry.status === "cancelled" ? tc("terminal.aiCancelled") : tc("terminal.aiStatus", { status: entry.status }),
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
  }, [terminals.tabs, floating.tabs, toolOutputs.openEntries, toolOutputs.unreadKeys, channelMap, activeChannelId, terminals, floating, toolOutputs, tc]);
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
  const historyPrependScrollRef = useRef<{
    channelId: string;
    element: HTMLDivElement;
    snapshot: ReturnType<typeof captureHistoryPrependScroll>;
  } | null>(null);
  const skipAutoFollowRowsRef = useRef<MessageRecord[] | null>(null);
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
  const collapsedComposerRef = useRef<HTMLButtonElement>(null);
  const focusCollapsedComposerRef = useRef(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const fileUploadRef = useRef<HTMLInputElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const newSessionMenuRef = useRef<HTMLDivElement>(null);

  const focusComposer = useCallback(() => {
    setComposerCollapsed(false);
    requestAnimationFrame(() => composerRef.current?.focus());
  }, []);

  const collapseComposer = () => {
    setShowMentionMenu(false);
    setMentionQuery("");
    focusCollapsedComposerRef.current = true;
    setComposerCollapsed(true);
  };

  useLayoutEffect(() => {
    if (!composerCollapsed || !focusCollapsedComposerRef.current) return;
    focusCollapsedComposerRef.current = false;
    collapsedComposerRef.current?.focus({ preventScroll: true });
  }, [composerCollapsed]);

  useEffect(() => {
    writeComposerCollapsedPreference(composerCollapsed, window);
  }, [composerCollapsed]);

  const openComposerPrompt = useCallback((id: string) => {
    setComposerCollapsed(false);
    setSelectedPromptId(id);
  }, []);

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
        SIDEBAR_SECTION_STORAGE_KEY,
        serializeSidebarSectionState({ groupChatsOpen, botsOpen })
      );
    } catch {
      // ignore storage errors
    }
  }, [groupChatsOpen, botsOpen]);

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

  const revealChannelInSidebar = (channel: ChannelRecord | undefined) => {
    const target = resolveSidebarRevealTarget(channel);
    if (target === "groupChats") setGroupChatsOpen(true);
    else if (target === "bots" && channel) expandBot(channel.memberBotIds[0]);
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
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        (e.target as HTMLElement | null)?.closest?.(".monaco-editor, .monaco-diff-editor, .xterm, .term-screen")
      ) {
        return;
      }
      if (document.querySelector("[aria-modal=true]")) return;
      const target = e.target as HTMLElement | null;
      const isEditing =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        Boolean(target?.isContentEditable);
      const prefs = shortcutPrefsRef.current;

      if (matchShortcutEvent(e, resolveShortcutChord("app.globalSearch", prefs))) {
        e.preventDefault();
        setSearchScope("");
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("files.searchInWorkspace", prefs))) {
        e.preventDefault();
        setSideSource(undefined);
        closeSettings();
        setWorkspaceView("chat");
        setShowInspector(true);
        setInspectorTab("files");
        setInspectorSubviewRequest(null);
        setFileSearchFocusSignal((v) => v + 1);
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("app.toggleSidebar", prefs))) {
        e.preventDefault();
        setShowSidebar((v) => !v);
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("app.toggleInspector", prefs))) {
        e.preventDefault();
        setShowInspector((v) => !v);
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("app.openSettings", prefs))) {
        e.preventDefault();
        toggleSettings();
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("app.reopenClosedTab", prefs))) {
        e.preventDefault();
        reopenLastClosedTabRef.current();
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("browser.openNewTab", prefs))) {
        if ((e.target as Element | null)?.closest?.(".monaco-editor")) return;
        e.preventDefault();
        openBrowserTabRef.current();
        return;
      }
      if (matchShortcutEvent(e, resolveShortcutChord("files.navigateBack", prefs))) {
        if (activeFileTabIdRef.current && globalNavHistory.canGoBack) {
          e.preventDefault();
          navigateHistoryBackRef.current();
          return;
        }
      }
      if (matchShortcutEvent(e, resolveShortcutChord("files.navigateForward", prefs))) {
        if (activeFileTabIdRef.current && globalNavHistory.canGoForward) {
          e.preventDefault();
          navigateHistoryForwardRef.current();
          return;
        }
      }
      if (matchShortcutEvent(e, resolveShortcutChord("terminal.newTab", prefs))) {
        e.preventDefault();
        createTerminalTabRef.current();
        return;
      }
      if (!isEditing && matchShortcutEvent(e, resolveShortcutChord("app.closeActiveTab", prefs))) {
        if (activeBrowserTabIdRef.current) {
          e.preventDefault();
          closeBrowserTabRef.current(activeBrowserTabIdRef.current);
          return;
        }
        if (activeFileTabIdRef.current) {
          e.preventDefault();
          closeFileTabRef.current(activeFileTabIdRef.current);
          return;
        }
      }
      if (matchShortcutEvent(e, resolveShortcutChord("chat.focusComposer", prefs))) {
        if (!visibleChatIdRef.current) return;
        e.preventDefault();
        focusComposer();
        return;
      }
      if (!isEditing && matchShortcutEvent(e, resolveShortcutChord("chat.newGroup", prefs))) {
        e.preventDefault();
        setShowCreateGroup(true);
        return;
      }
      if (!isEditing && matchShortcutEvent(e, resolveShortcutChord("chat.newBot", prefs))) {
        e.preventDefault();
        setShowCreateBot(true);
        return;
      }
      if (!isEditing && matchShortcutEvent(e, resolveShortcutChord("app.toggleSkillsView", prefs))) {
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

  const showToastMsg = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 2600);
  }, []);

  const openOnboardingShowcase = useCallback(() => {
    onboardingOpenedFromHubRef.current = false;
    setManualOnboardingInitialStep("showcase");
    setOnboardingReturnStep(null);
    setManualOnboardingOpen(true);
  }, []);

  const openOnboardingResume = useCallback((step?: OnboardingStepId) => {
    onboardingOpenedFromHubRef.current = false;
    setManualOnboardingInitialStep(step);
    setOnboardingReturnStep(null);
    setManualOnboardingOpen(true);
  }, []);

  const applyOnboardingSettingsLocal = useCallback((patch: Parameters<typeof mergeOnboardingState>[1]) => {
    setSystemInfo((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        settings: {
          ...prev.settings,
          onboarding: mergeOnboardingState(prev.settings.onboarding, patch) ?? { version: ONBOARDING_SCHEMA_VERSION },
        },
      };
    });
  }, []);

  const flushGuideProgressPatch = useCallback(() => {
    if (guideSyncTimerRef.current) {
      clearTimeout(guideSyncTimerRef.current);
      guideSyncTimerRef.current = null;
    }
    const pending = guidePendingPatchRef.current;
    if (!pending.lastModuleId && !pending.progress) return;
    guidePendingPatchRef.current = {};
    // Serialize writes and keep the optimistic state instead of applying full response snapshots.
    guideWritesRef.current = guideWritesRef.current
      .then(async () => {
        await api.updateSettings({ onboarding: { version: ONBOARDING_SCHEMA_VERSION, guide: pending } });
      })
      .catch(() => {
        // Guide progress persistence is best-effort and never blocks navigation.
      });
  }, []);

  const scheduleGuideProgressPatch = useCallback((patch: OnboardingGuideStatePatch) => {
    const pending = guidePendingPatchRef.current;
    guidePendingPatchRef.current = mergeGuideStatePatches(pending, patch);
    applyOnboardingSettingsLocal({
      version: ONBOARDING_SCHEMA_VERSION,
      guide: patch,
    });
    if (guideSyncTimerRef.current) clearTimeout(guideSyncTimerRef.current);
    guideSyncTimerRef.current = setTimeout(flushGuideProgressPatch, 350);
  }, [applyOnboardingSettingsLocal, flushGuideProgressPatch]);

  // Persist the last guide update before the app or the guide workspace leaves
  // the tree. The debounce timer otherwise leaves a short window where a
  // close, route change, or renderer teardown can drop the user's progress.
  useEffect(() => {
    return () => flushGuideProgressPatch();
  }, [flushGuideProgressPatch]);

  useEffect(() => {
    if (workspaceView !== "onboarding") flushGuideProgressPatch();
  }, [workspaceView, flushGuideProgressPatch]);

  const startQuickStartFromHub = useCallback(() => {
    onboardingOpenedFromHubRef.current = true;
    scheduleGuideProgressPatch({ lastModuleId: "quickStart" });
    setManualOnboardingInitialStep("showcase");
    setOnboardingReturnStep(null);
    setManualOnboardingOpen(true);
  }, [scheduleGuideProgressPatch]);

  // Keep guide.progress.quickStart in sync once quick start is completed (refresh-safe double insurance).
  const settingsCompletedAt = systemInfo?.settings.onboardingCompletedAt;
  const settingsOnboarding = systemInfo?.settings.onboarding;
  const hasQuickStartCompletedAt = Boolean(settingsOnboarding?.guide?.progress?.quickStart?.completedAt);
  useEffect(() => {
    if (!isQuickStartCompleted({ onboardingCompletedAt: settingsCompletedAt, onboarding: settingsOnboarding })) return;
    const stamp = settingsCompletedAt || settingsOnboarding?.guide?.progress?.quickStart?.completedAt || "";
    if (!stamp || quickStartGuideSyncedForRef.current === stamp) return;
    if (hasQuickStartCompletedAt) {
      quickStartGuideSyncedForRef.current = stamp;
      return;
    }
    quickStartGuideSyncedForRef.current = stamp;
    scheduleGuideProgressPatch({
      progress: { quickStart: { completedAt: stamp } },
    });
  }, [settingsCompletedAt, settingsOnboarding, hasQuickStartCompletedAt, scheduleGuideProgressPatch]);

  const handleNavigateTourTarget = useCallback((target: OnboardingGuideTarget) => {
    // Pure UI-only preparation: opens tabs/panels/forms but never submits data or calls models.
    const plan = planTourTargetNavigation(target);
    if (plan.closeSettings) closeSettings();
    setTourNotificationsOpen(plan.showNotifications);
    if (!plan.showNotifications) setUserNotificationsOpen(false);
    if (plan.settingsTab) {
      openSettings(plan.settingsTab, plan.settingsTab === "bots" && target.anchor === "settings-bots-list" ? "" : undefined);
    }
    if (plan.workspaceView) {
      setActiveFileTabId("");
      setWorkspaceView(plan.workspaceView);
      if (plan.workspaceView === "chat" && !plan.openBrowser) {
        setActiveBrowserTabId("");
      }
      if (plan.workspaceView === "tasks" && target.anchor.startsWith("tasks-hub-")) {
        setTasksTab("items");
      }
    }
    if (plan.openBrowser) openBrowserTabRef.current(true);
    if (plan.showSidebar) setShowSidebar(true);
    if (plan.showInspector) setShowInspector(true);
    if (plan.inspectorTab) setInspectorTab(plan.inspectorTab);
    setTourInspectorRevealed(Boolean(plan.inspectorTab || plan.inspectorSubview));
    if (plan.collapseExpandedPanes) {
      terminals.setExpanded("");
      toolOutputs.setExpanded("");
    }
    setInspectorSubviewRequest(plan.showInspector ? { subview: plan.inspectorSubview ?? null } : null);
    setTourAutomationsCreateOpen(plan.openAutomationsCreate);
  }, [terminals, toolOutputs]);

  const tour = useOnboardingTour({
    guide: systemInfo?.settings.onboarding?.guide,
    navigationState: { showSettings, settingsTab, workspaceView },
    onNavigateTarget: handleNavigateTourTarget,
    onScheduleProgress: scheduleGuideProgressPatch,
    onFlushProgress: flushGuideProgressPatch,
    onLeaveTarget: () => {
      setTourNotificationsOpen(false);
      setTourAutomationsCreateOpen(false);
      setTourInspectorRevealed(false);
      setInspectorSubviewRequest(null);
    },
    onModuleCompleted: (mod) => {
      showToastMsg(tob("onboarding:tour.completeToast", { title: tob(mod.titleKey as never) }));
    },
    onReturnToHub: () => {
      closeSettings();
      closeNotifications();
      setWorkspaceView("onboarding");
    },
  });

  const handleOpenTourModuleFromHub = useCallback((mod: OnboardingGuideModuleDefinition) => {
    if (mod.runner === "tour") {
      flushGuideProgressPatch();
      tour.openModule(mod);
      return;
    }
    startQuickStartFromHub();
  }, [flushGuideProgressPatch, tour, startQuickStartFromHub]);

  const dismissOnboardingHint = useCallback((hintId: string) => {
    if (hintId === ONBOARDING_HINT_IDS.resumeSettings) {
      setOnboardingReturnStep(null);
    }
    setSystemInfo((prev) => {
      if (!prev) return prev;
      const nextHints = appendDismissedHint(prev.settings.onboarding?.dismissedHints, hintId);
      return {
        ...prev,
        settings: {
          ...prev.settings,
          onboarding: {
            ...(prev.settings.onboarding ?? {}),
            dismissedHints: nextHints,
          },
        },
      };
    });
    void api
      .updateSettings({
        onboarding: {
          dismissedHints: [hintId],
        },
      })
      .catch(() => {});
  }, []);

  const updateOnboardingChecklist = useCallback((patch: Partial<OnboardingChecklistState>) => {
    setSystemInfo((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        settings: {
          ...prev.settings,
          onboarding: {
            ...(prev.settings.onboarding ?? {}),
            checklist: {
              ...(prev.settings.onboarding?.checklist ?? {}),
              ...patch,
            },
          },
        },
      };
    });
    void api
      .updateSettings({
        onboarding: {
          checklist: patch,
        },
      })
      .catch(() => {});
  }, []);

  const markOnboardingFeatureExplored = useCallback(() => {
    const onboarding = systemInfo?.settings.onboarding;
    if (!onboarding?.version || onboarding.version < ONBOARDING_SCHEMA_VERSION) return;
    if (onboarding.checklist?.exploredFeature || exploredFeatureRecordedRef.current) return;
    exploredFeatureRecordedRef.current = true;
    updateOnboardingChecklist({ exploredFeature: true });
  }, [systemInfo?.settings.onboarding, updateOnboardingChecklist]);

  useEffect(() => {
    if (activeDispatchIds.size === 0) return;
    const onboarding = systemInfo?.settings.onboarding;
    if (!onboarding?.version || onboarding.version < ONBOARDING_SCHEMA_VERSION) return;
    if (onboarding.checklist?.firstDispatchSeen || firstDispatchRecordedRef.current) return;
    firstDispatchRecordedRef.current = true;
    updateOnboardingChecklist({ firstDispatchSeen: true });
  }, [activeDispatchIds, systemInfo?.settings.onboarding, updateOnboardingChecklist]);

  const showStarterChecklist = shouldShowOnboardingChecklist({
    settings: systemInfo?.settings,
  });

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
    setHistoryProjectId(undefined);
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
  // 后台创建的会话（如看板卡片自动起的会话）可能早于频道列表刷新到达，
  // 打开前若列表里还没有就拉一次最新频道列表兜底，避免点击后无会话可显示。
  const openChannelEnsured = async (channelId: string, promptId?: string) => {
    if (!channelId) return;
    if (!channelMap.has(channelId)) {
      try {
        const res = await api.listChannels();
        const found = res.channels.find((c) => c.id === channelId);
        if (!found) {
          showToastMsg(tc("toast.sessionMissingOrArchived"));
          return;
        }
        recordChannelUpsert(found);
        setChannels((prev) =>
          prev.some((c) => c.id === found.id)
            ? prev.map((c) => (c.id === found.id ? found : c))
            : [found, ...prev]
        );
      } catch {
        showToastMsg(tc("toast.sessionMissingOrArchived"));
        return;
      }
    }
    if (promptId) openComposerPrompt(promptId);
    openChannelTabRef.current(channelId);
  };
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
    if (channelId) void openChannelEnsured(channelId, approvalId);
  };
  const openNotificationChannelRef = useRef(openNotificationChannel);
  openNotificationChannelRef.current = openNotificationChannel;
  const openNotification = (notification: NotificationRecord) => {
    const pendingPrompt = !notification.resolvedAt && (
      notification.kind === "approval_requested" || notification.kind === "offer_requested"
    );
    const offer = notification.kind === "offer_requested" && offers.find(offer => offer.id === notification.refId);
    if (pendingPrompt && offer && offer.kind !== "draft_issue" && !away) {
      openComposerPrompt(offer.id);
      if (activeChannelId) openChannelTab(activeChannelId);
      else {
        closeSettings();
        setWorkspaceView("chat");
        setActiveFileTabId("");
        terminals.setExpanded("");
        toolOutputs.setExpanded("");
        if (browserLayoutModeRef.current === "full") setBrowserLayoutMode("pip");
      }
    } else {
      openNotificationChannel(notification.channelId, pendingPrompt ? notification.refId : undefined);
    }
    if (notification.kind === "github_pull") {
      setShowInspector(true);
      setInspectorTab("pr");
    }
  };

  const jumpToSession = (channelId: string) => {
    const target = channelMap.get(channelId);
    if (!target) {
      showToastMsg(tc("toast.sessionMissingOrArchived"));
      return;
    }
    revealChannelInSidebar(target);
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
      setSearchTarget(messageId ? { channelId, id: messageId } : null);
      return;
    }
    const archivedTarget = archivedChannels.find((ch) => ch.id === channelId);
    if (archivedTarget) {
      try {
        await api.restoreChannel(channelId);
        await refreshCore(false, { revalidate: true });
        revealChannelInSidebar(archivedTarget);
        setHistoryContext([]);
        openChannelTab(channelId);
        setSearchTarget(messageId ? { channelId, id: messageId } : null);
        showToastMsg(tc("toast.restoredArchivedAndLocated", { name: archivedTarget.name }));
      } catch (err) {
        showToastMsg(err instanceof Error ? err.message : tc("toast.cannotOpenArchived"));
      }
      return;
    }
    showToastMsg(tc("toast.historySessionMissing"));
  };

  const openFileInCenter = (bot: BotConfig, relPath: string, pin = false, line?: number, column?: number) => {
    saveVisibleChatScroll();
    const tabId = `file:${bot.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    closeSettings();
    setWorkspaceView("chat");
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (line || (pin && prev[existingIdx].isPreview)) {
          return prev.map((t, i) => (i === existingIdx ? { ...t, isPreview: false, jump: line ? { line, column } : undefined } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope: "bot",
        jump: line ? { line, column } : undefined,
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

  const openChannelFileInCenter = (
    channel: ChannelRecord,
    relPath: string,
    pin = false,
    scope: "channel" | "workspace" | "group-attachment" = "channel",
    line?: number,
    column?: number,
    jumpMeta?: { endLine?: number; endColumn?: number; highlight?: boolean; initialDiff?: boolean },
    activate = true,
  ) => {
    if (activate) saveVisibleChatScroll();
    if (!ownsSession(channel.id)) {
      if (activate) host?.focus(channel.id);
      return;
    }
    if (scope === "workspace") {
      setRecentWorkspacePaths((prev) => [relPath, ...prev.filter((path) => path !== relPath)].slice(0, 50));
    }
    const prefix = scope === "workspace" ? "wsfile" : scope === "group-attachment" ? "groupfile" : "chfile";
    const tabId = `${prefix}:${channel.id}:${relPath}`;
    const fileName = relPath.split("/").pop() || relPath;
    const nextJump = line
      ? { line, column, endLine: jumpMeta?.endLine, endColumn: jumpMeta?.endColumn, highlight: jumpMeta?.highlight, nonce: Date.now() }
      : undefined;
    if (activate) {
      closeSettings();
      setWorkspaceView("chat");
    }
    setOpenFileTabs((prev) => {
      const existingIdx = prev.findIndex((t) => t.tabId === tabId);
      if (existingIdx !== -1) {
        if (nextJump || jumpMeta?.initialDiff || (pin && prev[existingIdx].isPreview)) {
          return prev.map((t, i) => (i === existingIdx ? {
            ...t,
            isPreview: false,
            ...(nextJump ? { jump: nextJump } : {}),
            ...(jumpMeta?.initialDiff ? { initialDiff: true } : {}),
          } : t));
        }
        return prev;
      }
      const nextTab: OpenFileTab = {
        tabId,
        scope,
        jump: nextJump,
        botId: "",
        botName: channel.name,
        channelId: channel.id,
        channelName: channel.name,
        relPath,
        fileName,
        isPreview: !pin,
        isDirty: false,
        ...(jumpMeta?.initialDiff ? { initialDiff: true } : {}),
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
    if (activate) {
      terminals.setExpanded("");
      toolOutputs.setExpanded("");
      setActiveBrowserTabId("");
      setActiveFileTabId(tabId);
    }
  };

  const navigateToHistoryEntry = (entry: { channelId: string; scope: "workspace" | "channel" | "group-attachment"; relPath: string; line: number; column: number } | null) => {
    if (!entry) return;
    const targetChannel = channelMapRef.current.get(entry.channelId);
    if (!targetChannel) return;
    openChannelFileInCenter(targetChannel, entry.relPath, true, entry.scope, entry.line, entry.column, { highlight: true });
  };
  const navigateHistoryBack = () => navigateToHistoryEntry(globalNavHistory.back());
  const navigateHistoryForward = () => navigateToHistoryEntry(globalNavHistory.forward());
  const navigateHistoryBackRef = useRef(navigateHistoryBack);
  navigateHistoryBackRef.current = navigateHistoryBack;
  const navigateHistoryForwardRef = useRef(navigateHistoryForward);
  navigateHistoryForwardRef.current = navigateHistoryForward;

  const openChannelFileRef = useRef(openChannelFileInCenter);
  openChannelFileRef.current = openChannelFileInCenter;
  const channelMapRef = useRef(channelMap);
  channelMapRef.current = channelMap;

  useEffect(() => {
    if (!activeChannelId) return;
    const channelId = activeChannelId;
    return registerWorkspaceNavHost({
      channelId,
      fs: {
        async readFile(relPath) {
          try {
            const res = await api.readChannelFile(channelId, relPath, true);
            return typeof res.content === "string" ? res.content : null;
          } catch {
            return null;
          }
        },
        async pathsExist(relPaths) {
          try {
            const res = await api.checkWorkspacePathsExist(channelId, relPaths);
            return res.existing;
          } catch {
            return [];
          }
        },
        async searchIdentifier(query, opts) {
          const res = await api.searchWorkspaceFiles(
            channelId,
            { query, caseSensitive: true, wholeWord: true, maxResults: opts?.maxResults ?? 200, scopePath: opts?.scopePath },
            { signal: opts?.signal },
          );
          return res.files;
        },
      },
      openLocation(loc: NavLocation) {
        const targetChannel = channelMapRef.current.get(loc.channelId);
        if (!targetChannel) return;
        openChannelFileRef.current(
          targetChannel,
          loc.relPath,
          true,
          loc.scope,
          loc.line,
          loc.column,
          { endLine: loc.endLine, endColumn: loc.endColumn, highlight: true },
        );
      },
    });
  }, [activeChannelId]);

  const openGitChangesInCenter = (
    channel: ChannelRecord,
    opts: { scope: GitChangesScope; baseRef?: string; focusPath?: string },
    activate = true,
  ) => {
    if (activate) saveVisibleChatScroll();
    if (!ownsSession(channel.id)) {
      if (activate) host?.focus(channel.id);
      return;
    }
    const tabId = `gitchanges:${channel.id}`;
    const gitChanges = {
      scope: opts.scope,
      baseRef: opts.baseRef,
      focusPath: opts.focusPath,
      focusNonce: Date.now(),
    };
    if (activate) {
      closeSettings();
      setWorkspaceView("chat");
    }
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
    if (activate) {
      terminals.setExpanded("");
      toolOutputs.setExpanded("");
      setActiveBrowserTabId("");
      setActiveFileTabId(tabId);
    }
  };

  const openGitChangesRef = useRef(openGitChangesInCenter);
  openGitChangesRef.current = openGitChangesInCenter;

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
      !(await confirmDialog(tc("confirm.discardFile", { name: closing.fileName }), {
        title: tc("confirm.closeUnsavedTitle"),
        confirmLabel: tc("confirm.discardAction"),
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
      raw.push({ key: browserTabKey(bt.tabId), kind: "browser", browserTab: bt, title: bt.title || tc("browser.newTab"), active });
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
    tc,
  ]);

  const activateTerminal = (tab: ShellTab) => {
    const channel = channelMap.get(tab.channelId);
    if (!channel) return showToastMsg(tc("toast.terminalSessionMissing"));
    const owner = channel.type === "dm" ? botMap.get(channel.memberBotIds[0]) : undefined;
    const path = channel.type === "group" ? resolveChannelWorkspacePath(channel) : channel.workspaceRoot || (owner ? resolveBotWorkspacePath(owner) : "");
    if (tab.root !== path) return showToastMsg(tc("toast.terminalDirChanged"));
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
      !(await confirmDialog(tc("confirm.discardFiles", { count: dirty.length }), {
        title: tc("confirm.closeUnsavedTitle"),
        confirmLabel: tc("confirm.discardAction"),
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
      showToastMsg(tc("toast.closedOtherTabs", { count: keys.length }));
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
      showToastMsg(tc("toast.closedLeftTabs", { count: keys.length }));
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
      showToastMsg(tc("toast.closedRightTabs", { count: keys.length }));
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
      showToastMsg(tc("toast.closedTabs", { count: keys.length }));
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
    showToastMsg(tc("toast.noClosedTabsToRestore"));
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
      preferredMode: "full" | "split" | "pip" = "full",
      options?: {
        background?: boolean;
        applyHomepage?: boolean;
        spaceId?: string;
        ownerBotId?: string;
        openedBy?: "user" | "agent";
      }
    ): string => {
      const targetChannelId = channelIdOverride || activeChannelRef.current || "";
      const bPrefs = browserSettingsConfigRef.current;
      const targetChannel = targetChannelId ? channels.find((c) => c.id === targetChannelId) : undefined;
      const targetProject = targetChannel?.projectId
        ? projects.find((p) => p.id === targetChannel.projectId)
        : undefined;
      const effectiveUrl =
        url || (options?.applyHomepage ? sanitizeBrowserHomepage(bPrefs?.homepage) : "");
      const resolvedPart = resolveBrowserTabPartition(bPrefs, {
        profileId,
        repoRoot: targetProject?.root,
        workspaceRoot: targetChannel?.workspaceRoot,
      });
      const fallbackProfile = getBrowserProfileById(resolvedPart.profileId);
      const tabId = `bt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const nextTab: BrowserTabDescriptor = {
        tabId,
        channelId: targetChannelId,
        url: effectiveUrl,
        title: effectiveUrl
          ? (() => { try { return new URL(effectiveUrl).host.replace(/^www\./i, ""); } catch { return tc("browser.webPage"); } })()
          : tc("browser.newTab"),
        profileId: fallbackProfile.id,
        profilePartition: resolvedPart.partition || fallbackProfile.partition,
        loading: Boolean(effectiveUrl),
        isNewTab: !effectiveUrl,
        worktreeBranch: targetChannel?.worktreeBranch,
        controlOwner: "user",
        agentControlled: false,
        ...(options?.spaceId ? { spaceId: options.spaceId } : {}),
        ...(options?.ownerBotId ? { ownerBotId: options.ownerBotId } : {}),
        openedBy: options?.openedBy ?? "user",
      };
      setOpenBrowserTabs((prev) => [...prev, nextTab]);
      if (!options?.background) {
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
        if (!effectiveUrl) {
          window.setTimeout(() => browserHostRef.current?.focusAddressBar(tabId), 60);
        }
      }
      return tabId;
    },
    [tc, channels, projects]
  );

  const closeBrowserTab = useCallback((tabId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const next = openBrowserTabsRef.current.filter((t) => t.tabId !== tabId);
    setOpenBrowserTabs(next);
    setActiveBrowserTabId((curr) => (curr === tabId ? next[next.length - 1]?.tabId ?? "" : curr));
    setPinnedTabKeys((prev) => prev.filter((k) => k !== browserTabKey(tabId)));
  }, []);

  closeFileTabRef.current = (tabId: string) => { void closeFileTab(tabId); };
  closeBrowserTabRef.current = (tabId: string) => closeBrowserTab(tabId);
  openBrowserTabRef.current = (forTour = false) => {
    if (forTour && activeBrowserTabIdRef.current) return;
    openBrowserTab("", "default", undefined, "full", { applyHomepage: !forTour });
  };
  createTerminalTabRef.current = () => {
    if (terminals.available) terminals.create();
  };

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

  // Sync proxy, security guard, and download preferences to desktop main process
  useEffect(() => {
    const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
    if (!bridge?.supported) return;
    if (browserSettingsConfig?.proxy && bridge.syncProxyConfig) {
      void bridge.syncProxyConfig({
        global: browserSettingsConfig.proxy,
        overrides: browserSettingsConfig.profileProxyOverrides ?? {},
      }).catch(() => {});
    }
    if (browserSettingsConfig?.securityGuard && bridge.syncSecurityConfig) {
      void bridge.syncSecurityConfig({ guard: browserSettingsConfig.securityGuard }).catch(() => {});
    }
    if (browserSettingsConfig?.downloads && bridge.syncDownloadPrefs) {
      void bridge.syncDownloadPrefs(browserSettingsConfig.downloads).catch(() => {});
    }
  }, [browserSettingsConfig?.proxy, browserSettingsConfig?.profileProxyOverrides, browserSettingsConfig?.securityGuard, browserSettingsConfig?.downloads]);

  // Listen to desktop browser downloads, security guard blocks, and proxy auth failures
  useEffect(() => {
    const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
    if (!bridge?.supported) return;
    let cancelled = false;
    void bridge.listDownloads?.().then((items) => {
      if (!cancelled && Array.isArray(items)) setBrowserDownloads(items);
    }).catch(() => {});
    const offDl = bridge.onDownloadUpdated?.((record) => {
      setBrowserDownloads((prev) => {
        const next = [record, ...prev.filter((d) => d.id !== record.id)].slice(0, 100);
        return next;
      });
      void api.syncBrowserDownloads([record]).catch(() => {});
      if (record.state === "pending_approval" && !guardedDownloadIdsRef.current.has(record.id)) {
        guardedDownloadIdsRef.current.add(record.id);
        if (record.triggeredBy === "agent" && record.channelId) {
          void api
            .requestBrowserDownloadGuard({ channelId: record.channelId, download: record })
            .then((res) => {
              if (res.allowed) void bridge.approveDownload?.(record.id);
              else void bridge.denyDownload?.(record.id);
            })
            .catch(() => {
              void bridge.denyDownload?.(record.id);
            });
        } else {
          setManualDownloadGuard(record);
        }
      }
    });
    const offSec = bridge.onSecurityBlock?.((ev) => {
      setBrowserSecurityBlocksByPartition((prev) => {
        const list = prev[ev.partition] ?? [];
        return {
          ...prev,
          [ev.partition]: [ev, ...list.filter((item) => item.id !== ev.id)].slice(0, 50),
        };
      });
    });
    const offProxy = bridge.onProxyAuthFailed?.((ev) => {
      showToastMsg(i18n.t("settings:browser.proxy.authFailedToast", { host: ev.host, port: ev.port }));
    });
    return () => {
      cancelled = true;
      offDl?.();
      offSec?.();
      offProxy?.();
    };
  }, [showToastMsg]);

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
      // Claim op BEFORE executing so daemon cancels its 800ms headless fallback timer
      // and prevents double execution if fallback already fired or the op expired.
      try {
        const claimRes = await api.claimBrowserOp(op.opId);
        if (!claimRes?.claimed) return;
      } catch {
        return;
      }
      const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
      const { action } = op.payload;
      const spaceId = op.payload.spaceId?.trim() || op.botId || undefined;

      if (action === "open_tab") {
        const rawUrl = (op.payload.url || "").trim();
        if (rawUrl && !isSafeHttpOrFileUrl(rawUrl)) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.invalidUrl", { url: rawUrl }) });
          return;
        }
        const defaultAgentMode = window.innerWidth < 960 ? "pip" : "split";
        const createdId = openBrowserTab(
          rawUrl,
          op.payload.profile || "default",
          op.channelId,
          defaultAgentMode,
          { spaceId, ownerBotId: op.botId, openedBy: "agent" }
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
          await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.focusMissingTabId") });
          return;
        }
        const exists = openBrowserTabsRef.current.some((t) => t.tabId === op.tabId);
        if (!exists) {
          await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.tabNotFound") });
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
          await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.closeMissingTabId") });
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
      const autoOpenPlan = resolveAutoOpenTabForOp(op.payload);
      const gotoUrl = autoOpenPlan.url;
      if (isGotoNav && (!gotoUrl || !isSafeHttpOrFileUrl(gotoUrl))) {
        await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.invalidUrl", { url: gotoUrl }) });
        return;
      }

      // Locate or auto-open a browser tab for this channel (default to split view so chat stays visible!)
      const hadActiveBrowser = Boolean(activeBrowserTabIdRef.current);
      let targetTabId = op.tabId || "";
      let alreadyNavigatedByMount = false;
      if (!targetTabId) {
        const channelTabs = openBrowserTabsRef.current.filter((t) => t.channelId === op.channelId);
        const existing = op.payload.spaceId?.trim()
          ? channelTabs.find((t) => t.spaceId === op.payload.spaceId!.trim())
          : channelTabs.find((t) => t.spaceId === op.botId || t.ownerBotId === op.botId) ??
            channelTabs.find((t) => !t.spaceId && !t.ownerBotId);
        if (existing) {
          targetTabId = existing.tabId;
        } else {
          if (!autoOpenPlan.shouldAutoOpen || !gotoUrl || !isSafeHttpOrFileUrl(gotoUrl)) {
            if (autoOpenPlan.shouldAutoOpen && (!gotoUrl || !isSafeHttpOrFileUrl(gotoUrl))) {
              await api.submitBrowserOpResult(op.opId, { ok: false, error: i18n.t("browser:agentErrors.invalidUrl", { url: gotoUrl }) });
              return;
            }
            await api.submitBrowserOpResult(op.opId, {
              ok: false,
              error: i18n.t("browser:agentErrors.noSessionTab"),
            });
            return;
          }
          targetTabId = openBrowserTab(
            gotoUrl,
            op.payload.profile || "default",
            op.channelId,
            window.innerWidth < 960 ? "pip" : "split",
            { spaceId, ownerBotId: op.botId, openedBy: "agent" }
          );
          alreadyNavigatedByMount = autoOpenPlan.skipOpExecution;
        }
      }

      const targetTab = openBrowserTabsRef.current.find((t) => t.tabId === targetTabId);
      if (targetTab?.controlOwner === "human_takeover") {
        await api.submitBrowserOpResult(op.opId, {
          ok: false,
          code: "human_takeover",
          error: i18n.t("browser:agentErrors.humanTakeover"),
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
          } else if (autoOpenPlan.shouldAutoOpen && gotoUrl && isSafeHttpOrFileUrl(gotoUrl)) {
            browserHostRef.current?.navigateTab(targetTabId, gotoUrl);
          } else if (targetTab && !targetTab.url) {
            await api.submitBrowserOpResult(op.opId, {
              ok: false,
              error: i18n.t("browser:agentErrors.emptyTab"),
            });
            return;
          }
        }
        const guestId = await browserHostRef.current?.waitForGuestReady(targetTabId, 12_000);
        // Re-check takeover after waiting for guest readiness so queued ops never execute after takeover begins.
        if (openBrowserTabsRef.current.find((t) => t.tabId === targetTabId)?.controlOwner === "human_takeover") {
          await api.submitBrowserOpResult(op.opId, {
            ok: false,
            code: "human_takeover",
            error: i18n.t("browser:agentErrors.humanTakeover"),
          });
          return;
        }
        if (!guestId || !bridge?.execAgentOp) {
          if (bridge?.execHeadlessOp && op.channelId) {
            const headlessRes = await bridge.execHeadlessOp({
              channelId: op.channelId,
              spaceId,
              partition: targetTab?.profilePartition,
              op: op.payload,
            });
            await api.submitBrowserOpResult(op.opId, headlessRes);
            return;
          }
          await api.submitBrowserOpResult(op.opId, {
            ok: false,
            error: i18n.t("browser:agentErrors.unavailable"),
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

  const loadApprovals = (options?: ApiRequestOptions) =>
    refreshApprovals(async () => (await api.listPendingApprovals(options)).approvals);
  const loadNotifications = (options?: ApiRequestOptions) =>
    refreshNotifications(async () => (await api.listNotifications({ limit: 200 }, options)).notifications);
  const clearRuntimesRetry = () => {
    if (runtimesRetryTimerRef.current !== null) {
      window.clearTimeout(runtimesRetryTimerRef.current);
      runtimesRetryTimerRef.current = null;
    }
  };
  const refreshRuntimes = async (
    forceRefresh = false,
    types?: RuntimeType[]
  ): Promise<boolean> => {
    const uniqueTypes =
      types && types.length > 0 ? Array.from(new Set(types)) : undefined;
    if (!uniqueTypes) clearRuntimesRetry();
    const reqSeq = ++refreshRuntimesSeqRef.current;
    if (uniqueTypes) {
      for (const rt of uniqueTypes) {
        refreshRuntimeTypeSeqRef.current[rt] = reqSeq;
      }
    } else {
      refreshFullRuntimesSeqRef.current = reqSeq;
    }
    runtimesInFlightCountRef.current += 1;
    try {
      const rRes = await api.getRuntimesHealth(forceRefresh, uniqueTypes);
      if (uniqueTypes) {
        const targetSet = new Set(uniqueTypes);
        setRuntimes((prev) => {
          const next = new Map(prev.map((item) => [item.type, item]));
          for (const item of rRes.runtimes) {
            if (!targetSet.has(item.type)) {
              if (!next.has(item.type)) next.set(item.type, item);
              continue;
            }
            if (
              (refreshRuntimeTypeSeqRef.current[item.type] ?? 0) === reqSeq &&
              reqSeq > refreshFullRuntimesSeqRef.current
            ) {
              next.set(item.type, item);
            }
          }
          return Array.from(next.values());
        });
        return true;
      }
      if (reqSeq !== refreshFullRuntimesSeqRef.current) return true;
      setRuntimes((prev) => {
        const prevMap = new Map(prev.map((item) => [item.type, item]));
        const next: RuntimeHealthInfo[] = [];
        const seen = new Set<RuntimeType>();
        for (const item of rRes.runtimes) {
          seen.add(item.type);
          const typeSeq = refreshRuntimeTypeSeqRef.current[item.type] ?? 0;
          if (typeSeq > reqSeq && prevMap.has(item.type)) {
            next.push(prevMap.get(item.type)!);
          } else {
            next.push(item);
          }
        }
        for (const item of prev) {
          if (!seen.has(item.type) && (refreshRuntimeTypeSeqRef.current[item.type] ?? 0) > reqSeq) {
            next.push(item);
          }
        }
        return next;
      });
      if (reqSeq === refreshRuntimesSeqRef.current) {
        hasAppliedRuntimesRef.current = true;
        setHasAppliedRuntimes(true);
        runtimesRetryAttemptRef.current = 0;
        bootCallbacksRef.current?.onRuntimesReady?.(rRes.runtimes);
      }
      return true;
    } catch {
      if (
        !uniqueTypes &&
        !appUnmountedRef.current &&
        reqSeq === refreshRuntimesSeqRef.current &&
        !hasAppliedRuntimesRef.current &&
        runtimesRetryAttemptRef.current < 5
      ) {
        const delayMs = Math.min(5000, 1000 * 2 ** runtimesRetryAttemptRef.current);
        runtimesRetryAttemptRef.current += 1;
        runtimesRetryTimerRef.current = window.setTimeout(() => {
          runtimesRetryTimerRef.current = null;
          if (!appUnmountedRef.current && !hasAppliedRuntimesRef.current && runtimesInFlightCountRef.current === 0) {
            void refreshRuntimes(false);
          }
        }, delayMs);
      }
      return false;
    } finally {
      runtimesInFlightCountRef.current = Math.max(0, runtimesInFlightCountRef.current - 1);
    }
  };
  const clearCoreRetry = () => {
    if (coreRetryTimerRef.current !== null) {
      window.clearTimeout(coreRetryTimerRef.current);
      coreRetryTimerRef.current = null;
    }
  };
  type RefreshCoreOptions = { manualRetry?: boolean; abortPrevious?: boolean; revalidate?: boolean };
  const runRefreshCore = (
    forceRuntimeRefresh = false,
    options?: RefreshCoreOptions
  ): Promise<boolean> => {
    const coordinator = coreRefreshCoordinatorRef.current!;
    const shouldAbortPrevious = Boolean(
      options?.manualRetry || options?.abortPrevious || options?.revalidate || forceRuntimeRefresh
    );
    if (!shouldAbortPrevious && coordinator.inFlight) {
      return coordinator.run(async () => true, { abortPrevious: false });
    }
    clearCoreRetry();
    coreRetryPendingRef.current = false;
    return coordinator.run(
      async ({ signal }) => {
        const reqSeq = ++refreshCoreSeqRef.current;
        const startEpoch = channelMutationEpochRef.current;
        coreInFlightCountRef.current += 1;
        let releasedCoreFlight = false;
        const releaseCoreFlight = () => {
          if (releasedCoreFlight) return;
          releasedCoreFlight = true;
          coreInFlightCountRef.current = Math.max(0, coreInFlightCountRef.current - 1);
        };
        signal.addEventListener("abort", releaseCoreFlight, { once: true });
        void recoverProjectRuns().catch(error => showToastMsg(error.message));
        // Kick off runtime health check in parallel without blocking fast local SQLite data
        // (bots, projects, channels). Only await it when the caller explicitly requested a forced probe.
        const runtimeRefreshPromise = refreshRuntimes(forceRuntimeRefresh);
        const optionalReqOpts: ApiRequestOptions = {
          signal,
          timeoutMs: CORE_OPTIONAL_REQUEST_TIMEOUT_MS,
        };
        const requiredReqOpts: ApiRequestOptions = {
          signal,
          timeoutMs: CORE_REQUIRED_REQUEST_TIMEOUT_MS,
        };
        // Non-critical lists must never block or fail the startup boot gate.
        void settleOptionalCoreRequest(() =>
          refreshOffers(async () => (await api.listOffers({ status: "pending", allPending: true }, optionalReqOpts)).offers)
        );
        void settleOptionalCoreRequest(() => loadApprovals(optionalReqOpts));
        void settleOptionalCoreRequest(() => loadNotifications(optionalReqOpts));
        try {
          const [bRes, cRes, aRes, sRes, mRes] = await Promise.all([
            api.listBots(requiredReqOpts),
            api.listChannels(requiredReqOpts),
            api.listArchivedChannels(requiredReqOpts),
            api.getSystemInfo(requiredReqOpts),
            api.listMcpServers(requiredReqOpts),
          ]);
          // Drop superseded refresh responses so an older slow refresh never overwrites a newer one.
          if (signal.aborted || reqSeq !== refreshCoreSeqRef.current) {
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
          syncStartupPrefsFromServer(sRes.settings.startupAnimation);
          hasAppliedCoreRef.current = true;
          coreRetryAttemptRef.current = 0;
          coreRetryPendingRef.current = false;
          bootCallbacksRef.current?.onCoreError?.(null);
          bootCallbacksRef.current?.onCoreReady?.({ version: sRes.version });
          setMcpServers(mRes.servers);
          setDaemonError("");

          // 清理已不存在的会话与文件标签页，并在当前激活标签被删时平滑回退到剩余有效标签
          const validChannelIds = new Set(effectiveChannels.map((c) => c.id));
          setFinishedChannels((previous) => {
            const pruned = pruneFinishedChannels(previous, finishedChannelTimestampsRef.current, {
              validChannelIds,
            });
            return pruned === previous ? previous : new Set(pruned);
          });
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
          if (signal.aborted) {
            return false;
          }
          const errText = err instanceof Error ? err.message : String(err);
          setDaemonError(tc("ws.cannotConnectDaemon", { error: errText }));
          const failureAction = resolveCoreBootFailureAction({
            attempt: coreRetryAttemptRef.current,
            maxAttempts: STARTUP_CORE_RETRY_MAX_ATTEMPTS,
            manualRetry: options?.manualRetry,
            hasAppliedCore: hasAppliedCoreRef.current,
            isLatestSeq: reqSeq === refreshCoreSeqRef.current,
            isUnmounted: appUnmountedRef.current,
          });
          if (failureAction === "retry") {
            const delayMs = getCoreBootRetryDelayMs(coreRetryAttemptRef.current);
            coreRetryAttemptRef.current += 1;
            coreRetryTimerRef.current = window.setTimeout(() => {
              coreRetryTimerRef.current = null;
              if (appUnmountedRef.current || hasAppliedCoreRef.current) return;
              if (coreInFlightCountRef.current > 0) {
                // Defer instead of dropping so overlapping in-flight requests can never stall boot retry.
                coreRetryPendingRef.current = true;
                return;
              }
              void refreshCore();
            }, delayMs);
          } else if (failureAction === "error") {
            coreRetryPendingRef.current = false;
            bootCallbacksRef.current?.onCoreError?.(errText);
          }
          return false;
        } finally {
          signal.removeEventListener("abort", releaseCoreFlight);
          releaseCoreFlight();
          if (
            coreInFlightCountRef.current === 0 &&
            coreRetryPendingRef.current &&
            !appUnmountedRef.current &&
            !hasAppliedCoreRef.current &&
            coreRetryTimerRef.current === null
          ) {
            coreRetryPendingRef.current = false;
            void refreshCore();
          }
        }
      },
      { abortPrevious: shouldAbortPrevious, deadlineMs: CORE_HYDRATION_DEADLINE_MS }
    ).catch((err) => {
      if (err instanceof Error && err.name === "AbortError") {
        return false;
      }
      const errText = err instanceof Error ? err.message : String(err);
      setDaemonError(tc("ws.cannotConnectDaemon", { error: errText }));
      const failureAction = resolveCoreBootFailureAction({
        attempt: coreRetryAttemptRef.current,
        maxAttempts: STARTUP_CORE_RETRY_MAX_ATTEMPTS,
        manualRetry: options?.manualRetry,
        hasAppliedCore: hasAppliedCoreRef.current,
        isLatestSeq: true,
        isUnmounted: appUnmountedRef.current,
      });
      if (failureAction === "retry") {
        const delayMs = getCoreBootRetryDelayMs(coreRetryAttemptRef.current);
        coreRetryAttemptRef.current += 1;
        coreRetryTimerRef.current = window.setTimeout(() => {
          coreRetryTimerRef.current = null;
          if (appUnmountedRef.current || hasAppliedCoreRef.current) return;
          if (coreInFlightCountRef.current > 0) {
            coreRetryPendingRef.current = true;
            return;
          }
          void refreshCore();
        }, delayMs);
      } else if (failureAction === "error") {
        coreRetryPendingRef.current = false;
        bootCallbacksRef.current?.onCoreError?.(errText);
      }
      return false;
    });
  };
  const refreshCore = (
    forceRuntimeRefresh = false,
    options?: RefreshCoreOptions | RuntimeType[]
  ) => runRefreshCore(forceRuntimeRefresh, Array.isArray(options) ? undefined : options);
  const scheduleRefreshCore = () => {
    coreRefreshCoordinatorRef.current?.schedule(() => {
      if (!appUnmountedRef.current) {
        void refreshCore();
      }
    });
  };

  // Daemon-generated default session/branch names follow the daemon uiLocale.
  // After a language switch, wait for the locale PATCH and refresh channels so
  // existing default-named sessions are re-localized in the sidebar/tabs.
  const syncedLocaleRef = useRef(locale);
  useEffect(() => {
    if (syncedLocaleRef.current === locale) return;
    syncedLocaleRef.current = locale;
    void syncUiLocaleToDaemon(readLanguagePref()).then(() => refreshCore(false, { revalidate: true }));
  }, [locale]);

  useEffect(() => {
    appUnmountedRef.current = false;
    bootCallbacksRef.current?.registerCoreRetry?.(async () => {
      clearCoreRetry();
      coreRetryPendingRef.current = false;
      return await runRefreshCore(false, { manualRetry: true });
    });
    void refreshCore();
    const pendingStreamChunks = new BoundedStreamChunkBuffer();
    let streamFlushTimer: number | null = null;
    const onBrowserOnline = () => {
      scheduleRefreshCore();
    };
    window.addEventListener("online", onBrowserOnline);
    (window as unknown as { __HAOAGENT_PERF_METRICS__?: () => Record<string, unknown> }).__HAOAGENT_PERF_METRICS__ = () => ({
      coreRefresh: coreRefreshCoordinatorRef.current?.getMetrics() ?? null,
      streamBuffer: pendingStreamChunks.getMetrics(),
      dispatchProgressCount: dispatchProgressRef.current.size,
      finishedChannelsCount: finishedChannelTimestampsRef.current.size,
      rendererMemory: evaluateRendererMemory(readChromiumMemory()),
    });
    const stopMemoryMonitor = startRendererMemoryMonitor({
      onPressure: (snap) => {
        const key =
          snap.level === "critical"
            ? "common:memoryGuard.criticalWarning"
            : "common:memoryGuard.highWarning";
        showToastMsg(i18n.t(key, { usedMb: snap.usedMb }));
      },
    });

    const flushStreamChunks = () => {
      if (streamFlushTimer !== null) {
        window.clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      const { chunks: batch, droppedChannelIds } = pendingStreamChunks.drain();
      if (batch.length === 0 && droppedChannelIds.length === 0) return;
      const activeId = activeChannelRef.current;
      if (droppedChannelIds.includes(activeId) && activeId) {
        void syncChannelState(activeId);
      }
      if (batch.length === 0) return;
      const relevant = batch.filter((item) => item.channelId === activeId);
      if (relevant.length === 0) return;
      const byMessage = new Map<string, BufferedStreamChunk[]>();
      for (const item of relevant) {
        channelLedgerRef.current.markLiveWrite(item.messageId);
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
      pendingStreamChunks.push(chunk);
      if (streamFlushTimer === null) {
        streamFlushTimer = window.setTimeout(flushStreamChunks, 48);
      }
    };

    const wsSubscriptionChannelIds = () => {
      const ids = new Set<string>();
      if (activeChannelRef.current) ids.add(activeChannelRef.current);
      for (const chId of toolOutputsRef.current?.openChannelIds ?? []) {
        if (chId) ids.add(chId);
      }
      return Array.from(ids);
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
          setFinishedChannels((previous) => {
            const next = addFinishedChannel(previous, finishedChannelTimestampsRef.current, env.channelId);
            return next === previous ? previous : new Set(next);
          });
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
          scheduleRefreshCore();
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
      } else if (ev.type === "workspace.files_changed") {
        for (const p of ev.paths) {
          invalidateWorkspaceNavCaches(env.channelId, p);
        }
        setDiskChangeSignals((prev) => ({
          ...prev,
          [env.channelId]: (prev[env.channelId] ?? 0) + 1,
        }));
        // Incrementally refresh only affected directories in the active project tree without collapsing expanded folders.
        if (env.channelId === activeChannelRef.current && projectKeyRef.current) {
          const reqKey = projectKeyRef.current;
          const reqEpoch = projectExpandEpochRef.current;
          const affectedDirs = ev.dirs ?? [];
          if (ev.truncated || affectedDirs.includes("")) {
            refreshProject();
          } else {
            const expandedMap = projectExpandedDirsRef.current.key === reqKey ? projectExpandedDirsRef.current.dirs : {};
            for (const dir of affectedDirs) {
              if (!expandedMap[dir]) continue;
              void api.listChannelFiles(env.channelId, dir).then((sub) => {
                if (projectExpandEpochRef.current !== reqEpoch || projectKeyRef.current !== reqKey || sub.dirPath == null) {
                  return;
                }
                setProject((prev) => prev && prev.key === reqKey
                  ? { ...prev, data: { ...prev.data, tree: mergeLazySubtree(prev.data.tree, sub.dirPath!, sub.tree) } }
                  : prev);
              }).catch(() => {});
            }
          }
        }
      } else if (ev.type === "workspace.file_open_requested") {
        const target = channelMapRef.current.get(env.channelId);
        if (!target) return;
        if (ev.action === "changed") {
          openGitChangesRef.current(target, { scope: "all" }, ev.focus);
        } else if (ev.path) {
          openChannelFileRef.current(
            target,
            ev.path,
            true,
            "workspace",
            ev.line,
            ev.column,
            { initialDiff: ev.action === "diff" },
            ev.focus,
          );
        }
      } else if (ev.type === "queue.updated") {
        setChannelQueues((prev) => ({ ...prev, [env.channelId]: ev.queue }));
      } else if (ev.type === "dispatch.progress") {
        const now = Date.now();
        const existingRecord = dispatchProgressRef.current.get(ev.dispatchId);
        const entry: DispatchProgressEntry = {
          status: ev.status,
          activity: ev.activity,
          pendingApprovals: ev.pendingApprovals,
          needsHumanInput: ev.needsHumanInput,
        };
        if (existingRecord && isSameDispatchProgress(existingRecord.entry, entry)) {
          existingRecord.lastAccessedAt = now;
          return;
        }
        dispatchProgressRef.current.set(ev.dispatchId, {
          entry,
          updatedAt: now,
          lastAccessedAt: now,
        });
        pruneDispatchProgressMap(dispatchProgressRef.current, activeDispatchIdsRef.current, { now });
        if (!activeDispatchIdsRef.current.has(ev.dispatchId)) return;
        setDispatchProgressMap((prev) => {
          const next = new Map(prev);
          next.set(ev.dispatchId, entry);
          return next;
        });
      } else if (ev.type === "approval.requested") {
        setApprovals((prev) => [ev.approval, ...prev.filter((a) => a.id !== ev.approval.id)]);
        setNeedsYouRefreshSignal((n) => n + 1);
        if (ev.approval.actionType === "browser_human_takeover") {
          const takeoverTabId = typeof ev.approval.detail?.tabId === "string" ? ev.approval.detail.tabId : "";
          if (takeoverTabId) {
            setActiveBrowserTabId(takeoverTabId);
            setOpenBrowserTabs((prev) =>
              prev.map((t) => (t.tabId === takeoverTabId ? { ...t, controlOwner: "human_takeover" } : t))
            );
            if (browserLayoutModeRef.current === "pip") {
              setBrowserLayoutMode("split");
            }
          }
        }
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.id !== ev.approvalId));
        setSelectedPromptId(current => current === ev.approvalId ? "" : current);
        setNeedsYouRefreshSignal((n) => n + 1);
      } else if (ev.type === "offer.created") {
        if (ev.offer.kind === "hook_change" && !ev.offer.payload.action) {
          void refreshOffers(async () => (await api.listOffers({ status: "pending", allPending: true })).offers).catch(() => {});
          window.dispatchEvent(new Event("haoagent:hooks-changed"));
        } else {
          setOffers((prev) => [ev.offer, ...prev.filter((o) => o.id !== ev.offer.id)]);
        }
      } else if (ev.type === "offer.resolved") {
        setOffers((prev) => prev.filter((o) => o.id !== ev.offer.id));
        setSelectedPromptId(current => current === ev.offer.id ? "" : current);
        if (ev.offer.kind === "hook_change") window.dispatchEvent(new Event("haoagent:hooks-changed"));
        if (ev.offer.status === "accepted") {
          scheduleRefreshCore();
          setAutomationsRefreshSignal((n) => n + 1);
        }
      } else if (ev.type === "item.created" || ev.type === "item.updated" || ev.type === "item.commented") {
        setItemsRefreshSignal((n) => n + 1);
      } else if (ev.type === "automation.updated" || ev.type === "automation.triggered") {
        setAutomationsRefreshSignal((n) => n + 1);
      } else if (ev.type === "accounts.updated") {
        window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", { detail: ev }));
        if (ev.reason === "external" || ev.reason === "system-write") {
          void refreshRuntimes(false, ev.provider ? [ev.provider] : undefined);
        }
      } else if (ev.type === "group.digest.updated") {
        window.dispatchEvent(new CustomEvent("haoagent:group-digest-updated", { detail: ev }));
      } else if (ev.type === "runtimes.updated") {
        void refreshRuntimes(false, ev.types && ev.types.length > 0 ? ev.types : undefined);
      } else if (ev.type === "boot.progress") {
        bootCallbacksRef.current?.onBootProgress?.(ev);
        if (
          ev.runtimesWarmupStatus === "done" &&
          !hasAppliedRuntimesRef.current &&
          runtimesInFlightCountRef.current === 0
        ) {
          void refreshRuntimes(false);
        }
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
            const localized = localizeNotification(n);
            void showSystemNotification(
              {
                id: n.id,
                title: localized.title,
                body: localized.body,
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
        channelLedgerRef.current.clearTombstone(ev.message.id);
        channelLedgerRef.current.markLiveWrite(ev.message.id);
        setMessages((prev) =>
          prev.some((m) => m.id === ev.message.id) ? prev : [...prev, ev.message]
        );
      } else if (ev.type === "message.updated") {
        channelLedgerRef.current.markLiveWrite(ev.message.id);
        setMessages((prev) => prev.some((m) => m.id === ev.message.id)
          ? prev.map((m) => m.id === ev.message.id ? ev.message : m)
          : [...prev, ev.message]);
      } else if (ev.type === "message.suppressed") {
        channelLedgerRef.current.addTombstone(ev.messageId);
        setMessages((prev) => prev.filter((m) => m.id !== ev.messageId));
      } else if (ev.type === "message.runtime_notice") {
        channelLedgerRef.current.markLiveWrite(ev.messageId);
        setMessages(previous => previous.map(message => message.id === ev.messageId
          ? { ...message, runtimeNotice: ev.notice, runtimeNoticeMeta: ev.notice ? ev.meta : undefined } : message));
      } else if (ev.type === "message.tool") {
        channelLedgerRef.current.markLiveWrite(ev.messageId);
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
        channelLedgerRef.current.markLiveWrite(ev.messageId);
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
        channelLedgerRef.current.markLiveWrite(ev.messageId);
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
                  error: ev.error,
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
        bootCallbacksRef.current?.onWsConnected?.();
        const recovered = prevPhase === "reconnecting" || prevPhase === "disconnected";
        if (recovered) {
          setWsReconnectedNotice(true);
          if (reconnectBannerTimerRef.current) clearTimeout(reconnectBannerTimerRef.current);
          reconnectBannerTimerRef.current = setTimeout(() => {
            setWsReconnectedNotice(false);
          }, 3500);
          scheduleRefreshCore();
          const currentChannelId = activeChannelRef.current;
          if (currentChannelId) {
            void syncChannelState(currentChannelId);
          }
        } else {
          if (!hasAppliedCoreRef.current && coreInFlightCountRef.current === 0) {
            void refreshCore();
          }
          void Promise.allSettled([loadApprovals(), loadNotifications()]);
          if (!hasAppliedRuntimesRef.current && runtimesInFlightCountRef.current === 0) {
            void refreshRuntimes(false);
          }
        }
      } else {
        setWsReconnectedNotice(false);
      }
    }, {
      initialSubscription: {
        channelIds: wsSubscriptionChannelIds(),
        globalEvents: [...DEFAULT_RENDERER_GLOBAL_EVENTS],
      },
      onResyncRequired: (channelId) => {
        if (!channelId || channelId === activeChannelRef.current) {
          const target = activeChannelRef.current;
          if (target) void syncChannelState(target);
          return;
        }
        if (toolOutputsRef.current?.openChannelIds.includes(channelId)) {
          void toolOutputsRef.current.syncChannel(channelId);
        }
      },
    });
    wsHandleRef.current = disconnect;
    return () => {
      appUnmountedRef.current = true;
      stopMemoryMonitor();
      window.removeEventListener("online", onBrowserOnline);
      delete (window as unknown as { __HAOAGENT_PERF_METRICS__?: unknown }).__HAOAGENT_PERF_METRICS__;
      coreRefreshCoordinatorRef.current?.abort();
      bootCallbacksRef.current?.registerCoreRetry?.(null);
      clearCoreRetry();
      coreRetryPendingRef.current = false;
      clearRuntimesRetry();
      if (streamFlushTimer !== null) {
        window.clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      pendingStreamChunks.clear();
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
    options?: { notifyOnError?: boolean }
  ) => {
    const history = channelHistoryRef.current;
    if (history?.channelId !== channelId) return;
    const syncVersion = ++history.syncVersion;
    const isCurrent = () => channelHistoryRef.current === history &&
      activeChannelRef.current === channelId && history.syncVersion === syncVersion;
    // 记录请求发起时间戳与本地已有消息 id，交给 ChannelStateLedger 做单调快照合并，
    // 确保迟到快照不会覆写新到达的流式增量、不会回退终态消息、也不会复活已抑制消息。
    const requestedAt = Date.now();
    const existedBeforeSync = new Set(
      messageRowsRef.current
        .filter((message) => message.channelId === channelId)
        .map((message) => message.id)
    );
    try {
      const [msgRes, queueRes, statsRes] = await Promise.all([
        readLatestMessageHistory(
          (before) => api.listMessages(channelId, { before }),
          history.range?.newestId,
          isCurrent,
        ),
        api.listChannelQueue(channelId).catch(() => null),
        api.getChannelStats(channelId).catch(() => null),
        toolOutputsRef.current?.syncChannel(channelId),
      ]);
      if (!isCurrent() || !msgRes) return;
      if (statsRes?.stats) {
        setChannelStats(statsRes.stats);
      }
      setMessages((previous) =>
        reconcileChannelSnapshot(previous, msgRes.messages, {
          channelId,
          requestedAt,
          ledger: channelLedgerRef.current,
          existedBeforeSync,
          snapshotOldestId: msgRes.messages[0]?.id,
          shouldKeepLocalOnly: shouldKeepLocalOnlyMessage,
          blocksCompleteness,
        })
      );
      history.range = extendMessageHistoryRange(history.range, msgRes);
      setHistoryHasMore(history.range.hasMore);
      if (queueRes) {
        setChannelQueues((prev) => ({ ...prev, [channelId]: queueRes.queue }));
      }
      setLoadedChannelId(channelId);
    } catch (err) {
      if (isCurrent() && options?.notifyOnError) {
        showToastMsg(tc("toast.refreshProgressFailed", { error: err instanceof Error ? err.message : String(err) }));
      }
    }
  };

  const loadEarlierMessages = async () => {
    const history = channelHistoryRef.current;
    const channelId = activeChannelRef.current;
    const before = history?.range?.oldestId;
    if (!before || history?.channelId !== channelId || !history.range?.hasMore || history.loadingOlder) return;
    const isCurrent = () => channelHistoryRef.current === history && activeChannelRef.current === channelId;
    history.loadingOlder = true;
    setLoadingOlder(true);
    try {
      const page = await api.listMessages(channelId, { before });
      if (!isCurrent()) return;
      const element = chatScrollRef.current;
      if (element && visibleChatIdRef.current === channelId) {
        cancelScrollAnimation(element);
        autoFollowRef.current = false;
        historyPrependScrollRef.current = { channelId, element, snapshot: captureHistoryPrependScroll(element) };
      }
      setMessages((previous) => prependMessageHistory(previous, page.messages, (id) => channelLedgerRef.current.isTombstoned(id)));
      history.range = extendMessageHistoryRange(history.range, page, before);
      setHistoryHasMore(history.range.hasMore);
    } catch {
      if (isCurrent()) showToastMsg(tc("message.loadEarlierFailed"));
    } finally {
      if (isCurrent()) {
        history.loadingOlder = false;
        setLoadingOlder(false);
      }
    }
  };

  const handleReconnectNow = () => {
    wsHandleRef.current?.reconnectNow();
  };

  const handleRefreshProgress = async () => {
    await refreshCore(false, { revalidate: true });
    if (activeChannelRef.current) {
      await syncChannelState(activeChannelRef.current, { notifyOnError: true });
      showToastMsg(tc("toast.refreshedSessionState"));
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

  const openToolOutputChannelSignature = toolOutputs.openChannelIds.join("\0");
  useEffect(() => {
    const channelIds = new Set<string>();
    if (activeChannelId) channelIds.add(activeChannelId);
    if (openToolOutputChannelSignature) {
      for (const chId of openToolOutputChannelSignature.split("\0")) {
        if (chId) channelIds.add(chId);
      }
    }
    wsHandleRef.current?.setSubscription({
      channelIds: Array.from(channelIds),
      globalEvents: [...DEFAULT_RENDERER_GLOBAL_EVENTS],
    });
  }, [activeChannelId, openToolOutputChannelSignature]);

  useEffect(() => {
    setHistoryContext([]);
    setHistoryHasMore(false);
    setLoadingOlder(false);
    loadedChannelIdRef.current = "";
    setLoadedChannelId("");
    if (!activeChannelId) {
      setMessages([]);
      setShowScrollBottom(false);
      return;
    }
    channelHistoryRef.current = { channelId: activeChannelId, syncVersion: 0 };
    void syncChannelState(activeChannelId);
    return () => { channelHistoryRef.current = null; };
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

  useLayoutEffect(() => {
    const pending = historyPrependScrollRef.current;
    if (!pending) return;
    historyPrependScrollRef.current = null;
    const { channelId, element, snapshot } = pending;
    if (channelId !== visibleChatId || element !== chatScrollRef.current) return;
    skipAutoFollowRowsRef.current = messageRows;
    element.scrollTop = resolveHistoryPrependScrollTop(element, snapshot);
    const nearBottom = isNearBottom(element.scrollHeight, element.scrollTop, element.clientHeight);
    setShowScrollBottom(!nearBottom);
    saveVisibleChatScroll(element);
  }, [messageRows, loadingOlder, visibleChatId]);

  useEffect(() => {
    if (skipAutoFollowRowsRef.current === messageRows) {
      skipAutoFollowRowsRef.current = null;
      return;
    }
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
  }, [messageRows, visibleChatId, loadedChannelId, loadingOlder]);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !visibleChatId || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (
        visibleChatIdRef.current !== visibleChatId ||
        loadedChannelIdRef.current !== visibleChatId ||
        pendingRestoreChannelRef.current ||
        programmaticScrollRef.current
      ) return;
      if (autoFollowRef.current) {
        scrollToBottom(false);
      } else {
        setShowScrollBottom(!isNearBottom(el.scrollHeight, el.scrollTop, el.clientHeight));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleChatId]);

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
    const anchorOffset = Math.min(180, container.clientHeight * 0.35);
    const currentId = findUserMessageAtScrollAnchor(container, anchorOffset) ?? userMessages[0].id;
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
          showToastMsg(tc("toast.fileTooLargeSkipped", { name: resolvedName }));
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
        showToastMsg(tc("toast.largeImagesWarning", { count: largeCount }));
      } else {
        showToastMsg(tc("toast.attachedFilesPendingUpload", { count: prepared.length }));
      }
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : tc("toast.readFileFailed"));
    } finally {
      setUploadingFiles(false);
    }
  };

  const handleComposerPastedFiles = (files: File[], meta?: { skippedDirectoryCount: number }) => {
    if (meta?.skippedDirectoryCount) {
      showToastMsg(files.length > 0 ? tc("toast.skippedFoldersSome") : tc("toast.folderPasteUnsupported"));
    }
    if (files.length > 0) void handleUploadFiles(files, { fromPaste: true });
  };

  const collapsedPasteRef = useRef<(event: ClipboardEvent) => void>(() => {});
  collapsedPasteRef.current = (event) => {
    const target = event.target;
    const clipboard = event.clipboardData;
    if (!composerCollapsed || !visibleChatId || event.defaultPrevented || !clipboard ||
        document.querySelector("[aria-modal=true], dialog[open]")) return;
    if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, [role=textbox]"))) return;

    const { files, skippedDirectoryCount } = extractClipboardFiles(clipboard);
    const plainText = clipboard.getData("text/plain");
    const html = clipboard.getData("text/html");
    let richImages: File[] = [];
    if (isRichMessageClipboardHtml(html)) {
      richImages = extractHtmlEmbeddedImages(html);
      if (!richImages.length) richImages = files.filter(file => file.type.startsWith("image/"));
    }
    const attachments = richImages.length ? richImages : files;
    if (!richImages.length && !shouldAttachPastedFiles({ files, plainText, html })) {
      if (skippedDirectoryCount && !plainText.trim() && !html.trim()) {
        event.preventDefault();
        handleComposerPastedFiles([], { skippedDirectoryCount });
      }
      return;
    }
    event.preventDefault();
    if (richImages.length && plainText) {
      setDraft(prior => prior ? `${prior}\n\n${plainText}` : plainText);
    }
    focusComposer();
    handleComposerPastedFiles(attachments, { skippedDirectoryCount });
  };

  useEffect(() => {
    if (!composerCollapsed || !visibleChatId) return;
    const onPaste = (event: ClipboardEvent) => collapsedPasteRef.current(event);
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [composerCollapsed, visibleChatId]);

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
      throw new Error(tc("toast.uploadAttachmentFailed"));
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

  const messageAttachmentSource = (channelId: string, attachment: AttachmentRecord) => {
    const channel = channelMap.get(channelId);
    // Unscoped uploads and delivered copies live with the local bot or group.
    if (channel?.hostId && !attachment.scope) {
      const botId = channel.type === "dm" ? channel.memberBotIds[0] : undefined;
      return {
        url: botId ? getBotFileRawUrl(botId, attachment.path) : getChannelFileRawUrl(channelId, attachment.path, "group"),
        remote: false,
      };
    }
    return { url: getChannelFileRawUrl(channelId, attachment.path, attachment.scope), remote: Boolean(channel?.hostId) };
  };

  const openMessageImageLightbox = (
    channelId: string,
    attachments: AttachmentRecord[],
    targetIdxInMsg: number
  ) => {
    const imgEntries: Array<{ origIdx: number; item: LightboxImageItem }> = [];
    attachments.forEach((att, idx) => {
      if (isImageAttachment(att)) {
        const { url, remote } = messageAttachmentSource(channelId, att);
        imgEntries.push({
          origIdx: idx,
          item: {
            src: url,
            remote,
            name: att.name || att.path,
            size: att.size,
          },
        });
      }
    });
    const matchedIdx = imgEntries.findIndex((entry) => entry.origIdx === targetIdxInMsg);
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
      remote: item.remote,
      name: item.name,
    }));
    const index = Math.max(0, images.findIndex((image) => image.src === target.url));
    setLightboxState({ images, index });
  };

  const handleBrowserSendToChat = (payload: BrowserChatCapturePayload) => {
    if (!activeChannelId) {
      showToastMsg(tc("toast.openSessionBeforeAttach"));
      return;
    }
    if (payload.recording) {
      if (payload.recording.channelId !== activeChannelId) {
        showToastMsg(tc("toast.sessionSwitchedCaptureSkipped"));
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
        showToastMsg(tc("toast.screenshotAttachFailed"));
      }
    }
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    focusComposer();
    showToastMsg(tc("toast.attachedToComposer"));
  };

  const detectComposerDropKind = (dt: DataTransfer | null): null | "files" | "tree" => {
    if (!dt) return null;
    if (hasFileTreeDragMime(dt)) return "tree";
    if (dt.types && Array.from(dt.types).includes("Files")) return "files";
    return null;
  };

  const handleComposerDragEnter = (e: React.DragEvent<HTMLElement>) => {
    const kind = detectComposerDropKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    setComposerCollapsed(false);
    composerDragDepthRef.current += 1;
    setComposerDragOver(kind);
  };

  const handleComposerDragOver = (e: React.DragEvent<HTMLElement>) => {
    const kind = detectComposerDropKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (composerDragOver !== kind) setComposerDragOver(kind);
  };

  const handleComposerDragLeave = (e: React.DragEvent<HTMLElement>) => {
    const kind = detectComposerDropKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    composerDragDepthRef.current = Math.max(0, composerDragDepthRef.current - 1);
    if (composerDragDepthRef.current === 0) {
      setComposerDragOver(null);
    }
  };

  const handleTreePayloadDroppedInComposer = async (payload: FileTreeDragPayload, forcePathOnly: boolean) => {
    const sameWorkspace =
      Boolean(activeChannel) &&
      payload.scope.kind === "channels" &&
      payload.scope.id === activeChannel!.id;
    const imageItems = forcePathOnly
      ? []
      : payload.items.filter((item) => item.type === "file" && isImageFileName(item.name));
    const refItems = forcePathOnly
      ? payload.items
      : payload.items.filter((item) => !(item.type === "file" && isImageFileName(item.name)));

    const fallbackRefItems = [...refItems];
    if (imageItems.length > 0) {
      const filesToAttach: File[] = [];
      for (const item of imageItems) {
        try {
          const url =
            payload.scope.kind === "channels"
              ? getChannelFileRawUrl(payload.scope.id, item.relPath, payload.scope.workspace ? "workspace" : undefined)
              : getBotFileRawUrl(payload.scope.id, item.relPath);
          const remote = payload.scope.kind === "channels" && Boolean(channelMap.get(payload.scope.id)?.hostId);
          const resp = await fetchPreviewFile(url, { remote });
          const blob = await resp.blob();
          filesToAttach.push(new File([blob], item.name, { type: blob.type || "image/png" }));
        } catch {
          fallbackRefItems.push(item);
        }
      }
      if (filesToAttach.length > 0) {
        void handleUploadFiles(filesToAttach);
      }
    }

    if (fallbackRefItems.length > 0) {
      const text = formatTreeDropReferences(fallbackRefItems, !sameWorkspace);
      const isVisibleChannel = visibleChatIdRef.current === activeChannelId;
      if (isVisibleChannel && composerRef.current) {
        composerRef.current.insertText(text);
      } else {
        setDraft((prior) => `${prior}${prior && !/\s$/.test(prior) ? " " : ""}${text} `);
      }
      if (isVisibleChannel) focusComposer();
    }
  };

  const handleComposerDrop = (e: React.DragEvent<HTMLElement>) => {
    const kind = detectComposerDropKind(e.dataTransfer);
    if (!kind) return;
    setComposerCollapsed(false);
    e.preventDefault();
    composerDragDepthRef.current = 0;
    setComposerDragOver(null);
    if (kind === "tree") {
      const payload = parseFileTreeDragPayload(e.dataTransfer);
      clearActiveFileTreeDrag();
      if (payload && payload.items.length > 0) {
        void handleTreePayloadDroppedInComposer(payload, e.shiftKey);
      }
      return;
    }
    const { files, skippedDirectoryCount } = extractClipboardFiles(e.dataTransfer);
    if (skippedDirectoryCount > 0) {
      showToastMsg(files.length > 0 ? tc("toast.skippedFoldersSome") : tc("toast.folderDropUnsupported"));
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
      showToastMsg(res.steeredInTurn ? tc("toast.steeredInTurn") : tc("toast.interruptedAndSteered"));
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
        hasAppliedRuntimesRef.current = true;
        setHasAppliedRuntimes(true);
        runtimesRetryAttemptRef.current = 0;
        clearRuntimesRetry();
        bootCallbacksRef.current?.onRuntimesReady?.(rRes.runtimes);
      }
      const summary = summarizeCliUpdateCheck(rRes.runtimes);
      showToastMsg(summary.message);
    } catch {
      showToastMsg(tc("toast.checkUpdatesFailed"));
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
    if (!ownsSession(activeChannelId) || pendingSends.current.has(activeChannelId) || preparingRemoteSends.current.has(activeChannelId)) return;
    const text = draft.trim();
    const attached = pendingAttachments[activeChannelId] ?? [];
    const replyTarget = replyTargets[activeChannelId] ?? null;
    if ((!text && !codeRefs.items.length && attached.length === 0) || !activeChannelId) return;
    if (attached.some((a) => a.uploading)) {
      showToastMsg(tc("toast.attachmentUploadingWait"));
      return;
    }
    if (activeChannel?.hostId) {
      const hostId = activeChannel.hostId;
      preparingRemoteSends.current.add(activeChannelId);
      try {
        const hosts = child ? await remote.refresh() : remote.hosts;
        if (!hosts) return showToastMsg(tm("remoteHostsLib.readHostFailed"));
        let remoteHost = hosts.find(host => host.id === hostId);
        if (!remoteHost) return showToastMsg(tc("toast.linkedRemoteHostNotFound"));
        if (remoteHost.state !== "connected") {
          try { await api.connectRemoteHost(remoteHost.id, "demand"); }
          finally {
            const refreshed = await remote.refresh();
            const next = refreshed?.find(host => host.id === hostId);
            if (next) remoteHost = next;
          }
        }
        if (remoteCli) {
          const pool = await loadRemotePool(remoteHost);
          const runtime = pool.runtimes.find(r => r.type === activeRuntime);
          const issue = pool.error || remoteRuntimeIssue(runtime);
          if (issue) return showToastMsg(issue);
          const model = activeChannel?.session?.model;
          if (model && !runtime?.models?.some(m => m.id === model)) return showToastMsg(tc("toast.modelNotInRemoteList"));
        }
        if ((Object.keys(sendInputs) as (keyof typeof sendInputs)[]).some(key => currentSendInputs.current[key] !== sendInputs[key])) {
          return showToastMsg(tc("toast.sessionOrDraftChanged"));
        }
      } catch (error) {
        return showToastMsg(error instanceof Error ? error.message : String(error));
      } finally {
        preparingRemoteSends.current.delete(activeChannelId);
      }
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
          return showToastMsg(tc("toast.sessionOrDraftChanged"));
        }
        codeRefs.setStale(stale);
        if (
          stale.size &&
          !(await confirmDialog(tc("confirm.staleRefsMessage", { count: stale.size }), {
            title: tc("confirm.staleRefsTitle"),
            confirmLabel: tc("confirm.sendAnyway"),
          }))
        ) {
          return;
        }
        if ((Object.keys(sendInputs) as (keyof typeof sendInputs)[]).some(key => currentSendInputs.current[key] !== sendInputs[key])) {
          return showToastMsg(tc("toast.sessionOrDraftChanged"));
        }
        references = formatReferences(codeRefs.items, stale);
      } finally {
        checkingRefs.current.delete(activeChannelId);
      }
    }
    const baseContent =
      [text, references].filter(Boolean).join("\n\n") ||
      tc("composer.attachmentOnlyPrompt", { count: attached.length, names: attached.map((a) => a.name || a.path).join(tc("welcome.listSeparator")) });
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
        showToastMsg(awaitingInitialization ? tc("toast.queuedWorktreeInit") : tc("toast.queuedWithPosition", { count: res.queueLength ?? 1 }));
      } else if (mode === "steer") {
        showToastMsg(res.steeredInTurn ? tc("toast.steeredInTurn") : tc("toast.interruptedAndSteered"));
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
          .map((att) => messageAttachmentSource(copyChannelId, att))
      : [];
    if (!text && imageSources.length === 0) {
      showToastMsg(tc("toast.noCopyableText"));
      return;
    }
    try {
      const result = await copyRichMessageToClipboard({ text, imageSources });
      setCopiedMessageId(message.id);
      setTimeout(() => {
        setCopiedMessageId((cur) => (cur === message.id ? null : cur));
      }, 1800);
      let toast = tc("toast.copiedMessage");
      if (result.copiedImages > 0) {
        const skipped = result.skippedImages > 0 ? tc("toast.copiedSkippedImages", { count: result.skippedImages }) : "";
        toast = text ? tc("toast.copiedTextAndImages", { skipped }) : tc("toast.copiedImages", { skipped });
      } else if (result.imageError) {
        toast = text ? tc("toast.copiedTextImageFailed") : tc("toast.imageCopyFailed");
      }
      showToastMsg(toast);
    } catch {
      showToastMsg(tc("toast.copyFailedManual"));
    }
  };

  const handleQuoteMessage = (message: MessageRecord, senderName: string) => {
    if (!activeChannelId) return;
    const preview = buildQuotePreview(message.content || formatMessageError(message.error) || "", 160) || tc("message.attachmentPreview");
    setReplyTargets((prev) => ({
      ...prev,
      [activeChannelId]: {
        messageId: message.id,
        senderName,
        senderBotId: message.senderBotId,
        preview,
      },
    }));
    focusComposer();
  };

  const handleQuoteSelection = (message: MessageRecord, selectedText: string) => {
    if (!activeChannelId) return;
    const senderName = message.senderType === "user" ? tc("message.senderYou") :
      (message.senderBotId ? botMap.get(message.senderBotId)?.name : null) ||
      message.senderBotId ||
      tc("message.senderAssistant");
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
    focusComposer();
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
      showToastMsg(tc("toast.revisionReverted"));
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : tc("toast.revisionRevertFailed"));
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
      showToastMsg(tc("toast.revisionOverwrittenLocated"));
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
      showToastMsg(tc("toast.forkedSession", { name: res.channel.name, count: res.copiedCount }));
      focusComposer();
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
    const isUserMessage = userMessages.some((message) => message.id === targetId);
    if (isUserMessage) setActiveJumpMsgId(targetId);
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
        if (interrupted || !isUserMessage) syncActiveJumpMessage(container);
        if (interrupted) {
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
      if (!res.messages.some(m => m.id === id)) throw new Error(tc("toast.messageNotFound"));
      setHistoryContext(res.messages);
    }).catch(e => { if (live) { showToastMsg(e.message); setSearchTarget(null); autoFollowRef.current = true; } });
    return () => { live = false; };
  }, [searchTarget, activeChannelId, loadedChannelId, recentHit, historicalHit, tc]);

  const scrollToSearchMatch = ({ row, range }: ChatSearchMatch) => {
    const container = chatScrollRef.current;
    if (!container || !container.contains(row)) return;
    const channelId = visibleChatIdRef.current;
    const containerTop = container.getBoundingClientRect().top;
    const barBottom = chatStageRef.current?.querySelector(".chat-search-bar")?.getBoundingClientRect().bottom;
    const inset = Math.max(0, (barBottom ?? containerTop) - containerTop) + 8;
    const rect = range.getClientRects()[0] ?? row.getBoundingClientRect();
    const targetTop = container.scrollTop + rect.top - containerTop - inset;
    const isUserMessage = userMessages.some((message) => message.id === row.dataset.msgId);
    pendingRestoreChannelRef.current = "";
    return animateScrollTop(container, targetTop, {
      onStart: () => {
        autoFollowRef.current = false;
        programmaticScrollRef.current = true;
        if (isUserMessage) setActiveJumpMsgId(row.dataset.msgId ?? "");
      },
      onComplete: (interrupted) => {
        programmaticScrollRef.current = false;
        if (visibleChatIdRef.current !== channelId || chatScrollRef.current !== container) return;
        const nearBottom = isNearBottom(container.scrollHeight, container.scrollTop, container.clientHeight);
        autoFollowRef.current = interrupted && nearBottom;
        setShowScrollBottom(!nearBottom);
        saveVisibleChatScroll(container);
        if (interrupted || !isUserMessage) syncActiveJumpMessage(container);
      },
    });
  };

  const chatSearch = useChatSearch({
    visibleChatId,
    loadedChannelId,
    scrollRef: chatScrollRef,
    onLocate: scrollToSearchMatch,
  });


  const saveProject = async (project: ProjectRecord) => {
    const result = await api.updateProject(project);
    setProjects(prev => prev.map(p => p.id === project.id ? result.project : p));
  };
  const removeProject = async (project: ProjectRecord) => {
    if (
      !(await confirmDialog(
        tc("confirm.removeProjectMessage", { name: project.name }),
        { title: tc("confirm.removeProjectTitle"), confirmLabel: tc("confirm.removeProjectAction"), danger: true }
      ))
    ) {
      return;
    }
    try { await api.removeProject(project.id); setProjectSettings(null); await refreshCore(false, { revalidate: true }); }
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
      showToastMsg(e instanceof Error ? e.message : tc("toast.reorderBotFailed"));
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
      showToastMsg(e instanceof Error ? e.message : tc("toast.reorderProjectFailed"));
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
      showToastMsg(e instanceof Error ? e.message : tc("toast.reorderBotFailed"));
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
      showToastMsg(e instanceof Error ? e.message : tc("toast.reorderProjectFailed"));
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

  const q = searchQuery.trim().toLowerCase();
  const showGroupChats = isSidebarSectionOpen(groupChatsOpen, q);
  const showBots = isSidebarSectionOpen(botsOpen, q);
  const dmChannels = channels.filter((c) => c.type === "dm" && !c.projectId);
  const filteredBots = filterSidebarBots({ bots, dmChannels, query: q, hidePaused, sort: sortBots });
  const botsCollapsed = filteredBots.every(b => collapsedBotIds[b.id]);
  const filteredGroups = filterSidebarGroupChats(channels, q);
  const groupChatsEmptyKey = resolveGroupChatsEmptyKey(filteredGroups.length, q);
  const botsEmptyKey = resolveBotsEmptyKey({ visibleCount: filteredBots.length, botCount: bots.length, query: q });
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
    focusComposer,
    onToast: showToastMsg,
  });
  const lastReply = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].senderType !== "system") return messages[i];
    }
    return undefined;
  }, [messages]);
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
    const isEmptyReply = isEmptyReplyMessage(message);
    if (!activeChannel || activeChannel.type !== "dm" || isStreaming || lastReply?.id !== message.id ||
        message.status !== "error" || !isEmptyReply || message.toolCalls.length) return;
    const wake = message.traceId.startsWith("wake_task_");
    const parent = messages.find(m => m.id === message.parentMessageId && m.senderType === "user");
    if (!wake && !parent) return;
    return async () => {
      try {
        if (wake) await api.retryWake(activeChannel.id, message.id);
        else if (parent) await api.sendMessage(activeChannel.id, parent.content, [], parent.attachments, "normal");
      } catch (error) { showToastMsg(error instanceof Error ? error.message : tc("toast.retryFailed")); }
    };
  };
  const retryBusyThread = (message: MessageRecord) => {
    const isBusyThread = isCodexThreadBusyMessage(message);
    if (!activeChannel || activeChannel.type !== "dm" || isStreaming || lastReply?.id !== message.id ||
        message.status !== "error" || !isBusyThread ||
        message.toolCalls.length || message.traceId.startsWith("wake_task_")) return;
    const parent = messages.find(m => m.id === message.parentMessageId && m.senderType === "user");
    if (!parent) return;
    return async () => {
      try { await api.sendMessage(activeChannel.id, parent.content, [], parent.attachments, "normal"); }
      catch (error) { showToastMsg(error instanceof Error ? error.message : tc("toast.retryFailed")); }
    };
  };
  const resumeInterruptedTask = (message: MessageRecord) => {
    if (!activeChannel || activeChannel.archived || isStreaming || lastReply?.id !== message.id ||
        message.senderType !== "bot" || effectiveMessageStatus(message) !== "cancelled") return;
    if (activeChannel.type === "group" && !message.senderBotId) return;
    const mentionBotIds = activeChannel.type === "group" && message.senderBotId ? [message.senderBotId] : [];
    return async () => {
      try {
        await api.sendMessage(activeChannel.id, tc("composer.resumeTaskPrompt"), mentionBotIds, [], "normal");
      } catch (error) {
        showToastMsg(error instanceof Error ? error.message : tc("toast.resumeTaskFailed"));
      }
    };
  };
  const resolveOfferPrompt = (id: string, notice?: string, refresh?: boolean) => {
    setOffers(prev => prev.filter(offer => offer.id !== id));
    setSelectedPromptId(current => current === id ? "" : current);
    if (notice) showToastMsg(notice);
    if (refresh) {
      void refreshCore(false, { revalidate: true });
      setAutomationsRefreshSignal(n => n + 1);
    }
  };
  const conversationPrompts = (
    <ConversationPrompts
      channelId={activeChannel?.id ?? ""}
      approvals={approvals}
      offers={offers}
      botMap={botMap}
      mcpNames={new Set(mcpServers.map(server => server.name.trim().toLowerCase()))}
      refreshSignal={needsYouRefreshSignal}
      selectedId={selectedPromptId}
      onSelect={setSelectedPromptId}
      onApprovalResolved={(id, notice) => {
        setApprovals(prev => prev.filter(approval => approval.id !== id));
        setSelectedPromptId(current => current === id ? "" : current);
        if (notice) showToastMsg(notice);
      }}
      onOfferResolved={resolveOfferPrompt}
      onOpenFullEditor={setFeedback}
      onOpenSession={openNotificationChannel}
      onFocusBrowserTab={(tabId) => {
        setActiveBrowserTabId(tabId);
        if (browserLayoutModeRef.current === "pip") setBrowserLayoutMode("split");
        terminalsSelectRef.current("");
        closeSettings();
        setWorkspaceView("chat");
      }}
      onOpenBrowserImport={() =>
        setBrowserImportModal({
          partition: "persist:haoagent-browser-default",
          profileLabel: tc("browser.profileDefault"),
        })
      }
    />
  );
  const createSession = async (botId: string, runtimeType: InteractiveRuntimeType, parentSessionId?: string,
    workspace?: SessionWorkspace) => {
    const parentSession = parentSessionId ? channelMap.get(parentSessionId) : undefined;
    if (parentSessionId && !parentSession) return showToastMsg(tc("toast.parentSessionUnavailable"));
    if (isRemoteCli(parentSession) && (parentSessionId !== parent?.id || !remoteChildChoices?.some(r => r.type === runtimeType))) {
      return showToastMsg(tc("toast.remoteEngineUnavailable"));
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
        showToastMsg(tc("toast.switchedEmptySession", { name: channel.name }));
      }
      focusComposer();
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
      showToastMsg(tc("toast.noCopyableWorkspacePath"));
      return;
    }
    try {
      await navigator.clipboard.writeText(pathText);
      showToastMsg(tc("toast.copiedPath"));
    } catch {
      showToastMsg(tc("toast.copyPathFailed"));
    }
  };

  const copySessionIdToClipboard = async (channel: ChannelRecord) => {
    const id = channel.id;
    if (!id) {
      showToastMsg(tc("toast.copySessionIdFailed"));
      return;
    }
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(id);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const el = document.createElement("textarea");
        el.value = id;
        el.setAttribute("readonly", "");
        el.style.position = "fixed";
        el.style.left = "-9999px";
        el.style.opacity = "0";
        document.body.appendChild(el);
        try {
          el.select();
          copied = document.execCommand("copy");
        } finally {
          document.body.removeChild(el);
        }
      } catch {
        copied = false;
      }
    }
    showToastMsg(copied ? tc("toast.copiedSessionId", { id }) : tc("toast.copySessionIdFailed"));
  };

  const rewriteOpenTabsForMoves = (
    scope: FileTreeScope,
    moves: Array<{ from: string; to: string }>
  ) => {
    if (moves.length === 0) return;
    const isWin = navigator.platform.startsWith("Win");
    const sameScope = (tab: OpenFileTab) =>
      scope.kind === "bots"
        ? tab.botId === scope.id
        : tab.channelId === scope.id && tab.scope === (scope.workspace ? "workspace" : "channel");
    const makeTabId = (tab: OpenFileTab, relPath: string) =>
      scope.kind === "bots"
        ? `file:${tab.botId}:${relPath}`
        : `${scope.workspace ? "wsfile" : "chfile"}:${tab.channelId}:${relPath}`;
    const idMap = new Map<string, string>();
    setOpenFileTabs((previous) =>
      previous.map((tab) => {
        if (!sameScope(tab)) return tab;
        for (const move of moves) {
          const nextRel = rewriteMovedPath(tab.relPath, move.from, move.to, isWin);
          if (nextRel !== null && nextRel !== tab.relPath) {
            const nextTabId = makeTabId(tab, nextRel);
            idMap.set(tab.tabId, nextTabId);
            return {
              ...tab,
              tabId: nextTabId,
              relPath: nextRel,
              fileName: nextRel.split("/").pop() || nextRel,
            };
          }
        }
        return tab;
      })
    );
    if (idMap.size > 0) {
      setActiveFileTabId((current) => idMap.get(current) ?? current);
      setPinnedTabKeys((previous) =>
        previous.map((tabKey) =>
          tabKey.startsWith("ft:") && idMap.has(tabKey.slice(3))
            ? `ft:${idMap.get(tabKey.slice(3))}`
            : tabKey
        )
      );
    }
  };

  const handleFileTreeBatchMutation = async (
    scope: FileTreeScope,
    action: FileTreeBatchAction,
    paths: string[],
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) => {
    if (action !== "delete" && action !== "move") return api.applyFileTreeBatchAction(scope, action, paths, options);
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
      throw new Error(tc("toast.saveOpenedInSelection"));
    }
    const result = await api.applyFileTreeBatchAction(scope, action, paths, options);
    if (action === "move") {
      const movedPairs = result.results
        .filter((entry) => entry.ok && entry.destination && entry.destination !== entry.path)
        .map((entry) => ({ from: entry.path, to: entry.destination! }));
      rewriteOpenTabsForMoves(scope, movedPairs);
      return result;
    }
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

  const handleFileTreeMutation = async (
    scope: FileTreeScope,
    action: FileTreeAction,
    relative: string,
    destination?: string,
    options?: { destinationDir?: string; conflictStrategy?: FileTreeMoveConflictStrategy }
  ) => {
    if (action !== "rename" && action !== "delete" && action !== "move") {
      return api.applyFileTreeAction(scope, action, relative, destination, options);
    }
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
      throw new Error(tc("toast.saveOpenedInTarget"));
    }
    const result = await api.applyFileTreeAction(scope, action, relative, destination, options);
    if (action === "move" || action === "rename") {
      if (!result.skipped && result.path && result.path !== relative) {
        rewriteOpenTabsForMoves(scope, [{ from: relative, to: result.path }]);
      }
      return result;
    }
    const removed = new Set(openFileTabs.filter(matches).map(tab => tab.tabId));
    setOpenFileTabs(previous => previous.filter(tab => !matches(tab)));
    setActiveFileTabId(current => removed.has(current) ? "" : current);
    setPinnedTabKeys(previous => previous.filter(tabKey => !tabKey.startsWith("ft:") || !removed.has(tabKey.slice(3))));
    setClosedTabHistory(previous => previous.filter(entry => !matches(entry)));
    return result;
  };

  const [project, setProject] = useState<{ key: string; data: Awaited<ReturnType<typeof api.listChannelFiles>> }>();
  const [projectHydrationFailed, setProjectHydrationFailed] = useState<{ key: string; failed: Record<string, string> }>();
  const [projectRefresh, refreshProject] = React.useReducer(n => n + 1, 0);
  const dmId = activeChannel?.type === "dm" ? activeChannel.id : "";
  const projectKey = `${dmId}|${workspaceDir}`;
  const projectKeyRef = useRef(projectKey);
  projectKeyRef.current = projectKey;
  const projectExpandedDirsRef = useRef<{ key: string; dirs: Record<string, boolean> }>({ key: "", dirs: {} });
  const handleProjectExpandedDirsChange = useCallback((dirs: Record<string, boolean>) => {
    projectExpandedDirsRef.current = { key: projectKeyRef.current, dirs };
  }, []);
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
  const gitEnabled = !activeChannel?.hostId || activeChannelRemoteHost?.state === "connected";
  const git = useGitWorkspace(
    isChatWorkspace && (showInspector || !activeFileTab || activeFileTab.scope === "git-changes")
      ? activeChannel?.id : undefined,
    workspaceDir, `${lastDone ?? ""}|${projectRefresh}`, gitEnabled);
  const canReadProjectTree = !child || !activeChannel?.hostId || activeChannelRemoteHost?.state === "connected";
  useEffect(() => {
    if (!dmId || !canReadProjectTree) return;
    let cancelled = false;
    const reqKey = projectKey;
    const expandedSnapshot =
      projectExpandedDirsRef.current.key === reqKey ? projectExpandedDirsRef.current.dirs : {};
    api.listChannelFiles(dmId).then(async data => {
      if (cancelled) return;
      const hydrated = await hydrateExpandedLazyDirs(
        data.tree,
        expandedSnapshot,
        async dirPath => {
          const sub = await api.listChannelFiles(dmId, dirPath);
          if (sub.dirPath == null) throw new Error(tc("toast.directoryLoadFailed"));
          return sub;
        },
        { isCancelled: () => cancelled }
      );
      if (cancelled) return;
      setProject({ key: reqKey, data: { ...data, tree: hydrated.tree } });
      setProjectHydrationFailed({ key: reqKey, failed: hydrated.failed });
    })
      .catch(() => {
        if (!cancelled) {
          setProject(undefined);
          setProjectHydrationFailed(undefined);
        }
      });
    return () => { cancelled = true; };
  }, [projectKey, lastDone, projectRefresh, canReadProjectTree]);
  const currentProject = project?.key === projectKey ? project.data : undefined;
  const fileIndex = useMemo(() => currentProject && indexProject(currentProject.dir, currentProject.tree), [currentProject]);
  const chatWorkspace = currentProject?.dir || workspaceDir;
  // Roots the transcript may read image bytes from when a tool reports a path.
  const toolImageRoots = useMemo<ToolImageRoots>(() => ({
    botsDir: systemInfo?.botsDir,
    groupsDir: systemInfo?.groupsDir,
    channelId: activeChannel?.type === "group" || activeChannel?.type === "dm" ? activeChannel.id : undefined,
    workspace: activeChannel?.hostId ? activeChannel.workspaceRoot : chatWorkspace,
    remoteWorkspace: Boolean(activeChannel?.hostId),
  }), [systemInfo?.botsDir, systemInfo?.groupsDir, activeChannel?.id, activeChannel?.type,
    activeChannel?.hostId, activeChannel?.workspaceRoot, chatWorkspace]);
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
      catch { showToastMsg(tc("toast.cannotLocateFileAt", { path: plan.path })); }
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
    focusComposer();
  } : undefined;

  const channelWorkspace = (target: ChannelRecord) => {
    if (target.type === "group") return resolveChannelWorkspacePath(target);
    const owner = botMap.get(target.memberBotIds[0]);
    return target.workspaceRoot || (owner && resolveBotWorkspacePath(owner));
  };
  const annotate = (target: ChannelRecord, anchor: DiffAnchor) => {
    const workspace = channelWorkspace(target);
    if (!workspace) return showToastMsg(tc("toast.workspaceNotReady"));
    setAnnotation({ anchor, channel: target, workspace });
  };
  const referenceSelection = async (tab: OpenFileTab, selection: CodeSelection, savedVersion: string): Promise<boolean> => {
    const target = tab.channelId ? channelMap.get(tab.channelId) : activeChannel;
    if (!target) {
      showToastMsg(tc("toast.openTargetSessionForRef"));
      return false;
    }
    const scope = tab.channelId ? tab.scope === "workspace" ? "workspace" : "channel" : "bot";
    if (!systemInfo) {
      showToastMsg(tc("toast.workspaceNotReady"));
      return false;
    }
    let workspace = channelWorkspace(target);
    if (scope === "bot") workspace = `${systemInfo.botsDir}/${tab.botId}`;
    if (scope === "channel") {
      const groupDir = `${systemInfo.groupsDir}/${target.id}`.replaceAll("\\", "/");
      if (workspace?.replaceAll("\\", "/") === `${groupDir}/workspace`) workspace = groupDir;
    }
    if (!workspace) {
      showToastMsg(tc("toast.workspaceNotReady"));
      return false;
    }
    if (
      (target.id !== activeChannelId || scope !== "workspace") &&
      !(await confirmDialog(tc("confirm.crossQuoteMessage", { workspace, relPath: tab.relPath, target: target.name }), {
        title: tc("confirm.crossQuoteTitle"),
        confirmLabel: tc("confirm.addToDraft"),
      }))
    ) {
      return false;
    }
    codeRefs.add({ ...selection, savedVersion, workspace, scope, botId: tab.botId, channelId: target.id,
      id: crypto.randomUUID(), tabId: tab.tabId, path: tab.relPath });
    openChannelTab(target.id);
    focusComposer();
    return true;
  };

  const askBotAboutSelection = async (tab: OpenFileTab, selection: CodeSelection, savedVersion: string) => {
    const added = await referenceSelection(tab, selection, savedVersion);
    if (!added) return;
    setDraft(previous => previous.trim() ? `${previous.trimEnd()}\n\n${tc("toast.selectionAskPrompt")}` : tc("toast.selectionAskPrompt"));
    focusComposer();
  };

  const copyEditorLinePath = async (tab: OpenFileTab, startLine: number, endLine: number) => {
    try {
      await navigator.clipboard.writeText(`${tab.relPath.replaceAll("\\", "/")}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`);
      showToastMsg(tc("toast.editorPathCopied"));
    } catch {
      showToastMsg(tc("toast.editorPathCopyFailed"));
    }
  };

  const copyEditorRemoteLink = async (tab: OpenFileTab, startLine: number, endLine: number) => {
    const tabChannelId = tab.channelId || activeChannelId;
    let info = tabChannelId === activeChannelId ? git.git : null;
    if (!info && tabChannelId) {
      try {
        info = await api.gitWorkspace("channels", tabChannelId);
      } catch {
        info = null;
      }
    }
    const repo = info?.githubRepo || info?.codeHostRepo;
    const host = info?.codeHostProvider === "gitee" ? "gitee.com" : info?.githubRepo ? "github.com" : undefined;
    const rawBranch = info?.branch || channelMap.get(tabChannelId || "")?.worktreeBranch;
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : undefined;
    if (!repo || !host || !branch) {
      showToastMsg(tc("toast.editorRemoteLinkUnavailable"));
      return;
    }
    let cleanRel = tab.relPath.replaceAll("\\", "/");
    while (cleanRel.startsWith("./")) cleanRel = cleanRel.slice(2);
    while (cleanRel.startsWith("/")) cleanRel = cleanRel.slice(1);
    const path = cleanRel.split("/").map(encodeURIComponent).join("/");
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const suffix = `#L${startLine}${endLine > startLine ? `-L${endLine}` : ""}`;
    try {
      await navigator.clipboard.writeText(`https://${host}/${repo}/blob/${ref}/${path}${suffix}`);
      showToastMsg(tc("toast.editorRemoteLinkCopied"));
    } catch {
      showToastMsg(tc("toast.editorPathCopyFailed"));
    }
  };

  const jumpToReference = (ref: CodeReference) => {
    if (!activeChannel || ref.channelId !== activeChannel.id) return;
    if (ref.scope === "bot") {
      const bot = botMap.get(ref.botId!);
      if (bot) openFileInCenter(bot, ref.path, true, ref.start);
      return;
    }
    if (ref.scope === "workspace" && ref.workspace !== workspaceDir) return showToastMsg(tc("toast.workspaceChangedViewSnapshot"));
    openChannelFileInCenter(activeChannel, ref.path, true, ref.scope, ref.start);
  };

  const openTerminalFile = (absolutePath: string, line?: number) => {
    const plan = planChatFileOpen({ absolutePath, workspace: workspaceDir, line,
      hasActiveChannel: !!activeChannel, hasDesktopReveal: false });
    if (plan.action !== "center" || !activeChannel) return showToastMsg(tc("toast.onlyCurrentWorkspaceFiles"));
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
      showToastMsg(tc("toast.cannotLocateFileRel", { path: change.relPath }));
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
    return onDesktopNotificationClick((channelId, approvalId) =>
      openNotificationChannelRef.current(channelId, approvalId)
    );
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
    if (child) { document.title = (activeChannel?.name || tc("views.standaloneSessionTitle")) + " · haoAgent"; return; }
    setAppBadge(totalUnreadNotifications);
    if (typeof document !== "undefined") {
      document.title =
        totalUnreadNotifications > 0
          ? `(${totalUnreadNotifications > 99 ? "99+" : totalUnreadNotifications}) haoAgent`
          : "haoAgent";
    }
  }, [totalUnreadNotifications, activeChannel?.name, tc]);

  const handleToggleMuteChannel = async (channelId: string) => {
    const current = notificationPrefs.mutedChannelIds;
    const isMuted = current.includes(channelId);
    const next = isMuted ? current.filter((id) => id !== channelId) : [...current, channelId];
    try {
      await api.updateSettings({ notifications: { mutedChannelIds: next } });
      await refreshCore(false, { revalidate: true });
      showToastMsg(isMuted ? tc("toast.unmutedChannel") : tc("toast.mutedChannel"));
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
      await refreshCore(false, { revalidate: true });
      showToastMsg(bot.enabled ? tc("toast.pausedBot", { name: bot.name }) : tc("toast.resumedBot", { name: bot.name }));
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetChannelContext = async (channelId: string, label: string) => {
    try {
      await api.resetChannelSession(channelId, "user_context_menu");
      showToastMsg(tc("toast.resetContext", { label }));
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTogglePinChannel = async (channel: ChannelRecord) => {
    const nextPinned = !channel.pinnedAt;
    try {
      await api.updateChannel(channel.id, { pinned: nextPinned });
      showToastMsg(nextPinned ? tc("toast.pinnedChannel", { name: channel.name }) : tc("toast.unpinnedChannel", { name: channel.name }));
      await refreshCore(false, { revalidate: true });
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleArchiveChannel = async (channel: ChannelRecord) => {
    if (channels.some(ch => !ownsSession(ch.id) && (ch.id === channel.id || ch.session?.parentSessionId === channel.id)))
      return showToastMsg(tc("toast.recallWindowBeforeArchive"));
    if (openFileTabs.some(tab => tab.isDirty && tab.channelId && (tab.channelId === channel.id ||
        channelMap.get(tab.channelId)?.session?.parentSessionId === channel.id))) {
      showToastMsg(tc("toast.saveFilesBeforeArchive"));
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
          ? tc("toast.archivedGroupWithLinks", { name: channel.name, count: linkedSessionCount })
          : tc("toast.archivedChannel", { name: channel.name })
      );
      await refreshCore(false, { revalidate: true });
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestoreChannel = async (channel: ChannelRecord) => {
    try {
      await api.restoreChannel(channel.id);
      revealChannelInSidebar(channel);
      showToastMsg(tc("toast.restoredChannel", { name: channel.name }));
      await refreshCore(false, { revalidate: true });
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
      showToastMsg(tc("toast.renamedTo", { name: trimmed }));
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
      return showToastMsg(tc("toast.recallWindowBeforeDelete"));
    }
    if (openFileTabs.some(tab => tab.isDirty && (deleteDialog.kind === "channel"
      ? tab.channelId === deleteDialog.id
      : tab.botId === deleteDialog.id || (tab.channelId && channelMap.get(tab.channelId)?.memberBotIds[0] === deleteDialog.id)))) {
      setDeleteDialog(null);
      showToastMsg(tc("toast.saveFilesBeforeDelete"));
      return;
    }
    if (deleteDialog.kind === "bot") {
      setDeleteBusy(true);
      try {
        await api.deleteBot(deleteDialog.id);
        cleanupDeletedBotTabs(deleteDialog.id);
        showToastMsg(tc("toast.deletedBot", { name: deleteDialog.name }));
        await refreshCore(false, { revalidate: true });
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
      showToastMsg(tc("toast.deletedChannel", { name }));
      void refreshCore(false, { revalidate: true });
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
  const mentionAllToken = tc("mention.allTag").slice(1);
  const mentionCandidates = useMemo(() => {
    if (activeChannel?.type !== "group" || enabledGroupBots.length === 0) return [];
    const mq = mentionQuery.trim().toLowerCase();
    const list: Array<
      | { kind: "all"; token: string; label: string; meta: string }
      | { kind: "bot"; token: string; bot: BotConfig; label: string; meta: string }
    > = [];
    if (!mq || [...MENTION_ALL_TOKENS, "suoyouren", "quanbu"].some((token) => token.includes(mq))) {
      list.push({
        kind: "all",
        token: mentionAllToken,
        label: tc("mention.allLabel"),
        meta: tc("mention.allMeta", { count: enabledGroupBots.length }),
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
  }, [activeChannel?.type, enabledGroupBots, mentionAllToken, mentionQuery, tc]);

  const enabledBots = bots.filter((b) => b.enabled !== false);
  const projectSessionChannel =
    activeChannel?.projectId || activeChannel?.worktreeBranch ? activeChannel : null;
  const terminalBridgeAvailable = Boolean(window.__HAOAGENT_TERMINAL__);
  const canCreateTerminal = Boolean(!away && terminalBridgeAvailable && activeChannelId && activeTerminalDir);
  const canCreateRemoteTerminal = Boolean(!child && !away && terminalBridgeAvailable && activeChannelId);
  const terminalUnavailableHint = away ? tc("terminal.openInChildWindow") : !activeChannelId || !activeChannel ? tc("terminal.openSessionFirst") : tc("terminal.missingWorkDir");
  const remoteTerminalUnavailableHint = child ? tc("terminal.remoteMainWindowOnly") : away ? tc("terminal.openInChildWindow") : !activeChannelId || !activeChannel ? tc("terminal.openSessionWindowFirst") : tc("terminal.desktopUnsupported");
  const terminalShellChoices = (Object.keys(shellNames) as Array<keyof typeof shellNames>)
    .filter((shell) => shell !== "ssh" && (window.__HAOAGENT_TERMINAL__?.windows ? shell !== "shell" : shell === "shell"))
    .map((shell) => ({ shell, available: terminalPrefs.shells.includes(shell) }));
  const connectRemoteHostById = async (hostId: string) => {
    try { await api.connectRemoteHost(hostId); }
    finally { await remote.refresh(); }
  };
  const openRemoteTerminal = async (host: RemoteHostSummary, target: "dock" | "floating" = "dock") => {
    setShowNewSessionMenu(false);
    if (!canCreateRemoteTerminal) return showToastMsg(remoteTerminalUnavailableHint);
    const defaultDir = target === "floating" && activeChannel?.hostId === host.id
      ? resolveRemoteTerminalDir(activeChannel.workspaceRoot)
      : "/";
    const targetLabel = host.kind === "wsl" && host.wslDistro
      ? `WSL · ${host.wslDistro}`
      : host.username + "@" + host.host + ":" + host.port;
    const cwd = await promptDialog(
      tc("confirm.sshPromptMessage", { target: targetLabel }),
      defaultDir, { title: tc("confirm.sshPromptTitle"), confirmLabel: tc("confirm.openTerminalAction"), placeholder: "/home/user/project" }
    );
    if (cwd === null) return;
    if (!validRemoteCwd(cwd)) return showToastMsg(tc("toast.invalidRemoteCwd"));
    if (!ownsSession(activeChannelId)) return showToastMsg(tc("toast.openTerminalInOwningWindow"));
    closeSettings();
    if (target === "floating") {
      floating.createRemote(host, cwd);
      return;
    }
    setWorkspaceView("chat");
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    toolOutputs.select("");
    terminals.createRemote(host, cwd);
  };
  const openProjectRemoteTerminal = async (project: ProjectRecord, directory?: string) => {
    if (!project.hostId) return;
    const host = remote.hosts.find((item) => item.id === project.hostId);
    if (!host) return showToastMsg(tc("toast.remoteHostNotFoundShort"));
    if (!canCreateRemoteTerminal) return showToastMsg(remoteTerminalUnavailableHint);
    if (!ownsSession(activeChannelId)) return showToastMsg(tc("toast.openRemoteTerminalInOwningWindow"));
    setShowNewSessionMenu(false);
    closeSettings();
    setProjectSettings(null);
    setWorkspaceView("chat");
    setActiveFileTabId("");
    setActiveBrowserTabId("");
    toolOutputs.select("");
    terminals.createRemote(host, directory || project.root);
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
  const [usagePopover, setUsagePopover] = useState<{ provider: string; anchor: HTMLButtonElement } | null>(null);
  // Each visible engine with readable quota shows its own ring (or balance for
  // amount-based wallets like DeepSeek Harness) right beside its icon.
  const usageItems = !showRemoteStatus && statusUsage.snapshot
    ? pickStatusUsageItems(statusUsage.snapshot, availableRuntimes.map((r) => r.type))
    : null;
  const activeUsageAnchor = usagePopover && usageItems?.has(usagePopover.provider as Parameters<typeof usageItems.has>[0])
    ? usagePopover.anchor
    : null;
  const toggleUsagePopover = useCallback((provider: string, anchor: HTMLButtonElement) => {
    setUsagePopover((prev) => (prev?.provider === provider ? null : { provider, anchor }));
  }, []);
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
    busy: () => uploadingFiles || pendingSends.current.has(activeChannelId) || preparingRemoteSends.current.has(activeChannelId) || checkingRefs.current.has(activeChannelId) ||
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
  const sideVisible = !!visibleChatId && sideSource?.parent === visibleChatId && !(tourInspectorRevealed && showInspector);
  const openSideChat = (msg: MessageRecord, selection?: string) => {
    setTourInspectorRevealed(false);
    setSideSource({ parent: msg.channelId, messageId: msg.id, selection });
  };
  const openAttachment = (attachment: AttachmentRecord) => {
    if (!activeChannel) return;
    if (attachment.scope === "workspace") {
      void openChannelFileInCenter(activeChannel, attachment.path, true, "workspace");
    } else if (activeChannel.type === "group") {
      void openChannelFileInCenter(activeChannel, attachment.path, true, activeChannel.hostId ? "group-attachment" : "channel");
    } else if (activeDmBot) {
      void openFileInCenter(activeDmBot, attachment.path, true);
    }
  };
  const stopAndRetry = (message: MessageRecord) => {
    if (!activeChannel) return;
    const channelId = activeChannel.id;
    const parent = visibleMessages.find((item) => item.id === message.parentMessageId)
      ?? previousUserMessages.get(message.id);
    void (async () => {
      try {
        await api.cancelChannel(channelId);
        if (parent?.senderType === "user") {
          await api.sendMessage(channelId, parent.content, [], parent.attachments, "normal");
          showToastMsg(tc("toast.stoppedAndResent"));
        } else {
          showToastMsg(tc("toast.stoppedCurrentRun"));
        }
      } catch (err) {
        showToastMsg(err instanceof Error ? err.message : tc("toast.stopRetryFailed"));
      }
    })();
  };
  const jumpToItem = useCallback(async (itemId: string) => {
    try {
      const item = await api.getItem(itemId);
      const record = item.item;
      if (!record?.id) return;
      setTasksTab("items");
      setWorkspaceView("tasks");
      setItemTarget({ id: record.id, closed: record.status === "done" || record.status === "cancelled" });
    } catch (err) {
      showToastMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);
  const actions = {
    openSideChat, openAttachment, stopAndRetry, openChatFile, messageAttachmentSource, openMessageImageLightbox, openToolImageLightbox,
    openToolOutput: toolOutputs.openOutput, handleReconnectNow, handleRefreshProgress, handleCopyMessage,
    handleQuoteMessage, handleForkFromMessage, handleRevertRevision, handleLocateRevision,
    jumpToMessage, jumpToMessageById, jumpToSession, jumpToItem, setDraft, showToastMsg,
  };
  const messageActions = useRef(actions);
  useLayoutEffect(() => { messageActions.current = actions; });

  const handleTimelineOpenFile = useCallback(
    (path: string, line?: number) => messageActions.current.openChatFile(path, line),
    []
  );
  const handleTimelineOpenImage = useCallback(
    (target: ToolImageTarget, group: ToolImageTarget[]) =>
      messageActions.current.openToolImageLightbox(target, group),
    []
  );
  const handleTimelineOpenToolOutput = useCallback(
    (messageId: string, tc: ToolCallSnapshot) => {
      const msg = messageRowsRef.current.find((row) => row.id === messageId);
      messageActions.current.openToolOutput({
        channelId: msg?.channelId ?? activeChannelRef.current,
        messageId,
        traceId: msg?.traceId ?? "",
        botId: msg?.senderBotId || "",
        toolCall: tc,
      });
    },
    []
  );
  const handleTimelineLoadToolOutput = useCallback(
    (messageId: string, callId: string) => {
      const msg = messageRowsRef.current.find((row) => row.id === messageId);
      const channelId = msg?.channelId ?? activeChannelRef.current;
      if (channelId) {
        toolOutputsRef.current?.loadEntry(channelId, messageId, callId);
      }
    },
    []
  );
  const handleCloseInspectedRevision = useCallback(() => setInspectedRevision(null), []);

  const renderMessage = useCallback(({
    message: m, remoteChannel, waitingFor, highlighted, copied, forking, promptId, displayStatus, sender, target,
    channelMap, botMap, dispatchProgressMap, pendingApprovals, wsState, getToolOutput, subscribeToolOutput, loadToolOutput,
    retryEmpty, retryBusy, resumeTask, revisionBusy,
  }: ChatMessageRowData) => {
    const channelId = m.channelId;
    const sideAction = (message: MessageRecord) => message.content.trim() && (
      <button type="button" className="msg-action-btn" title={tc("message.sideChatTitle")} aria-label={tc("message.sideChatTitle")}
        onClick={() => messageActions.current.openSideChat(message)}><IconChat size={14} /></button>
    );
    if (m.senderType === "user") {
      return (
        <div
                    data-msg-id={m.id}
          className={`msg-row user ${highlighted ? "msg-jump-highlight" : ""}`}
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
                  if (m.sourceGateway === "feishu" && /^(audio|video)\//i.test(att.mimeType ?? "")) {
                    const name = att.name || att.path;
                    return (
                      <button
                        key={`${att.path}-${idx}`}
                        type="button"
                        className="msg-att-chip"
                        title={tc("message.downloadAttachmentTitle", { name })}
                        onClick={() => {
                          const url = getChannelFileRawUrl(channelId, att.path, att.scope);
                          const remote = remoteChannel && att.scope === "workspace";
                          void downloadAttachment(remote ? url : `${url}&download=1`, name, remote)
                            .catch((error) => messageActions.current.showToastMsg(error instanceof Error ? error.message : tc("message.attachmentDownloadFailed")));
                        }}
                      >
                        <IconArrowDown size={11} />
                        <span>{name}</span>
                        {sizeText && <em className="msg-att-chip-size">{sizeText}</em>}
                      </button>
                    );
                  }
                  if (imgAtt) {
                    const source = messageActions.current.messageAttachmentSource(channelId, att);
                    return (
                      <button
                        key={`${att.path}-${idx}`}
                        type="button"
                        className="msg-att-image-card"
                        title={tc("message.viewLargeImageTitle", { name: att.name || att.path, size: sizeText ? ` (${sizeText})` : "" })}
                        onClick={() =>
                          messageActions.current.openMessageImageLightbox(channelId, m.attachments, idx)
                        }
                      >
                        <FilePreviewThumbnail
                          {...source}
                          alt={att.name || tc("message.imageAttachmentAlt")}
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
                      title={tc("message.previewFileTitle", { path: att.path })}
                      onClick={() => messageActions.current.openAttachment(att)}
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
                  className="msg-action-btn msg-action-text"
                  title={tc("message.viewGroupOriginal")}
                  aria-label={tc("message.viewGroupOriginal")}
                  onClick={() =>
                    dispatchBlock.originMessageId
                      ? void messageActions.current.jumpToMessage(dispatchBlock.sourceGroupId!, dispatchBlock.originMessageId)
                      : messageActions.current.jumpToSession(dispatchBlock.sourceGroupId!)
                  }
                >
                  <span>{tc("message.viewGroupOriginalArrow")}</span>
                </button>
              );
            })()}
            {sideAction(m)}
            <span
              className="msg-timestamp"
              title={m.createdAt ? formatDateTime(m.createdAt, locale) : ""}
            >
              {formatMessageTimestamp(m.createdAt, locale)}
            </span>
            <button
              type="button"
              className={`msg-action-btn ${copied ? "copied" : ""}`}
              title={copied ? tc("message.copied") : tc("message.copy")}
              aria-label={tc("message.copyMessageAria")}
              onClick={() => void messageActions.current.handleCopyMessage(m)}
            >
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            </button>
            <button
              type="button"
              className="msg-action-btn"
              title={tc("message.quoteReply")}
              aria-label={tc("message.quoteReply")}
              onClick={() => messageActions.current.handleQuoteMessage(m, tc("message.senderYou"))}
            >
              <IconReply size={13} />
            </button>
          </div>
        </div>
      );
    }
    if (m.senderType === "system") {
      const formationBlock = m.blocks?.find(
        (b): b is import("@haoagent/shared").FormationTimelineBlock =>
          b.type === "formation"
      );
      if (formationBlock) {
        return (
          <div
            data-msg-id={m.id}
            className={`msg-row system-notice formation-card-row ${highlighted ? "msg-jump-highlight" : ""}`}
          >
            <FormationCapsule
              block={formationBlock}
              botMap={botMap}
              defaultExpanded={true}
              onJumpToSession={id => messageActions.current.jumpToSession(id)}
              onJumpToItem={id => void messageActions.current.jumpToItem(id)}
            />
          </div>
        );
      }
      const milestoneBlock = m.blocks?.find(
        (b): b is import("@haoagent/shared").GroupMilestoneTimelineBlock =>
          b.type === "group_milestone"
      );
      if (milestoneBlock) {
        return (
          <div
                        data-msg-id={m.id}
            className={`msg-row system-notice ${highlighted ? "msg-jump-highlight" : ""}`}
          >
            <div className="group-milestone-card">
              <div className="group-milestone-head">
                <span className="group-milestone-badge">Epoch #{milestoneBlock.epoch}</span>
                <span className="group-milestone-title">{milestoneBlock.title}</span>
                <span className="group-milestone-meta">
                  {tc("message.archivedMessages", { count: milestoneBlock.archivedMessageCount })}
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
      const parsedNotice = channelMap && parseSystemSubsessionNotice(m, channelMap, channelId);
      if (parsedNotice) {
        return (
          <div
                        data-msg-id={m.id}
            className={`msg-row system-subsession ${highlighted ? "msg-jump-highlight" : ""}`}
          >
            <SubsessionCard
              block={parsedNotice.block}
              revealFullText={highlighted}
              targetChannel={channelMap?.get(parsedNotice.block.sessionId)}
              fullText={parsedNotice.fullText}
              mentionTokens={mentionTokens}
              onJumpToSession={id => messageActions.current.jumpToSession(id)}
            />
          </div>
        );
      }
      return (
        <div
                    data-msg-id={m.id}
          className={`msg-row system-notice ${highlighted ? "msg-jump-highlight" : ""}`}
        >
          <div className="msg-system-card">
            <MarkdownContent content={m.content} mentionTokens={mentionTokens} />
          </div>
        </div>
      );
    }
    return (
      <div
                data-msg-id={m.id}
        className={`msg-row bot ${highlighted ? "msg-jump-highlight" : ""}`}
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
              {displayStatus === "queued" && <span className="pill-tag">{waitingFor ? tc("message.waitingFor", { target: waitingFor }) : tc("message.queued")}</span>}
              {displayStatus === "blocked" && <span className="pill-tag pill-warn">{tc("message.blocked")}</span>}
              {m.groupReplyMode && displayStatus === "done" && <span className="pill-tag">{tc("message.done")}</span>}
              {m.groupReplyMode && displayStatus === "error" && <span className="pill-tag pill-err">{tc("message.error")}</span>}
              {target && (
                <span className="mention-tag">→ @{target.name}</span>
              )}
              {displayStatus === "streaming" && (
                <span
                  className={`pill-tag ${
                    wsState?.phase === "reconnecting" ||
                    (m.runtimeNotice &&
                      m.runtimeNoticeMeta?.kind !== "stall_tool" &&
                      m.runtimeNoticeMeta?.kind !== "thinking" &&
                      m.runtimeNoticeMeta?.kind !== "compacting" &&
                      m.runtimeNoticeMeta?.kind !== "background_wait")
                      ? "pill-warn"
                      : wsState?.phase === "disconnected"
                        ? "pill-err"
                        : ""
                  }`}
                >
                  {wsState?.phase === "reconnecting"
                    ? tc("message.statusReconnecting")
                    : wsState?.phase === "disconnected"
                      ? tc("message.statusDisconnected")
                    : m.runtimeNoticeMeta?.kind === "compacting"
                      ? tc("message.statusCompacting")
                    : m.runtimeNoticeMeta?.kind === "background_wait"
                      ? tc("message.statusBackgroundWait")
                    : m.runtimeNoticeMeta?.kind === "thinking"
                      ? tc("message.statusThinking")
                    : m.runtimeNoticeMeta?.kind === "stall_tool"
                      ? tc("message.statusStallTool")
                    : m.runtimeNoticeMeta?.kind === "stall_model"
                      ? tc("message.statusStallModel")
                    : m.runtimeNotice ? tc("message.statusWaitingAgent") : m.groupReplyMode ? tc("message.statusGenerating") : tc("message.statusProcessing")}
                </span>
              )}
              {displayStatus === "cancelled" && (
                <span className="pill-tag">{tc("message.stopped")}</span>
              )}
            </div>
            <MessageTimeline
              onRetryEmpty={retryEmpty}
              onRetryBusy={retryBusy}
              onResumeTask={resumeTask}
              workspace={chatWorkspace}
              fileIndex={fileIndex}
              onOpenFile={handleTimelineOpenFile}
              imageRoots={toolImageRoots}
              onOpenImage={handleTimelineOpenImage}
              getToolOutput={getToolOutput}
              subscribeToolOutput={subscribeToolOutput}
              onLoadToolOutput={loadToolOutput}
              onOpenToolOutput={handleTimelineOpenToolOutput}
              messageId={m.id}
              status={displayStatus}
              content={m.content}
              thought={m.thought}
              toolCalls={m.toolCalls}
              blocks={m.blocks}
              error={m.error}
              revisions={m.revisions}
              onClickRevision={(revisionId, rect) =>
                setInspectedRevision({ messageId: m.id, revisionId, rect })
              }
              hasAttachments={m.attachments.length > 0}
              mentionTokens={mentionTokens}
              channelMap={channelMap}
              botMap={botMap}
              dispatchProgressMap={dispatchProgressMap}
              pendingApprovals={pendingApprovals}
              onCancelDispatch={
                async (dispatchId) => {
                  await api.cancelGroupDispatch(channelId, dispatchId);
                  messageActions.current.showToastMsg(tc("toast.dispatchCancelled"));
                }
              }
              onOpenApproval={openComposerPrompt}
              onReworkDispatch={(block) => {
                const targetBot = botMap?.get(block.targetBotId);
                const name = targetBot?.name || block.targetBotId;
                const hint = block.targetChannelId
                  ? tc("message.reworkInSession", { name, sessionId: block.targetChannelId })
                  : tc("message.rework", { name });
                messageActions.current.setDraft((prev) => (prev ? `${prev}\n${hint}` : hint));
              }}
              onJumpToSession={(sessionId, messageId) => {
                if (messageId) {
                  void messageActions.current.jumpToMessage(sessionId, messageId);
                } else {
                  messageActions.current.jumpToSession(sessionId);
                }
              }}
              onJumpToMessage={(channelId, messageId) => void messageActions.current.jumpToMessage(channelId, messageId)}
              onJumpToItem={(itemId) => void messageActions.current.jumpToItem(itemId)}
              connectionState={wsState}
              runtimeNotice={m.runtimeNotice}
              runtimeNoticeMeta={m.runtimeNoticeMeta}
              onReconnectNow={() => messageActions.current.handleReconnectNow()}
              onRefreshProgress={() => void messageActions.current.handleRefreshProgress()}
              onCopyPartial={() => void messageActions.current.handleCopyMessage(m)}
              onStopTurn={
                displayStatus === "streaming"
                  ? () => void api.cancelChannel(channelId)
                  : undefined
              }
              onStopAndRetry={displayStatus === "streaming" ? () => messageActions.current.stopAndRetry(m) : undefined}
            />
            {m.attachments && m.attachments.length > 0 && (
              <div className="msg-bot-attachments">
                {m.attachments.map((att, idx) => {
                  const imgAtt = isImageAttachment(att);
                  const sizeText = formatFileSize(att.size);
                  if (imgAtt) {
                    const source = messageActions.current.messageAttachmentSource(channelId, att);
                    return (
                      <button
                        key={`${att.path}-${idx}`}
                        type="button"
                        className="msg-att-image-card"
                        title={tc("message.viewLargeImageTitle", { name: att.name || att.path, size: sizeText ? ` (${sizeText})` : "" })}
                        onClick={() =>
                          messageActions.current.openMessageImageLightbox(channelId, m.attachments, idx)
                        }
                      >
                        <FilePreviewThumbnail
                          {...source}
                          alt={att.name || tc("message.imageAttachmentAlt")}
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
                      title={tc("message.previewFileTitle", { path: att.path })}
                      onClick={() => messageActions.current.openAttachment(att)}
                    >
                      <IconFile size={12} /> {att.name || att.path}
                    </button>
                  );
                })}
              </div>
            )}
            {displayStatus !== "streaming" && displayStatus !== "queued" && displayStatus !== "blocked" &&
              (!m.groupReplyMode || Boolean(m.content || m.error || m.attachments.length || m.blocks?.length)) && (
              <div className="msg-actions-bar">
                {sideAction(m)}
                <button
                  type="button"
                  className={`msg-action-btn ${copied ? "copied" : ""}`}
                  title={copied ? tc("message.copied") : tc("message.copyReply")}
                  aria-label={tc("message.copyReply")}
                  onClick={() => void messageActions.current.handleCopyMessage(m)}
                >
                  {copied ? (
                    <IconCheck size={14} />
                  ) : (
                    <IconCopy size={14} />
                  )}
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  title={tc("message.quoteReply")}
                  aria-label={tc("message.quoteReply")}
                  onClick={() =>
                    messageActions.current.handleQuoteMessage(m, sender?.name || m.senderBotId || tc("message.senderAssistant"))
                  }
                >
                  <IconReply size={14} />
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  title={tc("message.branchSession")}
                  aria-label={tc("message.branchSession")}
                  disabled={forking}
                  onClick={() => void messageActions.current.handleForkFromMessage(m)}
                >
                  <IconGitFork size={14} />
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  title={promptId ? tc("message.jumpToPrompt") : tc("message.jumpToTop")}
                  aria-label={promptId ? tc("message.jumpToPrompt") : tc("message.jumpToTop")}
                  onClick={() => messageActions.current.jumpToMessageById(promptId ?? m.id)}
                >
                  <IconArrowUp size={14} />
                </button>
                <span
                  className="msg-timestamp"
                  title={
                    m.updatedAt || m.createdAt
                      ? formatDateTime(m.updatedAt || m.createdAt, locale)
                      : ""
                  }
                >
                  {formatMessageTimestamp(m.updatedAt || m.createdAt, locale)}
                </span>
              </div>
            )}
            {m.status === "done" && m.revisions && m.revisions.length > 0 && (
              <MessageRevisionDrawer
                message={m}
                busy={revisionBusy}
                onRevert={(id, revision) => messageActions.current.handleRevertRevision(id, revision)}
                onLocateRevision={(id, revision, patch) => messageActions.current.handleLocateRevision(id, revision, patch)}
              />
            )}
          </div>
        </div>
      </div>
    );
  }, [tc, locale, mentionTokens, chatWorkspace, fileIndex, toolImageRoots, handleTimelineOpenFile, handleTimelineOpenImage, handleTimelineOpenToolOutput]);

  const previousUserMessagesRef = useRef<Map<string, MessageRecord>>(new Map());
  const previousUserMessages = useMemo(() => {
    const next = new Map<string, MessageRecord>();
    let user: MessageRecord | undefined;
    for (const message of visibleMessages) {
      if (user) next.set(message.id, user);
      if (message.senderType === "user") user = message;
    }
    const prev = previousUserMessagesRef.current;
    if (prev.size === next.size) {
      let same = true;
      for (const [id, msg] of next) {
        if (prev.get(id) !== msg) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    previousUserMessagesRef.current = next;
    return next;
  }, [visibleMessages]);
  const visibleMessageIdsRef = useRef<Set<string>>(new Set());
  const visibleMessageIds = useMemo(() => {
    const next = new Set(visibleMessages.map(message => message.id));
    const prev = visibleMessageIdsRef.current;
    if (prev.size === next.size && [...prev].every((id) => next.has(id))) {
      return prev;
    }
    visibleMessageIdsRef.current = next;
    return next;
  }, [visibleMessages]);
  const pendingDispatchApprovals = useMemo(() => approvals.filter(approval =>
    approval.originGroupChannelId === activeChannelId || approval.channelId === activeChannelId
  ), [approvals, activeChannelId]);

  const activeChannelIsRemote = Boolean(activeChannel?.hostId);
  const activeChannelIsDm = activeChannel?.type === "dm";
  const activeChannelSessionBusy = activeChannel?.session?.busy;
  const lastReplyId = lastReply?.id;
  const lastReplyRetryEmpty = lastReply ? retryEmptyReply(lastReply) : undefined;
  const lastReplyRetryBusy = lastReply ? retryBusyThread(lastReply) : undefined;
  const lastReplyResumeTask = lastReply ? resumeInterruptedTask(lastReply) : undefined;
  const hasLastReplyRetryEmpty = Boolean(lastReplyRetryEmpty);
  const hasLastReplyRetryBusy = Boolean(lastReplyRetryBusy);
  const hasLastReplyResumeTask = Boolean(lastReplyResumeTask);
  const lastReplyActionRef = useRef({
    retryEmpty: lastReplyRetryEmpty,
    retryBusy: lastReplyRetryBusy,
    resumeTask: lastReplyResumeTask,
  });
  useLayoutEffect(() => {
    lastReplyActionRef.current = {
      retryEmpty: lastReplyRetryEmpty,
      retryBusy: lastReplyRetryBusy,
      resumeTask: lastReplyResumeTask,
    };
  });
  const onLastReplyRetryEmpty = useCallback(async () => {
    await lastReplyActionRef.current.retryEmpty?.();
  }, []);
  const onLastReplyRetryBusy = useCallback(async () => {
    await lastReplyActionRef.current.retryBusy?.();
  }, []);
  const onLastReplyResumeTask = useCallback(async () => {
    await lastReplyActionRef.current.resumeTask?.();
  }, []);

  const renderMessageRow = useCallback((message: MessageRecord, _index: number, waitingFor?: string) => {
    const bot = message.senderType === "bot";
    const hasDispatch = bot && message.blocks?.some(block => block.type === "bot_dispatch");
    const hasSubsession = bot && message.blocks?.some(block => block.type === "subsession");
    const status =
      message.status === "streaming" &&
      activeChannelIsDm &&
      activeChannelSessionBusy === false &&
      lastReplyId &&
      lastReplyId !== message.id
        ? "cancelled"
        : message.status;
    const promptId = message.groupReplyMode && message.parentMessageId && visibleMessageIds.has(message.parentMessageId)
      ? message.parentMessageId : previousUserMessages.get(message.id)?.id;
    const last = bot && lastReplyId === message.id;
    return <ChatMessageRow key={message.id} render={renderMessage} message={message} remoteChannel={activeChannelIsRemote} waitingFor={waitingFor}
      highlighted={highlightedMessageId === message.id} copied={copiedMessageId === message.id}
      forking={bot && forkingMessageId === message.id} promptId={bot ? promptId : undefined} displayStatus={status}
      sender={bot && message.senderBotId ? botMap.get(message.senderBotId) : undefined}
      target={bot && message.targetBotId ? botMap.get(message.targetBotId) : undefined}
      channelMap={message.senderType === "system" || hasDispatch || hasSubsession ? channelMap : undefined}
      botMap={hasDispatch ? botMap : undefined} dispatchProgressMap={hasDispatch ? dispatchProgressMap : undefined}
      pendingApprovals={hasDispatch ? pendingDispatchApprovals : undefined}
      wsState={status === "streaming" ? wsState : undefined}
      getToolOutput={bot && message.toolCalls.length ? toolOutputs.getEntry : undefined}
      subscribeToolOutput={bot && message.toolCalls.length ? toolOutputs.subscribeEntry : undefined}
      loadToolOutput={bot && message.toolCalls.length ? handleTimelineLoadToolOutput : undefined}
      retryEmpty={last && hasLastReplyRetryEmpty ? onLastReplyRetryEmpty : undefined}
      retryBusy={last && hasLastReplyRetryBusy ? onLastReplyRetryBusy : undefined}
      resumeTask={last && hasLastReplyResumeTask ? onLastReplyResumeTask : undefined}
      revisionBusy={Boolean(message.revisions?.length) && isStreaming}
    />;
  }, [
    renderMessage, activeChannelIsRemote, activeChannelIsDm, activeChannelSessionBusy, lastReplyId,
    highlightedMessageId, copiedMessageId, forkingMessageId, visibleMessageIds, previousUserMessages,
    botMap, channelMap, dispatchProgressMap, pendingDispatchApprovals, wsState, toolOutputs.getEntry, toolOutputs.subscribeEntry, handleTimelineLoadToolOutput,
    isStreaming, hasLastReplyRetryEmpty, hasLastReplyRetryBusy, hasLastReplyResumeTask,
    onLastReplyRetryEmpty, onLastReplyRetryBusy, onLastReplyResumeTask,
  ]);
  const inspectorVisible = (!away || Boolean(historyProjectId))
    && showInspector && !showSettings && workspaceView === "chat";
  const daemonEndpointLabel = (() => {
    try {
      const url = new URL(getApiBase());
      return url.port ? `:${url.port}` : url.host;
    } catch {
      return getApiBase();
    }
  })();

  return (
    <LinkRoutingProvider
      linkRouting={browserSettingsConfig?.linkRouting}
      linkClick={browserSettingsConfig?.linkClick}
      onOpenInEmbedded={(url, opts) => {
        openBrowserTab(
          url,
          "default",
          undefined,
          opts.mode === "split" ? "split" : "full",
          { background: opts.background }
        );
      }}
      onToast={showToastMsg}
    >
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
            onOpenOnboarding={openOnboardingShowcase}
          />
          <button
            className="chrome-button sidebar-toggle"
            onClick={() => setShowSidebar((v) => !v)}
            aria-label={tc("tabs.toggleLeftSidebar")}
            aria-expanded={showSidebar}
            title={tc("tabs.toggleLeftSidebar")}
          >
            <IconSidebarLeft size={17} />
          </button>
        </div>

        <div className="topbar-main">
        <div
          className={`tabs-strip${orderedWorkspaceTabs.length === 0 ? " is-empty" : ""}`}
          ref={tabsRef}
          role="group"
          aria-label={tc("tabs.workspaceTabs")}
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
                  <IconTerminal /><span className="tab-label">{t.title}{t.status === "exited" && ` · ${tc("tabs.exited")}`}</span>
                </button>
                {pinned ? <button className="tab-pin-btn" title={tc("tabs.unpinTab")} onClick={() => togglePinTab(item.key)}><IconPin size={11} /></button>
                  : <button className="tab-close" aria-label={tc("tabs.closeNamed", { name: t.title })} onClick={() => terminals.close([t.id])}><IconClose size={12} /></button>}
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
                    title={bt.url || tc("browser.newTab")}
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
                    <span className="tab-label">{bt.title || tc("browser.newTab")}</span>
                  </button>
                  <button
                    className="tab-close"
                    aria-label={tc("tabs.closeNamed", { name: bt.title || tc("browser.newTab") })}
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
                      ? `${ft.channelName || ft.channelId} · ${tc("tabs.gitChanges")}${pinned ? ` · ${tc("tabs.pinned")}` : ""}`
                      : `${ft.botId ? `${ft.botId}/` : ""}${ft.relPath}${ft.isPreview ? tc("tabs.previewHint") : ""}${pinned ? ` · ${tc("tabs.pinned")}` : ""}`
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
                    title={tc("tabs.unpinTab")}
                    aria-label={tc("tabs.unpinNamed", { name: ft.fileName })}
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
                    aria-label={tc("tabs.closeNamed", { name: ft.fileName })}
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
            aria-label={tc("tabs.newAria")}
            title={tc("tabs.newAria")}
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
              aria-label={tc("newMenu.title")}
              style={
                newSessionMenuPos
                  ? { top: newSessionMenuPos.top, left: newSessionMenuPos.left }
                  : undefined
              }
            >
              <div className="new-session-popover-head">
                <div className="new-session-popover-title">{tc("newMenu.title")}</div>
                <div className="new-session-popover-sub">{tc("newMenu.subtitle")}</div>
              </div>
              <div className="new-session-section new-session-browser">
                <div className="new-session-section-head">
                  <span className="new-session-section-title">{tc("newMenu.browserTitle")}</span>
                  <span className="new-session-section-sub">{tc("newMenu.browserSub")}</span>
                </div>
                <div className="new-session-browser-actions">
                  <button
                    type="button"
                    className="new-session-bot-main new-session-project-main"
                    onClick={() => {
                      setShowNewSessionMenu(false);
                      openBrowserTab("", "default", undefined, "full", { applyHomepage: true });
                    }}
                  >
                    <IconGlobe size={15} />
                    <span className="new-session-bot-info">
                      <span className="new-session-bot-name">{tc("newMenu.newBrowserTab")}</span>
                      <span className="new-session-bot-role">{tc("newMenu.newBrowserTabSub")}</span>
                    </span>
                    <IconChevronRight size={13} />
                  </button>
                </div>
              </div>
              {terminalBridgeAvailable && (
                <div className="new-session-section new-session-terminal">
                  <div className="new-session-section-head">
                    <span className="new-session-section-title">{tc("newMenu.terminalTitle")}</span>
                    <span className="new-session-section-sub">
                      {canCreateTerminal
                        ? tc("newMenu.defaultShell", { shell: shellNames[terminalPrefs.value.shell] })
                        : terminalUnavailableHint}
                    </span>
                  </div>
                  <div className="new-session-shell-list" role="group" aria-label={tc("newMenu.selectShellGroup")}>
                    {terminalShellChoices.map(({ shell, available }) => {
                      const isDefault = shell === terminalPrefs.value.shell;
                      const disabled = !canCreateTerminal || !available;
                      const title = !canCreateTerminal
                        ? terminalUnavailableHint
                        : !available
                          ? tc("newMenu.shellNotFound", { shell: shellNames[shell] })
                          : tc("newMenu.newShellTerminal", { shell: shellNames[shell], defaultSuffix: isDefault ? tc("newMenu.defaultSuffix") : "" });
                      return (
                        <button
                          key={shell}
                          type="button"
                          className={`new-session-shell-btn${isDefault ? " is-default" : ""}`}
                          data-shell={shell}
                          disabled={disabled}
                          title={title}
                          aria-label={tc("newMenu.newShellTerminalAria", { shell: shellNames[shell] })}
                          onClick={() => createTerminalFromMenu(shell)}
                        >
                          <ShellBrandIcon shell={shell} size={15} />
                          <span className="new-session-shell-name">{shellNames[shell]}</span>
                        </button>
                      );
                    })}
                    {remote.ready && <button className="new-session-shell-btn" type="button"
                      onClick={() => { setShowNewSessionMenu(false); openSettings("hosts"); }}
                      title={tc("newMenu.manageSsh")}>
                      <IconGlobe size={15} /><span className="new-session-shell-name">SSH</span>
                    </button>}
                  </div>
                </div>
              )}
              <div className="new-session-section new-session-chat">
                <div className="new-session-section-head">
                  <span className="new-session-section-title">{tc("newMenu.sessionTitle")}</span>
                  <span className="new-session-section-sub">
                    {projectSessionChannel ? tc("newMenu.sessionSubProject") : tc("newMenu.sessionSubDefault")}
                  </span>
                </div>
                {projectSessionChannel ? (
                  <div className="new-session-bot-list">
                    <div className="new-session-bot-row">
                      <button
                        type="button"
                        className="new-session-bot-main new-session-project-main"
                        title={tc("newMenu.pickBotTitle")}
                        onClick={() => {
                          setShowNewSessionMenu(false);
                          setWorkspaceTarget({ kind: "channel", channel: projectSessionChannel, current: true });
                        }}
                      >
                        <IconFolder size={15} />
                        <span className="new-session-bot-info">
                          <span className="new-session-bot-name">
                            {projectSessionChannel.worktreeBranch ? tc("newMenu.newInWorktree") : tc("newMenu.newInProject")}
                          </span>
                          <span className="new-session-bot-role">{tc("newMenu.pickBotTitle")}</span>
                        </span>
                        <IconChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                ) : enabledBots.length === 0 ? (
                  <div className="new-session-popover-empty">
                    <span>{tc("newMenu.noAgents")}</span>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={() => {
                        setShowNewSessionMenu(false);
                        setShowCreateBot(true);
                      }}
                    >
                      <IconPlus size={13} /> {tc("newMenu.createNewBot")}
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
                            title={defaultRt ? tc("newMenu.useRuntimeForBot", { runtime: defaultRt.label, bot: bot.name }) : tc("newMenu.noAgentDetected")}
                            onClick={() => defaultRt && void createSession(bot.id, defaultRt.type)}
                          >
                            <BotAvatar value={bot.avatar} size="sm" />
                            <div className="new-session-bot-info">
                              <span className="new-session-bot-name">{bot.name}</span>
                              <span className="new-session-bot-role">{bot.role}</span>
                            </div>
                          </button>
                          <div className="new-session-rt-pills" role="group" aria-label={tc("newMenu.selectEngineForBot", { bot: bot.name })}>
                            {sessionRuntimes.map(rt => (
                              <button key={rt.type} type="button"
                                className={`new-session-rt-btn ${rt === defaultRt ? "is-default" : ""}`}
                                disabled={creatingSession}
                                title={tc("newMenu.useRuntimeForBot", { runtime: rt.label, bot: bot.name })}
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
                  <IconPlus size={12} /> {tc("newMenu.newBotFoot")}
                </button>
              </div>
            </div>
          )}
        </div>
        </div>
        <div className={`topbar-right${inspectorVisible ? " inspector-open" : ""}`}>
        {host && (child || visibleChatId) && <button className="chrome-button session-window-action"
          aria-label={child ? tc("topbar.recallWindow") : tc("topbar.popoutSession")} title={child ? tc("topbar.recallWindow") : tc("topbar.popoutSession")}
          disabled={sessionWindow.moving} onClick={() => void sessionWindow.move()}>
          {child ? <IconRotateCcw size={16} /> : <IconMaximize size={16} />}
        </button>}
        {floating.available && <button className="chrome-button" aria-label={tc("topbar.floatingTerminal")} aria-expanded={!!floating.active}
          title={`${tc("topbar.floatingTerminal")}${terminalPrefs.value.key ? ` (Ctrl + Alt + ${terminalPrefs.value.key})` : ""}`} onClick={floating.toggle}><IconExternalLink size={16} /></button>}
        {(terminals.available || toolOutputs.localTabs.length > 0) && <button className="chrome-button term-topbar-btn" aria-label={tc("topbar.toggleTerminal")} title={tc("topbar.toggleTerminalTitle")} aria-expanded={Boolean(terminals.active || toolOutputs.active)}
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
        {visibleChatId && <button type="button" className="chrome-button" aria-label={tc("topbar.sideChat")} title={tc("topbar.sideChat")}
          aria-expanded={sideVisible} onClick={() => {
            setTourInspectorRevealed(false);
            if (sideVisible) setSideSource(undefined);
            else if (sideSource?.parent !== visibleChatId) setSideSource({ parent: visibleChatId });
          }}>
          <IconChat size={16} />
        </button>}
        {!showSettings && workspaceView === "chat" && (
          <button
            className="chrome-button inspector-toggle"
            onClick={() => { if (sideVisible) { setSideSource(undefined); setShowInspector(true); } else setShowInspector(v => !v); }}
            aria-label={tc("topbar.toggleInspector")}
            aria-expanded={showInspector && !sideVisible}
            title={tc("topbar.toggleInspector")}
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
              title={tc("topbar.viewChat")}
              onClick={() => {
                closeSettings();
                setWorkspaceView("chat");
                setShowSidebar(true);
              }}
            >
              <IconBot size={17} />
            </button>
            <button
              type="button"
              className={`rail-btn ${!showSettings && workspaceView === "tasks" ? "active" : ""}`}
              title={tc("topbar.viewTasks")}
              aria-label={tc("topbar.viewTasks")}
              aria-current={!showSettings && workspaceView === "tasks" ? "page" : undefined}
              data-onboarding-anchor="rail-tasks"
              onClick={() => {
                closeSettings();
                setWorkspaceView((v) => (v === "tasks" ? "chat" : "tasks"));
              }}
            >
              <IconCheckSquare size={16} />
            </button>
            <button
              className={`rail-btn ${!showSettings && workspaceView === "automations" ? "active" : ""}`}
              title={tc("topbar.viewAutomations")}
              onClick={() => {
                closeSettings();
                setWorkspaceView((v) => (v === "automations" ? "chat" : "automations"));
              }}
            >
              <IconZap size={16} />
            </button>
            <button
              className={`rail-btn ${!showSettings && workspaceView === "skills" ? "active" : ""}`}
              title={tc("topbar.viewSkills")}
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
              data-onboarding-anchor="rail-notifications"
              className={`rail-btn ${showNotifications ? "active" : ""}`}
              title={tc("topbar.notifications", { count: totalUnreadNotifications })}
              aria-label={tc("topbar.notifications", { count: totalUnreadNotifications })}
              aria-expanded={showNotifications}
              onClick={() => showNotifications ? closeNotifications() : setUserNotificationsOpen(true)}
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
            {!child && (
              <button
                type="button"
                className={`rail-btn ${!showSettings && workspaceView === "onboarding" ? "active" : ""}`}
                title={tc("topbar.viewOnboarding")}
                aria-label={tc("topbar.viewOnboarding")}
                aria-current={!showSettings && workspaceView === "onboarding" ? "page" : undefined}
                data-onboarding-anchor="rail-onboarding-guide"
                onClick={() => {
                  closeSettings();
                  closeNotifications();
                  setWorkspaceView((v) => (v === "onboarding" ? "chat" : "onboarding"));
                }}
              >
                <IconBook size={16} />
                {shouldShowGuideRailDot(systemInfo?.settings) ? (
                  <span className="rail-guide-dot" aria-hidden="true" data-testid="onboarding-rail-dot" />
                ) : null}
              </button>
            )}
          </div>
          <div className="rail-bottom">
            <div className="user-menu-anchor" ref={userMenuRef}>
              <button
                type="button"
                className={`user-badge user-badge-btn ${showUserMenu || showSettings ? "open" : ""}`}
                title={tc("topbar.menuTitle")}
                aria-expanded={showUserMenu}
                aria-haspopup="menu"
                onClick={() => setShowUserMenu((v) => !v)}
              >
                H
              </button>
              {showUserMenu && (
                <div className="user-menu-popover" role="menu" aria-label={tc("topbar.menuAria")}>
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
                      <span className="user-menu-item-text">{tc("topbar.settings")}</span>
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
                          body: tc("topbar.feedbackBody", { versionLine: systemInfo?.version ? `\nhaoAgent ${systemInfo.version}` : "" }),
                        });
                      }}
                    >
                      <span className="user-menu-icon" aria-hidden="true">
                        <IconChat size={14.5} />
                      </span>
                      <span className="user-menu-item-text">{tc("topbar.sendFeedback")}</span>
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
                        {checkingCliUpdates ? tc("topbar.checkingUpdates") : tc("topbar.checkUpdates")}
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
                      <span className="user-menu-item-text">{tc("topbar.restartApp")}</span>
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
          <aside className="sidebar" data-onboarding-anchor="chat-session-list">
            <PanelResizeHandle side="left" onResize={setLeftPanelWidth} />
            <div className="sidebar-search-bar" role="search">
              <IconSearch size={15} />
              <input
                ref={sidebarSearchRef}
                aria-label={tc("sidebar.searchAria")}
                placeholder={t("sidebar.searchPlaceholder")}
                title={tc("sidebar.searchTitle")}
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
                ? <button type="button" className="sidebar-search-clear" aria-label={t("sidebar.clearSearch")}
                    onClick={() => { setSearchQuery(""); sidebarSearchRef.current?.focus(); }}><IconClose size={12} /></button>
                : <kbd className="sidebar-search-kbd" title={tc("sidebar.paletteHint", { shortcut: palette.shortcut })} aria-hidden="true">Ctrl ⇧ {palette.shortcut}</kbd>}
            </div>
            <div className="sidebar-scroll" ref={bindSidebarScroll} onScroll={() => setSidebarContextMenu(null)}>
              {q && (
                <SidebarMessageSearch
                  query={searchQuery}
                  channels={allChannelMap}
                  projects={projects}
                  bots={botMap}
                  onOpenHit={(channelId, messageId) => void jumpToMessage(channelId, messageId)}
                  onOpenAll={() => {
                    setSearchText(searchQuery.trim());
                    setSearchScope("");
                  }}
                />
              )}
              <div className="sec-header">
                <button type="button" className="sec-toggle" aria-expanded={showGroupChats} aria-controls="sidebar-group-chats"
                  onClick={() => setGroupChatsOpen(v => !v)}>
                  <IconChevronRight size={12} className={`disclosure-chevron ${showGroupChats ? "open" : ""}`} />
                  <span>{t("sidebar.groupChats")}</span>
                </button>
                <button type="button" className="sec-add-btn" title={t("sidebar.createGroup")} aria-label={t("sidebar.createGroup")}
                  onClick={() => setShowCreateGroup(true)}><IconPlus /></button>
              </div>
              <Collapsible open={showGroupChats} className="sec-collapsible">
                <div id="sidebar-group-chats" className="sec-list">
                  {groupChatsEmptyKey ? (
                    <div className="sidebar-quiet">{t(groupChatsEmptyKey)}</div>
                  ) : (
                    filteredGroups.map((ch) => {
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
                                  ariaLabel={tc("sidebar.renameGroupAria", { name: ch.name })}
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
                            <span className="session-attention-dot" title={tc("sidebar.waitingApproval")} />
                          ) : ch.busy ? (
                            <span className="activity-spinner" title={tc("sidebar.running")} aria-label={tc("sidebar.running")} />
                          ) : finishedChannels.has(ch.id) ? (
                            <span className="session-unread-dot" title={tc("sidebar.newTaskResult")} />
                          ) : (channelUnreadMap[ch.id] ?? 0) > 0 ? (
                            <span className="session-unread-dot" title={tc("sidebar.unreadNotification")} />
                          ) : null}
                        </button>
                      );
                    })
                  )}
                </div>
              </Collapsible>
              <div className="sec-header">
                <button type="button" className="sec-toggle" aria-expanded={showBots} aria-controls="sidebar-bots"
                  onClick={() => setBotsOpen(v => !v)}>
                  <IconChevronRight size={12} className={`disclosure-chevron ${showBots ? "open" : ""}`} />
                  <span>{t("sidebar.bots")}</span>
                </button>
                <BotActions hidePaused={hidePaused} togglePaused={() => setHidePaused(!hidePaused)} sorted={sortBots} toggleSort={() => setSortBots(!sortBots)}
                  collapsed={botsCollapsed} toggleAll={() => setCollapsedBotIds(prev => ({ ...prev, ...Object.fromEntries(filteredBots.map(b => [b.id, !botsCollapsed])) }))}
                  addBot={() => setShowCreateBot(true)} />
              </div>
              <Collapsible open={showBots} className="sec-collapsible">
                <div id="sidebar-bots" className="sec-list">
                  {botsEmptyKey ? (
                    <div className="sidebar-quiet">{t(botsEmptyKey)}</div>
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
                          (tc("sidebar.defaultMainSession").toLowerCase().includes(q) || DEFAULT_MAIN_SESSION_LEGACY.includes(q)));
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
                            ? tc("sidebar.defaultMainSession")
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
                            ? tc("sidebar.stateDone")
                            : progress?.state === "error"
                              ? tc("sidebar.stateError")
                              : progress?.state === "cancelled"
                                ? tc("sidebar.stateCancelled")
                                : tc("sidebar.stateRunning");
                        const progressLabel = progress
                          ? `${stateLabel} · ${progress.activity} · ${formatTime(progress.updatedAt, locale)}`
                          : "";
                        const sessionTooltip = [
                          opts?.isHome ? tc("sidebar.defaultMainSession") : isPrimary ? tc("terms.mainSession") : tc("terms.subSession"),
                          progressLabel,
                          displayName,
                          channel.workspaceRoot,
                          sessionRtLabel ? tc("sidebar.runtimePrefix", { value: sessionRtLabel }) : "",
                          channel.session?.model ? tc("sidebar.modelPrefix", { value: channel.session.model }) : "",
                          channel.session?.reasoningEffort
                            ? tc("sidebar.reasoningPrefix", { value: channel.session.reasoningEffort })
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
                                  ariaLabel={tc("sidebar.renameSessionAria", { name: channel.name })}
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
                                  {tc("sidebar.subsessionTasks", { done: channel.session.finishedPendingTasks ?? 0, total: channel.session.pendingTasks })}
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
                                  aria-label={opts.isRootCollapsed ? tc("sidebar.toggleSubsessionsExpand", { name: displayName, count: opts.childCount }) : tc("sidebar.toggleSubsessionsCollapse", { name: displayName, count: opts.childCount })}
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
                                <span className="session-attention-dot" title={tc("sidebar.waitingApproval")} />
                              ) : isBusySession ? (
                                !hasRuntimeLogo ? (
                                  <span className="activity-spinner" title={tc("sidebar.running")} aria-label={tc("sidebar.running")} />
                                ) : null
                              ) : finishedChannels.has(channel.id) ? (
                                <span className="session-unread-dot" title={tc("sidebar.newTaskResult")} />
                              ) : (channelUnreadMap[channel.id] ?? 0) > 0 ? (
                                <span className="session-unread-dot" title={tc("sidebar.unreadNotification")} />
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
                                    title={isBusySession ? tc("sidebar.runtimeBusy", { label: RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType }) : (RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType)}
                                    aria-label={isBusySession ? tc("sidebar.runtimeBusy", { label: RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType }) : (RUNTIME_SHORT_LABELS[channel.session.runtimeType] || channel.session.runtimeType)}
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
                          showToastMsg(error instanceof Error ? error.message : tc("toast.cannotOpenMainSession"));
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
                                    ? tc("sidebar.expandBotSessionsAria", { name: bot.name, count: totalSessionsCount })
                                    : tc("sidebar.collapseBotSessionsAria", { name: bot.name })
                                }
                                title={
                                  isCollapsed
                                    ? tc("sidebar.expandSessions", { count: totalSessionsCount })
                                    : tc("sidebar.collapseSessions", { count: totalSessionsCount })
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
                                <span className="bot-avatar-status session-unread-dot" title={tc("sidebar.newTaskResult")} />
                              ) : null}
                            </div>
                            <div className="bot-row-info">
                              <div className="bot-row-top">
                                {isRenamingBot ? (
                                  <InlineRenameInput
                                    initialValue={bot.name}
                                    ariaLabel={tc("sidebar.renameBotAria", { name: bot.name })}
                                    disabled={renameSaving}
                                    onCommit={(next) => void handleCommitInlineRename(inlineRename, next)}
                                    onCancel={() => setInlineRename(null)}
                                  />
                                ) : (
                                  <>
                                    <span className="bot-row-name">{bot.name}</span>
                                    {!bot.enabled ? (
                                      <span className="bot-state-pill paused">{tc("sidebar.paused")}</span>
                                    ) : bot.status === "busy" || (isCollapsed && hasBusySubSession) ? (
                                      <span className="bot-state-pill busy">{tc("sidebar.running")}</span>
                                    ) : null}
                                  </>
                                )}
                              </div>
                              <div className="bot-row-sub">{recent && recent.id !== dmId ? recent.name : bot.role}</div>
                            </div>
                            {!isRenamingBot && (
                            <div className="bot-row-controls">
                              {recent && <time dateTime={recent.updatedAt} title={formatMessageTimestamp(recent.updatedAt, locale)}>{sidebarTime(recent.updatedAt)}</time>}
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
                                {showAllSessions ? tc("sidebar.collapse") : tc("sidebar.viewAll", { count: hiddenSessionCount })}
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
                onOpenRemoteHost={activateRemoteHost}
                onSearch={setSearchScope} onRemove={removeProject}
                onAgentHistory={project => {
                  closeSettings();
                  setWorkspaceView("chat");
                  setSideSource(undefined);
                  setShowInspector(true);
                  setHistoryProjectId(project.id);
                  setInspectorTab("agent-history");
                }}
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
                      <span>{t("sidebar.archived")}</span><span className="sec-count">{filteredArchivedChannels.length}</span>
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
                                ? tc("sidebar.groupMeta", { count: channel.memberBotIds.length })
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
                              const archivedTimeTooltip = `${channel.archivedAt ? tc("time.archivedAt") : tc("time.lastUpdatedAt")} ${formatMessageTimestamp(archivedAt, locale)}`;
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
                                          ariaLabel={tc("sidebar.renameSessionAria", { name: channel.name })}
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
                                            <span className="archived-badge" title={tc("sidebar.scheduledBadgeTitle")}>
                                              <IconClock size={10} />
                                              <span>{tc("sidebar.scheduledBadge")}</span>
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
                                      aria-label={isGroupChannel ? tc("sidebar.restoreGroupAria", { name: channel.name }) : tc("sidebar.restoreSessionAria", { name: channel.name })}
                                      title={isGroupChannel ? tc("sidebar.restoreGroupTitle", { name: channel.name }) : tc("sidebar.restoreSessionTitle", { name: channel.name })}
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
              onRemoteHostsChange={async () => { await remote.refresh(); }}
              remoteReady={remote.ready}
              remoteError={child ? remote.error || tm("remoteHostsLib.desktopOnlyHint") : remote.error}
              onRemoteRetry={child ? () => { void remote.refresh(); } : remote.retry}
              onOpenRemoteTerminal={canCreateRemoteTerminal ? openRemoteTerminal : undefined}
              onAddRemoteProject={(host) => {
                closeSettings();
                setWorkspaceTarget({ kind: "add", source: "remote", hostId: host.id });
              }}
              bots={bots}
              channels={channels}
              milestones={tokenMilestones}
              onRefresh={(forceRuntimeRefresh) => refreshCore(forceRuntimeRefresh, { revalidate: true })}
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
              onPreviewStartup={() => setStartupPreviewOpen(true)}
              onOpenOnboarding={openOnboardingShowcase}
              onboardingReturnStep={onboardingReturnStep}
              onReturnToOnboarding={() => {
                const targetStep =
                  onboardingReturnStep ??
                  systemInfo?.settings.onboarding?.lastStep ??
                  "engines";
                openOnboardingResume(targetStep);
              }}
              onDismissHint={dismissOnboardingHint}
            />
          ) : workspaceView === "tasks" ? (
            <TasksHubView
              activeTab={tasksTab}
              onTabChange={setTasksTab}
              activeChannelId={activeChannelId}
              activeChannel={activeChannel}
              bots={bots}
              channels={channels}
              onOpenChannel={jumpToSession}
              itemsRefreshSignal={itemsRefreshSignal}
              itemTarget={itemTarget}
              onItemLocated={() => setItemTarget(undefined)}
              workspaceRoot={activeChannel?.workspaceRoot || undefined}
              onOpenSession={(targetId) => {
                void openChannelEnsured(targetId);
              }}
              onToast={showToastMsg}
            />
          ) : workspaceView === "skills" ? (
            <SkillsPage
              bots={bots}
              initialSkillName={focusedSkillName || undefined}
              onClose={() => setWorkspaceView("chat")}
              onToast={showToastMsg}
            />
          ) : workspaceView === "onboarding" ? (
            <OnboardingHubView
              settings={systemInfo?.settings}
              onClose={() => {
                flushGuideProgressPatch();
                setWorkspaceView("chat");
              }}
              onStartQuickStart={startQuickStartFromHub}
              onOpenTourModule={handleOpenTourModuleFromHub}
            />
          ) : workspaceView === "automations" ? (
            <div className="hub-view">
              <div className="hub-view-head">
                <div className="hub-view-title-group">
                  <div className="hub-view-icon">
                    <IconZap size={18} />
                  </div>
                  <div>
                    <h2>{tc("views.automationsTitle")}</h2>
                    <p>{tc("views.automationsSub")}</p>
                  </div>
                </div>
              </div>
              <div className="hub-view-scroll">
                <AutomationsPanel
                  activeChannel={activeChannel}
                  bots={bots}
                  runtimes={runtimes}
                  refreshSignal={automationsRefreshSignal}
                  tourCreateOpen={tourAutomationsCreateOpen}
                  onJumpToSession={jumpToSession}
                  onToast={showToastMsg}
                />
              </div>
            </div>
          ) : away ? (
            <section className="session-away">
              <strong>{tc("views.openedInChildTitle", { name: activeChannel?.name })}</strong>
              <p>{tc("views.openedInChildDesc")}</p>
              <button className="btn primary" onClick={() => host?.focus(activeChannelId)}>{tc("views.focusChild")}</button>
              <button className="btn" onClick={() => host?.recall(activeChannelId)}>{tc("views.recallSession")}</button>
            </section>
          ) : (activeFileTab && !editorSplitActive) || isBrowserFull || expandedTerminal ? null : (
            <>
          {daemonError && (
            <div className="daemon-error-banner" role="alert">
              <div className="daemon-error-row">
                <span>{daemonError}</span>
                <button className="btn xs" onClick={() => void refreshCore(false, { revalidate: true })}>
                  {tc("views.retryConnect")}
                </button>
              </div>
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
                <p className="empty-brand-sub">{tc("empty.subtitle")}</p>

                <div className="empty-actions">
                  <button type="button" className="empty-action-btn" onClick={() => setWorkspaceTarget({ kind: "add" })}>
                    <IconFolder size={15} /><span>{tc("empty.addProject")}</span>
                  </button>
                  <button
                    type="button"
                    className="empty-action-btn"
                    onClick={() => setShowCreateBot(true)}
                  >
                    <IconBot size={15} />
                    <span>{tc("empty.createBot")}</span>
                  </button>
                  <button
                    type="button"
                    className="empty-action-btn"
                    onClick={() => setShowCreateGroup(true)}
                  >
                    <IconGroup size={15} />
                    <span>{tc("empty.createGroup")}</span>
                  </button>
                </div>

                <div className="empty-shortcuts" aria-label={tc("empty.shortcutsAria")}>
                  <div className="empty-shortcut-row">
                    <span>{tc("empty.createBot")}</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>N</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>{tc("empty.createGroup")}</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>⇧</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>N</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>{tc("empty.openSkills")}</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>K</kbd>
                    </span>
                  </div>
                  <div className="empty-shortcut-row">
                    <span>{tc("empty.toggleSidebar")}</span>
                    <span className="empty-shortcut-keys">
                      <kbd>Ctrl</kbd>
                      <span className="kbd-plus">+</span>
                      <kbd>B</kbd>
                    </span>
                  </div>
                </div>
              </div>
              <div className="empty-workspace-spacer" />
              {offers.some(offer => offer.kind !== "draft_issue") && (
                <div className="composer-outer" data-onboarding-anchor="chat-composer">{conversationPrompts}</div>
              )}
              <div className="empty-workspace-footer">
                <button
                  type="button"
                  className="onboarding-empty-link"
                  onClick={() =>
                    openOnboardingResume(
                      !systemInfo?.settings.onboardingCompletedAt &&
                        systemInfo?.settings.onboarding?.lastStep &&
                        ONBOARDING_STEPS.indexOf(systemInfo.settings.onboarding.lastStep) >= 0
                        ? systemInfo.settings.onboarding.lastStep
                        : "showcase"
                    )
                  }
                >
                  <IconSparkles size={13} />
                  <span>
                    {!systemInfo?.settings.onboardingCompletedAt &&
                    systemInfo?.settings.onboarding?.lastStep &&
                    ONBOARDING_STEPS.indexOf(systemInfo.settings.onboarding.lastStep) >= 0
                      ? tc("empty.resumeOnboarding", {
                          current: ONBOARDING_STEPS.indexOf(systemInfo.settings.onboarding.lastStep) + 1,
                          total: ONBOARDING_STEPS.length,
                        })
                      : tc("empty.openOnboarding")}
                  </span>
                </button>
                <a
                  href={GITHUB_PROJECT_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="empty-github-pill"
                >
                  <IconExternalLink size={14} />
                  <span>{tc("empty.openGithub")}</span>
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
                        ? tc("ws.reconnectingBanner", { attempt: Math.max(1, wsState.attempt), max: wsState.maxAttempts })
                        : wsState.phase === "disconnected"
                          ? tc("ws.disconnectedBanner", { max: wsState.maxAttempts })
                          : tc("ws.reconnectedBanner")}
                    </span>
                    <div className="ws-conn-banner-actions">
                      {wsState.phase === "reconnecting" && (
                        <button type="button" className="btn xs" onClick={handleReconnectNow}>
                          {tc("ws.reconnectNow")}
                        </button>
                      )}
                      {wsState.phase === "disconnected" && (
                        <>
                          <button type="button" className="btn primary xs" onClick={handleReconnectNow}>
                            {tc("ws.reconnect")}
                          </button>
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => void handleRefreshProgress()}
                          >
                            {tc("ws.refreshProgress")}
                          </button>
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => setWsDetailExpanded((v) => !v)}
                          >
                            {wsDetailExpanded ? tc("ws.collapseDetails") : tc("ws.showDetails")}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {wsState.phase === "disconnected" && wsDetailExpanded && (
                    <div className="ws-conn-banner-detail">
                      <span>{tc("ws.address", { url: getApiBase() })}</span>
                      <span>{tc("ws.reason", { reason: wsError || tc("ws.defaultError") })}</span>
                      {wsState.lastDisconnectedAt && (
                        <span>
                          {tc("ws.disconnectedAt", { time: formatTime(wsState.lastDisconnectedAt, locale) })}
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
                  const parentLabel = isHomeParent ? tc("sidebar.defaultMainSession") : parentChannel.name;
                  const subRtLabel =
                    RUNTIME_SHORT_LABELS[activeChannel.session.runtimeType] || "";
                  const subProgress = activeChannel.session.taskProgress;
                  const subStatusLabel = activeChannel.session.busy
                    ? tc("subsession.statusRunning")
                    : subProgress?.state === "done"
                      ? tc("subsession.statusDone")
                      : subProgress?.state === "error"
                        ? tc("subsession.statusFailed")
                        : subProgress?.state === "cancelled"
                          ? tc("subsession.statusCancelled")
                          : "";
                  return (
                    <div className="subsession-context-bar">
                      <nav className="subsession-nav" aria-label={tc("subsession.navAria")}>
                        <button
                          type="button"
                          className="subsession-back-btn"
                          title={tc("subsession.backToMainTitle", { name: parentLabel })}
                          onClick={() => jumpToSession(parentChannel.id)}
                        >
                          <IconChevronLeft size={13} className="subsession-back-arrow" />
                          <span>{tc("subsession.backToMain")}</span>
                        </button>
                        <div className="subsession-breadcrumb">
                          <button
                            type="button"
                            className="subsession-crumb-parent"
                            title={tc("subsession.switchToMainTitle", { name: parentLabel })}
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
                  const sessionBusyForSync =
                    Boolean(activeChannel.session?.busy) ||
                    (loadedChannelId === activeChannel.id &&
                      messages.some((m) => effectiveMessageStatus(m) === "streaming"));
                  return (
                    <div className="subsession-context-bar">
                      <nav className="subsession-nav" aria-label={tc("subsession.sourceGroupNavAria")}>
                        <button
                          type="button"
                          className="subsession-back-btn"
                          title={tc("subsession.backToGroupTitle", { name: groupLabel })}
                          onClick={() => jumpToSession(activeChannel.sourceGroupId!)}
                        >
                          <IconChevronLeft size={13} className="subsession-back-arrow" />
                          <span>{tc("subsession.backToGroup", { name: groupLabel })}</span>
                        </button>
                      </nav>
                      <div className="subsession-context-meta">
                        <span className="subsession-crumb-current">
                          {activeChannel.worktreeBranch ? tc("subsession.dispatchedByMasterBranch", { branch: activeChannel.worktreeBranch }) : tc("subsession.dispatchedByMaster")}
                        </span>
                        <SyncToGroupButton
                          sessionBusy={sessionBusyForSync}
                          syncing={syncingToGroup}
                          onSync={async () => {
                            if (syncingToGroup || sessionBusyForSync) return;
                            setSyncingToGroup(true);
                            try {
                              const result = await api.syncSessionToGroup(activeChannel.id, { wakeMaster: true });
                              showToastMsg(resolveSyncToGroupToast(result, groupLabel, tc));
                            } catch (err) {
                              showToastMsg(err instanceof Error ? err.message : tc("subsession.syncFailed"));
                            } finally {
                              setSyncingToGroup(false);
                            }
                          }}
                        />
                      </div>
                    </div>
                  );
                })()}
              <div ref={chatStageRef} className={`chat-stage ${chatFxVisualOn ? "bgfx-on" : ""}`}>
                {activeChannel && <ChatColumnResize />}
                {activeChannel && (
                  <ChatSearchBar {...chatSearch} partialScope={hasMoreOlder} />
                )}
                {activeChannel && !child && (
                  <button
                    type="button"
                    className="session-view-close"
                    aria-label={tc("subsession.closeViewAria", { name: activeChannel.name })}
                    title={tc("subsession.closeViewTitle")}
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
                  data-onboarding-anchor="chat-message-stream"
                  className="canvas-scroll"
                  onScroll={handleChatScroll}
                >
                {!child && showStarterChecklist && (
                  <OnboardingChecklist
                    onboarding={systemInfo?.settings.onboarding}
                    onUpdateChecklist={updateOnboardingChecklist}
                    onStartTeam={() => openOnboardingResume("teamSetup")}
                    onExploreFeature={() => {
                      markOnboardingFeatureExplored();
                      openBrowserTab("", "default", activeChannel?.id, "split", { applyHomepage: false });
                    }}
                  />
                )}
                {visibleMessages.length === 0 && !olderMessages.length && !hasMoreOlder && !activeChannel.session?.linkedHistory ? (
                  <div className="welcome-center">
                    {activeChannel.type === "group" ? (
                      <GroupAvatar members={activeGroupBots} size="lg" />
                    ) : (
                      <BotAvatar value={activeDmBot?.avatar} size="lg" />
                    )}
                    <h2 className="welcome-title">
                      {tc("welcome.title", { name: activeDmBot?.name || activeChannel.name })}
                    </h2>
                    <p className="welcome-sub">
                      {activeChannel.type === "group"
                        ? tc("welcome.groupSub", { count: activeGroupBots.length, names: activeGroupBots.map((b) => b.name).join(tc("welcome.listSeparator")) })
                        : activeDmBot?.role || tc("welcome.dmSub")}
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
                            onClick={() => insertMention(mentionAllToken)}
                          >
                            {tc("mention.allTag")}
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
                          <IconPlus size={12} /> {tc("welcome.manageGroupMembers")}
                        </button>
                      </div>
                    )}
                    <StarterMissionCards
                      channelType={activeChannel.type === "group" ? "group" : "dm"}
                      hasProject={Boolean(activeChannel.projectId || activeChannel.workspaceRoot)}
                      onPickPrompt={(prompt) => {
                        setDraft(prompt);
                        focusComposer();
                      }}
                    />
                  </div>
                ) : (
                  <div className="chat-stream">
                    <ThoughtTranslation.Provider value={translation}>
                    {activeChannel.session?.linkedHistory && (
                      <LinkedHistoryTranscript
                        key={`${activeChannel.id}:${activeChannel.session.linkedHistory.id}`}
                        channelId={activeChannel.id}
                        history={activeChannel.session.linkedHistory}
                        hasLocalMessages={visibleMessages.length > 0 || olderMessages.length > 0}
                        firstLocalMessageAt={messages.find((m) => m.createdAt)?.createdAt}
                      />
                    )}
                    {hasMoreOlder && (
                      <button type="button" className="btn xs chat-load-earlier" disabled={loadingOlder}
                        onClick={() => void loadEarlierMessages()}>
                        {loadingOlder ? tc("message.loadingEarlier") : tc("message.loadEarlier")}
                      </button>
                    )}
                    {olderMessages.length > 0 && <>
                      {olderMessages.map(m =>
                        <div key={m.id} data-msg-id={m.id} className={`msg-row search-history-row ${highlightedMessageId === m.id ? "msg-jump-highlight" : ""}`}>
                          <small>{m.senderType === "user" ? tc("message.senderMe") : m.senderType === "system" ? tc("message.senderSystem") : botMap.get(m.senderBotId ?? "")?.name || tc("message.senderBot")} · {formatMessageTimestamp(m.createdAt, locale)}</small>
                          <MarkdownContent content={m.content} mentionTokens={mentionTokens} />
                        </div>)}
                      <div className="search-history-end">{tc("message.searchHistoryEnd")}</div>
                    </>}
                    <GroupReplyList messages={visibleMessages} grouped={activeChannel.type === "group"}
                      bots={botMap} renderMessage={renderMessageRow} />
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
                        hasMoreHistory={hasMoreOlder} loadingHistory={loadingOlder} onLoadEarlier={() => void loadEarlierMessages()}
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
                    key={activeChannel.id}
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
                    onCloseInspectedRevision={handleCloseInspectedRevision}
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
              <div className="composer-outer" data-onboarding-anchor="chat-composer">
                {conversationPrompts}
                {activeChannel?.hostId && !detachedHostLoading && activeChannelRemoteHost?.state !== "connected" && (
                  <div className="composer-remote-status" role="status" aria-live="polite">
                    <div className="composer-remote-offline-card">
                      <div className="composer-remote-text">
                        <strong>
                          {activeChannelRemoteHost ? tc("remoteBanner.hostLabel", { label: activeChannelRemoteHost.label }) : tc("remoteBanner.linkedHost")}
                          {activeChannelRemoteHost?.state === "connecting" || activeChannelRemoteHost?.state === "reconnecting"
                            ? tc("remoteBanner.connecting")
                            : tc("remoteBanner.notConnected")}
                        </strong>
                        <span className="composer-remote-offline-sub">
                          {activeChannelRemoteHost?.error
                            ? localizeDaemonError(activeChannelRemoteHost.error)
                            : (child && !activeChannelRemoteHost && remote.error) || tc("remoteBanner.offlineHint")}
                        </span>
                      </div>
                      <div className="composer-remote-actions">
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
                              ? tc("remoteBanner.connectingBtn")
                              : tc("remoteBanner.connect")}
                          </button>
                        ) : child && remote.error ? (
                          <button type="button" className="btn xs" onClick={() => void remote.refresh()}>
                            {t("actions.retry")}
                          </button>
                        ) : (
                          <button type="button" className="btn xs" onClick={() => openSettings("hosts")}>
                            {tc("remoteBanner.hostSettings")}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                {remoteIssue && activePool.connected && (
                  <div className="composer-remote-status" role="status">
                    <div className="composer-remote-offline-card">
                      <div className="composer-remote-text"><strong>{remoteIssue}</strong></div>
                      <button className="btn xs" type="button" onClick={() => void activePool.refresh()}>{tc("remoteBanner.refreshRemoteCli")}</button>
                    </div>
                  </div>
                )}
                {showScrollBottom && messages.length > 0 && (
                  <button
                    type="button"
                    className="scroll-bottom-btn"
                    title={tc("composer.scrollBottom")}
                    onClick={() => {
                      autoFollowRef.current = true;
                      setShowScrollBottom(false);
                      scrollToBottom(true);
                    }}
                  >
                    <IconArrowDown size={15} />
                  </button>
                )}

                {!composerCollapsed && showMentionMenu && activeChannel.type === "group" && mentionCandidates.length > 0 && (
                  <div className="mention-menu" ref={mentionMenuRef} role="listbox" aria-label={tc("mention.menuAria")}>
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
                              {item.kind === "all" ? tc("mention.allTag") : item.label}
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
                  <div className="composer-queue-bar" aria-label={tc("queue.aria")}>
                    <div className="composer-queue-head">
                      <span>{tc("queue.count", { count: activeQueue.length })}</span>
                      <span className="composer-queue-hint">{awaitingInitialization ? tc("queue.hintWaiting") : tc("queue.hintNormal")}</span>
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
                              <span className="composer-queue-att" title={tc("queue.attachmentsTitle", { count: item.attachments.length })}>
                                <IconPaperclip size={11} />
                                {item.attachments.length}
                              </span>
                            )}
                            <button
                              type="button"
                              className="composer-queue-steer"
                              disabled={awaitingInitialization || steeringQueueId !== null}
                              title={tc("queue.steerTitle")}
                              onClick={() => void handleSteerQueuedItem(item)}
                            >
                              <IconArrowUp size={11} />
                              <span>{isSteeringThis ? tc("queue.steering") : tc("queue.steer")}</span>
                            </button>
                            <button
                              type="button"
                              className="composer-queue-remove"
                              aria-label={tc("queue.cancelAria")}
                              title={tc("queue.removeTitle")}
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
                    selectedSuggestions={composerAssist.selectedSuggestions}
                    loading={composerAssist.suggestionsLoading}
                    onPick={composerAssist.pickSuggestion}
                    onDismiss={composerAssist.dismissSuggestions}
                    onRefresh={composerAssist.refreshSuggestions}
                  />
                )}
                <div
                  className={`composer-card-shell ${composerCollapsed ? "is-collapsed" : ""}`}
                  onDragEnter={handleComposerDragEnter}
                  onDragOver={handleComposerDragOver}
                  onDragLeave={handleComposerDragLeave}
                  onDrop={handleComposerDrop}
                >
                <div className="composer-card-slot" id="chat-composer-editor" inert={composerCollapsed ? true : undefined}>
                <div
                  className={`composer-card ${composerDragOver ? "drag-over" : ""}`}
                >
                  {composerDragOver && (
                    <div className="composer-drop-overlay" aria-hidden="true">
                      {composerDragOver === "tree" ? tc("composer.dropTreeHint") : tc("composer.dropHint")}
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
                        {tc("composer.quotingPrefix", { name: activeReplyTarget.senderName })}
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
                        aria-label={tc("composer.cancelQuote")}
                        title={tc("composer.cancelQuote")}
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
                    <div className="composer-attachments" aria-label={tc("composer.attachmentsAria")}>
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
                                title={tc("composer.enlargeImageTitle", { name: att.name || att.path, size: sizeText ? ` (${sizeText})` : "" })}
                                onClick={() => openComposerImageLightbox(att.id)}
                              >
                                <img
                                  src={att.previewUrl}
                                  alt={att.name || tc("composer.imageThumbnailAlt")}
                                  className="composer-att-thumb-img"
                                />
                                {att.uploading && (
                                  <span className="composer-att-uploading-mask">{tc("composer.uploading")}</span>
                                )}
                                {largeWarn && !att.uploading && (
                                  <span
                                    className="composer-att-image-badge"
                                    title={tc("composer.largeImageTitle")}
                                  >
                                    {tc("composer.largeBadge")}
                                  </span>
                                )}
                              </button>
                              <button
                                type="button"
                                className="composer-att-card-remove"
                                aria-label={tc("composer.removeNamedAria", { name: att.name || att.path })}
                                title={tc("composer.removeImageTitle")}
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
                          ? tc("composer.uploadingEllipsis")
                          : [typeLabel, sizeText].filter(Boolean).join(" · ") || tc("composer.fileFallback");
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
                              aria-label={tc("composer.removeNamedAria", { name: displayName })}
                              title={tc("composer.removeAttachmentTitle")}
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
                          ? tc("composer.placeholderRunningEmpty")
                          : tc("composer.placeholderRunning")
                        : activeChannel.type === "group"
                          ? tc("composer.placeholderGroup")
                          : tc("composer.placeholderDm")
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
                    onPasteFiles={handleComposerPastedFiles}
                  />
                  <div className="composer-toolbar">
                    <div className="composer-left">
                      <button
                        type="button"
                        className="composer-attach-btn"
                        title={uploadingFiles ? tc("composer.readingFiles") : tc("composer.addFileTitle")}
                        aria-label={tc("composer.uploadFileAria")}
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
                          title={tc("composer.enhanceTitle")}
                          aria-label={tc("composer.enhanceAria")}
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
                          title={tc("composer.mentionTitle")}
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
                            focusComposer();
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
                          selectedModel={activeChannel.session.effectiveModel ?? activeChannel.session.model}
                          selectedEffort={activeChannel.session.effectiveReasoningEffort ?? activeChannel.session.reasoningEffort}
                          orchestrator={remoteCli ? undefined : activeChannel.session.orchestrator}
                          align="right"
                          runtime={remoteIssue ? undefined : activeHealth}
                          remote={remoteCli ? {
                            host: activeChannelRemoteHost?.label,
                            issue: remoteIssue,
                            loading: remotePoolLoading,
                            refresh: activePool.connected ? activePool.refresh : undefined,
                          } : undefined}
                          modelGovernance={remoteCli ? undefined : systemInfo?.settings.subsessionRouting?.modelGovernance}
                          syncBotDefault={syncComposerBotDefault}
                          onSelect={async (patch) => {
                            const { channel } = await api.updateSessionConfig(activeChannel.id, {
                              ...(remoteCli ? { remoteExecutionMode: "remote-cli" } : {}),
                              model: patch.model ?? null,
                              reasoningEffort: patch.reasoningEffort ?? null,
                              orchestrator: patch.orchestrator ?? null,
                            }).catch(error => {
                              showToastMsg(error instanceof Error ? error.message : tc("toast.switchModelFailed"));
                              throw error;
                            });
                            recordChannelUpsert(channel);
                            setChannels((current) =>
                              current.map((item) => (item.id === channel.id ? channel : item))
                            );
                            if (patch.orchestrator) {
                              if (!channel.session?.orchestrator) {
                                throw new Error(tc("toast.orchestratorNotSaved"));
                              }
                              showToastMsg(tc("toast.appliedOrchestrator"));
                              return;
                            }
                            const syncBotDefault = syncComposerBotDefault && Boolean(patch.model || !activeChannel.session?.orchestrator);
                            if (syncBotDefault) {
                              try {
                                await api.updateBot(activeDmBot.id, {
                                  runtimeConfig: {
                                    ...activeDmBot.runtimeConfig,
                                    model: patch.model,
                                    reasoningEffort: patch.reasoningEffort,
                                  },
                                });
                              } catch {
                                showToastMsg(tc("toast.sessionModelSavedBotDefaultFailed"));
                                return;
                              }
                              await refreshCore(false, { revalidate: true });
                            }
                            const scopeText = syncBotDefault ? tc("composer.thisSessionAndBotDefault") : tc("composer.onlyThisSession");
                            if (!patch.model && !remoteCli) {
                              showToastMsg(tc("toast.restoredDefaultModel", { scope: scopeText }));
                              return;
                            }
                            const modelText = patch.model || tc("composer.defaultRemoteModel");
                            const effText = patch.reasoningEffort ? ` · ${patch.reasoningEffort}` : "";
                            showToastMsg(tc("toast.switchedModel", { model: modelText, effort: effText, scope: scopeText }));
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
                            title={tc("composer.viewGroupConfig")}
                            onClick={() => {
                              setShowInspector(true);
                              setInspectorTab("overview");
                            }}
                          >
                            <span className="runtime-chip-label">
                              {tc("composer.groupChip", { count: activeGroupBots.length })}
                            </span>
                            <IconChevronDown size={12} className="runtime-chip-chevron" />
                          </button>
                        </>
                      ) : null}
                      {(() => {
                        const groupMasterBot =
                          activeChannel.type === "group"
                            ? botMap.get(activeChannel.masterBotId ?? activeChannel.memberBotIds[0] ?? "")
                            : undefined;
                        const meterRuntimeType =
                          activeChannel.type === "group"
                            ? groupMasterBot?.runtimeType || activeRuntime
                            : activeRuntime || activeDmBot?.runtimeType;
                        const sessionMatchesMeterRuntime =
                          !activeChannel.session?.runtimeType ||
                          !meterRuntimeType ||
                          activeChannel.session.runtimeType === meterRuntimeType;
                        const meterModelId =
                          activeChannel.type === "group"
                            ? (sessionMatchesMeterRuntime
                                ? activeChannel.session?.effectiveModel || activeChannel.session?.model
                                : undefined) || groupMasterBot?.runtimeConfig.model
                            : activeChannel.session?.effectiveModel ||
                              activeChannel.session?.model ||
                              (!remoteCli &&
                              activeDmBot &&
                              (!activeChannel.session?.runtimeType ||
                                activeChannel.session.runtimeType === activeDmBot.runtimeType)
                                ? activeDmBot.runtimeConfig.model
                                : undefined);
                        return (
                          <ContextMeter
                            key={activeChannel.id}
                            channelId={activeChannel.id}
                            busy={isStreaming}
                            messages={messages}
                            nativeContextEnabled={activeChannel.type === "group"}
                            remoteCli={remoteCli}
                            modelId={meterModelId}
                            runtimeType={meterRuntimeType}
                            runtime={sessionHealth.find((item) => item.type === meterRuntimeType)}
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
                        );
                      })()}
                      <button
                        type="button"
                        className="icon-btn composer-collapse-btn"
                        title={tc("composer.collapseTitle")}
                        aria-label={tc("composer.collapseAria")}
                        aria-controls="chat-composer-editor"
                        aria-expanded={!composerCollapsed}
                        onClick={collapseComposer}
                      >
                        <IconChevronDown size={16} />
                      </button>
                      {isStreaming && !draft.trim() && !channelAttachments.length && !codeRefs.items.length ? (
                        <button type="button" className="send-circle stop" title={tc("composer.stopRunning")} aria-label={tc("composer.stopRunning")}
                          onClick={() => void api.cancelChannel(activeChannel.id)}><IconStop size={11} /></button>
                      ) : (
                        <button type="button" className="send-circle" disabled={!draft.trim() && !channelAttachments.length && !codeRefs.items.length}
                          title={isStreaming ? tc("composer.sendAndQueueTitle") : tc("composer.send")} aria-label={isStreaming ? tc("composer.sendAndQueueAria") : tc("composer.send")}
                          onClick={() => void handleSend(isStreaming ? "queue" : "normal")}><IconArrowUp size={15} /></button>
                      )}
                    </div>
                  </div>
                </div>
                </div>
                {composerCollapsed && (
                  <ComposerCollapsedBar
                    draft={draft}
                    attachmentCount={channelAttachments.length + codeRefs.items.length}
                    placeholder={tc("composer.collapsedPlaceholder")}
                    pendingAriaLabel={tc("composer.collapsedPendingAria")}
                    expandAriaLabel={tc("composer.expandAria")}
                    expandTitle={tc("composer.expandTitle")}
                    editorId="chat-composer-editor"
                    buttonRef={collapsedComposerRef}
                    onExpand={focusComposer}
                  />
                )}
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
              if (!target || channelWorkspace(target) !== ref.workspace) return showToastMsg(tc("toast.annotationWorkspaceChanged"));
              codeRefs.add(ref);
              showToastMsg(tc("toast.annotationAddedToDraft", { name: target.name }));
            }} />}
          {openFileTabs.filter(tab => tab.isDirty || tab === activeFileTab).map(tab => {
            const isHidden = showSettings || workspaceView !== "chat" || isBrowserFull || tab !== activeFileTab;
            if (tab.scope === "git-changes" && tab.channelId) {
              const targetChannel = channelMap.get(tab.channelId);
              const targetHostId = targetChannel?.hostId;
              return (
                <GitChangesTabHost
                  key={tab.tabId}
                  tab={tab}
                  channel={targetChannel}
                  gitEnabled={!targetHostId || remote.hosts.some(host => host.id === targetHostId && host.state === "connected")}
                  onAnnotate={targetChannel ? anchor => annotate(targetChannel, anchor) : undefined}
                  sharedGit={tab.channelId === activeChannelId ? git : undefined}
                  hidden={isHidden}
                  reviewDefaults={systemInfo?.settings.git?.reviewDefaults}
                  onOpenFile={(relPath) => {
                    if (targetChannel) openChannelFileInCenter(targetChannel, relPath, true, "workspace");
                  }}
                  onOpenDiffFile={(relPath) => {
                    if (targetChannel) openChannelFileInCenter(targetChannel, relPath, true, "workspace", undefined, undefined, { initialDiff: true });
                  }}
                  onToast={showToastMsg}
                />
              );
            }
            return (
              <div
                key={tab.tabId}
                className={editorSplitActive && !isHidden ? "editor-split-dock" : undefined}
                style={editorSplitActive && !isHidden ? { width: `${editorSplitWidth}px`, display: "flex", flexShrink: 0, minWidth: 280, maxWidth: "70vw" } : isHidden ? { display: "none" } : { display: "flex", flex: 1, minHeight: 0, minWidth: 0 }}
              >
                {editorSplitActive && !isHidden && (
                  <PanelResizeHandle side="right" onResize={(nextWidth) => setEditorSplitWidth(nextWidth === null ? 560 : Math.max(280, Math.min(1100, nextWidth)))} />
                )}
                <FileEditorPane
                  tab={tab}
                  hidden={isHidden}
                  onClose={() => closeFileTab(tab.tabId)}
                  onDirtyChange={setFileTabDirty}
                  onReference={(selection, saved) => referenceSelection(tab, selection, saved)}
                  onAskBot={(selection, saved) => void askBotAboutSelection(tab, selection, saved)}
                  onSearchInFiles={(query) => {
                    if (!tab.channelId) return;
                    setFileSearchQueryRequest((prev) => ({ query, nonce: (prev?.nonce ?? 0) + 1 }));
                    setShowInspector(true);
                    setInspectorTab("files");
                    setWorkspaceView("chat");
                    setFileSearchFocusSignal((value) => value + 1);
                  }}
                  onCopyPathWithLines={(start, end) => void copyEditorLinePath(tab, start, end)}
                  onCopyRemoteLink={(start, end) => void copyEditorRemoteLink(tab, start, end)}
                  resume={buffers.current.get(tab.tabId)}
                  onBuffer={trackBuffer}
                  workspaceLabel={tab.scope === "workspace" && tab.channelId ? channelMap.get(tab.channelId)?.worktreeBranch ||
                    projects.find(p => p.id === channelMap.get(tab.channelId!)?.projectId)?.name : undefined}
                  onSaved={tab.scope === "workspace" ? async () => refreshProject() : async () => { await refreshCore(false, { revalidate: true }); }}
                  recordingChannelId={activeChannelId}
                  onSendToChat={activeChannelId ? handleBrowserSendToChat : undefined}
                  onToast={showToastMsg}
                  canGoBack={navHistoryState.canGoBack}
                  canGoForward={navHistoryState.canGoForward}
                  onNavigateBack={navigateHistoryBack}
                  onNavigateForward={navigateHistoryForward}
                  diskChangeSignal={tab.channelId ? diskChangeSignals[tab.channelId] : undefined}
                  editorPrefs={systemInfo?.settings.editor}
                  botBusy={Boolean(tab.channelId && channelMap.get(tab.channelId)?.session?.busy)}
                  isSplitActive={editorSplitActive}
                  onToggleSplit={() => setEditorSplitActive((v) => !v)}
                />
              </div>
            );
          })}
          {(terminals.tabs.length > 0 || toolOutputs.hasOpenTabs) && <React.Suspense fallback={null}><TerminalDock state={terminals} aiOutputs={toolOutputs} botNames={botNameMap} agentContext={workspaceAgentContext} channelBots={activeChannelBots} terminalGrants={terminalGrants} onGrantsChanged={handleTerminalGrantsChanged} terminalOpHandlerRef={terminalOpHandlerRef} prefs={terminalPrefs} terminalConfig={terminalSettingsConfig} shortcutPrefs={shortcutPrefs} openFile={openTerminalFile} insertDraft={insertTerminalSelection}
            remoteHosts={remote.hosts} onOpenRemoteTerminal={canCreateRemoteTerminal ? openRemoteTerminal : undefined}
            onManageHosts={remote.ready ? () => openSettings("hosts") : undefined} /></React.Suspense>}
        </main>
        <BrowserPip
          url={openBrowserTabs[openBrowserTabs.length - 1]?.url || ""}
          title={openBrowserTabs[openBrowserTabs.length - 1]?.title || ""}
          visible={
            browserSettingsConfig?.pipEnabled !== false &&
            !showInspector &&
            workspaceView === "chat" &&
            openBrowserTabs.length > 0 &&
            Boolean(openBrowserTabs[openBrowserTabs.length - 1]?.url) &&
            pipDismissedTabId !== openBrowserTabs[openBrowserTabs.length - 1]?.tabId
          }
          onExpand={() => setShowInspector(true)}
          onClose={() => setPipDismissedTabId(openBrowserTabs[openBrowserTabs.length - 1]?.tabId || "")}
        />
      <BrowserTabHost
          ref={browserHostRef}
          tabs={openBrowserTabs}
          activeTabId={activeBrowserTabId}
          hidden={showSettings || workspaceView !== "chat" || !activeBrowserTabId || Boolean(expandedTerminal)}
          browserPrefs={browserSettingsConfig}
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
                ? tc("browser.profileWork")
                : partition === "haoagent-browser-isolated"
                  ? tc("browser.profileIncognito")
                  : tc("browser.profileDefault");
            setBrowserImportModal({ partition, profileLabel: label });
          }}
          onToggleTakeover={handleBrowserToggleTakeover}
          onDismissAuthNotice={(tabId) =>
            setBrowserAuthNoticeByTab((prev) => ({ ...prev, [tabId]: null }))
          }
          onNewTab={(url, profileId, options) =>
            openBrowserTab(
              url || "",
              profileId || "default",
              options?.channelId,
              activeBrowserTabIdRef.current ? browserLayoutModeRef.current : "full",
              { applyHomepage: !url, background: options?.background }
            )
          }
          onCloseTab={(tabId) => closeBrowserTab(tabId)}
          onSendToChat={activeChannelId ? handleBrowserSendToChat : undefined}
          dismissedHints={systemInfo?.settings.onboarding?.dismissedHints}
          onDismissHint={dismissOnboardingHint}
          onTryBotBrowse={(prompt) => {
            markOnboardingFeatureExplored();
            const targetChannelId =
              activeChannelId || channels.find((c) => !c.archived)?.id || "";
            if (targetChannelId) {
              openChannelTab(targetChannelId);
              setDraft(prompt);
              focusComposer();
            } else {
              setWorkspaceView("chat");
              setDraft(prompt);
              setShowCreateBot(true);
            }
          }}
          onToast={showToastMsg}
          downloads={browserDownloads}
          onPauseDownload={(id) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.pauseDownload?.(id);
          }}
          onResumeDownload={(id) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.resumeDownload?.(id);
          }}
          onCancelDownload={(id) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.cancelDownload?.(id);
          }}
          onShowDownloadInFolder={(id) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.showDownloadInFolder?.(id);
          }}
          onOpenDownloadedFile={(id) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.openDownloadedFile?.(id).then((res) => {
              if (res && !res.ok && res.error) showToastMsg(res.error);
            });
          }}
          onClearCompletedDownloads={() => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            void b?.clearCompletedDownloads?.().then(() => {
              setBrowserDownloads((prev) =>
                prev.filter((d) => d.state === "progressing" || d.state === "paused" || d.state === "pending_approval")
              );
            });
          }}
          securityBlocksByPartition={browserSecurityBlocksByPartition}
          onOpenProxySettings={() => openSettings("browser")}
          onRequestLanApproval={(channelId, tabId, origin, rule, reason) => {
            const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
            const targetTab = openBrowserTabsRef.current.find((t) => t.tabId === tabId);
            void api
              .requestBrowserSecurityApproval({ channelId, origin, rule, reason, tabId })
              .then((res) => {
                if (res.allowed && targetTab) {
                  void b?.allowSessionOrigin?.(targetTab.profilePartition, origin);
                  showToastMsg(i18n.t("browser:security.allowedForSession", { origin }));
                }
              })
              .catch(() => {});
          }}
        />
        {manualDownloadGuard && (
          <BrowserDownloadGuardModal
            download={manualDownloadGuard}
            onApprove={(id) => {
              const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
              void b?.approveDownload?.(id);
              setManualDownloadGuard(null);
            }}
            onDeny={(id) => {
              const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
              void b?.denyDownload?.(id);
              setManualDownloadGuard(null);
            }}
          />
        )}
        {browserImportModal && (
          <BrowserDataImportModal
            partition={browserImportModal.partition}
            profileLabel={browserImportModal.profileLabel}
            onClose={() => setBrowserImportModal(null)}
            onHistoryImported={() => void refreshDesktopBrowserHistory()}
            onToast={showToastMsg}
          />
        )}

        {floating.tabs.length > 0 && <React.Suspense fallback={null}><TerminalDock state={floating} agentContext={floatingAgentContext} prefs={terminalPrefs} terminalConfig={terminalSettingsConfig} shortcutPrefs={shortcutPrefs} openFile={openTerminalFile} insertDraft={insertTerminalSelection}
          remoteHosts={remote.hosts} onOpenRemoteTerminal={canCreateRemoteTerminal ? (host) => openRemoteTerminal(host, "floating") : undefined}
          onManageHosts={remote.ready ? () => openSettings("hosts") : undefined} /></React.Suspense>}
        {/* Right Inspector Panel */}
        {sideSource && activeChannel?.id === sideSource.parent && (
          <SideChatPanel key={sideSource.parent} source={sideSource} name={activeChannel.name} hidden={!sideVisible}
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
              focusComposer();
              showToastMsg(tc("toast.addedToMainDraft"));
            }} />
        )}
        {inspectorVisible && !sideVisible && (
          <Inspector
            subviewRequest={inspectorSubviewRequest}
            git={git}
            onWorktree={channel => setWorkspaceTarget({ kind: "channel", channel })}
            project={currentProject}
            projectHydrationFailed={projectHydrationFailed?.key === projectKey ? projectHydrationFailed : undefined}
            onExpandedDirsChange={handleProjectExpandedDirsChange}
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
                throw new Error(tc("toast.directoryLoadFailed"));
              }
              setProject(prev => prev && prev.key === reqKey
                ? { ...prev, data: { ...prev.data, tree: mergeLazySubtree(prev.data.tree, sub.dirPath!, sub.tree) } }
                : prev);
            }}
            attentionChannels={attentionChannelSet}
            resizeHandle={<PanelResizeHandle side="right" onResize={setRightPanelWidth} />}
            activeTab={inspectorTab}
            onTabChange={tab => {
              if (tab !== "agent-history") setHistoryProjectId(undefined);
              setInspectorTab(tab);
            }}
            historyProjectId={historyProjectId}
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
            onRefresh={async () => { await refreshCore(false, { revalidate: true }); }}
            onOpenSettings={(tab, botId) => {
              openSettings(tab, botId || "");
            }}
            onOpenGitSettings={() => {
              openSettings("git", undefined, "hosts");
            }}
            onOpenSkills={(skillName) => {
              setShowSettings(false);
              setFocusedSkillName(skillName || "");
              setWorkspaceView("skills");
            }}
            onOpenChannel={openChannelTab}
            onOpenAgentHistoryChannel={async (id) => {
              if (!channelMap.has(id)) {
                await api.restoreChannel(id);
                await refreshCore(false, { revalidate: true });
              }
              openChannelTab(id);
            }}
            onAgentHistoryRestored={(channel) => {
              recordChannelUpsert(channel);
              setChannels((current) => [channel, ...current.filter((item) => item.id !== channel.id)]);
              openChannelTab(channel.id);
              focusComposer();
            }}
            onOpenAgentHistoryTerminal={terminals.available ? (session) => {
              const agent = session.agent === "codex" || session.agent === "claude"
                || session.agent === "opencode" || session.agent === "pi" ? session.agent : undefined;
              if (!agent || !session.cwd) return;
              terminals.createAgent({
                agent,
                cwd: session.cwd,
                mode: "resume",
                resumeSessionId: session.providerSessionId,
                binaryOverride: terminalBinaryOverrides[agent],
                sourceChannelName: session.title,
                expand: true,
              });
            } : undefined}
            onJumpToMessage={jumpToMessageById}
            onJumpToSession={jumpToSession}
            onOpenFile={openFileInCenter}
            onOpenChannelFile={openChannelFileInCenter}
            focusFileSearchSignal={fileSearchFocusSignal}
            fileSearchQueryRequest={fileSearchQueryRequest}
            onAnalyzePull={(text) => {
              openChannelTab(activeChannelId);
              setDraft(prev => prev ? prev.trimEnd() + "\n\n" + text : text);
              focusComposer();
              showToastMsg(tc("toast.analysisRequestInserted"));
            }}
            onOpenGitChanges={openGitChangesInCenter}
            onTerminal={terminals.available ? path => terminals.create(undefined, path) : undefined}
            onFileTreeMutation={handleFileTreeMutation}
            onFileTreeBatchMutation={handleFileTreeBatchMutation}
            onChannelDeleted={id => { clearAskSession(id); cleanupChannelTabs(id); }}
            onBotDeleted={cleanupDeletedBotTabs}
            onDismissHint={dismissOnboardingHint}
            onFeatureExplored={markOnboardingFeatureExplored}
            onToast={showToastMsg}
          />
        )}
        </div>
      </div>

      {/* 3. Bottom Minimal Status Bar */}
      <footer className="statusbar">
        <div className="status-group">
          {!child && (
            <button type="button" className="btn-ghost quick-open-trigger" onClick={quickOpen.show}
              title={ti("quickOpen.buttonTitle")} aria-label={ti("quickOpen.buttonAria")}>
              {ti("quickOpen.buttonLabel")} {quickOpenKeyLabel && <kbd>{quickOpenKeyLabel}</kbd>}
            </button>
          )}
          <button
            type="button"
            className="status-conn-btn"
            title={
              wsState.phase === "connected"
                ? tc("ws.daemonOnlineTitle", { url: getApiBase() })
                : wsError || (developerMode ? tc("ws.reconnectTitleDaemon") : tc("ws.reconnectTitleLocal"))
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
                    ? tc("ws.reconnectedDaemon", { endpoint: daemonEndpointLabel })
                    : tc("ws.reconnected")
                  : developerMode
                    ? tc("ws.onlineDaemon", { endpoint: daemonEndpointLabel })
                    : tc("ws.connected")
                : wsState.phase === "reconnecting"
                  ? tc("ws.reconnectingStatus", { attempt: Math.max(1, wsState.attempt), max: wsState.maxAttempts })
                  : wsState.phase === "connecting"
                    ? developerMode ? tc("ws.connectingDaemon") : tc("ws.connectingLocal")
                    : developerMode ? tc("ws.disconnectedDaemon") : tc("ws.disconnectedLocal")}
            </span>
          </button>
          {availableRuntimes.length > 0 && (
            <span
              className="status-runtimes"
              aria-label={tc("ws.availableRuntimesAria", { scope: showRemoteStatus ? tc("ws.remoteLabel") : tc("ws.localLabel"), list: availableRuntimes.map((runtime) => runtime.label).join(tc("welcome.listSeparator")) })}
            >
              {showRemoteStatus && <span title={activeChannelRemoteHost?.label}>{tc("ws.remoteCli")}</span>}
              {availableRuntimes.map((runtime) => {
                const usageItem = usageItems?.get(runtime.type as Parameters<NonNullable<typeof usageItems>["get"]>[0]);
                return (
                  <span key={runtime.type} className="status-runtime" title={tc("ws.runtimeAvailable", { label: runtime.label })}>
                    <RuntimeBrandIcon type={runtime.type} size={12} />
                    {usageItem && (
                      <StatusUsageChip
                        item={usageItem}
                        expanded={usagePopover?.provider === runtime.type && Boolean(activeUsageAnchor)}
                        onToggle={toggleUsagePopover}
                      />
                    )}
                  </span>
                );
              })}
              <StatusUsagePopover
                usage={statusUsage}
                anchorEl={activeUsageAnchor}
                onClose={() => setUsagePopover(null)}
                onOpenUsage={() => openSettings("usage")}
                onOpenAccounts={() => openSettings("accounts")}
              />
            </span>
          )}
        </div>
        <div className="status-group">
          <ResourceStatusBar onGoToTerminal={handleGoToTerminalById} />
          <PortsStatusBar
            onOpenUrl={(url) => openBrowserTab(url, "default", activeChannel?.id, "full", { applyHomepage: false })}
            onToast={showToastMsg}
          />
          <TerminalStatusBar items={backgroundTerminalItems} />
          {developerMode && <span>Bots: {bots.length}</span>}
          {developerMode && <span>{tc("ws.groupsCount", { count: channels.filter((c) => c.type === "group").length })}</span>}
          {(developerMode || approvals.length > 0) && <span>{tc("ws.pendingCount", { count: approvals.length })}</span>}
          <CliUpdateStatusBar
            updates={cliUpdates}
            onOpenSettings={() => openSettings("runtimes")}
          />
        </div>
      </footer>

      {/* Modals */}
      {!child && quickOpen.open && <QuickOpen
        channel={activeChannel ?? undefined}
        recentPaths={recentWorkspacePaths}
        shortcutPrefs={shortcutPrefs}
        onOpen={(channel, relPath, line, column) => openChannelFileInCenter(channel, relPath, true, "workspace", line, column)}
        onClose={quickOpen.close}
      />}
      {!child && palette.open && <CommandPalette palette={palette} initialQuery={paletteQuery} channels={channelMap} bots={botMap} projects={projects}
        onOpen={jumpToSession} toast={showToastMsg}
        onSettings={openSettings} onOnboarding={openOnboardingShowcase} onNew={project => setWorkspaceTarget({ kind: "project", project })}
        onItem={item => {
          closeSettings();
          setTasksTab("items");
          setWorkspaceView("tasks");
          setItemTarget({ id: item.id, closed: item.status === "done" || item.status === "cancelled" });
        }}
        onSearch={text => { setSearchText(text); setSearchScope(""); }} />}
      {searchScope !== null && <SessionSearch initialQuery={searchText} channels={[...channels, ...archivedChannels]} bots={botMap} projects={projects} active={activeChannel}
        initialScope={searchScope} onClose={() => { setSearchText(""); setSearchScope(null); }} onOpen={(channel, id) => {
          setSearchText("");
          setSearchScope(null);
          if (channel.archived) {
            void jumpToMessage(channel.id, id ?? "");
            return;
          }
          setHistoryContext([]); jumpToSession(channel.id);
          setSearchTarget(id ? { channelId: channel.id, id } : null);
        }} />}
      {projectSettings && <ProjectSettings project={projectSettings} bots={enabledBots} runtimes={sessionRuntimes}
        remoteHostLabel={remote.hosts.find(host => host.id === projectSettings.hostId)?.label}
        onOpenRemoteTerminal={projectSettings.hostId ? (directory) => { const target = projectSettings; setProjectSettings(null); void openProjectRemoteTerminal(target, directory); } : undefined}
        terminalInUse={path => terminals.inUse(path) || floating.inUse(path)}
        onSave={saveProject} onRemove={() => void removeProject(projectSettings)} onClose={() => setProjectSettings(null)} />}
      {workspaceTarget && <WorkspaceDialog key={workspaceTarget.kind === "project" ? workspaceTarget.project.id : workspaceTarget.kind === "add" ? `add:${workspaceTarget.source ?? "local"}:${workspaceTarget.hostId ?? ""}` : workspaceTarget.kind}
        target={workspaceTarget} bots={enabledBots} projects={projects} remoteHosts={remote.hosts}
        gitPreferences={systemInfo?.settings.git}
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
            await refreshCore(false, { revalidate: true });
            openChannelTab(`ch_dm_${res.bot.id}`);
            showToastMsg(tc("toast.createdBot", { name: res.bot.name, id: res.bot.id }));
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
            await refreshCore(false, { revalidate: true });
            openChannelTab(res.channel.id);
            showToastMsg(tc("toast.createdGroup", { name: res.channel.name }));
          }}
        />
      )}

      <SidebarContextMenu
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
        childRuntimeHint={childPool.loading ? tc("remoteBanner.probingRemoteCli") : childPool.error || tc("remoteBanner.noRemoteEngine")}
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
            title: tc("deleteDialog.botTitle", { name: bot.name }),
            description: tc("deleteDialog.botDesc"),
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
        onCopyChannelId={(channel) => void copySessionIdToClipboard(channel)}
        onDeleteChannel={(channel) =>
          setDeleteDialog({
            kind: "channel",
            id: channel.id,
            name: channel.name,
            title: channel.type === "group" ? tc("deleteDialog.groupTitle", { name: channel.name }) : channel.id === `ch_dm_${channel.memberBotIds[0]}`
              ? tc("deleteDialog.defaultMainTitle", { name: channel.name }) : tc("deleteDialog.sessionTitle", { name: channel.name }),
            description:
              channel.type === "group"
                ? tc("deleteDialog.groupDesc")
                : tc("deleteDialog.sessionDesc"),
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
        bots={bots}
        mutedChannelIds={notificationPrefs.mutedChannelIds}
        onClose={closeNotifications}
        onOpenNotification={openNotification}
        onOpenSettings={() => openSettings("notifications")}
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
          <div className="prompt-modal" role="dialog" aria-modal="true" aria-label={deleteDialog.title} onClick={(e) => e.stopPropagation()}>
            <PromptCard
              label={deleteDialog.title}
              heading={deleteDialog.title}
              secondaryAction={(
                <button
                  type="button"
                  className="btn ghost xs"
                  autoFocus
                  disabled={deleteBusy}
                  onClick={() => setDeleteDialog(null)}
                >
                  {tc("deleteDialog.cancel")}
                </button>
              )}
              actions={(
                <button
                  type="button"
                  className="btn danger xs"
                  disabled={deleteBusy}
                  onClick={() => void handleConfirmDelete()}
                >
                  {deleteBusy ? tc("deleteDialog.deleting") : tc("deleteDialog.confirm")}
                </button>
              )}
            >
              <p className="question-detail">{deleteDialog.description}</p>
            </PromptCard>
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
        void api.decideOffer(id, "accept", { note: tc("composer.feedbackOpenedNote") })
          .then(() => resolveOfferPrompt(id))
          .catch(err => {
            if (err instanceof ApiError && (err.status === 404 || err.code === "core.offerAlreadyHandled")) resolveOfferPrompt(id);
            else showToastMsg(tc("toast.feedbackStatusUpdateFailed", { error: String(err) }));
          });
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
      <div role="status" aria-atomic="true">
        {toast && <div className="toast">{toast}</div>}
      </div>
      {(manualOnboardingOpen ||
        shouldAutoOpenOnboarding({
          settings: systemInfo?.settings,
          startupOverlayActive: startupOverlayActive || startupPreviewOpen,
          isChildWindow: Boolean(child),
          sessionDismissed: onboardingSessionDismissed,
        })) && (
        <OnboardingWizard
          runtimes={runtimes}
          runtimesLoading={!hasAppliedRuntimes}
          bots={bots}
          channels={channels}
          defaultApprovalPolicy={systemInfo?.settings.defaultApprovalPolicy ?? "ask-all"}
          cliUpdates={cliUpdates}
          initialStep={
            manualOnboardingInitialStep ??
            (systemInfo?.settings.onboardingCompletedAt
              ? "showcase"
              : systemInfo?.settings.onboarding?.lastStep)
          }
          initialScenario={systemInfo?.settings.onboarding?.selectedScenario}
          onRefreshRuntimes={refreshRuntimes}
          onCreateBot={async (input) => api.createBot(input)}
          onCreateChannel={async (input) => api.createChannel(input)}
          onAddProject={async (root) => api.addProject(root)}
          onOpenRuntimeSettings={(state) => {
            onboardingOpenedFromHubRef.current = false;
            setManualOnboardingOpen(false);
            setManualOnboardingInitialStep(undefined);
            setOnboardingReturnStep(state?.lastStep ?? "engines");
            setOnboardingSessionDismissed(true);
            void api
              .updateSettings({
                onboardingDismissed: true,
                onboarding: {
                  version: ONBOARDING_SCHEMA_VERSION,
                  lastStep: state?.lastStep ?? "engines",
                  ...(state?.selectedScenario ? { selectedScenario: state.selectedScenario } : {}),
                },
              })
              .then((res) => {
                if (res?.settings) {
                  setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
                }
              })
              .catch(() => {});
            openSettings("runtimes");
          }}
          onDismiss={async (state) => {
            const returnToHub = onboardingOpenedFromHubRef.current;
            onboardingOpenedFromHubRef.current = false;
            setManualOnboardingOpen(false);
            setManualOnboardingInitialStep(undefined);
            setOnboardingReturnStep(null);
            setOnboardingSessionDismissed(true);
            try {
              const res = await api.updateSettings({
                onboardingDismissed: true,
                onboarding: {
                  version: ONBOARDING_SCHEMA_VERSION,
                  lastStep: state.lastStep,
                  selectedScenario: state.selectedScenario,
                  ...(returnToHub
                    ? {
                        guide: {
                          lastModuleId: "quickStart",
                          progress: { quickStart: { lastStepId: state.lastStep } },
                        },
                      }
                    : {}),
                },
              });
              if (res?.settings) {
                setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
              }
            } catch (err) {
              showToastMsg(err instanceof Error ? err.message : String(err));
            }
            if (returnToHub) {
              closeSettings();
              setWorkspaceView("onboarding");
            }
          }}
          onComplete={async ({
            createdBot,
            createdBots,
            createdChannel,
            createdProject,
            lastStep,
            selectedScenario,
            skipped,
          }) => {
            const returnToHub = onboardingOpenedFromHubRef.current;
            onboardingOpenedFromHubRef.current = false;
            setManualOnboardingOpen(false);
            setManualOnboardingInitialStep(undefined);
            setOnboardingReturnStep(null);
            setOnboardingSessionDismissed(true);
            const completedAtIso = new Date().toISOString();
            try {
              const patch = skipped
                ? {
                    onboardingDismissed: true,
                    onboarding: {
                      version: ONBOARDING_SCHEMA_VERSION,
                      lastStep,
                      selectedScenario,
                      ...(returnToHub
                        ? {
                            guide: {
                              lastModuleId: "quickStart",
                              progress: { quickStart: { lastStepId: lastStep } },
                            },
                          }
                        : {}),
                    },
                  }
                : {
                    onboardingCompletedAt: completedAtIso,
                    onboardingDismissed: true,
                    onboarding: {
                      version: ONBOARDING_SCHEMA_VERSION,
                      lastStep,
                      selectedScenario,
                      checklist: {
                        teamCreated: Boolean((createdBots?.length ?? 0) > 0 || createdBot),
                      },
                      guide: {
                        lastModuleId: "quickStart",
                        progress: {
                          quickStart: {
                            lastStepId: lastStep,
                            completedStepIds: [...ONBOARDING_STEPS],
                            completedAt: completedAtIso,
                          },
                        },
                      },
                    },
                  };
              const res = await api.updateSettings(patch);
              if (res?.settings) {
                setSystemInfo((prev) => (prev ? { ...prev, settings: res.settings } : prev));
              }
            } catch (err) {
              showToastMsg(err instanceof Error ? err.message : String(err));
            }
            if (createdProject) {
              setProjects((prev) => [
                createdProject,
                ...prev.filter((p) => p.id !== createdProject.id),
              ]);
            }
            if (createdChannel) {
              recordChannelUpsert(createdChannel);
              await refreshCore(false, { revalidate: true });
              openChannelTab(createdChannel.id);
            } else if (createdBot) {
              await refreshCore(false, { revalidate: true });
              openChannelTab(`ch_dm_${createdBot.id}`);
            }
            if (returnToHub) {
              closeSettings();
              setWorkspaceView("onboarding");
            }
          }}
          onToast={showToastMsg}
        />
      )}
      <OnboardingTourOverlay tour={tour} settings={systemInfo?.settings} />
      {startupPreviewOpen && (
        <StartupScreen
          prefs={readStartupPrefs()}
          appVersion={systemInfo?.version}
          daemonReady
          coreLoaded
          appRuntimesLoaded
          telemetry={createInitialBootTelemetry()}
          isDesktop={Boolean(window.__HAOAGENT_BOOT__)}
          previewMode
          onFinish={() => setStartupPreviewOpen(false)}
        />
      )}
    </div>
    </LinkRoutingProvider>
  );
}

function GitChangesTabHost(props: {
  tab: OpenFileTab;
  channel?: ChannelRecord;
  gitEnabled: boolean;
  sharedGit?: ReturnType<typeof useGitWorkspace>;
  reviewDefaults?: import("@haoagent/shared").GitPreferences["reviewDefaults"];
  onAnnotate?: Annotate;
  hidden: boolean;
  onOpenFile: (relPath: string) => void;
  onOpenDiffFile?: (relPath: string) => void;
  onToast: (msg: string) => void;
}) {
  const ownGit = useGitWorkspace(
    props.sharedGit ? undefined : props.tab.channelId,
    props.channel?.workspaceRoot || "",
    "",
    props.gitEnabled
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
      reviewDefaults={props.reviewDefaults}
      onOpenFile={props.onOpenFile}
      onOpenDiffFile={props.onOpenDiffFile}
      onAnnotate={props.onAnnotate}
      onToast={props.onToast}
    />
  );
}
