import { describe, expect, it } from "vitest";
import { resolveEffectiveModel } from "./collab-engine.js";

describe("resolveEffectiveModel", () => {
  it("prefers explicit session model over bot default", () => {
    expect(
      resolveEffectiveModel({
        sessionModel: "claude-opus-4-6",
        botModel: "claude-sonnet-4-6",
        runtimeType: "claude-sdk",
        botRuntimeType: "claude-sdk",
      })
    ).toBe("claude-opus-4-6");
  });

  it("falls back to bot default when session model is empty on same local runtime", () => {
    expect(
      resolveEffectiveModel({
        sessionModel: null,
        botModel: "group/wb-glm-5.3-flash[1m]",
        runtimeType: "claude-sdk",
        botRuntimeType: "claude-sdk",
      })
    ).toBe("group/wb-glm-5.3-flash[1m]");
  });

  it("does not inherit bot default across different runtimes or in remote-cli mode", () => {
    expect(
      resolveEffectiveModel({
        sessionModel: undefined,
        botModel: "claude-sonnet-4-6",
        runtimeType: "codex-app",
        botRuntimeType: "claude-sdk",
      })
    ).toBeUndefined();
    expect(
      resolveEffectiveModel({
        sessionModel: "",
        botModel: "claude-sonnet-4-6",
        runtimeType: "claude-sdk",
        botRuntimeType: "claude-sdk",
        remoteCli: true,
      })
    ).toBeUndefined();
  });
});
