import { describe, expect, it } from "vitest";
import type { RuntimeHealthInfo } from "@haoagent/shared";
import {
  formatCliVersion,
  getUpdatableRuntimes,
  summarizeCliUpdateCheck,
} from "./CliUpdateStatusBar.js";

function makeRuntime(overrides: Partial<RuntimeHealthInfo> & Pick<RuntimeHealthInfo, "type" | "available">): RuntimeHealthInfo {
  return {
    displayName: overrides.type,
    installCommand: "npm install -g example",
    ...overrides,
  };
}

describe("CliUpdateStatusBar helpers", () => {
  it("formats semver versions concisely", () => {
    expect(formatCliVersion("codex-cli 0.178.0")).toBe("v0.178.0");
    expect(formatCliVersion("2.1.4-beta.1")).toBe("v2.1.4-beta.1");
    expect(formatCliVersion("custom-build")).toBe("custom-build");
    expect(formatCliVersion(undefined)).toBe("已安装");
  });

  it("includes only installed, non-debug, updatable runtimes with hasUpdate", () => {
    const runtimes: RuntimeHealthInfo[] = [
      makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true }),
      makeRuntime({ type: "claude-sdk", available: true, version: "1.0.0", latestVersion: "1.1.0", hasUpdate: true, canUpdate: false }),
      makeRuntime({ type: "opencode", available: true, version: "1.0.0", latestVersion: "1.1.0", hasUpdate: true, installCommand: undefined }),
      makeRuntime({ type: "pi", available: false, hasUpdate: true }),
      makeRuntime({ type: "mock", available: true, hasUpdate: true }),
      makeRuntime({ type: "acp", available: true, isDebug: true, hasUpdate: true }),
      makeRuntime({ type: "antigravity", available: true, version: "1.5.0", latestVersion: "1.5.0", hasUpdate: false }),
    ];

    expect(getUpdatableRuntimes(runtimes).map((rt) => rt.type)).toEqual(["codex-app"]);
  });

  it("summarizes check results for each state", () => {
    expect(summarizeCliUpdateCheck([makeRuntime({ type: "mock", available: true })]).kind).toBe("none-installed");

    expect(
      summarizeCliUpdateCheck([
        makeRuntime({ type: "codex-app", available: true, version: "0.178.0" }),
      ]).kind
    ).toBe("unavailable");

    expect(
      summarizeCliUpdateCheck([
        makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.178.0", hasUpdate: false }),
      ]).kind
    ).toBe("up-to-date");

    const updates = summarizeCliUpdateCheck([
      makeRuntime({ type: "codex-app", available: true, version: "0.178.0", latestVersion: "0.179.0", hasUpdate: true }),
      makeRuntime({ type: "claude-sdk", available: true, version: "1.0.0", latestVersion: "1.2.0", hasUpdate: true }),
    ]);
    expect(updates).toMatchObject({ kind: "updates", count: 2 });
    expect(updates.message).toContain("2 个智能体 CLI");
  });
});
