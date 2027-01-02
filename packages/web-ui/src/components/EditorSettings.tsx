import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DEFAULT_EDITOR_PREFERENCES,
  type EditorPreferences,
  type EditorPreferencesPatch,
} from "@haoagent/shared";

export interface EditorSettingsProps {
  value?: EditorPreferences;
  onSave: (patch: EditorPreferencesPatch) => Promise<void>;
}

export function EditorSettings({ value, onSave }: EditorSettingsProps) {
  const { t } = useTranslation("settings");
  const prefs = value ?? DEFAULT_EDITOR_PREFERENCES;
  const [fontSizeDraft, setFontSizeDraft] = useState(String(prefs.fontSize));
  const [autoSaveDelayDraft, setAutoSaveDelayDraft] = useState(String(prefs.autoSaveDelayMs));

  useEffect(() => {
    setFontSizeDraft(String(prefs.fontSize));
  }, [prefs.fontSize]);

  useEffect(() => {
    setAutoSaveDelayDraft(String(prefs.autoSaveDelayMs));
  }, [prefs.autoSaveDelayMs]);

  const commitFontSize = () => {
    const n = Number(fontSizeDraft);
    if (!Number.isFinite(n) || fontSizeDraft.trim() === "") {
      setFontSizeDraft(String(prefs.fontSize));
      return;
    }
    const clamped = Math.max(10, Math.min(24, Math.round(n)));
    setFontSizeDraft(String(clamped));
    if (clamped !== prefs.fontSize) void onSave({ fontSize: clamped });
  };

  const commitAutoSaveDelay = () => {
    const n = Number(autoSaveDelayDraft);
    if (!Number.isFinite(n) || autoSaveDelayDraft.trim() === "") {
      setAutoSaveDelayDraft(String(prefs.autoSaveDelayMs));
      return;
    }
    const clamped = Math.max(300, Math.min(10000, Math.round(n)));
    setAutoSaveDelayDraft(String(clamped));
    if (clamped !== prefs.autoSaveDelayMs) void onSave({ autoSaveDelayMs: clamped });
  };

  return (
    <section className="settings-section">
      <h3>{t("editorPrefs.title")}</h3>
      <p className="settings-desc">{t("editorPrefs.description")}</p>

      <div className="settings-row">
        <div>
          <strong>{t("editorPrefs.fontSizeLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.fontSizeDesc")}</div>
        </div>
        <input
          type="number"
          className="input"
          min={10}
          max={24}
          value={fontSizeDraft}
          aria-label={t("editorPrefs.fontSizeLabel")}
          onChange={(e) => {
            setFontSizeDraft(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= 10 && n <= 24) {
              void onSave({ fontSize: Math.round(n) });
            }
          }}
          onBlur={commitFontSize}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitFontSize();
          }}
        />
      </div>

      <label className="settings-row">
        <div>
          <strong>{t("editorPrefs.wordWrapLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.wordWrapDesc")}</div>
        </div>
        <input
          type="checkbox"
          checked={prefs.wordWrap}
          onChange={(e) => void onSave({ wordWrap: e.target.checked })}
        />
      </label>

      <label className="settings-row">
        <div>
          <strong>{t("editorPrefs.minimapLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.minimapDesc")}</div>
        </div>
        <input
          type="checkbox"
          checked={prefs.minimap}
          onChange={(e) => void onSave({ minimap: e.target.checked })}
        />
      </label>

      <label className="settings-row">
        <div>
          <strong>{t("editorPrefs.stickyScrollLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.stickyScrollDesc")}</div>
        </div>
        <input
          type="checkbox"
          checked={prefs.stickyScroll}
          onChange={(e) => void onSave({ stickyScroll: e.target.checked })}
        />
      </label>

      <label className="settings-row">
        <div>
          <strong>{t("editorPrefs.autoSaveLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.autoSaveDesc")}</div>
        </div>
        <input
          type="checkbox"
          checked={prefs.autoSave}
          onChange={(e) => void onSave({ autoSave: e.target.checked })}
        />
      </label>

      {prefs.autoSave && (
        <div className="settings-row">
          <div>
            <strong>{t("editorPrefs.autoSaveDelayLabel")}</strong>
            <div className="settings-desc">{t("editorPrefs.autoSaveDelayDesc")}</div>
          </div>
          <input
            type="number"
            className="input"
            min={300}
            max={10000}
            step={100}
            value={autoSaveDelayDraft}
            aria-label={t("editorPrefs.autoSaveDelayLabel")}
            onChange={(e) => {
              setAutoSaveDelayDraft(e.target.value);
              const n = Number(e.target.value);
              if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= 300 && n <= 10000) {
                void onSave({ autoSaveDelayMs: Math.round(n) });
              }
            }}
            onBlur={commitAutoSaveDelay}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitAutoSaveDelay();
            }}
          />
        </div>
      )}

      <label className="settings-row">
        <div>
          <strong>{t("editorPrefs.formatOnSaveLabel")}</strong>
          <div className="settings-desc">{t("editorPrefs.formatOnSaveDesc")}</div>
        </div>
        <input
          type="checkbox"
          checked={prefs.formatOnSave}
          onChange={(e) => void onSave({ formatOnSave: e.target.checked })}
        />
      </label>
    </section>
  );
}
