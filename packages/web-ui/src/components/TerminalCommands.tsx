import { useState } from "react";
import type { Pane } from "../use-terminals.js";
import { IconClose } from "../icons.js";

const key = "haoagent:terminal:favorites";
const valid = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
function load(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(data) ? data.filter(valid) : [];
  } catch { return []; }
}

export function TerminalCommands({ target, dismiss }: { target: Pane; dismiss: () => void }) {
  const [commands, setCommands] = useState(load);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(-1);
  const [error, setError] = useState("");
  function save(next: string[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setCommands(next);
      setDraft("");
      setEditing(-1);
      setError("");
    } catch { setError("收藏保存失败，请检查本地存储"); }
  }
  return <div className="term-options term-commands" onKeyDown={e => { if (e.key === "Escape") dismiss(); }}>
    <header><strong>快捷命令</strong><button className="icon-btn" title="关闭快捷命令" onClick={dismiss}><IconClose /></button></header>
    <span>目标 · {target.title} · PID {target.pid ?? "—"}<br />起始目录 · {target.cwd}</span>
    <span>执行会向当前前台程序输入命令并回车。收藏仅保存在本机，请勿保存密钥。</span>
    {commands.map((command, i) => <div key={i} className="term-command">
      <code>{command}</code>
      <button className="btn" onClick={() => { setDraft(command); setEditing(i); }}>编辑</button>
      <button className="btn" onClick={() => save(commands.filter((_, n) => n !== i))}>删除</button>
      <button className="btn" disabled={target.status !== "running" || editing !== -1} onClick={() => {
        window.__HAOAGENT_TERMINAL__!.send(target.id, { type: "input", data: command + "\r" });
        dismiss();
      }}>执行</button>
    </div>)}
    <input autoFocus maxLength={4096} aria-label="收藏命令" value={draft} placeholder="输入单行命令" onChange={e => setDraft(e.target.value)} />
    <button className="btn" disabled={!valid(draft)} onClick={() => save(editing < 0 ? [...commands, draft] : commands.map((c, i) => i === editing ? draft : c))}>
      {editing < 0 ? "添加收藏" : "保存修改"}
    </button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
