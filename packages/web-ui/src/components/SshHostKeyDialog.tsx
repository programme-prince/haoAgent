import { useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { HostKeyDecision, SshPrompt } from "@haoagent/shared";
import { IconShieldAsk } from "../icons.js";
import { submitHostKeyDecision } from "../use-remote-hosts.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./ssh-dialogs.css";

export function SshHostKeyDialog({ request }: {
  request: Extract<SshPrompt, { type: "ssh.host_key_verification_required" }>;
}) {
  const { t } = useTranslation("misc");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const decide = async (action: HostKeyDecision) => {
    if (busy) return;
    setBusy(true);
    try { await submitHostKeyDecision(request.hostId, request.requestId, action); }
    catch { setBusy(false); setError(t("sshHostKey.submitError")); }
  };
  const ref = useWorkspaceDialog<HTMLDivElement>(() => void decide("reject"), busy);
  const name = request.host.includes(":") ? "[" + request.host + "]" : request.host;
  return createPortal(
    <div className="modal-backdrop ssh-dialog-layer">
      <div className="modal ssh-dialog" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="ssh-trust-title">
        <div className="modal-header"><h3 id="ssh-trust-title"><IconShieldAsk size={17} />{t("sshHostKey.title")}</h3></div>
        <div className="modal-body">
          <div className="ssh-dialog-endpoint">{name}:{request.port}</div>
          <p>{t("sshHostKey.description")}</p>
          <div className="ssh-fingerprint">
            <span>{request.keyType}</span>
            <code>{request.fingerprint}</code>
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="modal-footer">
          <button className="btn ssh-reject" autoFocus disabled={busy} onClick={() => void decide("reject")}>{t("sshHostKey.reject")}</button>
          <button className="btn" disabled={busy} onClick={() => void decide("accept")}>{t("sshHostKey.acceptOnce")}</button>
          <button className="btn primary" disabled={busy} onClick={() => void decide("accept-and-remember")}>{t("sshHostKey.acceptAndRemember")}</button>
        </div>
      </div>
    </div>, document.body);
}
