import { useCallback, useEffect, useRef, useState } from "react";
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
  // Keep only the active text-input draft in state (`null` displays `prefs.color` directly).
  // Mirroring `prefs.color` via useEffect+setState caused React error #185 (nestedUpdateCount > 50)
  // when dragging the native <input type="color"> picker rapidly with useSyncExternalStore.
  const [hexDraft, setHexDraft] = useState<string | null>(null);
  const [hexInvalid, setHexInvalid] = useState(false);
  const colorInputRef = useRef<HTMLInputElement | null>(null);
  const prefsColorRef = useRef(prefs.color);
  prefsColorRef.current = prefs.color;
  const pendingPickerColorRef = useRef<string | null>(null);
  const pickerRafRef = useRef<number | null>(null);

  // Sync the uncontrolled native color input DOM value when prefs change externally
  // (preset/reset/hex edit/storage event) without triggering React restoreControlledState
  // during rAF-coalesced drags. Never calls setState here.
  useEffect(() => {
    if (
      colorInputRef.current &&
      pendingPickerColorRef.current === null &&
      colorInputRef.current.value !== prefs.color
    ) {
      colorInputRef.current.value = prefs.color;
    }
  }, [prefs.color]);

  const cancelPendingPicker = useCallback(() => {
    if (pickerRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pickerRafRef.current);
    }
    pickerRafRef.current = null;
    pendingPickerColorRef.current = null;
    if (colorInputRef.current && colorInputRef.current.value !== prefsColorRef.current) {
      colorInputRef.current.value = prefsColorRef.current;
    }
  }, []);

  const flushPendingPicker = useCallback(() => {
    if (pickerRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pickerRafRef.current);
    }
    pickerRafRef.current = null;
    const next = pendingPickerColorRef.current;
    pendingPickerColorRef.current = null;
    if (next !== null) {
      selectCustomColor(next);
    }
  }, [selectCustomColor]);

  useEffect(() => flushPendingPicker, [flushPendingPicker]);

  const handlePickerChange = (raw: string) => {
    if (hexDraft !== null) setHexDraft(null);
    if (hexInvalid) setHexInvalid(false);
    pendingPickerColorRef.current = raw;
    if (typeof requestAnimationFrame !== "function") {
      flushPendingPicker();
      return;
    }
    if (pickerRafRef.current === null) {
      pickerRafRef.current = requestAnimationFrame(() => {
        pickerRafRef.current = null;
        const next = pendingPickerColorRef.current;
        pendingPickerColorRef.current = null;
        if (next !== null) {
          selectCustomColor(next);
        }
      });
    }
  };

  const handleHexChange = (raw: string) => {
    cancelPendingPicker();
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
    if (hexDraft === null) {
      setHexInvalid(false);
      return;
    }
    const normalized = normalizeHexColor(hexDraft);
    if (!normalized) {
      setHexDraft(null);
      setHexInvalid(false);
      return;
    }
    cancelPendingPicker();
    selectCustomColor(normalized);
    setHexDraft(null);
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
                    onClick={() => {
                      cancelPendingPicker();
                      setHexDraft(null);
                      setHexInvalid(false);
                      selectPreset(preset.id);
                    }}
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
                  ref={colorInputRef}
                  className="theme-accent-native-picker"
                  type="color"
                  aria-label={t("settings.appearance.accent.pickerAria")}
                  defaultValue={prefs.color}
                  onChange={(e) => {
                    handlePickerChange(e.target.value);
                  }}
                  onBlur={flushPendingPicker}
                />
              </label>
              <input
                className={`theme-accent-hex-input ${hexInvalid ? "invalid" : ""}`}
                type="text"
                maxLength={7}
                spellCheck={false}
                placeholder={DEFAULT_THEME_ACCENT.color}
                aria-label={t("settings.appearance.accent.hexAria")}
                value={hexDraft ?? prefs.color}
                onChange={(e) => handleHexChange(e.target.value)}
                onBlur={commitHexDraft}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitHexDraft();
                    e.currentTarget.blur();
                  } else if (e.key === "Escape") {
                    setHexDraft(null);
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
              onClick={() => {
                cancelPendingPicker();
                setHexDraft(null);
                setHexInvalid(false);
                reset();
              }}
            >
              {t("actions.reset")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
