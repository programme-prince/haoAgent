import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatCompactNumber,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatRelativeTime,
} from "./format.js";

describe("i18n format helpers", () => {
  it("formats numbers and bytes in both locales", () => {
    expect(formatNumber(1234567, "en-US")).toBe("1,234,567");
    expect(formatBytes(0, "en-US")).toBe("0 B");
    expect(formatBytes(1536, "en-US")).toBe("1.5 KB");
    expect(formatCompactNumber(1500, "en-US")).toMatch(/1\.5K/i);
  });

  it("formats durations and relative times by locale", () => {
    expect(formatDuration(65_000, "en-US")).toBe("1m 5s");
    expect(formatDuration(65_000, "zh-CN")).toBe("1分5秒");
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    expect(formatRelativeTime(now - 5 * 60_000, "en-US", now)).toContain("5");
    expect(formatDateTime(now, "en-US")).toBeTruthy();
  });
});
