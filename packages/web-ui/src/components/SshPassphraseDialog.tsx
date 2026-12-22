import { useState } from "react";
import { createPortal } from "react-dom";
import type { RemoteHost, SshPrompt } from "@haoagent/shared";
import { IconShieldSafe } from "../icons.js";
import { submitRemoteHostCredential } from "../use-remote-hosts.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./ssh-dialogs.css";

const titles = { password: "输入主机密码", passphrase: "输入私钥口令", "keyboard-interactive": "主机要求验证" };
const labels = { password: "密码", passphrase: "私钥口令", "keyboard-interactive": "验证回复" };

export function SshPassphraseDialog({ request, host }: {
  request: Extract<SshPrompt, { type: "ssh.credential_requested" }>; host?: RemoteHost;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (reply: string | null) => {
    if (busy) return;
    if (reply !== null && (new TextEncoder().encode(reply).length > 16384 || reply.includes("\0"))) {
      setError("回复包含无效字符或超过 16 KB。");
      return;
    }
    setBusy(true);
    setValue("");
    try { await submitRemoteHostCredential(request.hostId, request.requestId, reply); }
    catch { setBusy(false); setError("未能发送回复，请重试或取消连接。"); }
  };
  const ref = useWorkspaceDialog<HTMLFormElement>(() => void answer(null), busy);
  return createPortal(
    <div className="modal-backdrop ssh-dialog-layer">
      <form className="modal ssh-dialog" ref={ref} tabIndex={-1} role="dialog" aria-modal="true"
        aria-labelledby="ssh-credential-title" autoComplete="off" onSubmit={e => { e.preventDefault(); void answer(value); }}>
        <div className="modal-header"><h3 id="ssh-credential-title"><IconShieldSafe size={17} />{titles[request.kind]}</h3></div>
        <div className="modal-body">
          {host && <div className="ssh-dialog-endpoint">{host.username}@{host.host}:{host.port}</div>}
          {(!host || request.kind !== "password") && <p className="ssh-challenge">{request.detail}</p>}
          <label>{labels[request.kind]}
            <input autoFocus className="input" type={request.kind === "keyboard-interactive" && request.echo ? "text" : "password"}
              disabled={busy} value={value} onChange={e => setValue(e.target.value)} maxLength={16384} autoComplete="off" spellCheck={false} />
          </label>
          <p className="modal-sub">仅用于本次连接，不写入磁盘。</p>
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="modal-footer">
          <button type="button" className="btn" disabled={busy} onClick={() => void answer(null)}>取消连接</button>
          <button className="btn primary" disabled={busy || (!value && request.kind !== "keyboard-interactive")}>继续连接</button>
        </div>
      </form>
    </div>, document.body);
}
