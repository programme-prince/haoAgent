import { describe, expect, it } from "vitest";
import {
  AGENT_TERMINAL_WIDTH_WAIT_MS,
  isStableTerminalLayout,
  shouldWaitForAgentWidth,
} from "./terminal-startup.js";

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

  it("waits briefly for narrow agent terminals to expand before starting", () => {
    expect(shouldWaitForAgentWidth({ width: 240, height: 500 }, true, 100)).toBe(true);
    expect(shouldWaitForAgentWidth({ width: 240, height: 500 }, true, AGENT_TERMINAL_WIDTH_WAIT_MS)).toBe(false);
    expect(shouldWaitForAgentWidth({ width: 480, height: 500 }, true, 100)).toBe(false);
    expect(shouldWaitForAgentWidth({ width: 240, height: 500 }, false, 100)).toBe(false);
  });
});
