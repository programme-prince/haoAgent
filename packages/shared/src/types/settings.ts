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
  EditorPreferencesPatchSchema,
  type EditorPreferences,
} from "./editor-settings.js";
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

export const ONBOARDING_SCHEMA_VERSION = 2;

export const ONBOARDING_STEP_IDS = ["showcase", "engines", "teamSetup"] as const;
export const OnboardingStepIdSchema = z.enum(ONBOARDING_STEP_IDS);
export type OnboardingStepId = z.infer<typeof OnboardingStepIdSchema>;

export const OnboardingChecklistStateSchema = z.object({
  teamCreated: z.boolean().optional(),
  firstDispatchSeen: z.boolean().optional(),
  exploredFeature: z.boolean().optional(),
  dismissed: z.boolean().optional(),
});
export type OnboardingChecklistState = z.infer<typeof OnboardingChecklistStateSchema>;

export const ONBOARDING_GUIDE_MAX_MODULES = 100;
export const ONBOARDING_GUIDE_MAX_STEPS = 100;
const onboardingIsoTimestampSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Expected an ISO date string",
});

export const OnboardingGuideProgressSchema = z.object({
  lastStepId: z.string().min(1).max(120).optional(),
  completedStepIds: z.array(z.string().min(1).max(120)).max(ONBOARDING_GUIDE_MAX_STEPS).optional(),
  completedAt: onboardingIsoTimestampSchema.optional(),
});
export type OnboardingGuideProgress = z.infer<typeof OnboardingGuideProgressSchema>;

export const OnboardingGuideProgressPatchSchema = OnboardingGuideProgressSchema.partial().extend({
  completedAt: onboardingIsoTimestampSchema.or(z.literal("")).optional(),
});

export const OnboardingGuideStateSchema = z.object({
  lastModuleId: z.string().min(1).max(120).optional(),
  progress: z
    .record(z.string(), OnboardingGuideProgressSchema)
    .refine((record) => Object.keys(record).length <= ONBOARDING_GUIDE_MAX_MODULES, {
      message: `At most ${ONBOARDING_GUIDE_MAX_MODULES} guide modules may be stored`,
    })
    .optional(),
});
export type OnboardingGuideState = z.infer<typeof OnboardingGuideStateSchema>;

export const OnboardingGuideStatePatchSchema = z.object({
  lastModuleId: z.string().min(1).max(120).optional(),
  progress: z
    .record(z.string(), OnboardingGuideProgressPatchSchema)
    .refine((record) => Object.keys(record).length <= ONBOARDING_GUIDE_MAX_MODULES, {
      message: `At most ${ONBOARDING_GUIDE_MAX_MODULES} guide modules may be stored`,
    })
    .optional(),
});
export type OnboardingGuideStatePatch = z.infer<typeof OnboardingGuideStatePatchSchema>;

export const OnboardingStateSchema = z.object({
  version: z.number().int().min(1).max(100).optional(),
  lastStep: OnboardingStepIdSchema.optional(),
  selectedScenario: z.string().max(80).optional(),
  dismissedHints: z.array(z.string().min(1).max(120)).max(200).optional(),
  checklist: OnboardingChecklistStateSchema.optional(),
  guide: OnboardingGuideStateSchema.optional(),
});
export type OnboardingState = z.infer<typeof OnboardingStateSchema>;

export const OnboardingStatePatchSchema = OnboardingStateSchema.omit({ guide: true }).extend({
  guide: OnboardingGuideStatePatchSchema.optional(),
});
export type OnboardingStatePatch = z.infer<typeof OnboardingStatePatchSchema>;

