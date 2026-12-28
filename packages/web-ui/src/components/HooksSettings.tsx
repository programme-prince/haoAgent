import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  HOOK_EVENTS,
  type HookEventName,
  type HookAuditEntry,
  type HookExecutionLogEntry,
  type OfferRecord,
  type StoredHookRule,
  type UserHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { formatTime } from "../i18n/format.js";
import { resolveLocale, readLanguagePref } from "../i18n/index.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";
import "./hooks-settings.css";

export function HooksSettings(props: { onToast: (msg: string) => void }) {
  const { t } = useTranslation("settings");
  const fieldIdPrefix = useId();
  const commandId = `${fieldIdPrefix}-command`;
  const timeoutId = `${fieldIdPrefix}-timeout`;
  const argsId = `${fieldIdPrefix}-args`;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const loadSeqRef = useRef(0);
  const [rules, setRules] = useState<UserHookRuleWithSource[]>([]);
  const [effectiveHooks, setEffectiveHooks] = useState<StoredHookRule[]>([]);
  const [trustedWorkspaces, setTrustedWorkspaces] = useState<string[]>([]);
  const [workspaceTrusted, setWorkspaceTrusted] = useState(false);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [selectedWs, setSelectedWs] = useState("");
  const [logs, setLogs] = useState<HookExecutionLogEntry[]>([]);
  const [audit, setAudit] = useState<HookAuditEntry[]>([]);
  const [pendingOffers, setPendingOffers] = useState<OfferRecord[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  const [newEvent, setNewEvent] = useState<HookEventName>("turn.completed");
  const [newCommand, setNewCommand] = useState("");
  const [newArgs, setNewArgs] = useState("");
  const [newTimeoutSec, setNewTimeoutSec] = useState("30");

  const loadWorkspaces = useCallback(async () => {
    try {
      const [projRes, chRes] = await Promise.all([api.listProjects(), api.listChannels()]);
      const set = new Set<string>();
      for (const p of projRes.projects ?? []) {
        if (p.root?.trim()) set.add(p.root.trim());
      }
      for (const c of chRes.channels ?? []) {
        if (c.workspaceRoot?.trim()) set.add(c.workspaceRoot.trim());
      }
      const list = [...set].sort((a, b) => a.localeCompare(b));
      setWorkspaces(list);
      setSelectedWs((prev) => prev || list[0] || "");
    } catch {
      // Ignore optional workspace fetch failure.
    }
  }, []);

  const loadHooks = useCallback(async (ws?: string) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [hooksRes, logRes, auditRes, offersRes] = await Promise.all([
        api.listHooks(ws || undefined),
        api.getHooksLog(),
        api.getHooksAudit(100),
        api.listOffers({ status: "pending", allPending: true }),
      ]);
      if (seq !== loadSeqRef.current) return;
      setRules(hooksRes.rules);
      setEffectiveHooks(hooksRes.hooks ?? []);
      setTrustedWorkspaces(hooksRes.trustedWorkspaces);
      setWorkspaceTrusted(hooksRes.workspaceTrusted);
      setLogs(logRes.entries);
      setAudit(auditRes.entries);
      setPendingOffers(offersRes.offers.filter((offer) => offer.kind === "hook_change"));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.loadFailed"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [t]);

  const resolveOffer = async (offer: OfferRecord, decision: "accept" | "reject") => {
    setSaving(true);
    try {
      await api.decideOffer(offer.id, decision);
      onToastRef.current(decision === "accept" ? t("hooks.toasts.offerAccepted") : t("hooks.toasts.offerRejected"));
      await loadHooks(selectedWs);
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.offerFailed"));
    } finally {
      setSaving(false);
    }
  };

  const formatOfferRule = (offer: OfferRecord): { event?: HookEventName; command?: string; scope?: string; risk?: string; workspaceRoot?: string } => {
    const payload = offer.payload ?? {};
    const rawRule = payload.rule && typeof payload.rule === "object" ? payload.rule as Record<string, unknown> :
      payload.patch && typeof payload.patch === "object" ? payload.patch as Record<string, unknown> : {};
    const event = typeof rawRule.event === "string" && HOOK_EVENTS.includes(rawRule.event as HookEventName) ? rawRule.event as HookEventName : undefined;
    const command = typeof rawRule.command === "string" ? rawRule.command : undefined;
    const args = Array.isArray(rawRule.args) ? rawRule.args.filter((arg): arg is string => typeof arg === "string") : [];
    return {
      event,
      command: command ? `${command}${args.length ? ` ${args.join(" ")}` : ""}` : undefined,
      scope: payload.scope === "workspace" ? t("hooks.workspaceScope") : t("hooks.globalScope"),
      risk: typeof payload.riskLevel === "string" ? payload.riskLevel : undefined,
      workspaceRoot: typeof payload.workspaceRoot === "string" ? payload.workspaceRoot : undefined,
    };
  };

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  useEffect(() => {
    void loadHooks(selectedWs);
  }, [loadHooks, selectedWs]);

  const globalRules = rules.filter((r) => r.source === "global");
  const workspaceRules = rules.filter((r) => r.source === "workspace");
  const latestExecutionFor = (hook: StoredHookRule) => logs.find((entry) =>
    entry.event === hook.event && entry.command === hook.command &&
    (hook.scope !== "workspace" || entry.workspaceRoot === hook.workspaceRoot)
  );
  const riskLabel = (risk?: string) => risk === "high" ? t("hooks.risk.high") : risk === "medium" ? t("hooks.risk.medium") : t("hooks.risk.low");
  const auditActionLabel = (action: HookAuditEntry["action"]) => ({
    create: t("hooks.auditActions.create"),
    update: t("hooks.auditActions.update"),
    delete: t("hooks.auditActions.delete"),
    enable: t("hooks.auditActions.enable"),
    disable: t("hooks.auditActions.disable"),
    migrate: t("hooks.auditActions.migrate"),
  })[action];

  const persistGlobal = async (next: UserHookRule[]): Promise<boolean> => {
    setSaving(true);
    try {
      await api.saveGlobalHooks(next);
      onToastRef.current(t("hooks.toasts.saved"));
      await loadHooks(selectedWs);
      return true;
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.saveFailed"));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = newCommand.trim();
    if (!cmd) return;
    const args = newArgs
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const timeoutMs = Math.min(120_000, Math.max(500, Math.round((Number(newTimeoutSec) || 30) * 1000)));
    const next: UserHookRule[] = [
      ...globalRules.map(({ source: _s, ...r }) => r),
      { event: newEvent, command: cmd, ...(args.length ? { args } : {}), timeoutMs, enabled: true },
    ];
    const ok = await persistGlobal(next);
    if (ok) {
      setNewCommand("");
      setNewArgs("");
    }
  };

  const handleToggleRule = async (idx: number) => {
    const next: UserHookRule[] = globalRules.map(({ source: _s, ...r }, i) =>
      i === idx ? { ...r, enabled: r.enabled === false } : r
    );
    await persistGlobal(next);
  };

  const handleDeleteRule = async (idx: number) => {
    const next: UserHookRule[] = globalRules
      .filter((_, i) => i !== idx)
      .map(({ source: _s, ...r }) => r);
    await persistGlobal(next);
  };

  const handleReload = async () => {
    try {
      await api.reloadHooks();
      props.onToast(t("hooks.toasts.reloaded"));
      await loadHooks(selectedWs);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("hooks.toasts.loadFailed"));
    }
  };

  const handleToggleTrust = async () => {
    if (!selectedWs) return;
    try {
      await api.trustHookWorkspace(selectedWs, !workspaceTrusted);
      await loadHooks(selectedWs);
      props.onToast(!workspaceTrusted ? t("hooks.toasts.trusted") : t("hooks.toasts.untrusted"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("hooks.toasts.saveFailed"));
    }
  };

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("hooks.title")}</h3>
          <p>{t("hooks.description")}</p>
        </div>
        <button type="button" className="btn sm" onClick={() => void handleReload()}>
          <IconRefresh size={14} />
          <span>{t("hooks.reload")}</span>
        </button>
      </div>

      <div className="hooks-security-note">{t("hooks.securityHint")}</div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.pendingTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.pendingDesc")}</p>
          </div>
        </div>
        <div className="hooks-card-body">
          {pendingOffers.length === 0 ? (
            <div className="hooks-hint-text">{t("hooks.emptyPending")}</div>
          ) : (
            <div className="hooks-list">
              {pendingOffers.map((offer) => {
                const detail = formatOfferRule(offer);
                return (
                  <div key={offer.id} className="hooks-row hooks-pending-row">
                    <div className="hooks-row-main">
                      <div className="hooks-row-line">
                        {detail.event && <span className="pill-tag hooks-event-pill">{t(`hooks.events.${detail.event}`)}</span>}
                        {detail.scope && <span className="pill-tag">{detail.scope}</span>}
                        {detail.risk && <span className={`status-pill hooks-risk-${detail.risk}`}>{riskLabel(detail.risk)}</span>}
                      </div>
                      {detail.command && <code className="hooks-code">{detail.command}</code>}
                      <span className="hooks-meta">{offer.summary || t("hooks.pendingImpact")}</span>
                      {detail.workspaceRoot && <span className="hooks-meta">{detail.workspaceRoot}</span>}
                    </div>
                    <div className="hooks-row-actions">
                      <button type="button" className="btn primary sm" disabled={saving} onClick={() => void resolveOffer(offer, "accept")}>{t("hooks.accept")}</button>
                      <button type="button" className="btn sm" disabled={saving} onClick={() => void resolveOffer(offer, "reject")}>{t("hooks.reject")}</button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.effectiveTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.effectiveDesc")}</p>
          </div>
        </div>
        <div className="hooks-card-body">
          {effectiveHooks.length === 0 ? (
            <div className="hooks-hint-text">{t("hooks.emptyEffective")}</div>
          ) : (
            <div className="hooks-list">
              {effectiveHooks.map((hook) => {
                const latest = latestExecutionFor(hook);
                return (
                  <div key={hook.id} className="hooks-row">
                    <div className="hooks-row-main">
                      <div className="hooks-row-line">
                        <span className="pill-tag hooks-event-pill">{t(`hooks.events.${hook.event}`)}</span>
                        <span className="pill-tag">{hook.scope === "workspace" ? t("hooks.workspaceScope") : t("hooks.globalScope")}</span>
                        <span className={`status-pill hooks-risk-${hook.riskLevel}`}>{riskLabel(hook.riskLevel)}</span>
                        <span className={`status-pill ${hook.enabled ? "ok" : "error"}`}>{hook.enabled ? t("hooks.enabled") : t("hooks.disabled")}</span>
                      </div>
                      <code className="hooks-code">{hook.command}{hook.args?.length ? ` ${hook.args.join(" ")}` : ""}</code>
                      <span className="hooks-meta">
                        {t("hooks.createdBy", { actor: hook.createdBy })} · {t("hooks.modifiedAt", { time: formatTime(hook.updatedAt, resolveLocale(readLanguagePref())) })}
                      </span>
                      <span className="hooks-meta">
                        {latest ? t("hooks.lastResult", { result: latest.ok ? t("hooks.ok") : t("hooks.failed"), time: formatTime(latest.at, resolveLocale(readLanguagePref())) }) : t("hooks.noResult")}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Global hooks */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.globalTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.globalDesc")}</p>
          </div>
        </div>

        <div className="hooks-card-body">
          {loading && rules.length === 0 ? (
            <div className="hooks-state-text">{t("hooks.loading")}</div>
          ) : globalRules.length === 0 ? (
            <div className="hooks-state-text">{t("hooks.emptyGlobal")}</div>
          ) : (
            <div className="hooks-list">
              {globalRules.map((rule, idx) => (
                <div key={`${rule.event}-${rule.command}-${idx}`} className="hooks-row">
                  <div className="hooks-row-main">
                    <div className="hooks-row-line">
                      <span className="pill-tag hooks-event-pill">{t(`hooks.events.${rule.event}`)}</span>
                      <code className="hooks-code">
                        {rule.command}
                        {rule.args?.length ? ` ${rule.args.join(" ")}` : ""}
                      </code>
                    </div>
                    <span className="hooks-meta">
                      {t("hooks.timeoutLabel", { seconds: Math.round((rule.timeoutMs ?? 30_000) / 1000) })}
                    </span>
                  </div>
                  <div className="hooks-row-actions">
                    <label className="hooks-toggle-label">
                      <input
                        type="checkbox"
                        checked={rule.enabled !== false}
                        disabled={saving}
                        onChange={() => void handleToggleRule(idx)}
                      />
                      <span>{rule.enabled === false ? t("hooks.disabled") : t("hooks.enabled")}</span>
                    </label>
                    <button
                      type="button"
                      className="btn sm hooks-delete-btn"
                      disabled={saving}
                      title={t("hooks.delete")}
                      aria-label={t("hooks.delete")}
                      onClick={() => void handleDeleteRule(idx)}
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <form className="hooks-form" onSubmit={(e) => void handleAdd(e)}>
            <div className="hooks-form-row">
              <div className="hooks-field hooks-field-event">
                <span className="hooks-field-label">{t("hooks.eventLabel")}</span>
                <InspectorCompactSelect
                  ariaLabel={t("hooks.eventLabel")}
                  value={newEvent}
                  options={HOOK_EVENTS.map((ev) => ({ value: ev, label: t(`hooks.events.${ev}`) }))}
                  onChange={(val) => setNewEvent(val as HookEventName)}
                />
              </div>
              <label className="hooks-field hooks-field-command" htmlFor={commandId}>
                <span className="hooks-field-label">{t("hooks.commandLabel")}</span>
                <input
                  id={commandId}
                  type="text"
                  className="input"
                  placeholder={t("hooks.commandPlaceholder")}
                  value={newCommand}
                  onChange={(e) => setNewCommand(e.target.value)}
                />
              </label>
              <label className="hooks-field hooks-field-timeout" htmlFor={timeoutId}>
                <span className="hooks-field-label">{t("hooks.timeoutSecLabel")}</span>
                <input
                  id={timeoutId}
                  type="number"
                  className="input"
                  min={1}
                  max={120}
                  value={newTimeoutSec}
                  onChange={(e) => setNewTimeoutSec(e.target.value)}
                />
              </label>
            </div>
            <label className="hooks-field" htmlFor={argsId}>
              <span className="hooks-field-label">{t("hooks.argsLabel")}</span>
              <textarea
                id={argsId}
                rows={2}
                className="input hooks-args-input"
                placeholder={t("hooks.argsPlaceholder")}
                value={newArgs}
                onChange={(e) => setNewArgs(e.target.value)}
              />
            </label>
            <div className="hooks-form-actions">
              <button type="submit" className="btn primary sm" disabled={saving || !newCommand.trim()}>
                <IconPlus size={14} />
                <span>{t("hooks.addRule")}</span>
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Workspace hooks */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.workspaceTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.workspaceDesc")}</p>
          </div>
        </div>

        <div className="hooks-card-body">
          {workspaces.length === 0 ? (
            <div className="hooks-state-text">{t("hooks.noWorkspaces")}</div>
          ) : (
            <>
              <div className="hooks-workspace-bar">
                <div className="hooks-workspace-select">
                  <InspectorCompactSelect
                    ariaLabel={t("hooks.workspaceTitle")}
                    value={selectedWs}
                    options={workspaces.map((ws) => ({ value: ws, label: ws }))}
                    onChange={(val) => setSelectedWs(val)}
                  />
                </div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => void handleToggleTrust()}
                >
                  {workspaceTrusted ? t("hooks.untrust") : t("hooks.trust")}
                </button>
              </div>
              {!workspaceTrusted ? (
                <div className="hooks-hint-text">{t("hooks.untrustedHint")}</div>
              ) : workspaceRules.length === 0 ? (
                <div className="hooks-hint-text">{t("hooks.emptyWorkspace")}</div>
              ) : (
                <div className="hooks-list">
                  {workspaceRules.map((rule, idx) => (
                    <div key={`${rule.event}-${idx}`} className="hooks-row">
                      <div className="hooks-row-line">
                        <span className="pill-tag hooks-event-pill">{t(`hooks.events.${rule.event}`)}</span>
                        <code className="hooks-code">
                          {rule.command}
                          {rule.args?.length ? ` ${rule.args.join(" ")}` : ""}
                        </code>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
          {trustedWorkspaces.length > 0 && (
            <div className="hooks-footnote">
              {t("hooks.trustedCount", { count: trustedWorkspaces.length })}
            </div>
          )}
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.auditTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.auditDesc")}</p>
          </div>
        </div>
        <div className="hooks-card-body">
          {audit.length === 0 ? (
            <div className="hooks-hint-text">{t("hooks.emptyAudit")}</div>
          ) : (
            <div className="hooks-list">
              {audit.slice(0, 50).map((entry) => (
                <div key={entry.id} className="hooks-row">
                  <div className="hooks-row-main">
                    <div className="hooks-row-line">
                      <span className="pill-tag">{auditActionLabel(entry.action)}</span>
                      <span className="pill-tag">{entry.scope === "workspace" ? t("hooks.workspaceScope") : t("hooks.globalScope")}</span>
                    </div>
                    <span className="hooks-meta">{t("hooks.auditActor", { actor: entry.actor })}{entry.detail ? ` · ${entry.detail}` : ""}</span>
                  </div>
                  <span className="hooks-log-time">{formatTime(entry.at, resolveLocale(readLanguagePref()))}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Execution log */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("hooks.logTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("hooks.logDesc")}</p>
          </div>
          <div className="settings-card-actions">
            <button
              type="button"
              className="btn sm"
              title={t("hooks.refreshLog")}
              aria-label={t("hooks.refreshLog")}
              onClick={() => void loadHooks(selectedWs)}
            >
              <IconRefresh size={14} />
            </button>
          </div>
        </div>

        <div className="hooks-card-body">
          {logs.length === 0 ? (
            <div className="hooks-hint-text">{t("hooks.emptyLog")}</div>
          ) : (
            <div className="hooks-list">
              {logs.map((entry, idx) => (
                <div key={`${entry.at}-${idx}`} className="hooks-row">
                  <div className="hooks-row-line">
                    <span className={`status-pill ${entry.ok ? "ok" : "error"}`}>
                      {entry.ok ? t("hooks.ok") : t("hooks.failed")}
                    </span>
                    <span className="pill-tag hooks-event-pill">{entry.event}</span>
                    <code className="hooks-code">{entry.command}</code>
                    {entry.error && <span className="hooks-log-error">{entry.error}</span>}
                  </div>
                  <span className="hooks-log-time">
                    {formatTime(entry.at, resolveLocale(readLanguagePref()))}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
