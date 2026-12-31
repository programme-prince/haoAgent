import { describe, expect, it } from "vitest";
import { toSlug } from "./Modals.js";

describe("toSlug", () => {
  it("lowercases, collapses invalid chars to `-`, and trims leading/trailing `-_`", () => {
    expect(toSlug("My Bot!")).toBe("my-bot");
    expect(toSlug("__foo__")).toBe("foo");
    expect(toSlug("a__b")).toBe("a__b");
    expect(toSlug("--ab--")).toBe("ab");
    expect(toSlug("9-app_v2.1")).toBe("9-app_v2-1");
  });

  it("trims long interior `-`/`_` runs in linear time (polynomial-redos regression)", () => {
    const name = `x${"-".repeat(100_000)}x`;
    const t0 = Date.now();
    toSlug(name);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