export function normalizeOnboardingState(raw: unknown): OnboardingState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const o = raw as Record<string, unknown>;
  const out: OnboardingState = {};
  if (typeof o.version === "number" && Number.isInteger(o.version) && o.version >= 1 && o.version <= 100) {
    out.version = o.version;
  }
  if (typeof o.lastStep === "string" && (ONBOARDING_STEP_IDS as readonly string[]).includes(o.lastStep)) {
    out.lastStep = o.lastStep as OnboardingStepId;
  }
  if (typeof o.selectedScenario === "string" && o.selectedScenario.trim()) {
    out.selectedScenario = o.selectedScenario.trim().slice(0, 80);
  }
  if (Array.isArray(o.dismissedHints)) {
    const seen = new Set<string>();
    const hints: string[] = [];
    for (const item of o.dismissedHints) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().slice(0, 120);
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      hints.push(trimmed);
      if (hints.length >= 200) break;
    }
    if (hints.length > 0) out.dismissedHints = hints;
  }
  if (o.checklist && typeof o.checklist === "object") {
    const c = o.checklist as Record<string, unknown>;
    const checklist: OnboardingChecklistState = {};
    if (typeof c.teamCreated === "boolean") checklist.teamCreated = c.teamCreated;
    if (typeof c.firstDispatchSeen === "boolean") checklist.firstDispatchSeen = c.firstDispatchSeen;
    if (typeof c.exploredFeature === "boolean") checklist.exploredFeature = c.exploredFeature;
    if (typeof c.dismissed === "boolean") checklist.dismissed = c.dismissed;
    if (Object.keys(checklist).length > 0) out.checklist = checklist;
  }
  const guide = normalizeOnboardingGuide(o.guide);
  if (guide) out.guide = guide;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeOnboardingGuideProgress(raw: unknown): OnboardingGuideProgress | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: OnboardingGuideProgress = {};
  if (typeof o.lastStepId === "string" && o.lastStepId.trim()) {
    out.lastStepId = o.lastStepId.trim().slice(0, 120);
  }
  if (Array.isArray(o.completedStepIds)) {
    const seen = new Set<string>();
    const steps: string[] = [];
    for (const item of o.completedStepIds) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().slice(0, 120);
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      steps.push(trimmed);
      if (steps.length >= ONBOARDING_GUIDE_MAX_STEPS) break;
    }
    if (steps.length > 0) out.completedStepIds = steps;
  }
  if (typeof o.completedAt === "string" && o.completedAt.trim() && !Number.isNaN(Date.parse(o.completedAt))) {
    out.completedAt = o.completedAt.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeOnboardingGuide(raw: unknown): OnboardingGuideState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: OnboardingGuideState = {};
  if (typeof o.lastModuleId === "string" && o.lastModuleId.trim()) {
    out.lastModuleId = o.lastModuleId.trim().slice(0, 120);
  }
  if (o.progress && typeof o.progress === "object" && !Array.isArray(o.progress)) {
    const entries: Array<[string, OnboardingGuideProgress]> = [];
    for (const [rawKey, rawValue] of Object.entries(o.progress as Record<string, unknown>)) {
      if (entries.length >= ONBOARDING_GUIDE_MAX_MODULES) break;
      const key = rawKey.trim().slice(0, 120);
      if (!key) continue;
      const value = normalizeOnboardingGuideProgress(rawValue);
      if (value) entries.push([key, value]);
    }
    if (entries.length > 0) out.progress = Object.fromEntries(entries);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeOnboardingState(
  current: OnboardingState | undefined,
  patch: OnboardingStatePatch | undefined
): OnboardingState | undefined {
  if (!patch) return normalizeOnboardingState(current);
  const base = normalizeOnboardingState(current) ?? {};
  const next: OnboardingState = { ...base };
  if (patch.version !== undefined) next.version = patch.version;
  if (patch.lastStep !== undefined) next.lastStep = patch.lastStep;
  if (patch.selectedScenario !== undefined) {
    const trimmed = patch.selectedScenario.trim().slice(0, 80);
    if (trimmed) next.selectedScenario = trimmed;
    else delete next.selectedScenario;
  }
  if (patch.dismissedHints !== undefined) {
    const mergedHints = [...(base.dismissedHints ?? []), ...patch.dismissedHints];
    const normalized = normalizeOnboardingState({ dismissedHints: mergedHints });
    if (normalized?.dismissedHints) next.dismissedHints = normalized.dismissedHints;
  }
  if (patch.checklist !== undefined) {
    const mergedChecklist = {
      ...(base.checklist ?? {}),
      ...patch.checklist,
    };
    const normalized = normalizeOnboardingState({ checklist: mergedChecklist });
    if (normalized?.checklist) next.checklist = normalized.checklist;
  }
  if (patch.guide !== undefined) {
    next.guide = mergeOnboardingGuide(base.guide, patch.guide);
  }
  return normalizeOnboardingState(next);
}

function mergeOnboardingGuide(
  current: OnboardingGuideState | undefined,
  patch: NonNullable<OnboardingStatePatch["guide"]>
): OnboardingGuideState | undefined {
  const base = normalizeOnboardingGuide(current) ?? {};
  const next: OnboardingGuideState = {
    ...base,
    progress: { ...(base.progress ?? {}) },
  };
  if (patch.lastModuleId !== undefined) next.lastModuleId = patch.lastModuleId;
  if (patch.progress !== undefined) {
    const mergedProgress: Record<string, OnboardingGuideProgress> = { ...next.progress };
    const incomingEntries = Object.entries(patch.progress);
    // Preserve most recent modules if the 100-module cap would be exceeded.
    const combinedKeys = Array.from(
      new Set([...incomingEntries.map(([key]) => key), ...Object.keys(mergedProgress)])
    ).slice(0, ONBOARDING_GUIDE_MAX_MODULES);
    for (const key of Object.keys(mergedProgress)) {
      if (!combinedKeys.includes(key)) delete mergedProgress[key];
    }
    for (const [rawKey, entryPatch] of incomingEntries) {
      if (entriesCount(mergedProgress) >= ONBOARDING_GUIDE_MAX_MODULES && !(rawKey in mergedProgress)) {
        continue;
      }
      const key = rawKey.trim().slice(0, 120);
      if (!key || !entryPatch) continue;
      const prevEntry = mergedProgress[key] ?? {};
      const stepIds = [
        ...(prevEntry.completedStepIds ?? []),
        ...(entryPatch.completedStepIds ?? []),
      ];
      const nextEntry: OnboardingGuideProgress = {
        ...prevEntry,
        ...(entryPatch.lastStepId !== undefined ? { lastStepId: entryPatch.lastStepId } : {}),
        ...(stepIds.length > 0 ? { completedStepIds: stepIds } : {}),
      };
      if (entryPatch.completedAt !== undefined) {
        const completedAt = entryPatch.completedAt.trim();
        if (completedAt) nextEntry.completedAt = completedAt;
        else delete nextEntry.completedAt;
      }
      const normalizedEntry = normalizeOnboardingGuideProgress(nextEntry);
      if (normalizedEntry) mergedProgress[key] = normalizedEntry;
      else delete mergedProgress[key];
    }
    if (Object.keys(mergedProgress).length > 0) next.progress = mergedProgress;
    else delete next.progress;
  }
  return normalizeOnboardingGuide(next);
}

function entriesCount(record: Record<string, unknown>): number {
  return Object.keys(record).length;
}

export interface AppSettings {
  developerMode: boolean;
  /** Disable Claude Code background subagents / tasks (stability mode: injects CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 + prompt constraint). */
  disableClaudeBackgroundTasks?: boolean;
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
  editor?: EditorPreferences;
  hooks?: HooksPreferences;
  afterTurn?: AfterTurnPreferences;
  imGateways?: ImGatewayPreferences;
  swarm?: SwarmPreferences;
  startupAnimation?: StartupAnimationPreferences;
  onboardingCompletedAt?: string;
  onboardingDismissed?: boolean;
  onboarding?: OnboardingState;
  uiLocale?: UiLocalePref;
  agentLanguage?: AgentLanguagePref;
}

export const UpdateAppSettingsInputSchema = z.object({
  developerMode: z.boolean().optional(),
  disableClaudeBackgroundTasks: z.boolean().optional(),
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
  editor: EditorPreferencesPatchSchema.optional(),
  hooks: HooksPreferencesPatchSchema.optional(),
  afterTurn: AfterTurnPreferencesPatchSchema.optional(),
  imGateways: ImGatewayPreferencesPatchSchema.optional(),
  swarm: SwarmPreferencesPatchSchema.optional(),
  startupAnimation: StartupAnimationPreferencesPatchSchema.optional(),
  onboardingCompletedAt: z.string().optional(),
  onboardingDismissed: z.boolean().optional(),
  onboarding: OnboardingStatePatchSchema.optional(),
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
