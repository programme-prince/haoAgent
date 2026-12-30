import {
  ONBOARDING_STEP_IDS,
  type AppSettings,
  type OnboardingStepId,
  type RuntimeHealthInfo,
  type RuntimeType,
} from "@haoagent/shared";

export { ONBOARDING_STEP_IDS, type OnboardingStepId };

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

  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 28);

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
