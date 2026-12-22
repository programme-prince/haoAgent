import { useEffect, useState } from "react";
import {
  DEFAULT_THEME_ACCENT,
  THEME_ACCENT_PRESETS,
  isDefaultThemeAccent,
  normalizeHexColor,
  useThemeAccent,
} from "../theme-accent.js";
import "./theme-accent.css";

export function ThemeAccentSettings() {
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
  const badgeText = activePreset ? activePreset.label : `自定义 ${prefs.color}`;

  return (
    <>
      <div className="cli-group-header">
        <div className="cli-group-title-wrap">
          <h4>主题色</h4>
          <span className="status-pill muted">{badgeText}</span>
        </div>
      </div>

      <div className="settings-card">
        <div className="bgfx-setting-stack" style={{ marginTop: 0 }}>
          <div className="bgfx-setting-row" style={{ paddingTop: 0, borderTop: "none", display: "block" }}>
            <div className="bgfx-setting-copy" style={{ marginBottom: 10 }}>
              <div className="bgfx-setting-label">预设主题色</div>
              <div className="bgfx-setting-desc">
                选择一组预设强调色，全局应用到按钮、开关、选中状态、时间线与代码编辑器焦点。
              </div>
            </div>
            <div className="theme-accent-presets" role="group" aria-label="预设主题色">
              {THEME_ACCENT_PRESETS.map((preset) => {
                const active = prefs.preset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`theme-accent-swatch-btn ${active ? "active" : ""}`}
                    aria-pressed={active}
                    title={`${preset.label} (${preset.color}) · ${preset.hint}`}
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
                    <span className="theme-accent-swatch-label">{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bgfx-setting-row">
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">自定义颜色</div>
              <div className="bgfx-setting-desc">
                打开色板自由选色或输入 Hex 色值；系统会自动适配文字与按钮对比度。
              </div>
            </div>
            <div className="theme-accent-custom-controls">
              <label
                className="theme-accent-picker-wrap"
                style={{ background: prefs.color }}
                title="点击打开取色器"
              >
                <input
                  className="theme-accent-native-picker"
                  type="color"
                  aria-label="选择自定义主题色"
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
                aria-label="自定义主题色十六进制色值"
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
              <div className="bgfx-setting-label">效果预览</div>
              <span className="theme-accent-preview-meta">
                主色 {tokens.fill} · 文字 {tokens.accent}
              </span>
            </div>
            <div className="theme-accent-preview-bar" aria-hidden="true">
              <span className="theme-accent-preview-cta">保存配置</span>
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
              <span className="theme-accent-preview-chip">已选中状态</span>
              <span className="theme-accent-preview-link">强调链接</span>
            </div>
          </div>

          <div className="bgfx-setting-row">
            <div className="bgfx-setting-copy">
              <div className="bgfx-setting-label">重置主题色</div>
              <div className="bgfx-setting-desc">
                恢复默认陶土橙（{DEFAULT_THEME_ACCENT.color}）
              </div>
            </div>
            <button
              type="button"
              className="btn sm"
              disabled={isDefaultThemeAccent(prefs)}
              onClick={reset}
            >
              重置
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
