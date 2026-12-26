import React from "react";
import { useTranslation } from "react-i18next";
import type { RecoveryRecord, RecoveryPlan } from "@haoagent/shared";
import { formatDateTime, useLocale } from "../i18n/index.js";
import { PromptCard } from "./PromptCard.js";

export function RecoveryResult({ record }: { record: RecoveryRecord }) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const listSep = t("common.listSep");
  const none = t("common.none");
  return <section className="checkpoint-notice" role="status">
    <strong>{t(`recovery.states.${record.status}`)} · {record.action === "restore" ? t("recovery.actionRestore") : t("recovery.actionUndo")}</strong>
    <div>{t("recovery.summaryCounts", { completed: record.completed.length, failed: record.failed ? 1 : 0, pending: record.pending.length })}</div>
    {record.error && <div className="review-warning">{record.failed} · {record.error}</div>}
    <details>
      <summary>{t("recovery.detailsSummary")}</summary>
      <div>{t("recovery.completedList", { files: record.completed.join(listSep) || none })}</div>
      <div>{t("recovery.pendingList", { files: record.pending.join(listSep) || none })}</div>
      <div>{t("recovery.backupVersion", { version: record.backupVersion })}</div>
      <div>{t("recovery.recordMeta", { id: record.id, time: formatDateTime(record.updatedAt, locale) })}</div>
    </details>
    {record.status === "restored" && <div>{t("recovery.restoredNotice")}</div>}
    {record.status === "undone" && <div>{t("recovery.undoneNotice")}</div>}
  </section>;
}

export function RecoveryConfirm({ plan, turn, cwd, busy, cancel, confirm }: {
  plan: RecoveryPlan; turn: string; cwd: string; busy: boolean; cancel: () => void; confirm: () => void;
}) {
  const { t } = useTranslation("git");
  const undo = plan.action === "undo";
  const count = plan.files.length;
  const title = undo
    ? t(count === 1 ? "recovery.confirmUndoTitleOne" : "recovery.confirmUndoTitleOther", { count })
    : t(count === 1 ? "recovery.confirmRestoreTitleOne" : "recovery.confirmRestoreTitleOther", { count });
  return <div className="recovery-confirm">
    <PromptCard
      label={title}
      heading={title}
      secondaryAction={<button className="btn ghost xs" autoFocus disabled={busy} type="button" onClick={cancel}>{t("common.cancel")}</button>}
      actions={<button className="btn danger xs" disabled={busy} type="button" onClick={confirm}>
        {busy ? t("recovery.verifyingAndWriting") : undo ? t("recovery.confirmUndo") : t("recovery.confirmRestore")}
      </button>}
    >
      <div className="question-detail">{turn}</div>
      <div className="question-detail">{cwd}</div>
      <p className="question-detail">{undo ? t("recovery.confirmUndoBody") : t("recovery.confirmRestoreBody")}</p>
      <ul>{plan.files.map(f => <li key={f.path}>{f.kind === "deleted" ? t("recovery.kindDeleted") : f.kind === "added" ? t("recovery.kindAdded") : t("recovery.kindReplaced")} · {f.path}</li>)}</ul>
    </PromptCard>
  </div>;
}
