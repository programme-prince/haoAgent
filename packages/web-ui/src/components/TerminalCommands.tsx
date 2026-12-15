import { useState } from "react";
import type { Pane } from "../use-terminals.js";
import { IconClose, IconEdit, IconFolder, IconPlay, IconTerminal, IconTrash, IconZap } from "../icons.js";

const key = "haoagent:terminal:favorites";
const valid = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 4096 && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);

function load(): string[] {
  try {
    const data = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(data) ? data.filter(valid) : [];
  } catch {
    return [];
  }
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
    } catch {
      setError("收藏保存失败，请检查本地存储");
    }
  }

  function submitDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!valid(draft)) return;
    save(editing < 0 ? [...commands, draft] : commands.map((c, i) => (i === editing ? draft : c)));
  }

  return (
    <div
      className="term-options term-commands"
      role="dialog"
      aria-modal="true"
      aria-label="快捷命令"
    >
      <header className="term-dialog-head">
        <div className="term-dialog-title-group">
          <span className="term-dialog-icon" aria-hidden="true">
            <IconZap size={15} />
          </span>
          <div className="term-dialog-heading">
            <strong>快捷命令</strong>
            <span className="term-dialog-sub">收藏常用命令并一键发送到当前终端</span>
          </div>
        </div>
        <button type="button" className="icon-btn" title="关闭快捷命令" aria-label="关闭快捷命令" onClick={dismiss}>
          <IconClose />
        </button>
      </header>

      <div className="term-dialog-body">
        <div className="term-cmd-target">
          <div className="term-cmd-target-row">
            <span
              className={`term-status-dot ${target.status === "running" ? "running" : "unknown"}`}
              aria-hidden="true"
            />
            <strong className="term-cmd-target-name">{target.title}</strong>
            <span className="term-cmd-pid">PID {target.pid ?? "—"}</span>
            {target.status !== "running" && <span className="term-cmd-state-tag">未运行</span>}
          </div>
          <div className="term-cmd-cwd-row" title={target.cwd}>
            <IconFolder size={12} />
            <span className="term-cmd-cwd">{target.cwd}</span>
          </div>
        </div>

        <form className="term-cmd-composer" onSubmit={submitDraft}>
          <input
            maxLength={4096}
            aria-label="收藏命令"
            value={draft}
            placeholder={editing < 0 ? "输入单行命令，回车添加收藏…" : "修改命令后回车保存…"}
            onChange={(e) => setDraft(e.target.value)}
          />
          {editing >= 0 && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setEditing(-1);
                setDraft("");
              }}
            >
              取消
            </button>
          )}
          <button type="submit" className="btn primary sm" disabled={!valid(draft)}>
            {editing < 0 ? "添加收藏" : "保存修改"}
          </button>
        </form>

        <p className="term-field-hint">执行会向当前前台程序输入命令并回车。收藏仅保存在本机，请勿保存密钥。</p>

        {commands.length === 0 ? (
          <div className="term-cmd-empty">
            <span className="term-cmd-empty-icon" aria-hidden="true">
              <IconTerminal size={18} />
            </span>
            <strong>暂无收藏命令</strong>
            <span>在上方输入常用构建、测试或巡检命令，保存后即可一键发送。</span>
          </div>
        ) : (
          <div className="term-cmd-list">
            {commands.map((command, i) => (
              <div key={i} className={`term-command${editing === i ? " is-editing" : ""}`}>
                <span className="term-command-prompt" aria-hidden="true">
                  $
                </span>
                <code title={command}>{command}</code>
                <div className="term-command-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    title="编辑命令"
                    aria-label="编辑命令"
                    onClick={() => {
                      setDraft(command);
                      setEditing(i);
                    }}
                  >
                    <IconEdit size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn term-cmd-del-btn"
                    title="删除命令"
                    aria-label="删除命令"
                    onClick={() => save(commands.filter((_, n) => n !== i))}
                  >
                    <IconTrash size={13} />
                  </button>
                  <button
                    type="button"
                    className="term-cmd-run-btn"
                    disabled={target.status !== "running" || editing !== -1}
                    title={target.status !== "running" ? "当前终端未运行" : "发送到当前终端并回车执行"}
                    onClick={() => {
                      window.__HAOAGENT_TERMINAL__!.send(target.id, { type: "input", data: command + "\r" });
                      dismiss();
                    }}
                  >
                    <IconPlay size={11} />
                    <span>执行</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="term-alert" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
