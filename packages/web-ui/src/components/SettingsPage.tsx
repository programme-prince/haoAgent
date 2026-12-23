import { AvatarPicker, BotAvatar } from "./BotAvatar.js";
import { UsagePanel } from "./UsagePanel.js";
import { SubsessionRoutingSettings } from "./SubsessionRoutingSettings.js";
import { AiAccountsPanel } from "./AiAccountsPanel.js";
import { RemoteHostsSettings } from "./RemoteHostsSettings.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultComposerAssist,
  cloneDefaultNotificationPreferences,
  NOTIFICATION_KINDS,
  RUNTIME_SHORT_LABELS,
  type ApprovalPolicy,
  type ComposerAssistPreferencesPatch,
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
  IconClose,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconFolder,
  IconGlobe,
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
import { AddMcpCatalogModal, CustomMcpModal, type McpPresetItem } from "./McpModals.js";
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

export type SettingsTab =
  | "usage"
  | "runtimes"
  | "accounts"
  | "routing"
  | "mcp"
  | "hosts"
  | "bots"
  | "notifications"
  | "appearance"
  | "storage";

/** Breadcrumb label per tab; kept beside the type so a new tab cannot ship unnamed. */
export const SETTINGS_TAB_LABELS: Record<SettingsTab, string> = {
  usage: "用量",
  runtimes: "智能体 CLI",
  accounts: "AI 账户",
  routing: "分会话与模型",
  mcp: "MCP 服务器",
  hosts: "远程主机",
  bots: "Bots 设置",
  notifications: "通知",
  appearance: "外观",
  storage: "存储与路径",
};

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

const BGFX_MODE_OPTIONS: ReadonlyArray<{ mode: BgFxMode; label: string; desc: string }> = [
  { mode: "code", label: "代码", desc: "字符拼成的锦鲤鱼群" },
  { mode: "coins", label: "金币", desc: "金币叠鳞的流金锦鲤" },
  { mode: "koi", label: "锦鲤", desc: "写实锦鲤，配睡莲与鹅卵石" },
  { mode: "lollipops", label: "棒棒糖", desc: "糖果配色的棒棒糖鱼群" },
  { mode: "text", label: "文字", desc: "用你的句子拼成鱼身" },
  { mode: "hearts", label: "爱心", desc: "两侧缓慢上飘的琉璃小心" },
];

const BGFX_INTENSITY_OPTIONS: ReadonlyArray<{ value: BgFxIntensity; label: string }> = [
  { value: "soft", label: "柔和" },
  { value: "normal", label: "标准" },
];

const BGFX_SCOPE_OPTIONS: ReadonlyArray<{ value: BgFxScope; label: string }> = [
  { value: "workbench", label: "全工作台" },
  { value: "chat", label: "仅聊天区" },
];

const BGFX_FILE_VIEW_OPTIONS: ReadonlyArray<{ value: BgFxFileViewMode; label: string }> = [
  { value: "sides", label: "两侧游动" },
  { value: "translucent", label: "半透明透出" },
  { value: "off", label: "自动隐藏" },
];

const NOTIFICATION_KIND_META: Record<
  NotificationKind,
  { label: string; desc: string; lockInApp?: boolean }
> = {
  approval_requested: {
    label: "需要审批",
    desc: "Bot 请求执行高风险命令或写入文件",
    lockInApp: true,
  },
  offer_requested: {
    label: "待确认提议",
    desc: "Bot 提交了需要你决策的提议或草稿",
    lockInApp: true,
  },
  turn_completed: {
    label: "会话完成",
    desc: "Bot 或群聊协作完成了一轮回复",
  },
  turn_failed: {
    label: "会话出错",
    desc: "Bot 运行过程中发生异常中断",
  },
  automation_completed: {
    label: "自动化完成",
    desc: "定时任务或主动巡检成功执行并有汇报",
  },
  automation_failed: {
    label: "自动化失败",
    desc: "定时任务或主动巡检运行失败",
  },
  github_pull: { label: "关注的 PR", desc: "已关联的 GitHub PR 检查、审查或活动发生变化" },
  item_commented: {
    label: "Bot 评论工作项",
    desc: "Bot 在工作项下发表了新的进展评论",
  },
};

const RUNTIME_DISPLAY_NAMES: Record<string, string> = {
  ...RUNTIME_SHORT_LABELS,
  acp: "ACP 智能体",
  mock: "Mock 模拟器",
};

const APPROVAL_LABELS: Record<ApprovalPolicy, string> = {
  "ask-all": "请求批准",
  "auto-safe": "替我批准",
  "full-auto": "完全权限",
};

function formatPlatformHost(platform?: string): string {
  if (!platform) return "本地主机";
  if (platform === "win32") return "本地 Windows";
  if (platform === "darwin") return "本地 macOS";
  if (platform === "linux") return "本地 Linux";
  return `本地 ${platform}`;
}

function formatAutomationSchedule(auto: AutomationRecord): string {
  if (auto.triggerType === "cron" && auto.cronExpr) return `Cron: ${auto.cronExpr}`;
  if (auto.triggerType === "interval" && auto.intervalSec > 0) {
    if (auto.intervalSec >= 3600 && auto.intervalSec % 3600 === 0) {
      return `每 ${auto.intervalSec / 3600} 小时`;
    }
    if (auto.intervalSec >= 60 && auto.intervalSec % 60 === 0) {
      return `每 ${auto.intervalSec / 60} 分钟`;
    }
    return `每 ${auto.intervalSec} 秒`;
  }
  if (auto.triggerType === "once" && auto.runAt) {
    return `单次 · ${new Date(auto.runAt).toLocaleString()}`;
  }
  return auto.mode === "look_around" ? "智能巡视" : "定时任务";
}

