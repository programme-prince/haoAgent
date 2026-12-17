import { describe, expect, it } from "vitest";
import { initials } from "./project-initials.js";

describe("project badge initials (#21)", () => {
  it("uses a single character for pure CJK names", () => {
    expect(initials("研究学习")).toBe("研");
    expect(initials("  项目  ")).toBe("项");
  });

  it("keeps two characters for ASCII and multi-word names", () => {
    expect(initials("RL")).toBe("RL");
    expect(initials("MyProject")).toBe("MP");
    expect(initials("hao-agent")).toBe("HA");
    expect(initials("")).toBe("P");
  });
});
