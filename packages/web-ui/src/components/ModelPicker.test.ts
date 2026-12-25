import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotConfig, RuntimeHealthInfo } from "@haoagent/shared";
import { getOrchestratorOptions } from "./OrchestratorPicker.js";
import {
  computeEffortIndexFromClientX,
  getEffortsForModel,
  groupModelsByProvider,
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

describe("remote CLI picker", () => {
  function render(models: RuntimeHealthInfo["models"], selectedModel?: string) {
    return renderToStaticMarkup(React.createElement(ModelPicker, {
      bot: { ...MOCK_BOT, runtimeConfig: { model: "local-only", reasoningEffort: "high" } },
      runtimeType: "codex-app",
      runtime: { type: "codex-app", available: true, models },
      remote: { host: "host-a", loading: false, issue: "" },
      selectedModel,
      onSelect: async () => {},
    }));
  }

  it("uses static fallback efforts for remote models and respects probed metadata", () => {
    const empty = render([]);
    expect(empty).toContain("远端 CLI 默认");
    expect(empty).not.toContain("local-only");
    expect(empty).toContain("ag-trigger-effort");

    const selected = render([{ id: "r", label: "Remote model" }], "r");
    expect(selected).toContain("远端 · Remote model");
    expect(selected).toContain("ag-trigger-effort");

    const probed = render([{
      id: "r", label: "Remote model",
      reasoningEfforts: ["minimal", "low", "high"], defaultReasoningEffort: "minimal",
    }], "r");
    expect(probed).toContain("ag-trigger-effort");
    expect(probed).toContain("Minimal");

    const noThinking = render([{ id: "r", label: "Remote model", reasoningEfforts: [] }], "r");
    expect(noThinking).not.toContain("ag-trigger-effort");
  });

  it("marks a stale override for reselection without presenting it as an available model", () => {
    const html = render([], "local-only");
    expect(html).toContain("远端模型待重选");
    expect(html).not.toContain("local-only");
  });
});

describe("Antigravity session pairs", () => {
  const runtime: RuntimeHealthInfo = {
    type: "antigravity", available: true, displayName: "Antigravity CLI",
    models: [
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", reasoningEfforts: [] },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", reasoningEfforts: [] },
      { id: "a", label: "Gemini Carbon", reasoningEfforts: ["medium", "high"], antigravityVariants: { medium: "a-mid", high: "a-high" } },
      { id: "gemini-4-neon", label: "Gemini Helium", reasoningEfforts: ["low", "high"], antigravityVariants: { low: "b-low", high: "b-high" } },
      { id: "opus", label: "Claude Opus 5.5" },
      { id: "sonnet", label: "Claude Sonnet 5.5" },
      { id: "other", label: "Other" },
    ],
  };
  it("matches roles by display family and restores the exact independent variants", () => {
    const options = getOrchestratorOptions(runtime.models!);
    expect(options.planner.map(m => m.id)).toEqual(["a", "opus"]);
    expect(options.executor.map(m => m.id)).toEqual(["gemini-4-neon", "sonnet"]);
    const html = renderToStaticMarkup(React.createElement(ModelPicker, {
      bot: MOCK_BOT, runtimeType: "antigravity", runtime, defaultOpen: true,
      selectedModel: "gemini-pro-orchestrator",
      orchestrator: { planner: "a-mid", executor: "b-high" }, onSelect: async () => {},
    }));
    expect(html.match(/>Orchestrator<\/span>/g)).toHaveLength(1);
    expect(html).not.toContain(">Orchestrator (Carbon)</span>");
    expect(html).not.toContain(">Orchestrator (Neon)</span>");
    expect(html).toContain("Carbon Medium → Helium High");
    expect(html).toContain('aria-label="规划模型思考强度"');
    expect(html).toContain('aria-label="执行模型思考强度"');
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(2);
    expect(html).toContain("已应用");
  });
  it("retains separate legacy choices when the catalog cannot supply both roles", () => {
    expect(getOrchestratorOptions(runtime.models!, "v1.5.13").entries).toEqual([]);
    expect(getOrchestratorOptions(runtime.models!, "v1.5.14").entries).toHaveLength(2);
    expect(getOrchestratorOptions([{ id: "gemini-pro-orchestrator", label: "Orchestrator" }]).entries).toEqual([]);
    const html = renderToStaticMarkup(React.createElement(ModelPicker, {
      bot: MOCK_BOT, runtimeType: "antigravity", runtime: { ...runtime, models: runtime.models!.slice(0, 2) },
      selectedModel: "gemini-pro-orchestrator-neon", defaultOpen: true, onSelect: async () => {},
    }));
    expect(html).toContain("Orchestrator (Neon)");
    expect(html).toContain("Orchestrator (Carbon)");
    expect(html).not.toContain("应用组合");
  });
});

