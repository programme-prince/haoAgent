import { describe, expect, it } from "vitest";
import { toOnboardingBotSlug } from "./onboarding-utils.js";

describe("toOnboardingBotSlug", () => {
  it("lowercases, collapses invalid chars to `-`, and trims leading/trailing `[-_]`", () => {
    expect(toOnboardingBotSlug("My Bot!")).toBe("my-bot");
    expect(toOnboardingBotSlug("__foo__")).toBe("foo");
    expect(toOnboardingBotSlug("a__b")).toBe("a__b");
    expect(toOnboardingBotSlug("--ab--")).toBe("ab");
    expect(toOnboardingBotSlug("9-app_v2.1")).toBe("9-app_v2-1");
  });

  it("falls back to a base slug for names that collapse to nothing", () => {
    expect(toOnboardingBotSlug("!!!")).toBe("assistant");
    expect(toOnboardingBotSlug("服务器")).toBe("assistant");
  });

  it("handles long interior `-`/`_` runs in linear time (polynomial-redos regression)", () => {
    // Interior run bounded by non-trim chars triggers O(N^2) backtracking on the
    // legacy `/^[-_]+|[-_]+$/g` (~8s at 100k), but the linear trim is instant.
    const name = `x${"-".repeat(100_000)}x`;
    const t0 = Date.now();
    // Slug = trimmed hint sliced to 28 chars: leading `x` + 27 interior dashes
    // (the trailing `x` sits beyond the 28-char cap).
    expect(toOnboardingBotSlug(name)).toBe(`x${"-".repeat(27)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
