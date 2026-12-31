import {
  ONBOARDING_SCHEMA_VERSION,
  ONBOARDING_STEP_IDS,
  type AppSettings,
  type OnboardingChecklistState,
  type OnboardingState,
  type OnboardingStepId,
  type RuntimeHealthInfo,
  type RuntimeType,
} from "@haoagent/shared";

export { ONBOARDING_SCHEMA_VERSION, ONBOARDING_STEP_IDS, type OnboardingStepId };

export const ONBOARDING_HINT_IDS = {
  browserIntro: "hint:browser_intro",
  gitWorktree: "hint:git_worktree",
  memoryIntro: "hint:memory_intro",
  resumeSettings: "hint:resume_settings_runtimes",
} as const;

export type OnboardingHintId = (typeof ONBOARDING_HINT_IDS)[keyof typeof ONBOARDING_HINT_IDS];

export function isOnboardingHintDismissed(
  onboarding: Pick<OnboardingState, "dismissedHints"> | undefined | null,
  hintId: string
): boolean {
  if (!onboarding?.dismissedHints || !hintId) return false;
  return onboarding.dismissedHints.includes(hintId);
}

export function appendDismissedHint(
  current: readonly string[] | undefined,
  hintId: string
): string[] {
  const trimmed = hintId.trim();
  const next = current ? current.filter((h) => h && h.trim()) : [];
  if (!trimmed || next.includes(trimmed)) return next;
  return [...next, trimmed];
}

export function isOnboardingChecklistComplete(
  checklist: OnboardingChecklistState | undefined | null
): boolean {
  if (!checklist) return false;
  return Boolean(
    checklist.teamCreated &&
      checklist.firstDispatchSeen &&
      checklist.exploredFeature
  );
}

export function shouldShowOnboardingChecklist(params: {
  settings?: Pick<AppSettings, "onboarding" | "onboardingCompletedAt"> | null;
}): boolean {
  const onboarding = params.settings?.onboarding;
  if (!onboarding) return false;
  if (typeof onboarding.version !== "number" || onboarding.version < ONBOARDING_SCHEMA_VERSION) {
    return false;
  }
  if (onboarding.checklist?.dismissed) return false;
  return true;
}

export function shouldShowResumeOnboardingBanner(params: {
  hasReturnHandler: boolean;
  onboardingReturnStep?: OnboardingStepId | null;
  onboardingCompletedAt?: string | null;
  onboarding?: OnboardingState | null;
}): boolean {
  if (!params.hasReturnHandler) return false;
  if (params.onboardingReturnStep) return true;
  if (typeof params.onboardingCompletedAt === "string" && params.onboardingCompletedAt.trim()) {
    return false;
  }
  if (!params.onboarding?.lastStep) return false;
  return !isOnboardingHintDismissed(params.onboarding, ONBOARDING_HINT_IDS.resumeSettings);
}

export function shouldShowMemoryIntroHint(params: {
  scopeMode: "user" | "bot";
  loading: boolean;
  snapshotScope?: string | null;
  expectedScope: string;
  factCount: number;
  hasDshMigration?: boolean;
  hasDismissHandler: boolean;
}): boolean {
  if (!params.hasDismissHandler) return false;
  if (params.scopeMode !== "user") return false;
  if (params.loading) return false;
  if (!params.snapshotScope || params.snapshotScope !== params.expectedScope) return false;
  if (params.factCount > 0) return false;
  if (params.hasDshMigration) return false;
  return true;
}

