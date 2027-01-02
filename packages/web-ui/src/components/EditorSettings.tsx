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
          value={prefs.fontSize}
          aria-label={t("editorPrefs.fontSizeLabel")}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n) && n >= 10 && n <= 24) {
              void onSave({ fontSize: Math.round(n) });
            }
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
            value={prefs.autoSaveDelayMs}
            aria-label={t("editorPrefs.autoSaveDelayLabel")}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n) && n >= 300 && n <= 10000) {
                void onSave({ autoSaveDelayMs: Math.round(n) });
              }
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
