import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  dismissActiveAppDialog,
  getActiveAppDialog,
  subscribeAppDialog,
  type AppDialogRequest,
} from "../app-dialog.js";
import { PromptCard } from "./PromptCard.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

function ActiveAppDialog({ request }: { request: AppDialogRequest }) {
  const { t } = useTranslation("common");
  const [draft, setDraft] = useState(request.kind === "prompt" ? request.defaultValue : "");
  const inputRef = useRef<HTMLInputElement>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const cancel = () => {
    if (request.kind === "confirm") dismissActiveAppDialog(false);
    else if (request.kind === "prompt") dismissActiveAppDialog(null);
    else dismissActiveAppDialog();
  };

  const confirm = () => {
    if (request.kind === "confirm") dismissActiveAppDialog(true);
    else if (request.kind === "prompt") dismissActiveAppDialog(draft);
    else dismissActiveAppDialog();
  };

  const dialogRef = useWorkspaceDialog<HTMLDivElement>(cancel);

  useEffect(() => {
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (request.kind === "prompt") {
      inputRef.current?.focus({ preventScroll: true });
      inputRef.current?.select();
    } else {
      confirmBtnRef.current?.focus({ preventScroll: true });
    }
    return () => {
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected && prev !== document.body) {
        requestAnimationFrame(() => {
          if (prev.isConnected && (!document.activeElement || document.activeElement === document.body)) {
            prev.focus({ preventScroll: true });
          }
        });
      }
    };
  }, [request.id, request.kind]);

  return createPortal(
    <div
      className="modal-backdrop app-dialog-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) cancel();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role={request.kind === "alert" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-label={request.title}
        className="prompt-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <PromptCard
          label={request.title}
          heading={request.title}
          onSubmit={(e) => {
            e.preventDefault();
            confirm();
          }}
          secondaryAction={request.kind !== "alert" && (
              <button type="button" className="btn ghost xs" onClick={cancel}>
                {request.cancelLabel}
              </button>
          )}
          actions={(
            <button ref={confirmBtnRef} type="submit" aria-label={request.confirmLabel || t("dialog.closeAria")}
              className={`btn xs ${request.kind === "confirm" && request.danger ? "danger" : "primary"}`}>
              {request.confirmLabel}
            </button>
          )}
        >
          <p className="question-detail" id={`app-dialog-message-${request.id}`}>{request.message}</p>
          {request.kind === "prompt" && (
            <input ref={inputRef} type="text" aria-labelledby={`app-dialog-message-${request.id}`} value={draft}
              placeholder={request.placeholder} onChange={(e) => setDraft(e.target.value)} />
          )}
        </PromptCard>
      </div>
    </div>,
    document.body,
  );
}

export function AppDialogHost() {
  const active = useSyncExternalStore(subscribeAppDialog, getActiveAppDialog, () => null);
  if (!active) return null;
  return <ActiveAppDialog key={active.id} request={active} />;
}
