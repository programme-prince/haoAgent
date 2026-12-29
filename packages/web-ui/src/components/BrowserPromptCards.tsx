import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalRecord, BrowserDownloadRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { PromptCard, PromptOption } from "./PromptCard.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

function safeOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return rawUrl || "";
  }
}

export function BrowserTakeoverPromptCard({
  approval,
  botName,
  onResolved,
  onFocusTab,
  onOpenImport,
}: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
  onFocusTab?: (tabId: string) => void;
  onOpenImport?: () => void;
}) {
  const { t } = useTranslation("chat");
  const [choice, setChoice] = useState<"resume" | "keep">("resume");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const kind = String(approval.detail.kind || "manual_confirm");
  const tabId = typeof approval.detail.tabId === "string" ? approval.detail.tabId : "";
  const url = typeof approval.detail.url === "string" ? approval.detail.url : "";
  const reason = typeof approval.detail.reason === "string" ? approval.detail.reason : approval.summary;
  const origin = safeOrigin(url);

  const kindLabel = t(`browserPrompts.takeoverKinds.${kind}`, {
    defaultValue: t("browserPrompts.takeoverKinds.manual_confirm"),
  });

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(approval.id, choice === "resume" ? "allow" : "deny");
      onResolved(approval.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onResolved(approval.id, t("prompts.expired"));
      } else {
        setError(err instanceof Error ? err.message : t("prompts.expired"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <PromptCard
      label={t("browserPrompts.takeoverAria")}
      heading={t("browserPrompts.takeoverHeading", { botName })}
      headingAside={kindLabel}
      error={error}
      onSubmit={(e) => void submit(e)}
      secondaryAction={
        <div className="browser-prompt-shortcuts">
          {tabId && onFocusTab && (
            <button type="button" className="btn ghost xs" onClick={() => onFocusTab(tabId)}>
              {t("browserPrompts.locateTab")}
            </button>
          )}
          {kind === "login" && onOpenImport && (
            <button type="button" className="btn ghost xs" onClick={onOpenImport}>
              {t("browserPrompts.importCookies")}
            </button>
          )}
        </div>
      }
      actions={
        <button type="submit" className="btn primary xs" disabled={busy}>
          {choice === "resume"
            ? t("browserPrompts.takeoverConfirmResume")
            : t("browserPrompts.takeoverConfirmKeep")}
        </button>
      }
    >
      {origin && <div className="question-detail mono">{origin}</div>}
      <p className="question-detail">{reason}</p>
      <div className="question-options">
        <PromptOption
          name={`takeover-${approval.id}`}
          index={0}
          checked={choice === "resume"}
          onChange={() => setChoice("resume")}
        >
          {t("browserPrompts.takeoverOptionResume")}
        </PromptOption>
        <PromptOption
          name={`takeover-${approval.id}`}
          index={1}
          checked={choice === "keep"}
          onChange={() => setChoice("keep")}
        >
          {t("browserPrompts.takeoverOptionKeep")}
        </PromptOption>
      </div>
    </PromptCard>
  );
}

export function BrowserSecurityPromptCard({
  approval,
  botName,
  onResolved,
}: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [choice, setChoice] = useState<"allow" | "deny">("deny");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const guardKind = String(approval.detail.guardKind || approval.detail.rule || "security");
  const exprPreview = typeof approval.detail.expressionPreview === "string" ? approval.detail.expressionPreview : "";
  const origin = typeof approval.detail.origin === "string" ? approval.detail.origin : typeof approval.detail.url === "string" ? safeOrigin(approval.detail.url) : "";
  const paths = Array.isArray(approval.detail.paths)
    ? approval.detail.paths.filter((p): p is string => typeof p === "string")
    : [];

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(approval.id, choice);
      onResolved(approval.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onResolved(approval.id, t("prompts.expired"));
      } else {
        setError(err instanceof Error ? err.message : t("prompts.expired"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <PromptCard
      label={t("browserPrompts.securityAria")}
      heading={t("browserPrompts.securityHeading", { botName })}
      headingAside={t(`browserPrompts.securityKinds.${guardKind}`, {
        defaultValue: t("browserPrompts.securityKinds.security"),
      })}
      error={error}
      onSubmit={(e) => void submit(e)}
      actions={
        <button type="submit" className="btn primary xs" disabled={busy}>
          {choice === "allow" ? t("approvals.allow") : t("approvals.deny")}
        </button>
      }
    >
      <p className="question-detail">{approval.summary}</p>
      {origin && <div className="question-detail mono">{origin}</div>}
      {exprPreview && <pre className="browser-prompt-code mono">{exprPreview}</pre>}
      {paths.length > 0 && (
        <pre className="browser-prompt-code mono">{paths.join("\n")}</pre>
      )}
      <div className="question-options">
        <PromptOption
          name={`sec-${approval.id}`}
          index={0}
          checked={choice === "allow"}
          onChange={() => setChoice("allow")}
        >
          {t("browserPrompts.securityOptionAllow")}
        </PromptOption>
        <PromptOption
          name={`sec-${approval.id}`}
          index={1}
          checked={choice === "deny"}
          onChange={() => setChoice("deny")}
        >
          {t("browserPrompts.securityOptionDeny")}
        </PromptOption>
      </div>
    </PromptCard>
  );
}

export function BrowserDownloadPromptCard({
  approval,
  botName,
  onResolved,
}: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [choice, setChoice] = useState<"allow" | "deny">("deny");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const filename = String(approval.detail.filename || "");
  const url = String(approval.detail.url || "");
  const totalBytes = typeof approval.detail.totalBytes === "number" ? approval.detail.totalBytes : 0;
  const origin = safeOrigin(url);

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(approval.id, choice);
      onResolved(approval.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onResolved(approval.id, t("prompts.expired"));
      } else {
        setError(err instanceof Error ? err.message : t("prompts.expired"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <PromptCard
      label={t("browserPrompts.downloadAria")}
      heading={t("browserPrompts.downloadHeading", { botName })}
      headingAside={totalBytes > 0 ? formatBytes(totalBytes) : undefined}
      error={error}
      onSubmit={(e) => void submit(e)}
      actions={
        <button type="submit" className="btn primary xs" disabled={busy}>
          {choice === "allow" ? t("browserPrompts.downloadOptionAllow") : t("browserPrompts.downloadOptionDeny")}
        </button>
      }
    >
      <strong className="question-detail mono">{filename}</strong>
      {origin && <div className="question-detail mono">{origin}</div>}
      <p className="question-detail">{approval.summary}</p>
      <div className="question-options">
        <PromptOption
          name={`dl-${approval.id}`}
          index={0}
          checked={choice === "allow"}
          onChange={() => setChoice("allow")}
        >
          {t("browserPrompts.downloadOptionAllow")}
        </PromptOption>
        <PromptOption
          name={`dl-${approval.id}`}
          index={1}
          checked={choice === "deny"}
          onChange={() => setChoice("deny")}
        >
          {t("browserPrompts.downloadOptionDeny")}
        </PromptOption>
      </div>
    </PromptCard>
  );
}

/**
 * Workspace-level modal confirmation for manual dangerous browser downloads.
 * Strictly reuses PromptCard + PromptOption inside the modal container.
 */
export function BrowserDownloadGuardModal({
  download,
  onApprove,
  onDeny,
}: {
  download: BrowserDownloadRecord;
  onApprove: (id: string) => void;
  onDeny: (id: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [choice, setChoice] = useState<"allow" | "deny">("deny");
  const dialogRef = useWorkspaceDialog<HTMLDivElement>(() => onDeny(download.id));
  const origin = safeOrigin(download.url);

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={t("browserPrompts.downloadAria")}>
      <div className="browser-guard-modal-shell" ref={dialogRef} tabIndex={-1}>
        <PromptCard
          label={t("browserPrompts.downloadAria")}
          heading={t("browserPrompts.downloadManualHeading")}
          headingAside={download.totalBytes > 0 ? formatBytes(download.totalBytes) : undefined}
          onSubmit={(e) => {
            e.preventDefault();
            if (choice === "allow") onApprove(download.id);
            else onDeny(download.id);
          }}
          actions={
            <button type="submit" className="btn primary xs">
              {choice === "allow" ? t("browserPrompts.downloadOptionAllow") : t("browserPrompts.downloadOptionDeny")}
            </button>
          }
        >
          <strong className="question-detail mono">{download.filename}</strong>
          {origin && <div className="question-detail mono">{origin}</div>}
          <p className="question-detail">{download.dangerReason}</p>
          <div className="question-options">
            <PromptOption
              name={`mdl-dl-${download.id}`}
              index={0}
              checked={choice === "allow"}
              onChange={() => setChoice("allow")}
            >
              {t("browserPrompts.downloadOptionAllow")}
            </PromptOption>
            <PromptOption
              name={`mdl-dl-${download.id}`}
              index={1}
              checked={choice === "deny"}
              onChange={() => setChoice("deny")}
            >
              {t("browserPrompts.downloadOptionDeny")}
            </PromptOption>
          </div>
        </PromptCard>
      </div>
    </div>
  );
}
