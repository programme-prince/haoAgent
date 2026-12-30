import type React from "react";
import type { AppSettings, OnboardingGuideState } from "@haoagent/shared";
import {
  IconBell,
  IconBook,
  IconBot,
  IconBrain,
  IconCheckSquare,
  IconGitFork,
  IconGlobe,
  IconGroup,
  IconLayers,
  IconShield,
  IconSparkles,
  IconZap,
} from "../icons.js";
import type { SettingsTab } from "./SettingsPage.js";

/**
 * Workspace views that exist in App.tsx. Kept structural here so this pure-data
 * module never imports App.tsx (which would create a circular dependency).
 */
export type OnboardingWorkspaceView = "chat" | "tasks" | "automations" | "skills" | "onboarding";

export type OnboardingGuideAnchorKind =
  | "workspace"
  | "settings"
  | "rail"
  | "chat"
  | "browser"
  | "memory";

export type OnboardingGuideTarget =
  | {
      kind: "workspace";
      view: OnboardingWorkspaceView;
      anchor: string;
      settingsTab?: never;
    }
  | {
      kind: "settings";
      tab: SettingsTab;
      anchor: string;
      view?: never;
    }
  | {
      kind: "rail" | "chat" | "memory";
      anchor: string;
    }
  | {
      kind: "browser";
      anchor: string;
    };

export interface OnboardingGuideStepDefinition {
  id: string;
  titleKey: string;
  bodyKey: string;
  target: OnboardingGuideTarget;
  interaction?: "observe" | "click" | "toggle" | "input";
  optional?: boolean;
}

export type OnboardingGuideCategory = "start" | "workspace" | "settings" | "advanced";
export type OnboardingGuideTone = "accent" | "success" | "warning" | "neutral";

export interface OnboardingGuideModuleDefinition {
  id: string;
  icon: string;
  IconComponent: React.ComponentType<{ size?: number; className?: string }>;
  tone: OnboardingGuideTone;
  titleKey: string;
  descriptionKey: string;
  category: OnboardingGuideCategory;
  estimatedMinutes: number;
  runner: "wizard" | "tour";
  /** First landing spot when a tour opens (or when P0 deep-links into the module page). */
  entryTarget: OnboardingGuideTarget;
  steps: readonly OnboardingGuideStepDefinition[];
}

export type GuideModuleStatus = "completed" | "inProgress" | "notStarted";

export const ONBOARDING_GUIDE_CATEGORIES: readonly OnboardingGuideCategory[] = [
  "start",
  "workspace",
  "settings",
  "advanced",
];

