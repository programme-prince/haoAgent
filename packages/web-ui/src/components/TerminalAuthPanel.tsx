import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  TerminalAccessAuditEntry,
  TerminalGrantRecord,
  TerminalPermissionSet,
} from "@haoagent/shared";
import { api } from "../api.js";
import type { Pane } from "../use-terminals.js";
import { IconClose, IconRefresh, IconShield } from "../icons.js";

export interface TerminalAuthBotItem {
  id: string;
  name: string;
}

const EMPTY_PERMS: TerminalPermissionSet = { read: false, write: false, execute: false };

function summarizePerms(p: TerminalPermissionSet, t: TFunction<"terminal">): string {
  const list: string[] = [];
  if (p.read) list.push(t("auth.permRead"));
  if (p.write) list.push(t("auth.permWrite"));
  if (p.execute) list.push(t("auth.permExecute"));
  return list.length > 0 ? list.join(" / ") : t("auth.permNone");
}

function decisionLabel(decision: TerminalAccessAuditEntry["decision"], t: TFunction<"terminal">): string {
  switch (decision) {
    case "allowed":
      return t("auth.decisions.allowed");
    case "approval_denied":
      return t("auth.decisions.approval_denied");
    case "blocked_cross_scope":
      return t("auth.decisions.blocked_cross_scope");
    case "blocked_takeover":
      return t("auth.decisions.blocked_takeover");
    default:
      return t("auth.decisions.denied");
  }
}

export function TerminalAuthPanel({
  target,
  channelBots,
  onGrantsChanged,
  dismiss,
}: {
  target: Pane;
  channelBots: TerminalAuthBotItem[];
  onGrantsChanged?: (terminalId: string, grants: TerminalGrantRecord[]) => void;
  dismiss: () => void;
}) {
  const { t } = useTranslation("terminal");
  const [grants, setGrants] = useState<TerminalGrantRecord[]>([]);
  const [audit, setAudit] = useState<TerminalAccessAuditEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, TerminalPermissionSet>>({});
  const [loading, setLoading] = useState(true);
  const [savingBotId, setSavingBotId] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api.getTerminalGrants(target.id);
      setGrants(res.grants);
      setAudit(res.audit);
      const nextDrafts: Record<string, TerminalPermissionSet> = {};
      for (const bot of channelBots) {
        const existing = res.grants.find((g) => g.botId === bot.id);
        nextDrafts[bot.id] = existing ? { ...existing.permissions } : { ...EMPTY_PERMS };
      }
      setDrafts(nextDrafts);
      onGrantsChanged?.(target.id, res.grants);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("auth.errors.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [target.id, channelBots, onGrantsChanged, t]);

  useEffect(() => {
    void load();
  }, [load]);

  function togglePerm(botId: string, key: keyof TerminalPermissionSet) {
    setDrafts((prev) => {
      const current = prev[botId] ?? { ...EMPTY_PERMS };
      return { ...prev, [botId]: { ...current, [key]: !current[key] } };
    });
  }

  async function saveBotGrant(botId: string) {
    const perms = drafts[botId] ?? EMPTY_PERMS;
    setSavingBotId(botId);
    setError("");
    try {
      const res = await api.setTerminalGrant(target.id, botId, perms);
      setGrants(res.grants);
      onGrantsChanged?.(target.id, res.grants);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("auth.errors.saveFailed"));
    } finally {
      setSavingBotId("");
    }
  }

  async function revokeBotGrant(botId: string) {
    setSavingBotId(botId);
    setError("");
    try {
      const res = await api.revokeTerminalGrant(target.id, botId);
      setGrants(res.grants);
      setDrafts((prev) => ({ ...prev, [botId]: { ...EMPTY_PERMS } }));
      onGrantsChanged?.(target.id, res.grants);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("auth.errors.revokeFailed"));
    } finally {
      setSavingBotId("");
    }
  }

  return (
    <div
      className="term-options term-auth-panel"
      role="dialog"
      aria-modal="true"
      aria-label={t("auth.title")}
    >
      <header>
        <strong className="term-agent-title">
          <IconShield size={15} />
          <span>{t("auth.title")}</span>
        </strong>
        <div className="term-agent-head-actions">
          <button
            type="button"
            className="icon-btn"
            title={t("auth.refreshAria")}
            aria-label={t("auth.refreshAria")}
            disabled={loading}
            onClick={() => void load()}
          >
            <IconRefresh size={14} />
          </button>
          <button type="button" className="icon-btn" title={t("actions.close")} aria-label={t("actions.close")} onClick={dismiss}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="term-agent-relation" role="note">
        <strong>{t("auth.noteTitle")}</strong>
        <span>
          {t("auth.noteBody", {
            title: target.title,
            pidPart: target.pid ? ` · PID ${target.pid}` : "",
            cwd: target.cwd,
          })}
        </span>
      </div>

      {target.status !== "running" && (
        <span role="alert">{t("auth.notRunningAlert")}</span>
      )}
      {error && <span role="alert">{error}</span>}

      <div className="term-auth-bots">
        {channelBots.length === 0 ? (
          <div className="term-agent-loading">{t("auth.emptyBots")}</div>
        ) : (
          channelBots.map((bot) => {
            const activeGrant = grants.find((g) => g.botId === bot.id);
            const draft = drafts[bot.id] ?? EMPTY_PERMS;
            const busy = savingBotId === bot.id;
            return (
              <div key={bot.id} className="term-auth-bot-card" data-bot-id={bot.id} data-granted={Boolean(activeGrant)}>
                <div className="term-agent-card-top">
                  <div className="term-agent-card-meta">
                    <strong>{bot.name}</strong>
                    <span className={`term-agent-pill ${activeGrant ? "ok" : "missing"}`}>
                      {activeGrant ? t("auth.grantedBadge", { perms: summarizePerms(activeGrant.permissions, t) }) : t("auth.deniedBadge")}
                    </span>
                  </div>
                  {activeGrant && (
                    <button
                      type="button"
                      className="btn danger term-auth-revoke-btn"
                      disabled={busy}
                      onClick={() => void revokeBotGrant(bot.id)}
                    >
                      {t("auth.revoke")}
                    </button>
                  )}
                </div>

                <div className="term-auth-checks">
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={t("auth.permReadAria", { name: bot.name })}
                      checked={draft.read}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "read")}
                    />
                    <span>{t("auth.permReadLabel")}</span>
                  </label>
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={t("auth.permWriteAria", { name: bot.name })}
                      checked={draft.write}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "write")}
                    />
                    <span>{t("auth.permWriteLabel")}</span>
                  </label>
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={t("auth.permExecuteAria", { name: bot.name })}
                      checked={draft.execute}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "execute")}
                    />
                    <span>{t("auth.permExecuteLabel")}</span>
                  </label>
                </div>

                <div className="term-auth-actions">
                  <button
                    type="button"
                    className="btn term-auth-save-btn"
                    disabled={busy || target.status !== "running"}
                    onClick={() => void saveBotGrant(bot.id)}
                  >
                    {busy ? t("auth.saving") : t("auth.apply")}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {audit.length > 0 && (
        <div className="term-auth-audit">
          <strong>{t("auth.auditTitle")}</strong>
          <div className="term-auth-audit-list">
            {audit.slice(-6).reverse().map((item) => (
              <div key={item.id} className="term-auth-audit-row" data-decision={item.decision}>
                <span className={`term-source-tag ${item.decision === "allowed" ? "structured" : "heuristic"}`}>
                  {decisionLabel(item.decision, t)}
                </span>
                <span className="term-auth-audit-text">
                  {item.botId} · {item.permission} · {item.reason}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
