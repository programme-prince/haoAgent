import { z } from "zod";

const YI = 100_000_000;
const STEP_YI = 5;
const FIRST_STEP_YI = 15;
const DEFAULT_LOOKAHEAD_STEPS = 3;

export type BaseTokenMilestoneId = "1m" | "10m" | "100m" | "1b" | "10b";
/** 15亿、20亿、25亿… 以 5 亿为步长无限递增的里程碑 ID（如 `15y` 表示 15 亿）。 */
export type SteppedTokenMilestoneId = `${number}y`;
export type TokenMilestoneId = BaseTokenMilestoneId | SteppedTokenMilestoneId;

export interface TokenMilestoneDefinition {
  id: TokenMilestoneId;
  threshold: number;
  shortValue: string;
  headlineNumber: string;
  title: string;
  tierName: string;
}

export const BASE_TOKEN_MILESTONES: readonly TokenMilestoneDefinition[] = [
  {
    id: "1m",
    threshold: 1_000_000,
    shortValue: "100万",
    headlineNumber: "100 万",
    title: "百万 Token 纪念徽章",
    tierName: "青瓷启程",
  },
  {
    id: "10m",
    threshold: 10_000_000,
    shortValue: "1000万",
    headlineNumber: "1000 万",
    title: "千万 Token 纪念徽章",
    tierName: "青石香槟",
  },
  {
    id: "100m",
    threshold: 100_000_000,
    shortValue: "1亿",
    headlineNumber: "1 亿",
    title: "一亿 Token 纪念徽章",
    tierName: "墨玉鎏金",
  },
  {
    id: "1b",
    threshold: 1_000_000_000,
    shortValue: "10亿",
    headlineNumber: "10 亿",
    title: "十亿 Token 纪念徽章",
    tierName: "曜石紫金",
  },
] as const;

const LEGACY_10B_MILESTONE: TokenMilestoneDefinition = {
  id: "10b",
  threshold: 10_000_000_000,
  shortValue: "100亿",
  headlineNumber: "100 亿",
  title: "百亿 Token 纪念徽章",
  tierName: "星辰传奇",
};

function steppedMilestoneId(yi: number): TokenMilestoneId {
  return yi === 100 ? "10b" : (`${yi}y` as SteppedTokenMilestoneId);
}

function createSteppedMilestone(yi: number): TokenMilestoneDefinition {
  if (yi === 100) return { ...LEGACY_10B_MILESTONE };
  return {
    id: steppedMilestoneId(yi),
    threshold: yi * YI,
    shortValue: `${yi}亿`,
    headlineNumber: `${yi} 亿`,
    title: `${yi}亿 Token 纪念徽章`,
    tierName: "星辰传奇",
  };
}

function isValidSteppedYi(yi: number): boolean {
  return Number.isInteger(yi) && yi >= FIRST_STEP_YI && yi % STEP_YI === 0 && yi !== 100;
}

export function parseSteppedMilestoneYi(id: TokenMilestoneId | null | undefined): number | null {
  if (!id) return null;
  const match = /^(\d+)y$/.exec(id);
  if (!match) return null;
  const yi = Number(match[1]);
  return isValidSteppedYi(yi) ? yi : null;
}

export function isSteppedMilestoneId(id: TokenMilestoneId | null | undefined): boolean {
  return parseSteppedMilestoneYi(id) !== null;
}

export function isValidTokenMilestoneId(value: unknown): value is TokenMilestoneId {
  if (typeof value !== "string") return false;
  if (value === "1m" || value === "10m" || value === "100m" || value === "1b" || value === "10b") {
    return true;
  }
  return parseSteppedMilestoneYi(value as TokenMilestoneId) !== null;
}

/**
 * Canonical ladder for a given lifetime token total:
 * 100万 → 1000万 → 1亿 → 10亿, then 15亿, 20亿, 25亿… in 5亿 increments without an upper cap,
 * with a small look-ahead window beyond the total so upcoming tiers can be previewed.
 */
export function buildTokenMilestones(
  totalTokens: number,
  options?: { lookaheadSteps?: number }
): TokenMilestoneDefinition[] {
  const safeTotal = Number.isFinite(totalTokens) && totalTokens > 0 ? totalTokens : 0;
  const lookahead = Math.max(0, Math.floor(options?.lookaheadSteps ?? DEFAULT_LOOKAHEAD_STEPS));
  const reachedStepYi = Math.floor(safeTotal / (STEP_YI * YI)) * STEP_YI;
  const lastYi = Math.max(FIRST_STEP_YI, reachedStepYi) + lookahead * STEP_YI;
  const out: TokenMilestoneDefinition[] = [...BASE_TOKEN_MILESTONES];
  for (let yi = FIRST_STEP_YI; yi <= lastYi; yi += STEP_YI) {
    out.push(createSteppedMilestone(yi));
  }
  return out;
}

/**
 * Default preview ladder (same as a fresh account sees: the early tiers plus upcoming 5亿 steps).
 * Prefer `buildTokenMilestones(totalTokens)` when a real total is available.
 */
export const TOKEN_MILESTONES: readonly TokenMilestoneDefinition[] = buildTokenMilestones(0);

