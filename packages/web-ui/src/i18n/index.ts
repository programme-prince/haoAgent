import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import enUSAccounts from "../locales/en-US/accounts.json";
import enUSActivity from "../locales/en-US/activity.json";
import enUSBrowser from "../locales/en-US/browser.json";
import enUSChat from "../locales/en-US/chat.json";
import enUSCommon from "../locales/en-US/common.json";
import enUSDefaults from "../locales/en-US/defaults.json";
import enUSEditor from "../locales/en-US/editor.json";
import enUSErrors from "../locales/en-US/errors.json";
import enUSGit from "../locales/en-US/git.json";
import enUSInspector from "../locales/en-US/inspector.json";
import enUSMemory from "../locales/en-US/memory.json";
import enUSMenu from "../locales/en-US/menu.json";
import enUSMisc from "../locales/en-US/misc.json";
import enUSModals from "../locales/en-US/modals.json";
import enUSOnboarding from "../locales/en-US/onboarding.json";
import enUSProjects from "../locales/en-US/projects.json";
import enUSResourceManager from "../locales/en-US/resourceManager.json";
import enUSSettings from "../locales/en-US/settings.json";
import enUSTerminal from "../locales/en-US/terminal.json";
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
import zhCNOnboarding from "../locales/zh-CN/onboarding.json";
import zhCNProjects from "../locales/zh-CN/projects.json";
import zhCNResourceManager from "../locales/zh-CN/resourceManager.json";
import zhCNSettings from "../locales/zh-CN/settings.json";
import zhCNTerminal from "../locales/zh-CN/terminal.json";
import {
  applyLocaleToDocument,
  initLanguagePref,
  notifyDesktopLocale,
  readLanguagePref,
  registerLocaleSyncHandler,
  resolveLocale,
  subscribeLanguagePref,
  type ResolvedLocale,
} from "./language-prefs.js";

const resources = {
  "zh-CN": {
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
    onboarding: zhCNOnboarding,
    resourceManager: zhCNResourceManager,
  },
  "en-US": {
    common: enUSCommon,
    errors: enUSErrors,
    defaults: enUSDefaults,
    menu: enUSMenu,
    modals: enUSModals,
    chat: enUSChat,
    settings: enUSSettings,
    activity: enUSActivity,
    git: enUSGit,
    terminal: enUSTerminal,
    memory: enUSMemory,
    inspector: enUSInspector,
    browser: enUSBrowser,
    accounts: enUSAccounts,
    projects: enUSProjects,
    editor: enUSEditor,
    misc: enUSMisc,
    onboarding: enUSOnboarding,
    resourceManager: enUSResourceManager,
  },
} as const;

export const I18N_NAMESPACES = [
  "common",
  "errors",
  "defaults",
  "menu",
  "modals",
  "chat",
  "settings",
  "activity",
  "git",
  "terminal",
  "memory",
  "inspector",
  "browser",
  "accounts",
  "projects",
  "editor",
  "misc",
  "onboarding",
  "resourceManager",
] as const;

let initialized = false;

const isDevMode = Boolean(
  (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV
);

export function initI18n(options?: {
  onLocaleSync?: (pref: "system" | "zh-CN" | "en-US") => void;
}): ResolvedLocale {
  if (options?.onLocaleSync) {
    registerLocaleSyncHandler(options.onLocaleSync);
  }
  const resolved = initLanguagePref();
  const pref = readLanguagePref();
  notifyDesktopLocale(pref);
  // Sync the persisted preference on startup as well as on change: the daemon's
  // DB may predate the locale sync (or come from another install), and default
  // session/branch names are generated from the daemon-side uiLocale setting.
  options?.onLocaleSync?.(pref);
  if (!initialized) {
    void i18n.use(initReactI18next).init({
      resources,
      lng: resolved,
      fallbackLng: isDevMode ? false : "en-US",
      defaultNS: "common",
      ns: [...I18N_NAMESPACES],
      interpolation: {
        escapeValue: false,
      },
      returnNull: false,
      saveMissing: isDevMode,
      missingKeyHandler: isDevMode
        ? (lngs, ns, key) => {
            console.warn(
              `[i18n] Missing translation key "${ns}:${key}" for locale(s): ${lngs.join(", ")}`
            );
          }
        : undefined,
    });

    subscribeLanguagePref(() => {
      const nextPref = readLanguagePref();
      const next = resolveLocale(nextPref);
      applyLocaleToDocument(next);
      notifyDesktopLocale(nextPref);
      if (i18n.language !== next) {
        void i18n.changeLanguage(next);
      }
    });

    initialized = true;
  } else if (i18n.language !== resolved) {
    void i18n.changeLanguage(resolved);
  }
  return resolved;
}

export { i18n };
export * from "./language-prefs.js";
export * from "./format.js";
