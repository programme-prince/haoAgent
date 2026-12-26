import { useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { HostKeyDecision, SshPrompt } from "@haoagent/shared";
import { IconShieldAsk } from "../icons.js";
import { submitHostKeyDecision } from "../use-remote-hosts.js";
import { PromptCard } from "./PromptCard.js";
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
  const title = t("sshHostKey.title");
  return createPortal(
    <div className="modal-backdrop ssh-dialog-layer">
      <div className="prompt-modal ssh-dialog" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
        <PromptCard
          label={title}
          heading={<span className="ssh-prompt-heading"><IconShieldAsk size={14} />{title}</span>}
          error={error}
          secondaryAction={<button type="button" className="btn ghost xs" autoFocus disabled={busy} onClick={() => void decide("reject")}>{t("sshHostKey.reject")}</button>}
          actions={<>
            <button type="button" className="btn xs" disabled={busy} onClick={() => void decide("accept")}>{t("sshHostKey.acceptOnce")}</button>
            <button type="button" className="btn primary xs" disabled={busy} onClick={() => void decide("accept-and-remember")}>{t("sshHostKey.acceptAndRemember")}</button>
          </>}
        >
          <div className="ssh-dialog-endpoint">{name}:{request.port}</div>
          <p className="question-detail">{t("sshHostKey.description")}</p>
          <div className="ssh-fingerprint">
            <span>{request.keyType}</span>
            <code>{request.fingerprint}</code>
          </div>
        </PromptCard>
      </div>
    </div>, document.body);
}