export const ONBOARDING_GUIDE_MODULES: readonly OnboardingGuideModuleDefinition[] = [
  {
    id: "quickStart",
    icon: "sparkles",
    IconComponent: IconSparkles,
    tone: "accent",
    titleKey: "onboarding:hub.modules.quickStart.title",
    descriptionKey: "onboarding:hub.modules.quickStart.description",
    category: "start",
    estimatedMinutes: 2,
    runner: "wizard",
    entryTarget: { kind: "workspace", view: "onboarding", anchor: "onboarding-hub-grid" },
    steps: [
      {
        id: "showcase",
        titleKey: "onboarding:hub.modules.quickStart.steps.showcase.title",
        bodyKey: "onboarding:hub.modules.quickStart.steps.showcase.body",
        target: { kind: "workspace", view: "onboarding", anchor: "onboarding-wizard-showcase" },
      },
      {
        id: "engines",
        titleKey: "onboarding:hub.modules.quickStart.steps.engines.title",
        bodyKey: "onboarding:hub.modules.quickStart.steps.engines.body",
        target: { kind: "workspace", view: "onboarding", anchor: "onboarding-wizard-engines" },
      },
      {
        id: "teamSetup",
        titleKey: "onboarding:hub.modules.quickStart.steps.teamSetup.title",
        bodyKey: "onboarding:hub.modules.quickStart.steps.teamSetup.body",
        target: { kind: "workspace", view: "onboarding", anchor: "onboarding-wizard-team-setup" },
      },
    ],
  },
  {
    id: "teamCollaboration",
    icon: "group",
    IconComponent: IconGroup,
    tone: "accent",
    titleKey: "onboarding:hub.modules.teamCollaboration.title",
    descriptionKey: "onboarding:hub.modules.teamCollaboration.description",
    category: "workspace",
    estimatedMinutes: 3,
    runner: "tour",
    entryTarget: { kind: "chat", anchor: "chat-composer" },
    steps: [
      {
        id: "orchestrator",
        titleKey: "onboarding:hub.modules.teamCollaboration.steps.orchestrator.title",
        bodyKey: "onboarding:hub.modules.teamCollaboration.steps.orchestrator.body",
        target: { kind: "chat", anchor: "chat-session-list" },
      },
      {
        id: "dispatchCapsule",
        titleKey: "onboarding:hub.modules.teamCollaboration.steps.dispatchCapsule.title",
        bodyKey: "onboarding:hub.modules.teamCollaboration.steps.dispatchCapsule.body",
        target: { kind: "chat", anchor: "chat-message-stream" },
      },
      {
        id: "subsessions",
        titleKey: "onboarding:hub.modules.teamCollaboration.steps.subsessions.title",
        bodyKey: "onboarding:hub.modules.teamCollaboration.steps.subsessions.body",
        target: { kind: "rail", anchor: "rail-tasks" },
      },
      {
        id: "collabReport",
        titleKey: "onboarding:hub.modules.teamCollaboration.steps.collabReport.title",
        bodyKey: "onboarding:hub.modules.teamCollaboration.steps.collabReport.body",
        target: { kind: "chat", anchor: "chat-composer" },
      },
    ],
  },
  {
    id: "enginesAndBots",
    icon: "bot",
    IconComponent: IconBot,
    tone: "success",
    titleKey: "onboarding:hub.modules.enginesAndBots.title",
    descriptionKey: "onboarding:hub.modules.enginesAndBots.description",
    category: "settings",
    estimatedMinutes: 3,
    runner: "tour",
    entryTarget: { kind: "settings", tab: "runtimes", anchor: "settings-runtimes" },
    steps: [
      {
        id: "discoverEngines",
        titleKey: "onboarding:hub.modules.enginesAndBots.steps.discoverEngines.title",
        bodyKey: "onboarding:hub.modules.enginesAndBots.steps.discoverEngines.body",
        target: { kind: "settings", tab: "runtimes", anchor: "settings-runtimes-list" },
      },
      {
        id: "authStatus",
        titleKey: "onboarding:hub.modules.enginesAndBots.steps.authStatus.title",
        bodyKey: "onboarding:hub.modules.enginesAndBots.steps.authStatus.body",
        target: { kind: "settings", tab: "runtimes", anchor: "settings-runtime-auth" },
      },
      {
        id: "createBot",
        titleKey: "onboarding:hub.modules.enginesAndBots.steps.createBot.title",
        bodyKey: "onboarding:hub.modules.enginesAndBots.steps.createBot.body",
        target: { kind: "settings", tab: "bots", anchor: "settings-bots-list" },
      },
    ],
  },
  {
    id: "tasksAndWorkItems",
    icon: "check-square",
    IconComponent: IconCheckSquare,
    tone: "success",
    titleKey: "onboarding:hub.modules.tasksAndWorkItems.title",
    descriptionKey: "onboarding:hub.modules.tasksAndWorkItems.description",
    category: "workspace",
    estimatedMinutes: 2,
    runner: "tour",
    entryTarget: { kind: "workspace", view: "tasks", anchor: "tasks-hub-new" },
    steps: [
      {
        id: "createItem",
        titleKey: "onboarding:hub.modules.tasksAndWorkItems.steps.createItem.title",
        bodyKey: "onboarding:hub.modules.tasksAndWorkItems.steps.createItem.body",
        target: { kind: "workspace", view: "tasks", anchor: "tasks-hub-new" },
      },
      {
        id: "trackStatus",
        titleKey: "onboarding:hub.modules.tasksAndWorkItems.steps.trackStatus.title",
        bodyKey: "onboarding:hub.modules.tasksAndWorkItems.steps.trackStatus.body",
        target: { kind: "workspace", view: "tasks", anchor: "tasks-hub-filter" },
      },
      {
        id: "locateAndClose",
        titleKey: "onboarding:hub.modules.tasksAndWorkItems.steps.locateAndClose.title",
        bodyKey: "onboarding:hub.modules.tasksAndWorkItems.steps.locateAndClose.body",
        target: { kind: "workspace", view: "tasks", anchor: "tasks-hub-list" },
      },
    ],
  },
  {
    id: "automations",
    icon: "zap",
    IconComponent: IconZap,
    tone: "warning",
    titleKey: "onboarding:hub.modules.automations.title",
    descriptionKey: "onboarding:hub.modules.automations.description",
    category: "workspace",
    estimatedMinutes: 2,
    runner: "tour",
    entryTarget: { kind: "workspace", view: "automations", anchor: "automations-templates" },
    steps: [
      {
        id: "pickTemplate",
        titleKey: "onboarding:hub.modules.automations.steps.pickTemplate.title",
        bodyKey: "onboarding:hub.modules.automations.steps.pickTemplate.body",
        target: { kind: "workspace", view: "automations", anchor: "automations-templates" },
      },
      {
        id: "schedule",
        titleKey: "onboarding:hub.modules.automations.steps.schedule.title",
        bodyKey: "onboarding:hub.modules.automations.steps.schedule.body",
        target: { kind: "workspace", view: "automations", anchor: "automations-schedule" },
      },
      {
        id: "runStatus",
        titleKey: "onboarding:hub.modules.automations.steps.runStatus.title",
        bodyKey: "onboarding:hub.modules.automations.steps.runStatus.body",
        target: { kind: "workspace", view: "automations", anchor: "automations-run-list" },
      },
    ],
  },
  {
    id: "skillsAndMcp",
    icon: "book",
    IconComponent: IconBook,
    tone: "accent",
    titleKey: "onboarding:hub.modules.skillsAndMcp.title",
    descriptionKey: "onboarding:hub.modules.skillsAndMcp.description",
    category: "settings",
    estimatedMinutes: 3,
    runner: "tour",
    entryTarget: { kind: "workspace", view: "skills", anchor: "skills-list" },
    steps: [
      {
        id: "skillCatalog",
        titleKey: "onboarding:hub.modules.skillsAndMcp.steps.skillCatalog.title",
        bodyKey: "onboarding:hub.modules.skillsAndMcp.steps.skillCatalog.body",
        target: { kind: "workspace", view: "skills", anchor: "skills-list" },
      },
      {
        id: "mcpServers",
        titleKey: "onboarding:hub.modules.skillsAndMcp.steps.mcpServers.title",
        bodyKey: "onboarding:hub.modules.skillsAndMcp.steps.mcpServers.body",
        target: { kind: "settings", tab: "mcp", anchor: "settings-mcp-servers" },
      },
      {
        id: "permissions",
        titleKey: "onboarding:hub.modules.skillsAndMcp.steps.permissions.title",
        bodyKey: "onboarding:hub.modules.skillsAndMcp.steps.permissions.body",
        target: { kind: "settings", tab: "mcp", anchor: "settings-mcp-permissions" },
      },
    ],
  },
  {
    id: "gitAndWorktrees",
    icon: "git-fork",
    IconComponent: IconGitFork,
    tone: "success",
    titleKey: "onboarding:hub.modules.gitAndWorktrees.title",
    descriptionKey: "onboarding:hub.modules.gitAndWorktrees.description",
    category: "advanced",
    estimatedMinutes: 4,
    runner: "tour",
    entryTarget: { kind: "chat", anchor: "git-panel-status" },
    steps: [
      {
        id: "bindProject",
        titleKey: "onboarding:hub.modules.gitAndWorktrees.steps.bindProject.title",
        bodyKey: "onboarding:hub.modules.gitAndWorktrees.steps.bindProject.body",
        target: { kind: "chat", anchor: "sidebar-projects" },
      },
      {
        id: "worktrees",
        titleKey: "onboarding:hub.modules.gitAndWorktrees.steps.worktrees.title",
        bodyKey: "onboarding:hub.modules.gitAndWorktrees.steps.worktrees.body",
        target: { kind: "chat", anchor: "git-panel-worktrees" },
      },
      {
        id: "diffReview",
        titleKey: "onboarding:hub.modules.gitAndWorktrees.steps.diffReview.title",
        bodyKey: "onboarding:hub.modules.gitAndWorktrees.steps.diffReview.body",
        target: { kind: "chat", anchor: "git-panel-diff" },
      },
    ],
  },
  {
    id: "browserTakeover",
    icon: "globe",
    IconComponent: IconGlobe,
    tone: "accent",
    titleKey: "onboarding:hub.modules.browserTakeover.title",
    descriptionKey: "onboarding:hub.modules.browserTakeover.description",
    category: "advanced",
    estimatedMinutes: 3,
    runner: "tour",
    entryTarget: { kind: "browser", anchor: "browser-address-bar" },
    steps: [
      {
        id: "browsePages",
        titleKey: "onboarding:hub.modules.browserTakeover.steps.browsePages.title",
        bodyKey: "onboarding:hub.modules.browserTakeover.steps.browsePages.body",
        target: { kind: "browser", anchor: "browser-address-bar" },
      },
      {
        id: "loginTakeover",
        titleKey: "onboarding:hub.modules.browserTakeover.steps.loginTakeover.title",
        bodyKey: "onboarding:hub.modules.browserTakeover.steps.loginTakeover.body",
        target: { kind: "browser", anchor: "browser-takeover-card" },
      },
      {
        id: "captchaHandback",
        titleKey: "onboarding:hub.modules.browserTakeover.steps.captchaHandback.title",
        bodyKey: "onboarding:hub.modules.browserTakeover.steps.captchaHandback.body",
        target: { kind: "browser", anchor: "browser-takeover-card" },
      },
    ],
  },
  {
    id: "notificationsAndApprovals",
    icon: "bell",
    IconComponent: IconBell,
    tone: "warning",
    titleKey: "onboarding:hub.modules.notificationsAndApprovals.title",
    descriptionKey: "onboarding:hub.modules.notificationsAndApprovals.description",
    category: "workspace",
    estimatedMinutes: 2,
    runner: "tour",
    entryTarget: { kind: "rail", anchor: "rail-notifications" },
    steps: [
      {
        id: "unreadCenter",
        titleKey: "onboarding:hub.modules.notificationsAndApprovals.steps.unreadCenter.title",
        bodyKey: "onboarding:hub.modules.notificationsAndApprovals.steps.unreadCenter.body",
        target: { kind: "rail", anchor: "rail-notifications" },
      },
      {
        id: "approvalCard",
        titleKey: "onboarding:hub.modules.notificationsAndApprovals.steps.approvalCard.title",
        bodyKey: "onboarding:hub.modules.notificationsAndApprovals.steps.approvalCard.body",
        target: { kind: "chat", anchor: "conversation-approval-card" },
      },
      {
        id: "jumpToSession",
        titleKey: "onboarding:hub.modules.notificationsAndApprovals.steps.jumpToSession.title",
        bodyKey: "onboarding:hub.modules.notificationsAndApprovals.steps.jumpToSession.body",
        target: { kind: "rail", anchor: "rail-notifications" },
      },
    ],
  },
  {
    id: "memoryAndPrivacy",
    icon: "brain",
    IconComponent: IconBrain,
    tone: "neutral",
    titleKey: "onboarding:hub.modules.memoryAndPrivacy.title",
    descriptionKey: "onboarding:hub.modules.memoryAndPrivacy.description",
    category: "advanced",
    estimatedMinutes: 3,
    runner: "tour",
    entryTarget: { kind: "memory", anchor: "inspector-memory" },
    steps: [
      {
        id: "userFacts",
        titleKey: "onboarding:hub.modules.memoryAndPrivacy.steps.userFacts.title",
        bodyKey: "onboarding:hub.modules.memoryAndPrivacy.steps.userFacts.body",
        target: { kind: "memory", anchor: "inspector-memory-facts" },
      },
      {
        id: "botExperience",
        titleKey: "onboarding:hub.modules.memoryAndPrivacy.steps.botExperience.title",
        bodyKey: "onboarding:hub.modules.memoryAndPrivacy.steps.botExperience.body",
        target: { kind: "memory", anchor: "inspector-memory-experience" },
      },
      {
        id: "privacyBoundary",
        titleKey: "onboarding:hub.modules.memoryAndPrivacy.steps.privacyBoundary.title",
        bodyKey: "onboarding:hub.modules.memoryAndPrivacy.steps.privacyBoundary.body",
        target: { kind: "memory", anchor: "inspector-memory-privacy" },
      },
    ],
  },
] as const;

