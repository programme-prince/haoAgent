import { describe, expect, it } from "vitest";
import {
  formatBytes,
  formatCompactNumber,
  formatDate,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatRelativeTime,
  formatTime,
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

  it("reuses cached Intl formatter instances across repeated calls", () => {
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    const OrigDTF = Intl.DateTimeFormat;
    const OrigNF = Intl.NumberFormat;
    const OrigRTF = Intl.RelativeTimeFormat;
    let dtfConstructs = 0;
    let nfConstructs = 0;
    let rtfConstructs = 0;
    const rtfProxy = new Proxy(OrigRTF, {
      construct(target, args) { rtfConstructs += 1; return Reflect.construct(target, args); },
    });
    Intl.DateTimeFormat = new Proxy(OrigDTF, {
      construct(target, args) { dtfConstructs += 1; return Reflect.construct(target, args); },
    });
    Intl.NumberFormat = new Proxy(OrigNF, {
      construct(target, args) { nfConstructs += 1; return Reflect.construct(target, args); },
    });
    Object.defineProperty(Intl, "RelativeTimeFormat", { value: rtfProxy, configurable: true, writable: true });
    try {
      const customDateOpts: Intl.DateTimeFormatOptions = { year: "2-digit", month: "numeric", day: "numeric" };
      const customTimeOpts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit" };
      const customDateTimeOpts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
      const customNumOpts: Intl.NumberFormatOptions = { minimumFractionDigits: 2, maximumFractionDigits: 2 };

      for (let i = 0; i < 25; i++) {
        formatDate(now + i * 1000, "en-US", customDateOpts);
        formatTime(now + i * 1000, "en-US", customTimeOpts);
        formatDateTime(now + i * 1000, "zh-CN", customDateTimeOpts);
        formatNumber(1000 + i, "en-US", customNumOpts);
        formatCompactNumber(1500 + i, "zh-CN");
        formatRelativeTime(now - (i + 1) * 60_000, "zh-CN", now);
      }

      expect(dtfConstructs).toBeLessThanOrEqual(3);
      expect(nfConstructs).toBeLessThanOrEqual(2);
      expect(rtfConstructs).toBeLessThanOrEqual(1);
    } finally {
      Intl.DateTimeFormat = OrigDTF;
      Intl.NumberFormat = OrigNF;
      Object.defineProperty(Intl, "RelativeTimeFormat", { value: OrigRTF, configurable: true, writable: true });
    }
  });
});
