import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  dismissActiveAppDialog,
  getActiveAppDialog,
  subscribeAppDialog,
  type AppDialogRequest,
} from "../app-dialog.js";
import { IconClose } from "../icons.js";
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
        aria-labelledby={`app-dialog-title-${request.id}`}
        className="modal compact-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3 id={`app-dialog-title-${request.id}`}>{request.title}</h3>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("dialog.closeAria")}
            onClick={cancel}
          >
            <IconClose size={14} />
          </button>
        </div>
        <form
          className="modal-body"
          onSubmit={(e) => {
            e.preventDefault();
            confirm();
          }}
        >
          <p className="compact-modal-desc app-dialog-desc">{request.message}</p>
          {request.kind === "prompt" && (
            <div className="field">
              <input
                ref={inputRef}
                type="text"
                value={draft}
                placeholder={request.placeholder}
                onChange={(e) => setDraft(e.target.value)}
              />
            </div>
          )}
          <div className="modal-footer">
            {request.kind !== "alert" && (
              <button type="button" className="btn" onClick={cancel}>
                {request.cancelLabel}
              </button>
            )}
            <button
              ref={confirmBtnRef}
              type="submit"
              className={`btn ${request.kind === "confirm" && request.danger ? "danger" : "primary"}`}
            >
              {request.confirmLabel}
            </button>
          </div>
        </form>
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
