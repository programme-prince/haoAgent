import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DEFAULT_THEME_ACCENT,
  THEME_ACCENT_PRESETS,
  isDefaultThemeAccent,
  normalizeHexColor,
  useThemeAccent,
} from "../theme-accent.js";
import "./theme-accent.css";

export function ThemeAccentSettings() {
  const { t } = useTranslation("common");
  const { prefs, tokens, selectPreset, selectCustomColor, reset } = useThemeAccent();
  const [hexDraft, setHexDraft] = useState(prefs.color);
  const [hexInvalid, setHexInvalid] = useState(false);

  useEffect(() => {
    setHexDraft(prefs.color);
    setHexInvalid(false);
  }, [prefs.color]);

  const handleHexChange = (raw: string) => {
    setHexDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      setHexInvalid(false);
      return;
    }
    const normalized = normalizeHexColor(trimmed);
    if (normalized && trimmed.replace(/^#/, "").length === 6) {
      selectCustomColor(normalized);
      setHexInvalid(false);
      return;
    }
    setHexInvalid(!/^#?[0-9a-f]{0,6}$/i.test(trimmed));
  };

  const commitHexDraft = () => {
    const normalized = normalizeHexColor(hexDraft);
    if (!normalized) {
      setHexDraft(prefs.color);
      setHexInvalid(false);
      return;
    }
    selectCustomColor(normalized);
    setHexDraft(normalized);
    setHexInvalid(false);
  };

  const activePreset = THEME_ACCENT_PRESETS.find((item) => item.id === prefs.preset);
  const badgeText = activePreset
    ? t(`settings.appearance.accent.presets.${activePreset.id}`, activePreset.label)
    : t("settings.appearance.accent.customBadge", { color: prefs.color });

  return (
    <>
      <div className="cli-group-header">
        <div className="cli-group-title-wrap">
          <h4>{t("settings.appearance.accent.sectionTitle")}</h4>
          <span className="status-pill muted">{badgeText}</span>
        </div>
      </div>

      <div className="settings-card">
        <div className="bgfx-setting-stack" style={{ marginTop: 0 }}>
          <div className="bgfx-setting-row" style={{ paddingTop: 0, borderTop: "none", display: "block" }}>
            <div className="bgfx-setting-copy" style={{ marginBottom: 10 }}>
              <div className="bgfx-setting-label">{t("settings.appearance.accent.presetLabel")}</div>
              <div className="bgfx-setting-desc">
                {t("settings.appearance.accent.presetDesc")}
              </div>
            </div>
            <div className="theme-accent-presets" role="group" aria-label={t("settings.appearance.accent.presetLabel")}>
              {THEME_ACCENT_PRESETS.map((preset) => {
                const active = prefs.preset === preset.id;
                const presetLabel = t(`settings.appearance.accent.presets.${preset.id}`, preset.label);
                const presetHint = t(`settings.appearance.accent.hints.${preset.id}`, preset.hint);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`theme-accent-swatch-btn ${active ? "active" : ""}`}
                    aria-pressed={active}
                    title={`${presetLabel} (${preset.color}) · ${presetHint}`}
                    onClick={() => selectPreset(preset.id)}
                  >
                    <span className="theme-accent-dot" style={{ background: preset.color }}>
                      {active && (
                        <svg
                          className="theme-accent-dot-check"
                          viewBox="0 0 12 12"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M2.5 6.2 4.8 8.5 9.5 3.5"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      )}
                    </span>
                    <span className="theme-accent-swatch-label">{presetLabel}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bgfx-setting-row">
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">{t("settings.appearance.accent.customLabel")}</div>
              <div className="bgfx-setting-desc">
                {t("settings.appearance.accent.customDesc")}
              </div>
            </div>
            <div className="theme-accent-custom-controls">
              <label
                className="theme-accent-picker-wrap"
                style={{ background: prefs.color }}
                title={t("settings.appearance.accent.pickerTitle")}
              >
                <input
                  className="theme-accent-native-picker"
                  type="color"
                  aria-label={t("settings.appearance.accent.pickerAria")}
                  value={prefs.color}
                  onChange={(e) => {
                    selectCustomColor(e.target.value);
                  }}
                />
              </label>
              <input
                className={`theme-accent-hex-input ${hexInvalid ? "invalid" : ""}`}
                type="text"
                maxLength={7}
                spellCheck={false}
                placeholder={DEFAULT_THEME_ACCENT.color}
                aria-label={t("settings.appearance.accent.hexAria")}
                value={hexDraft}
                onChange={(e) => handleHexChange(e.target.value)}
                onBlur={commitHexDraft}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitHexDraft();
                    e.currentTarget.blur();
                  } else if (e.key === "Escape") {
                    setHexDraft(prefs.color);
                    setHexInvalid(false);
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          </div>

          <div className="theme-accent-preview-block">
            <div className="theme-accent-preview-head">
              <div className="bgfx-setting-label">{t("settings.appearance.accent.previewLabel")}</div>
              <span className="theme-accent-preview-meta">
                {t("settings.appearance.accent.previewMeta", { fill: tokens.fill, accent: tokens.accent })}
              </span>
            </div>
            <div className="theme-accent-preview-bar" aria-hidden="true">
              <span className="theme-accent-preview-cta">{t("settings.appearance.accent.previewCta")}</span>
              <span className="theme-accent-preview-send">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M8 12.5V3.5M8 3.5L4 7.5M8 3.5L12 7.5"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="theme-accent-preview-switch">
                <span className="theme-accent-preview-switch-knob" />
              </span>
              <span className="theme-accent-preview-chip">{t("settings.appearance.accent.previewChip")}</span>
              <span className="theme-accent-preview-link">{t("settings.appearance.accent.previewLink")}</span>
            </div>
          </div>

          <div className="bgfx-setting-row">
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">{t("settings.appearance.accent.resetLabel")}</div>
              <div className="bgfx-setting-desc">
                {t("settings.appearance.accent.resetDesc", { color: DEFAULT_THEME_ACCENT.color })}
              </div>
            </div>
            <button
              type="button"
              className="btn sm"
              disabled={isDefaultThemeAccent(prefs)}
              onClick={reset}
            >
              {t("actions.reset")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