export const AUTOMATION_STARTER_TEMPLATES = [
  {
    id: "dailyGitSummary",
    triggerType: "cron",
    cronExpr: "0 9 * * 1-5",
    mode: "standard",
    titleKey: "automations.starterTemplates.dailyGitSummary.title",
    scheduleKey: "automations.starterTemplates.dailyGitSummary.schedule",
    nameKey: "automations.starterTemplates.dailyGitSummary.name",
    promptKey: "automations.starterTemplates.dailyGitSummary.prompt",
  },
  {
    id: "prReviewPatrol",
    triggerType: "interval",
    intervalMin: 120,
    mode: "look_around",
    titleKey: "automations.starterTemplates.prReviewPatrol.title",
    scheduleKey: "automations.starterTemplates.prReviewPatrol.schedule",
    nameKey: "automations.starterTemplates.prReviewPatrol.name",
    promptKey: "automations.starterTemplates.prReviewPatrol.prompt",
  },
  {
    id: "dailyWorkItemsDigest",
    triggerType: "cron",
    cronExpr: "0 18 * * 1-5",
    mode: "look_around",
    titleKey: "automations.starterTemplates.dailyWorkItemsDigest.title",
    scheduleKey: "automations.starterTemplates.dailyWorkItemsDigest.schedule",
    nameKey: "automations.starterTemplates.dailyWorkItemsDigest.name",
    promptKey: "automations.starterTemplates.dailyWorkItemsDigest.prompt",
  },
] as const;

export type AutomationStarterTemplate = (typeof AUTOMATION_STARTER_TEMPLATES)[number];

export const CC_SWITCH_URL = "https://ccswitch.io";
export const CC_SWITCH_GITHUB_URL = "https://github.com/farion1231/cc-switch";
export const MAGPIE_URL = "https://usemagpie.ai";
export const MAGPIE_GITHUB_URL = "https://github.com/yetone/magpie";

export const ALLOWED_ONBOARDING_EXTERNAL_URLS: ReadonlySet<string> = new Set([
  CC_SWITCH_URL,
  CC_SWITCH_GITHUB_URL,
  MAGPIE_URL,
  MAGPIE_GITHUB_URL,
]);

export function isAllowedOnboardingExternalUrl(url: string): boolean {
  return ALLOWED_ONBOARDING_EXTERNAL_URLS.has(url);
}

export const ONBOARDING_STEPS = ONBOARDING_STEP_IDS;

export const SHOWCASE_SCENARIO_IDS = [
  "parallelDev",
  "browserTakeover",
  "memoryAutomation",
] as const;
export type ShowcaseScenarioId = (typeof SHOWCASE_SCENARIO_IDS)[number];

export const TEAM_TEMPLATE_IDS = [
  "devSquad",
  "researchSquad",
  "multiEngineSquad",
  "soloAssistant",
] as const;
export type TeamTemplateId = (typeof TEAM_TEMPLATE_IDS)[number];

/**
 * Other prominent engines shown alongside OpenCode in Step 2.
 * OpenCode is always featured in its own recommended card above this list.
 */
export const FEATURED_OTHER_RUNTIMES: readonly RuntimeType[] = ["claude-sdk", "codex-app"];

export function shouldAutoOpenOnboarding(params: {
  settings?: AppSettings | null;
  startupOverlayActive?: boolean;
  isChildWindow?: boolean;
  sessionDismissed?: boolean;
}): boolean {
  if (!params.settings) return false;
  if (params.startupOverlayActive) return false;
  if (params.isChildWindow) return false;
  if (params.sessionDismissed) return false;
  if (params.settings.onboardingDismissed !== false) return false;
  if (typeof params.settings.onboardingCompletedAt === "string" && params.settings.onboardingCompletedAt.trim()) {
    return false;
  }
  return true;
}

export function isRuntimeReadyForChat(rt?: RuntimeHealthInfo): boolean {
  return Boolean(rt && rt.available && rt.type !== "mock" && !rt.isDebug);
}

export function isRuntimeAuthReady(rt?: RuntimeHealthInfo): boolean {
  return Boolean(
    rt &&
      isRuntimeReadyForChat(rt) &&
      (rt.authStatus === "authenticated" ||
        rt.authStatus === "configured" ||
        rt.authStatus === "free")
  );
}

export type EngineStepMode = "ready" | "needsConfig" | "none";

