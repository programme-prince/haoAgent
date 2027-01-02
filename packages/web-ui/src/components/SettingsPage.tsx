import { AvatarPicker, BotAvatar } from "./BotAvatar.js";
import { ContextualHintBanner } from "./ContextualHintBanner.js";
import {
  ONBOARDING_HINT_IDS,
  shouldShowResumeOnboardingBanner,
  type OnboardingStepId,
} from "./onboarding-utils.js";
import { UsagePanel } from "./UsagePanel.js";
import { SubsessionRoutingSettings } from "./SubsessionRoutingSettings.js";
import { AiAccountsPanel } from "./AiAccountsPanel.js";
import { RemoteHostsSettings } from "./RemoteHostsSettings.js";
import { ShortcutsSettings } from "./ShortcutsSettings.js";
import { GitSettings } from "./GitSettings.js";
import { TerminalSettingsPanel } from "./TerminalSettingsPanel.js";
import { BrowserSettings } from "./BrowserSettings.js";
import { HooksSettings } from "./HooksSettings.js";
import { McpOAuthSection } from "./McpOAuthSection.js";
import { IntegrationsSettings } from "./IntegrationsSettings.js";
import { RearviewSettings } from "./RearviewSettings.js";
import { SwarmSettings } from "./SwarmSettings.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import {
  cloneDefaultBrowserPreferences,
  cloneDefaultComposerAssist,
  cloneDefaultGitPreferences,
  cloneDefaultKeyboardShortcuts,
  cloneDefaultNotificationPreferences,
  cloneDefaultTerminalPreferences,
  getRuntimeCapabilities,
  normalizeRuntimeApprovalPolicy,
  NOTIFICATION_KINDS,
  RUNTIME_SHORT_LABELS,
  supportsRuntimeApprovalPolicy,
  type ApprovalPolicy,
  type BrowserPreferencesPatch,
  type ComposerAssistPreferencesPatch,
  type GitPreferencesPatch,
  type ImGatewayPreferencesPatch,
  type SwarmPreferencesPatch,
  type KeyboardShortcutPreferencesPatch,
  type TerminalPreferencesPatch,
  type AutomationRecord,
  type BotConfig,
  type ChannelRecord,
  type CreateGlobalMcpInput,
  type DiscoveredMcpServer,
  type GlobalMcpServerRecord,
  type RemoteHostSummary,
  type LocalSkillInfo,
  type MemoryItem,
  type NotificationKind,
  type NotificationPreferencesPatch,
  type RuntimeHealthInfo,
  type RuntimeType,
  type SystemInfoResponse,
} from "@haoagent/shared";
import { api, type RuntimeLoginMode, type RuntimeLoginResult } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { useCliUpdates, type CliUpdatesController } from "../use-cli-updates.js";
import {
  getBrowserNotificationPermission,
  isDesktopNotifyAvailable,
  requestBrowserPermission,
  showSystemNotification,
} from "../system-notify.js";
import {
  IconBell,
  IconBot,
  IconBrain,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClock,
  IconBook,
  IconClose,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconFolder,
  IconGitFork,
  IconGlobe,
  IconKey,
  IconLink,
  IconMoreHorizontal,
  IconPlug,
  IconPlus,
  IconPulse,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShieldAsk,
  IconShieldSafe,
  IconShieldZap,
  IconSmile,
  IconSparkles,
  IconSubSession,
  IconTerminal,
  IconTrash,
  IconUser,
  IconWrench,
  IconZap,
  RuntimeBrandIcon,
} from "../icons.js";
import { Collapsible } from "./Collapsible.js";
import {
  buildDiagnosticsText,
  checkWorkspacePath,
  joinPath,
  resolveWorkspaceOutcome,
  type WorkspaceStepKey,
} from "../settings-storage.js";
import {
  InspectorCompactSelect,
  InspectorSelectRow,
  type InspectorSelectOption,
} from "./InspectorSelect.js";
import {
  buildBotReasoningEffortState,
  formatBotReasoningEffortLabel,
  reconcileBotReasoningEffortOnModelChange,
} from "./bot-reasoning-effort.js";

export type BotApprovalPolicyDisabledReason =
  | "approvalUnsupportedAskAll"
  | "approvalUnsupportedAutoSafe"
  | "approvalUnsupportedFullAuto";

export function getBotApprovalPolicyDisabledReason(
  runtimeType: RuntimeType,
  policy: ApprovalPolicy
): BotApprovalPolicyDisabledReason | undefined {
  const capabilities = getRuntimeCapabilities(runtimeType);
  if (!supportsRuntimeApprovalPolicy(runtimeType, policy, capabilities)) {
    if (policy === "ask-all") return "approvalUnsupportedAskAll";
    if (policy === "auto-safe") return "approvalUnsupportedAutoSafe";
    return "approvalUnsupportedFullAuto";
  }
  if (policy === "auto-safe" && !capabilities?.nativeAutoApproval) {
    return "approvalUnsupportedAutoSafe";
  }
  return undefined;
}
import {
  localizeCodedText,
  localizeDaemonError,
  localizeLoginMessage,
  localizeMcpDescription,
  localizeRuntimeAuthDetail,
  localizeRuntimeAuthLabel,
  localizeRuntimeDescription,
  localizeRuntimeDisplayName,
} from "../i18n/daemon-compat.js";
import { AddMcpCatalogModal, CustomMcpModal, type McpPresetItem } from "./McpModals.js";
import { HubMcpToolsModal } from "./HubMcpToolsModal.js";
import { BackgroundFxLayer } from "../bgfx/BackgroundFxLayer.js";
import { isPondBgMode, triggerHeartDance, useBgFxPrefs } from "../bgfx/prefs.js";
import {
  CHAT_CODE_FONT_SIZE_MAX,
  CHAT_CODE_FONT_SIZE_MIN,
  CHAT_FONT_SIZE_MAX,
  CHAT_FONT_SIZE_MIN,
  CHAT_FONT_CHOICES,
  CHAT_LINE_HEIGHT_MAX,
  CHAT_LINE_HEIGHT_MIN,
  CHAT_READING_WIDTH_OPTIONS,
  DEFAULT_CHAT_APPEARANCE,
  isDefaultChatAppearance,
  normalizeFontName,
  resolveInstalledFamily,
  resolveUiFont,
  useChatAppearance,
  type ChatReadingWidth,
} from "../chat-appearance.js";

/** Sentinel value for the "custom font name" entry in the font picker. */
const CUSTOM_FONT_VALUE = "__custom__";
import { BG_TEXT_DEFAULT } from "../bgfx/text.js";
import type { BgFxFileViewMode, BgFxIntensity, BgFxMode, BgFxScope } from "../bgfx/types.js";
import {
  THOUGHT_TRANSLATION_LANGUAGES,
  THOUGHT_TRANSLATION_PROVIDERS,
  useThoughtTranslationPrefs,
} from "./ThoughtTranslation.js";
import { LanguageSettings } from "./LanguageSettings.js";
import { ThemeAccentSettings } from "./ThemeAccentSettings.js";
import { StartupAnimationSettings } from "../startup/StartupAnimationSettings.js";
import { EditorSettings } from "./EditorSettings.js";