describe("ModelPicker effort slider & helpers", () => {
  it("resolves model-specific efforts and clamps unsupported preferred effort", () => {
    const dsModel = OPENCODE_RUNTIME.models![0];
    expect(getEffortsForModel(dsModel, "opencode")).toEqual(["low", "high", "max"]);
    expect(resolveEffortForModel(dsModel, "opencode", "max")).toBe("max");
    // `medium` is not in ["low", "high", "max"] -> falls back to model default `high`
    expect(resolveEffortForModel(dsModel, "opencode", "medium")).toBe("high");
    expect(getEffortsForModel(undefined, "claude-sdk")).toEqual(["low", "medium", "high", "xhigh", "max"]);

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
    // Track [100, 300] (width 200), inset 9 -> usable [109, 291]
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

  it("groups same-named models by provider so OpenCode and DeepSeek stay distinguishable", () => {
    const groupedRuntime: RuntimeHealthInfo = {
      type: "opencode",
      available: true,
      displayName: "OpenCode CLI",
      models: [
        {
          id: "opencode/deepseek-v4.1-flash-free",
          label: "DeepSeek V4.1 Flash 1214 Free",
          providerId: "opencode",
          providerLabel: "OpenCode",
          isDefault: true,
        },
        {
          id: "opencode/big-pickle",
          label: "Big Pickle",
          providerId: "opencode",
          providerLabel: "OpenCode",
        },
        {
          id: "deepseek/deepseek-flash",
          label: "DeepSeek V4.1 Flash 1214",
          providerId: "deepseek",
          providerLabel: "DeepSeek",
        },
      ],
    };

    const groups = groupModelsByProvider(groupedRuntime.models!, [
      "opencode/deepseek-v4.1-flash-free",
    ]);
    expect(groups.map((g) => g.label)).toEqual(["OpenCode", "DeepSeek"]);
    expect(groups[0].models.map((m) => m.id)).toEqual([
      "opencode/deepseek-v4.1-flash-free",
      "opencode/big-pickle",
    ]);

    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "opencode",
        selectedModel: "opencode/deepseek-v4.1-flash-free",
        runtime: groupedRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );

    expect(html).toContain("ag-model-group-head");
    expect(html).toContain("DeepSeek V4.1 Flash 1214 Free");
    expect(html).toContain("DeepSeek V4.1 Flash 1214<");
  });

  it("shows the provider in the trigger only when two providers share a model name", () => {
    const ambiguousRuntime: RuntimeHealthInfo = {
      type: "opencode",
      available: true,
      models: [
        {
          id: "deepseek/deepseek-v4-pro",
          label: "DeepSeek V4 Pro",
          providerId: "deepseek",
          providerLabel: "DeepSeek",
          isDefault: true,
        },
        {
          id: "opencode/deepseek-v4-pro",
          label: "DeepSeek V4 Pro",
          providerId: "opencode",
          providerLabel: "OpenCode",
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "opencode",
        selectedModel: "opencode/deepseek-v4-pro",
        runtime: ambiguousRuntime,
        onSelect: async () => {},
      })
    );

    expect(html).toContain("ag-trigger-provider");
    expect(html).toContain("OpenCode");
  });

  it("offers no free-form model id input", () => {
    // Free-form ids bypassed validation: a typo was saved as-is and the gateway then
    // silently served a different model, so the picker only lists discovered models.
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "opencode",
        selectedModel: "opencode/deepseek-v4.1-flash-free",
        runtime: OPENCODE_RUNTIME,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(html).not.toContain("手动指定模型 ID");
    expect(html).not.toContain("ag-custom-inline");
    expect(html).not.toContain("ag-custom-btn");
  });

  it("still shows a stale custom id that is already stored on the session", () => {
    // Sessions saved before the input was removed must keep displaying the id they
    // actually hold, instead of silently claiming the default model is selected.
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "opencode",
        selectedModel: "my-own-model-not-in-list",
        selectedEffort: "high",
        runtime: OPENCODE_RUNTIME,
        onSelect: async () => {},
      })
    );
    const trigger = html.match(/ag-model-trigger[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(trigger).toContain("my-own-model-not-in-list");
    expect(trigger).toContain("ag-trigger-name custom");
    expect(trigger).not.toContain(">Trae<");
  });

  it("keeps an ungrouped list when no provider metadata is available", () => {
    const plainRuntime: RuntimeHealthInfo = {
      type: "claude-sdk",
      available: true,
      models: [
        { id: "claude-opus-4", label: "Claude Opus 4" },
        { id: "claude-sonnet-4", label: "Claude Sonnet 4" },
      ],
    };

    expect(groupModelsByProvider(plainRuntime.models!)).toHaveLength(1);
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "claude-sdk",
        selectedModel: "claude-opus-4",
        runtime: plainRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(html).not.toContain("ag-model-group-head");
  });

  it("renders native per-model modes like persistent and none, and hides slider when model has no effort modes", () => {
    const codexRuntime: RuntimeHealthInfo = {
      type: "codex-app",
      available: true,
      models: [
        {
          id: "gpt-6.3-astra",
          label: "gpt-6.3-astra",
          isDefault: true,
          reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "persistent"],
          reasoningEffortOptions: [
            { id: "low", description: "Fast responses" },
            { id: "medium" },
            { id: "high" },
            { id: "xhigh" },
            { id: "max" },
            { id: "persistent", description: "Keep working on long-running tasks" },
          ],
          defaultReasoningEffort: "low",
        },
        {
          id: "zcode/GLM-5.2",
          label: "GLM-5.2",
          reasoningEfforts: ["none", "high", "max"],
          defaultReasoningEffort: "high",
        },
        {
          id: "baobao321/codex-auto-review",
          label: "codex-auto-review",
          reasoningEfforts: [],
        },
      ],
    };

    const persistentHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "codex-app",
        selectedModel: "gpt-6.3-astra",
        selectedEffort: "persistent",
        runtime: codexRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(persistentHtml).toContain("Persistent");
    expect(persistentHtml).toContain("持续深度推理");
    expect(persistentHtml).toContain('aria-valuemax="5"');
    expect(persistentHtml).not.toContain("关闭思考");

    const noneHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "codex-app",
        selectedModel: "zcode/GLM-5.2",
        selectedEffort: "none",
        runtime: codexRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(noneHtml).toContain("None");
    expect(noneHtml).toContain("关闭思考");
    expect(noneHtml).toContain('aria-valuemax="2"');

    const unsupportedHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: MOCK_BOT,
        runtimeType: "codex-app",
        selectedModel: "baobao321/codex-auto-review",
        selectedEffort: "high",
        runtime: codexRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(unsupportedHtml).not.toContain('role="slider"');
    expect(unsupportedHtml).not.toContain("ag-trigger-effort");
    expect(unsupportedHtml).toContain("当前模型不支持调节思考模式");
  });
});