export interface EngineStepState {
  mode: EngineStepMode;
  installedRuntimes: RuntimeHealthInfo[];
  readyRuntimes: RuntimeHealthInfo[];
  needsConfigRuntimes: RuntimeHealthInfo[];
  supportsMix: boolean;
}

export function getEngineStepState(runtimes: RuntimeHealthInfo[]): EngineStepState {
  const installedRuntimes = runtimes.filter((rt) => isRuntimeReadyForChat(rt));
  const readyRuntimes = installedRuntimes.filter((rt) => isRuntimeAuthReady(rt));
  const needsConfigRuntimes = installedRuntimes.filter((rt) => !isRuntimeAuthReady(rt));
  const mode: EngineStepMode =
    readyRuntimes.length > 0 ? "ready" : installedRuntimes.length > 0 ? "needsConfig" : "none";
  return {
    mode,
    installedRuntimes,
    readyRuntimes,
    needsConfigRuntimes,
    supportsMix: readyRuntimes.length >= 2,
  };
}

export function pickRecommendedOnboardingRuntime(runtimes: RuntimeHealthInfo[]): RuntimeType {
  const opencode = runtimes.find((rt) => rt.type === "opencode");
  if (isRuntimeAuthReady(opencode)) return "opencode";
  const firstAuthReady = runtimes.find((rt) => isRuntimeAuthReady(rt));
  if (firstAuthReady) return firstAuthReady.type;
  if (isRuntimeReadyForChat(opencode)) return "opencode";
  const firstAvailable = runtimes.find((rt) => isRuntimeReadyForChat(rt));
  if (firstAvailable) return firstAvailable.type;
  return "opencode";
}

export function pickRecommendedOnboardingModel(rt?: RuntimeHealthInfo): string {
  const models = rt?.models ?? [];
  if (models.length === 0) return "";
  if (rt?.type === "opencode") {
    const freeModel = models.find((m) =>
      /\bfree\b/i.test(`${m.id} ${m.label ?? ""} ${m.description ?? ""}`)
    );
    if (freeModel) return freeModel.id;
  }
  return "";
}