export const SETTINGS_TABS = [
  "usage", "runtimes", "accounts", "routing", "mcp", "hooks", "integrations", "swarm", "hosts", "bots", "notifications", "appearance", "shortcuts", "browser", "terminal", "editor", "git", "rearview", "storage",
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

/**
 * Number input that keeps the raw text locally while typing and only commits on
 * blur/Enter. Committing per keystroke would clamp "1" → 11 mid-entry and make it
 * impossible to type "15".
 */
function ChatNumberField({
  value,
  min,
  max,
  step,
  ariaLabel,
  unit,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  ariaLabel: string;
  unit?: string;
  onCommit: (next: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  function commit() {
    const parsed = Number(draft);
    if (!Number.isFinite(parsed) || draft.trim() === "") {
      setDraft(String(value));
      return;
    }
    onCommit(parsed);
    setDraft(String(Math.min(max, Math.max(min, parsed))));
  }

  return (
    <div className="chat-number-field">
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        aria-label={ariaLabel}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {unit && <span>{unit}</span>}
    </div>
  );
}

const BGFX_MODE_OPTIONS: readonly BgFxMode[] = ["code", "coins", "koi", "lollipops", "text", "hearts"];
const BGFX_INTENSITY_OPTIONS: readonly BgFxIntensity[] = ["soft", "normal"];
const BGFX_SCOPE_OPTIONS: readonly BgFxScope[] = ["workbench", "chat"];
const BGFX_FILE_VIEW_OPTIONS: readonly BgFxFileViewMode[] = ["sides", "translucent", "off"];

const NOTIFICATION_KIND_META: Record<
  NotificationKind,
  { lockInApp?: boolean }
> = {
  approval_requested: { lockInApp: true },
  offer_requested: { lockInApp: true },
  turn_completed: {},
  turn_failed: {},
  automation_completed: {},
  automation_failed: {},
  github_pull: {},
  item_commented: {},
};

function formatPlatformHost(
  platform: string | undefined,
  ts: (key: string, options?: Record<string, unknown>) => string
): string {
  if (!platform) return ts("helpers.platform.localHost");
  if (platform === "win32") return ts("helpers.platform.win32");
  if (platform === "darwin") return ts("helpers.platform.darwin");
  if (platform === "linux") return ts("helpers.platform.linux");
  return ts("helpers.platform.other", { platform });
}

function formatAutomationSchedule(
  auto: AutomationRecord,
  ts: (key: string, options?: Record<string, unknown>) => string
): string {
  if (auto.triggerType === "cron" && auto.cronExpr) return `Cron: ${auto.cronExpr}`;
  if (auto.triggerType === "interval" && auto.intervalSec > 0) {
    if (auto.intervalSec >= 3600 && auto.intervalSec % 3600 === 0) {
      return ts("helpers.schedule.everyHours", { count: auto.intervalSec / 3600 });
    }
    if (auto.intervalSec >= 60 && auto.intervalSec % 60 === 0) {
      return ts("helpers.schedule.everyMinutes", { count: auto.intervalSec / 60 });
    }
    return ts("helpers.schedule.everySeconds", { count: auto.intervalSec });
  }
  if (auto.triggerType === "once" && auto.runAt) {
    return ts("helpers.schedule.once", { time: new Date(auto.runAt).toLocaleString(i18n.language) });
  }
  return auto.mode === "look_around"
    ? ts("helpers.schedule.lookAround")
    : ts("helpers.schedule.scheduled");
}

function compactPathLabel(fullPath: string, defaultLabel: string): string {
  if (!fullPath) return defaultLabel;
  const normalized = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function formatList(
  items: string[],
  ts: (key: string, options?: Record<string, unknown>) => string
): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return ts("helpers.list.pair", { a: items[0], b: items[1] });
  return ts("helpers.list.lastPair", {
    items: items.slice(0, -1).join(ts("helpers.list.separator")),
    last: items[items.length - 1],
  });
}

function formatShortVersion(version: string | undefined, installedLabel: string): string {
  if (!version) return installedLabel;
  const match = version.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
  return match ? `v${match[0]}` : version;
}

export function SettingsPage(props: {
  activeTab: SettingsTab;
  initialBotId?: string;
  focusSection?: { id: string; nonce: number } | null;
  onTabChange: (tab: SettingsTab) => void;
  onClose: () => void;
  systemInfo: SystemInfoResponse | null;
  runtimes: RuntimeHealthInfo[];
  cliUpdates?: CliUpdatesController;
  mcpServers: GlobalMcpServerRecord[];
  remoteHosts: RemoteHostSummary[];
  onRemoteHostsChange: () => Promise<void>;
  remoteReady: boolean;
  remoteError?: string;
  onRemoteRetry: () => void;
  onOpenRemoteTerminal?: (host: RemoteHostSummary) => void;
  onAddRemoteProject?: (host: RemoteHostSummary) => void;
  bots: BotConfig[];
  channels?: ChannelRecord[];
  milestones?: import("@haoagent/shared").TokenMilestonesResponse | null;
  onRefresh: (forceRuntimeRefresh?: boolean, types?: RuntimeType[]) => Promise<boolean | void>;
  onOpenCreateBot: () => void;
  onOpenSkills?: () => void;
  onOpenAutomations?: () => void;
  onOpenBadge?: (
    id: import("@haoagent/shared").TokenMilestoneId,
    data?: import("@haoagent/shared").TokenMilestonesResponse
  ) => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
  onPreviewStartup?: () => void;
  onOpenOnboarding?: () => void;
  onboardingReturnStep?: OnboardingStepId | null;
  onReturnToOnboarding?: () => void;
  onDismissHint?: (hintId: string) => void;
}) {
  const { t } = useTranslation("common");
  const { t: ts } = useTranslation("settings");
  const tsAny = ts as unknown as (key: string, options?: Record<string, unknown>) => string;
  const getRuntimeDisplayName = (rtType: string): string => {
    if (rtType === "acp") return ts("runtimes.displayNames.acp");
    if (rtType === "mock") return ts("runtimes.displayNames.mock");
    return (RUNTIME_SHORT_LABELS as Record<string, string>)[rtType] || rtType;
  };
  const getApprovalLabel = (policy: ApprovalPolicy): string => ts(`helpers.approval.${policy}`);
  const developerMode = props.systemInfo?.settings.developerMode ?? false;
  const disableClaudeBackgroundTasks = props.systemInfo?.settings.disableClaudeBackgroundTasks ?? false;
  const claudeRuntime = props.runtimes.find((r) => r.type === "claude-sdk");
  const globalDefaultApprovalPolicy: ApprovalPolicy =
    props.systemInfo?.settings.defaultApprovalPolicy ?? "ask-all";
  const [savingGlobalApproval, setSavingGlobalApproval] = useState(false);

  const notifPrefs = useMemo(
    () => props.systemInfo?.settings.notifications ?? cloneDefaultNotificationPreferences(),
    [props.systemInfo?.settings.notifications]
  );
  const [minDurationDraft, setMinDurationDraft] = useState<string>(
    String(notifPrefs.completionMinDurationSec)
  );
  const [savingNotif, setSavingNotif] = useState(false);
  const [savingAgentLang, setSavingAgentLang] = useState(false);
  const agentLanguage = props.systemInfo?.settings.agentLanguage ?? "auto";
  const updateAgentLanguage = async (next: import("@haoagent/shared").AgentLanguagePref) => {
    setSavingAgentLang(true);
    try {
      await api.updateSettings({ agentLanguage: next });
      await props.onRefresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("settings.appearance.language.agentSaveFailed"));
    } finally {
      setSavingAgentLang(false);
    }
  };
  const composerAssistPrefs = useMemo(
    () => props.systemInfo?.settings.composerAssist ?? cloneDefaultComposerAssist(),
    [props.systemInfo?.settings.composerAssist]
  );
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | "unsupported">(() =>
    getBrowserNotificationPermission()
  );

  useEffect(() => {
    setMinDurationDraft(String(notifPrefs.completionMinDurationSec));
  }, [notifPrefs.completionMinDurationSec]);

  const updateComposerAssist = async (patch: ComposerAssistPreferencesPatch) => {
    try {
      await api.updateSettings({ composerAssist: patch });
      await props.onRefresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : ts("helpers.composerAssistSaveFailed"));
    }
  };

  const shortcutPrefs = useMemo(
    () => props.systemInfo?.settings.shortcuts ?? cloneDefaultKeyboardShortcuts(),
    [props.systemInfo?.settings.shortcuts]
  );

  const updateShortcutPrefs = async (patch: KeyboardShortcutPreferencesPatch) => {
    await api.updateSettings({ shortcuts: patch });
    await props.onRefresh();
  };

  const gitPrefs = useMemo(
    () => props.systemInfo?.settings.git ?? cloneDefaultGitPreferences(),
    [props.systemInfo?.settings.git]
  );

  const updateGitPrefs = async (patch: GitPreferencesPatch) => {
    await api.updateSettings({ git: patch });
    await props.onRefresh();
  };

  const terminalSettingsPrefs = useMemo(
    () => props.systemInfo?.settings.terminal ?? cloneDefaultTerminalPreferences(),
    [props.systemInfo?.settings.terminal]
  );

  const updateTerminalSettingsPrefs = async (patch: TerminalPreferencesPatch) => {
    await api.updateSettings({ terminal: patch });
    await props.onRefresh();
  };

  const browserSettingsPrefs = useMemo(
    () => props.systemInfo?.settings.browser ?? cloneDefaultBrowserPreferences(),
    [props.systemInfo?.settings.browser]
  );

  const updateBrowserSettingsPrefs = async (patch: BrowserPreferencesPatch) => {
    await api.updateSettings({ browser: patch });
    await props.onRefresh();
  };

  const updateImGatewayPrefs = async (patch: ImGatewayPreferencesPatch) => {
    await api.updateSettings({ imGateways: patch });
    await props.onRefresh();
  };

  const updateSwarmPrefs = async (patch: SwarmPreferencesPatch) => {
    await api.updateSettings({ swarm: patch });
    await props.onRefresh();
  };

  const updateNotificationPrefs = async (
    patch: NotificationPreferencesPatch,
    toastMsg?: string
  ) => {
    setSavingNotif(true);
    try {
      await api.updateSettings({ notifications: patch });
      await props.onRefresh();
      if (toastMsg) props.onToast(toastMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNotif(false);
    }
  };

  const resolveMutedChannelLabel = (channelId: string): string => {
    const ch = props.channels?.find((c) => c.id === channelId);
    if (!ch) return channelId;
    if (ch.type === "group") return ts("helpers.mutedChannel.group", { name: ch.name });
    const ownerBot = props.bots.find((b) => b.id === ch.memberBotIds[0]);
    if (ch.id === `ch_dm_${ch.memberBotIds[0]}`) {
      return ts("helpers.mutedChannel.defaultMain", { name: ownerBot?.name || ch.memberBotIds[0] });
    }
    return ts("helpers.mutedChannel.botChannel", {
      bot: ownerBot?.name || ts("helpers.botFallback"),
      name: ch.name,
    });
  };

  const globalApprovalChoices: InspectorSelectOption[] = [
    {
      value: "ask-all",
      label: getApprovalLabel("ask-all"),
      sublabel: ts("helpers.approvalDescriptions.askAllGlobal"),
      icon: <IconShieldAsk size={14} />,
    },
    {
      value: "auto-safe",
      label: getApprovalLabel("auto-safe"),
      sublabel: ts("helpers.approvalDescriptions.autoSafeGlobal"),
      icon: <IconShieldSafe size={14} />,
    },
    {
      value: "full-auto",
      label: getApprovalLabel("full-auto"),
      sublabel: ts("helpers.approvalDescriptions.fullAutoGlobal"),
      icon: <IconShieldZap size={14} />,
    },
  ];

  // ── Appearance / Background FX & Thought Translation state ──
  const [bgfxPrefs, updateBgFxPrefs] = useBgFxPrefs();
  const [thoughtTranslationPrefs, updateThoughtTranslationPrefs] = useThoughtTranslationPrefs();
  const {
    prefs: chatAppearance,
    update: updateChatAppearance,
    reset: resetChatAppearance,
  } = useChatAppearance();
  const [fontNameDraft, setFontNameDraft] = useState(chatAppearance.fontFamily);
  useEffect(() => {
    setFontNameDraft(chatAppearance.fontFamily);
  }, [chatAppearance.fontFamily]);

  // Font availability is probed once per mount: canvas measurement is cheap, but
  // there is no point re-measuring on every keystroke elsewhere in the settings.
  const [installedFonts, setInstalledFonts] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const found = new Set<string>();
    for (const choice of CHAT_FONT_CHOICES) {
      const family = resolveInstalledFamily(choice);
      if (family) found.add(choice.value);
    }
    setInstalledFonts(found);
  }, []);

  const isPresetFont = CHAT_FONT_CHOICES.some((c) => c.value !== "" && c.value === chatAppearance.fontFamily);
  const isCustomFont = chatAppearance.fontFamily !== "" && !isPresetFont;
  const [customFontMode, setCustomFontMode] = useState(isCustomFont);

  const fontOptions = useMemo<InspectorSelectOption[]>(() => {
    const list: InspectorSelectOption[] = CHAT_FONT_CHOICES.map((choice) => {
      const installed = choice.value === "" || installedFonts === null || installedFonts.has(choice.value);
      return {
        value: choice.value,
        label: choice.label,
        sublabel: choice.hint,
        badge: installed ? undefined : ts("appearance.fontNotInstalled"),
        disabled: !installed,
      };
    });
    // One trailing entry covers both cases: it either shows the active custom
    // family (so the trigger never lies by reading "系统默认" while a custom font
    // is applied) or offers the "自定义…" affordance.
    list.push(
      isCustomFont
        ? { value: CUSTOM_FONT_VALUE, label: chatAppearance.fontFamily, sublabel: ts("appearance.customFontSublabel") }
        : { value: CUSTOM_FONT_VALUE, label: ts("appearance.customFontOption"), sublabel: ts("appearance.customFontOptionDesc") }
    );
    return list;
  }, [installedFonts, isCustomFont, chatAppearance.fontFamily, ts]);

  const selectedFontValue = isCustomFont || customFontMode ? CUSTOM_FONT_VALUE : chatAppearance.fontFamily;

  const bgfxPreviewRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const targetId = props.focusSection?.id;
    if (!targetId) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(`settings-${targetId}`);
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [props.activeTab, props.focusSection?.id, props.focusSection?.nonce]);

  const contentRef = useRef<HTMLElement | null>(null);
  // Switching tabs swaps the panel content; reset the shared scroll container so the
  // new tab opens at the top instead of inheriting the previous tab's offset.
  useEffect(() => {
    const el = contentRef.current;
    if (el && el.scrollTop !== 0) el.scrollTop = 0;
  }, [props.activeTab]);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setPrefersReducedMotion(mq.matches);
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    return undefined;
  }, []);

  // ── Runtimes state ──
  const localCliUpdates = useCliUpdates({
    runtimes: props.runtimes,
    onRefresh: props.onRefresh,
    onToast: props.onToast,
  });
  const cliUpdates = props.cliUpdates ?? localCliUpdates;
  const busyRuntime = cliUpdates.busyRuntime;
  const actionLogs = cliUpdates.actionLogs;
  const [binaryDrafts, setBinaryDrafts] = useState<Record<string, string>>({});
  const [openRuntimeMenu, setOpenRuntimeMenu] = useState<RuntimeType | null>(null);
  const [expandedPathRuntime, setExpandedPathRuntime] = useState<RuntimeType | null>(null);
  const [probing, setProbing] = useState(false);
  const [latestBadgeTarget, setLatestBadgeTarget] = useState<RuntimeType | "all" | null>(null);
  const latestBadgeTimerRef = useRef<number | null>(null);
  const flashLatestBadges = useCallback((target: RuntimeType | "all") => {
    setLatestBadgeTarget(target);
    if (latestBadgeTimerRef.current !== null) {
      window.clearTimeout(latestBadgeTimerRef.current);
    }
    latestBadgeTimerRef.current = window.setTimeout(() => {
      latestBadgeTimerRef.current = null;
      setLatestBadgeTarget(null);
    }, 4000);
  }, []);
  useEffect(() => {
    return () => {
      if (latestBadgeTimerRef.current !== null) {
        window.clearTimeout(latestBadgeTimerRef.current);
      }
    };
  }, []);
  const [loginSessions, setLoginSessions] = useState<
    Partial<Record<RuntimeType, RuntimeLoginResult & { showOutput?: boolean }>>
  >({});
  const [copiedLoginKey, setCopiedLoginKey] = useState<string>("");

  // ── MCP discovery & modal state ──
  const [discoveredMcps, setDiscoveredMcps] = useState<DiscoveredMcpServer[]>([]);
  const [discoveredSources, setDiscoveredSources] = useState<string[]>([]);
  const [mcpRefreshing, setMcpRefreshing] = useState(false);
  const [importingKey, setImportingKey] = useState<string | null>(null);
  const [openDiscoveredMenu, setOpenDiscoveredMenu] = useState<string | null>(null);
  const [showMcpCatalog, setShowMcpCatalog] = useState(false);
  const [showCustomMcpModal, setShowCustomMcpModal] = useState(false);
  const [showHubMcpTools, setShowHubMcpTools] = useState(false);
  const [editingMcpServer, setEditingMcpServer] = useState<GlobalMcpServerRecord | null>(null);
  const [customMcpDraft, setCustomMcpDraft] = useState<{
    quickValue?: string;
    config?: Partial<CreateGlobalMcpInput>;
    expandDetails?: boolean;
  } | null>(null);

  // ── Bots management state (List -> Detail drill-down) ──
  const [selectedBotId, setSelectedBotId] = useState<string>(props.initialBotId || "");
  const [botName, setBotName] = useState("");
  const [botAvatar, setBotAvatar] = useState("");
  const [botRole, setBotRole] = useState("");
  const [botModel, setBotModel] = useState("");
  const [botWorkspace, setBotWorkspace] = useState("");
  const [botPersona, setBotPersona] = useState("");
  const [botSaving, setBotSaving] = useState(false);
  const [editingProfile, setEditingProfile] = useState(false);
  const [editingModel, setEditingModel] = useState(false);
  const [editingWorkspace, setEditingWorkspace] = useState(false);
  const [migrateWorkspaceFiles, setMigrateWorkspaceFiles] = useState(false);
  const [resetSessionOnWorkspaceChange, setResetSessionOnWorkspaceChange] = useState(true);
  const [editingSoul, setEditingSoul] = useState(false);
  const [showMemoryPreview, setShowMemoryPreview] = useState(false);
  const [showLocalPaths, setShowLocalPaths] = useState(false);
  const [confirmDeleteBot, setConfirmDeleteBot] = useState(false);
  const [botAutomations, setBotAutomations] = useState<AutomationRecord[]>([]);
  const [botMemories, setBotMemories] = useState<MemoryItem[]>([]);
  const [localSkills, setLocalSkills] = useState<LocalSkillInfo[]>([]);

  // ── Storage / General settings state ──
  const [defaultWsDraft, setDefaultWsDraft] = useState("");
  const [defaultWsSaving, setDefaultWsSaving] = useState(false);
  const [defaultWsError, setDefaultWsError] = useState("");
  const [showDataTree, setShowDataTree] = useState(false);
  const [storageBotId, setStorageBotId] = useState("");
  const [daemonStatus, setDaemonStatus] = useState<"checking" | "ok" | "down">("checking");

  useEffect(() => {
    setBinaryDrafts(props.systemInfo?.settings.runtimeBinaryOverrides ?? {});
    setDefaultWsDraft(props.systemInfo?.settings.defaultWorkspaceRoot ?? "");
  }, [props.systemInfo]);

  // Daemon 健康检查只在进入「存储与路径」时发一次，避免无谓的轮询。
  useEffect(() => {
    if (props.activeTab !== "storage" || !props.systemInfo) return;
    let alive = true;
    setDaemonStatus("checking");
    fetch(`${props.systemInfo.daemonUrl}/api/v1/health`, { signal: AbortSignal.timeout(1500) })
      .then((res) => {
        if (alive) setDaemonStatus(res.ok ? "ok" : "down");
      })
      .catch(() => {
        if (alive) setDaemonStatus("down");
      });
    return () => {
      alive = false;
    };
  }, [props.activeTab, props.systemInfo?.daemonUrl]);

  useEffect(() => {
    if (props.initialBotId) {
      setSelectedBotId(props.initialBotId);
    }
  }, [props.initialBotId]);

  useEffect(() => {
    if (selectedBotId && !props.bots.some((b) => b.id === selectedBotId)) {
      setSelectedBotId("");
    }
  }, [props.bots, selectedBotId]);

  const selectedBot = props.bots.find((b) => b.id === selectedBotId) ?? null;

  useEffect(() => {
    setEditingProfile(false);
    setEditingModel(false);
    setEditingWorkspace(false);
    setMigrateWorkspaceFiles(false);
    setResetSessionOnWorkspaceChange(true);
    setEditingSoul(false);
    setShowMemoryPreview(false);
    setShowLocalPaths(false);
    setConfirmDeleteBot(false);
    if (!selectedBot) return;
    setBotName(selectedBot.name);
    setBotAvatar(selectedBot.avatar);
    setBotRole(selectedBot.role);
    setBotModel(selectedBot.runtimeConfig.model ?? "");
    setBotWorkspace(selectedBot.workspaceRoot);
    setBotPersona(selectedBot.persona);
  }, [selectedBot?.id, selectedBot?.updatedAt]);

  useEffect(() => {
    if (props.activeTab !== "bots" || !selectedBot) return;
    let alive = true;
    const botId = selectedBot.id;
    Promise.all([
      api.listAutomations({ botId }).catch(() => ({ automations: [] as AutomationRecord[] })),
      api.getBotMemory(botId).catch(() => ({ botId, items: [] as MemoryItem[], raw: "" })),
      api.listLocalSkills().catch(() => ({ skills: [] as LocalSkillInfo[], scannedSources: [] })),
    ]).then(([autoRes, memRes, skillRes]) => {
      if (!alive) return;
      setBotAutomations(autoRes.automations);
      setBotMemories(memRes.items);
      setLocalSkills(skillRes.skills);
    });
    return () => {
      alive = false;
    };
  }, [props.activeTab, selectedBot?.id]);

  const patchSelectedBot = async (
    patch: Parameters<typeof api.updateBot>[1],
    toastMsg: string
  ) => {
    if (!selectedBot) return;
    setBotSaving(true);
    try {
      await api.updateBot(selectedBot.id, patch);
      await props.onRefresh();
      props.onToast(toastMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : ts("helpers.saveFailed"));
    } finally {
      setBotSaving(false);
    }
  };

  const loadDiscoveredMcps = useCallback(async () => {
    try {
      const res = await api.listDiscoveredMcpServers();
      setDiscoveredMcps(res.servers);
      setDiscoveredSources(res.scannedSources);
    } catch {
      // ignore discovery errors
    }
  }, []);

  useEffect(() => {
    if (props.activeTab === "mcp") {
      void loadDiscoveredMcps();
    }
  }, [props.activeTab, props.mcpServers.length, loadDiscoveredMcps]);

  useEffect(() => {
    const closeMenus = () => {
      setOpenRuntimeMenu(null);
      setOpenDiscoveredMenu(null);
    };
    window.addEventListener("click", closeMenus);
    return () => window.removeEventListener("click", closeMenus);
  }, []);

  const copyText = async (text: string, label = ts("helpers.copy.copied")) => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(label);
    } catch {
      props.onToast(ts("helpers.copy.failedManual"));
    }
  };

  const handleToggleDevMode = async () => {
    try {
      await api.updateSettings({ developerMode: !developerMode });
      await props.onRefresh();
      props.onToast(
        !developerMode
          ? ts("runtimes.devMode.toastEnabled")
          : ts("runtimes.devMode.toastDisabled")
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleDisableClaudeBackgroundTasks = async () => {
    const next = !disableClaudeBackgroundTasks;
    try {
      await api.updateSettings({ disableClaudeBackgroundTasks: next });
      await props.onRefresh();
      props.onToast(
        next
          ? ts("runtimes.claudeBgTasks.toastDisabled")
          : ts("runtimes.claudeBgTasks.toastEnabled")
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveBinaryOverride = async (rtType: RuntimeType) => {
    try {
      await api.updateSettings({
        runtimeBinaryOverrides: { [rtType]: binaryDrafts[rtType] ?? "" },
      });
      await props.onRefresh(true);
      setExpandedPathRuntime(null);
      props.onToast(ts("runtimes.row.pathSaved", { runtime: rtType }));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRuntimeInstallOrUpdate = async (rt: RuntimeHealthInfo, action: "install" | "update") => {
    setOpenRuntimeMenu(null);
    await cliUpdates.runInstallOrUpdate(rt, action);
  };

  const handleRuntimeDshOfficialUpdate = async (rt: RuntimeHealthInfo) => {
    setOpenRuntimeMenu(null);
    const confirmed = await confirmDialog(ts("runtimes.dshUpdate.confirmMessage"), {
      title: ts("runtimes.dshUpdate.confirmTitle"),
      confirmLabel: ts("runtimes.dshUpdate.confirmAction"),
      cancelLabel: ts("runtimes.dshUpdate.cancel"),
    });
    if (!confirmed) return;
    try {
      const res = await api.openDshDesktopUpdate();
      if (res.launched) {
        props.onToast(ts("runtimes.dshUpdate.opened"));
        return;
      }
      const openDocs = await confirmDialog(localizeDaemonError(res.message) || ts("runtimes.dshUpdate.notFoundMessage"), {
        title: ts("runtimes.dshUpdate.notFoundTitle"),
        confirmLabel: ts("runtimes.dshUpdate.openDownload"),
        cancelLabel: ts("runtimes.dshUpdate.cancel"),
      });
      if (openDocs && res.docsUrl) {
        window.open(res.docsUrl, "_blank", "noopener");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      props.onToast(localizeDaemonError(message) || message);
    }
  };

  const handleRuntimeLogin = async (
    rt: RuntimeHealthInfo,
    mode: RuntimeLoginMode = "link"
  ) => {
    if (!cliUpdates.beginLogin(rt.type)) return;
    setOpenRuntimeMenu(null);
    if (mode !== "terminal") {
      setLoginSessions((prev) => ({
        ...prev,
        [rt.type]: {
          ok: true,
          launched: true,
          mode,
          status: "waiting",
          command: rt.loginCommand || "",
          message: ts("runtimes.login.generatingLink"),
          showOutput: prev[rt.type]?.showOutput ?? false,
        },
      }));
    }
    try {
      const res = await api.loginRuntime(rt.type, mode);
      const loginMessage = localizeLoginMessage(res);
      if (mode === "terminal") {
        setLoginSessions((prev) => {
          const next = { ...prev };
          delete next[rt.type];
          return next;
        });
        props.onToast(loginMessage);
      } else {
        setLoginSessions((prev) => ({
          ...prev,
          [rt.type]: { ...res, showOutput: prev[rt.type]?.showOutput ?? false },
        }));
        if (res.status === "success") {
          props.onToast(ts("runtimes.login.completed", { name: rt.displayName || rt.type }));
          await props.onRefresh(true);
        } else if (res.loginUrl) {
          props.onToast(ts("runtimes.login.linkGenerated"));
        } else if (!res.ok) {
          props.onToast(loginMessage);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoginSessions((prev) => ({
        ...prev,
        [rt.type]: {
          ok: false,
          launched: false,
          mode,
          status: "failed",
          command: rt.loginCommand || "",
          message: msg,
          output: msg,
          showOutput: true,
        },
      }));
      props.onToast(msg);
    } finally {
      cliUpdates.endLogin(rt.type);
    }
  };

  const handleCancelRuntimeLogin = async (type: RuntimeType) => {
    try {
      await api.cancelRuntimeLogin(type);
    } catch {
      // ignore cancel errors
    }
    setLoginSessions((prev) => {
      const next = { ...prev };
      delete next[type];
      return next;
    });
  };

  const copyLoginSnippet = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLoginKey(key);
      setTimeout(() => setCopiedLoginKey((cur) => (cur === key ? "" : cur)), 1800);
      props.onToast(ts("helpers.copy.copiedItem", { label }));
    } catch {
      props.onToast(ts("helpers.copy.failed"));
    }
  };

  // Poll active waiting login sessions until browser OAuth finishes
  const waitingLoginTypes = useMemo(
    () =>
      (Object.entries(loginSessions) as Array<[RuntimeType, RuntimeLoginResult | undefined]>)
        .filter(([, s]) => s && s.mode !== "terminal" && s.status === "waiting")
        .map(([t]) => t),
    [loginSessions]
  );

  useEffect(() => {
    if (waitingLoginTypes.length === 0) return;
    let alive = true;
    const timer = window.setInterval(() => {
      for (const rtType of waitingLoginTypes) {
        api
          .getRuntimeLoginStatus(rtType)
          .then(({ login }) => {
            if (!alive || !login) return;
            setLoginSessions((prev) => {
              const cur = prev[rtType];
              if (!cur) return prev;
              const becameSuccess = cur.status !== "success" && login.status === "success";
              if (becameSuccess) {
                props.onToast(ts("runtimes.login.oauthCompleted"));
                void props.onRefresh(true);
              }
              return {
                ...prev,
                [rtType]: { ...login, showOutput: cur.showOutput },
              };
            });
          })
          .catch(() => {});
      }
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [waitingLoginTypes.join(",")]);

  // ── MCP Actions ──
  const existingMcpNames = useMemo(
    () => new Set(props.mcpServers.map((s) => s.name.trim().toLowerCase())),
    [props.mcpServers]
  );

  const openBlankCustomMcp = () => {
    setShowMcpCatalog(false);
    setEditingMcpServer(null);
    setCustomMcpDraft(null);
    setShowCustomMcpModal(true);
  };

  const openPresetCustomMcp = (preset: McpPresetItem) => {
    setShowMcpCatalog(false);
    setEditingMcpServer(null);
    setCustomMcpDraft({
      quickValue: preset.quickValue,
      config: preset.config,
      expandDetails: Boolean(preset.needsDetails),
    });
    setShowCustomMcpModal(true);
  };

  const openEditMcp = (srv: GlobalMcpServerRecord) => {
    setEditingMcpServer(srv);
    setCustomMcpDraft(null);
    setShowCustomMcpModal(true);
  };

  const openImportAndEditDiscovered = (srv: DiscoveredMcpServer) => {
    setOpenDiscoveredMenu(null);
    setEditingMcpServer(null);
    setCustomMcpDraft({
      quickValue:
        srv.transport === "http"
          ? srv.url ?? ""
          : [srv.command ?? "", ...(srv.args ?? [])].filter(Boolean).join(" "),
      config: {
        name: srv.name,
        transport: srv.transport,
        url: srv.url,
        headers: srv.headers,
        command: srv.command,
        args: srv.args,
        env: srv.env,
        description: ts("mcp.discovered.importedFrom", { sources: srv.sources.join(", ") }),
        enabled: true,
      },
      expandDetails: true,
    });
    setShowCustomMcpModal(true);
  };

  const handleImportDiscovered = async (srv: DiscoveredMcpServer) => {
    setImportingKey(srv.key);
    try {
      await api.createMcpServer({
        name: srv.name,
        transport: srv.transport,
        ...(srv.transport === "http"
          ? { url: srv.url, headers: srv.headers ?? {} }
          : { command: srv.command, args: srv.args ?? [], env: srv.env ?? {} }),
        description: ts("mcp.discovered.importedFrom", { sources: srv.sources.join(", ") }),
        enabled: true,
      });
      await props.onRefresh();
      await loadDiscoveredMcps();
      props.onToast(ts("mcp.discovered.movedToast", { name: srv.name }));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  const handleSaveSingleMcp = async (input: CreateGlobalMcpInput, editingId: string | null) => {
    if (editingId) {
      await api.updateMcpServer(editingId, input);
      props.onToast(ts("mcp.servers.updatedToast", { name: input.name }));
    } else {
      await api.createMcpServer(input);
      props.onToast(ts("mcp.servers.addedToast", { name: input.name }));
    }
    await props.onRefresh();
    await loadDiscoveredMcps();
  };

  const handleSaveBatchMcp = async (inputs: CreateGlobalMcpInput[]) => {
    let added = 0;
    for (const item of inputs) {
      await api.createMcpServer(item);
      added++;
    }
    await props.onRefresh();
    await loadDiscoveredMcps();
    props.onToast(ts("mcp.servers.batchAddedToast", { count: added }));
  };

  const realRuntimes = props.runtimes.filter((r) => !r.isDebug && r.type !== "mock");
  const installedRuntimes = realRuntimes.filter((r) => r.available);
  const installableRuntimes = realRuntimes.filter((r) => !r.available);
  const mockRuntime = props.runtimes.find((r) => r.type === "mock");

  const activeDiscoveredSources = useMemo(() => {
    const found = new Set<string>();
    for (const s of discoveredMcps) {
      for (const src of s.sources) found.add(src);
    }
    return found.size > 0 ? Array.from(found) : discoveredSources;
  }, [discoveredMcps, discoveredSources]);

  const renderRuntimeRow = (rt: RuntimeHealthInfo, installed: boolean) => {
    const isBusy = busyRuntime?.type === rt.type;
    const isUpdating = isBusy && busyRuntime?.action === "update";
    const isInstalling = isBusy && busyRuntime?.action === "install";
    const isLoggingIn = isBusy && busyRuntime?.action === "login";
    const log = actionLogs[rt.type];
    const pathOpen = expandedPathRuntime === rt.type;
    const menuOpen = openRuntimeMenu === rt.type;
    const isCredentialCli = rt.type === "opencode" || rt.type === "pi";
    const preferTerminalLogin = rt.loginPreferTerminal ?? isCredentialCli;
    const hasAuthenticatedAccount = rt.authStatus === "authenticated";
    const canLoginAction = Boolean(rt.canLogin || rt.loginCommand);
    const showLatestBadge =
      latestBadgeTarget === "all" || latestBadgeTarget === rt.type;
    const authLabel = localizeRuntimeAuthLabel(rt);
    const authDetail = localizeRuntimeAuthDetail(rt);
    const authBadgeLabel =
      hasAuthenticatedAccount
        ? authLabel || ts("runtimes.auth.authenticated")
        : rt.authStatus === "configured"
          ? authLabel || ts("runtimes.auth.configured")
          : rt.authStatus === "free"
            ? authLabel || ts("runtimes.auth.free")
            : rt.authStatus === "unauthenticated"
              ? authLabel || ts("runtimes.auth.unauthenticated")
              : null;
    const loginButtonText = isLoggingIn
      ? preferTerminalLogin
        ? ts("runtimes.login.openingTerminal")
        : ts("runtimes.login.fetchingLink")
      : isCredentialCli
        ? ts("runtimes.login.configureCredentials")
        : ts("runtimes.login.login");
    const loginButtonTitle = isCredentialCli
      ? authDetail
        ? ts("runtimes.login.titleCredentialCliDetail", { detail: authDetail })
        : ts("runtimes.login.titleCredentialCli")
      : ts("runtimes.login.titleDefault");
    const runtimeName = localizeRuntimeDisplayName(rt.type, rt.displayName);
    const runtimeDescription = localizeRuntimeDescription(rt.type, rt.description);
    const localizedHint = rt.hintCode
      ? localizeCodedText(rt.hintCode, rt.hintParams, rt.hint)
      : localizeDaemonError(rt.hint);
    const isProbeFailure =
      !installed &&
      (Boolean(rt.binaryPath) ||
        Boolean(rt.hintCode && /(?:ProbeTimeout|AcpTimeout|AcpUnavailable|AcpHelpMismatch)$/.test(rt.hintCode)));
    const subtitleText = installed
      ? rt.binaryPath || runtimeDescription || rt.type
      : isProbeFailure && localizedHint
        ? localizedHint
        : runtimeDescription || localizedHint || rt.type;

    return (
      <div key={rt.type} className="cli-row-wrap">
        <div className={`cli-row ${installed ? "" : "muted-row"}`}>
          <div className={`cli-row-icon ${installed ? "is-installed" : "is-installable"}`}>
            <RuntimeBrandIcon type={rt.type} size={20} />
          </div>

          <div className="cli-row-info">
            <div className="cli-row-title-line">
              <span className="cli-row-title">{runtimeName || rt.type}</span>
              {installed && rt.version && (
                <span className="cli-version-badge mono">
                  {formatShortVersion(rt.version, ts("helpers.installed"))}
                </span>
              )}
              {installed && authBadgeLabel && rt.authStatus && rt.authStatus !== "unknown" && (
                <span
                  className={`cli-auth-badge is-${rt.authStatus}`}
                  title={authDetail || authBadgeLabel}
                >
                  {authBadgeLabel}
                </span>
              )}
              {installed && rt.hasUpdate && rt.latestVersion && (
                <span className="cli-update-badge">
                  {ts("runtimes.row.updateAvailable", { version: rt.latestVersion })}
                </span>
              )}
              {installed && !rt.hasUpdate && rt.latestVersion && showLatestBadge && (
                <span className="cli-latest-badge">{ts("runtimes.row.latest")}</span>
              )}
            </div>
            <div
              className="cli-row-sub mono"
              title={installed ? rt.binaryPath : isProbeFailure && localizedHint ? localizedHint : runtimeDescription}
            >
              {subtitleText}
              {installed && rt.type === "dsh" && (
                <span style={{ marginLeft: 8, fontWeight: 400, opacity: 0.75 }}>
                  · {ts("runtimes.row.updateManagedByDsh")}
                </span>
              )}
            </div>
          </div>

          <div className="cli-row-actions">
            {installed ? (
              <>
                {rt.type === "dsh" && rt.hasUpdate && (
                  <button
                    type="button"
                    className="btn sm primary"
                    title={ts("runtimes.dshUpdate.buttonTitle")}
                    onClick={() => void handleRuntimeDshOfficialUpdate(rt)}
                  >
                    {ts("runtimes.dshUpdate.button")}
                  </button>
                )}
                {rt.canUpdate !== false && rt.installCommand && (rt.hasUpdate || isUpdating) && (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                  >
                    {isUpdating ? ts("runtimes.row.updating") : ts("runtimes.row.update")}
                  </button>
                )}
                {!hasAuthenticatedAccount && rt.authStatus !== "configured" && canLoginAction && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={cliUpdates.isBusy}
                    title={loginButtonTitle}
                    onClick={() =>
                      void handleRuntimeLogin(rt, preferTerminalLogin ? "terminal" : "link")
                    }
                  >
                    {preferTerminalLogin ? <IconTerminal size={13} /> : <IconLink size={13} />}
                    {loginButtonText}
                  </button>
                )}
              </>
            ) : (
              rt.canInstall !== false &&
              rt.installCommand && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={cliUpdates.isBusy}
                  onClick={() => void handleRuntimeInstallOrUpdate(rt, "install")}
                >
                  {isInstalling ? ts("runtimes.row.installing") : ts("runtimes.row.install")}
                </button>
              )
            )}

            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="icon-btn"
                title={ts("runtimes.row.moreActions")}
                onClick={() => setOpenRuntimeMenu(menuOpen ? null : rt.type)}
              >
                <IconMoreHorizontal size={15} />
              </button>

              {menuOpen && (
                <div className="row-dropdown-menu">
                  {installed && rt.docsUrl && (
                    <a
                      className="row-dropdown-item row-dropdown-link"
                      href={rt.docsUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setOpenRuntimeMenu(null)}
                    >
                      {ts("runtimes.row.docs")}
                    </a>
                  )}
                  <button
                    type="button"
                    className="row-dropdown-item"
                    onClick={() => {
                      setOpenRuntimeMenu(null);
                      setExpandedPathRuntime(pathOpen ? null : rt.type);
                    }}
                  >
                    {pathOpen ? ts("runtimes.row.collapsePath") : ts("runtimes.row.customPath")}
                  </button>
                  {log && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      onClick={() => {
                        setOpenRuntimeMenu(null);
                        cliUpdates.setActionLogVisible(rt.type, !log.visible);
                      }}
                    >
                      {log.visible ? ts("runtimes.row.hideLog") : ts("runtimes.row.viewLog")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="row-dropdown-item"
                    onClick={async () => {
                      setOpenRuntimeMenu(null);
                      setProbing(true);
                      try {
                        const ok = await props.onRefresh(true);
                        if (ok !== false) {
                          flashLatestBadges(rt.type);
                          props.onToast(
                            ts("runtimes.row.recheckSuccess", { name: rt.displayName || rt.type })
                          );
                        } else {
                          props.onToast(ts("runtimes.row.recheckFailed"));
                        }
                      } finally {
                        setProbing(false);
                      }
                    }}
                  >
                    {ts("runtimes.row.recheck")}
                  </button>
                  {installed && rt.canUpdate !== false && rt.installCommand && !rt.hasUpdate && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      disabled={cliUpdates.isBusy}
                      onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                    >
                      {ts("runtimes.row.reinstallLatest")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {loginSessions[rt.type] && (() => {
          const login = loginSessions[rt.type]!;
          const isWaiting = login.status === "waiting";
          const isSuccess = login.status === "success";
          const isFailed = login.status === "failed";
          const urlCopyKey = `${rt.type}:url`;
          const codeCopyKey = `${rt.type}:code`;
          return (
            <div className="cli-login-panel">
              <div className="cli-login-head">
                <div className="cli-login-status-row">
                  <span
                    className={`cli-login-status-pill ${
                      isSuccess ? "is-success" : isFailed ? "is-error" : "is-waiting"
                    }`}
                  >
                    {isSuccess
                      ? ts("runtimes.login.statusSuccess")
                      : isFailed
                        ? ts("runtimes.login.statusFailed")
                        : login.loginUrl
                          ? ts("runtimes.login.statusWaitingAuth")
                          : ts("runtimes.login.statusFetching")}
                  </span>
                  <span className="cli-login-msg">{localizeLoginMessage(login)}</span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={isWaiting ? ts("runtimes.login.cancelLogin") : ts("runtimes.login.close")}
                  aria-label={isWaiting ? ts("runtimes.login.cancelLogin") : ts("runtimes.login.close")}
                  onClick={() => void handleCancelRuntimeLogin(rt.type)}
                >
                  <IconClose size={12} />
                </button>
              </div>

              {login.loginUrl && (
                <div className="cli-login-link-card">
                  <div className="cli-login-link-row">
                    <a
                      href={login.loginUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="cli-login-url mono"
                      title={login.loginUrl}
                    >
                      {login.loginUrl}
                    </a>
                    <div className="cli-login-link-btns">
                      <a
                        href={login.loginUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="btn primary sm"
                      >
                        <IconExternalLink size={12} />
                        <span>{ts("runtimes.login.openLink")}</span>
                      </a>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          void copyLoginSnippet(
                            urlCopyKey,
                            login.loginUrl!,
                            ts("runtimes.login.linkLabel")
                          )
                        }
                      >
                        {copiedLoginKey === urlCopyKey ? (
                          <>
                            <IconCheck size={12} />
                            <span>{ts("runtimes.login.copied")}</span>
                          </>
                        ) : (
                          <>
                            <IconCopy size={12} />
                            <span>{ts("runtimes.login.copyLink")}</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {login.userCode && (
                <div className="cli-login-code-card">
                  <span className="cli-login-code-label">{ts("runtimes.login.oneTimeCode")}</span>
                  <code className="cli-login-code-value">{login.userCode}</code>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      void copyLoginSnippet(
                        codeCopyKey,
                        login.userCode!,
                        ts("runtimes.login.codeLabel")
                      )
                    }
                  >
                    {copiedLoginKey === codeCopyKey ? (
                      <>
                        <IconCheck size={11} />
                        <span>{ts("runtimes.login.copied")}</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={11} />
                        <span>{ts("runtimes.login.copyCode")}</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              <div className="cli-login-foot">
                <div className="cli-login-foot-actions">
                  <button
                    type="button"
                    className="btn-link"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeLogin(rt, "link")}
                  >
                    {ts("runtimes.login.retryLink")}
                  </button>
                  {rt.type === "codex-app" && (
                    <button
                      type="button"
                      className="btn-link"
                      disabled={cliUpdates.isBusy}
                      onClick={() => void handleRuntimeLogin(rt, "device")}
                    >
                      {ts("runtimes.login.useDeviceCode")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-link"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeLogin(rt, "terminal")}
                  >
                    <IconTerminal size={11} /> {ts("runtimes.login.openInTerminal")}
                  </button>
                  {login.output && (
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() =>
                        setLoginSessions((prev) => ({
                          ...prev,
                          [rt.type]: prev[rt.type]
                            ? { ...prev[rt.type]!, showOutput: !prev[rt.type]!.showOutput }
                            : undefined,
                        }))
                      }
                    >
                      {login.showOutput
                        ? ts("runtimes.login.hideOutput")
                        : ts("runtimes.login.showOutput")}
                    </button>
                  )}
                </div>
                {isWaiting && (
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => void handleCancelRuntimeLogin(rt.type)}
                  >
                    {ts("runtimes.login.cancelWaiting")}
                  </button>
                )}
              </div>

              {login.showOutput && login.output && (
                <pre className={`install-log ${isFailed ? "err" : "ok"}`} style={{ marginTop: 8 }}>
                  {login.output}
                </pre>
              )}
            </div>
          );
        })()}

        {pathOpen && (
          <div className="cli-row-drawer">
            <div className="cli-drawer-label">{ts("runtimes.row.pathDrawerLabel")}</div>
            <div className="override-row" style={{ marginTop: 6 }}>
              <input
                value={binaryDrafts[rt.type] ?? ""}
                onChange={(e) =>
                  setBinaryDrafts((prev) => ({ ...prev, [rt.type]: e.target.value }))
                }
                placeholder={
                  props.systemInfo?.platform === "win32"
                    ? rt.type === "dsh"
                      ? ts("runtimes.row.pathDrawerPlaceholderDsh")
                      : ts("runtimes.row.pathDrawerPlaceholder")
                    : rt.type === "dsh"
                      ? ts("runtimes.row.pathDrawerPlaceholderDshPosix")
                      : ts("runtimes.row.pathDrawerPlaceholderPosix")
                }
              />
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void handleSaveBinaryOverride(rt.type)}
              >
                {ts("common.save")}
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setExpandedPathRuntime(null)}
              >
                {ts("common.cancel")}
              </button>
            </div>
          </div>
        )}

        {log && log.visible && (
          <div className="cli-row-log-wrap">
            <div className="cli-row-log-head">
              <span>{log.ok ? ts("runtimes.row.logOutput") : ts("runtimes.row.logError")}</span>
              <div className="cli-row-actions">
                {!log.ok && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeInstallOrUpdate(rt, log.action)}
                  >
                    {isUpdating || isInstalling
                      ? ts("runtimes.row.retrying")
                      : ts("runtimes.row.retry")}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={ts("runtimes.row.closeLog")}
                  onClick={() => cliUpdates.setActionLogVisible(rt.type, false)}
                >
                  <IconClose size={12} />
                </button>
              </div>
            </div>
            <pre className={`install-log ${log.ok ? "ok" : "err"}`} style={{ marginTop: 6 }}>
              {log.text}
            </pre>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="settings-page">
      <div className="settings-topbar">
        <nav className="settings-breadcrumb" aria-label={t("settings.nav.breadcrumbAria")}>
          <button type="button" className="settings-breadcrumb-back" onClick={props.onClose}>
            <IconChevronLeft size={14} />
            <span>{t("settings.nav.backToApp")}</span>
          </button>
          <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
          <span className="settings-breadcrumb-current">{t("settings.nav.settings")}</span>
          <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
          <span className="settings-breadcrumb-tab" aria-current="page">
            {ts(`nav.tabs.${props.activeTab}`)}
          </span>
        </nav>
        <button className="icon-btn" aria-label={t("settings.nav.closeSettings")} title={t("settings.nav.closeSettings")} onClick={props.onClose}>
          <IconClose size={15} />
        </button>
      </div>

      <div className="settings-body">
        <aside className="settings-nav" data-onboarding-anchor="settings-nav">
          <button
            className={`settings-nav-item ${props.activeTab === "runtimes" ? "active" : ""}`}
            onClick={() => props.onTabChange("runtimes")}
          >
            <IconPlug size={15} />
            <span>{ts("nav.tabs.runtimes")}</span>
            <span className="settings-nav-badge">
              {installedRuntimes.length}/{realRuntimes.length}
            </span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "accounts" ? "active" : ""}`}
            onClick={() => props.onTabChange("accounts")}
          >
            <IconUser size={15} />
            <span>{ts("nav.tabs.accounts")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "routing" ? "active" : ""}`}
            onClick={() => props.onTabChange("routing")}
          >
            <IconSubSession size={15} />
            <span>{ts("nav.tabs.routing")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "mcp" ? "active" : ""}`}
            onClick={() => props.onTabChange("mcp")}
          >
            <IconWrench size={15} />
            <span>{ts("nav.tabs.mcp")}</span>
            <span className="settings-nav-badge">{props.mcpServers.length + 1}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "hosts" ? "active" : ""}`}
            onClick={() => props.onTabChange("hosts")}
          >
            <IconGlobe size={15} />
            <span>{ts("nav.tabs.hosts")}</span>
            <span className="settings-nav-badge">{props.remoteHosts.length}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "bots" ? "active" : ""}`}
            onClick={() => props.onTabChange("bots")}
          >
            <IconBot size={15} />
            <span>{ts("nav.tabs.bots")}</span>
            <span className="settings-nav-badge">{props.bots.length}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "notifications" ? "active" : ""}`}
            onClick={() => props.onTabChange("notifications")}
          >
            <IconBell size={15} />
            <span>{ts("nav.tabs.notifications")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "appearance" ? "active" : ""}`}
            onClick={() => props.onTabChange("appearance")}
          >
            <IconSparkles size={15} />
            <span>{ts("nav.tabs.appearance")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "shortcuts" ? "active" : ""}`}
            onClick={() => props.onTabChange("shortcuts")}
          >
            <IconKey size={15} />
            <span>{ts("nav.tabs.shortcuts")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "browser" ? "active" : ""}`}
            onClick={() => props.onTabChange("browser")}
          >
            <IconGlobe size={15} />
            <span>{ts("nav.tabs.browser")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "terminal" ? "active" : ""}`}
            onClick={() => props.onTabChange("terminal")}
          >
            <IconTerminal size={15} />
            <span>{ts("nav.tabs.terminal")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "editor" ? "active" : ""}`}
            onClick={() => props.onTabChange("editor")}
          >
            <IconTerminal size={15} />
            <span>{ts("nav.tabs.editor")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "git" ? "active" : ""}`}
            onClick={() => props.onTabChange("git")}
          >
            <IconGitFork size={15} />
            <span>{ts("nav.tabs.git")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "hooks" ? "active" : ""}`}
            onClick={() => props.onTabChange("hooks")}
          >
            <IconZap size={15} />
            <span>{ts("nav.tabs.hooks")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "integrations" ? "active" : ""}`}
            onClick={() => props.onTabChange("integrations")}
          >
            <IconLink size={15} />
            <span>{ts("nav.tabs.integrations")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "swarm" ? "active" : ""}`}
            onClick={() => props.onTabChange("swarm")}
          >
            <IconBot size={15} />
            <span>{ts("nav.tabs.swarm")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "rearview" ? "active" : ""}`}
            onClick={() => props.onTabChange("rearview")}
          >
            <IconPulse size={15} />
            <span>{ts("nav.tabs.rearview")}</span>
          </button>
          <button className={`settings-nav-item ${props.activeTab === "usage" ? "active" : ""}`} onClick={() => props.onTabChange("usage")}>
            <IconPulse size={15} /><span>{ts("nav.tabs.usage")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "storage" ? "active" : ""}`}
            onClick={() => props.onTabChange("storage")}
          >
            <IconFolder size={15} />
            <span>{ts("nav.tabs.storage")}</span>
          </button>
        </aside>

        <section className="settings-content" ref={contentRef}>
          <div className="settings-tab-panel" key={props.activeTab}>
          {props.activeTab === "usage" && (
            <UsagePanel
              bots={props.bots}
              channels={props.channels}
              milestones={props.milestones}
              onOpenBadge={props.onOpenBadge}
              onToast={props.onToast}
            />
          )}
          {/* ── Tab 1: Agent CLIs ── */}
          {props.activeTab === "runtimes" && (
            <div className="settings-section" data-onboarding-anchor="settings-runtimes">
              <div className="settings-section-head">
                <div>
                  <h3>{ts("runtimes.title")}</h3>
                  <p>{ts("runtimes.description")}</p>
                </div>
                {props.onOpenOnboarding && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={props.onOpenOnboarding}
                  >
                    <IconBook size={13} />
                    {ts("runtimes.reopenOnboarding")}
                  </button>
                )}
              </div>

              {shouldShowResumeOnboardingBanner({
                hasReturnHandler: Boolean(props.onReturnToOnboarding),
                onboardingReturnStep: props.onboardingReturnStep,
                onboardingCompletedAt: props.systemInfo?.settings.onboardingCompletedAt,
                onboarding: props.systemInfo?.settings.onboarding,
              }) && (
                <ContextualHintBanner
                  hintId={ONBOARDING_HINT_IDS.resumeSettings}
                  tone="accent"
                  dismissedHints={
                    props.onboardingReturnStep
                      ? undefined
                      : props.systemInfo?.settings.onboarding?.dismissedHints
                  }
                  title={ts("runtimes.returnOnboardingTitle")}
                  description={ts("runtimes.returnOnboardingDesc")}
                  actionLabel={ts("runtimes.returnOnboardingBtn")}
                  onAction={props.onReturnToOnboarding}
                  onDismiss={(hintId) => props.onDismissHint?.(hintId)}
                />
              )}

              {/* Installed group */}
              <div className="cli-group-header">
                <div className="cli-group-title-wrap">
                  <h4>{ts("runtimes.installedGroup")}</h4>
                  <span className="cli-count-pill">
                    {ts("runtimes.detectedCount", { count: installedRuntimes.length })}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-ghost sm cli-refresh-btn"
                  disabled={probing}
                  onClick={async () => {
                    setProbing(true);
                    try {
                      const ok = await props.onRefresh(true);
                      if (ok !== false) {
                        flashLatestBadges("all");
                        props.onToast(ts("runtimes.refreshSuccess"));
                      } else {
                        props.onToast(ts("runtimes.refreshFailed"));
                      }
                    } finally {
                      setProbing(false);
                    }
                  }}
                >
                  <IconRefresh size={13} />{" "}
                  {probing ? ts("runtimes.refreshing") : ts("runtimes.refresh")}
                </button>
              </div>

              <div className="cli-group-card" data-onboarding-anchor="settings-runtimes-list">
                {installedRuntimes.length === 0 ? (
                  <div className="cli-empty-row">{ts("runtimes.emptyInstalled")}</div>
                ) : (
                  <div data-onboarding-anchor="settings-runtime-auth" className="cli-installed-rows">
                    {installedRuntimes.map((rt) => renderRuntimeRow(rt, true))}
                  </div>
                )}
              </div>

              {/* Installable group */}
              {installableRuntimes.length > 0 && (
                <>
                  <div className="cli-group-header" style={{ marginTop: 24 }}>
                    <div className="cli-group-title-wrap">
                      <h4>{ts("runtimes.installableGroup")}</h4>
                      <span className="cli-count-pill">
                        {ts("runtimes.agentCount", { count: installableRuntimes.length })}
                      </span>
                    </div>
                  </div>
                  <div className="cli-group-card">
                    {installableRuntimes.map((rt) => renderRuntimeRow(rt, false))}
                  </div>
                </>
              )}

              {/* Claude Code background subagents stability toggle */}
              <div className="settings-card subtle" style={{ marginTop: 22 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">
                        {ts("runtimes.claudeBgTasks.title")}
                      </span>
                      <span className={`status-pill ${disableClaudeBackgroundTasks ? "ok" : "muted"}`}>
                        {disableClaudeBackgroundTasks
                          ? ts("runtimes.claudeBgTasks.disabled")
                          : ts("runtimes.claudeBgTasks.defaultOn")}
                      </span>
                      {claudeRuntime?.backgroundTasksSupport?.available === false && (
                        <span className="status-pill warn">
                          {ts("runtimes.claudeBgTasks.legacyFallbackBadge")}
                        </span>
                      )}
                    </div>
                    <p className="settings-card-desc">
                      {ts("runtimes.claudeBgTasks.description")}
                    </p>
                    {claudeRuntime?.backgroundTasksSupport?.available === false && (
                      <p className="settings-card-desc">
                        {ts("runtimes.claudeBgTasks.legacyFallbackHint", {
                          version: claudeRuntime.backgroundTasksSupport.version || claudeRuntime.version || "",
                        })}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${disableClaudeBackgroundTasks ? "on" : ""}`}
                    onClick={() => void handleToggleDisableClaudeBackgroundTasks()}
                    aria-label={ts("runtimes.claudeBgTasks.toggleAria")}
                    aria-pressed={disableClaudeBackgroundTasks}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>

              {/* Developer debug mode */}
              <div className="settings-card subtle" style={{ marginTop: 22 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">
                        {ts("runtimes.devMode.title", {
                          name: mockRuntime?.displayName || ts("runtimes.displayNames.mock"),
                        })}
                      </span>
                      <span className={`status-pill ${developerMode ? "ok" : "muted"}`}>
                        {developerMode
                          ? ts("runtimes.devMode.enabled")
                          : ts("runtimes.devMode.hidden")}
                      </span>
                    </div>
                    <p className="settings-card-desc">{ts("runtimes.devMode.description")}</p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${developerMode ? "on" : ""}`}
                    onClick={() => void handleToggleDevMode()}
                    aria-label={ts("runtimes.devMode.toggleAria")}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 1.2: AI Accounts ── */}
          {props.activeTab === "accounts" && (
            <AiAccountsPanel
              runtimes={props.runtimes}
              onRefreshRuntimes={props.onRefresh}
              onToast={props.onToast}
            />
          )}

          {/* ── Tab 1.5: Subsession Routing & Model Governance ── */}
          {props.activeTab === "routing" && (
            <SubsessionRoutingSettings
              routing={props.systemInfo?.settings.subsessionRouting}
              runtimes={props.runtimes}
              onRefresh={props.onRefresh}
              onToast={props.onToast}
            />
          )}

          {/* ── Tab 2: MCP Servers ── */}
          {props.activeTab === "hosts" && (
            <div className="settings-section">
              <RemoteHostsSettings remoteHosts={props.remoteHosts} onRemoteHostsChange={props.onRemoteHostsChange}
                ready={props.remoteReady} error={props.remoteError} onRetry={props.onRemoteRetry}
                onOpenTerminal={props.onOpenRemoteTerminal} onAddProject={props.onAddRemoteProject} />
            </div>
          )}
          {props.activeTab === "mcp" && (
            <div className="settings-section" data-onboarding-anchor="settings-mcp">
              <div className="settings-section-head">
                <div>
                  <h3>{ts("mcp.title")}</h3>
                  <p className="settings-desc">{ts("mcp.description")}</p>
                </div>
              </div>

              {/* Discovered from your agents */}
              {discoveredMcps.length > 0 && (
                <div className="settings-card">
                  <div className="settings-card-head">
                    <div>
                      <div className="settings-card-title-row">
                        <span className="settings-card-title">{ts("mcp.discovered.title")}</span>
                      </div>
                      <p className="settings-card-desc">
                        {ts("mcp.discovered.summary", {
                          sources: formatList(activeDiscoveredSources, tsAny),
                          count: discoveredMcps.length,
                        })}
                      </p>
                    </div>
                  </div>

                  <div className="settings-row-stack settings-card--mt">
                    {discoveredMcps.map((srv) => {
                      const menuOpen = openDiscoveredMenu === srv.key;
                      const importing = importingKey === srv.key;
                      return (
                        <div key={srv.key} className="mcp-row-card">
                          <div className="mcp-row-icon">
                            <IconWrench size={16} />
                          </div>
                          <div className="mcp-row-main">
                            <div className="mcp-row-name">{srv.name}</div>
                            <div className="mcp-row-sub">{srv.sources.join(", ")}</div>
                          </div>
                          <div className="mcp-row-actions">
                            {srv.imported ? (
                              <span className="status-pill ok">
                                {ts("mcp.discovered.alreadyInApp")}
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="btn sm"
                                disabled={importing}
                                onClick={() => void handleImportDiscovered(srv)}
                              >
                                {importing
                                  ? ts("mcp.discovered.importing")
                                  : ts("mcp.discovered.moveToApp")}
                              </button>
                            )}
                            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                className="icon-btn"
                                title={ts("mcp.discovered.moreOptions")}
                                onClick={() => setOpenDiscoveredMenu(menuOpen ? null : srv.key)}
                              >
                                <IconMoreHorizontal size={15} />
                              </button>
                              {menuOpen && (
                                <div className="row-dropdown-menu">
                                  <button
                                    type="button"
                                    className="row-dropdown-item"
                                    onClick={() => openImportAndEditDiscovered(srv)}
                                  >
                                    {ts("mcp.discovered.importAndEdit")}
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Your servers */}
              <div className="settings-card" data-onboarding-anchor="settings-mcp-servers">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{ts("mcp.servers.title")}</span>
                    </div>
                  </div>
                  <div className="settings-card-actions">
                    <button
                      type="button"
                      className="btn-ghost sm cli-refresh-btn"
                      disabled={mcpRefreshing}
                      onClick={async () => {
                        setMcpRefreshing(true);
                        await Promise.all([props.onRefresh(), loadDiscoveredMcps()]);
                        setMcpRefreshing(false);
                        props.onToast(ts("mcp.servers.refreshedToast"));
                      }}
                    >
                      <IconRefresh size={13} />{" "}
                      {mcpRefreshing ? ts("mcp.servers.refreshing") : ts("mcp.servers.refresh")}
                    </button>
                  </div>
                </div>

                <div className="settings-row-stack settings-card--mt">
                  {/* Built-in Hub MCP */}
                  <div className="mcp-row-card builtin">
                    <div className="mcp-row-icon builtin">
                      <IconPlug size={16} />
                    </div>
                    <div className="mcp-row-main">
                      <div className="mcp-row-name-line">
                        <span className="mcp-row-name">haoagent-hub</span>
                        <span className="pill-tag">{ts("mcp.servers.builtinHttp")}</span>
                        <span className="status-pill ok">{ts("mcp.servers.autoInjected")}</span>
                      </div>
                      <div className="mcp-row-sub mono">
                        {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                      </div>
                    </div>
                    <div className="mcp-row-actions">
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setShowHubMcpTools(true)}
                      >
                        {ts("mcp.servers.viewTools")}
                      </button>
                    </div>
                  </div>

                  {/* User custom & imported MCP servers */}
                  {props.mcpServers.map((srv) => (
                    <div key={srv.id} className="mcp-row-card">
                      <div className="mcp-row-icon">
                        <IconWrench size={16} />
                      </div>
                      <div className="mcp-row-main">
                        <div className="mcp-row-name-line">
                          <span className="mcp-row-name">{srv.name}</span>
                          <span className="pill-tag">{srv.transport}</span>
                          {!srv.enabled && (
                            <span className="status-pill muted">{ts("mcp.servers.disabled")}</span>
                          )}
                        </div>
                        <div className="mcp-row-sub mono">
                          {srv.transport === "stdio"
                            ? `${srv.command || ""} ${(srv.args ?? []).join(" ")}`.trim()
                            : srv.url}
                        </div>
                        {srv.description && <div className="mcp-row-desc">{localizeMcpDescription(srv.description)}</div>}
                      </div>

                      <div className="mcp-row-actions">
                        <button
                          type="button"
                          className={`switch-btn ${srv.enabled ? "on" : ""}`}
                          title={
                            srv.enabled
                              ? ts("mcp.servers.clickToDisable")
                              : ts("mcp.servers.clickToEnable")
                          }
                          onClick={async () => {
                            await api.updateMcpServer(srv.id, { enabled: !srv.enabled });
                            await props.onRefresh();
                            props.onToast(
                              srv.enabled
                                ? ts("mcp.servers.disabledToast", { name: srv.name })
                                : ts("mcp.servers.enabledToast", { name: srv.name })
                            );
                          }}
                        >
                          <span className="switch-knob" />
                        </button>
                        <button type="button" className="btn sm" onClick={() => openEditMcp(srv)}>
                          {ts("mcp.servers.edit")}
                        </button>
                        <button
                          type="button"
                          className="btn danger sm"
                          title={ts("mcp.servers.delete")}
                          onClick={async () => {
                            await api.deleteMcpServer(srv.id);
                            await props.onRefresh();
                            await loadDiscoveredMcps();
                            props.onToast(ts("mcp.servers.deletedToast", { name: srv.name }));
                          }}
                        >
                          <IconTrash size={13} />
                        </button>
                      </div>
                    </div>
                  ))}

                  {/* + Add server card button */}
                  <button
                    type="button"
                    className="mcp-add-card-btn"
                    onClick={() => setShowMcpCatalog(true)}
                  >
                    <span className="mcp-add-dashed-box">
                      <IconPlus size={16} />
                    </span>
                    <span className="mcp-add-card-label">{ts("mcp.servers.addServer")}</span>
                  </button>
                </div>
              </div>
              <McpOAuthSection onToast={props.onToast} />
            </div>
          )}
          {props.activeTab === "hooks" && (
            <HooksSettings onToast={props.onToast} />
          )}
          {props.activeTab === "integrations" && (
            <IntegrationsSettings
              preferences={props.systemInfo?.settings.imGateways}
              bots={props.bots}
              channels={props.channels ?? []}
              onSave={updateImGatewayPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "swarm" && (
            <SwarmSettings
              preferences={props.systemInfo?.settings.swarm}
              onSave={updateSwarmPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "rearview" && (
            <RearviewSettings onToast={props.onToast} />
          )}

          {/* ── Tab 3: Bots Settings ── */}
          {props.activeTab === "bots" && (() => {
            const runtimeHealthMap = new Map(props.runtimes.map((r) => [r.type, r]));
            const enabledGlobalMcpCount = props.mcpServers.filter((s) => s.enabled).length;

            if (!selectedBot) {
              return (
                <div className="settings-section bots-settings-section" data-onboarding-anchor="settings-bots">
                  <div className="settings-section-head">
                    <div>
                      <h3>{ts("bots.title")}</h3>
                      <p>{ts("bots.description")}</p>
                    </div>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={props.onOpenCreateBot}
                    >
                      <IconPlus size={13} /> {ts("bots.createBot")}
                    </button>
                  </div>

                  <div className="cli-group-header">
                    <div className="cli-group-title-wrap">
                      <h4>{ts("bots.globalDefaults")}</h4>
                    </div>
                  </div>
                  <div className="bot-ios-card">
                    <InspectorSelectRow
                      icon={
                        <span className="cli-row-icon">
                          <IconShieldSafe size={16} />
                        </span>
                      }
                      label={ts("bots.defaultApprovalLabel")}
                      description={ts("bots.defaultApprovalDesc")}
                      value={globalDefaultApprovalPolicy}
                      displayValue={getApprovalLabel(globalDefaultApprovalPolicy)}
                      options={globalApprovalChoices}
                      popoverTitle={ts("bots.defaultApprovalLabel")}
                      popoverWidth={310}
                      disabled={savingGlobalApproval}
                      onChange={async (val) => {
                        const nextPolicy = val as ApprovalPolicy;
                        setSavingGlobalApproval(true);
                        try {
                          await api.updateSettings({ defaultApprovalPolicy: nextPolicy });
                          await props.onRefresh();
                          props.onToast(
                            ts("bots.defaultApprovalToast", {
                              policy: getApprovalLabel(nextPolicy),
                            })
                          );
                        } catch (err) {
                          props.onToast(err instanceof Error ? err.message : String(err));
                        } finally {
                          setSavingGlobalApproval(false);
                        }
                      }}
                    />
                  </div>

                  <div className="cli-group-header" style={{ marginTop: 24 }}>
                    <div className="cli-group-title-wrap">
                      <h4>{ts("bots.listHeading")}</h4>
                      <span className="cli-count-pill">
                        {ts("bots.count", { count: props.bots.length })}
                      </span>
                    </div>
                  </div>

                  {props.bots.length === 0 ? (
                    <div className="bot-ios-card">
                      <div className="cli-empty-row">{ts("bots.empty")}</div>
                    </div>
                  ) : (
                    <div className="bot-ios-card" data-onboarding-anchor="settings-bots-list">
                      {props.bots.map((b) => {
                        const rtLabel = getRuntimeDisplayName(b.runtimeType);
                        return (
                          <button
                            key={b.id}
                            type="button"
                            className="bot-list-row"
                            onClick={() => setSelectedBotId(b.id)}
                          >
                            <BotAvatar value={b.avatar} size="md" />
                            <div className="bot-list-row-body">
                              <div className="bot-list-row-title">
                                <span className="bot-list-row-name">{b.name}</span>
                                {b.isMaster && (
                                  <span className="pill-tag">{ts("bots.masterBadge")}</span>
                                )}
                                <span className="bot-list-rt-badge">
                                  <RuntimeBrandIcon type={b.runtimeType} size={12} />
                                  <span>{rtLabel}</span>
                                </span>
                                <span className={`status-pill ${b.enabled ? "ok" : "muted"}`}>
                                  {b.enabled ? ts("bots.enabled") : ts("bots.disabled")}
                                </span>
                              </div>
                              <div className="bot-list-row-sub">
                                <span className="mono">@{b.id}</span>
                                {b.role && (
                                  <>
                                    <span>·</span>
                                    <span className="bot-list-role-clip">{b.role}</span>
                                  </>
                                )}
                              </div>
                            </div>
                            <span className="bot-list-row-action">
                              <span>{ts("bots.configure")}</span>
                              <IconChevronRight size={14} className="bot-row-chevron" />
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            }

            const selectedRuntimeHealth = runtimeHealthMap.get(selectedBot.runtimeType);
            const selectedRuntimeModels = selectedRuntimeHealth?.models ?? [];
            const runtimeChoices: InspectorSelectOption[] = [
              "claude-sdk",
              "codex-app",
              "antigravity",
              "opencode",
              "pi",
              "dsh",
              "acp",
              ...(developerMode || selectedBot.runtimeType === "mock" ? ["mock"] : []),
            ].map((rt) => {
              const health = runtimeHealthMap.get(rt as RuntimeType);
              return {
                value: rt,
                label: getRuntimeDisplayName(rt),
                sublabel: localizeRuntimeDescription(rt, health?.description || rt),
                badge: health?.available ? ts("helpers.installed") : ts("helpers.notInstalled"),
                icon: <RuntimeBrandIcon type={rt} size={14} />,
              };
            });

            const defaultRuntimeModel = selectedRuntimeModels.find((m) => m.isDefault);
            const configuredModel = selectedBot.runtimeConfig.model;
            const configuredModelOption = configuredModel
              ? selectedRuntimeModels.find((m) => m.id === configuredModel)
              : undefined;
            const effortState = buildBotReasoningEffortState({
              runtimeType: selectedBot.runtimeType,
              models: selectedRuntimeModels,
              configuredModel,
              configuredEffort: selectedBot.runtimeConfig.reasoningEffort,
            });
            const buildModelUpdatePatch = (rawModel: string) => {
              const nextModel = rawModel.trim() || undefined;
              const prevEffort = selectedBot.runtimeConfig.reasoningEffort;
              const nextEffort = reconcileBotReasoningEffortOnModelChange({
                runtimeType: selectedBot.runtimeType,
                models: selectedRuntimeModels,
                nextModel,
                currentEffort: prevEffort,
              });
              const nextRuntimeConfig = {
                ...selectedBot.runtimeConfig,
                model: nextModel,
                reasoningEffort: nextEffort,
              };
              const baseToast = nextModel
                ? ts("bots.agent.modelSetToast", { model: nextModel })
                : ts("bots.agent.modelResetToast");
              let toast = baseToast;
              if (prevEffort && nextEffort !== prevEffort) {
                if (nextEffort) {
                  const nextModelEfforts = buildBotReasoningEffortState({
                    runtimeType: selectedBot.runtimeType,
                    models: selectedRuntimeModels,
                    configuredModel: nextModel,
                    configuredEffort: nextEffort,
                  }).effortOptions;
                  toast = ts("bots.agent.modelEffortAdaptedToast", {
                    base: baseToast,
                    effort: formatBotReasoningEffortLabel(nextEffort, nextModelEfforts),
                  });
                } else {
                  toast = ts("bots.agent.modelEffortResetToast", { base: baseToast });
                }
              }
              return {
                runtimeConfig: nextRuntimeConfig,
                toast: ts("bots.agent.modelScopeToast", { base: toast }),
              };
            };

            const modelChoices: InspectorSelectOption[] = [
              {
                value: "",
                label: ts("bots.agent.modelCliDefault"),
                sublabel: defaultRuntimeModel
                  ? ts("bots.agent.modelCliDefaultDescCurrent", {
                      model: defaultRuntimeModel.label || defaultRuntimeModel.id,
                    })
                  : ts("bots.agent.modelCliDefaultDesc"),
              },
              ...selectedRuntimeModels.map((m) => ({
                value: m.id,
                label: m.label || m.id,
                sublabel: m.description && m.description !== m.id ? m.description : m.id,
                badge: m.isDefault ? ts("bots.agent.modelDefaultBadge") : undefined,
              })),
            ];

            const approvalUnavailable = {
              "ask-all": getBotApprovalPolicyDisabledReason(selectedBot.runtimeType, "ask-all"),
              "auto-safe": getBotApprovalPolicyDisabledReason(selectedBot.runtimeType, "auto-safe"),
              "full-auto": getBotApprovalPolicyDisabledReason(selectedBot.runtimeType, "full-auto"),
            } as const;
            const approvalUnavailableLabel = (reason: BotApprovalPolicyDisabledReason | undefined) =>
              reason ? ts(`bots.agent.${reason}`) : undefined;
            const approvalChoices: InspectorSelectOption[] = [
              {
                value: "",
                label: ts("helpers.approvalDescriptions.followGlobal"),
                sublabel: ts("helpers.approvalDescriptions.followGlobalSublabel", {
                  policy: getApprovalLabel(globalDefaultApprovalPolicy),
                }),
                icon: <IconSettings size={14} />,
              },
              {
                value: "ask-all",
                label: getApprovalLabel("ask-all"),
                sublabel:
                  approvalUnavailableLabel(approvalUnavailable["ask-all"]) ??
                  ts("helpers.approvalDescriptions.askAllBot"),
                icon: <IconShieldAsk size={14} />,
                disabled: approvalUnavailable["ask-all"] !== undefined,
              },
              {
                value: "auto-safe",
                label: getApprovalLabel("auto-safe"),
                sublabel:
                  approvalUnavailableLabel(approvalUnavailable["auto-safe"]) ??
                  ts("helpers.approvalDescriptions.autoSafeBot"),
                icon: <IconShieldSafe size={14} />,
                disabled: approvalUnavailable["auto-safe"] !== undefined,
              },
              {
                value: "full-auto",
                label: getApprovalLabel("full-auto"),
                sublabel:
                  approvalUnavailableLabel(approvalUnavailable["full-auto"]) ??
                  ts("helpers.approvalDescriptions.fullAutoBot"),
                icon: <IconShieldZap size={14} />,
                disabled: approvalUnavailable["full-auto"] !== undefined,
              },
            ];

            const selectedBotApprovalPolicy = selectedBot.sessionApprovalPolicy
              ? normalizeRuntimeApprovalPolicy(
                  selectedBot.sessionApprovalPolicy,
                  selectedBot.runtimeType
                )
              : "";

            const effectiveWorkspace =
              selectedBot.workspaceRoot ||
              props.systemInfo?.settings.defaultWorkspaceRoot ||
              (props.systemInfo?.botsDir
                ? joinPath(props.systemInfo.botsDir, selectedBot.id, "workspace")
                : "");

            const botSkillsCount = localSkills.filter(
              (s) => s.sourceType !== "bot" || s.botId === selectedBot.id
            ).length;
            const totalConnectors = enabledGlobalMcpCount + (selectedBot.extraMcpServers?.length ?? 0);

            return (
              <div className="settings-section bots-settings-section" data-onboarding-anchor="settings-bots-list">
                {/* Top Breadcrumb Bar: < Bots / {selectedBot.name} */}
                <div className="bot-detail-breadcrumb">
                  <button
                    type="button"
                    className="bot-detail-back-btn"
                    onClick={() => setSelectedBotId("")}
                  >
                    <IconChevronLeft size={15} />
                    <span>{ts("bots.title")}</span>
                  </button>
                  <span className="bot-detail-sep">/</span>
                  <span className="bot-detail-crumb-cur">{selectedBot.name}</span>
                </div>

                {/* Identity Hero Card */}
                <div className="bot-ios-card">
                  <div className="bot-detail-hero-row">
                    <BotAvatar value={selectedBot.avatar} size="md" />
                    <div className="bot-detail-hero-meta">
                      <div className="bot-detail-hero-name">
                        <span>{selectedBot.name}</span>
                        {selectedBot.isMaster && (
                          <span className="pill-tag">{ts("bots.masterBadge")}</span>
                        )}
                      </div>
                      <div className="bot-detail-hero-sub">
                        <span className="mono">@{selectedBot.id}</span>
                        {selectedBot.role && (
                          <>
                            <span>·</span>
                            <span>{selectedBot.role}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setEditingProfile((v) => !v)}
                    >
                      <IconEdit size={13} />
                      <span>
                        {editingProfile ? ts("bots.profile.collapse") : ts("bots.profile.edit")}
                      </span>
                    </button>
                  </div>

                  {editingProfile && (
                    <div className="bot-detail-drawer">
                      <div className="form-row-2">
                        <div className="field">
                          <label>{ts("bots.profile.nameLabel")}</label>
                          <input
                            value={botName}
                            onChange={(e) => setBotName(e.target.value)}
                            placeholder={ts("bots.profile.namePlaceholder")}
                          />
                        </div>
                        <div className="field">
                          <label>{ts("bots.profile.roleLabel")}</label>
                          <input
                            value={botRole}
                            onChange={(e) => setBotRole(e.target.value)}
                            placeholder={ts("bots.profile.rolePlaceholder")}
                          />
                        </div>
                      </div>
                      <AvatarPicker value={botAvatar} onChange={setBotAvatar} />
                      <div className="bot-detail-drawer-actions">
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => {
                            setBotName(selectedBot.name);
                            setBotRole(selectedBot.role);
                            setBotAvatar(selectedBot.avatar);
                            setEditingProfile(false);
                          }}
                        >
                          {ts("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn primary sm"
                          disabled={botSaving}
                          onClick={async () => {
                            await patchSelectedBot(
                              {
                                name: botName.trim() || selectedBot.name,
                                role: botRole.trim() || selectedBot.role,
                                avatar: botAvatar,
                              },
                              ts("bots.profile.updatedToast")
                            );
                            setEditingProfile(false);
                          }}
                        >
                          <IconCheck size={13} /> {ts("bots.profile.save")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Group 1: Agent */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">{ts("bots.agent.heading")}</div>
                  <div className="bot-ios-card">
                    <InspectorSelectRow
                      icon={<IconBot size={15} />}
                      label={ts("bots.agent.runtimeLabel")}
                      value={selectedBot.runtimeType}
                      displayIcon={<RuntimeBrandIcon type={selectedBot.runtimeType} size={14} />}
                      displayValue={getRuntimeDisplayName(selectedBot.runtimeType)}
                      options={runtimeChoices}
                      popoverTitle={ts("bots.agent.runtimePopoverTitle")}
                      popoverWidth={300}
                      disabled={botSaving}
                      onChange={(val) => {
                        const nextRuntime = val as RuntimeType;
                        if (nextRuntime === selectedBot.runtimeType) return;
                        const nextRuntimeConfig = { ...selectedBot.runtimeConfig };
                        delete nextRuntimeConfig.model;
                        delete nextRuntimeConfig.reasoningEffort;
                        setBotModel("");
                        setEditingModel(false);
                        void patchSelectedBot(
                          { runtimeType: nextRuntime, runtimeConfig: nextRuntimeConfig },
                          ts("bots.agent.runtimeSwitchedToast", {
                            name: getRuntimeDisplayName(nextRuntime),
                          })
                        );
                      }}
                    />

                    {selectedRuntimeModels.length > 0 && !editingModel ? (
                      <InspectorSelectRow
                        icon={<IconSparkles size={15} />}
                        label={ts("bots.agent.modelLabel")}
                        value={configuredModel ?? ""}
                        displayValue={
                          configuredModelOption?.label ||
                          (configuredModel
                            ? ts("bots.agent.modelUnavailableTag", { model: configuredModel })
                            : defaultRuntimeModel?.label ||
                              defaultRuntimeModel?.id ||
                              ts("bots.agent.modelCliDefault"))
                        }
                        options={modelChoices}
                        popoverTitle={ts("bots.agent.modelPopoverTitle")}
                        popoverWidth={300}
                        searchable={selectedRuntimeModels.length >= 6}
                        searchPlaceholder={ts("bots.agent.modelSearchPlaceholder")}
                        disabled={botSaving}
                        footerAction={{
                          label: ts("bots.agent.modelManualInput"),
                          onClick: () => setEditingModel(true),
                        }}
                        onChange={(val) => {
                          const { runtimeConfig, toast } = buildModelUpdatePatch(val);
                          void patchSelectedBot({ runtimeConfig }, toast);
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="bot-ios-row"
                        onClick={() => setEditingModel((v) => !v)}
                      >
                        <span className="bot-ios-row-icon">
                          <IconSparkles size={15} />
                        </span>
                        <span className="bot-ios-row-label">{ts("bots.agent.modelLabel")}</span>
                        <span className="bot-ios-row-val mono">
                          {selectedBot.runtimeConfig.model || ts("bots.agent.modelCliDefault")}
                        </span>
                        <IconChevronRight size={14} className="bot-row-chevron" />
                      </button>
                    )}

                    {editingModel && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">{ts("bots.agent.modelDrawerLabel")}</div>
                        <div className="override-row" style={{ marginTop: 6 }}>
                          <input
                            value={botModel}
                            onChange={(e) => setBotModel(e.target.value)}
                            placeholder={ts("bots.agent.modelPlaceholder")}
                          />
                          <button
                            type="button"
                            className="btn primary sm"
                            disabled={botSaving}
                            onClick={async () => {
                              const { runtimeConfig, toast } = buildModelUpdatePatch(botModel);
                              await patchSelectedBot({ runtimeConfig }, toast);
                              setEditingModel(false);
                            }}
                          >
                            {ts("common.save")}
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => {
                              setBotModel(selectedBot.runtimeConfig.model ?? "");
                              setEditingModel(false);
                            }}
                          >
                            {ts("common.cancel")}
                          </button>
                        </div>
                      </div>
                    )}

                    <InspectorSelectRow
                      icon={<IconBrain size={15} />}
                      label={ts("bots.agent.effortLabel")}
                      value={effortState.configuredEffort ?? ""}
                      displayValue={effortState.displayValue}
                      options={effortState.selectOptions}
                      popoverTitle={ts("bots.agent.effortPopoverTitle")}
                      popoverWidth={300}
                      disabled={botSaving || effortState.disabled}
                      onChange={(val) => {
                        const nextEffort = val.trim() || undefined;
                        void patchSelectedBot(
                          {
                            runtimeConfig: {
                              ...selectedBot.runtimeConfig,
                              reasoningEffort: nextEffort,
                            },
                          },
                          nextEffort
                            ? ts("bots.agent.effortSetToast", {
                                effort: formatBotReasoningEffortLabel(
                                  nextEffort,
                                  effortState.effortOptions
                                ),
                              })
                            : ts("bots.agent.effortResetToast")
                        );
                      }}
                    />

                    <InspectorSelectRow
                      icon={<IconShieldSafe size={15} />}
                      label={ts("bots.agent.approvalLabel")}
                      value={selectedBotApprovalPolicy}
                      displayValue={
                        selectedBotApprovalPolicy
                          ? getApprovalLabel(selectedBotApprovalPolicy)
                          : ts("bots.agent.approvalFollowGlobalDisplay", {
                              policy: getApprovalLabel(globalDefaultApprovalPolicy),
                            })
                      }
                      options={approvalChoices}
                      popoverTitle={ts("bots.agent.approvalPopoverTitle")}
                      popoverWidth={310}
                      disabled={botSaving}
                      onChange={(val) => {
                        if (!val) {
                          void patchSelectedBot(
                            { sessionApprovalPolicy: null },
                            ts("bots.agent.approvalFollowGlobalToast", {
                              policy: getApprovalLabel(globalDefaultApprovalPolicy),
                            })
                          );
                          return;
                        }
                        const next = val as ApprovalPolicy;
                        void patchSelectedBot(
                          { sessionApprovalPolicy: next, approvalPolicy: next },
                          ts("bots.agent.approvalSetToast", { policy: getApprovalLabel(next) })
                        );
                      }}
                    />

                    <div className="bot-ios-row static">
                      <span className="bot-ios-row-icon">
                        <IconTerminal size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.agent.computerLabel")}</span>
                      <span className="bot-ios-row-val">
                        {formatPlatformHost(props.systemInfo?.platform, tsAny)}
                      </span>
                    </div>

                    <div className="bot-ios-row static">
                      <span className="bot-ios-row-icon">
                        <IconCheck size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.agent.setMasterLabel")}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={selectedBot.isMaster}
                        aria-label={ts("bots.agent.setMasterLabel")}
                        disabled={botSaving}
                        className={`switch-btn ${selectedBot.isMaster ? "on" : ""}`}
                        onClick={() =>
                          void patchSelectedBot(
                            { isMaster: !selectedBot.isMaster },
                            !selectedBot.isMaster
                              ? ts("bots.agent.masterSetToast")
                              : ts("bots.agent.masterUnsetToast")
                          )
                        }
                      >
                        <span className="switch-knob" />
                      </button>
                    </div>

                    <div className="bot-ios-row static multiline">
                      <span className="bot-ios-row-icon">
                        <IconSearch size={15} />
                      </span>
                      <div className="bot-ios-row-text">
                        <span className="bot-ios-row-label">
                          {ts("bots.agent.crossBotSearchLabel")}
                        </span>
                        <span className="bot-ios-row-desc">
                          {selectedBot.isMaster
                            ? ts("bots.agent.crossBotSearchMasterDesc")
                            : ts("bots.agent.crossBotSearchDesc")}
                        </span>
                      </div>
                      {selectedBot.isMaster ? (
                        <span className="pill-tag">
                          {ts("bots.agent.crossBotSearchMasterBadge")}
                        </span>
                      ) : (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(selectedBot.allowCrossBotSearch)}
                          aria-label={ts("bots.agent.crossBotSearchAria")}
                          disabled={botSaving}
                          className={`switch-btn ${selectedBot.allowCrossBotSearch ? "on" : ""}`}
                          onClick={() =>
                            void patchSelectedBot(
                              { allowCrossBotSearch: !selectedBot.allowCrossBotSearch },
                              !selectedBot.allowCrossBotSearch
                                ? ts("bots.agent.crossBotSearchEnabledToast")
                                : ts("bots.agent.crossBotSearchDisabledToast")
                            )
                          }
                        >
                          <span className="switch-knob" />
                        </button>
                      )}
                    </div>

                    <div className="bot-ios-row static">
                      <span className="bot-ios-row-icon">
                        <IconPulse size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.agent.enabledLabel")}</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={selectedBot.enabled}
                        aria-label={ts("bots.agent.enabledAria")}
                        disabled={botSaving}
                        className={`switch-btn ${selectedBot.enabled ? "on" : ""}`}
                        onClick={() =>
                          void patchSelectedBot(
                            { enabled: !selectedBot.enabled },
                            selectedBot.enabled
                              ? ts("bots.agent.disabledToast")
                              : ts("bots.agent.enabledToast")
                          )
                        }
                      >
                        <span className="switch-knob" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Group 2: Workspace (Project) */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">{ts("bots.workspace.heading")}</div>
                  <div className="bot-ios-card">
                    <button
                      type="button"
                      className="bot-ios-row multiline"
                      onClick={() => setEditingWorkspace((v) => !v)}
                    >
                      <span className="bot-ios-row-icon">
                        <IconFolder size={15} />
                      </span>
                      <span className="bot-ios-row-text">
                        <span className="bot-ios-row-label">
                          {ts("bots.workspace.bindLabel")}
                        </span>
                        <span className="bot-ios-row-desc">
                          {ts("bots.workspace.bindDesc")}
                        </span>
                      </span>
                      <span
                        className="bot-ios-pill-val mono"
                        title={effectiveWorkspace || ts("helpers.defaultWorkspace")}
                      >
                        {selectedBot.workspaceRoot
                          ? compactPathLabel(
                              selectedBot.workspaceRoot,
                              ts("helpers.defaultWorkspace")
                            )
                          : ts("helpers.defaultWorkspaceShort")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {editingWorkspace && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">
                          {ts("bots.workspace.drawerLabel")}
                        </div>
                        <div className="override-row" style={{ marginTop: 6 }}>
                          <input
                            value={botWorkspace}
                            onChange={(e) => setBotWorkspace(e.target.value)}
                            placeholder={
                              effectiveWorkspace || ts("bots.workspace.placeholderExample")
                            }
                          />
                          <button
                            type="button"
                            className="btn primary sm"
                            disabled={botSaving}
                            onClick={async () => {
                              setBotSaving(true);
                              try {
                                const res = await api.updateBotWorkspace(selectedBot.id, {
                                  workspaceRoot: botWorkspace.trim(),
                                  migrateFiles: migrateWorkspaceFiles,
                                  resetActiveSession: resetSessionOnWorkspaceChange,
                                });
                                await props.onRefresh();
                                const details: string[] = [];
                                if (res.migration) {
                                  const skipPart =
                                    res.migration.skipped > 0
                                      ? ts("bots.workspace.migrationSkipped", {
                                          count: res.migration.skipped,
                                        })
                                      : "";
                                  details.push(
                                    ts("bots.workspace.migrationCopied", {
                                      count: res.migration.copied,
                                      skip: skipPart,
                                    })
                                  );
                                }
                                if (res.sessionReset) {
                                  details.push(ts("bots.workspace.sessionReset"));
                                }
                                const baseMsg = botWorkspace.trim()
                                  ? ts("bots.workspace.boundToast")
                                  : ts("bots.workspace.resetToast");
                                props.onToast(
                                  details.length > 0
                                    ? `${baseMsg}（${details.join("；")}）`
                                    : baseMsg
                                );
                                setEditingWorkspace(false);
                                setMigrateWorkspaceFiles(false);
                              } catch (err) {
                                props.onToast(
                                  err instanceof Error
                                    ? err.message
                                    : ts("bots.workspace.saveFailed")
                                );
                              } finally {
                                setBotSaving(false);
                              }
                            }}
                          >
                            {botSaving ? ts("bots.workspace.processing") : ts("common.save")}
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            disabled={botSaving}
                            onClick={() => {
                              setBotWorkspace(selectedBot.workspaceRoot);
                              setMigrateWorkspaceFiles(false);
                              setEditingWorkspace(false);
                            }}
                          >
                            {ts("common.cancel")}
                          </button>
                        </div>

                        <div className="bot-ws-options">
                          <label className="bot-ws-check-row">
                            <input
                              type="checkbox"
                              checked={migrateWorkspaceFiles}
                              onChange={(e) => setMigrateWorkspaceFiles(e.target.checked)}
                            />
                            <span className="bot-ws-check-body">
                              <span className="bot-ws-check-title">
                                {ts("bots.workspace.migrateTitle")}
                              </span>
                              <span className="bot-ws-check-hint">
                                {ts("bots.workspace.migrateHint")}
                              </span>
                            </span>
                          </label>

                          <label className="bot-ws-check-row">
                            <input
                              type="checkbox"
                              checked={resetSessionOnWorkspaceChange}
                              onChange={(e) => setResetSessionOnWorkspaceChange(e.target.checked)}
                            />
                            <span className="bot-ws-check-body">
                              <span className="bot-ws-check-title">
                                {ts("bots.workspace.resetSessionTitle")}
                              </span>
                            </span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Group 3: Schedules & Automations */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">{ts("bots.schedule.heading")}</div>
                  <div className="bot-ios-card">
                    {botAutomations.map((auto) => (
                      <div key={auto.id} className="bot-ios-row static multiline">
                        <span className="bot-ios-row-icon">
                          <IconClock size={15} />
                        </span>
                        <span className="bot-ios-row-text">
                          <span className="bot-ios-row-label">{auto.name}</span>
                          <span className="bot-ios-row-desc mono">
                            {formatAutomationSchedule(auto, tsAny)}
                            {auto.nextRunAt
                              ? ts("bots.schedule.nextRun", {
                                  time: new Date(auto.nextRunAt).toLocaleString(i18n.language),
                                })
                              : ""}
                          </span>
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={auto.enabled}
                          aria-label={ts("bots.schedule.toggleAria", { name: auto.name })}
                          className={`switch-btn ${auto.enabled ? "on" : ""}`}
                          onClick={async () => {
                            try {
                              const { automation } = await api.updateAutomation(auto.id, {
                                enabled: !auto.enabled,
                              });
                              setBotAutomations((prev) =>
                                prev.map((item) => (item.id === auto.id ? automation : item))
                              );
                              props.onToast(
                                automation.enabled
                                  ? ts("bots.schedule.enabledToast", { name: auto.name })
                                  : ts("bots.schedule.pausedToast", { name: auto.name })
                              );
                            } catch (err) {
                              props.onToast(
                                err instanceof Error
                                  ? err.message
                                  : ts("bots.schedule.updateFailed")
                              );
                            }
                          }}
                        >
                          <span className="switch-knob" />
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => props.onOpenAutomations?.()}
                    >
                      <span className="bot-ios-row-icon">
                        <IconZap size={15} />
                      </span>
                      <span className="bot-ios-row-label">
                        {botAutomations.length > 0
                          ? ts("bots.schedule.manageAll")
                          : ts("bots.schedule.emptyLabel")}
                      </span>
                      <span className="bot-ios-row-val">
                        {botAutomations.length > 0
                          ? ts("bots.schedule.enabledSummary", {
                              enabled: botAutomations.filter((a) => a.enabled).length,
                              total: botAutomations.length,
                            })
                          : ts("bots.schedule.notConfigured")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>
                  </div>
                </div>

                {/* Group 4: Soul & Memory */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">{ts("bots.soul.heading")}</div>
                  <div className="bot-ios-card">
                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => setEditingSoul((v) => !v)}
                    >
                      <span className="bot-ios-row-icon">
                        <IconSmile size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.soul.soulLabel")}</span>
                      <span className="bot-ios-row-val mono">SOUL.md</span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {editingSoul && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">{ts("bots.soul.drawerLabel")}</div>
                        <textarea
                          className="bot-soul-textarea"
                          rows={6}
                          value={botPersona}
                          onChange={(e) => setBotPersona(e.target.value)}
                        />
                        <div className="bot-detail-drawer-actions">
                          <button
                            type="button"
                            className="btn-link"
                            onClick={() =>
                              void copyText(selectedBot.personaPath, ts("bots.soul.pathCopiedToast"))
                            }
                          >
                            {ts("bots.soul.copyPath")}
                          </button>
                          <div style={{ display: "flex", gap: 8 }}>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => {
                                setBotPersona(selectedBot.persona);
                                setEditingSoul(false);
                              }}
                            >
                              {ts("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="btn primary sm"
                              disabled={botSaving}
                              onClick={async () => {
                                await patchSelectedBot(
                                  { persona: botPersona },
                                  ts("bots.soul.savedToast")
                                );
                                setEditingSoul(false);
                              }}
                            >
                              <IconCheck size={13} /> {ts("bots.soul.save")}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => setShowMemoryPreview((v) => !v)}
                    >
                      <span className="bot-ios-row-icon">
                        <IconBrain size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.soul.memoryLabel")}</span>
                      <span className="bot-ios-row-val">
                        {botMemories.length > 0
                          ? ts("bots.soul.memoryCount", { count: botMemories.length })
                          : ts("bots.soul.memoryManaged")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {showMemoryPreview && (
                      <div className="bot-detail-drawer">
                        <div className="path-row" style={{ marginBottom: 8 }}>
                          <span className="path-label">{ts("bots.soul.storageEngine")}</span>
                          <code className="path-val">{ts("bots.soul.storageEngineVal")}</code>
                        </div>
                        {botMemories.length === 0 ? (
                          <div className="bot-memory-empty">{ts("bots.soul.memoryEmpty")}</div>
                        ) : (
                          <div className="bot-memory-list">
                            {botMemories.slice(0, 6).map((item) => (
                              <div key={item.id} className="bot-memory-item">
                                <span className="pill-tag">{item.category}</span>
                                <span className="bot-memory-text">{item.content}</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Group 5: Permissions & Extensions */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">{ts("bots.access.heading")}</div>
                  <div className="bot-ios-card">
                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => props.onTabChange("mcp")}
                    >
                      <span className="bot-ios-row-icon">
                        <IconPlug size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.access.connectorsLabel")}</span>
                      <span className="bot-ios-row-val">
                        {totalConnectors > 0 ? `${totalConnectors}` : ts("bots.access.none")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => props.onOpenSkills?.()}
                    >
                      <span className="bot-ios-row-icon">
                        <IconWrench size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.access.skillsLabel")}</span>
                      <span className="bot-ios-row-val">
                        {botSkillsCount > 0 ? `${botSkillsCount}` : ts("bots.access.none")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => setShowLocalPaths((v) => !v)}
                    >
                      <span className="bot-ios-row-icon">
                        <IconFolder size={15} />
                      </span>
                      <span className="bot-ios-row-label">{ts("bots.access.localPathsLabel")}</span>
                      <span className="bot-ios-row-val">
                        {showLocalPaths ? ts("bots.access.hide") : ts("bots.access.view")}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {showLocalPaths && (
                      <div className="bot-detail-drawer">
                        <div className="bot-paths-box" style={{ marginTop: 0 }}>
                          <div className="path-row">
                            <span className="path-label">{ts("bots.access.personaFile")}</span>
                            <code className="path-val">{selectedBot.personaPath}</code>
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() =>
                                void copyText(
                                  selectedBot.personaPath,
                                  ts("bots.access.personaPathCopied")
                                )
                              }
                            >
                              {ts("bots.access.copy")}
                            </button>
                          </div>
                          <div className="path-row">
                            <span className="path-label">{ts("bots.access.memoryFile")}</span>
                            <code className="path-val">{selectedBot.memoryPath}</code>
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() =>
                                void copyText(
                                  selectedBot.memoryPath,
                                  ts("bots.access.memoryPathCopied")
                                )
                              }
                            >
                              {ts("bots.access.copy")}
                            </button>
                          </div>
                          <div className="path-row">
                            <span className="path-label">
                              {ts("bots.access.effectiveWorkspace")}
                            </span>
                            <code className="path-val">
                              {effectiveWorkspace || ts("helpers.defaultWorkspace")}
                            </code>
                            {effectiveWorkspace && (
                              <button
                                type="button"
                                className="btn-link"
                                onClick={() =>
                                  void copyText(
                                    effectiveWorkspace,
                                    ts("bots.access.workspacePathCopied")
                                  )
                                }
                              >
                                {ts("bots.access.copy")}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Bottom Danger Action */}
                <div className="bot-detail-danger-zone">
                  {!confirmDeleteBot ? (
                    <button
                      type="button"
                      className="bot-detail-delete-btn"
                      disabled={botSaving}
                      onClick={() => setConfirmDeleteBot(true)}
                    >
                      <IconTrash size={15} />
                      <span>{ts("bots.danger.deleteButton")}</span>
                    </button>
                  ) : (
                    <div className="bot-delete-confirm-bar">
                      <span className="bot-delete-confirm-text">
                        {ts("bots.danger.confirmText", { name: selectedBot.name })}
                      </span>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={botSaving}
                          onClick={() => setConfirmDeleteBot(false)}
                        >
                          {ts("common.cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn danger sm"
                          disabled={botSaving}
                          onClick={async () => {
                            setBotSaving(true);
                            try {
                              const id = selectedBot.id;
                              const name = selectedBot.name;
                              await api.deleteBot(id);
                              setSelectedBotId("");
                              props.onBotDeleted(id);
                              await props.onRefresh();
                              props.onToast(ts("bots.danger.deletedToast", { name }));
                            } finally {
                              setBotSaving(false);
                              setConfirmDeleteBot(false);
                            }
                          }}
                        >
                          {ts("bots.danger.confirmDelete")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* ── Tab 4: Notifications ── */}
          {props.activeTab === "notifications" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>{ts("notifications.title")}</h3>
                  <p>{ts("notifications.description")}</p>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    if (!isDesktopNotifyAvailable() && getBrowserNotificationPermission() === "default") {
                      const next = await requestBrowserPermission();
                      setBrowserPerm(next);
                    }
                    const ok = await showSystemNotification({
                      id: `test_${Date.now()}`,
                      title: ts("notifications.testTitle"),
                      body: ts("notifications.testBody"),
                      silent: !notifPrefs.sound,
                    });
                    if (ok) {
                      props.onToast(ts("notifications.testSent"));
                    } else {
                      props.onToast(
                        isDesktopNotifyAvailable()
                          ? ts("notifications.testDesktopUnavailable")
                          : ts("notifications.testBrowserUnavailable")
                      );
                    }
                  }}
                >
                  {ts("notifications.sendTest")}
                </button>
              </div>

              <div className="settings-card">
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  {ts("notifications.policyTitle")}
                </div>

                <div className="notif-setting-list">
                  <div className="notif-setting-row">
                    <div className="notif-setting-copy">
                      <div className="notif-setting-label">
                        {ts("notifications.systemEnabledLabel")}
                      </div>
                      <div className="notif-setting-desc">
                        {ts("notifications.systemEnabledDesc")}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={notifPrefs.systemEnabled}
                      className={`ins-switch ${notifPrefs.systemEnabled ? "on" : ""}`}
                      disabled={savingNotif}
                      onClick={() =>
                        void updateNotificationPrefs({ systemEnabled: !notifPrefs.systemEnabled })
                      }
                    >
                      <span className="ins-switch-thumb" />
                    </button>
                  </div>

                  <div className="notif-setting-row">
                    <div className="notif-setting-copy">
                      <div className="notif-setting-label">{ts("notifications.soundLabel")}</div>
                      <div className="notif-setting-desc">{ts("notifications.soundDesc")}</div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={notifPrefs.sound}
                      className={`ins-switch ${notifPrefs.sound ? "on" : ""}`}
                      disabled={savingNotif}
                      onClick={() => void updateNotificationPrefs({ sound: !notifPrefs.sound })}
                    >
                      <span className="ins-switch-thumb" />
                    </button>
                  </div>

                  <div className="notif-setting-row">
                    <div className="notif-setting-copy">
                      <div className="notif-setting-label">
                        {ts("notifications.onlyWhenUnfocusedLabel")}
                      </div>
                      <div className="notif-setting-desc">
                        {ts("notifications.onlyWhenUnfocusedDesc")}
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={notifPrefs.onlyWhenUnfocused}
                      className={`ins-switch ${notifPrefs.onlyWhenUnfocused ? "on" : ""}`}
                      disabled={savingNotif}
                      onClick={() =>
                        void updateNotificationPrefs({
                          onlyWhenUnfocused: !notifPrefs.onlyWhenUnfocused,
                        })
                      }
                    >
                      <span className="ins-switch-thumb" />
                    </button>
                  </div>

                  <div className="notif-setting-row">
                    <div className="notif-setting-copy">
                      <div className="notif-setting-label">
                        {ts("notifications.minDurationLabel")}
                      </div>
                      <div className="notif-setting-desc">
                        {ts("notifications.minDurationDesc")}
                      </div>
                    </div>
                    <div className="notif-duration-control">
                      <input
                        type="number"
                        min={0}
                        max={3600}
                        className="notif-duration-input"
                        value={minDurationDraft}
                        onChange={(e) => setMinDurationDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn sm"
                        disabled={savingNotif}
                        onClick={() => {
                          const parsed = Number(minDurationDraft);
                          const nextVal = Number.isFinite(parsed)
                            ? Math.max(0, Math.min(3600, Math.round(parsed)))
                            : notifPrefs.completionMinDurationSec;
                          setMinDurationDraft(String(nextVal));
                          void updateNotificationPrefs(
                            { completionMinDurationSec: nextVal },
                            ts("notifications.minDurationSaved")
                          );
                        }}
                      >
                        {ts("common.save")}
                      </button>
                    </div>
                  </div>

                  {!isDesktopNotifyAvailable() && (
                    <div className="notif-setting-row">
                      <div className="notif-setting-copy">
                        <div className="notif-setting-label">
                          {ts("notifications.browserPermLabel")}
                        </div>
                        <div className="notif-setting-desc">
                          {ts("notifications.browserPermStatus")}
                          {browserPerm === "granted"
                            ? ts("notifications.browserPermGranted")
                            : browserPerm === "denied"
                              ? ts("notifications.browserPermDenied")
                              : browserPerm === "default"
                                ? ts("notifications.browserPermDefault")
                                : ts("notifications.browserPermUnsupported")}
                        </div>
                      </div>
                      {browserPerm !== "granted" && browserPerm !== "unsupported" && (
                        <button
                          type="button"
                          className="btn primary sm"
                          onClick={async () => {
                            const next = await requestBrowserPermission();
                            setBrowserPerm(next);
                            if (next === "granted") {
                              props.onToast(ts("notifications.browserPermGrantedToast"));
                            }
                          }}
                        >
                          {ts("notifications.browserPermGrantBtn")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  {ts("notifications.eventsTitle")}
                </div>
                <table className="notif-matrix-table">
                  <thead>
                    <tr>
                      <th>{ts("notifications.colEvent")}</th>
                      <th>{ts("notifications.colInApp")}</th>
                      <th>{ts("notifications.colSystem")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {NOTIFICATION_KINDS.map((kind) => {
                      const meta = NOTIFICATION_KIND_META[kind];
                      const kindLabel = ts(`notifications.kinds.${kind}.label`);
                      const kindDesc = ts(`notifications.kinds.${kind}.desc`);
                      const pref = notifPrefs.kinds[kind];
                      const inAppChecked = meta.lockInApp ? true : pref.inApp;
                      return (
                        <tr key={kind}>
                          <td>
                            <div className="notif-matrix-label">{kindLabel}</div>
                            <div className="notif-matrix-desc">{kindDesc}</div>
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={inAppChecked}
                              disabled={Boolean(meta.lockInApp) || savingNotif}
                              aria-label={ts("notifications.inAppAria", { label: kindLabel })}
                              onChange={(e) =>
                                void updateNotificationPrefs({
                                  kinds: { [kind]: { inApp: e.target.checked } },
                                })
                              }
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={pref.system}
                              disabled={!notifPrefs.systemEnabled || savingNotif}
                              aria-label={ts("notifications.systemAria", { label: kindLabel })}
                              onChange={(e) =>
                                void updateNotificationPrefs({
                                  kinds: { [kind]: { system: e.target.checked } },
                                })
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  {ts("notifications.mutedTitle", { count: notifPrefs.mutedChannelIds.length })}
                </div>
                {notifPrefs.mutedChannelIds.length === 0 ? (
                  <p className="settings-card-desc">{ts("notifications.mutedEmpty")}</p>
                ) : (
                  <div className="notif-muted-list">
                    {notifPrefs.mutedChannelIds.map((channelId) => (
                      <div key={channelId} className="notif-muted-row">
                        <span className="notif-muted-name">
                          {resolveMutedChannelLabel(channelId)}
                        </span>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={savingNotif}
                          onClick={() =>
                            void updateNotificationPrefs(
                              {
                                mutedChannelIds: notifPrefs.mutedChannelIds.filter(
                                  (id) => id !== channelId
                                ),
                              },
                              ts("notifications.unmutedToast")
                            )
                          }
                        >
                          {ts("notifications.unmute")}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── New settings tabs: shortcuts / git / terminal / browser ── */}
          {props.activeTab === "shortcuts" && (
            <ShortcutsSettings
              preferences={shortcutPrefs}
              onSave={updateShortcutPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "editor" && (
            <EditorSettings
              value={props.systemInfo?.settings.editor}
              onSave={async (patch) => {
                await api.updateSettings({ editor: patch });
                await props.onRefresh();
              }}
            />
          )}
          {props.activeTab === "git" && (
            <GitSettings
              preferences={gitPrefs}
              onSave={updateGitPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "terminal" && (
            <TerminalSettingsPanel
              preferences={terminalSettingsPrefs}
              onSave={updateTerminalSettingsPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "browser" && (
            <BrowserSettings
              preferences={browserSettingsPrefs}
              onSave={updateBrowserSettingsPrefs}
              onToast={props.onToast}
            />
          )}
          {props.activeTab === "appearance" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>{t("settings.appearance.title")}</h3>
                  <p>{t("settings.appearance.description")}</p>
                </div>
              </div>

              <ThemeAccentSettings />

              <LanguageSettings
                agentLanguage={agentLanguage}
                savingAgentLanguage={savingAgentLang}
                onChangeAgentLanguage={updateAgentLanguage}
              />

              <StartupAnimationSettings
                systemInfo={props.systemInfo}
                onRefresh={props.onRefresh}
                onToast={props.onToast}
                onPreview={props.onPreviewStartup}
              />

              <div className="cli-group-header" style={{ marginTop: 24 }}>
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.chat.sectionTitle")}</h4>
                  <span className="status-pill muted">{t("settings.appearance.chat.badge")}</span>
                </div>
              </div>

              <div className="settings-card">
                <div className="bgfx-setting-stack" style={{ marginTop: 0 }}>
                  <div className="bgfx-setting-row" style={{ paddingTop: 0, borderTop: "none" }}>
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.fontLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.fontDesc")}
                      </div>
                    </div>
                    <div className="chat-font-select">
                      <InspectorCompactSelect
                        ariaLabel={t("settings.appearance.chat.fontAria")}
                        popoverTitle={t("settings.appearance.chat.fontPopoverTitle")}
                        value={selectedFontValue}
                        options={fontOptions}
                        onChange={(value) => {
                          if (value === CUSTOM_FONT_VALUE) {
                            setCustomFontMode(true);
                            return;
                          }
                          setCustomFontMode(false);
                          updateChatAppearance({ fontFamily: value });
                        }}
                      />
                    </div>
                  </div>

                  {(customFontMode || isCustomFont) && (
                    <div className="bgfx-setting-row">
                      <div className="bgfx-setting-copy">
                        <div className="bgfx-setting-label">{t("settings.appearance.chat.customFontLabel")}</div>
                        <div className="bgfx-setting-desc">
                          {t("settings.appearance.chat.customFontDesc")}
                        </div>
                      </div>
                      <div className="bgfx-text-row" style={{ width: 260 }}>
                        <input
                          className="field-input-inline"
                          type="text"
                          maxLength={64}
                          placeholder={t("settings.appearance.chat.customFontPlaceholder")}
                          aria-label={t("settings.appearance.chat.customFontLabel")}
                          value={fontNameDraft}
                          onChange={(e) => setFontNameDraft(e.target.value)}
                          onBlur={() => {
                            const next = normalizeFontName(fontNameDraft);
                            setFontNameDraft(next);
                            if (next !== chatAppearance.fontFamily) updateChatAppearance({ fontFamily: next });
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") e.currentTarget.blur();
                          }}
                        />
                      </div>
                    </div>
                  )}

                  <div className="chat-font-preview-block">
                    <div className="bgfx-setting-label">{t("settings.appearance.chat.fontPreviewLabel")}</div>
                    <div
                      className="chat-font-preview"
                      style={{
                        fontFamily: normalizeFontName(fontNameDraft) ? resolveUiFont(fontNameDraft) : "var(--ct-font-serif)",
                        fontSize: `${chatAppearance.fontSize}px`,
                        lineHeight: chatAppearance.lineHeight,
                      }}
                    >
                      {t("settings.appearance.chat.fontPreviewLine1")}
                      <br />
                      {t("settings.appearance.chat.fontPreviewLine2")}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.fontSizeLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.fontSizeDesc", { size: DEFAULT_CHAT_APPEARANCE.fontSize })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.fontSize}
                      min={CHAT_FONT_SIZE_MIN}
                      max={CHAT_FONT_SIZE_MAX}
                      step={0.5}
                      ariaLabel={t("settings.appearance.chat.fontSizeLabel")}
                      unit="px"
                      onCommit={(fontSize) => updateChatAppearance({ fontSize })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.codeFontSizeLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.codeFontSizeDesc", { size: DEFAULT_CHAT_APPEARANCE.codeFontSize })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.codeFontSize}
                      min={CHAT_CODE_FONT_SIZE_MIN}
                      max={CHAT_CODE_FONT_SIZE_MAX}
                      step={0.5}
                      ariaLabel={t("settings.appearance.chat.codeFontSizeLabel")}
                      unit="px"
                      onCommit={(codeFontSize) => updateChatAppearance({ codeFontSize })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.lineHeightLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.lineHeightDesc", { value: DEFAULT_CHAT_APPEARANCE.lineHeight })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.lineHeight}
                      min={CHAT_LINE_HEIGHT_MIN}
                      max={CHAT_LINE_HEIGHT_MAX}
                      step={0.05}
                      ariaLabel={t("settings.appearance.chat.lineHeightLabel")}
                      onCommit={(lineHeight) => updateChatAppearance({ lineHeight })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.widthLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.widthDesc")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.chat.widthLabel")}>
                      {CHAT_READING_WIDTH_OPTIONS.map((opt) => {
                        // A dragged custom px width overrides the preset, so no
                        // preset is actively applied until it is cleared.
                        const active = chatAppearance.readingWidth === opt.value && chatAppearance.readingWidthPx == null;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateChatAppearance({ readingWidth: opt.value as ChatReadingWidth, readingWidthPx: null })}
                          >
                            {t(`settings.appearance.chat.widths.${opt.value}`, opt.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.resetLabel")}</div>
                      <div className="bgfx-setting-desc">{t("settings.appearance.chat.resetDesc")}</div>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={isDefaultChatAppearance(chatAppearance)}
                      onClick={() => {
                        resetChatAppearance();
                        setFontNameDraft(DEFAULT_CHAT_APPEARANCE.fontFamily);
                        setCustomFontMode(false);
                      }}
                    >
                      {t("actions.reset")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="cli-group-header" style={{ marginTop: 24 }}>
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.bgfx.sectionTitle")}</h4>
                  <span className={`status-pill ${bgfxPrefs.enabled ? "ok" : "muted"}`}>
                    {bgfxPrefs.enabled ? t("status.enabled") : t("status.disabled")}
                  </span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.bgfx.enableTitle")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.bgfx.enableDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${bgfxPrefs.enabled ? "on" : ""}`}
                    onClick={() => updateBgFxPrefs({ enabled: !bgfxPrefs.enabled })}
                    aria-label={t("settings.appearance.bgfx.enableTitle")}
                    aria-pressed={bgfxPrefs.enabled}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>

                {prefersReducedMotion && (
                  <p className="bgfx-reduced-note">
                    {t("settings.appearance.bgfx.reducedNote")}
                  </p>
                )}

                <div className="bgfx-setting-stack">
                  <div ref={bgfxPreviewRef} className="bgfx-preview">
                    <BackgroundFxLayer
                      prefs={{ ...bgfxPrefs, enabled: true, dimReadingColumn: false }}
                      stageRef={bgfxPreviewRef}
                      variant="preview"
                    />
                  </div>

                  <div className="bgfx-setting-block">
                    <div className="bgfx-setting-label">{t("settings.appearance.bgfx.modeLabel")}</div>
                    <div className="bgfx-mode-grid">
                      {BGFX_MODE_OPTIONS.map((mode) => {
                        const active = bgfxPrefs.mode === mode;
                        return (
                          <button
                            key={mode}
                            type="button"
                            className={`bgfx-mode-card ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ mode, enabled: true })}
                          >
                            <span className="bgfx-mode-name">{t(`settings.appearance.bgfx.modes.${mode}.label`)}</span>
                            <span className="bgfx-mode-desc">{t(`settings.appearance.bgfx.modes.${mode}.desc`)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {bgfxPrefs.mode === "text" && (
                    <div className="bgfx-setting-block">
                      <label className="bgfx-setting-label" htmlFor="bgfx-custom-text-input">
                        {t("settings.appearance.bgfx.customTextLabel")}
                      </label>
                      <div className="bgfx-text-row">
                        <input
                          id="bgfx-custom-text-input"
                          type="text"
                          className="field"
                          maxLength={64}
                          placeholder={BG_TEXT_DEFAULT}
                          value={bgfxPrefs.text}
                          onChange={(e) => updateBgFxPrefs({ text: e.target.value })}
                        />
                        <button
                          type="button"
                          className="btn sm"
                          disabled={!bgfxPrefs.text}
                          onClick={() => updateBgFxPrefs({ text: "" })}
                        >
                          {t("actions.restoreDefault")}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.scopeLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {bgfxPrefs.scope === "workbench"
                          ? t("settings.appearance.bgfx.scopeWorkbenchDesc")
                          : t("settings.appearance.bgfx.scopeChatDesc")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.scopeLabel")}>
                      {BGFX_SCOPE_OPTIONS.map((scope) => {
                        const active = bgfxPrefs.scope === scope;
                        return (
                          <button
                            key={scope}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ scope })}
                          >
                            {t(`settings.appearance.bgfx.scopes.${scope}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.fileViewLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {bgfxPrefs.fileViewMode === "sides"
                          ? bgfxPrefs.scope === "workbench"
                            ? t("settings.appearance.bgfx.fileViewSidesWorkbenchDesc")
                            : t("settings.appearance.bgfx.fileViewSidesChatDesc")
                          : bgfxPrefs.fileViewMode === "translucent"
                            ? t("settings.appearance.bgfx.fileViewTranslucentDesc")
                            : t("settings.appearance.bgfx.fileViewOffDesc")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.fileViewLabel")}>
                      {BGFX_FILE_VIEW_OPTIONS.map((fileViewMode) => {
                        const active = bgfxPrefs.fileViewMode === fileViewMode;
                        return (
                          <button
                            key={fileViewMode}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ fileViewMode })}
                          >
                            {t(`settings.appearance.bgfx.fileViews.${fileViewMode}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.intensityLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.bgfx.intensityDesc")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.intensityLabel")}>
                      {BGFX_INTENSITY_OPTIONS.map((intensity) => {
                        const active = bgfxPrefs.intensity === intensity;
                        return (
                          <button
                            key={intensity}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ intensity })}
                          >
                            {t(`settings.appearance.bgfx.intensities.${intensity}`)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.dimLabel")}</div>
                      <div className="bgfx-setting-desc">{t("settings.appearance.bgfx.dimDesc")}</div>
                    </div>
                    <button
                      type="button"
                      className={`switch-btn ${bgfxPrefs.dimReadingColumn ? "on" : ""}`}
                      onClick={() =>
                        updateBgFxPrefs({ dimReadingColumn: !bgfxPrefs.dimReadingColumn })
                      }
                      aria-label={t("settings.appearance.bgfx.dimLabel")}
                      aria-pressed={bgfxPrefs.dimReadingColumn}
                    >
                      <span className="switch-knob" />
                    </button>
                  </div>

                  {isPondBgMode(bgfxPrefs.mode) && (
                    <div className="bgfx-setting-row">
                      <div className="bgfx-setting-copy">
                        <div className="bgfx-setting-label">{t("settings.appearance.bgfx.heartLabel")}</div>
                        <div className="bgfx-setting-desc">
                          {t("settings.appearance.bgfx.heartDesc")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => triggerHeartDance()}
                      >
                        {t("settings.appearance.bgfx.heartButton")}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div
                className="cli-group-header"
                id="settings-thought-translation"
                style={{ marginTop: 24 }}
              >
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.thought.sectionTitle")}</h4>
                  <span
                    className={`status-pill ${thoughtTranslationPrefs.enabled ? "ok" : "muted"}`}
                  >
                    {thoughtTranslationPrefs.enabled ? t("status.enabled") : t("status.disabled")}
                  </span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.thought.enableTitle")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.thought.enableDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${thoughtTranslationPrefs.enabled ? "on" : ""}`}
                    onClick={() =>
                      updateThoughtTranslationPrefs({
                        enabled: !thoughtTranslationPrefs.enabled,
                      })
                    }
                    aria-label={t("settings.appearance.thought.enableTitle")}
                    aria-pressed={thoughtTranslationPrefs.enabled}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>

                <div className="bgfx-setting-stack">
                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.thought.providerLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.thought.providerDesc")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.thought.providerLabel")}>
                      {THOUGHT_TRANSLATION_PROVIDERS.map((opt) => {
                        const active = thoughtTranslationPrefs.provider === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() =>
                              updateThoughtTranslationPrefs({ provider: opt.value })
                            }
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.thought.targetLabel")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.thought.targetDesc")}
                      </div>
                    </div>
                    <div className="thought-settings-select">
                      <InspectorCompactSelect
                        ariaLabel={t("settings.appearance.thought.targetLabel")}
                        popoverTitle={t("settings.appearance.thought.targetLabel")}
                        value={thoughtTranslationPrefs.target}
                        options={Object.entries(THOUGHT_TRANSLATION_LANGUAGES).map(
                          ([key, name]) => ({
                            value: key,
                            label: name,
                          })
                        )}
                        onChange={(val) => updateThoughtTranslationPrefs({ target: val })}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div
                className="cli-group-header"
                id="settings-composer-assist"
                style={{ marginTop: 24 }}
              >
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.composer.sectionTitle")}</h4>
                  <span className="status-pill muted">{t("settings.appearance.composer.badge")}</span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.composer.suggestionsTitle")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.suggestionsDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.suggestions ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ suggestions: !composerAssistPrefs.suggestions })}
                    aria-label={t("settings.appearance.composer.suggestionsTitle")}
                    aria-pressed={composerAssistPrefs.suggestions}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.composer.enhanceTitle")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.enhanceDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.enhance ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ enhance: !composerAssistPrefs.enhance })}
                    aria-label={t("settings.appearance.composer.enhanceTitle")}
                    aria-pressed={composerAssistPrefs.enhance}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.composer.ghostTitle")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.ghostDesc")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.ghostCompletion ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ ghostCompletion: !composerAssistPrefs.ghostCompletion })}
                    aria-label={t("settings.appearance.composer.ghostTitle")}
                    aria-pressed={composerAssistPrefs.ghostCompletion}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 6: Storage & Paths ── */}
          {props.activeTab === "storage" && (() => {
            const platform = props.systemInfo?.platform;
            const savedDefault = props.systemInfo?.settings.defaultWorkspaceRoot ?? "";
            const draftCheck = checkWorkspacePath(defaultWsDraft, platform);
            const dirty = draftCheck.ok && draftCheck.value !== savedDefault.trim();
            const exampleBot =
              props.bots.find((b) => b.id === storageBotId) ??
              props.bots.find((b) => b.isMaster) ??
              props.bots[0] ??
              null;
            const outcome = resolveWorkspaceOutcome({
              savedDefault,
              exampleBot,
              botsDir: props.systemInfo?.botsDir,
            });
            const draftOutcome = draftCheck.ok
              ? resolveWorkspaceOutcome({ savedDefault: draftCheck.value, exampleBot, botsDir: props.systemInfo?.botsDir })
              : null;
            const steps: { key: WorkspaceStepKey; label: string; hint: string; dim?: boolean }[] = [
              {
                key: "session",
                label: ts("storage.steps.session.label"),
                hint: ts("storage.steps.session.hint"),
                dim: true,
              },
              {
                key: "bot",
                label: ts("storage.steps.bot.label"),
                hint: ts("storage.steps.bot.hint"),
              },
              {
                key: "global",
                label: ts("storage.steps.global.label"),
                hint: savedDefault
                  ? ts("storage.steps.global.hintSet")
                  : ts("storage.steps.global.hintUnset"),
              },
              {
                key: "fallback",
                label: ts("storage.steps.fallback.label"),
                hint: ts("storage.steps.fallback.hint"),
              },
            ];
            const dataTree = [
              {
                key: "bots",
                name: "bots/",
                desc: ts("storage.tree.bots"),
                path: props.systemInfo?.botsDir || "",
              },
              {
                key: "groups",
                name: "groups/",
                desc: ts("storage.tree.groups"),
                path: props.systemInfo?.groupsDir || "",
              },
              {
                key: "worktrees",
                name: "worktrees/",
                desc: ts("storage.tree.worktrees"),
                path: props.systemInfo?.dataDir ? joinPath(props.systemInfo.dataDir, "worktrees") : "",
              },
              {
                key: "db",
                name: "haoagent.db",
                desc: ts("storage.tree.db"),
                path: props.systemInfo?.dbPath || "",
              },
            ];
            const diagnostics = buildDiagnosticsText({
              version: props.systemInfo?.version,
              platform,
              nodeVersion: props.systemInfo?.nodeVersion,
              daemonUrl: props.systemInfo?.daemonUrl,
              daemonStatus,
              hubMcpUrl: props.systemInfo?.hubMcpUrl,
              dataDir: props.systemInfo?.dataDir,
              dbPath: props.systemInfo?.dbPath,
              defaultWorkspaceRoot: savedDefault,
            });
            const saveDefaultWorkspace = async () => {
              if (!draftCheck.ok) {
                setDefaultWsError(draftCheck.reason);
                return;
              }
              setDefaultWsSaving(true);
              setDefaultWsError("");
              try {
                await api.updateSettings({ defaultWorkspaceRoot: draftCheck.value });
                if ((await props.onRefresh()) === false) {
                  setDefaultWsError(ts("storage.saveRefreshFailed"));
                  return;
                }
                props.onToast(
                  draftCheck.value
                    ? ts("storage.saveSuccessSet", { path: draftCheck.value })
                    : ts("storage.saveSuccessClear")
                );
              } catch (err) {
                setDefaultWsError(err instanceof Error ? err.message : ts("helpers.saveFailed"));
              } finally {
                setDefaultWsSaving(false);
              }
            };
            const openDataDir = async () => {
              try {
                await api.openMemoryFolder();
              } catch (err) {
                props.onToast(err instanceof Error ? err.message : ts("storage.openDataDirFailed"));
              }
            };
            return (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>{ts("storage.title")}</h3>
                  <p>
                    {ts("storage.descriptionPrefix")} <code>HAOAGENT_DATA_DIR</code>{" "}
                    {ts("storage.descriptionMid")}{" "}
                    <code>{props.systemInfo?.dataDir || "~/.haoagent"}</code>
                    {ts("storage.descriptionSuffix")}
                  </p>
                </div>
              </div>

              {/* 1. Workspace resolution: primary setting */}
              <div className="settings-card storage-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">
                        {ts("storage.globalWorkspaceTitle")}
                      </span>
                      <span className={`storage-pill ${savedDefault ? "on" : ""}`}>
                        {savedDefault ? ts("storage.statusSet") : ts("storage.statusUnset")}
                      </span>
                    </div>
                    <p className="settings-card-desc">{ts("storage.globalWorkspaceDesc")}</p>
                  </div>
                </div>

                <div className="storage-chain" role="list" aria-label={ts("storage.chainAria")}>
                  {steps.map((step, index) => (
                    <React.Fragment key={step.key}>
                      {index > 0 && <IconChevronRight size={13} className="storage-chain-arrow" />}
                      <div
                        role="listitem"
                        className={`storage-step ${step.dim ? "is-dim" : ""} ${
                          !step.dim && outcome.activeStep === step.key ? "is-active" : ""
                        }`}
                      >
                        <span className="storage-step-label">{step.label}</span>
                        <span className="storage-step-hint">{step.hint}</span>
                      </div>
                    </React.Fragment>
                  ))}
                </div>

                <div className="storage-example">
                  <span className="storage-example-text">{ts("storage.examplePrefix")}</span>
                  {props.bots.length > 1 ? (
                    <div className="storage-example-select">
                      <InspectorCompactSelect
                        ariaLabel={ts("storage.exampleSelectAria")}
                        popoverTitle={ts("storage.examplePopoverTitle")}
                        value={exampleBot?.id ?? ""}
                        options={props.bots.map((b) => ({
                          value: b.id,
                          label: b.name,
                          sublabel: b.workspaceRoot
                            ? ts("storage.exampleBotCustomWs")
                            : ts("storage.exampleBotNoWs"),
                        }))}
                        onChange={setStorageBotId}
                      />
                    </div>
                  ) : (
                    <span className="storage-example-bot">
                      {exampleBot?.name || ts("helpers.botFallback")}
                    </span>
                  )}
                  <span className="storage-example-text">{ts("storage.exampleMid")}</span>
                  <code className="storage-example-path">
                    {outcome.examplePath || ts("storage.exampleUndetermined")}
                  </code>
                </div>

                <div className="storage-input-row">
                  <input
                    value={defaultWsDraft}
                    aria-label={ts("storage.inputAria")}
                    aria-invalid={!draftCheck.ok}
                    onChange={(e) => {
                      setDefaultWsDraft(e.target.value);
                      if (defaultWsError) setDefaultWsError("");
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter" && dirty && !defaultWsSaving) void saveDefaultWorkspace();
                    }}
                    placeholder={ts("storage.inputPlaceholder")}
                  />
                  {window.__HAOAGENT_CHOOSE_PROJECT__ && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={async () => {
                        try {
                          const dir = await window.__HAOAGENT_CHOOSE_PROJECT__?.();
                          if (dir) {
                            setDefaultWsDraft(dir);
                            setDefaultWsError("");
                          }
                        } catch (err) {
                          setDefaultWsError(
                            err instanceof Error ? err.message : ts("storage.browseError")
                          );
                        }
                      }}
                    >
                      <IconFolder size={13} /> {ts("storage.browse")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!dirty || defaultWsSaving}
                    onClick={() => void saveDefaultWorkspace()}
                  >
                    {defaultWsSaving ? ts("storage.saving") : ts("common.save")}
                  </button>
                </div>

                {!draftCheck.ok ? (
                  <p className="storage-hint is-error">{draftCheck.reason}</p>
                ) : defaultWsError ? (
                  <p className="storage-hint is-error">{defaultWsError}</p>
                ) : dirty && draftOutcome ? (
                  <p className="storage-hint">
                    {draftOutcome.activeStep === "global"
                      ? ts("storage.hintWillUse", {
                          name: exampleBot?.name || ts("storage.thisBot"),
                          path: draftOutcome.examplePath,
                        })
                      : draftOutcome.activeStep === "bot"
                        ? ts("storage.hintOverridden", {
                            name: exampleBot?.name || ts("storage.thisBot"),
                            path: draftOutcome.examplePath,
                          })
                        : ts("storage.hintFallback")}
                  </p>
                ) : (
                  <p className="storage-hint">{ts("storage.hintFormatOnly")}</p>
                )}
              </div>

              {/* 2. Data directory structure: read-only, collapsed by default */}
              <div className="settings-card" style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="storage-disclosure"
                  aria-expanded={showDataTree}
                  onClick={() => setShowDataTree((v) => !v)}
                >
                  <IconFolder size={15} />
                  <span className="settings-card-title">{ts("storage.dataTreeTitle")}</span>
                  <code className="storage-disclosure-path">{props.systemInfo?.dataDir || "~/.haoagent"}</code>
                  <IconChevronRight
                    size={14}
                    className={`disclosure-chevron ${showDataTree ? "open" : ""}`}
                  />
                </button>
                <Collapsible open={showDataTree}>
                  <div className="storage-tree">
                    {dataTree.map((item) => (
                      <div key={item.key} className="storage-tree-row">
                        <span className="storage-tree-name">{item.name}</span>
                        <span className="storage-tree-desc">{item.desc}</span>
                        <code className="storage-tree-path">{item.path || "—"}</code>
                        <button
                          type="button"
                          className="icon-btn"
                          title={ts("storage.copyTreePathTitle", { name: item.name })}
                          aria-label={ts("storage.copyTreePathTitle", { name: item.name })}
                          disabled={!item.path}
                          onClick={() =>
                            void copyText(
                              item.path,
                              ts("storage.copiedTreePathToast", { name: item.name })
                            )
                          }
                        >
                          <IconCopy size={13} />
                        </button>
                      </div>
                    ))}
                    <div className="storage-tree-foot">
                      <button type="button" className="btn sm" onClick={() => void openDataDir()}>
                        <IconExternalLink size={13} /> {ts("storage.openDataDir")}
                      </button>
                      <span className="storage-tree-foot-note">{ts("storage.treeFootNote")}</span>
                    </div>
                  </div>
                </Collapsible>
              </div>

              {/* 3. Service & diagnostics: endpoints, version, and copy */}
              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title">{ts("storage.diagnosticsTitle")}</div>
                    <p className="settings-card-desc">{ts("storage.diagnosticsDesc")}</p>
                  </div>
                  <div className="settings-card-actions">
                    {props.onOpenOnboarding && (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={props.onOpenOnboarding}
                      >
                        <IconBook size={13} /> {ts("runtimes.reopenOnboarding")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void copyText(diagnostics, ts("storage.diagnosticsCopied"))}
                    >
                      <IconCopy size={13} /> {ts("storage.copyDiagnostics")}
                    </button>
                  </div>
                </div>
                <div className="storage-endpoints">
                  <div className="storage-endpoint">
                    <span className={`storage-dot ${daemonStatus}`} aria-hidden="true" />
                    <span className="storage-endpoint-label">Daemon API</span>
                    <code className="storage-endpoint-val">
                      {props.systemInfo?.daemonUrl || "http://127.0.0.1:18790"}
                    </code>
                    <span className="storage-endpoint-state">
                      {daemonStatus === "ok"
                        ? ts("storage.daemonStateOk")
                        : daemonStatus === "down"
                          ? ts("storage.daemonStateDown")
                          : ts("storage.daemonStateChecking")}
                    </span>
                  </div>
                  <div className="storage-endpoint">
                    <span className="storage-dot idle" aria-hidden="true" />
                    <span className="storage-endpoint-label">{ts("storage.hubMcpLabel")}</span>
                    <code className="storage-endpoint-val">
                      {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                    </code>
                    <span className="storage-endpoint-state">{ts("storage.hubMcpState")}</span>
                  </div>
                </div>
                {props.systemInfo && (
                  <div className="storage-chips">
                    <span className="storage-chip">haoAgent v{props.systemInfo.version}</span>
                    <span className="storage-chip">{props.systemInfo.platform}</span>
                    <span className="storage-chip">Node {props.systemInfo.nodeVersion}</span>
                  </div>
                )}
              </div>
            </div>
            );
          })()}
          </div>
        </section>
      </div>

      {/* ── MCP catalog modal ── */}
      {showMcpCatalog && (
        <AddMcpCatalogModal
          existingNames={existingMcpNames}
          onClose={() => setShowMcpCatalog(false)}
          onSelectCustom={openBlankCustomMcp}
          onSelectPreset={openPresetCustomMcp}
        />
      )}

      {/* ── Built-in hub MCP tools modal ── */}
      {showHubMcpTools && (
        <HubMcpToolsModal onClose={() => setShowHubMcpTools(false)} />
      )}

      {/* ── Custom MCP server modal ── */}
      {showCustomMcpModal && (
        <CustomMcpModal
          editingServer={editingMcpServer}
          initialDraft={customMcpDraft}
          onClose={() => {
            setShowCustomMcpModal(false);
            setEditingMcpServer(null);
            setCustomMcpDraft(null);
          }}
          onSaveSingle={handleSaveSingleMcp}
          onSaveBatch={handleSaveBatchMcp}
        />
      )}
    </div>
  );
}
