import { useTranslation } from "react-i18next";
import {
  useLanguagePref,
  type LanguagePref,
  type ResolvedLocale,
} from "../i18n/language-prefs.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

const LOCALE_NATIVE_NAME: Record<ResolvedLocale, string> = {
  "zh-CN": "简体中文",
  "en-US": "English",
};

export function LanguageSettings() {
  const { t } = useTranslation("common");
  const { pref, locale, setPref } = useLanguagePref();

  const options: Array<{ value: LanguagePref; label: string }> = [
    { value: "system", label: t("settings.appearance.language.options.system") },
    { value: "zh-CN", label: t("settings.appearance.language.options.zh-CN") },
    { value: "en-US", label: t("settings.appearance.language.options.en-US") },
  ];

  return (
    <>
      <div className="cli-group-header" style={{ marginTop: 24 }}>
        <div className="cli-group-title-wrap">
          <h4>{t("settings.appearance.language.sectionTitle")}</h4>
          <span className="status-pill muted">
            {t("settings.appearance.language.currentBadge", {
              locale: LOCALE_NATIVE_NAME[locale],
            })}
          </span>
        </div>
      </div>

      <div className="settings-card">
        <div className="bgfx-setting-stack" style={{ marginTop: 0 }}>
          <div className="bgfx-setting-row" style={{ paddingTop: 0, borderTop: "none" }}>
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">
                {t("settings.appearance.language.label")}
              </div>
              <div className="bgfx-setting-desc">
                {t("settings.appearance.language.description")}
              </div>
              <div className="bgfx-setting-desc" style={{ marginTop: 4, opacity: 0.85 }}>
                {t("settings.appearance.language.agentReplyNote")}
              </div>
              {locale === "en-US" && (
                <div className="bgfx-setting-desc" style={{ marginTop: 4, opacity: 0.85 }}>
                  {t("settings.appearance.language.migrationNote")}
                </div>
              )}
            </div>
            <div className="chat-font-select">
              <InspectorCompactSelect
                ariaLabel={t("settings.appearance.language.ariaLabel")}
                popoverTitle={t("settings.appearance.language.popoverTitle")}
                value={pref}
                options={options}
                onChange={(value) => {
                  setPref(value as LanguagePref);
                }}
              />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
