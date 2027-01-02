import React, { useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  isOrphanPtySession,
  type TerminalBindingState,
  type TerminalDaemonSessionInfo,
  type TerminalKillBatchResult,
  type TerminalKillItemResult,
} from "@haoagent/shared";
import { formatTime } from "../i18n/format.js";
import type { ResolvedLocale } from "../i18n/language-prefs.js";
import { IconCheck, IconCopy, IconRefresh, IconTerminal } from "../icons.js";
import { PromptCard } from "./PromptCard.js";

export type PtyPendingConfirm =
  | null
  | { kind: "end_all"; armedBusy: boolean; busyCountAtOpen: number }
  | { kind: "end_orphans" }
  | { kind: "restart_daemon" };

export interface PtyRowModel {
  session: TerminalDaemonSessionInfo;
  binding: TerminalBindingState | undefined;
  isOrphan: boolean;
  isBusy: boolean;
  isUnverifiable: boolean;
}

export function buildPtyRowModels(
  sessions: TerminalDaemonSessionInfo[],
  bindings: Record<string, TerminalBindingState> | null
): PtyRowModel[] {
  return [...sessions]
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "running" ? -1 : 1;
      const ao = isOrphanPtySession(a, bindings?.[a.id]);
      const bo = isOrphanPtySession(b, bindings?.[b.id]);
      if (ao !== bo) return ao ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    })
    .map((session) => {
      const binding = bindings?.[session.id];
      const isOrphan = isOrphanPtySession(session, binding);
      const attached = binding
        ? binding.attached
        : (session.attachedClientCount ?? 0) > 0;
      const isBusy =
        session.status === "running" &&
        (session.agentOwnership === "present" || attached);
      const isUnverifiable =
        session.status === "running" && session.agentOwnership === "unknown";
      return { session, binding, isOrphan, isBusy, isUnverifiable };
    });
}

export function buildExpectedStartedAtMap(
  sessions: TerminalDaemonSessionInfo[],
  ids: string[]
): Record<string, number> {
  const idSet = new Set(ids);
  const map: Record<string, number> = {};
  for (const s of sessions) {
    if (idSet.has(s.id) && typeof s.startedAt === "number" && Number.isFinite(s.startedAt) && s.startedAt > 0) {
      map[s.id] = s.startedAt;
    }
  }
  return map;
}

function formatKillItemMessage(
  item: TerminalKillItemResult,
  t: TFunction<"resourceManager">
): string {
  if (item.outcome === "refused") {
    switch (item.reason) {
      case "claimed":
        return t("pty.refused.claimed");
      case "attached":
        return t("pty.refused.attached");
      case "replaced":
        return t("pty.refused.replaced");
      case "running_work":
        return t("pty.refused.running_work");
      case "unsupported":
      default:
        return t("pty.refused.unsupported");
    }
  }
  switch (item.outcome) {
    case "killed":
      return t("pty.outcome.killed");
    case "already_exited":
      return t("pty.outcome.already_exited");
    case "unverifiable":
    default:
      return t("pty.outcome.unverifiable");
  }
}

export interface ResourcePtyPanelProps {
  available: boolean;
  persistent: boolean;
  sessions: TerminalDaemonSessionInfo[];
  bindings: Record<string, TerminalBindingState> | null;
  loading: boolean;
  fetchError: string | null;
  locale: ResolvedLocale;
  pendingConfirm: PtyPendingConfirm;
  onPendingConfirmChange: (next: PtyPendingConfirm) => void;
  onRefresh: () => void;
  onKillSessions: (options: {
    ids: string[];
    requireIdle: boolean;
    force?: boolean;
    expectedStartedAt?: Record<string, number>;
  }) => Promise<TerminalKillBatchResult>;
  onRestartDaemon: () => Promise<{ ok: boolean; pid?: number }>;
  onGoToTerminal?: (id: string) => void;
}

