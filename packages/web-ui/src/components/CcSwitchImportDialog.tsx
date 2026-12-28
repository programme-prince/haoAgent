import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { CcSwitchProviderSummary } from "@haoagent/shared";
import { api } from "../api.js";
import { PromptCard, PromptOption } from "./PromptCard.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

export function CcSwitchImportDialog({ provider, onClose, onImported }: {
  provider: NonNullable<CcSwitchProviderSummary["provider"]>;
  onClose: () => void;
  onImported: () => void;
}) {
  const { t } = useTranslation(["accounts", "common"]);
  const [providers, setProviders] = useState<CcSwitchProviderSummary[] | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const previousFocus = useRef(document.activeElement);
  const dialog = useWorkspaceDialog<HTMLDivElement>(onClose, busy);
  const title = t("panel.ccSwitch.title");

  useEffect(() => {
    let active = true;
    void api.listCcSwitchProviders().then(({ providers: choices }) => {
      if (active) setProviders(choices.filter((entry) => entry.provider === provider));
    }).catch((error: unknown) => {
      if (active) setError(error instanceof Error ? error.message : String(error));
    });
    return () => {
      active = false;
      const element = previousFocus.current;
      if (element instanceof HTMLElement && element.isConnected) element.focus({ preventScroll: true });
    };
  }, [provider]);

  const selected = providers?.find((entry) => entry.id === selectedId);
  const canImport = selected?.importStatus === "ready" && !busy;
  const importProvider = async () => {
    if (!canImport || !selected) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.importCcSwitchProvider({ id: selected.id, appType: selected.appType });
      onImported();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  };
  return createPortal(
    <div className="modal-backdrop app-dialog-backdrop" onClick={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="prompt-modal">
        <PromptCard
          label={title}
          heading={title}
          error={error}
          onSubmit={(event) => { event.preventDefault(); void importProvider(); }}
          secondaryAction={<button type="button" className="btn ghost xs" disabled={busy} onClick={onClose}>
            {t("common:actions.cancel")}
          </button>}
          actions={<button type="submit" className="btn primary xs" disabled={!canImport}>
            {t(busy ? "panel.ccSwitch.importing" : "panel.ccSwitch.import")}
          </button>}
        >
          <p className="question-detail">{t("panel.ccSwitch.description")}</p>
          {!providers && !error && <p role="status">{t("panel.ccSwitch.loading")}</p>}
          {providers?.length === 0 && <p>{t("panel.ccSwitch.empty")}</p>}
          <fieldset disabled={busy} aria-label={t("panel.ccSwitch.providers")}>
            {providers?.map((entry, index) => (
              <PromptOption key={entry.id} index={index} name="cc-switch-provider" checked={entry.id === selectedId}
                onChange={() => { setSelectedId(entry.id); setError(undefined); }}>
                {entry.name}
                {entry.endpointOrigin && <small>{entry.endpointOrigin}</small>}
                {entry.current && <small>{t("panel.ccSwitch.current")}</small>}
                {entry.importStatus !== "ready" && <small>{t(`panel.ccSwitch.${entry.importStatus}`)}</small>}
              </PromptOption>
            ))}
          </fieldset>
        </PromptCard>
      </div>
    </div>,
    document.body,
  );
}