export function toOnboardingBotSlug(name: string, existingIds: Iterable<string> = []): string {
  const taken = new Set<string>();
  for (const id of existingIds) taken.add(id.toLowerCase());

  const collapsed = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  // Linear-time edge trim: `/^[-_]+|[-_]+$/g` suffers polynomial backtracking on
  // long runs of `-`/`_` (same CodeQL js/polynomial-redos family as pi-mcp).
  let start = 0;
  let end = collapsed.length;
  while (start < end && (collapsed[start] === "-" || collapsed[start] === "_")) start++;
  while (end > start && (collapsed[end - 1] === "-" || collapsed[end - 1] === "_")) end--;
  const ascii = collapsed.slice(start, end).slice(0, 28);

  const base = /^[a-z0-9][a-z0-9_-]{1,}$/.test(ascii) ? ascii : "assistant";
  if (!taken.has(base)) return base;

  for (let i = 2; i <= 999; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `assistant-${Date.now().toString(36).slice(-6)}`;
}

export function toUniqueGroupName(name: string, existingNames: Iterable<string> = []): string {
  const taken = new Set<string>();
  for (const existing of existingNames) {
    const trimmed = existing.trim().toLowerCase();
    if (trimmed) taken.add(trimmed);
  }
  const base = name.trim() || "Team";
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 999; i += 1) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${Date.now().toString(36).slice(-4)}`;
}

export interface TeamSetupBotLabel {
  /** Base ASCII slug hint so multilingual names stay crisp and predictable */
  slugHint: string;
  avatar: string;
  name: string;
  role: string;
  persona: string;
}

export interface TeamSetupTemplateLabels {
  groupName?: string;
  bots: TeamSetupBotLabel[];
}

export interface TeamSetupBotPlan {
  slug: string;
  name: string;
  avatar: string;
  role: string;
  persona: string;
  runtimeType: RuntimeType;
  model: string;
  isMaster: boolean;
}

export interface TeamSetupGroupPlan {
  name: string;
  memberSlugs: string[];
  masterSlug: string;
}

export interface TeamSetupPlan {
  templateId: TeamTemplateId;
  bots: TeamSetupBotPlan[];
  group?: TeamSetupGroupPlan;
}

function orderRuntimePoolForMix(pool: RuntimeHealthInfo[]): RuntimeHealthInfo[] {
  const priority: RuntimeType[] = ["claude-sdk", "codex-app", "opencode", "antigravity", "pi", "dsh", "acp"];
  const rank = (type: RuntimeType) => {
    const idx = priority.indexOf(type);
    return idx === -1 ? priority.length : idx;
  };
  const seen = new Set<RuntimeType>();
  const unique: RuntimeHealthInfo[] = [];
  for (const rt of pool) {
    if (seen.has(rt.type)) continue;
    seen.add(rt.type);
    unique.push(rt);
  }
  return unique.sort((a, b) => rank(a.type) - rank(b.type));
}

export function buildTeamSetupPlan(params: {
  templateId: TeamTemplateId;
  runtimes: RuntimeHealthInfo[];
  existingBotIds?: Iterable<string>;
  existingChannelNames?: Iterable<string>;
  labels: TeamSetupTemplateLabels;
  fallbackRuntime?: RuntimeType;
}): TeamSetupPlan {
  const { templateId, runtimes, labels } = params;
  const fallbackRuntime: RuntimeType = params.fallbackRuntime ?? "opencode";
  const runtimeMap = new Map(runtimes.map((rt) => [rt.type, rt]));
  const engineState = getEngineStepState(runtimes);
  const candidatePool =
    engineState.readyRuntimes.length > 0 ? engineState.readyRuntimes : engineState.installedRuntimes;
  const orderedMixPool = orderRuntimePoolForMix(candidatePool);
  const recommendedSingle = pickRecommendedOnboardingRuntime(runtimes);

  const takenIds = new Set<string>();
  for (const id of params.existingBotIds ?? []) {
    takenIds.add(id);
  }

  const bots: TeamSetupBotPlan[] = labels.bots.map((item, idx) => {
    const slug = toOnboardingBotSlug(item.slugHint || item.name, takenIds);
    takenIds.add(slug);

    let runtimeType: RuntimeType;
    if (templateId === "soloAssistant") {
      runtimeType = candidatePool.length > 0 ? recommendedSingle : fallbackRuntime;
    } else if (orderedMixPool.length >= 2) {
      runtimeType = orderedMixPool[idx % orderedMixPool.length]!.type;
    } else if (orderedMixPool.length === 1) {
      runtimeType = orderedMixPool[0]!.type;
    } else {
      runtimeType = fallbackRuntime;
    }

    const model = pickRecommendedOnboardingModel(runtimeMap.get(runtimeType));
    return {
      slug,
      name: item.name,
      avatar: item.avatar,
      role: item.role,
      persona: item.persona,
      runtimeType,
      model,
      isMaster: idx === 0,
    };
  });

  if (templateId === "soloAssistant" || bots.length <= 1) {
    return { templateId, bots };
  }

  const groupName = toUniqueGroupName(
    labels.groupName || "Project Collaboration",
    params.existingChannelNames
  );
  return {
    templateId,
    bots,
    group: {
      name: groupName,
      memberSlugs: bots.map((b) => b.slug),
      masterSlug: bots[0]!.slug,
    },
  };
}

export function getExternalToolLinks() {
  return {
    ccSwitch: {
      url: CC_SWITCH_URL,
      githubUrl: CC_SWITCH_GITHUB_URL,
    },
    magpie: {
      url: MAGPIE_URL,
      githubUrl: MAGPIE_GITHUB_URL,
    },
  } as const;
}
