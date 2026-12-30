import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, GitWorkspace, InteractiveRuntimeType, ProjectPreferences, ProjectRecord, RegisteredWorktree } from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { ProjectActionEditor } from "./ProjectActions.js";
import { initials } from "../project-initials.js";
import { IconBot, IconCheck, IconChevronRight, IconClose, IconFolder, IconGitFork, IconRotateCcw, IconSparkles, IconTerminal, IconTrash, RuntimeBrandIcon } from "../icons.js";
import { BotAvatar } from "./BotAvatar.js";
import { InspectorSelectRow } from "./InspectorSelect.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

export type RuntimeChoice = { type: InteractiveRuntimeType; label: string };
const PALETTE_KEYS = {
  teal: "settings.colors.teal",
  amber: "settings.colors.amber",
  rose: "settings.colors.rose",
  green: "settings.colors.green",
  blue: "settings.colors.blue",
  violet: "settings.colors.violet",
} as const;
const colors = Object.keys(PALETTE_KEYS) as (keyof typeof PALETTE_KEYS)[];
function defaultColor(id: string) { return colors[id.charCodeAt(0) % colors.length]; }
export function ProjectMark({ project }: { project: ProjectRecord }) {
  const { t } = useTranslation("projects");
  return <span aria-hidden="true" className="project-mark" data-color={project.preferences?.color ?? defaultColor(project.id)} data-remote={project.hostId ? "true" : undefined} title={project.hostId ? t("settings.remoteProjectTitle") : undefined}>
    {project.preferences?.initials?.trim() || initials(project.name)}
  </span>;
}

