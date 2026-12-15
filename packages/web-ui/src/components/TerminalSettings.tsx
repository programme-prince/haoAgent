import { useEffect, useState } from "react";
import { fonts, shellNames, type TerminalPreferences } from "../terminal-preferences.js";
import { IconClose } from "../icons.js";

export function TerminalSettings({ prefs, onClearRecovery, dismiss }: { prefs: TerminalPreferences; onClearRecovery?: () => void; dismiss: () => void }) {
  const [draft, setDraft] = useState(prefs.value);
  const [free, setFree] = useState<boolean>();
  const [error, setError] = useState("");
  const [cleared, setCleared] = useState(false);
  useEffect(() => {
    let live = true;
    setFree(undefined);
    if (draft.key) void window.__HAOAGENT_TERMINAL__!.shortcutFree(draft.key).then(ok => { if (live) setFree(ok); }, () => { if (live) setFree(false); });
    return () => { live = false; };
  }, [draft.key]);
  return <form className="term-options" aria-label="终端设置" onKeyDown={e => { if (e.key === "Escape") dismiss(); }}
    onSubmit={e => {
      e.preventDefault();
      if (draft.key && draft.key !== prefs.value.key && !free) return;
      try { prefs.save({ ...draft, directory: draft.directory.trim() }); dismiss(); }
      catch { setError("保存失败，请检查本地存储"); }
    }}>
    <header><strong>终端设置</strong><button type="button" className="icon-btn" title="关闭设置" onClick={dismiss}><IconClose /></button></header>
    <label>浮动终端起始目录<input autoFocus placeholder={prefs.home} value={draft.directory} onChange={e => setDraft({ ...draft, directory: e.target.value })} /></label>
    <span>留空使用用户主目录，仅影响新标签。</span>
    <label>浮动终端快捷键<select value={draft.key} onChange={e => setDraft({ ...draft, key: e.target.value })}>
      <option value="">关闭</option>{Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", k => <option key={k} value={k}>Ctrl + Alt + {k}</option>)}
    </select></label>
    <label>默认 Shell<select aria-label="默认 Shell" value={draft.shell} onChange={e => setDraft({ ...draft, shell: e.target.value as keyof typeof shellNames })}>
      {prefs.shells.map(k => <option key={k} value={k}>{shellNames[k]}</option>)}
      {!prefs.shells.includes(draft.shell) && <option disabled value={draft.shell}>{shellNames[draft.shell]}（未检测到）</option>}
    </select></label>
    <div className="term-appearance">
      <label>主题<select aria-label="终端主题" value={draft.dark ? "dark" : "light"} onChange={e => setDraft({ ...draft, dark: e.target.value === "dark" })}>
        <option value="light">浅色</option><option value="dark">深色</option>
      </select></label>
      <label>字体<select aria-label="终端字体" value={draft.font} onChange={e => setDraft({ ...draft, font: e.target.value })}>
        {fonts.map(font => <option key={font}>{font}</option>)}
      </select></label>
      <label>字号<select aria-label="终端字号" value={draft.size} onChange={e => setDraft({ ...draft, size: Number(e.target.value) })}>
        {Array.from({ length: 14 }, (_, i) => <option key={i}>{i + 11}</option>)}
      </select></label>
    </div>
    <span role="status">{free === false ? "快捷键已占用或无法注册，请换键或关闭。" : "仅在应用内生效。系统拦截时可使用顶栏按钮。"}</span>
    {onClearRecovery && (
      <div className="term-settings-recovery">
        <span>恢复历史仅保留最近 24 小时且自动脱敏密钥；手动关闭的终端不会在重启后复活。</span>
        <button
          type="button"
          className="btn danger term-clear-recovery-btn"
          onClick={() => {
            onClearRecovery();
            setCleared(true);
          }}
        >
          {cleared ? "已清除恢复历史与输出缓存" : "清除恢复历史与输出缓存"}
        </button>
      </div>
    )}
    {error && <span role="alert">{error}</span>}
    <button className="btn" disabled={!!draft.key && !free && draft.key !== prefs.value.key}>保存设置</button>
  </form>;
}
