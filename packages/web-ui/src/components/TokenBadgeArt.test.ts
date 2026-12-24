import { describe, expect, it } from "vitest";
import { buildTokenMilestones, computeMilestoneStarProgress } from "@haoagent/shared";
import { HAOAGENT_LOGO_PATH, buildTokenBadgeSvgMarkup } from "./TokenBadgeArt.js";
import {
  formatChineseBadgeDate,
  formatCompactCnTokens,
  formatEtaToMilestone,
  formatLiveMedallionLabel,
} from "./token-badge-export.js";

describe("TokenBadgeArt & export helpers", () => {
  it("renders valid SVG artwork containing the haoAgent logo for milestone tiers including 5亿 steps", () => {
    for (const def of [...buildTokenMilestones(0), ...buildTokenMilestones(12_000_000_000)]) {
      const svg = buildTokenBadgeSvgMarkup(def.id, `test-${def.id}`);
      expect(svg).toContain("<svg");
      expect(svg).toContain(HAOAGENT_LOGO_PATH);
      expect(svg).toContain(def.shortValue);
      expect(svg).toContain("TOKENS");
      expect(svg).toContain(`id="test-${def.id}-rim"`);
      expect(svg).not.toContain(`id="test-${def.id}-text-shadow" x="40"`);
    }
  });

  it("formats Chinese badge dates and compact token counts cleanly", () => {
    expect(formatChineseBadgeDate("2026-12-14T08:00:00.000Z")).toMatch(/^2026 年 12 月 1[45] 日$/);
    expect(formatCompactCnTokens(950)).toBe("950");
    expect(formatCompactCnTokens(1_250_000)).toBe("125 万");
    expect(formatCompactCnTokens(125_000_000)).toBe("1.25 亿");
    expect(formatCompactCnTokens(10_000_000_000)).toBe("100 亿");
  });

  it("supports live-forged medallion labels, forging stars, and ETA copy", () => {
    expect(formatLiveMedallionLabel(341_000_000)).toBe("3.4亿");
    expect(formatLiveMedallionLabel(25_400_000)).toBe("2540万");
    expect(formatLiveMedallionLabel(12_800_000_000)).toBe("128亿");

    const star100m = computeMilestoneStarProgress("100m", 341_000_000);
    expect(star100m.stars).toBe(1);
    expect(star100m.starLabel).toBe("一星精锻");
    expect(star100m.nextStarThreshold).toBe(550_000_000);

    const star1b = computeMilestoneStarProgress("1b", 1_300_000_000);
    expect(star1b.stars).toBe(2);
    expect(star1b.starLabel).toBe("二星耀金");
    // Stepped tier: 15亿 → 20亿, stars ignite at 16.25亿 / 17.5亿 / 18.75亿
    const star15y = computeMilestoneStarProgress("15y", 1_700_000_000);
    expect(star15y.stars).toBe(1);
    expect(star15y.nextStarThreshold).toBe(1_750_000_000);

    const liveSvg = buildTokenBadgeSvgMarkup("100m", "live-test", {
      customLabel: "3.4亿",
      stars: 2,
    });
    expect(liveSvg).toContain("3.4亿");
    expect(liveSvg).toContain("translate(111.5, 154.5)");

    expect(formatEtaToMilestone(659_000_000, 30_000_000)).toBe("按近期节奏，预计约 22 天后点亮");
    expect(formatEtaToMilestone(100, 0)).toBeNull();
  });
});