export function ProjectSettings({ project, bots, runtimes, onClose, onSave, onRemove, terminalInUse, remoteHostLabel, onOpenRemoteTerminal }: {
  project: ProjectRecord; bots: BotConfig[]; runtimes: RuntimeChoice[]; onClose: () => void;
  terminalInUse?: (path: string) => boolean;
  remoteHostLabel?: string;
  onOpenRemoteTerminal?: (directory?: string) => void;
  onSave: (project: ProjectRecord) => Promise<void>; onRemove: () => void;
}) {
  const { t } = useTranslation("projects");
  const [name, setName] = useState(project.name);
  const [prefs, setPrefs] = useState<ProjectPreferences>(project.preferences ?? {});
  const [git, setGit] = useState<GitWorkspace>();
  const [gitError, setGitError] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [worktreeError, setWorktreeError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setGit(undefined);
    setGitError("");
    api.gitWorkspace("projects", project.id).then(
      data => { if (live) setGit(data); },
      e => { if (live) setGitError(e.message); }
    );
    return () => { live = false; };
  }, [project.id]);
  const dialog = useWorkspaceDialog<HTMLFormElement>(onClose, busy);
  const update = (patch: ProjectPreferences) => setPrefs(prev => ({ ...prev, ...patch }));
  const removeWorktree = async (tree: RegisteredWorktree) => {
    if (terminalInUse?.(tree.path)) {
      setWorktreeError(t("settings.terminalInUseError"));
      return;
    }
    const action = tree.missing ? t("settings.pruneAction") : t("settings.deleteWorktreeAction");
    const effect = tree.missing ? t("settings.pruneEffect")
      : t("settings.deleteWorktreeEffect");
    if (
      busy ||
      !(await confirmDialog(t("settings.confirmWorktreeBody", { action, branch: tree.branch, path: tree.path, effect }), {
        title: action,
        confirmLabel: action,
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(true);
    setWorktreeError("");
    try {
      await api.removeWorktree(project.id, tree.path, tree.missing);
      setGit(previous => previous && {
        ...previous, registeredWorktrees: previous.registeredWorktrees?.filter(item => item.path !== tree.path),
      });
    } catch (e) {
      setWorktreeError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const addRemoteTree = async () => {
    const branch = newBranch.trim();
    if (!branch || busy) return;
    setBusy(true);
    setWorktreeError("");
    try {
      await api.addRemoteWorktree(project.id, branch);
      setNewBranch("");
      const updated = await api.gitWorkspace("projects", project.id);
      setGit(updated);
    } catch (e) {
      setWorktreeError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try { await onSave({ ...project, name: name.trim(), preferences: prefs }); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) onClose(); }}>
    <form ref={dialog} tabIndex={-1} className="modal project-dialog project-settings" role="dialog" aria-modal="true" aria-label={t("settings.title")} onSubmit={submit}>
      <div className="modal-header"><h3>{t("settings.title")}</h3><button type="button" className="icon-btn" disabled={busy} aria-label={t("settings.closeAria")} onClick={onClose}><IconClose /></button></div>
      <div className="modal-body">
        <div className="project-identity">
          <ProjectMark project={{ ...project, name, preferences: prefs }} />
          <div>
            <strong className="project-text">{name || project.name}</strong>
            <div className="project-text project-location" title={project.root}>
              {project.hostId ? `${remoteHostLabel || t("settings.remoteHostFallback")}:${project.root}` : project.root}
            </div>
          </div>
        </div>
        <div className="project-names">
          <div className="field"><label htmlFor="project-name">{t("settings.displayName")}</label><input id="project-name" required autoFocus maxLength={100} value={name} onChange={e => setName(e.target.value)} /></div>
          <div className="field"><label htmlFor="project-initials">{t("settings.initials")}</label><input id="project-initials" maxLength={2} placeholder={initials(name)} value={prefs.initials ?? ""} onChange={e => update({ initials: e.target.value })} /></div>
        </div>
        <div className="project-colors">{colors.map(color => <button type="button" key={color} data-color={color} aria-label={t(PALETTE_KEYS[color])} title={t(PALETTE_KEYS[color])}
          aria-pressed={(prefs.color ?? defaultColor(project.id)) === color} onClick={() => update({ color })}><IconCheck size={14} /></button>)}
          <button type="button" className="icon-btn" title={t("settings.resetIcon")} aria-label={t("settings.resetIcon")} onClick={() => update({ color: undefined, initials: undefined })}><IconRotateCcw /></button>
        </div>
        {project.hostId && (
          <div className="field">
            <label>{t("settings.remoteProjectTitle")}</label>
            <div className="project-defaults">
              <div className="project-location">
                {t("settings.remoteDesc")}
              </div>
              {onOpenRemoteTerminal && (
                <button type="button" className="btn" disabled={busy} onClick={() => onOpenRemoteTerminal()}>
                  <IconTerminal size={14} /> {t("settings.openRemoteTerminalWithPath", { path: project.root })}
                </button>
              )}
            </div>
          </div>
        )}
        <div className="field"><label>{t("settings.newSessionDefaults")}</label>
          <div className="project-defaults">
            <InspectorSelectRow label="Bot" icon={<IconBot />} value={prefs.botId ?? ""}
              displayValue={prefs.botId && !bots.some(b => b.id === prefs.botId) ? t("settings.unavailableAuto") : undefined}
              options={[{ value: "", label: t("settings.autoSelect") }, ...bots.map(b => ({ value: b.id, label: b.name, icon: <BotAvatar value={b.avatar} size="xs" /> }))]}
              onChange={botId => update({ botId: botId || undefined })} />
            <InspectorSelectRow label="Agent" icon={<IconSparkles />} value={prefs.runtime ?? ""}
              displayValue={prefs.runtime && !runtimes.some(r => r.type === prefs.runtime) ? t("settings.unavailableFollowBot") : undefined}
              options={[{ value: "", label: t("settings.followBot") }, ...runtimes.map(r => ({ value: r.type, label: r.label, icon: <RuntimeBrandIcon type={r.type} /> }))]}
              onChange={value => update({ runtime: runtimes.find(r => r.type === value)?.type })} />
            <InspectorSelectRow label={t("settings.workdirLabel")} icon={<IconFolder />} value={prefs.directory ?? "current"}
              options={[{ value: "current", label: t("settings.currentDir") }, { value: "new", label: t("settings.newWorktree"), disabled: !git || git.hasGit === false }]}
              onChange={value => update({ directory: value === "new" ? "new" : "current" })} />
            <InspectorSelectRow label={t("settings.sessionGroupingLabel")} icon={<IconGitFork />} value={prefs.sessionGrouping === "worktree" ? "worktree" : "flat"}
              displayValue={prefs.sessionGrouping === "worktree" ? t("settings.groupByWorktree") : t("settings.groupByFlat")}
              options={[
                { value: "flat", label: t("settings.groupByFlatDefault"), sublabel: t("settings.groupByFlatDesc") },
                { value: "worktree", label: t("settings.groupByWorktree"), sublabel: t("settings.groupByWorktreeDesc") },
              ]}
              onChange={value => update({ sessionGrouping: value === "worktree" ? "worktree" : "flat" })} />
          </div>
        </div>
        {!project.hostId && <ProjectActionEditor actions={prefs.actions ?? []} onChange={actions => update({ actions })} />}
        {!git && !gitError ? (
          <div className="project-location project-path"><IconFolder />{t("settings.readingRepo")}</div>
        ) : null}
        {git && git.hasGit === false ? (
          <div className="project-location project-path"><IconFolder />{t("settings.notGitRepository")}</div>
        ) : null}
        {git && git.hasGit !== false ? <details className="project-trees">
          <summary><IconGitFork /><span>{t("settings.repoAndWorktrees")}</span><small className="project-text">{t("settings.worktreeCount", { branch: git.branch, count: git.registeredWorktrees?.length ?? git.worktrees.length })}</small><IconChevronRight size={13} /></summary>
          {git.registeredWorktrees?.map(tree => <div key={tree.path} className="project-location project-worktree">
            <div className="project-worktree-info">
              <strong>{tree.branch}{tree.main ? t("settings.tagMain") : tree.current ? t("settings.tagCurrent") : ""}{tree.locked && t("settings.tagLocked")}{tree.detached && t("settings.tagDetached")}{tree.missing && t("settings.tagMissing")}</strong>
              <div className="project-worktree-path">{tree.path}</div>
            </div>
            {!tree.main && !tree.current && !tree.locked && !tree.detached &&
              <span style={{ display: "inline-flex", gap: 6 }}>
                {project.hostId && onOpenRemoteTerminal && !tree.missing && (
                  <button type="button" className="btn" disabled={busy} onClick={() => onOpenRemoteTerminal(tree.path)}>
                    <IconTerminal size={13} /> {t("settings.openInTerminal")}
                  </button>
                )}
                <button type="button" className="btn danger" disabled={busy} onClick={() => void removeWorktree(tree)}>
                  {tree.missing ? t("settings.pruneRecord") : t("settings.deleteWorktree")}
                </button>
              </span>}
          </div>) ?? git.worktrees.map(tree => <div key={tree.path} className="project-location">
            <strong>{tree.branch}{tree.path === git.directory && t("settings.tagCurrent")}</strong><div className="project-worktree-path">{tree.path}</div>
          </div>)}
          {project.hostId && (
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <input
                maxLength={160}
                placeholder={t("settings.newRemoteBranchPlaceholder")}
                value={newBranch}
                disabled={busy}
                onChange={e => setNewBranch(e.target.value)}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !newBranch.trim()}
                onClick={() => void addRemoteTree()}
              >
                {t("settings.create")}
              </button>
            </div>
          )}
          {worktreeError && <div role="alert" className="project-error">{worktreeError}</div>}
        </details> : !git && gitError ? <div className="project-location project-path"><IconFolder />{gitError}</div> : null}
        <label className="project-visibility">{t("settings.showInSidebar")}<input type="checkbox" role="switch" checked={!prefs.hidden} onChange={e => update({ hidden: !e.target.checked })} /></label>
        {error && <div role="alert" className="project-error">{error}</div>}
      </div>
      <div className="modal-footer"><button type="button" className="btn danger" disabled={busy} onClick={onRemove}><IconTrash size={14} />{t("settings.removeProject")}</button>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>{t("settings.cancel")}</button><button className="btn primary" disabled={busy || !name.trim()}>{t("settings.saveSettings")}</button></div>
    </form>
  </div>;
}