export function getGuideModuleById(id: string): OnboardingGuideModuleDefinition | undefined {
  return ONBOARDING_GUIDE_MODULES.find((mod) => mod.id === id);
}

export function getGuideModulesByCategory(
  category?: OnboardingGuideCategory | "all"
): readonly OnboardingGuideModuleDefinition[] {
  if (!category || category === "all") return ONBOARDING_GUIDE_MODULES;
  return ONBOARDING_GUIDE_MODULES.filter((mod) => mod.category === category);
}

export function isQuickStartCompleted(
  settings: Pick<AppSettings, "onboardingCompletedAt" | "onboarding"> | undefined | null
): boolean {
  if (!settings) return false;
  if (settings.onboardingCompletedAt && settings.onboardingCompletedAt.trim()) return true;
  return Boolean(settings.onboarding?.guide?.progress?.quickStart?.completedAt);
}

export function isGuideModuleCompleted(
  module: OnboardingGuideModuleDefinition,
  guide: OnboardingGuideState | undefined | null,
  settings?: Pick<AppSettings, "onboardingCompletedAt" | "onboarding"> | null
): boolean {
  if (module.id === "quickStart" && isQuickStartCompleted(settings)) return true;
  const entry = guide?.progress?.[module.id];
  if (entry?.completedAt) return true;
  const doneSteps = entry?.completedStepIds?.length ?? 0;
  return module.steps.length > 0 && doneSteps >= module.steps.length;
}

