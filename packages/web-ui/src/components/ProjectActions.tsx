import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { createPortal } from "react-dom";
import type { ChannelRecord, ProjectAction, ProjectRecord } from "@haoagent/shared";
import { active, cancelProjectRun, executeProjectAction, listProjectActions, skipInitialization, useProjectRun, waiting } from "../project-actions.js";
import { IconChevronRight, IconClose, IconPlus, IconTerminal, IconTrash } from "../icons.js";
import { PromptCard } from "./PromptCard.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./project-actions.css";

export function ProjectActionEditor({ actions, onChange }: { actions: ProjectAction[]; onChange: (values: ProjectAction[]) => void }) {
  const { t } = useTranslation("projects");
  const update = (item: ProjectAction) => onChange(actions.map(a => a.id === item.id ? item : a));
  return <details className="project-trees action-editor">
    <summary><IconTerminal size={15} /><span>{t("actions.title")}</span><small>{t("actions.countLocal", { count: actions.length })}</small><IconChevronRight size={13} /></summary>
    {actions.map(a => <div className="field project-location" key={a.id}>
      <div className="project-path"><input aria-label={t("actions.nameAria")} placeholder={t("actions.namePlaceholder")} value={a.name} required maxLength={64}
        onChange={e => update({ ...a, name: e.target.value })} />
        <button type="button" className="icon-btn" title={t("actions.deleteAction")} onClick={() => onChange(actions.filter(item => item.id !== a.id))}><IconTrash /></button></div>
      <input aria-label={t("actions.commandAria")} required maxLength={4096} className="mono" placeholder={t("actions.commandPlaceholder")} value={a.command}
        onChange={e => update({ ...a, command: e.target.value })} />
      <input aria-label={t("actions.previewUrlAria")} type="url" pattern="https?://.+" maxLength={2048} placeholder={t("actions.previewUrlPlaceholder")} value={a.previewUrl ?? ""}
        onChange={e => update({ ...a, previewUrl: e.target.value || undefined })} />
    </div>)}
    <button type="button" className="btn" disabled={actions.length >= 24} onClick={() => onChange([...actions, { id: crypto.randomUUID(), name: "", command: "" }])}>
      <IconPlus size={14} />{t("actions.addAction")}</button>
  </details>;
}

const STATUS_KEYS = {
  pending: "actions.status.pending",
  skipped: "actions.status.skipped",
  running: "actions.status.running",
  cancelling: "actions.status.cancelling",
  cancelled: "actions.status.cancelled",
  failed: "actions.status.failed",
  succeeded: "actions.status.succeeded",
} as const;
type Props = { project: ProjectRecord; channel: ChannelRecord; onSettings: () => void };
export function ProjectActionBar(props: Props) {
  const { t } = useTranslation("projects");
  const [open, setOpen] = useState(false);
  const run = useProjectRun(props.channel.id, props.channel.workspaceRoot);
  if (!listProjectActions(props.project).length && !run) return null;
  return <><button type="button" className="project-action-trigger" title={t("actions.title")} onClick={() => setOpen(true)}>
    <IconTerminal size={14} /><span className="project-text">{run?.initialization ? t("actions.initialization") : t("actions.title")}{run && ` · ${t(STATUS_KEYS[run.status])}`}</span>
  </button>{open && createPortal(<ActionsDialog {...props} close={() => setOpen(false)} />, document.body)}</>;
}

function ActionsDialog({ project, channel, close, onSettings }: Props & { close: () => void }) {
  const { t } = useTranslation("projects");
  const dialog = useWorkspaceDialog<HTMLDivElement>(close);
  const run = useProjectRun(channel.id, channel.workspaceRoot);
  const [error, setError] = useState("");
  const perform = (task: Promise<void>) => { setError(""); void task.catch(e => setError(e.message)); };
  return <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div ref={dialog} className="modal project-dialog project-actions" role="dialog" tabIndex={-1} aria-modal="true" aria-label={t("actions.title")}>
      <div className="modal-header"><h3>{t("actions.title")}</h3><button className="icon-btn" onClick={close} aria-label={t("actions.closeAria")}><IconClose /></button></div>
      <div className="modal-body">
        <div className="project-location">{t("actions.localSettingsHeader", { name: project.name })}<div>{channel.workspaceRoot}</div></div>
        {run && waiting(run) && <PromptCard
          label={t("actions.initTitle", { name: run.action.name })}
          heading={t("actions.initTitle", { name: run.action.name })}
          secondaryAction={run.channelId === channel.id && !active(run) && (
            <button type="button" className="btn ghost xs" onClick={() => perform(skipInitialization(run))}>{t("actions.skipAndContinue")}</button>
          )}
          actions={run.channelId === channel.id && !active(run) && (
            <button type="button" className="btn primary xs" onClick={() => perform(executeProjectAction(project, channel, run.action.id, run))}>
              {run.status === "pending" ? t("actions.confirmInit") : t("actions.retryInit")}
            </button>
          )}
        >
          <p className="question-detail">{t("actions.initQueueHint")}</p>
          {run.channelId !== channel.id && <p className="question-detail">{t("actions.initOtherChannelHint")}</p>}
        </PromptCard>}
        {!waiting(run) && listProjectActions(project).map(action => <div className="action-row" key={action.id}>
          <div><strong>{action.name}</strong><div className="mono">{action.command}</div></div>
          {action.previewUrl && <button className="btn" title={action.previewUrl} onClick={() => window.open(action.previewUrl, "_blank", "noopener,noreferrer")}>{t("actions.preview")}</button>}
          <button className="btn" disabled={!!run && active(run)} onClick={() => perform(executeProjectAction(project, channel, action.id))}>{t("actions.run")}</button>
        </div>)}
        {run && <section><div className="action-row"><strong>{run.action.name} · {t(STATUS_KEYS[run.status])}{run.code != null && ` · ${t("actions.exitCode", { code: run.code })}`}</strong>
          {run.channelId === channel.id && run.status === "running" && <button className="btn danger" onClick={() => perform(cancelProjectRun(run))}>{t("actions.cancelRun")}</button>}</div>
          <pre role="log">{`$ ${run.action.command}\n${run.log || t("actions.noOutput")}`}</pre>{run.error && <div className="project-error">{run.error}</div>}
        </section>}
        {error && <div role="alert" className="project-error">{error}</div>}
      </div>
      <div className="modal-footer"><button className="btn" onClick={() => { close(); onSettings(); }}>{t("actions.editActions")}</button><button className="btn" onClick={close}>{t("actions.close")}</button></div>
    </div>
  </div>;
}
