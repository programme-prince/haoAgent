import { resolveUiLocale, type ResolvedUiLocale } from "../types/settings.js";
import { EN_US_MESSAGES } from "./en-US.js";
import { ZH_CN_MESSAGES, type SharedMessageKey } from "./zh-CN.js";

export type { SharedMessageKey };
export { ZH_CN_MESSAGES, EN_US_MESSAGES };

export const SHARED_MESSAGES: Record<ResolvedUiLocale, Record<SharedMessageKey, string>> = {
  "zh-CN": ZH_CN_MESSAGES,
  "en-US": EN_US_MESSAGES,
};

export function formatMessage(
  key: SharedMessageKey,
  locale: ResolvedUiLocale = "zh-CN",
  params?: Record<string, string | number>
): string {
  const dict = SHARED_MESSAGES[locale] ?? ZH_CN_MESSAGES;
  let template = dict[key] ?? ZH_CN_MESSAGES[key] ?? key;
  if (params) {
    template = template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      name in params ? String(params[name]) : ""
    );
  }
  return template;
}

export function getDefaultTeamTemplates(localeInput?: string | ResolvedUiLocale) {
  const locale =
    localeInput === "en-US" || localeInput === "zh-CN"
      ? localeInput
      : resolveUiLocale("system", localeInput);
  return {
    master: {
      id: "bot_master",
      name: formatMessage("defaults.bots.master.name", locale),
      role: formatMessage("defaults.bots.master.role", locale),
      persona: formatMessage("defaults.bots.master.persona", locale),
    },
    frontend: {
      id: "bot_frontend",
      name: formatMessage("defaults.bots.frontend.name", locale),
      role: formatMessage("defaults.bots.frontend.role", locale),
      persona: formatMessage("defaults.bots.frontend.persona", locale),
    },
    backend: {
      id: "bot_backend",
      name: formatMessage("defaults.bots.backend.name", locale),
      role: formatMessage("defaults.bots.backend.role", locale),
      persona: formatMessage("defaults.bots.backend.persona", locale),
    },
    defaultGroup: {
      id: "ch_grp_default",
      name: formatMessage("defaults.groups.default.name", locale),
    },
  };
}

/**
 * Class used to throw typed, localizable API errors from daemon stores/helpers.
 */
export class CodedError extends Error {
  constructor(
    readonly code: SharedMessageKey,
    readonly params?: Record<string, string | number>,
    readonly statusCode = 400,
    locale: ResolvedUiLocale = "zh-CN"
  ) {
    super(formatMessage(code, locale, params));
    this.name = "CodedError";
  }
}
