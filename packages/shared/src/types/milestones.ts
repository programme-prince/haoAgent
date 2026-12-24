import { z } from "zod";

export const TOKEN_MILESTONES = [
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
  {
    id: "10b",
    threshold: 10_000_000_000,
    shortValue: "100亿",
    headlineNumber: "100 亿",
    title: "百亿 Token 纪念徽章",
    tierName: "星辰传奇",
  },
] as const;

export type TokenMilestoneDefinition = (typeof TOKEN_MILESTONES)[number];
export type TokenMilestoneId = TokenMilestoneDefinition["id"];

export const TokenMilestoneIdSchema = z.enum(["1m", "10m", "100m", "1b", "10b"]);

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

/**
 * Computes within-tier forging stars (0..3) between the current milestone and the next tier
 * (e.g. between 1亿 and 10亿, stars ignite at 2.5亿 / 5亿 / 7.5亿; between 10亿 and 100亿, at 25亿 / 50亿 / 75亿).
 */
export function computeMilestoneStarProgress(
  id: TokenMilestoneId,
  totalTokens: number
): TokenMilestoneStarProgress {
  const idx = getTokenMilestoneIndex(id);
  const current = TOKEN_MILESTONES[Math.max(0, idx)];
  const next = TOKEN_MILESTONES[idx + 1];
  const spanCeiling = next ? next.threshold : current.threshold * 10;
  const starThresholds: [number, number, number] = [
    Math.round(spanCeiling * 0.25),
    Math.round(spanCeiling * 0.5),
    Math.round(spanCeiling * 0.75),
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
  "codex-app": "Codex",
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

export function getTokenMilestoneIndex(id: TokenMilestoneId | null | undefined): number {
  if (!id) return -1;
  return TOKEN_MILESTONES.findIndex((item) => item.id === id);
}
