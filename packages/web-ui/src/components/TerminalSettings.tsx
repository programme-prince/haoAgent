import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { fonts, shellNames, systemMonoFont, type TerminalPreferences } from "../terminal-preferences.js";
import { IconClose, IconFolder, IconMinus, IconPlus, IconSettings } from "../icons.js";
import { InspectorCompactSelect, type InspectorSelectOption } from "./InspectorSelect.js";

const MIN_FONT_SIZE = 10;
const MAX_FONT_SIZE = 28;

export function TerminalSettings({
  prefs,
  onClearRecovery,
  dismiss,
}: {
  prefs: TerminalPreferences;
  onClearRecovery?: () => void;
  dismiss: () => void;
}) {
  const { t } = useTranslation("terminal");
  const [draft, setDraft] = useState(prefs.value);
  const [free, setFree] = useState<boolean>();
  const [error, setError] = useState("");
  const [cleared, setCleared] = useState(false);

  useEffect(() => {
    let live = true;
    setFree(undefined);
    if (draft.key) {
      void window.__HAOAGENT_TERMINAL__!.shortcutFree(draft.key).then(
        (ok) => {
          if (live) setFree(ok);
        },
        () => {
          if (live) setFree(false);
        }
      );
    }
    return () => {
      live = false;
    };
  }, [draft.key]);

  const shellOptions = useMemo<InspectorSelectOption[]>(() => {
    const list: InspectorSelectOption[] = prefs.shells.map((k) => ({
      value: k,
      label: shellNames[k],
    }));
    if (!prefs.shells.includes(draft.shell)) {
      list.push({
        value: draft.shell,
        label: shellNames[draft.shell],
        badge: t("shared.notDetected"),
        disabled: true,
      });
    }
    return list;
  }, [prefs.shells, draft.shell, t]);

  const shortcutOptions = useMemo<InspectorSelectOption[]>(
    () => [
      { value: "", label: t("settings.shortcutOff") },
      ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (k) => ({
        value: k,
        label: `Ctrl + Alt + ${k}`,
        keywords: k,
      })),
    ],
    [t]
  );

  const fontOptions = useMemo<InspectorSelectOption[]>(
    () => fonts.map((font) => ({ value: font, label: font === systemMonoFont ? t("terminalLib.systemMonoFont") : font })),
    [t]
  );

  async function pickDirectory() {
    const picked = await window.__HAOAGENT_CHOOSE_PROJECT__?.();
    if (picked) setDraft((prev) => ({ ...prev, directory: picked }));
  }

  const shortcutConflict = Boolean(draft.key && draft.key !== prefs.value.key && free === false);
  const saveDisabled = Boolean(draft.key && !free && draft.key !== prefs.value.key);

  return (
    <form
      className="term-options term-settings-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.key && draft.key !== prefs.value.key && !free) return;
        try {
          prefs.save({ ...draft, directory: draft.directory.trim() });
          dismiss();
        } catch {
          setError(t("settings.errors.saveFailed"));
        }
      }}
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconSettings size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>{t("settings.title")}</strong>
            <span className="term-dialog-sub">{t("settings.subtitle")}</span>
          </div>
        </div>
        <button type="button" className="icon-btn" title={t("settings.closeAria")} aria-label={t("settings.closeAria")} onClick={dismiss}>
          <IconClose />
        </button>
      </header>

      <div className="term-dialog-body">
        <section className="term-form-section">
          <div className="term-field">
            <label className="term-field-label" htmlFor="term-pref-dir">
              {t("settings.dirLabel")}
            </label>
            <div className="term-input-row">
              <input
                id="term-pref-dir"
                placeholder={prefs.home || t("settings.dirPlaceholder")}
                value={draft.directory}
                onChange={(e) => setDraft({ ...draft, directory: e.target.value })}
              />
              {window.__HAOAGENT_CHOOSE_PROJECT__ && (
                <button
                  type="button"
                  className="btn sm term-browse-btn"
                  title={t("shared.browseTitle")}
                  onClick={() => void pickDirectory()}
                >
                  <IconFolder size={13} />
                  <span>{t("shared.browse")}</span>
                </button>
              )}
            </div>
            <p className="term-field-hint">{t("settings.dirHint")}</p>
          </div>

          <div className="term-form-grid-2">
            <div className="term-field">
              <span className="term-field-label">{t("settings.defaultShellLabel")}</span>
              <InspectorCompactSelect
                ariaLabel={t("settings.defaultShellLabel")}
                popoverTitle={t("settings.defaultShellPopover")}
                value={draft.shell}
                options={shellOptions}
                onChange={(val) => setDraft({ ...draft, shell: val as keyof typeof shellNames })}
              />
            </div>

            <div className="term-field">
              <span className="term-field-label">{t("settings.shortcutLabel")}</span>
              <InspectorCompactSelect
                ariaLabel={t("settings.shortcutLabel")}
                popoverTitle={t("settings.shortcutLabel")}
                value={draft.key}
                options={shortcutOptions}
                onChange={(val) => setDraft({ ...draft, key: val })}
              />
            </div>
          </div>

          <p className={`term-field-hint${shortcutConflict ? " is-error" : ""}`} role="status">
            {free === false
              ? t("settings.shortcutConflict")
              : t("settings.shortcutHint")}
          </p>
        </section>

        <section className="term-form-section">
          <div className="term-section-label">{t("settings.appearanceSection")}</div>
          <div className="term-field">
            <span className="term-field-label">{t("settings.themeLabel")}</span>
            <div className="term-segmented" role="radiogroup" aria-label={t("settings.themeAria")}>
              <button
                type="button"
                role="radio"
                aria-checked={!draft.dark}
                className={`term-seg-btn${!draft.dark ? " active" : ""}`}
                onClick={() => setDraft({ ...draft, dark: false })}
              >
                <span className="term-theme-swatch light" aria-hidden="true" />
                <span>{t("settings.themeLight")}</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={draft.dark}
                className={`term-seg-btn${draft.dark ? " active" : ""}`}
                onClick={() => setDraft({ ...draft, dark: true })}
              >
                <span className="term-theme-swatch dark" aria-hidden="true" />
                <span>{t("settings.themeDark")}</span>
              </button>
            </div>
          </div>

          <div className="term-appearance-row">
            <div className="term-field">
              <span className="term-field-label">{t("settings.fontLabel")}</span>
              <InspectorCompactSelect
                ariaLabel={t("settings.fontAria")}
                popoverTitle={t("settings.fontPopover")}
                value={draft.font}
                options={fontOptions}
                onChange={(val) => setDraft({ ...draft, font: val })}
              />
            </div>

            <div className="term-field">
              <span className="term-field-label">{t("settings.fontSizeLabel")}</span>
              <div className="term-stepper" role="group" aria-label={t("settings.fontSizeAria")}>
                <button
                  type="button"
                  className="term-stepper-btn"
                  title={t("settings.fontSizeDecrease")}
                  aria-label={t("settings.fontSizeDecrease")}
                  disabled={draft.size <= MIN_FONT_SIZE}
                  onClick={() => setDraft((prev) => ({ ...prev, size: Math.max(MIN_FONT_SIZE, prev.size - 1) }))}
                >
                  <IconMinus size={12} />
                </button>
                <span className="term-stepper-val">{draft.size}px</span>
                <button
                  type="button"
                  className="term-stepper-btn"
                  title={t("settings.fontSizeIncrease")}
                  aria-label={t("settings.fontSizeIncrease")}
                  disabled={draft.size >= MAX_FONT_SIZE}
                  onClick={() => setDraft((prev) => ({ ...prev, size: Math.min(MAX_FONT_SIZE, prev.size + 1) }))}
                >
                  <IconPlus size={12} />
                </button>
              </div>
            </div>
          </div>
        </section>

        {onClearRecovery && (
          <div className="term-maintenance-card">
            <div className="term-maintenance-copy">
              <strong>{t("settings.recoveryTitle")}</strong>
              <span>{t("settings.recoveryHint")}</span>
            </div>
            <button
              type="button"
              className="btn danger sm term-clear-recovery-btn"
              disabled={cleared}
              onClick={() => {
                onClearRecovery();
                setCleared(true);
              }}
            >
              {cleared ? t("settings.recoveryCleared") : t("settings.recoveryClear")}
            </button>
          </div>
        )}

        {error && (
          <div className="term-alert" role="alert">
            {error}
          </div>
        )}
      </div>

      <footer className="term-dialog-foot">
        <button type="button" className="btn" onClick={dismiss}>
          {t("actions.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={saveDisabled}>
          {t("settings.save")}
        </button>
      </footer>
    </form>
  );
}