function compactPathLabel(fullPath: string): string {
  if (!fullPath) return "独立默认工作区";
  const normalized = fullPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function formatChineseList(items: string[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} 和 ${items[1]}`;
  return `${items.slice(0, -1).join("、")} 和 ${items[items.length - 1]}`;
}

function formatShortVersion(version?: string): string {
  if (!version) return "已安装";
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
  onRefresh: (forceRuntimeRefresh?: boolean) => Promise<boolean | void>;
  onOpenCreateBot: () => void;
  onOpenSkills?: () => void;
  onOpenAutomations?: () => void;
  onOpenBadge?: (
    id: import("@haoagent/shared").TokenMilestoneId,
    data?: import("@haoagent/shared").TokenMilestonesResponse
  ) => void;
  onBotDeleted: (botId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("common");
  const developerMode = props.systemInfo?.settings.developerMode ?? false;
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
      props.onToast(err instanceof Error ? err.message : "保存输入框辅助设置失败");
    }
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
    if (ch.type === "group") return `群聊 · ${ch.name}`;
    const ownerBot = props.bots.find((b) => b.id === ch.memberBotIds[0]);
    if (ch.id === `ch_dm_${ch.memberBotIds[0]}`) {
      return `${ownerBot?.name || ch.memberBotIds[0]} · 默认主会话`;
    }
    return `${ownerBot?.name || "Bot"} · ${ch.name}`;
  };

  const globalApprovalChoices: InspectorSelectOption[] = [
    {
      value: "ask-all",
      label: "请求批准",
      sublabel: "涉及写入与命令执行前弹窗征询确认（最保守）",
      icon: <IconShieldAsk size={14} />,
    },
    {
      value: "auto-safe",
      label: "替我批准",
      sublabel: "由代理原生安全审查自动放行安全操作，高危动作仍询问",
      icon: <IconShieldSafe size={14} />,
    },
    {
      value: "full-auto",
      label: "完全权限",
      sublabel: "免确认直接修改文件与运行命令",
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
        badge: installed ? undefined : "未安装",
        disabled: !installed,
      };
    });
    // One trailing entry covers both cases: it either shows the active custom
    // family (so the trigger never lies by reading "系统默认" while a custom font
    // is applied) or offers the "自定义…" affordance.
    list.push(
      isCustomFont
        ? { value: CUSTOM_FONT_VALUE, label: chatAppearance.fontFamily, sublabel: "自定义字体" }
        : { value: CUSTOM_FONT_VALUE, label: "自定义…", sublabel: "手动输入字体名" }
    );
    return list;
  }, [installedFonts, isCustomFont, chatAppearance.fontFamily]);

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
      props.onToast(err instanceof Error ? err.message : "保存失败");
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

  const copyText = async (text: string, label = "已复制") => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(label);
    } catch {
      props.onToast("复制失败，请手动选中复制");
    }
  };

  const handleToggleDevMode = async () => {
    try {
      await api.updateSettings({ developerMode: !developerMode });
      await props.onRefresh();
      props.onToast(!developerMode ? "已开启开发者模式（Mock 适配器可见）" : "已关闭开发者模式");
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
      props.onToast(`已保存 ${rtType} 可执行文件路径并重新检测`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRuntimeInstallOrUpdate = async (rt: RuntimeHealthInfo, action: "install" | "update") => {
    setOpenRuntimeMenu(null);
    await cliUpdates.runInstallOrUpdate(rt, action);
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
          message: "正在生成登录链接，请稍候…",
          showOutput: prev[rt.type]?.showOutput ?? false,
        },
      }));
    }
    try {
      const res = await api.loginRuntime(rt.type, mode);
      if (mode === "terminal") {
        setLoginSessions((prev) => {
          const next = { ...prev };
          delete next[rt.type];
          return next;
        });
        props.onToast(res.message);
      } else {
        setLoginSessions((prev) => ({
          ...prev,
          [rt.type]: { ...res, showOutput: prev[rt.type]?.showOutput ?? false },
        }));
        if (res.status === "success") {
          props.onToast(`${rt.displayName || rt.type} 已完成登录`);
          await props.onRefresh(true);
        } else if (res.loginUrl) {
          props.onToast("已生成登录链接，请点击打开完成授权");
        } else if (!res.ok) {
          props.onToast(res.message);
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
      props.onToast(`已复制${label}`);
    } catch {
      props.onToast("复制失败");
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
                props.onToast("CLI 授权登录已完成");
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
        description: `导入自 ${srv.sources.join(", ")}`,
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
        description: `导入自 ${srv.sources.join(", ")}`,
        enabled: true,
      });
      await props.onRefresh();
      await loadDiscoveredMcps();
      props.onToast(`已将「${srv.name}」移至 haoAgent`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingKey(null);
    }
  };

  const handleSaveSingleMcp = async (input: CreateGlobalMcpInput, editingId: string | null) => {
    if (editingId) {
      await api.updateMcpServer(editingId, input);
      props.onToast(`已更新 MCP 服务器「${input.name}」`);
    } else {
      await api.createMcpServer(input);
      props.onToast(`已添加 MCP 服务器「${input.name}」`);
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
    props.onToast(`已批量添加 ${added} 个 MCP 服务器`);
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
    const authBadgeLabel =
      hasAuthenticatedAccount
        ? rt.authLabel || "已登录"
        : rt.authStatus === "configured"
          ? rt.authLabel || "已配置接口"
          : rt.authStatus === "free"
            ? rt.authLabel || "免费可用"
            : rt.authStatus === "unauthenticated"
              ? rt.authLabel || "未登录"
              : null;
    const loginButtonText = isLoggingIn
      ? preferTerminalLogin
        ? "打开终端中..."
        : "获取链接中..."
      : isCredentialCli
        ? "配置凭证"
        : rt.authStatus === "configured"
          ? "官方登录"
          : "登录";
    const loginButtonTitle =
      hasAuthenticatedAccount
        ? rt.authDetail
          ? `${rt.authDetail} · 切换或重新登录官方账号`
          : "切换或重新登录官方账号"
        : isCredentialCli
          ? rt.authDetail
            ? `${rt.authDetail} · 打开终端配置或管理供应商凭证`
            : "打开终端配置或管理供应商凭证"
          : rt.authStatus === "configured"
            ? rt.authDetail
              ? `${rt.authDetail} · 如需改用官方账号可点击登录`
              : "当前使用自定义配置，如需改用官方账号可点击登录"
            : "发起 CLI 官方登录授权";

    return (
      <div key={rt.type} className="cli-row-wrap">
        <div className={`cli-row ${installed ? "" : "muted-row"}`}>
          <div className={`cli-row-icon ${installed ? "is-installed" : "is-installable"}`}>
            <RuntimeBrandIcon type={rt.type} size={20} />
          </div>

          <div className="cli-row-info">
            <div className="cli-row-title-line">
              <span className="cli-row-title">{rt.displayName || rt.type}</span>
              {installed && rt.version && (
                <span className="cli-version-badge mono">{formatShortVersion(rt.version)}</span>
              )}
              {installed && authBadgeLabel && rt.authStatus && rt.authStatus !== "unknown" && (
                <span
                  className={`cli-auth-badge is-${rt.authStatus}`}
                  title={rt.authDetail || authBadgeLabel}
                >
                  {authBadgeLabel}
                </span>
              )}
              {installed && rt.hasUpdate && rt.latestVersion && (
                <span className="cli-update-badge">有新版本 v{rt.latestVersion}</span>
              )}
              {installed && !rt.hasUpdate && rt.latestVersion && showLatestBadge && (
                <span className="cli-latest-badge">已是最新</span>
              )}
            </div>
            <div className="cli-row-sub mono" title={installed ? rt.binaryPath : rt.description}>
              {installed
                ? rt.binaryPath || rt.description || rt.type
                : rt.description || rt.hint || rt.type}
            </div>
          </div>

          <div className="cli-row-actions">
            {installed ? (
              <>
                {rt.canUpdate !== false && rt.installCommand && (rt.hasUpdate || isUpdating) && (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                  >
                    {isUpdating ? "更新中..." : "更新"}
                  </button>
                )}
                {!hasAuthenticatedAccount && canLoginAction && (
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
                  {isInstalling ? "安装中..." : "安装"}
                </button>
              )
            )}

            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className="icon-btn"
                title="更多操作"
                onClick={() => setOpenRuntimeMenu(menuOpen ? null : rt.type)}
              >
                <IconMoreHorizontal size={15} />
              </button>

              {menuOpen && (
                <div className="row-dropdown-menu">
                  <button
                    type="button"
                    className="row-dropdown-item"
                    onClick={() => {
                      setOpenRuntimeMenu(null);
                      setExpandedPathRuntime(pathOpen ? null : rt.type);
                    }}
                  >
                    {pathOpen ? "收起路径设置" : "自定义可执行路径"}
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
                      {log.visible ? "隐藏执行日志" : "查看执行日志"}
                    </button>
                  )}
                  {installed && hasAuthenticatedAccount && canLoginAction && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      disabled={cliUpdates.isBusy}
                      title={loginButtonTitle}
                      onClick={() =>
                        void handleRuntimeLogin(rt, preferTerminalLogin ? "terminal" : "link")
                      }
                    >
                      {isLoggingIn
                        ? preferTerminalLogin
                          ? "打开终端中..."
                          : "获取链接中..."
                        : "切换账号"}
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
                          props.onToast(`已重新检测 ${rt.displayName || rt.type}`);
                        } else {
                          props.onToast("重新检测失败，无法连接 Daemon 或查询运行时状态");
                        }
                      } finally {
                        setProbing(false);
                      }
                    }}
                  >
                    重新检测
                  </button>
                  {installed && rt.canUpdate !== false && rt.installCommand && !rt.hasUpdate && (
                    <button
                      type="button"
                      className="row-dropdown-item"
                      disabled={cliUpdates.isBusy}
                      onClick={() => void handleRuntimeInstallOrUpdate(rt, "update")}
                    >
                      重新安装最新版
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
                      ? "已完成登录"
                      : isFailed
                        ? "登录未完成"
                        : login.loginUrl
                          ? "等待浏览器授权"
                          : "正在获取登录链接"}
                  </span>
                  <span className="cli-login-msg">{login.message}</span>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={isWaiting ? "取消登录" : "关闭"}
                  aria-label={isWaiting ? "取消登录" : "关闭"}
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
                        <span>打开登录链接</span>
                      </a>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          void copyLoginSnippet(urlCopyKey, login.loginUrl!, "登录链接")
                        }
                      >
                        {copiedLoginKey === urlCopyKey ? (
                          <>
                            <IconCheck size={12} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <IconCopy size={12} />
                            <span>复制链接</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {login.userCode && (
                <div className="cli-login-code-card">
                  <span className="cli-login-code-label">一次性验证码</span>
                  <code className="cli-login-code-value">{login.userCode}</code>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      void copyLoginSnippet(codeCopyKey, login.userCode!, "验证码")
                    }
                  >
                    {copiedLoginKey === codeCopyKey ? (
                      <>
                        <IconCheck size={11} />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={11} />
                        <span>复制验证码</span>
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
                    重新获取链接
                  </button>
                  {rt.type === "codex-app" && (
                    <button
                      type="button"
                      className="btn-link"
                      disabled={cliUpdates.isBusy}
                      onClick={() => void handleRuntimeLogin(rt, "device")}
                    >
                      改用设备码登录
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-link"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeLogin(rt, "terminal")}
                  >
                    <IconTerminal size={11} /> 改用终端打开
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
                      {login.showOutput ? "收起输出" : "查看 CLI 输出"}
                    </button>
                  )}
                </div>
                {isWaiting && (
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => void handleCancelRuntimeLogin(rt.type)}
                  >
                    取消等待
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
            <div className="cli-drawer-label">自定义可执行文件路径（留空自动从系统 PATH 检测）</div>
            <div className="override-row" style={{ marginTop: 6 }}>
              <input
                value={binaryDrafts[rt.type] ?? ""}
                onChange={(e) =>
                  setBinaryDrafts((prev) => ({ ...prev, [rt.type]: e.target.value }))
                }
                placeholder="例如：C:\Users\...\claude.exe（留空自动查找默认命令）"
              />
              <button
                type="button"
                className="btn sm primary"
                onClick={() => void handleSaveBinaryOverride(rt.type)}
              >
                保存
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setExpandedPathRuntime(null)}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {log && log.visible && (
          <div className="cli-row-log-wrap">
            <div className="cli-row-log-head">
              <span>{log.ok ? "执行输出" : "执行失败日志"}</span>
              <div className="cli-row-actions">
                {!log.ok && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={cliUpdates.isBusy}
                    onClick={() => void handleRuntimeInstallOrUpdate(rt, log.action)}
                  >
                    {isUpdating || isInstalling ? "执行中..." : "重试"}
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="关闭执行日志"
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
        <nav className="settings-breadcrumb" aria-label={t("settings.nav.breadcrumbAria", "设置位置")}>
          <button type="button" className="settings-breadcrumb-back" onClick={props.onClose}>
            <IconChevronLeft size={14} />
            <span>{t("settings.nav.backToApp", "返回应用")}</span>
          </button>
          <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
          <span className="settings-breadcrumb-current">{t("settings.nav.settings", "设置")}</span>
          <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
          <span className="settings-breadcrumb-tab" aria-current="page">
            {t(`settings.nav.tabs.${props.activeTab}`, SETTINGS_TAB_LABELS[props.activeTab])}
          </span>
        </nav>
        <button className="icon-btn" aria-label={t("settings.nav.closeSettings", "关闭设置")} title={t("settings.nav.closeSettings", "关闭设置")} onClick={props.onClose}>
          <IconClose size={15} />
        </button>
      </div>

      <div className="settings-body">
        <aside className="settings-nav">
          <button
            className={`settings-nav-item ${props.activeTab === "runtimes" ? "active" : ""}`}
            onClick={() => props.onTabChange("runtimes")}
          >
            <IconPlug size={15} />
            <span>{t("settings.nav.tabs.runtimes", "智能体 CLI")}</span>
            <span className="settings-nav-badge">
              {installedRuntimes.length}/{realRuntimes.length}
            </span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "accounts" ? "active" : ""}`}
            onClick={() => props.onTabChange("accounts")}
          >
            <IconUser size={15} />
            <span>{t("settings.nav.tabs.accounts", "AI 账户")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "routing" ? "active" : ""}`}
            onClick={() => props.onTabChange("routing")}
          >
            <IconSubSession size={15} />
            <span>{t("settings.nav.tabs.routing", "分会话与模型")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "mcp" ? "active" : ""}`}
            onClick={() => props.onTabChange("mcp")}
          >
            <IconWrench size={15} />
            <span>{t("settings.nav.tabs.mcp", "MCP 服务器")}</span>
            <span className="settings-nav-badge">{props.mcpServers.length + 1}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "hosts" ? "active" : ""}`}
            onClick={() => props.onTabChange("hosts")}
          >
            <IconGlobe size={15} />
            <span>{t("settings.nav.tabs.hosts", "远程主机")}</span>
            <span className="settings-nav-badge">{props.remoteHosts.length}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "bots" ? "active" : ""}`}
            onClick={() => props.onTabChange("bots")}
          >
            <IconBot size={15} />
            <span>{t("settings.nav.tabs.bots", "Bots 设置")}</span>
            <span className="settings-nav-badge">{props.bots.length}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "notifications" ? "active" : ""}`}
            onClick={() => props.onTabChange("notifications")}
          >
            <IconBell size={15} />
            <span>{t("settings.nav.tabs.notifications", "通知")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "appearance" ? "active" : ""}`}
            onClick={() => props.onTabChange("appearance")}
          >
            <IconSparkles size={15} />
            <span>{t("settings.nav.tabs.appearance", "外观")}</span>
          </button>
          <button className={`settings-nav-item ${props.activeTab === "usage" ? "active" : ""}`} onClick={() => props.onTabChange("usage")}>
            <IconPulse size={15} /><span>{t("settings.nav.tabs.usage", "用量")}</span>
          </button>
          <button
            className={`settings-nav-item ${props.activeTab === "storage" ? "active" : ""}`}
            onClick={() => props.onTabChange("storage")}
          >
            <IconFolder size={15} />
            <span>{t("settings.nav.tabs.storage", "存储与路径")}</span>
          </button>
        </aside>

        <section className="settings-content">
          {props.activeTab === "usage" && (
            <UsagePanel
              bots={props.bots}
              channels={props.channels}
              milestones={props.milestones}
              onOpenBadge={props.onOpenBadge}
              onToast={props.onToast}
            />
          )}
          {/* ── Tab 1: 智能体 CLI ── */}
          {props.activeTab === "runtimes" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>智能体 CLI</h3>
                  <p>
                    点击按钮即可直接安装、更新或登录本机智能体 CLI，无需手动复制命令到终端。
                  </p>
                </div>
              </div>

              {/* 已安装分组 */}
              <div className="cli-group-header">
                <div className="cli-group-title-wrap">
                  <h4>已安装</h4>
                  <span className="cli-count-pill">{installedRuntimes.length} 已检测</span>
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
                        props.onToast("已刷新本机智能体状态与版本信息");
                      } else {
                        props.onToast("刷新失败，无法连接 Daemon 或查询运行时状态");
                      }
                    } finally {
                      setProbing(false);
                    }
                  }}
                >
                  <IconRefresh size={13} /> {probing ? "刷新中..." : "刷新"}
                </button>
              </div>

              <div className="cli-group-card">
                {installedRuntimes.length === 0 ? (
                  <div className="cli-empty-row">
                    尚未检测到已安装的智能体 CLI，请在下方「可安装」列表中点击「安装」按钮直接安装。
                  </div>
                ) : (
                  installedRuntimes.map((rt) => renderRuntimeRow(rt, true))
                )}
              </div>

              {/* 可安装分组 */}
              {installableRuntimes.length > 0 && (
                <>
                  <div className="cli-group-header" style={{ marginTop: 24 }}>
                    <div className="cli-group-title-wrap">
                      <h4>可安装</h4>
                      <span className="cli-count-pill">{installableRuntimes.length} 代理</span>
                    </div>
                  </div>
                  <div className="cli-group-card">
                    {installableRuntimes.map((rt) => renderRuntimeRow(rt, false))}
                  </div>
                </>
              )}

              {/* 开发者调试模式 */}
              <div className="settings-card subtle" style={{ marginTop: 22 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">
                        开发者调试模式（{mockRuntime?.displayName || "Mock 模拟器"}）
                      </span>
                      <span className={`status-pill ${developerMode ? "ok" : "muted"}`}>
                        {developerMode ? "已开启" : "已隐藏"}
                      </span>
                    </div>
                    <p className="settings-card-desc">
                      Mock 是内置离线调试适配器，不调用真实大模型、不消耗 Token，仅用于测试多 Bot 协作界面流程。平时保持关闭即可；开启后可在创建或编辑 Bot 时选择 Mock。
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${developerMode ? "on" : ""}`}
                    onClick={() => void handleToggleDevMode()}
                    aria-label="切换开发者模式"
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 1.2: AI 账户 ── */}
          {props.activeTab === "accounts" && (
            <AiAccountsPanel
              runtimes={props.runtimes}
              onRefreshRuntimes={props.onRefresh}
              onToast={props.onToast}
            />
          )}

          {/* ── Tab 1.5: 分会话路由与模型治理 ── */}
          {props.activeTab === "routing" && (
            <SubsessionRoutingSettings
              routing={props.systemInfo?.settings.subsessionRouting}
              runtimes={props.runtimes}
              onRefresh={props.onRefresh}
              onToast={props.onToast}
            />
          )}

          {/* ── Tab 2: MCP 服务器 ── */}
          {props.activeTab === "hosts" && (
            <div className="settings-section">
              <RemoteHostsSettings remoteHosts={props.remoteHosts} onRemoteHostsChange={props.onRemoteHostsChange}
                ready={props.remoteReady} error={props.remoteError} onRetry={props.onRemoteRetry}
                onOpenTerminal={props.onOpenRemoteTerminal} onAddProject={props.onAddRemoteProject} />
            </div>
          )}
          {props.activeTab === "mcp" && (
            <div className="settings-section">
              <div className="mcp-page-header">
                <h3>MCP 服务器</h3>
                <p>你的智能体可以使用的服务器。更改将应用于新会话</p>
              </div>
              <div className="mcp-divider" />

              {/* 来自你的智能体（自动发现） */}
              {discoveredMcps.length > 0 && (
                <div className="mcp-block">
                  <div className="mcp-block-head">
                    <div>
                      <h4>来自你的智能体</h4>
                      <p>
                        在 {formatChineseList(activeDiscoveredSources)} 中找到 {discoveredMcps.length} 个服务器
                      </p>
                    </div>
                  </div>

                  <div className="mcp-server-stack">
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
                              <span className="status-pill ok">已在 haoAgent</span>
                            ) : (
                              <button
                                type="button"
                                className="btn sm"
                                disabled={importing}
                                onClick={() => void handleImportDiscovered(srv)}
                              >
                                {importing ? "导入中..." : "移至 haoAgent"}
                              </button>
                            )}
                            <div className="row-menu-anchor" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                className="icon-btn"
                                title="更多选项"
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
                                    导入并自定义编辑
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

              {/* 你的服务器 */}
              <div className="mcp-block">
                <div className="mcp-block-head row-between">
                  <h4>你的服务器</h4>
                  <button
                    type="button"
                    className="btn-ghost sm cli-refresh-btn"
                    disabled={mcpRefreshing}
                    onClick={async () => {
                      setMcpRefreshing(true);
                      await Promise.all([props.onRefresh(), loadDiscoveredMcps()]);
                      setMcpRefreshing(false);
                      props.onToast("已刷新 MCP 服务器列表");
                    }}
                  >
                    <IconRefresh size={13} /> {mcpRefreshing ? "刷新中..." : "刷新"}
                  </button>
                </div>

                <div className="mcp-server-stack">
                  {/* Built-in Hub MCP */}
                  <div className="mcp-row-card builtin">
                    <div className="mcp-row-icon builtin">
                      <IconPlug size={16} />
                    </div>
                    <div className="mcp-row-main">
                      <div className="mcp-row-name-line">
                        <span className="mcp-row-name">haoagent-hub</span>
                        <span className="pill-tag">内置 HTTP</span>
                        <span className="status-pill ok">自动注入</span>
                      </div>
                      <div className="mcp-row-sub mono">
                        {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                      </div>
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
                          {!srv.enabled && <span className="status-pill muted">已停用</span>}
                        </div>
                        <div className="mcp-row-sub mono">
                          {srv.transport === "stdio"
                            ? `${srv.command || ""} ${(srv.args ?? []).join(" ")}`.trim()
                            : srv.url}
                        </div>
                        {srv.description && <div className="mcp-row-desc">{srv.description}</div>}
                      </div>

                      <div className="mcp-row-actions">
                        <button
                          type="button"
                          className={`switch-btn ${srv.enabled ? "on" : ""}`}
                          title={srv.enabled ? "点击停用" : "点击启用"}
                          onClick={async () => {
                            await api.updateMcpServer(srv.id, { enabled: !srv.enabled });
                            await props.onRefresh();
                            props.onToast(srv.enabled ? `已停用 ${srv.name}` : `已启用 ${srv.name}`);
                          }}
                        >
                          <span className="switch-knob" />
                        </button>
                        <button type="button" className="btn sm" onClick={() => openEditMcp(srv)}>
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn danger sm"
                          title="删除"
                          onClick={async () => {
                            await api.deleteMcpServer(srv.id);
                            await props.onRefresh();
                            await loadDiscoveredMcps();
                            props.onToast(`已删除 MCP 服务器 ${srv.name}`);
                          }}
                        >
                          <IconTrash size={13} />
                        </button>
                      </div>
                    </div>
                  ))}

                  {/* + 添加服务器 卡片按钮 */}
                  <button
                    type="button"
                    className="mcp-add-card-btn"
                    onClick={() => setShowMcpCatalog(true)}
                  >
                    <span className="mcp-add-dashed-box">
                      <IconPlus size={16} />
                    </span>
                    <span className="mcp-add-card-label">添加服务器</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 3: Bots 设置 ── */}
          {props.activeTab === "bots" && (() => {
            const runtimeHealthMap = new Map(props.runtimes.map((r) => [r.type, r]));
            const enabledGlobalMcpCount = props.mcpServers.filter((s) => s.enabled).length;

            if (!selectedBot) {
              return (
                <div className="settings-section bots-settings-section">
                  <div className="settings-section-head">
                    <div>
                      <h3>Bots 设置</h3>
                      <p>
                        管理本机智能体成员与新建会话默认权限，点击任意 Bot 可配置模型、工作区、灵魂与记忆。
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn primary sm"
                      onClick={props.onOpenCreateBot}
                    >
                      <IconPlus size={13} /> 创建新 Bot
                    </button>
                  </div>

                  <div className="cli-group-header">
                    <div className="cli-group-title-wrap">
                      <h4>全局会话默认</h4>
                    </div>
                  </div>
                  <div className="bot-ios-card">
                    <InspectorSelectRow
                      icon={
                        <span className="cli-row-icon">
                          <IconShieldSafe size={16} />
                        </span>
                      }
                      label="新建会话默认权限"
                      description="新建会话时默认采用的审批策略，可在各 Bot 详情中单独覆盖"
                      value={globalDefaultApprovalPolicy}
                      displayValue={APPROVAL_LABELS[globalDefaultApprovalPolicy]}
                      options={globalApprovalChoices}
                      popoverTitle="新建会话默认权限"
                      popoverWidth={310}
                      disabled={savingGlobalApproval}
                      onChange={async (val) => {
                        const nextPolicy = val as ApprovalPolicy;
                        setSavingGlobalApproval(true);
                        try {
                          await api.updateSettings({ defaultApprovalPolicy: nextPolicy });
                          await props.onRefresh();
                          props.onToast(`新建会话默认权限已设为「${APPROVAL_LABELS[nextPolicy]}」`);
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
                      <h4>Bots</h4>
                      <span className="cli-count-pill">{props.bots.length} 个 Bot</span>
                    </div>
                  </div>

                  {props.bots.length === 0 ? (
                    <div className="bot-ios-card">
                      <div className="cli-empty-row">
                        还没有任何 Bot，点击右上角「创建新 Bot」创建你的第一个智能体成员。
                      </div>
                    </div>
                  ) : (
                    <div className="bot-ios-card">
                      {props.bots.map((b) => {
                        const rtLabel = RUNTIME_DISPLAY_NAMES[b.runtimeType] || b.runtimeType;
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
                                {b.isMaster && <span className="pill-tag">主 Bot</span>}
                                <span className="bot-list-rt-badge">
                                  <RuntimeBrandIcon type={b.runtimeType} size={12} />
                                  <span>{rtLabel}</span>
                                </span>
                                <span className={`status-pill ${b.enabled ? "ok" : "muted"}`}>
                                  {b.enabled ? "已启用" : "已停用"}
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
                              <span>配置</span>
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
              "acp",
              ...(developerMode || selectedBot.runtimeType === "mock" ? ["mock"] : []),
            ].map((rt) => {
              const health = runtimeHealthMap.get(rt as RuntimeType);
              return {
                value: rt,
                label: RUNTIME_DISPLAY_NAMES[rt] || rt,
                sublabel: health?.description || rt,
                badge: health?.available ? "已安装" : "未安装",
                icon: <RuntimeBrandIcon type={rt} size={14} />,
              };
            });

            const defaultRuntimeModel =
              selectedRuntimeModels.find((m) => m.isDefault) ?? selectedRuntimeModels[0];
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
                ? `默认模型已设为 ${nextModel}`
                : "已恢复 CLI 默认模型";
              let toast = baseToast;
              if (prevEffort && nextEffort !== prevEffort) {
                if (nextEffort) {
                  const nextModelEfforts = buildBotReasoningEffortState({
                    runtimeType: selectedBot.runtimeType,
                    models: selectedRuntimeModels,
                    configuredModel: nextModel,
                    configuredEffort: nextEffort,
                  }).effortOptions;
                  toast = `${baseToast}（思考强度已适配为 ${formatBotReasoningEffortLabel(nextEffort, nextModelEfforts)}）`;
                } else {
                  toast = `${baseToast}（当前模型不支持调节思考强度，已恢复默认）`;
                }
              }
              return { runtimeConfig: nextRuntimeConfig, toast };
            };

            const modelChoices: InspectorSelectOption[] = [
              {
                value: "",
                label: "CLI 默认",
                sublabel: defaultRuntimeModel
                  ? `跟随本机 CLI 默认模型配置（当前：${defaultRuntimeModel.label || defaultRuntimeModel.id}）`
                  : "跟随本机 CLI 默认模型配置",
              },
              ...selectedRuntimeModels.map((m) => ({
                value: m.id,
                label: m.label || m.id,
                sublabel: m.description && m.description !== m.id ? m.description : m.id,
                badge: m.isDefault ? "默认" : undefined,
              })),
            ];

            const approvalChoices: InspectorSelectOption[] = [
              {
                value: "",
                label: "跟随全局默认",
                sublabel: `当前跟随全局设置：${APPROVAL_LABELS[globalDefaultApprovalPolicy]}`,
                icon: <IconSettings size={14} />,
              },
              {
                value: "ask-all",
                label: "请求批准",
                sublabel: "写入文件或执行命令前弹窗征询确认",
                icon: <IconShieldAsk size={14} />,
              },
              {
                value: "auto-safe",
                label: "替我批准",
                sublabel: "由代理原生安全审查自动放行安全操作",
                icon: <IconShieldSafe size={14} />,
              },
              {
                value: "full-auto",
                label: "完全权限",
                sublabel: "免确认直接修改文件与运行命令",
                icon: <IconShieldZap size={14} />,
              },
            ];

            const effectiveWorkspace =
              selectedBot.workspaceRoot ||
              props.systemInfo?.settings.defaultWorkspaceRoot ||
              (props.systemInfo?.botsDir
                ? `${props.systemInfo.botsDir}\\${selectedBot.id}\\workspace`
                : "");

            const botSkillsCount = localSkills.filter(
              (s) => s.sourceType !== "bot" || s.botId === selectedBot.id
            ).length;
            const totalConnectors = enabledGlobalMcpCount + (selectedBot.extraMcpServers?.length ?? 0);

            return (
              <div className="settings-section bots-settings-section">
                {/* Top Breadcrumb Bar: < Bots 设置 / {selectedBot.name} */}
                <div className="bot-detail-breadcrumb">
                  <button
                    type="button"
                    className="bot-detail-back-btn"
                    onClick={() => setSelectedBotId("")}
                  >
                    <IconChevronLeft size={15} />
                    <span>Bots 设置</span>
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
                        {selectedBot.isMaster && <span className="pill-tag">主 Bot</span>}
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
                      <span>{editingProfile ? "收起资料" : "编辑资料"}</span>
                    </button>
                  </div>

                  {editingProfile && (
                    <div className="bot-detail-drawer">
                      <div className="form-row-2">
                        <div className="field">
                          <label>显示名称</label>
                          <input
                            value={botName}
                            onChange={(e) => setBotName(e.target.value)}
                            placeholder="Bot 名称"
                          />
                        </div>
                        <div className="field">
                          <label>一句话职责定位</label>
                          <input
                            value={botRole}
                            onChange={(e) => setBotRole(e.target.value)}
                            placeholder="例如：代码架构师 / 全栈开发助手"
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
                          取消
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
                              "Bot 资料已更新"
                            );
                            setEditingProfile(false);
                          }}
                        >
                          <IconCheck size={13} /> 保存资料
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Group 1: 智能体 */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">智能体</div>
                  <div className="bot-ios-card">
                    <InspectorSelectRow
                      icon={<IconBot size={15} />}
                      label="智能体"
                      value={selectedBot.runtimeType}
                      displayIcon={<RuntimeBrandIcon type={selectedBot.runtimeType} size={14} />}
                      displayValue={
                        RUNTIME_DISPLAY_NAMES[selectedBot.runtimeType] || selectedBot.runtimeType
                      }
                      options={runtimeChoices}
                      popoverTitle="选择底层智能体 CLI"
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
                          `已切换智能体为 ${RUNTIME_DISPLAY_NAMES[nextRuntime] || nextRuntime}`
                        );
                      }}
                    />

                    {selectedRuntimeModels.length > 0 && !editingModel ? (
                      <InspectorSelectRow
                        icon={<IconSparkles size={15} />}
                        label="模型"
                        value={configuredModel ?? ""}
                        displayValue={
                          configuredModelOption?.label ||
                          configuredModel ||
                          defaultRuntimeModel?.label ||
                          defaultRuntimeModel?.id ||
                          "CLI 默认"
                        }
                        options={modelChoices}
                        popoverTitle="选择默认模型"
                        popoverWidth={300}
                        searchable={selectedRuntimeModels.length >= 6}
                        searchPlaceholder="搜索模型..."
                        disabled={botSaving}
                        footerAction={{
                          label: "手动输入模型 ID...",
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
                        <span className="bot-ios-row-label">模型</span>
                        <span className="bot-ios-row-val mono">
                          {selectedBot.runtimeConfig.model || "CLI 默认"}
                        </span>
                        <IconChevronRight size={14} className="bot-row-chevron" />
                      </button>
                    )}

                    {editingModel && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">
                          指定模型 ID（留空则沿用本机 CLI 默认模型）
                        </div>
                        <div className="override-row" style={{ marginTop: 6 }}>
                          <input
                            value={botModel}
                            onChange={(e) => setBotModel(e.target.value)}
                            placeholder="例如：claude-sonnet-4-5 / gpt-5.4"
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
                            保存
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => {
                              setBotModel(selectedBot.runtimeConfig.model ?? "");
                              setEditingModel(false);
                            }}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    <InspectorSelectRow
                      icon={<IconBrain size={15} />}
                      label="思考强度"
                      value={effortState.configuredEffort ?? ""}
                      displayValue={effortState.displayValue}
                      options={effortState.selectOptions}
                      popoverTitle="选择默认思考强度"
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
                            ? `默认思考强度已设为 ${formatBotReasoningEffortLabel(nextEffort, effortState.effortOptions)}`
                            : "已恢复模型默认思考强度"
                        );
                      }}
                    />

                    <InspectorSelectRow
                      icon={<IconShieldSafe size={15} />}
                      label="新建会话权限"
                      value={selectedBot.sessionApprovalPolicy ?? ""}
                      displayValue={
                        selectedBot.sessionApprovalPolicy
                          ? APPROVAL_LABELS[selectedBot.sessionApprovalPolicy]
                          : `跟随全局（${APPROVAL_LABELS[globalDefaultApprovalPolicy]}）`
                      }
                      options={approvalChoices}
                      popoverTitle="新建会话默认权限（可按 Bot 覆盖）"
                      popoverWidth={310}
                      disabled={botSaving}
                      onChange={(val) => {
                        if (!val) {
                          void patchSelectedBot(
                            { sessionApprovalPolicy: null },
                            `已设为跟随全局默认（${APPROVAL_LABELS[globalDefaultApprovalPolicy]}）`
                          );
                          return;
                        }
                        const next = val as ApprovalPolicy;
                        void patchSelectedBot(
                          { sessionApprovalPolicy: next, approvalPolicy: next },
                          `此 Bot 新建会话默认权限已设为「${APPROVAL_LABELS[next]}」`
                        );
                      }}
                    />

                    <div className="bot-ios-row static">
                      <span className="bot-ios-row-icon">
                        <IconTerminal size={15} />
                      </span>
                      <span className="bot-ios-row-label">电脑</span>
                      <span className="bot-ios-row-val">
                        {formatPlatformHost(props.systemInfo?.platform)}
                      </span>
                    </div>

                    <div className="bot-ios-row static">
                      <span className="bot-ios-row-icon">
                        <IconCheck size={15} />
                      </span>
                      <span className="bot-ios-row-label">设为默认主 Bot</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={selectedBot.isMaster}
                        aria-label="设为默认主 Bot"
                        disabled={botSaving}
                        className={`switch-btn ${selectedBot.isMaster ? "on" : ""}`}
                        onClick={() =>
                          void patchSelectedBot(
                            { isMaster: !selectedBot.isMaster },
                            !selectedBot.isMaster ? "已设为默认主 Bot" : "已取消默认主 Bot"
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
                        <span className="bot-ios-row-label">跨 Bot 会话内容查找</span>
                        <span className="bot-ios-row-desc">
                          {selectedBot.isMaster
                            ? "主 Bot 默认可检索全部 Bot 的历史会话内容"
                            : "允许在长期记忆未命中时，检索其他 Bot 的历史对话内容"}
                        </span>
                      </div>
                      {selectedBot.isMaster ? (
                        <span className="pill-tag">主 Bot 默认开启</span>
                      ) : (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(selectedBot.allowCrossBotSearch)}
                          aria-label="允许跨 Bot 会话内容查找"
                          disabled={botSaving}
                          className={`switch-btn ${selectedBot.allowCrossBotSearch ? "on" : ""}`}
                          onClick={() =>
                            void patchSelectedBot(
                              { allowCrossBotSearch: !selectedBot.allowCrossBotSearch },
                              !selectedBot.allowCrossBotSearch
                                ? "已允许此 Bot 检索其他 Bot 的会话内容"
                                : "已限制此 Bot 仅检索自身参与的会话"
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
                      <span className="bot-ios-row-label">已启用</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={selectedBot.enabled}
                        aria-label="启用或停用此 Bot"
                        disabled={botSaving}
                        className={`switch-btn ${selectedBot.enabled ? "on" : ""}`}
                        onClick={() =>
                          void patchSelectedBot(
                            { enabled: !selectedBot.enabled },
                            selectedBot.enabled ? "已停用此 Bot" : "已启用此 Bot"
                          )
                        }
                      >
                        <span className="switch-knob" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Group 2: 工作区（Project） */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">工作区</div>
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
                        <span className="bot-ios-row-label">绑定工作区目录</span>
                        <span className="bot-ios-row-desc">
                          可选。留空则使用该 Bot 独立隔离的工作区目录。
                        </span>
                      </span>
                      <span
                        className="bot-ios-pill-val mono"
                        title={effectiveWorkspace || "独立默认工作区"}
                      >
                        {selectedBot.workspaceRoot
                          ? compactPathLabel(selectedBot.workspaceRoot)
                          : "独立默认"}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {editingWorkspace && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">
                          本地项目目录路径（留空则自动使用独立目录；人设、记忆与聊天记录不受影响）
                        </div>
                        <div className="override-row" style={{ marginTop: 6 }}>
                          <input
                            value={botWorkspace}
                            onChange={(e) => setBotWorkspace(e.target.value)}
                            placeholder={
                              effectiveWorkspace || "例如：D:\\Desktop\\MyProject"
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
                                      ? `，跳过 ${res.migration.skipped} 个同名文件`
                                      : "";
                                  details.push(`已复制 ${res.migration.copied} 个文件${skipPart}`);
                                }
                                if (res.sessionReset) {
                                  details.push("已重置主会话");
                                }
                                const baseMsg = botWorkspace.trim()
                                  ? "已绑定工作区目录"
                                  : "已恢复独立默认工作区";
                                props.onToast(
                                  details.length > 0
                                    ? `${baseMsg}（${details.join("；")}）`
                                    : baseMsg
                                );
                                setEditingWorkspace(false);
                                setMigrateWorkspaceFiles(false);
                              } catch (err) {
                                props.onToast(err instanceof Error ? err.message : "保存工作区失败");
                              } finally {
                                setBotSaving(false);
                              }
                            }}
                          >
                            {botSaving ? "处理中..." : "保存"}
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
                            取消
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
                                同时复制旧工作区文件到新目录
                              </span>
                              <span className="bot-ws-check-hint">
                                仅复制目标目录中不存在的文件，不覆盖同名文件、不删除原目录，自动跳过 .git / node_modules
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
                                保存后重置当前主会话，使新工作区立即生效
                              </span>
                            </span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Group 3: 计划与自动化 */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">计划</div>
                  <div className="bot-ios-card">
                    {botAutomations.map((auto) => (
                      <div key={auto.id} className="bot-ios-row static multiline">
                        <span className="bot-ios-row-icon">
                          <IconClock size={15} />
                        </span>
                        <span className="bot-ios-row-text">
                          <span className="bot-ios-row-label">{auto.name}</span>
                          <span className="bot-ios-row-desc mono">
                            {formatAutomationSchedule(auto)}
                            {auto.nextRunAt ? ` · 下次运行 ${new Date(auto.nextRunAt).toLocaleString()}` : ""}
                          </span>
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={auto.enabled}
                          aria-label={`切换计划任务 ${auto.name}`}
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
                                  ? `已开启计划「${auto.name}」`
                                  : `已暂停计划「${auto.name}」`
                              );
                            } catch (err) {
                              props.onToast(err instanceof Error ? err.message : "更新计划失败");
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
                        {botAutomations.length > 0 ? "管理全部自动化与巡检" : "定时巡视与自动化"}
                      </span>
                      <span className="bot-ios-row-val">
                        {botAutomations.length > 0
                          ? `${botAutomations.filter((a) => a.enabled).length}/${botAutomations.length} 已开启`
                          : "未配置"}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>
                  </div>
                </div>

                {/* Group 4: 灵魂与记忆 */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">灵魂与记忆</div>
                  <div className="bot-ios-card">
                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => setEditingSoul((v) => !v)}
                    >
                      <span className="bot-ios-row-icon">
                        <IconSmile size={15} />
                      </span>
                      <span className="bot-ios-row-label">灵魂</span>
                      <span className="bot-ios-row-val mono">SOUL.md</span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {editingSoul && (
                      <div className="bot-detail-drawer">
                        <div className="cli-drawer-label">
                          人设与行为准则（写入该 Bot 的 SOUL.md）
                        </div>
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
                              void copyText(selectedBot.personaPath, "已复制 SOUL.md 路径")
                            }
                          >
                            复制文件路径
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
                              取消
                            </button>
                            <button
                              type="button"
                              className="btn primary sm"
                              disabled={botSaving}
                              onClick={async () => {
                                await patchSelectedBot({ persona: botPersona }, "SOUL.md 已保存");
                                setEditingSoul(false);
                              }}
                            >
                              <IconCheck size={13} /> 保存灵魂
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
                      <span className="bot-ios-row-label">Bot 专属记忆</span>
                      <span className="bot-ios-row-val">
                        {botMemories.length > 0 ? `${botMemories.length} 条记录` : "SQLite 托管"}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {showMemoryPreview && (
                      <div className="bot-detail-drawer">
                        <div className="path-row" style={{ marginBottom: 8 }}>
                          <span className="path-label">存储引擎</span>
                          <code className="path-val">SQLite 双层记忆（全局个人 + Bot 专属）</code>
                        </div>
                        {botMemories.length === 0 ? (
                          <div className="bot-memory-empty">
                            暂无 Bot 专属记忆。可在右侧检查器「长期记忆」面板管理全局个人记忆或导入 DSH 备份。
                          </div>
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

                {/* Group 5: 访问权限与扩展 */}
                <div className="bot-detail-group">
                  <div className="bot-group-heading">访问权限</div>
                  <div className="bot-ios-card">
                    <button
                      type="button"
                      className="bot-ios-row"
                      onClick={() => props.onTabChange("mcp")}
                    >
                      <span className="bot-ios-row-icon">
                        <IconPlug size={15} />
                      </span>
                      <span className="bot-ios-row-label">连接器（MCP）</span>
                      <span className="bot-ios-row-val">
                        {totalConnectors > 0 ? `${totalConnectors}` : "无"}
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
                      <span className="bot-ios-row-label">技能</span>
                      <span className="bot-ios-row-val">
                        {botSkillsCount > 0 ? `${botSkillsCount}` : "无"}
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
                      <span className="bot-ios-row-label">本地文件与路径</span>
                      <span className="bot-ios-row-val">
                        {showLocalPaths ? "收起" : "查看"}
                      </span>
                      <IconChevronRight size={14} className="bot-row-chevron" />
                    </button>

                    {showLocalPaths && (
                      <div className="bot-detail-drawer">
                        <div className="bot-paths-box" style={{ marginTop: 0 }}>
                          <div className="path-row">
                            <span className="path-label">人设文件</span>
                            <code className="path-val">{selectedBot.personaPath}</code>
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() =>
                                void copyText(selectedBot.personaPath, "已复制人设路径")
                              }
                            >
                              复制
                            </button>
                          </div>
                          <div className="path-row">
                            <span className="path-label">记忆文件</span>
                            <code className="path-val">{selectedBot.memoryPath}</code>
                            <button
                              type="button"
                              className="btn-link"
                              onClick={() =>
                                void copyText(selectedBot.memoryPath, "已复制记忆路径")
                              }
                            >
                              复制
                            </button>
                          </div>
                          <div className="path-row">
                            <span className="path-label">实际工作区</span>
                            <code className="path-val">
                              {effectiveWorkspace || "独立默认工作区"}
                            </code>
                            {effectiveWorkspace && (
                              <button
                                type="button"
                                className="btn-link"
                                onClick={() =>
                                  void copyText(effectiveWorkspace, "已复制工作区路径")
                                }
                              >
                                复制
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
                      <span>删除 Bot...</span>
                    </button>
                  ) : (
                    <div className="bot-delete-confirm-bar">
                      <span className="bot-delete-confirm-text">
                        确认永久删除 Bot「{selectedBot.name}」？此操作不可撤销。
                      </span>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={botSaving}
                          onClick={() => setConfirmDeleteBot(false)}
                        >
                          取消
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
                              props.onToast(`已删除 Bot「${name}」`);
                            } finally {
                              setBotSaving(false);
                              setConfirmDeleteBot(false);
                            }
                          }}
                        >
                          确认删除
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* ── Tab 4: 通知 ── */}
          {props.activeTab === "notifications" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>通知与系统提醒</h3>
                  <p>
                    管理应用内通知中心、桌面系统通知、提示音以及各会话的静音规则。
                  </p>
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
                      title: "haoAgent 测试通知",
                      body: "系统通知已连通，后续审批与长任务结束会在此提醒。",
                      silent: !notifPrefs.sound,
                    });
                    if (ok) {
                      props.onToast("已发送测试系统通知");
                    } else {
                      props.onToast(
                        isDesktopNotifyAvailable()
                          ? "当前环境不支持或未开启系统通知"
                          : "浏览器通知未授权或当前环境不支持"
                      );
                    }
                  }}
                >
                  发送测试通知
                </button>
              </div>

              <div className="settings-card">
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  系统通知策略
                </div>

                <div className="notif-setting-list">
                  <div className="notif-setting-row">
                    <div className="notif-setting-copy">
                      <div className="notif-setting-label">启用系统通知</div>
                      <div className="notif-setting-desc">
                        通过桌面或浏览器原生弹窗提醒待处理审批与完成的会话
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
                      <div className="notif-setting-label">提示音</div>
                      <div className="notif-setting-desc">
                        关闭后将以静音模式弹出系统通知
                      </div>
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
                      <div className="notif-setting-label">仅在窗口未聚焦或不在该会话时弹出</div>
                      <div className="notif-setting-desc">
                        正在当前会话中观看输出时保持静默，避免重复打扰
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
                      <div className="notif-setting-label">完成通知最短耗时（秒）</div>
                      <div className="notif-setting-desc">
                        仅当单轮对话耗时达到该阈值时才弹出系统通知（设为 0 表示每次完成都弹出）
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
                            "耗时阈值已保存"
                          );
                        }}
                      >
                        保存
                      </button>
                    </div>
                  </div>

                  {!isDesktopNotifyAvailable() && (
                    <div className="notif-setting-row">
                      <div className="notif-setting-copy">
                        <div className="notif-setting-label">浏览器通知权限</div>
                        <div className="notif-setting-desc">
                          当前权限状态：
                          {browserPerm === "granted"
                            ? "已授权"
                            : browserPerm === "denied"
                              ? "已拒绝（请在浏览器站点设置中开启）"
                              : browserPerm === "default"
                                ? "尚未授权"
                                : "当前浏览器不支持 Notification API"}
                        </div>
                      </div>
                      {browserPerm !== "granted" && browserPerm !== "unsupported" && (
                        <button
                          type="button"
                          className="btn primary sm"
                          onClick={async () => {
                            const next = await requestBrowserPermission();
                            setBrowserPerm(next);
                            if (next === "granted") props.onToast("浏览器通知已授权");
                          }}
                        >
                          授权浏览器通知
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-title" style={{ marginBottom: 10 }}>
                  事件通知开关
                </div>
                <table className="notif-matrix-table">
                  <thead>
                    <tr>
                      <th>事件类型</th>
                      <th>应用内</th>
                      <th>系统通知</th>
                    </tr>
                  </thead>
                  <tbody>
                    {NOTIFICATION_KINDS.map((kind) => {
                      const meta = NOTIFICATION_KIND_META[kind];
                      const pref = notifPrefs.kinds[kind];
                      const inAppChecked = meta.lockInApp ? true : pref.inApp;
                      return (
                        <tr key={kind}>
                          <td>
                            <div className="notif-matrix-label">{meta.label}</div>
                            <div className="notif-matrix-desc">{meta.desc}</div>
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={inAppChecked}
                              disabled={Boolean(meta.lockInApp) || savingNotif}
                              aria-label={`${meta.label} 应用内通知`}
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
                              aria-label={`${meta.label} 系统通知`}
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
                  已静音会话 ({notifPrefs.mutedChannelIds.length})
                </div>
                {notifPrefs.mutedChannelIds.length === 0 ? (
                  <p className="settings-card-desc">
                    暂无静音会话。你可以在左侧栏右键任意会话或群聊选择“静音通知”（审批与待确认提议仍会保留提醒）。
                  </p>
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
                              "已取消该会话静音"
                            )
                          }
                        >
                          取消静音
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ── Tab 5: 外观 ── */}
          {props.activeTab === "appearance" && (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>{t("settings.appearance.title")}</h3>
                  <p>{t("settings.appearance.description")}</p>
                </div>
              </div>

              <ThemeAccentSettings />

              <LanguageSettings />

              <div className="cli-group-header" style={{ marginTop: 24 }}>
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.chat.sectionTitle", "聊天外观")}</h4>
                  <span className="status-pill muted">{t("settings.appearance.chat.badge", "仅影响聊天与输入框")}</span>
                </div>
              </div>

              <div className="settings-card">
                <div className="bgfx-setting-stack" style={{ marginTop: 0 }}>
                  <div className="bgfx-setting-row" style={{ paddingTop: 0, borderTop: "none" }}>
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.fontLabel", "字体")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.fontDesc", "选择字体，或输入本机已安装的字体名；未安装的字体不可选。")}
                      </div>
                    </div>
                    <div className="chat-font-select">
                      <InspectorCompactSelect
                        ariaLabel={t("settings.appearance.chat.fontAria", "聊天字体")}
                        popoverTitle={t("settings.appearance.chat.fontPopoverTitle", "选择聊天字体")}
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
                        <div className="bgfx-setting-label">{t("settings.appearance.chat.customFontLabel", "自定义字体名")}</div>
                        <div className="bgfx-setting-desc">
                          {t("settings.appearance.chat.customFontDesc", "填写本机已安装字体在系统中的准确名称，留空则回退到系统默认")}
                        </div>
                      </div>
                      <div className="bgfx-text-row" style={{ width: 260 }}>
                        <input
                          className="field-input-inline"
                          type="text"
                          maxLength={64}
                          placeholder={t("settings.appearance.chat.customFontPlaceholder", "例如：Microsoft YaHei")}
                          aria-label={t("settings.appearance.chat.customFontLabel", "自定义聊天字体名称")}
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
                    <div className="bgfx-setting-label">{t("settings.appearance.chat.fontPreviewLabel", "字体预览")}</div>
                    <div
                      className="chat-font-preview"
                      style={{
                        fontFamily: normalizeFontName(fontNameDraft) ? resolveUiFont(fontNameDraft) : "var(--ct-font-serif)",
                        fontSize: `${chatAppearance.fontSize}px`,
                        lineHeight: chatAppearance.lineHeight,
                      }}
                    >
                      {t("settings.appearance.chat.fontPreviewLine1", "这段文字用于预览聊天字体 fontFamily")}
                      <br />
                      {t("settings.appearance.chat.fontPreviewLine2", "较长回复会按所选宽度换行显示。")}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.fontSizeLabel", "文字大小")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.fontSizeDesc", { size: DEFAULT_CHAT_APPEARANCE.fontSize, defaultValue: `消息、工具活动与输入框的字号，默认 ${DEFAULT_CHAT_APPEARANCE.fontSize}px` })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.fontSize}
                      min={CHAT_FONT_SIZE_MIN}
                      max={CHAT_FONT_SIZE_MAX}
                      step={0.5}
                      ariaLabel={t("settings.appearance.chat.fontSizeLabel", "聊天文字大小")}
                      unit="px"
                      onCommit={(fontSize) => updateChatAppearance({ fontSize })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.codeFontSizeLabel", "代码文字大小")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.codeFontSizeDesc", { size: DEFAULT_CHAT_APPEARANCE.codeFontSize, defaultValue: `代码块与行内代码的字号，默认 ${DEFAULT_CHAT_APPEARANCE.codeFontSize}px` })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.codeFontSize}
                      min={CHAT_CODE_FONT_SIZE_MIN}
                      max={CHAT_CODE_FONT_SIZE_MAX}
                      step={0.5}
                      ariaLabel={t("settings.appearance.chat.codeFontSizeLabel", "代码文字大小")}
                      unit="px"
                      onCommit={(codeFontSize) => updateChatAppearance({ codeFontSize })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.lineHeightLabel", "行高")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.lineHeightDesc", { value: DEFAULT_CHAT_APPEARANCE.lineHeight, defaultValue: `消息段落与列表的行间距，默认 ${DEFAULT_CHAT_APPEARANCE.lineHeight}` })}
                      </div>
                    </div>
                    <ChatNumberField
                      value={chatAppearance.lineHeight}
                      min={CHAT_LINE_HEIGHT_MIN}
                      max={CHAT_LINE_HEIGHT_MAX}
                      step={0.05}
                      ariaLabel={t("settings.appearance.chat.lineHeightLabel", "聊天行高")}
                      onCommit={(lineHeight) => updateChatAppearance({ lineHeight })}
                    />
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.widthLabel", "宽度")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.chat.widthDesc", "消息与输入框在宽窗格中可以扩展到的最大宽度")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.chat.widthLabel", "聊天阅读宽度")}>
                      {CHAT_READING_WIDTH_OPTIONS.map((opt) => {
                        const active = chatAppearance.readingWidth === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateChatAppearance({ readingWidth: opt.value as ChatReadingWidth })}
                          >
                            {t(`settings.appearance.chat.widths.${opt.value}`, opt.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.chat.resetLabel", "重置聊天外观")}</div>
                      <div className="bgfx-setting-desc">{t("settings.appearance.chat.resetDesc", "恢复上述默认设置")}</div>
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
                      {t("actions.reset", "重置")}
                    </button>
                  </div>
                </div>
              </div>

              <div className="cli-group-header" style={{ marginTop: 24 }}>
                <div className="cli-group-title-wrap">
                  <h4>{t("settings.appearance.bgfx.sectionTitle", "背景动效")}</h4>
                  <span className={`status-pill ${bgfxPrefs.enabled ? "ok" : "muted"}`}>
                    {bgfxPrefs.enabled ? t("status.enabled", "已开启") : t("status.disabled", "已关闭")}
                  </span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.bgfx.enableTitle", "启用背景动效")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.bgfx.enableDesc", "在工作台底部显示一层动态背景，仅保存在本机。系统开启“减少动态效果”时自动停帧。")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${bgfxPrefs.enabled ? "on" : ""}`}
                    onClick={() => updateBgFxPrefs({ enabled: !bgfxPrefs.enabled })}
                    aria-label={t("settings.appearance.bgfx.enableTitle", "切换背景动效")}
                    aria-pressed={bgfxPrefs.enabled}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>

                {prefersReducedMotion && (
                  <p className="bgfx-reduced-note">
                    {t("settings.appearance.bgfx.reducedNote", "系统已开启减少动态效果，背景将保持静止")}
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
                    <div className="bgfx-setting-label">{t("settings.appearance.bgfx.modeLabel", "动效样式")}</div>
                    <div className="bgfx-mode-grid">
                      {BGFX_MODE_OPTIONS.map((item) => {
                        const active = bgfxPrefs.mode === item.mode;
                        return (
                          <button
                            key={item.mode}
                            type="button"
                            className={`bgfx-mode-card ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ mode: item.mode, enabled: true })}
                          >
                            <span className="bgfx-mode-name">{t(`settings.appearance.bgfx.modes.${item.mode}.label`, item.label)}</span>
                            <span className="bgfx-mode-desc">{t(`settings.appearance.bgfx.modes.${item.mode}.desc`, item.desc)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {bgfxPrefs.mode === "text" && (
                    <div className="bgfx-setting-block">
                      <label className="bgfx-setting-label" htmlFor="bgfx-custom-text-input">
                        {t("settings.appearance.bgfx.customTextLabel", "自定义文字")}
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
                          {t("actions.restoreDefault", "恢复默认")}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.scopeLabel", "显示范围")}</div>
                      <div className="bgfx-setting-desc">
                        {bgfxPrefs.scope === "workbench"
                          ? t("settings.appearance.bgfx.scopeWorkbenchDesc", "横跨左侧会话栏、中央画布与右侧检查器，动效空间更开阔")
                          : t("settings.appearance.bgfx.scopeChatDesc", "仅在中央聊天消息区显示，左右侧栏保持实体底色")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.scopeLabel", "背景动效显示范围")}>
                      {BGFX_SCOPE_OPTIONS.map((opt) => {
                        const active = bgfxPrefs.scope === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ scope: opt.value })}
                          >
                            {t(`settings.appearance.bgfx.scopes.${opt.value}`, opt.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.fileViewLabel", "打开文件时")}</div>
                      <div className="bgfx-setting-desc">
                        {bgfxPrefs.fileViewMode === "sides"
                          ? bgfxPrefs.scope === "workbench"
                            ? t("settings.appearance.bgfx.fileViewSidesWorkbenchDesc", "中央文件面板保持纯白清晰，鱼群优先在左右侧栏游动")
                            : t("settings.appearance.bgfx.fileViewSidesChatDesc", "当前范围为“仅聊天区”，无侧栏可展示，打开文件时将自动隐藏")
                          : bgfxPrefs.fileViewMode === "translucent"
                            ? t("settings.appearance.bgfx.fileViewTranslucentDesc", "文件预览与编辑器背景轻度半透明，动效从内容下方柔和透出")
                            : t("settings.appearance.bgfx.fileViewOffDesc", "切换到文件标签时暂停并隐藏动效，专注阅读与编辑")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.fileViewLabel", "打开文件时的背景动效")}>
                      {BGFX_FILE_VIEW_OPTIONS.map((opt) => {
                        const active = bgfxPrefs.fileViewMode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ fileViewMode: opt.value })}
                          >
                            {t(`settings.appearance.bgfx.fileViews.${opt.value}`, opt.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.intensityLabel", "强度")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.bgfx.intensityDesc", "柔和强度更利于专注阅读，标准强度呈现更清晰的画面层次")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.bgfx.intensityLabel", "背景动效强度")}>
                      {BGFX_INTENSITY_OPTIONS.map((opt) => {
                        const active = bgfxPrefs.intensity === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            className={`bgfx-seg-btn ${active ? "active" : ""}`}
                            aria-pressed={active}
                            onClick={() => updateBgFxPrefs({ intensity: opt.value })}
                          >
                            {t(`settings.appearance.bgfx.intensities.${opt.value}`, opt.label)}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.bgfx.dimLabel", "阅读区淡化")}</div>
                      <div className="bgfx-setting-desc">{t("settings.appearance.bgfx.dimDesc", "降低消息阅读列下方的动效对比度")}</div>
                    </div>
                    <button
                      type="button"
                      className={`switch-btn ${bgfxPrefs.dimReadingColumn ? "on" : ""}`}
                      onClick={() =>
                        updateBgFxPrefs({ dimReadingColumn: !bgfxPrefs.dimReadingColumn })
                      }
                      aria-label={t("settings.appearance.bgfx.dimLabel", "切换阅读区淡化")}
                      aria-pressed={bgfxPrefs.dimReadingColumn}
                    >
                      <span className="switch-knob" />
                    </button>
                  </div>

                  {isPondBgMode(bgfxPrefs.mode) && (
                    <div className="bgfx-setting-row">
                      <div className="bgfx-setting-copy">
                        <div className="bgfx-setting-label">{t("settings.appearance.bgfx.heartLabel", "爱心游动")}</div>
                        <div className="bgfx-setting-desc">
                          {t("settings.appearance.bgfx.heartDesc", "也可在聊天区空白处 Shift+单击或三连击")}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => triggerHeartDance()}
                      >
                        {t("settings.appearance.bgfx.heartButton", "♥ 爱心游动")}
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
                  <h4>{t("settings.appearance.thought.sectionTitle", "思考自动翻译")}</h4>
                  <span
                    className={`status-pill ${thoughtTranslationPrefs.enabled ? "ok" : "muted"}`}
                  >
                    {thoughtTranslationPrefs.enabled ? t("status.enabled", "已开启") : t("status.disabled", "已关闭")}
                  </span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.thought.enableTitle", "自动翻译思考过程")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.thought.enableDesc", "开启后，新建会话与当前会话展开的思考内容（含流式自动展开）会按以下默认配置自动翻译，无需每次重复确认。思考内容将发送给所选服务，可能包含私有代码或对话细节；匿名接口无需登录或 API Key，可能限流或拒绝请求。")}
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
                    aria-label={t("settings.appearance.thought.enableTitle", "切换思考自动翻译")}
                    aria-pressed={thoughtTranslationPrefs.enabled}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>

                <div className="bgfx-setting-stack">
                  <div className="bgfx-setting-row">
                    <div className="bgfx-setting-copy">
                      <div className="bgfx-setting-label">{t("settings.appearance.thought.providerLabel", "翻译服务")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.thought.providerDesc", "思考自动翻译及手动点击“翻译思考”时默认使用的匿名翻译接口")}
                      </div>
                    </div>
                    <div className="bgfx-seg-group" role="group" aria-label={t("settings.appearance.thought.providerLabel", "思考翻译服务")}>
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
                      <div className="bgfx-setting-label">{t("settings.appearance.thought.targetLabel", "目标语言")}</div>
                      <div className="bgfx-setting-desc">
                        {t("settings.appearance.thought.targetDesc", "翻译思考过程时默认输出的目标语言")}
                      </div>
                    </div>
                    <div className="thought-settings-select">
                      <InspectorCompactSelect
                        ariaLabel={t("settings.appearance.thought.targetLabel", "思考翻译目标语言")}
                        popoverTitle={t("settings.appearance.thought.targetLabel", "选择目标语言")}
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
                  <h4>{t("settings.appearance.composer.sectionTitle", "输入框辅助")}</h4>
                  <span className="status-pill muted">{t("settings.appearance.composer.badge", "模型调用 · 可随时关闭")}</span>
                </div>
              </div>

              <div className="settings-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">{t("settings.appearance.composer.suggestionsTitle", "下一步建议")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.suggestionsDesc", "每轮 Bot 回复结束后，根据最近对话与刚改动的文件生成 1–4 条可点击的后续动作。点击只填入输入框，不会直接发送。最近对话与文件路径会发送给你当前会话使用的模型；同一会话同一时间只生成一次。")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.suggestions ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ suggestions: !composerAssistPrefs.suggestions })}
                    aria-label={t("settings.appearance.composer.suggestionsTitle", "切换下一步建议")}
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
                      <span className="settings-card-title">{t("settings.appearance.composer.enhanceTitle", "提示词增强")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.enhanceDesc", "在输入框按 Ctrl+J 或点 ✦ 按钮，把含糊草稿改写成更清晰的提示词，并结合上下文补全指代。结果先以「原草稿 / 增强后」对比展示，由你决定是否替换，绝不会自动改写输入框。")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.enhance ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ enhance: !composerAssistPrefs.enhance })}
                    aria-label={t("settings.appearance.composer.enhanceTitle", "切换提示词增强")}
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
                      <span className="settings-card-title">{t("settings.appearance.composer.ghostTitle", "打字时文末补全")}</span>
                    </div>
                    <p className="settings-card-desc">
                      {t("settings.appearance.composer.ghostDesc", "输入途中在文末显示淡色续写，按 Tab 接受。完全基于规则匹配、不调用模型，命中率低且容易干扰输入，默认关闭。")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`switch-btn ${composerAssistPrefs.ghostCompletion ? "on" : ""}`}
                    onClick={() => void updateComposerAssist({ ghostCompletion: !composerAssistPrefs.ghostCompletion })}
                    aria-label={t("settings.appearance.composer.ghostTitle", "切换打字时文末补全")}
                    aria-pressed={composerAssistPrefs.ghostCompletion}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ── Tab 6: 存储与路径 ── */}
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
              { key: "session", label: "会话 / 项目", hint: "会话或项目单独指定", dim: true },
              { key: "bot", label: "Bot 工作区", hint: "Bot 设置里指定" },
              { key: "global", label: "全局默认", hint: savedDefault ? "本页设置" : "未设置" },
              { key: "fallback", label: "Bot 独立目录", hint: "bots/<botId>/workspace" },
            ];
            const dataTree = [
              {
                key: "bots",
                name: "bots/",
                desc: "每个 Bot 的人设、记忆、技能与独立工作区",
                path: props.systemInfo?.botsDir || "",
              },
              {
                key: "groups",
                name: "groups/",
                desc: "群聊的共享工作区",
                path: props.systemInfo?.groupsDir || "",
              },
              {
                key: "worktrees",
                name: "worktrees/",
                desc: "Bot 会话的 Git Worktree；项目内位于 <项目>/.haoagent/worktrees",
                path: props.systemInfo?.dataDir ? joinPath(props.systemInfo.dataDir, "worktrees") : "",
              },
              {
                key: "db",
                name: "haoagent.db",
                desc: "配置、会话与记忆索引数据库",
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
                  setDefaultWsError("已保存到 Daemon，但刷新界面失败，请稍后重试");
                  return;
                }
                props.onToast(
                  draftCheck.value
                    ? `全局默认工作区已保存，之后新建的会话将使用 ${draftCheck.value}`
                    : "已清除全局默认工作区，之后新建的会话恢复使用每个 Bot 的独立目录"
                );
              } catch (err) {
                setDefaultWsError(err instanceof Error ? err.message : "保存失败");
              } finally {
                setDefaultWsSaving(false);
              }
            };
            const openDataDir = async () => {
              try {
                await api.openMemoryFolder();
              } catch (err) {
                props.onToast(err instanceof Error ? err.message : "无法打开数据目录");
              }
            };
            return (
            <div className="settings-section">
              <div className="settings-section-head">
                <div>
                  <h3>存储与本地路径</h3>
                  <p>
                    所有配置、独立记忆与工作区均保存在你的本机磁盘。根目录由环境变量{" "}
                    <code>HAOAGENT_DATA_DIR</code> 决定，当前为{" "}
                    <code>{props.systemInfo?.dataDir || "~/.haoagent"}</code>。
                  </p>
                </div>
              </div>

              {/* 1. 工作区解析：全页唯一的设置项，视觉最重 */}
              <div className="settings-card storage-card">
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title-row">
                      <span className="settings-card-title">全局默认工作区</span>
                      <span className={`storage-pill ${savedDefault ? "on" : ""}`}>
                        {savedDefault ? "已设置" : "未设置"}
                      </span>
                    </div>
                    <p className="settings-card-desc">
                      Bot 和会话都没有单独指定工作区时使用。修改只影响之后新建的会话，已启动的会话保持原工作目录。群聊不使用此项，始终使用自己的共享工作区。
                    </p>
                  </div>
                </div>

                <div className="storage-chain" role="list" aria-label="工作区解析顺序">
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
                  <span className="storage-example-text">以</span>
                  {props.bots.length > 1 ? (
                    <div className="storage-example-select">
                      <InspectorCompactSelect
                        ariaLabel="选择用于预览的 Bot"
                        popoverTitle="预览 Bot"
                        value={exampleBot?.id ?? ""}
                        options={props.bots.map((b) => ({
                          value: b.id,
                          label: b.name,
                          sublabel: b.workspaceRoot ? "已单独指定工作区" : "未指定工作区",
                        }))}
                        onChange={setStorageBotId}
                      />
                    </div>
                  ) : (
                    <span className="storage-example-bot">{exampleBot?.name || "Bot"}</span>
                  )}
                  <span className="storage-example-text">的新主会话为例，当前解析到</span>
                  <code className="storage-example-path">
                    {outcome.examplePath || "未确定（数据目录尚未就绪）"}
                  </code>
                </div>

                <div className="storage-input-row">
                  <input
                    value={defaultWsDraft}
                    aria-label="全局默认工作区目录"
                    aria-invalid={!draftCheck.ok}
                    onChange={(e) => {
                      setDefaultWsDraft(e.target.value);
                      if (defaultWsError) setDefaultWsError("");
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter" && dirty && !defaultWsSaving) void saveDefaultWorkspace();
                    }}
                    placeholder="留空：每个 Bot 使用各自独立的 workspace 目录"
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
                          setDefaultWsError(err instanceof Error ? err.message : "无法打开目录选择器");
                        }
                      }}
                    >
                      <IconFolder size={13} /> 浏览
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary sm"
                    disabled={!dirty || defaultWsSaving}
                    onClick={() => void saveDefaultWorkspace()}
                  >
                    {defaultWsSaving ? "保存中…" : "保存"}
                  </button>
                </div>

                {!draftCheck.ok ? (
                  <p className="storage-hint is-error">{draftCheck.reason}</p>
                ) : defaultWsError ? (
                  <p className="storage-hint is-error">{defaultWsError}</p>
                ) : dirty && draftOutcome ? (
                  <p className="storage-hint">
                    {draftOutcome.activeStep === "global"
                      ? `保存后：${exampleBot?.name || "该 Bot"} 的新会话将使用 ${draftOutcome.examplePath}`
                      : draftOutcome.activeStep === "bot"
                        ? `不会生效：${exampleBot?.name || "该 Bot"} 已单独指定工作区 ${draftOutcome.examplePath}`
                        : "保存后：恢复为每个 Bot 各自的独立目录"}
                  </p>
                ) : (
                  <p className="storage-hint">只校验路径格式，不会检查目录是否存在，请确认路径正确。</p>
                )}
              </div>

              {/* 2. 数据目录结构：只读，默认折叠 */}
              <div className="settings-card" style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="storage-disclosure"
                  aria-expanded={showDataTree}
                  onClick={() => setShowDataTree((v) => !v)}
                >
                  <IconFolder size={15} />
                  <span className="settings-card-title">数据目录结构</span>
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
                          title={`复制 ${item.name} 路径`}
                          aria-label={`复制 ${item.name} 路径`}
                          disabled={!item.path}
                          onClick={() => void copyText(item.path, `已复制 ${item.name} 路径`)}
                        >
                          <IconCopy size={13} />
                        </button>
                      </div>
                    ))}
                    <div className="storage-tree-foot">
                      <button type="button" className="btn sm" onClick={() => void openDataDir()}>
                        <IconExternalLink size={13} /> 在资源管理器中打开数据目录
                      </button>
                      <span className="storage-tree-foot-note">
                        空间占用统计与子目录打开待后续版本提供。
                      </span>
                    </div>
                  </div>
                </Collapsible>
              </div>

              {/* 3. 服务与诊断：端点、版本与一键复制 */}
              <div className="settings-card" style={{ marginTop: 14 }}>
                <div className="settings-card-head">
                  <div>
                    <div className="settings-card-title">服务与诊断</div>
                    <p className="settings-card-desc">
                      反馈问题时附上诊断信息，可以省去手动抄录环境与路径。
                    </p>
                  </div>
                  <div className="settings-card-actions">
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => void copyText(diagnostics, "已复制诊断信息")}
                    >
                      <IconCopy size={13} /> 复制诊断信息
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
                      {daemonStatus === "ok" ? "运行中" : daemonStatus === "down" ? "不可达" : "检测中"}
                    </span>
                  </div>
                  <div className="storage-endpoint">
                    <span className="storage-dot idle" aria-hidden="true" />
                    <span className="storage-endpoint-label">Hub MCP 端点</span>
                    <code className="storage-endpoint-val">
                      {props.systemInfo?.hubMcpUrl || "http://127.0.0.1:18790/mcp"}
                    </code>
                    <span className="storage-endpoint-state">供 Bot 连接</span>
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
        </section>
      </div>

      {/* ── MCP 添加目录弹窗 ── */}
      {showMcpCatalog && (
        <AddMcpCatalogModal
          existingNames={existingMcpNames}
          onClose={() => setShowMcpCatalog(false)}
          onSelectCustom={openBlankCustomMcp}
          onSelectPreset={openPresetCustomMcp}
        />
      )}

      {/* ── 自定义 MCP 服务器弹窗 ── */}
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
