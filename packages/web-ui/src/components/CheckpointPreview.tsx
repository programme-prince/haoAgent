import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CheckpointPreview, CheckpointSummary, DiskChange, DiskSummary } from "@haoagent/shared";
import { RecoveryConfirm, RecoveryResult } from "./RecoveryActions.js";
import { api } from "../api.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import { IconClose } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import { createPortal } from "react-dom";
import "./checkpoint-preview.css";

type Props = {
  turnId: string; channelId: string; turnLabel: string; dirty?: boolean; terminal?: boolean;
  onFork?: () => void; onRecovered?: (paths: string[]) => void;
};

export function CheckpointButton(props: Props) {
  const { t } = useTranslation("git");
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn xs" onClick={() => setOpen(true)}>{t("checkpoint.button")}</button>
    {open && createPortal(<PreviewDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function Changes({ title, files }: { title: string; files: DiskChange[] }) {
  const { t } = useTranslation("git");
  const [limit, setLimit] = useState(30);
  return <section>
    <h4>{title} · {files.length}</h4>
    {!files.length && <small>{t("checkpoint.noDiff")}</small>}
    {files.slice(0, limit).map(f => <details key={f.path} className="checkpoint-entry">
      <summary><strong>{t(`checkpoint.kinds.${f.kind}`)}</strong> {f.path}{f.indexChanged && ` · ${t("checkpoint.indexChanged")}`}{f.reason && " · " + f.reason}</summary>
      <div>{t("checkpoint.versionRange", { before: f.before?.slice(0, 10) ?? "—", after: f.after?.slice(0, 10) ?? "—" })}</div>
      {f.excerpt && <><small>{t("checkpoint.firstChangeLine", { line: f.excerpt.line })}{f.excerpt.truncated && ` · ${t("checkpoint.excerptTruncated")}`}</small>
        {f.excerpt.removed && <pre className="checkpoint-remove">− {f.excerpt.removed}</pre>}
        {f.excerpt.added && <pre className="checkpoint-add">+ {f.excerpt.added}</pre>}</>}
    </details>)}
    {limit < files.length && <button type="button" className="btn xs" onClick={() => setLimit(limit + 30)}>{t("checkpoint.showMoreFiles")}</button>}
  </section>;
}

function Version({ title, disk }: { title: string; disk?: DiskSummary }) {
  const { t } = useTranslation("git");
  if (!disk) return <div>{t("checkpoint.snapshotMissing", { title })}</div>;
  const unknown = t("common.unknown");
  return <details>
    <summary>{t("checkpoint.versionSummary", { title, head: disk.head?.slice(0, 9) ?? unknown, index: disk.index?.slice(0, 9) ?? unknown, count: disk.count })}</summary>
    <div>{disk.branch} · {disk.cwd}</div>
    <div>{t("checkpoint.workspaceIdentity", { identity: disk.identity ?? unknown })}</div>
    <div>{t("checkpoint.version", { version: disk.version })}</div>
    {!!disk.staged.length && <div>{t("checkpoint.stagedFiles", { files: disk.staged.join(t("common.listSep")) })}</div>}
    {disk.reasons.map(reason => (
      <div key={reason} className="review-warning">
        {reason === "git.snapshotTimeout" ? t("checkpoint.snapshotTimeout") : reason}
      </div>
    ))}
    {disk.excluded.map(f => <div key={f.path}>{f.path} · {f.reason}</div>)}
  </details>;
}

function PreviewDialog({ turnId, channelId, turnLabel, dirty, terminal, onFork, onRecovered, close }: Props & { close: () => void }) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [writeError, setWriteError] = useState("");
  const dialog = useWorkspaceDialog<HTMLDivElement>(close, busy);
  const [records, setRecords] = useState<CheckpointSummary[]>();
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<CheckpointPreview>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setConfirming(false);
    setError("");
    setPreview(undefined);
    void (async () => {
      const { checkpoints } = await api.checkpoints(channelId, turnId, signal);
      if (signal.aborted) return;
      setRecords(checkpoints);
      const id = selected || checkpoints[0]?.id;
      if (id) {
        const result = await api.checkpointPreview(channelId, id, signal);
        if (!signal.aborted) setPreview(result);
      }
    })().catch(e => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [channelId, turnId, selected, refresh]);
  const comparable = preview?.before.identity && preview.before.identity === preview.after?.identity &&
    preview.before.identity === preview.current?.identity;
  const plan = preview?.recovery;
  const blockers = [...(plan?.blockers ?? preview?.blockers ?? []), ...(dirty ? [t("checkpoint.blockerDirty")] : []), ...(terminal ? [t("checkpoint.blockerTerminal")] : [])];
  async function commit() {
    if (busy || !preview || !plan?.confirmation || blockers.length) return;
    setBusy(true);
    setWriteError("");
    try {
      const { record } = await api.recoverCheckpoint(channelId, preview.checkpoint.id, plan.action, plan.confirmation, preview.previewVersion);
      onRecovered?.(record.completed);
    } catch (error) {
      setWriteError(error instanceof Error ? error.message : t("checkpoint.unconfirmedResult"));
    } finally {
      setBusy(false);
      setConfirming(false);
      setPreview(undefined);
      setRefresh(n => n + 1);
    }
  }
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) close(); }}>
    <div ref={dialog} tabIndex={-1} className="modal checkpoint-dialog" role="dialog" aria-modal="true" aria-label={t("checkpoint.dialogAria")}>
      <div className="modal-header"><h3>{t("checkpoint.dialogTitle")}</h3>
        <button className="icon-btn" type="button" aria-label={t("checkpoint.closePreviewAria")} disabled={busy} onClick={close}><IconClose /></button></div>
      <div className="modal-body">
        <strong>{turnLabel}</strong>
        <div>{t("checkpoint.intro")}</div>
        {writeError && <div className="review-warning" role="alert">{writeError}</div>}
        {!!records?.length && (
          <FormSelect
            size="sm"
            disabled={busy || confirming}
            ariaLabel={t("checkpoint.selectAria")}
            value={selected || records[0].id}
            popoverTitle={t("checkpoint.selectPopoverTitle")}
            popoverWidth={360}
            options={records.map(r => ({
              value: r.id,
              label: t("checkpoint.attemptOption", { attempt: r.attempt, botId: r.botId, state: t(`checkpoint.states.${r.status}`) }),
              sublabel: formatDateTime(r.startedAt, locale),
            }))}
            onChange={(val) => { setPreview(undefined); setWriteError(""); setSelected(val); }}
          />
        )}
        {error ? <div className="project-error" role="alert">{error}</div> : records?.length === 0 ?
          <div className="checkpoint-notice">{t("checkpoint.noSnapshot")}</div>
          : !preview ? <div>{t("checkpoint.loadingVersions")}</div> : <>
            {plan?.record && <RecoveryResult record={plan.record} />}
            <div className="checkpoint-notice">
              <strong>{preview.before.managed ? t("checkpoint.managedWorktree") : t("checkpoint.standardDir")} · {blockers.length ? t("checkpoint.hasBlockers") : t("checkpoint.noConflicts")}</strong>
              <div>{preview.before.cwd}</div>
              {blockers.length > 0 && <div className="review-warning">{blockers.join(" · ")}</div>}
              {preview.occupancy.map(reason => <div key={reason}>{reason}</div>)}
              <small>{t("checkpoint.previewMeta", { version: preview.previewVersion.slice(0, 16), expires: formatDateTime(preview.checkpoint.expiresAt, locale) })}</small>
            </div>
            <section><h4>{t("checkpoint.versionsTitle")}</h4>
              <Version title={t("checkpoint.beforeTurn")} disk={preview.before} /><Version title={t("checkpoint.afterTurn")} disk={preview.after} /><Version title={t("checkpoint.current")} disk={preview.current} />
            </section>
            {!comparable && <div className="review-warning">{t("checkpoint.notComparable")}</div>}
            {preview.after && <Changes title={t("checkpoint.turnChangesTitle")} files={preview.changes} />}
            {preview.current && preview.after && <Changes title={t("checkpoint.laterChangesTitle")} files={preview.later} />}
            {plan?.action === "undo" ? <Changes title={t("checkpoint.undoFilesTitle")} files={plan.files} /> :
              preview.current && <Changes title={t("checkpoint.restoreFilesTitle")} files={preview.restore} />}
            <small>{t("checkpoint.footerNote")}</small>
          </>}
      </div>
      {confirming && plan && preview && !blockers.length ?
        <RecoveryConfirm plan={plan} turn={turnLabel} cwd={preview.before.cwd} busy={busy}
          cancel={() => setConfirming(false)} confirm={() => void commit()} /> :
        <div className="modal-footer recovery-buttons">
          {onFork && <button className="btn" type="button" disabled={busy} onClick={() => { close(); onFork(); }}>{t("checkpoint.forkAndKeep")}</button>}
          {plan && <button className="btn primary" type="button" disabled={busy || !!blockers.length || !plan.confirmation}
            onClick={() => setConfirming(true)}>{plan.action === "undo" ? t("checkpoint.undoRecovery") : t("checkpoint.restoreAndContinue")}</button>}
          <button className="btn" type="button" disabled={busy} onClick={() => { setPreview(undefined); setWriteError(""); setRefresh(n => n + 1); }}>{t("checkpoint.recheck")}</button>
          <button className="btn" type="button" disabled={busy} onClick={close}>{t("common.close")}</button>
        </div>}
    </div>
  </div>;
}
