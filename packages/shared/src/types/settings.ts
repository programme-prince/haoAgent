import { z } from "zod";
import { ApprovalPolicySchema, McpServerConfigSchema, type ApprovalPolicy, type MaskedMcpOAuthConfig } from "./bot.js";
import { HooksPreferencesPatchSchema, type HooksPreferences } from "./hooks-settings.js";
import { AfterTurnPreferencesPatchSchema, type AfterTurnPreferences } from "./after-turn.js";
import { ImGatewayPreferencesPatchSchema, type ImGatewayPreferences } from "./im-gateways.js";
import { SwarmPreferencesPatchSchema, type SwarmPreferences } from "./swarm-settings.js";
import {
  NotificationPreferencesPatchSchema,
  type NotificationPreferences,
} from "./notification.js";
import {
  SubsessionRoutingPreferencesPatchSchema,
  type SubsessionRoutingPreferences,
} from "./subsession-routing.js";
import {
  ComposerAssistPreferencesPatchSchema,
  type ComposerAssistPreferences,
} from "./composer-assist.js";
import {
  KeyboardShortcutPreferencesPatchSchema,
  type KeyboardShortcutPreferences,
} from "./shortcuts.js";
import {
  BrowserPreferencesPatchSchema,
  type BrowserPreferences,
} from "./browser-settings.js";
import {
  TerminalPreferencesPatchSchema,
  type TerminalPreferencesConfig,
} from "./terminal-settings.js";
import {
  GitPreferencesPatchSchema,
  type GitPreferences,
} from "./git-settings.js";