export const TokenMilestoneIdSchema = z.custom<TokenMilestoneId>(
  (value) => isValidTokenMilestoneId(value),
  { message: "Invalid token milestone id" }
);

export const CelebrateTokenMilestoneInputSchema = z.object({
  milestoneId: TokenMilestoneIdSchema,
});
export type CelebrateTokenMilestoneInput = z.infer<typeof CelebrateTokenMilestoneInputSchema>;

export interface PlatformTokenTotal {
  runtime: string;
  label: string;
  tokens: number;
  input: number;
  output: number;
  share: number;
}

export interface TokenMilestoneStatus {
  id: TokenMilestoneId;
  threshold: number;
  unlocked: boolean;
  achievedAt: string | null;
}

export interface TokenMilestonesResponse {
  totalTokens: number;
  totalInput: number;
  totalOutput: number;
  recentDailyAverage: number;
  platforms: PlatformTokenTotal[];
  milestones: TokenMilestoneStatus[];
  highestUnlockedId: TokenMilestoneId | null;
  celebratedId: TokenMilestoneId | null;
}

export interface TokenMilestoneStarProgress {
  stars: 0 | 1 | 2 | 3;
  starThresholds: [number, number, number];
  nextStarThreshold: number | null;
  starLabel: string;
}

const STAR_LABELS = ["", "一星精锻", "二星耀金", "三星满锻"] as const;

export function getTokenMilestoneThreshold(id: TokenMilestoneId | null | undefined): number | null {
  if (!id) return null;
  switch (id) {
    case "1m":
      return 1_000_000;
    case "10m":
      return 10_000_000;
    case "100m":
      return 100_000_000;
    case "1b":
      return 1_000_000_000;
    case "10b":
      return 10_000_000_000;
    default: {
      const yi = parseSteppedMilestoneYi(id);
      return yi === null ? null : yi * YI;
    }
  }
}

/** Next ladder rung threshold for a milestone, or null for an invalid id. */
export function getNextTokenMilestoneThreshold(id: TokenMilestoneId | null | undefined): number | null {
  if (!id) return null;
  switch (id) {
    case "1m":
      return 10_000_000;
    case "10m":
      return 100_000_000;
    case "100m":
      return 1_000_000_000;
    case "1b":
      return FIRST_STEP_YI * YI; // 10亿 → 15亿
    default: {
      if (id === "10b") return (100 + STEP_YI) * YI;
      const yi = parseSteppedMilestoneYi(id);
      if (yi === null) return null;
      const nextYi = yi + STEP_YI;
      return nextYi === 100 ? 10_000_000_000 : nextYi * YI;
    }
  }
}

/**
 * Computes within-tier forging stars (0..3) between the current milestone and the next rung:
 * stars ignite at 25% / 50% / 75% of the interval (e.g. between 10亿 and 15亿: 11.25亿 / 12.5亿 / 13.75亿).
 */
export function computeMilestoneStarProgress(
  id: TokenMilestoneId,
  totalTokens: number
): TokenMilestoneStarProgress {
  const currentThreshold = getTokenMilestoneThreshold(id) ?? BASE_TOKEN_MILESTONES[0].threshold;
  const nextThreshold = getNextTokenMilestoneThreshold(id) ?? currentThreshold * 10;
  const span = Math.max(0, nextThreshold - currentThreshold);
  const starThresholds: [number, number, number] = [
    Math.round(currentThreshold + span * 0.25),
    Math.round(currentThreshold + span * 0.5),
    Math.round(currentThreshold + span * 0.75),
  ];

  let stars: 0 | 1 | 2 | 3 = 0;
  if (totalTokens >= starThresholds[2]) stars = 3;
  else if (totalTokens >= starThresholds[1]) stars = 2;
  else if (totalTokens >= starThresholds[0]) stars = 1;

  const nextStarThreshold =
    stars === 0
      ? starThresholds[0]
      : stars === 1
        ? starThresholds[1]
        : stars === 2
          ? starThresholds[2]
          : null;
  return {
    stars,
    starThresholds,
    nextStarThreshold,
    starLabel: STAR_LABELS[stars],
  };
}

const RUNTIME_PLATFORM_LABELS: Record<string, string> = {
  "claude-sdk": "Claude",
  claude: "Claude",
  "codex-app": "Codex",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  acp: "ACP",
  dsh: "DeepSeek Harness",
  pty: "Terminal",
  mock: "Mock",
};

export function formatRuntimePlatformLabel(runtime: string): string {
  return RUNTIME_PLATFORM_LABELS[runtime] ?? runtime;
}

/**
 * Stable ordinal across the whole infinite ladder, independent of which slice of
 * milestones a response contains. Invalid ids return -1.
 */
export function getTokenMilestoneIndex(id: TokenMilestoneId | null | undefined): number {
  if (!id) return -1;
  switch (id) {
    case "1m":
      return 0;
    case "10m":
      return 1;
    case "100m":
      return 2;
    case "1b":
      return 3;
    case "10b":
      return 4 + (100 - FIRST_STEP_YI) / STEP_YI;
    default: {
      const yi = parseSteppedMilestoneYi(id);
      return yi === null ? -1 : 4 + (yi - FIRST_STEP_YI) / STEP_YI;
    }
  }
}
