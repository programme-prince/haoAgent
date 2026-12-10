import { describe, expect, it } from "vitest";
import { computeSmoothScrollDuration, easeInOutCubic } from "./smooth-scroll.js";

describe("smooth-scroll", () => {
  it("computes bounded distance-aware scroll durations", () => {
    expect(computeSmoothScrollDuration(0)).toBe(0);
    expect(computeSmoothScrollDuration(1)).toBe(0);
    expect(computeSmoothScrollDuration(80)).toBe(240);
    expect(computeSmoothScrollDuration(900)).toBe(360);
    expect(computeSmoothScrollDuration(10000)).toBe(520);
    expect(computeSmoothScrollDuration(-2500)).toBe(480);
  });

  it("evaluates cubic ease-in-out symmetrically with clamped bounds", () => {
    expect(easeInOutCubic(-0.2)).toBe(0);
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(0.5)).toBe(0.5);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(1.5)).toBe(1);
    expect(easeInOutCubic(0.25)).toBeCloseTo(1 - easeInOutCubic(0.75), 6);
  });
});
