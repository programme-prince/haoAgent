import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  HOOK_EVENTS,
  type HookEventName,
  type HookExecutionLogEntry,
  type UserHookRule,
  type UserHookRuleWithSource,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { formatTime } from "../i18n/format.js";
import { resolveLocale, readLanguagePref } from "../i18n/index.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

export function HooksSettings(props: { onToast: (msg: string) => void }) {
  const { t } = useTranslation("settings");
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const loadSeqRef = useRef(0);
  const [rules, setRules] = useState<UserHookRuleWithSource[]>([]);
  const [trustedWorkspaces, setTrustedWorkspaces] = useState<string[]>([]);
  const [workspaceTrusted, setWorkspaceTrusted] = useState(false);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [selectedWs, setSelectedWs] = useState("");
  const [logs, setLogs] = useState<HookExecutionLogEntry[]>([]);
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
      const [hooksRes, logRes] = await Promise.all([
        api.listHooks(ws || undefined),
        api.getHooksLog(),
      ]);
      if (seq !== loadSeqRef.current) return;
      setRules(hooksRes.rules);
      setTrustedWorkspaces(hooksRes.trustedWorkspaces);
      setWorkspaceTrusted(hooksRes.workspaceTrusted);
      setLogs(logRes.entries);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      onToastRef.current(err instanceof Error ? err.message : t("hooks.toasts.loadFailed"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  useEffect(() => {
    void loadHooks(selectedWs);
  }, [loadHooks, selectedWs]);

  const globalRules = rules.filter((r) => r.source === "global");
  const workspaceRules = rules.filter((r) => r.source === "workspace");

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
      <div className="mcp-page-header">
        <h3>{t("hooks.title")}</h3>
        <p>{t("hooks.description")}</p>
      </div>
      <div className="settings-kv-row" style={{ marginBottom: 12 }}>
        <span style={{ fontSize: 12, color: "var(--color-secondary)" }}>{t("hooks.securityHint")}</span>
        <button type="button" className="btn sm" onClick={() => void handleReload()}>
          <IconRefresh size={14} />
          <span>{t("hooks.reload")}</span>
        </button>
      </div>

      {/* Global hooks */}
      <div className="mcp-block">
        <div className="mcp-block-head">
          <div>
            <h4>{t("hooks.globalTitle")}</h4>
            <p>{t("hooks.globalDesc")}</p>
          </div>
        </div>
        {loading && rules.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--color-secondary)" }}>{t("hooks.loading")}</div>
        ) : globalRules.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--color-secondary)", marginBottom: 10 }}>{t("hooks.emptyGlobal")}</div>
        ) : (
          <div className="mcp-server-stack" style={{ marginBottom: 12 }}>
            {globalRules.map((rule, idx) => (
              <div key={`${rule.event}-${rule.command}-${idx}`} className="settings-kv-row">
                <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="status-pill">{t(`hooks.events.${rule.event}`)}</span>
                    <code style={{ fontSize: 12 }}>{rule.command}{rule.args?.length ? ` ${rule.args.join(" ")}` : ""}</code>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--color-secondary)" }}>
                    {t("hooks.timeoutLabel", { seconds: Math.round((rule.timeoutMs ?? 30_000) / 1000) })}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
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
                    className="btn sm"
                    disabled={saving}
                    title={t("hooks.delete")}
                    onClick={() => void handleDeleteRule(idx)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <form onSubmit={(e) => void handleAdd(e)} style={{ display: "grid", gap: 8 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <InspectorCompactSelect
              ariaLabel={t("hooks.eventLabel")}
              value={newEvent}
              options={HOOK_EVENTS.map((ev) => ({ value: ev, label: t(`hooks.events.${ev}`) }))}
              onChange={(val) => setNewEvent(val as HookEventName)}
            />
            <input
              type="text"
              style={{ flex: 1, minWidth: 180 }}
              placeholder={t("hooks.commandPlaceholder")}
              value={newCommand}
              onChange={(e) => setNewCommand(e.target.value)}
            />
            <input
              type="number"
              min={1}
              max={120}
              style={{ width: 88 }}
              aria-label={t("hooks.timeoutSecLabel")}
              value={newTimeoutSec}
              onChange={(e) => setNewTimeoutSec(e.target.value)}
            />
          </div>
          <textarea
            rows={2}
            placeholder={t("hooks.argsPlaceholder")}
            value={newArgs}
            onChange={(e) => setNewArgs(e.target.value)}
          />
          <div>
            <button type="submit" className="btn primary sm" disabled={saving || !newCommand.trim()}>
              <IconPlus size={14} />
              <span>{t("hooks.addRule")}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Workspace hooks */}
      <div className="mcp-block" style={{ marginTop: 18 }}>
        <div className="mcp-block-head">
          <div>
            <h4>{t("hooks.workspaceTitle")}</h4>
            <p>{t("hooks.workspaceDesc")}</p>
          </div>
        </div>
        {workspaces.length === 0 ? (
          <div style={{ fontSize: 13, color: "var(--color-secondary)" }}>{t("hooks.noWorkspaces")}</div>
        ) : (
          <>
            <div className="settings-kv-row" style={{ marginBottom: 8, gap: 8 }}>
              <InspectorCompactSelect
                ariaLabel={t("hooks.workspaceTitle")}
                value={selectedWs}
                options={workspaces.map((ws) => ({ value: ws, label: ws }))}
                onChange={(val) => setSelectedWs(val)}
              />
              <button
                type="button"
                className={`btn sm ${workspaceTrusted ? "" : "primary"}`}
                onClick={() => void handleToggleTrust()}
              >
                {workspaceTrusted ? t("hooks.untrust") : t("hooks.trust")}
              </button>
            </div>
            {!workspaceTrusted ? (
              <div style={{ fontSize: 12, color: "var(--color-secondary)" }}>{t("hooks.untrustedHint")}</div>
            ) : workspaceRules.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--color-secondary)" }}>{t("hooks.emptyWorkspace")}</div>
            ) : (
              <div className="mcp-server-stack">
                {workspaceRules.map((rule, idx) => (
                  <div key={`${rule.event}-${idx}`} className="settings-kv-row">
                    <span className="status-pill">{t(`hooks.events.${rule.event}`)}</span>
                    <code style={{ fontSize: 12 }}>{rule.command}{rule.args?.length ? ` ${rule.args.join(" ")}` : ""}</code>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {trustedWorkspaces.length > 0 && (
          <div style={{ fontSize: 11, color: "var(--color-secondary)", marginTop: 8 }}>
            {t("hooks.trustedCount", { count: trustedWorkspaces.length })}
          </div>
        )}
      </div>

      {/* Execution log */}
      <div className="mcp-block" style={{ marginTop: 18 }}>
        <div className="mcp-block-head">
          <div>
            <h4>{t("hooks.logTitle")}</h4>
            <p>{t("hooks.logDesc")}</p>
          </div>
          <button type="button" className="btn sm" onClick={() => void loadHooks(selectedWs)}>
            <IconRefresh size={14} />
          </button>
        </div>
        {logs.length === 0 ? (
          <div style={{ fontSize: 12, color: "var(--color-secondary)" }}>{t("hooks.emptyLog")}</div>
        ) : (
          <div className="mcp-server-stack">
            {logs.map((entry, idx) => (
              <div key={`${entry.at}-${idx}`} className="settings-kv-row">
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                  <span className={`status-pill ${entry.ok ? "ok" : "error"}`}>
                    {entry.ok ? t("hooks.ok") : t("hooks.failed")}
                  </span>
                  <span className="status-pill">{entry.event}</span>
                  <code style={{ fontSize: 12 }}>{entry.command}</code>
                  {entry.error && <span style={{ fontSize: 11, color: "var(--color-error)" }}>{entry.error}</span>}
                </div>
                <span style={{ fontSize: 11, color: "var(--color-secondary)", whiteSpace: "nowrap" }}>
                  {formatTime(entry.at, resolveLocale(readLanguagePref()))}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
