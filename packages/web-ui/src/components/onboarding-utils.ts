import type { AppSettings, RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";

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

export const ONBOARDING_STEPS = [
  "welcome",
  "team",
  "engines",
  "workspace",
  "browser",
  "capabilities",
  "createBot",
] as const;

export type OnboardingStepId = (typeof ONBOARDING_STEPS)[number];

/**
 * Other prominent engines shown alongside OpenCode in Step 3.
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

export function pickRecommendedOnboardingRuntime(runtimes: RuntimeHealthInfo[]): RuntimeType {
  const opencode = runtimes.find((rt) => rt.type === "opencode");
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
