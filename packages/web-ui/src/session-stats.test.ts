import { describe, expect, it } from "vitest";
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatCostAmount,
  formatSessionDuration,
  formatTps,
  formatTtft,
} from "./session-stats.js";

describe("session-stats formatting", () => {
  it("formats durations, TTFT, TPS, compact tokens, cache hit rate, and CNY/USD costs", () => {
    expect(formatSessionDuration(0)).toBe("0秒");
    expect(formatSessionDuration(450)).toBe("<1秒");
    expect(formatSessionDuration(38_000)).toBe("38秒");
    expect(formatSessionDuration((113 * 60 + 6) * 1000)).toBe("113分6秒");

    expect(formatTtft(null)).toBe("--");
    expect(formatTtft(650)).toBe("650ms");
    expect(formatTtft(3800)).toBe("3.8秒");

    expect(formatTps(null)).toBe("--");
    expect(formatTps(192.4)).toBe("192 tok/s");
    expect(formatTps(8.46)).toBe("8.5 tok/s");

    expect(formatCompactTokens(94_300_000)).toBe("94.3M");
    expect(formatCompactTokens(601_400)).toBe("601.4K");
    expect(formatCompactTokens(548)).toBe("548");

    expect(formatCacheHitRate(null)).toBe("--");
    expect(formatCacheHitRate(0.962)).toBe("96%");

    expect(formatCostAmount(null, "CNY", 7.25)).toBe("--");
    expect(formatCostAmount(0, "CNY", 7.25)).toBe("¥0.00");
    expect(formatCostAmount(1.9214, "CNY", 7.25)).toBe("¥13.93");
    expect(formatCostAmount(1.9214, "USD", 7.25)).toBe("$1.92");
    expect(formatCostAmount(0.0005, "USD", 7.25)).toBe("$0.0005");
  });
});
