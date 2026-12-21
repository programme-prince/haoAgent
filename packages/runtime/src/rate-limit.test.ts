import { describe, expect, it } from "vitest";
import { detectRateLimitError, parseRetryAfterMs } from "./rate-limit.js";

describe("rate-limit detection", () => {
  it("detects common provider quota and rate-limit messages", () => {
    expect(detectRateLimitError("HTTP 429 Too Many Requests").isRateLimit).toBe(true);
    expect(detectRateLimitError("You've hit your 5-hour limit. Try again in 2h 30m.").isRateLimit).toBe(true);
    expect(detectRateLimitError("Error: RESOURCE_EXHAUSTED quota exceeded").isRateLimit).toBe(true);
    expect(detectRateLimitError("rate_limit_exceeded: please retry after 120s").isRateLimit).toBe(true);
    expect(detectRateLimitError("当前账号已达到用量上限").isRateLimit).toBe(true);
  });

  it("ignores normal non-quota errors", () => {
    expect(detectRateLimitError("ENOENT: file not found").isRateLimit).toBe(false);
    expect(detectRateLimitError("TypeScript syntax error on line 42").isRateLimit).toBe(false);
    expect(detectRateLimitError("").isRateLimit).toBe(false);
  });

  it("parses retry-after durations and ISO timestamps", () => {
    expect(parseRetryAfterMs("Please try again in 2h 15m")).toBe((2 * 60 + 15) * 60 * 1000);
    expect(parseRetryAfterMs("retry after 180 seconds")).toBe(180 * 1000);
    const now = Date.parse("2026-12-21T10:00:00Z");
    expect(parseRetryAfterMs("Resets at 2026-12-21T11:30:00Z", now)).toBe(90 * 60 * 1000);
  });
});
