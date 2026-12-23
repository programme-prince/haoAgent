import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import enUSCommon from "../locales/en-US/common.json";
import zhCNCommon from "../locales/zh-CN/common.json";
import {
  applyLocaleToDocument,
  initLanguagePref,
  readLanguagePref,
  resolveLocale,
  subscribeLanguagePref,
  type ResolvedLocale,
} from "./language-prefs.js";

const resources = {
  "zh-CN": { common: zhCNCommon },
  "en-US": { common: enUSCommon },
} as const;

let initialized = false;

export function initI18n(): ResolvedLocale {
  const resolved = initLanguagePref();
  if (!initialized) {
    void i18n.use(initReactI18next).init({
      resources,
      lng: resolved,
      fallbackLng: "zh-CN",
      defaultNS: "common",
      ns: ["common"],
      interpolation: {
        escapeValue: false,
      },
      returnNull: false,
    });

    subscribeLanguagePref(() => {
      const next = resolveLocale(readLanguagePref());
      applyLocaleToDocument(next);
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
