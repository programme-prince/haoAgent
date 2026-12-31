import { describe, expect, it } from "vitest";
import { slugPartition } from "./BrowserSettings.js";

describe("slugPartition", () => {
  it("trims leading/trailing dashes (not underscores) and keeps the partition prefix", () => {
    expect(slugPartition("--foo--")).toMatch(/^persist:haoagent-browser-custom-foo-[0-9a-f]{6}$/);
    // Underscores are not edge-trimmed: only `-` is.
    expect(slugPartition("__foo__")).toMatch(/^persist:haoagent-browser-custom-__foo__-[0-9a-f]{6}$/);
  });

  it("trims long interior dash runs in linear time (polynomial-redos regression)", () => {
    const name = `x${"-".repeat(100_000)}x`;
    const t0 = Date.now();
    slugPartition(name);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