describe("session model fallback", () => {
  const runtime: RuntimeHealthInfo = {
    type: "claude-sdk",
    available: true,
    displayName: "Claude Code",
    models: [
      { id: "group/wb-glm-5.3-flash[1m]", label: "wb GLM 5.3 Flash" },
      { id: "group/wb-deepseek-v4.1-flash[1m]", label: "wb DeepSeek V4.1 Flash", isDefault: true },
    ],
  };

  it("shows the bot runtime model when the session has no model of its own", () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: {
          ...MOCK_BOT,
          runtimeType: "claude-sdk",
          runtimeConfig: { model: "group/wb-glm-5.3-flash[1m]" },
        },
        runtimeType: "claude-sdk",
        runtime,
        onSelect: async () => {},
      })
    );
    expect(html).toContain("wb GLM 5.3 Flash");
    expect(html).not.toContain("wb DeepSeek V4.1 Flash");
  });

  it("prefers the session model over the bot runtime model", () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: {
          ...MOCK_BOT,
          runtimeType: "claude-sdk",
          runtimeConfig: { model: "group/wb-glm-5.3-flash[1m]" },
        },
        runtimeType: "claude-sdk",
        selectedModel: "group/wb-deepseek-v4.1-flash[1m]",
        runtime,
        onSelect: async () => {},
      })
    );
    expect(html).toContain("wb DeepSeek V4.1 Flash");
  });

  it("does not inherit a bot model or effort from a different runtime", () => {
    const claudeBot: BotConfig = {
      ...MOCK_BOT,
      runtimeType: "claude-sdk",
      runtimeConfig: {
        model: "deepseek/deepseek-flash[1m]",
        reasoningEffort: "high",
      },
    };
    const agyRuntime: RuntimeHealthInfo = {
      type: "antigravity",
      available: true,
      displayName: "Antigravity CLI",
      models: [
        { id: "gemini-4-neon", label: "Gemini Neon", isDefault: true, reasoningEfforts: ["low", "high"] },
        { id: "gemini-4-carbon", label: "Gemini Carbon", reasoningEfforts: ["medium", "high"] },
      ],
    };
    const dshRuntime: RuntimeHealthInfo = {
      type: "dsh",
      available: true,
      displayName: "DeepSeek Harness",
      models: [
        { id: "deepseek-v4-flash", label: "deepseek-v4-flash", isDefault: true },
        { id: "deepseek-v4-pro", label: "deepseek-v4-pro" },
      ],
    };

    const agyHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: claudeBot,
        runtimeType: "antigravity",
        runtime: agyRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(agyHtml).toContain("Gemini Neon");
    expect(agyHtml).not.toContain("deepseek/deepseek-flash[1m]");
    expect(agyHtml).not.toContain("已保存的模型不在当前可用目录中");

    const dshHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: claudeBot,
        runtimeType: "dsh",
        runtime: dshRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(dshHtml).toContain("deepseek-v4-flash");
    expect(dshHtml).not.toContain("deepseek/deepseek-flash[1m]");
    expect(dshHtml).not.toContain("已保存的模型不在当前可用目录中");

    const agyCustomHtml = renderToStaticMarkup(
      React.createElement(ModelPicker, {
        bot: claudeBot,
        runtimeType: "antigravity",
        selectedModel: "gemini-4-carbon",
        runtime: agyRuntime,
        defaultOpen: true,
        onSelect: async () => {},
      })
    );
    expect(agyCustomHtml).toContain("gemini-4-neon");
    expect(agyCustomHtml).not.toContain("deepseek/deepseek-flash[1m]");
  });
});
