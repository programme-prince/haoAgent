import {
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  resolveReasoningEffortForModel,
  type ReasoningEffort,
  type RuntimeModelOption,
  type RuntimeReasoningEffortOption,
  type RuntimeType,
} from "@haoagent/shared";
import type { InspectorSelectOption } from "./InspectorSelect.js";

export interface BotReasoningEffortState {
  effectiveModel?: RuntimeModelOption;
  effortOptions: RuntimeReasoningEffortOption[];
  supportsEffort: boolean;
  configuredEffort?: ReasoningEffort;
  hasCustomSavedEffort: boolean;
  defaultEffortId?: ReasoningEffort;
  defaultEffortLabel?: string;
  displayValue: string;
  selectOptions: InspectorSelectOption[];
  disabled: boolean;
}

export function resolveEffectiveBotModel(
  models: readonly RuntimeModelOption[],
  configuredModel?: string
): RuntimeModelOption | undefined {
  const trimmed = configuredModel?.trim();
  if (trimmed) {
    return models.find((m) => m.id === trimmed);
  }
  return models.find((m) => m.isDefault) ?? models[0];
}

export function formatBotReasoningEffortLabel(
  effort: ReasoningEffort,
  effortOptions: readonly RuntimeReasoningEffortOption[] = []
): string {
  const index = effortOptions.findIndex((opt) => opt.id === effort);
  const opt = index >= 0 ? effortOptions[index] : undefined;
  return getReasoningEffortMeta(
    effort,
    opt,
    index >= 0 ? { index, total: effortOptions.length } : undefined
  ).label;
}

export function buildBotReasoningEffortState(input: {
  runtimeType: RuntimeType;
  models: readonly RuntimeModelOption[];
  configuredModel?: string;
  configuredEffort?: ReasoningEffort;
}): BotReasoningEffortState {
  const effectiveModel = resolveEffectiveBotModel(input.models, input.configuredModel);
  const effortOptions = getModelReasoningEffortOptions(effectiveModel, input.runtimeType);
  const supportsEffort = effortOptions.length > 0;
  const configuredEffort = input.configuredEffort?.trim() || undefined;
  const hasCustomSavedEffort = Boolean(
    configuredEffort && !effortOptions.some((opt) => opt.id === configuredEffort)
  );

  const defaultEffortId =
    effectiveModel?.defaultReasoningEffort &&
    effortOptions.some((opt) => opt.id === effectiveModel.defaultReasoningEffort)
      ? effectiveModel.defaultReasoningEffort
      : undefined;
  const defaultEffortLabel = defaultEffortId
    ? formatBotReasoningEffortLabel(defaultEffortId, effortOptions)
    : undefined;

  const selectOptions: InspectorSelectOption[] = [
    {
      value: "",
      label: supportsEffort ? "模型默认" : "当前模型不支持调节",
      sublabel: supportsEffort
        ? defaultEffortLabel
          ? `跟随模型默认思考强度（当前：${defaultEffortLabel}）`
          : "跟随模型 / CLI 默认思考强度"
        : "当前模型未提供可选的思考强度档位",
    },
    ...(hasCustomSavedEffort && configuredEffort
      ? [
          {
            value: configuredEffort,
            label: formatBotReasoningEffortLabel(configuredEffort),
            sublabel: `${configuredEffort}（当前模型未声明此档位，建议重新选择）`,
            badge: "当前已存",
          },
        ]
      : []),
    ...effortOptions.map((opt, idx) => {
      const meta = getReasoningEffortMeta(opt.id, opt, {
        index: idx,
        total: effortOptions.length,
      });
      return {
        value: opt.id,
        label: meta.label,
        sublabel: meta.nativeDescription || meta.desc || opt.id,
        badge: opt.id === defaultEffortId ? "默认" : undefined,
      };
    }),
  ];

  let displayValue: string;
  if (!supportsEffort && !configuredEffort) {
    displayValue = "当前模型不支持调节";
  } else if (configuredEffort) {
    displayValue = formatBotReasoningEffortLabel(configuredEffort, effortOptions);
  } else if (defaultEffortLabel) {
    displayValue = `模型默认（${defaultEffortLabel}）`;
  } else {
    displayValue = "模型默认";
  }

  return {
    effectiveModel,
    effortOptions,
    supportsEffort,
    configuredEffort,
    hasCustomSavedEffort,
    defaultEffortId,
    defaultEffortLabel,
    displayValue,
    selectOptions,
    disabled: !supportsEffort && !configuredEffort,
  };
}

export function reconcileBotReasoningEffortOnModelChange(input: {
  runtimeType: RuntimeType;
  models: readonly RuntimeModelOption[];
  nextModel?: string;
  currentEffort?: ReasoningEffort;
}): ReasoningEffort | undefined {
  const trimmed = input.currentEffort?.trim();
  if (!trimmed) return undefined;
  // Unknown/custom model (including a partially typed id in the create-bot
  // combobox): preserve the effort verbatim instead of adapting it against
  // runtime fallback tiers. This mirrors the daemon, which returns the
  // requested effort unchanged when the model is not in the discovered list,
  // and avoids silently clearing the effort on the first keystroke.
  const nextModelId = input.nextModel?.trim();
  if (nextModelId && !input.models.some((m) => m.id === nextModelId)) {
    return trimmed as ReasoningEffort;
  }
  const nextModelObj = resolveEffectiveBotModel(input.models, input.nextModel);
  return resolveReasoningEffortForModel(nextModelObj, input.runtimeType, trimmed);
}
