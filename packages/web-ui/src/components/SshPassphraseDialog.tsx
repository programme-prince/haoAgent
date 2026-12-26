import { useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { RemoteHost, SshPrompt } from "@haoagent/shared";
import { IconShieldSafe } from "../icons.js";
import { submitRemoteHostCredential } from "../use-remote-hosts.js";
import { PromptCard } from "./PromptCard.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./ssh-dialogs.css";

export function SshPassphraseDialog({ request, host }: {
  request: Extract<SshPrompt, { type: "ssh.credential_requested" }>; host?: RemoteHost;
}) {
  const { t } = useTranslation("misc");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = async (reply: string | null) => {
    if (busy) return;
    if (reply !== null && (new TextEncoder().encode(reply).length > 16384 || reply.includes("\0"))) {
      setError(t("sshPassphrase.invalidReply"));
      return;
    }
    setBusy(true);
    setValue("");
    try { await submitRemoteHostCredential(request.hostId, request.requestId, reply); }
    catch { setBusy(false); setError(t("sshPassphrase.submitError")); }
  };
  const ref = useWorkspaceDialog<HTMLDivElement>(() => void answer(null), busy);
  const title = t(`sshPassphrase.titles.${request.kind}`);
  return createPortal(
    <div className="modal-backdrop ssh-dialog-layer">
      <div className="prompt-modal ssh-dialog" ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}>
        <PromptCard
          label={title}
          heading={<span className="ssh-prompt-heading"><IconShieldSafe size={14} />{title}</span>}
          error={error}
          onSubmit={event => { event.preventDefault(); void answer(value); }}
          secondaryAction={<button type="button" className="btn ghost xs" disabled={busy} onClick={() => void answer(null)}>{t("sshPassphrase.cancel")}</button>}
          actions={<button type="submit" className="btn primary xs" disabled={busy || (!value && request.kind !== "keyboard-interactive")}>{t("sshPassphrase.continue")}</button>}
        >
          {host && <div className="ssh-dialog-endpoint">{host.username}@{host.host}:{host.port}</div>}
          {(!host || request.kind !== "password") && <p className="question-detail ssh-challenge">{request.detail}</p>}
          <label>{t(`sshPassphrase.labels.${request.kind}`)}
            <input autoFocus className="input" type={request.kind === "keyboard-interactive" && request.echo ? "text" : "password"}
              disabled={busy} value={value} onChange={e => setValue(e.target.value)} maxLength={16384} autoComplete="off" spellCheck={false} />
          </label>
          <p className="question-detail">{t("sshPassphrase.ephemeralHint")}</p>
        </PromptCard>
      </div>
    </div>, document.body);
}