export const ResourcePtyPanel: React.FC<ResourcePtyPanelProps> = ({
  available,
  persistent,
  sessions,
  bindings,
  loading,
  fetchError,
  locale,
  pendingConfirm,
  onPendingConfirmChange,
  onRefresh,
  onKillSessions,
  onRestartDaemon,
  onGoToTerminal,
}) => {
  const { t } = useTranslation("resourceManager");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busyAction, setBusyAction] = useState(false);
  const [statusNotice, setStatusNotice] = useState<{
    tone: "info" | "warning" | "error";
    text: string;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const rows = useMemo(() => buildPtyRowModels(sessions, bindings), [sessions, bindings]);
  const runningRows = useMemo(() => rows.filter((r) => r.session.status === "running"), [rows]);
  const orphanRows = useMemo(() => runningRows.filter((r) => r.isOrphan), [runningRows]);
  const busyCount = useMemo(() => runningRows.filter((r) => r.isBusy).length, [runningRows]);
  const unverifiableCount = useMemo(
    () => runningRows.filter((r) => r.isUnverifiable).length,
    [runningRows]
  );

  const effectiveSelectedIds = useMemo(() => {
    const runningSet = new Set(runningRows.map((r) => r.session.id));
    return Array.from(selectedIds).filter((id) => runningSet.has(id));
  }, [runningRows, selectedIds]);

  const allRunningSelected =
    runningRows.length > 0 && effectiveSelectedIds.length === runningRows.length;

  const toggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allRunningSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(runningRows.map((r) => r.session.id)));
    }
  };

  const applyBatchFeedback = (batch: TerminalKillBatchResult) => {
    if (batch.results.length === 1) {
      const item = batch.results[0];
      const text = formatKillItemMessage(item, t);
      const tone =
        item.outcome === "refused" || item.outcome === "unverifiable"
          ? "warning"
          : "info";
      setStatusNotice({ tone, text });
      return;
    }
    const summary = t("pty.batchSummary", {
      killed: batch.killedCount,
      exited: batch.alreadyExitedCount,
      refused: batch.refusedCount,
      unverifiable: batch.unverifiableCount,
    });
    const firstIssue = batch.results.find(
      (r) => r.outcome === "refused" || r.outcome === "unverifiable"
    );
    setStatusNotice({
      tone: batch.refusedCount > 0 || batch.unverifiableCount > 0 ? "warning" : "info",
      text: firstIssue ? `${summary} · ${formatKillItemMessage(firstIssue, t)}` : summary,
    });
  };

  const runKill = async (ids: string[], requireIdle: boolean, force = false) => {
    if (ids.length === 0 || busyAction) return;
    setBusyAction(true);
    try {
      const batch = await onKillSessions({
        ids,
        requireIdle,
        force,
        expectedStartedAt: buildExpectedStartedAtMap(sessions, ids),
      });
      applyBatchFeedback(batch);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const r of batch.results) {
          if (r.outcome === "killed" || r.outcome === "already_exited") next.delete(r.id);
        }
        return next;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusNotice({ tone: "error", text: `${t("pty.errorPrefix")}: ${msg}` });
    } finally {
      setBusyAction(false);
    }
  };

  const handleConfirmEndAll = async () => {
    if (!pendingConfirm || pendingConfirm.kind !== "end_all" || busyAction) return;
    const currentBusy = busyCount + unverifiableCount;
    // Two-step confirmation whenever busy/unverifiable sessions exist, or if new work started after opening the card.
    if (
      (currentBusy > 0 && !pendingConfirm.armedBusy) ||
      currentBusy > pendingConfirm.busyCountAtOpen
    ) {
      onPendingConfirmChange({
        kind: "end_all",
        armedBusy: true,
        busyCountAtOpen: currentBusy,
      });
      return;
    }
    const ids = runningRows.map((r) => r.session.id);
    onPendingConfirmChange(null);
    await runKill(ids, false, true);
  };

  const handleConfirmEndOrphans = async () => {
    if (busyAction) return;
    const ids = orphanRows.map((r) => r.session.id);
    onPendingConfirmChange(null);
    await runKill(ids, true, false);
  };

  const handleConfirmRestartDaemon = async () => {
    if (busyAction) return;
    setBusyAction(true);
    onPendingConfirmChange(null);
    try {
      const res = await onRestartDaemon();
      if (res?.ok) {
        setStatusNotice({
          tone: "info",
          text: res.pid
            ? t("pty.restartSuccess", { pid: res.pid })
            : t("pty.restartSuccessNoPid"),
        });
      } else {
        setStatusNotice({ tone: "error", text: t("pty.restartFailed") });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusNotice({ tone: "error", text: `${t("pty.restartFailed")}: ${msg}` });
    } finally {
      setBusyAction(false);
    }
  };

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard?.writeText(id);
      setCopiedId(id);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedId((cur) => (cur === id ? null : cur));
      }, 1500);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  if (!available) {
    return (
      <div className="resource-state-msg" data-pty-state="unavailable">
        {t("pty.unavailable")}
      </div>
    );
  }

  return (
    <div className="resource-pty-panel" data-pty-panel="true">
      {fetchError && (
        <div className="resource-banner error" role="alert">
          {`${t("pty.errorPrefix")}: ${fetchError}`}
        </div>
      )}

      {!persistent && !loading && (
        <div className="resource-note" data-pty-nonpersistent="true">
          {t("pty.nonPersistent")}
        </div>
      )}

      {statusNotice && (
        <div
          className={`resource-banner ${
            statusNotice.tone === "error"
              ? "error"
              : statusNotice.tone === "warning"
                ? "warning"
                : "info"
          }`}
          role={statusNotice.tone === "error" ? "alert" : "status"}
          data-pty-notice={statusNotice.tone}
        >
          {statusNotice.text}
        </div>
      )}

      {orphanRows.length > 0 && (
        <div className="resource-banner warning resource-orphan-banner" data-pty-orphan-banner="true">
          <span>{t("pty.orphanBanner", { count: orphanRows.length })}</span>
          <button
            type="button"
            className="resource-btn resource-btn-danger"
            disabled={busyAction}
            onClick={() => onPendingConfirmChange({ kind: "end_orphans" })}
          >
            {t("pty.endOrphans")}
          </button>
        </div>
      )}

      <div className="resource-pty-toolbar">
        <div className="resource-pty-toolbar-left">
          {runningRows.length > 0 && (
            <label className="resource-pty-select-all">
              <input
                type="checkbox"
                checked={allRunningSelected}
                aria-label={t("pty.selectAll")}
                onChange={toggleSelectAll}
              />
              <span>{t("pty.countBadge", { count: runningRows.length })}</span>
            </label>
          )}
          {runningRows.length === 0 && (
            <span className="resource-section-title">{t("pty.sectionTitle")}</span>
          )}
        </div>
        <div className="resource-pty-toolbar-actions">
          {effectiveSelectedIds.length > 0 && (
            <button
              type="button"
              className="resource-btn resource-btn-danger"
              disabled={busyAction}
              onClick={() => void runKill(effectiveSelectedIds, true, false)}
            >
              {t("pty.endSelected", { count: effectiveSelectedIds.length })}
            </button>
          )}
          <button
            type="button"
            className="resource-btn resource-btn-danger"
            data-pty-end-all="true"
            disabled={busyAction || runningRows.length === 0}
            onClick={() =>
              onPendingConfirmChange({
                kind: "end_all",
                armedBusy: false,
                busyCountAtOpen: busyCount + unverifiableCount,
              })
            }
          >
            {t("pty.endAll")}
          </button>
          <button
            type="button"
            className="resource-btn"
            data-pty-restart-daemon="true"
            disabled={busyAction}
            onClick={() => onPendingConfirmChange({ kind: "restart_daemon" })}
          >
            <IconRefresh size={11} />
            <span>{t("pty.restartDaemon")}</span>
          </button>
        </div>
      </div>

      {pendingConfirm && (
        <div className="resource-prompt-wrap" data-pty-confirm={pendingConfirm.kind}>
          {pendingConfirm.kind === "end_all" && (
            <PromptCard
              label={t("pty.endAllConfirmTitle")}
              heading={t("pty.endAllConfirmTitle")}
              actions={
                <>
                  <button
                    type="button"
                    className="resource-btn"
                    disabled={busyAction}
                    onClick={() => onPendingConfirmChange(null)}
                  >
                    {t("pty.cancel")}
                  </button>
                  <button
                    type="button"
                    className="resource-btn resource-btn-danger-solid"
                    data-pty-confirm-end-all="true"
                    data-armed-busy={pendingConfirm.armedBusy ? "true" : "false"}
                    disabled={busyAction}
                    onClick={() => void handleConfirmEndAll()}
                  >
                    {busyAction
                      ? t("pty.working")
                      : pendingConfirm.armedBusy
                        ? t("pty.confirmEndAllBusy")
                        : t("pty.confirmEndAll")}
                  </button>
                </>
              }
            >
              <div className="resource-prompt-body">
                <p>{t("pty.endAllConfirmDesc", { count: runningRows.length })}</p>
                {busyCount > 0 && (
                  <p className="resource-prompt-warn" data-pty-busy-warning="true">
                    {t("pty.endAllRunningCount", { count: busyCount })}
                  </p>
                )}
                {unverifiableCount > 0 && (
                  <p className="resource-prompt-warn">
                    {t("pty.endAllUnverifiableCount", { count: unverifiableCount })}
                  </p>
                )}
                <p className="resource-prompt-muted">{t("pty.endAllWarning")}</p>
                {pendingConfirm.armedBusy && (
                  <p className="resource-prompt-warn" role="alert" data-pty-work-started="true">
                    {t("pty.workStarted")}
                  </p>
                )}
              </div>
            </PromptCard>
          )}

          {pendingConfirm.kind === "end_orphans" && (
            <PromptCard
              label={t("pty.endOrphansConfirmTitle")}
              heading={t("pty.endOrphansConfirmTitle")}
              actions={
                <>
                  <button
                    type="button"
                    className="resource-btn"
                    disabled={busyAction}
                    onClick={() => onPendingConfirmChange(null)}
                  >
                    {t("pty.cancel")}
                  </button>
                  <button
                    type="button"
                    className="resource-btn resource-btn-danger-solid"
                    data-pty-confirm-end-orphans="true"
                    disabled={busyAction}
                    onClick={() => void handleConfirmEndOrphans()}
                  >
                    {busyAction ? t("pty.working") : t("pty.endOrphans")}
                  </button>
                </>
              }
            >
              <div className="resource-prompt-body">
                <p>{t("pty.endOrphansConfirmDesc", { count: orphanRows.length })}</p>
              </div>
            </PromptCard>
          )}

          {pendingConfirm.kind === "restart_daemon" && (
            <PromptCard
              label={t("pty.restartConfirmTitle")}
              heading={t("pty.restartConfirmTitle")}
              actions={
                <>
                  <button
                    type="button"
                    className="resource-btn"
                    disabled={busyAction}
                    onClick={() => onPendingConfirmChange(null)}
                  >
                    {t("pty.cancel")}
                  </button>
                  <button
                    type="button"
                    className="resource-btn resource-btn-danger-solid"
                    data-pty-confirm-restart="true"
                    disabled={busyAction}
                    onClick={() => void handleConfirmRestartDaemon()}
                  >
                    {busyAction ? t("pty.working") : t("pty.restartDaemon")}
                  </button>
                </>
              }
            >
              <div className="resource-prompt-body">
                <p>{t("pty.restartConfirmDesc")}</p>
              </div>
            </PromptCard>
          )}
        </div>
      )}

      {loading && rows.length === 0 ? (
        <div className="resource-state-msg" data-pty-state="loading">
          {t("pty.loading")}
        </div>
      ) : rows.length === 0 ? (
        <div className="resource-state-msg" data-pty-state="empty">
          {t("pty.empty")}
        </div>
      ) : (
        <div className="resource-pty-list">
          {rows.map(({ session, binding, isOrphan }) => {
            const isRunning = session.status === "running";
            const tabText = bindings === null
              ? t("pty.bindingUnavailable")
              : binding?.tabOpen || (session.boundTabCount ?? 0) > 0
                ? t("pty.bound")
                : t("pty.unbound");
            const agentText =
              session.agentOwnership === "present"
                ? t("pty.agentPresent")
                : session.agentOwnership === "unknown"
                  ? t("pty.agentUnknown")
                  : t("pty.agentAbsent");
            const canGoTo = Boolean(
              onGoToTerminal && isRunning && (binding?.tabOpen || (session.boundTabCount ?? 0) > 0)
            );
            const titleLabel = session.agentLaunch
              ? `${session.agentLaunch.agent} (${session.shell})`
              : session.shell;

            return (
              <div
                key={session.id}
                className={`resource-pty-card${isOrphan ? " is-orphan" : ""}`}
                data-pty-row={session.id}
                data-orphan={isOrphan ? "true" : "false"}
              >
                <div className="resource-pty-card-top">
                  <div className="resource-pty-card-main">
                    {isRunning && (
                      <input
                        type="checkbox"
                        checked={selectedIds.has(session.id)}
                        aria-label={t("pty.selectRow", { id: session.id.slice(0, 8) })}
                        onChange={() => toggleRow(session.id)}
                      />
                    )}
                    <IconTerminal size={12} />
                    <span className="resource-pty-card-title" title={titleLabel}>
                      {titleLabel}
                    </span>
                    <span className={`resource-pty-pill${isRunning ? " is-running" : ""}`}>
                      {isRunning ? t("pty.statusRunning") : t("pty.statusExited")}
                    </span>
                    {isOrphan && (
                      <span className="resource-pty-pill is-orphan" data-pty-orphan-badge="true">
                        {t("pty.orphanBadge")}
                      </span>
                    )}
                  </div>
                  <div className="resource-pty-card-actions">
                    {canGoTo && (
                      <button
                        type="button"
                        className="resource-btn"
                        onClick={() => onGoToTerminal?.(session.id)}
                      >
                        {t("pty.goToTerminal")}
                      </button>
                    )}
                    {isRunning && (
                      <button
                        type="button"
                        className="resource-btn resource-btn-danger"
                        data-pty-end-id={session.id}
                        disabled={busyAction}
                        onClick={() => void runKill([session.id], true, false)}
                      >
                        {t("pty.end")}
                      </button>
                    )}
                  </div>
                </div>

                <div className="resource-pty-meta">
                  <span className="resource-pty-meta-item">
                    {t("pty.bindingLabel")}: <strong>{tabText}</strong>
                  </span>
                  <span className="resource-pty-meta-item">
                    {t("pty.agentLabel")}: <strong>{agentText}</strong>
                  </span>
                  <span className="resource-pty-meta-item">
                    {t("pty.pidLabel")}: <strong>{session.pid ?? "–"}</strong>
                  </span>
                </div>

                <div className="resource-pty-cwd" title={session.cwd}>
                  {t("pty.cwdLabel")}: {session.cwd}
                </div>

                <div className="resource-pty-foot">
                  <span className="resource-pty-id" title={session.id}>
                    {t("pty.sessionIdLabel")}: {session.id.slice(0, 8)}…
                    <button
                      type="button"
                      className="resource-icon-btn resource-copy-btn"
                      aria-label={t("pty.copySessionId")}
                      title={copiedId === session.id ? t("pty.copiedSessionId") : t("pty.copySessionId")}
                      onClick={() => void copyId(session.id)}
                    >
                      {copiedId === session.id ? <IconCheck size={11} /> : <IconCopy size={11} />}
                    </button>
                  </span>
                  <span className="resource-pty-time">
                    {t("pty.observedAt", {
                      time: formatTime(new Date(session.updatedAt), locale, {
                        hour: "2-digit",
                        minute: "2-digit",
                        second: "2-digit",
                      }),
                    })}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
