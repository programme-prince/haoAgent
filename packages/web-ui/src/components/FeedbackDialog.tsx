import React, { useEffect, useRef, useState } from "react";

export const PROJECT_URL = "https://github.com/programme-prince/haoAgent";
export interface FeedbackDraft { title: string; body: string; offerId?: string }

export function FeedbackDialog({ initial, onClose, onOpen }: {
  initial: FeedbackDraft; onClose: () => void; onOpen: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState(initial.title);
  const [body, setBody] = useState(initial.body);
  const [notice, setNotice] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);
  const url = new URL(`${PROJECT_URL}/issues/new`);
  url.searchParams.set("title", title.trim());
  url.searchParams.set("body", body.trim());
  const long = url.href.length > 7500;
  if (long) url.searchParams.delete("body");
  return <dialog className="modal feedback-dialog" aria-labelledby="feedback-heading" ref={dialog} onCancel={onClose}>
    <div className="modal-header"><h3 id="feedback-heading">反馈 haoAgent 问题</h3><button className="icon-btn" aria-label="关闭" onClick={onClose}>×</button></div>
    <div className="modal-body">
      <label className="field">Issue 标题<input autoFocus maxLength={160} value={title} onChange={e => setTitle(e.target.value)} /></label>
      <label className="field">反馈正文<textarea rows={9} value={body} onChange={e => setBody(e.target.value)} /></label>
      <p>提交到 programme-prince/haoAgent。请检查公开内容，打开 GitHub 后确认提交。</p>
      {long && <p>正文较长，请先复制正文，再到 GitHub 粘贴。</p>}
      <span role="status">{notice}</span>
      <div className="modal-footer">
        <button className="btn" onClick={async () => {
          try { await navigator.clipboard.writeText(body); setNotice("已复制正文"); }
          catch { setNotice("请选中正文并手动复制"); }
        }}>复制正文</button>
        {title.trim() && body.trim() ? <a className="btn primary" href={url.href} target="_blank" rel="noreferrer" onClick={onOpen}>打开 GitHub</a> : <button disabled className="btn primary">打开 GitHub</button>}
      </div>
    </div>
  </dialog>;
}
