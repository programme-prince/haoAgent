import { describe, expect, it } from "vitest";
import type { RuntimeModelOption } from "@haoagent/shared";
import {
  buildBotReasoningEffortState,
  reconcileBotReasoningEffortOnModelChange,
} from "./bot-reasoning-effort.js";

const SAMPLE_MODELS: RuntimeModelOption[] = [
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    isDefault: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4 Mini",
    reasoningEfforts: ["low", "medium"],
    defaultReasoningEffort: "low",
  },
  {
    id: "plain-model",
    label: "Plain Model",
    reasoningEfforts: [],
  },
];

describe("bot-reasoning-effort", () => {
  it("uses default runtime model efforts when Bot model is empty", () => {
    const state = buildBotReasoningEffortState({
      runtimeType: "codex-app",
      models: SAMPLE_MODELS,
      configuredModel: undefined,
      configuredEffort: undefined,
    });

    expect(state.supportsEffort).toBe(true);
    expect(state.disabled).toBe(false);
    expect(state.displayValue).toBe("模型默认（Medium）");
    expect(state.selectOptions.map((o) => o.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(state.selectOptions.find((o) => o.value === "medium")?.badge).toBe("默认");
  });

  it("displays configured effort label and keeps unsupported saved effort clearable", () => {
    const supported = buildBotReasoningEffortState({
      runtimeType: "codex-app",
      models: SAMPLE_MODELS,
      configuredModel: "gpt-5.4",
      configuredEffort: "xhigh",
    });
    expect(supported.displayValue).toBe("Extra High");
    expect(supported.hasCustomSavedEffort).toBe(false);

    const unsupportedModelWithSaved = buildBotReasoningEffortState({
      runtimeType: "codex-app",
      models: SAMPLE_MODELS,
      configuredModel: "plain-model",
      configuredEffort: "high",
    });
    expect(unsupportedModelWithSaved.supportsEffort).toBe(false);
    expect(unsupportedModelWithSaved.hasCustomSavedEffort).toBe(true);
    expect(unsupportedModelWithSaved.disabled).toBe(false);
    expect(unsupportedModelWithSaved.selectOptions.map((o) => o.value)).toEqual(["", "high"]);
    expect(unsupportedModelWithSaved.selectOptions[1]?.badge).toBe("当前已存");

    const unsupportedModelEmpty = buildBotReasoningEffortState({
      runtimeType: "codex-app",
      models: SAMPLE_MODELS,
      configuredModel: "plain-model",
      configuredEffort: undefined,
    });
    expect(unsupportedModelEmpty.supportsEffort).toBe(false);
    expect(unsupportedModelEmpty.disabled).toBe(true);
    expect(unsupportedModelEmpty.displayValue).toBe("当前模型不支持调节");
  });

  it("reconciles reasoning effort when switching models", () => {
    // Empty effort stays empty (follow new model default)
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "codex-app",
        models: SAMPLE_MODELS,
        nextModel: "gpt-5.4-mini",
        currentEffort: undefined,
      })
    ).toBeUndefined();

    // Preserves effort when supported by target model
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "codex-app",
        models: SAMPLE_MODELS,
        nextModel: "gpt-5.4-mini",
        currentEffort: "low",
      })
    ).toBe("low");

    // Adapts to closest supported effort when target model has narrower range
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "codex-app",
        models: SAMPLE_MODELS,
        nextModel: "gpt-5.4-mini",
        currentEffort: "xhigh",
      })
    ).toBe("medium");

    // Clears effort when target model does not support reasoning effort
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "codex-app",
        models: SAMPLE_MODELS,
        nextModel: "plain-model",
        currentEffort: "high",
      })
    ).toBeUndefined();
  });

  it("preserves effort verbatim for custom or partially typed models", () => {
    // Partially typed id (combobox fires onChange per keystroke) must not clear
    // the effort against runtime fallback tiers.
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "opencode",
        models: SAMPLE_MODELS,
        nextModel: "gpt-5.4-m",
        currentEffort: "high",
      })
    ).toBe("high");

    // Fully custom id absent from the discovered list: daemon preserves too.
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "opencode",
        models: SAMPLE_MODELS,
        nextModel: "custom-provider/some-model",
        currentEffort: "xhigh",
      })
    ).toBe("xhigh");

    // No discovered models yet: preserve rather than adapt to fallback tiers.
    expect(
      reconcileBotReasoningEffortOnModelChange({
        runtimeType: "opencode",
        models: [],
        nextModel: "some-model",
        currentEffort: "high",
      })
    ).toBe("high");
  });
});
