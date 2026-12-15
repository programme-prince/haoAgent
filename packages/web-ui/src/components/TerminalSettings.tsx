import { useEffect, useMemo, useState } from "react";
import { fonts, shellNames, type TerminalPreferences } from "../terminal-preferences.js";
import { IconClose, IconFolder, IconMinus, IconPlus, IconSettings } from "../icons.js";
import { InspectorCompactSelect, type InspectorSelectOption } from "./InspectorSelect.js";

const MIN_FONT_SIZE = 11;
const MAX_FONT_SIZE = 24;

export function TerminalSettings({
  prefs,
  onClearRecovery,
  dismiss,
}: {
  prefs: TerminalPreferences;
  onClearRecovery?: () => void;
  dismiss: () => void;
}) {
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
        badge: "未检测到",
        disabled: true,
      });
    }
    return list;
  }, [prefs.shells, draft.shell]);

  const shortcutOptions = useMemo<InspectorSelectOption[]>(
    () => [
      { value: "", label: "关闭快捷键" },
      ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (k) => ({
        value: k,
        label: `Ctrl + Alt + ${k}`,
        keywords: k,
      })),
    ],
    []
  );

  const fontOptions = useMemo<InspectorSelectOption[]>(
    () => fonts.map((font) => ({ value: font, label: font })),
    []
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
      aria-label="终端设置"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.key && draft.key !== prefs.value.key && !free) return;
        try {
          prefs.save({ ...draft, directory: draft.directory.trim() });
          dismiss();
        } catch {
          setError("保存失败，请检查本地存储");
        }
      }}
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconSettings size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>终端设置</strong>
            <span className="term-dialog-sub">配置默认 Shell、快捷键与终端外观</span>
          </div>
        </div>
        <button type="button" className="icon-btn" title="关闭设置" aria-label="关闭设置" onClick={dismiss}>
          <IconClose />
        </button>
      </header>

      <div className="term-dialog-body">
        <section className="term-form-section">
          <div className="term-field">
            <label className="term-field-label" htmlFor="term-pref-dir">
              浮动终端起始目录
            </label>
            <div className="term-input-row">
              <input
                id="term-pref-dir"
                placeholder={prefs.home || "默认使用用户主目录"}
                value={draft.directory}
                onChange={(e) => setDraft({ ...draft, directory: e.target.value })}
              />
              {window.__HAOAGENT_CHOOSE_PROJECT__ && (
                <button
                  type="button"
                  className="btn sm term-browse-btn"
                  title="浏览本地目录"
                  onClick={() => void pickDirectory()}
                >
                  <IconFolder size={13} />
                  <span>浏览</span>
                </button>
              )}
            </div>
            <p className="term-field-hint">留空使用用户主目录，仅影响新建标签。</p>
          </div>

          <div className="term-form-grid-2">
            <div className="term-field">
              <span className="term-field-label">默认 Shell</span>
              <InspectorCompactSelect
                ariaLabel="默认 Shell"
                popoverTitle="选择默认 Shell"
                value={draft.shell}
                options={shellOptions}
                onChange={(val) => setDraft({ ...draft, shell: val as keyof typeof shellNames })}
              />
            </div>

            <div className="term-field">
              <span className="term-field-label">浮动终端快捷键</span>
              <InspectorCompactSelect
                ariaLabel="浮动终端快捷键"
                popoverTitle="浮动终端快捷键"
                value={draft.key}
                options={shortcutOptions}
                onChange={(val) => setDraft({ ...draft, key: val })}
              />
            </div>
          </div>

          <p className={`term-field-hint${shortcutConflict ? " is-error" : ""}`} role="status">
            {free === false
              ? "快捷键已占用或无法注册，请换键或关闭。"
              : "快捷键仅在应用内生效；被系统拦截时可使用顶栏按钮。"}
          </p>
        </section>

        <section className="term-form-section">
          <div className="term-section-label">外观与排版</div>
          <div className="term-field">
            <span className="term-field-label">配色主题</span>
            <div className="term-segmented" role="radiogroup" aria-label="终端主题">
              <button
                type="button"
                role="radio"
                aria-checked={!draft.dark}
                className={`term-seg-btn${!draft.dark ? " active" : ""}`}
                onClick={() => setDraft({ ...draft, dark: false })}
              >
                <span className="term-theme-swatch light" aria-hidden="true" />
                <span>浅色宣纸</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={draft.dark}
                className={`term-seg-btn${draft.dark ? " active" : ""}`}
                onClick={() => setDraft({ ...draft, dark: true })}
              >
                <span className="term-theme-swatch dark" aria-hidden="true" />
                <span>深色墨青</span>
              </button>
            </div>
          </div>

          <div className="term-appearance-row">
            <div className="term-field">
              <span className="term-field-label">等宽字体</span>
              <InspectorCompactSelect
                ariaLabel="终端字体"
                popoverTitle="选择终端字体"
                value={draft.font}
                options={fontOptions}
                onChange={(val) => setDraft({ ...draft, font: val })}
              />
            </div>

            <div className="term-field">
              <span className="term-field-label">字号</span>
              <div className="term-stepper" role="group" aria-label="终端字号">
                <button
                  type="button"
                  className="term-stepper-btn"
                  title="减小字号"
                  aria-label="减小字号"
                  disabled={draft.size <= MIN_FONT_SIZE}
                  onClick={() => setDraft((prev) => ({ ...prev, size: Math.max(MIN_FONT_SIZE, prev.size - 1) }))}
                >
                  <IconMinus size={12} />
                </button>
                <span className="term-stepper-val">{draft.size}px</span>
                <button
                  type="button"
                  className="term-stepper-btn"
                  title="增大字号"
                  aria-label="增大字号"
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
              <strong>恢复历史与输出缓存</strong>
              <span>仅保留最近 24 小时且自动脱敏密钥；手动关闭的终端不会在重启后复活。</span>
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
              {cleared ? "已清除" : "清除缓存"}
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
          取消
        </button>
        <button type="submit" className="btn primary" disabled={saveDisabled}>
          保存设置
        </button>
      </footer>
    </form>
  );
}
