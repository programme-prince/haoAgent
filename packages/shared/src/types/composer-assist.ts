import { z } from "zod";

/**
 * 输入框辅助三项能力的开关。三者刻意分开：
 * - suggestions：每轮 Bot 回复结束后给出的「下一步建议胶囊」（默认开）。
 * - enhance：显式的提示词增强（Ctrl+J / 按钮），永远先给对比再由用户决定是否替换（默认开）。
 * - ghostCompletion：打字途中的文末淡色 Tab 补全，命中率低、干扰大，默认关闭。
 */
export interface ComposerAssistPreferences {
  suggestions: boolean;
  enhance: boolean;
  ghostCompletion: boolean;
}

export const DEFAULT_COMPOSER_ASSIST_PREFERENCES: ComposerAssistPreferences = {
  suggestions: true,
  enhance: true,
  ghostCompletion: false,
};

export function cloneDefaultComposerAssist(): ComposerAssistPreferences {
  return { ...DEFAULT_COMPOSER_ASSIST_PREFERENCES };
}

export const ComposerAssistPreferencesPatchSchema = z.object({
  suggestions: z.boolean().optional(),
  enhance: z.boolean().optional(),
  ghostCompletion: z.boolean().optional(),
});
export type ComposerAssistPreferencesPatch = z.infer<typeof ComposerAssistPreferencesPatchSchema>;

export function mergeComposerAssist(
  base: ComposerAssistPreferences,
  patch: ComposerAssistPreferencesPatch
): ComposerAssistPreferences {
  return {
    suggestions: patch.suggestions ?? base.suggestions,
    enhance: patch.enhance ?? base.enhance,
    ghostCompletion: patch.ghostCompletion ?? base.ghostCompletion,
  };
}

export function normalizeComposerAssist(raw: unknown): ComposerAssistPreferences {
  const defaults = cloneDefaultComposerAssist();
  if (!raw || typeof raw !== "object") return defaults;
  const obj = raw as Record<string, unknown>;
  return {
    suggestions: typeof obj.suggestions === "boolean" ? obj.suggestions : defaults.suggestions,
    enhance: typeof obj.enhance === "boolean" ? obj.enhance : defaults.enhance,
    ghostCompletion:
      typeof obj.ghostCompletion === "boolean" ? obj.ghostCompletion : defaults.ghostCompletion,
  };
}

/** 一条下一步建议：可直接填进输入框的文本 + 一句可解释的来源理由。 */
export interface ComposerSuggestion {
  text: string;
  reason: string;
}

export const MAX_COMPOSER_SUGGESTIONS = 4;