export interface GlobalMcpServerRecord {
  id: string;
  name: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  oauth?: MaskedMcpOAuthConfig;
  description: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DiscoveredMcpServer {
  key: string;
  name: string;
  sources: string[];
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  imported: boolean;
}

export interface DiscoveredMcpServersResponse {
  servers: DiscoveredMcpServer[];
  scannedSources: string[];
}

export const CreateGlobalMcpInputSchema = McpServerConfigSchema.extend({
  description: z.string().max(300).optional().default(""),
  enabled: z.boolean().optional().default(true),
});
export type CreateGlobalMcpInput = z.infer<typeof CreateGlobalMcpInputSchema>;

export const UpdateGlobalMcpInputSchema = McpServerConfigSchema.partial().extend({
  description: z.string().max(300).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateGlobalMcpInput = z.infer<typeof UpdateGlobalMcpInputSchema>;

export const UI_LOCALE_PREF_VALUES = ["system", "zh-CN", "en-US"] as const;
export const UiLocalePrefSchema = z.enum(UI_LOCALE_PREF_VALUES);
export type UiLocalePref = z.infer<typeof UiLocalePrefSchema>;
export type ResolvedUiLocale = "zh-CN" | "en-US";

export const AGENT_LANGUAGE_PREF_VALUES = ["auto", "zh-CN", "en-US"] as const;
export const AgentLanguagePrefSchema = z.enum(AGENT_LANGUAGE_PREF_VALUES);
export type AgentLanguagePref = z.infer<typeof AgentLanguagePrefSchema>;

export function normalizeUiLocalePref(value: unknown): UiLocalePref {
  if (value === "zh-CN" || value === "en-US" || value === "system") {
    return value;
  }
  return "system";
}

export function normalizeAgentLanguagePref(value: unknown): AgentLanguagePref {
  if (value === "zh-CN" || value === "en-US" || value === "auto") {
    return value;
  }
  return "auto";
}

export function resolveUiLocale(pref: UiLocalePref | undefined, fallbackLang?: string): ResolvedUiLocale {
  if (pref === "zh-CN" || pref === "en-US") return pref;
  const candidate = (fallbackLang ?? "").trim().toLowerCase();
  if (candidate.startsWith("zh")) return "zh-CN";
  if (candidate.length > 0) return "en-US";
  return "zh-CN";
}

export function resolveAgentLanguage(
  agentPref: AgentLanguagePref | undefined,
  uiLocalePref: UiLocalePref | undefined,
  fallbackLang?: string
): ResolvedUiLocale {
  if (agentPref === "zh-CN" || agentPref === "en-US") return agentPref;
  return resolveUiLocale(uiLocalePref, fallbackLang);
}

export const STARTUP_ANIMATION_STYLES = ["atelier"] as const;
export type StartupAnimationStyle = (typeof STARTUP_ANIMATION_STYLES)[number];

export const STARTUP_ANIMATION_FREQUENCIES = ["cold-start", "every-load", "daily"] as const;
export type StartupAnimationFrequency = (typeof STARTUP_ANIMATION_FREQUENCIES)[number];

export const STARTUP_ANIMATION_THEMES = ["system", "light", "dark"] as const;
export type StartupAnimationTheme = (typeof STARTUP_ANIMATION_THEMES)[number];

export const STARTUP_ANIMATION_SPEEDS = ["fast", "normal", "cinematic"] as const;
export type StartupAnimationSpeed = (typeof STARTUP_ANIMATION_SPEEDS)[number];

export interface StartupAnimationPreferences {
  /** Master switch: disabling skips the startup screen and extra waiting completely. */
  enabled: boolean;
  /** Play frequency: cold-start | every-load | daily. */
  frequency: StartupAnimationFrequency;
  /** Visual preset (Phase 1 ships "atelier" only). */
  style: StartupAnimationStyle;
  /** Backdrop theme (defaults to "light" because the workbench is light-only). */
  theme: StartupAnimationTheme;
  /** Animation pacing preset. */
  speed: StartupAnimationSpeed;
  /** Wait for initial local runtime health probes before revealing (bounded by 8s cap). */
  waitForRuntimes: boolean;
  /** Allow skipping via Esc or skip button. */
  allowSkip: boolean;
  /** Optional subtle WebAudio chime (defaults off). */
  sound: boolean;
}

export const DEFAULT_STARTUP_ANIMATION_PREFERENCES: StartupAnimationPreferences = {
  enabled: true,
  frequency: "cold-start",
  style: "atelier",
  theme: "light",
  speed: "normal",
  waitForRuntimes: true,
  allowSkip: true,
  sound: false,
};

export function cloneDefaultStartupAnimationPreferences(): StartupAnimationPreferences {
  return { ...DEFAULT_STARTUP_ANIMATION_PREFERENCES };
}

export const StartupAnimationPreferencesPatchSchema = z.object({
  enabled: z.boolean().optional(),
  frequency: z.enum(STARTUP_ANIMATION_FREQUENCIES).optional(),
  style: z.enum(STARTUP_ANIMATION_STYLES).optional(),
  theme: z.enum(STARTUP_ANIMATION_THEMES).optional(),
  speed: z.enum(STARTUP_ANIMATION_SPEEDS).optional(),
  waitForRuntimes: z.boolean().optional(),
  allowSkip: z.boolean().optional(),
  sound: z.boolean().optional(),
});
export type StartupAnimationPreferencesPatch = z.infer<typeof StartupAnimationPreferencesPatchSchema>;

function pickAllowed<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function normalizeStartupAnimationPreferences(raw: unknown): StartupAnimationPreferences {
  const d = cloneDefaultStartupAnimationPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled,
    frequency: pickAllowed(o.frequency, STARTUP_ANIMATION_FREQUENCIES, d.frequency),
    style: pickAllowed(o.style, STARTUP_ANIMATION_STYLES, d.style),
    theme: pickAllowed(o.theme, STARTUP_ANIMATION_THEMES, d.theme),
    speed: pickAllowed(o.speed, STARTUP_ANIMATION_SPEEDS, d.speed),
    waitForRuntimes: typeof o.waitForRuntimes === "boolean" ? o.waitForRuntimes : d.waitForRuntimes,
    allowSkip: typeof o.allowSkip === "boolean" ? o.allowSkip : d.allowSkip,
    sound: typeof o.sound === "boolean" ? o.sound : d.sound,
  };
}

export function mergeStartupAnimationPreferences(
  current: StartupAnimationPreferences,
  patch: StartupAnimationPreferencesPatch
): StartupAnimationPreferences {
  return normalizeStartupAnimationPreferences({
    ...current,
    ...patch,
  });
}

export type DaemonBootErrorCode = "missing_build" | "exited" | "timeout" | "spawn_failed";

export type DesktopBootStagePayload =
  | { stage: "daemon_spawning"; startedAt: number }
  | { stage: "daemon_ready"; port: number; elapsedMs: number }
  | { stage: "daemon_error"; code: DaemonBootErrorCode; detail?: string; message: string };

export interface DesktopBootInitPayload {
  bootNonce: string;
  plan: "play" | "skip";
  initialPrefs: StartupAnimationPreferences;
  initialStage: DesktopBootStagePayload;
  windowBackground: string;
}

export interface DesktopBootContext extends DesktopBootInitPayload {
  isChildWindow: boolean;
  getDaemonStage: () => Promise<DesktopBootStagePayload>;
  onDaemonStage: (cb: (payload: DesktopBootStagePayload) => void) => () => void;
  retryDaemon: () => Promise<DesktopBootStagePayload>;
  syncPrefs: (prefs: StartupAnimationPreferences) => Promise<void>;
  markShown: () => void;
  setTitleBarOverlay: (style: {
    mode: "match" | "restore";
    backgroundColor?: string;
    symbolColor?: string;
  }) => Promise<void>;
}

export interface AppSettings {
  developerMode: boolean;
  defaultWorkspaceRoot: string;
  defaultApprovalPolicy: ApprovalPolicy;
  runtimeBinaryOverrides: Record<string, string>;
  notifications: NotificationPreferences;
  subsessionRouting: SubsessionRoutingPreferences;
  composerAssist: ComposerAssistPreferences;
  shortcuts?: KeyboardShortcutPreferences;
  browser?: BrowserPreferences;
  terminal?: TerminalPreferencesConfig;
  git?: GitPreferences;
  hooks?: HooksPreferences;
  afterTurn?: AfterTurnPreferences;
  imGateways?: ImGatewayPreferences;
  swarm?: SwarmPreferences;
  startupAnimation?: StartupAnimationPreferences;
  onboardingCompletedAt?: string;
  onboardingDismissed?: boolean;
  uiLocale?: UiLocalePref;
  agentLanguage?: AgentLanguagePref;
}

export const UpdateAppSettingsInputSchema = z.object({
  developerMode: z.boolean().optional(),
  defaultWorkspaceRoot: z.string().optional(),
  defaultApprovalPolicy: ApprovalPolicySchema.optional(),
  runtimeBinaryOverrides: z.record(z.string(), z.string()).optional(),
  notifications: NotificationPreferencesPatchSchema.optional(),
  subsessionRouting: SubsessionRoutingPreferencesPatchSchema.optional(),
  composerAssist: ComposerAssistPreferencesPatchSchema.optional(),
  shortcuts: KeyboardShortcutPreferencesPatchSchema.optional(),
  browser: BrowserPreferencesPatchSchema.optional(),
  terminal: TerminalPreferencesPatchSchema.optional(),
  git: GitPreferencesPatchSchema.optional(),
  hooks: HooksPreferencesPatchSchema.optional(),
  afterTurn: AfterTurnPreferencesPatchSchema.optional(),
  imGateways: ImGatewayPreferencesPatchSchema.optional(),
  swarm: SwarmPreferencesPatchSchema.optional(),
  startupAnimation: StartupAnimationPreferencesPatchSchema.optional(),
  onboardingCompletedAt: z.string().optional(),
  onboardingDismissed: z.boolean().optional(),
  uiLocale: UiLocalePrefSchema.optional(),
  agentLanguage: AgentLanguagePrefSchema.optional(),
});
export type UpdateAppSettingsInput = z.infer<typeof UpdateAppSettingsInputSchema>;

export interface BotFileNode {
  name: string;
  path: string;
  type: "file" | "dir";
  children?: BotFileNode[];
  /**
   * 目录内容未随本次树一起返回（超出深度或节点预算），前端展开时需
   * 通过 `?dir=` 子树接口按需加载；没有该标记的目录内容已内联。
   */
  lazy?: true;
  /**
   * 仅在搜索过滤后的树中出现：该目录自身不匹配查询，只是为了展示
   * 匹配的子项而保留的祖先层级。批量多选（Ctrl+A/Shift 范围）应跳过
   * 这类目录，避免把未匹配的整棵子树纳入递归删除。
   */
  filterAncestor?: true;
}

export interface LocalSkillInfo {
  id: string;
  name: string;
  description: string;
  source: string;
  sourceType: "global" | "bot" | "builtin";
  botId?: string;
  dirPath: string;
  skillFilePath: string;
  updatedAt: string;
}

export interface LocalSkillsResponse {
  skills: LocalSkillInfo[];
  scannedSources: string[];
}

export interface SystemInfoResponse {
  name: string;
  version: string;
  platform: string;
  nodeVersion: string;
  dataDir: string;
  dbPath: string;
  botsDir: string;
  groupsDir: string;
  hubMcpUrl: string;
  daemonUrl: string;
  settings: AppSettings;
}
