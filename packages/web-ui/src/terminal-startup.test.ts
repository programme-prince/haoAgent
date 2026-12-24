import { describe, expect, it } from "vitest";
import { isStableTerminalLayout } from "./terminal-startup.js";

describe("terminal startup layout", () => {
  it("waits for two usable measurements with the same dimensions", () => {
    expect(isStableTerminalLayout(null, { width: 900, height: 500 })).toBe(false);
    expect(isStableTerminalLayout({ width: 900, height: 500 }, { width: 620, height: 500 })).toBe(false);
    expect(isStableTerminalLayout({ width: 900, height: 500 }, { width: 900, height: 500 })).toBe(true);
  });

  it("does not treat zero-sized measurements as stable", () => {
    expect(isStableTerminalLayout({ width: 0, height: 500 }, { width: 0, height: 500 })).toBe(false);
    expect(isStableTerminalLayout({ width: 900, height: 0 }, { width: 900, height: 0 })).toBe(false);
  });
});
