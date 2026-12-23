import { i18n } from "./index.js";
import zhCNAccounts from "../locales/zh-CN/accounts.json";
import zhCNActivity from "../locales/zh-CN/activity.json";
import zhCNBrowser from "../locales/zh-CN/browser.json";
import zhCNChat from "../locales/zh-CN/chat.json";
import zhCNCommon from "../locales/zh-CN/common.json";
import zhCNDefaults from "../locales/zh-CN/defaults.json";
import zhCNEditor from "../locales/zh-CN/editor.json";
import zhCNErrors from "../locales/zh-CN/errors.json";
import zhCNGit from "../locales/zh-CN/git.json";
import zhCNInspector from "../locales/zh-CN/inspector.json";
import zhCNMemory from "../locales/zh-CN/memory.json";
import zhCNMenu from "../locales/zh-CN/menu.json";
import zhCNMisc from "../locales/zh-CN/misc.json";
import zhCNModals from "../locales/zh-CN/modals.json";
import zhCNProjects from "../locales/zh-CN/projects.json";
import zhCNSettings from "../locales/zh-CN/settings.json";
import zhCNTerminal from "../locales/zh-CN/terminal.json";

/**
 * Translation helper for code that runs outside the React tree: plain `.ts`
 * utilities, hooks and module-level constants, where `useTranslation()` is not
 * available.
 *
 * Two rules keep this correct:
 *
 * 1. Never call `tr()` at module top level. Module bodies run before
 *    `initI18n()` in `main.tsx`, so a top-level call would freeze the zh-CN
 *    fallback and ignore the user's language. Call it inside a function, or
 *    expose it through a lazy getter.
 * 2. Never inline a Chinese literal as the fallback. The fallback is looked up
 *    in the bundled zh-CN resources instead, so the only Chinese left in the
 *    source is text that genuinely cannot be translated (protocol prefixes,
 *    persisted values, font family names).
 *
 * `key` is a fully qualified `namespace:path.to.key`. Interpolation uses
 * i18next's `{{name}}` syntax. Do not add `_one` / `_other` plural suffixes:
 * `scripts/i18n-check.mjs` requires zh-CN and en-US to expose identical key
 * sets, which plural suffixes would break.
 */
const zhCN: Record<string, unknown> = {
  common: zhCNCommon,
  errors: zhCNErrors,
  defaults: zhCNDefaults,
  menu: zhCNMenu,
  modals: zhCNModals,
  chat: zhCNChat,
  settings: zhCNSettings,
  activity: zhCNActivity,
  git: zhCNGit,
  terminal: zhCNTerminal,
  memory: zhCNMemory,
  inspector: zhCNInspector,
  browser: zhCNBrowser,
  accounts: zhCNAccounts,
  projects: zhCNProjects,
  editor: zhCNEditor,
  misc: zhCNMisc,
};

function lookup(source: unknown, path: string): string | undefined {
  let current: unknown = source;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

function interpolate(template: string, options?: Record<string, unknown>): string {
  if (!options) return template;
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (match, name: string) => {
    const value = options[name];
    return value === undefined || value === null ? match : String(value);
  });
}

const isDevMode = Boolean(
  (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV
);

export function tr(key: string, options?: Record<string, unknown>): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string, o?: Record<string, unknown>) => string)(key, options);
  }
  const separator = key.indexOf(":");
  const namespace = separator === -1 ? "common" : key.slice(0, separator);
  const path = separator === -1 ? key : key.slice(separator + 1);
  const fallback = lookup(zhCN[namespace], path);
  if (fallback === undefined) {
    if (isDevMode) console.warn(`[i18n] Missing zh-CN fallback for "${key}"`);
    return key;
  }
  return interpolate(fallback, options);
}
