import { describe, expect, it } from "vitest";
import type { TerminalAgentInfo } from "@haoagent/shared";
import { agentPillClass, agentStatusLabel, isBrokenAgent } from "./TerminalAgentLauncher.js";

function info(overrides: Partial<TerminalAgentInfo>): TerminalAgentInfo {
  return {
    id: "claude",
    displayName: "Claude Code",
    runtimeType: "claude-sdk",
    available: false,
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude auth login",
    ...overrides,
  };
}

describe("terminal agent status presentation", () => {
  it("distinguishes a broken install from a missing CLI", () => {
    const broken = info({ status: "broken", binaryPath: "C:\\npm\\claude.cmd" });
    const missing = info({ status: "missing" });

    expect(isBrokenAgent(broken)).toBe(true);
    expect(agentStatusLabel(broken)).toBe("安装不完整");
    expect(agentPillClass(broken)).toBe("broken");

    expect(isBrokenAgent(missing)).toBe(false);
    expect(agentStatusLabel(missing)).toBe("未检测到");
    expect(agentPillClass(missing)).toBe("missing");
  });

  it("never labels an available CLI as broken, even with a stale status field", () => {
    const ready = info({ available: true, status: "broken", version: "1.2.3" });
    expect(isBrokenAgent(ready)).toBe(false);
    expect(agentStatusLabel(ready)).toBe("已安装 · 1.2.3");
    expect(agentPillClass(ready)).toBe("ok");
  });

  it("treats a payload without a status field as missing (older daemon)", () => {
    const legacy = info({});
    expect(agentStatusLabel(legacy)).toBe("未检测到");
    expect(agentPillClass(legacy)).toBe("missing");
  });
});