export function getGuideModuleStatus(
  module: OnboardingGuideModuleDefinition,
  guide: OnboardingGuideState | undefined | null,
  settings?: Pick<AppSettings, "onboardingCompletedAt" | "onboarding"> | null
): GuideModuleStatus {
  if (isGuideModuleCompleted(module, guide, settings)) return "completed";
  const entry = guide?.progress?.[module.id];
  if ((entry?.completedStepIds?.length ?? 0) > 0 || Boolean(entry?.lastStepId)) return "inProgress";
  return "notStarted";
}

export function countUncompletedGuideModules(
  guide: OnboardingGuideState | undefined | null,
  settings?: Pick<AppSettings, "onboardingCompletedAt" | "onboarding"> | null,
  modules: readonly OnboardingGuideModuleDefinition[] = ONBOARDING_GUIDE_MODULES
): number {
  return modules.filter((mod) => !isGuideModuleCompleted(mod, guide, settings)).length;
}

/** Low-interference dot on the Rail entry until first-run quick start is finished or dismissed. */
export function shouldShowGuideRailDot(
  settings: Pick<AppSettings, "onboardingCompletedAt" | "onboardingDismissed" | "onboarding"> | undefined | null
): boolean {
  if (!settings) return false;
  if (isQuickStartCompleted(settings)) return false;
  return settings.onboardingDismissed === false;
}
