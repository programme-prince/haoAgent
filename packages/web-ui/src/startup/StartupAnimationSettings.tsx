import { useTranslation } from "react-i18next";
import {
  STARTUP_ANIMATION_FREQUENCIES,
  STARTUP_ANIMATION_SPEEDS,
  STARTUP_ANIMATION_THEMES,
  type StartupAnimationFrequency,
  type StartupAnimationPreferencesPatch,
  type StartupAnimationSpeed,
  type StartupAnimationTheme,
  type SystemInfoResponse,
} from "@haoagent/shared";
import { api } from "../api.js";
import { InspectorCompactSelect } from "../components/InspectorSelect.js";
import { replaceStartupPrefs, useStartupPrefs } from "./prefs.js";

export interface StartupAnimationSettingsProps {
  systemInfo: SystemInfoResponse | null;
  onRefresh: () => Promise<unknown>;
  onToast: (msg: string) => void;
  onPreview?: () => void;
}

export function StartupAnimationSettings({
  onRefresh,
  onToast,
  onPreview,
}: StartupAnimationSettingsProps) {
  const { t } = useTranslation("common");
  const [prefs, updateLocalPrefs] = useStartupPrefs();

  const applyPatch = async (patch: StartupAnimationPreferencesPatch) => {
    const previous = prefs;
    updateLocalPrefs(patch);
    try {
      const res = await api.updateSettings({ startupAnimation: patch });
      if (res.settings.startupAnimation) {
        replaceStartupPrefs(res.settings.startupAnimation);
      }
      await onRefresh();
    } catch (err) {
      replaceStartupPrefs(previous);
      onToast(
        err instanceof Error
          ? err.message
          : t("settings.appearance.startup.saveFailed")
      );
    }
  };

  const frequencyOptions = STARTUP_ANIMATION_FREQUENCIES.map((value) => ({
    value,
    label: t(`settings.appearance.startup.frequencies.${value}`),
  }));

  const showLightWorkbenchNote = prefs.theme === "dark" || prefs.theme === "system";

  return (
    <>
      <div className="cli-group-header" style={{ marginTop: 24 }}>
        <div className="cli-group-title-wrap">
          <h4>{t("settings.appearance.startup.sectionTitle")}</h4>
          <span className={`status-pill ${prefs.enabled ? "ok" : "muted"}`}>
            {prefs.enabled
              ? t("settings.appearance.startup.badgeOn")
              : t("settings.appearance.startup.badgeOff")}
          </span>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">
                {t("settings.appearance.startup.enableTitle")}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("settings.appearance.startup.enableDesc")}
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${prefs.enabled ? "on" : ""}`}
            onClick={() => void applyPatch({ enabled: !prefs.enabled })}
            aria-label={t("settings.appearance.startup.enableTitle")}
            aria-pressed={prefs.enabled}
          >
            <span className="switch-knob" />
          </button>
        </div>

        <div className="bgfx-setting-stack">
          <div
            className={`hao-startup-settings-stack ${prefs.enabled ? "" : "is-disabled"}`}
          >
            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.frequencyLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.frequencyDesc")}
                </div>
              </div>
              <div className="chat-font-select">
                <InspectorCompactSelect
                  ariaLabel={t("settings.appearance.startup.frequencyLabel")}
                  popoverTitle={t("settings.appearance.startup.frequencyLabel")}
                  value={prefs.frequency}
                  options={frequencyOptions}
                  disabled={!prefs.enabled}
                  onChange={(value) =>
                    void applyPatch({ frequency: value as StartupAnimationFrequency })
                  }
                />
              </div>
            </div>

            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.themeLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.themeDesc")}
                </div>
                {showLightWorkbenchNote && (
                  <div className="hao-startup-settings-note">
                    {t("settings.appearance.startup.lightWorkbenchNote")}
                  </div>
                )}
              </div>
              <div
                className="bgfx-seg-group"
                role="group"
                aria-label={t("settings.appearance.startup.themeLabel")}
              >
                {STARTUP_ANIMATION_THEMES.map((theme) => {
                  const active = prefs.theme === theme;
                  return (
                    <button
                      key={theme}
                      type="button"
                      className={`bgfx-seg-btn ${active ? "active" : ""}`}
                      aria-pressed={active}
                      disabled={!prefs.enabled}
                      onClick={() =>
                        void applyPatch({ theme: theme as StartupAnimationTheme })
                      }
                    >
                      {t(`settings.appearance.startup.themes.${theme}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.speedLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.speedDesc")}
                </div>
              </div>
              <div
                className="bgfx-seg-group"
                role="group"
                aria-label={t("settings.appearance.startup.speedLabel")}
              >
                {STARTUP_ANIMATION_SPEEDS.map((speed) => {
                  const active = prefs.speed === speed;
                  return (
                    <button
                      key={speed}
                      type="button"
                      className={`bgfx-seg-btn ${active ? "active" : ""}`}
                      aria-pressed={active}
                      disabled={!prefs.enabled}
                      onClick={() =>
                        void applyPatch({ speed: speed as StartupAnimationSpeed })
                      }
                    >
                      {t(`settings.appearance.startup.speeds.${speed}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.waitRuntimesLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.waitRuntimesDesc")}
                </div>
              </div>
              <button
                type="button"
                className={`switch-btn ${prefs.waitForRuntimes ? "on" : ""}`}
                disabled={!prefs.enabled}
                onClick={() =>
                  void applyPatch({ waitForRuntimes: !prefs.waitForRuntimes })
                }
                aria-label={t("settings.appearance.startup.waitRuntimesLabel")}
                aria-pressed={prefs.waitForRuntimes}
              >
                <span className="switch-knob" />
              </button>
            </div>

            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.allowSkipLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.allowSkipDesc")}
                </div>
              </div>
              <button
                type="button"
                className={`switch-btn ${prefs.allowSkip ? "on" : ""}`}
                disabled={!prefs.enabled}
                onClick={() => void applyPatch({ allowSkip: !prefs.allowSkip })}
                aria-label={t("settings.appearance.startup.allowSkipLabel")}
                aria-pressed={prefs.allowSkip}
              >
                <span className="switch-knob" />
              </button>
            </div>

            <div className="bgfx-setting-row">
              <div className="bgfx-setting-copy">
                <div className="bgfx-setting-label">
                  {t("settings.appearance.startup.soundLabel")}
                </div>
                <div className="bgfx-setting-desc">
                  {t("settings.appearance.startup.soundDesc")}
                </div>
              </div>
              <button
                type="button"
                className={`switch-btn ${prefs.sound ? "on" : ""}`}
                disabled={!prefs.enabled}
                onClick={() => void applyPatch({ sound: !prefs.sound })}
                aria-label={t("settings.appearance.startup.soundLabel")}
                aria-pressed={prefs.sound}
              >
                <span className="switch-knob" />
              </button>
            </div>
          </div>

          <div className="bgfx-setting-row">
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">
                {t("settings.appearance.startup.previewLabel")}
              </div>
              <div className="bgfx-setting-desc">
                {t("settings.appearance.startup.previewDesc")}
              </div>
            </div>
            <button
              type="button"
              className="btn sm"
              disabled={!onPreview}
              onClick={onPreview}
            >
              {t("settings.appearance.startup.previewButton")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
