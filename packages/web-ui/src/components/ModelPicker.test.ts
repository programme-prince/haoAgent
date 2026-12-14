import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotConfig, RuntimeHealthInfo } from "@haoagent/shared";
import {
  computeEffortIndexFromClientX,
  getEffortsForModel,
  ModelPicker,
  resolveEffortForModel,
} from "./ModelPicker.js";

const MOCK_BOT: BotConfig = {
  id: "maomao",
  name: "maomao",
  avatar: "",
  role: "assistant",
  persona: "helpful",
  personaPath: "",
  memoryPath: "",
  isMaster: true,
  runtimeType: "opencode",
  runtimeConfig: {},
  workspaceRoot: "",
  approvalPolicy: "auto-safe",
  extraMcpServers: [],
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const OPENCODE_RUNTIME: RuntimeHealthInfo = {
  type: "opencode",
  available: true,
  displayName: "OpenCode CLI",
  models: [
    {
      id: "opencode/deepseek-v4.1-flash-free",
      label: "DeepSeek V4.1 Flash Free",
      description: "Fast reasoning model",
      isDefault: true,
      reasoningEfforts: ["low", "high", "max"],
      defaultReasoningEffort: "high",
    },
    {
      id: "opencode/flint-v1.1-free",
      label: "Flint 1.1 Free",
    },
  ],
};

describe("ModelPicker effort slider & helpers", () => {
  it("resolves model-specific efforts and clamps unsupported preferred effort", () => {
    const dsModel = OPENCODE_RUNTIME.models![0];
    expect(getEffortsForModel(dsModel, "opencode")).toEqual(["low", "high", "max"]);
    expect(resolveEffortForModel(dsModel, "opencode", "max")).toBe("max");
    // `medium` is not in ["low", "high", "max"] -> falls back to model default `high`
    expect(resolveEffortForModel(dsModel, "opencode", "medium")).toBe("high");
    expect(getEffortsForModel(undefined, "claude-sdk")).toEqual(["low", "medium", "high", "max"]);

    // Preserves active `high` effort when switching to another model whose own default is `low`
    const solModel = {
      id: "gpt-6.2-sol",
      label: "gpt-6.2-sol",
      reasoningEfforts: ["low", "medium", "high", "xhigh"] as ("low" | "medium" | "high" | "xhigh")[],
      defaultReasoningEffort: "low" as const,
    };
    expect(resolveEffortForModel(solModel, "codex-app", "high")).toBe("high");

    // Clamps to nearest supported effort instead of dropping to a lower default
    const cappedModel = {
      id: "gpt-6.2-lite",
      label: "gpt-6.2-lite",
      reasoningEfforts: ["low", "medium"] as ("low" | "medium")[],
      defaultReasoningEffort: "low" as const,
    };
    expect(resolveEffortForModel(cappedModel, "codex-app", "high")).toBe("medium");
  });

  it("maps slider pointer coordinates cleanly to discrete stop indices", () => {
    // Track [100, 300] (width 200), inset 12 -> usable [112, 288]
    expect(computeEffortIndexFromClientX(90, 100, 200, 4)).toBe(0);
    expect(computeEffortIndexFromClientX(112, 100, 200, 4)).toBe(0);
    expect(computeEffortIndexFromClientX(170, 100, 200, 4)).toBe(1);
    expect(computeEffortIndexFromClientX(230, 100, 200, 4)).toBe(2);
    expect(computeEffortIndexFromClientX(288, 100, 200, 4)).toBe(3);
    expect(computeEffortIndexFromClientX(350, 100, 200, 4)).toBe(3);
    expect(computeEffortIndexFromClientX(180, 100, 200, 1)).toBe(0);
  });

  it("renders inline Claude-style effort slider with no cascading submenu", () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "opencode",
        selectedModel: "opencode/deepseek-v4.1-flash-free",
        selectedEffort: "high",
        runtime: OPENCODE_RUNTIME,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );

    expect(html).toContain("DeepSeek V4.1 Flash Free");
    expect(html).toContain("Flint 1.1 Free");
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-label="思考强度"');
    expect(html).toContain("ag-effort-section");
    expect(html).toContain("tier-high");
    expect(html).toContain("ag-effort-thumb");
    expect(html).not.toContain("ag-effort-submenu");
  });
});
