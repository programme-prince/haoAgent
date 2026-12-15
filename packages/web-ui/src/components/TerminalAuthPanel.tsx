import { useCallback, useEffect, useState } from "react";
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

function summarizePerms(p: TerminalPermissionSet): string {
  const list: string[] = [];
  if (p.read) list.push("读取");
  if (p.write) list.push("写入");
  if (p.execute) list.push("执行");
  return list.length > 0 ? list.join(" / ") : "未授权";
}

function decisionLabel(decision: TerminalAccessAuditEntry["decision"]): string {
  switch (decision) {
    case "allowed":
      return "已放行";
    case "approval_denied":
      return "审批拒绝";
    case "blocked_cross_scope":
      return "拦截跨会话";
    case "blocked_takeover":
      return "接管拦截";
    default:
      return "已拒绝";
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
      setError(err instanceof Error ? err.message : "加载终端授权信息失败");
    } finally {
      setLoading(false);
    }
  }, [target.id, channelBots, onGrantsChanged]);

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
      setError(err instanceof Error ? err.message : "保存授权失败");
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
      setError(err instanceof Error ? err.message : "撤销授权失败");
    } finally {
      setSavingBotId("");
    }
  }

  return (
    <div
      className="term-options term-auth-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Bot 终端操作授权"
      onKeyDown={(e) => {
        if (e.key === "Escape") dismiss();
      }}
    >
      <header>
        <strong className="term-agent-title">
          <IconShield size={15} />
          <span>Bot 终端操作授权</span>
        </strong>
        <div className="term-agent-head-actions">
          <button
            type="button"
            className="icon-btn"
            title="刷新授权与审计记录"
            aria-label="刷新授权与审计记录"
            disabled={loading}
            onClick={() => void load()}
          >
            <IconRefresh size={14} />
          </button>
          <button type="button" className="icon-btn" title="关闭" aria-label="关闭" onClick={dismiss}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="term-agent-relation" role="note">
        <strong>默认禁止访问用户手动终端</strong>
        <span>
          目标：{target.title}
          {target.pid ? ` · PID ${target.pid}` : ""} · {target.cwd}。授权仅绑定当前终端与当前会话，关闭终端自动撤销，且严禁跨会话/跨工作区访问。
        </span>
      </div>

      {target.status !== "running" && (
        <span role="alert">当前终端未处于运行状态，无法新增授权。</span>
      )}
      {error && <span role="alert">{error}</span>}

      <div className="term-auth-bots">
        {channelBots.length === 0 ? (
          <div className="term-agent-loading">当前会话暂无可授权的 Bot。</div>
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
                      {activeGrant ? `已授权：${summarizePerms(activeGrant.permissions)}` : "默认禁止"}
                    </span>
                  </div>
                  {activeGrant && (
                    <button
                      type="button"
                      className="btn danger term-auth-revoke-btn"
                      disabled={busy}
                      onClick={() => void revokeBotGrant(bot.id)}
                    >
                      撤销授权
                    </button>
                  )}
                </div>

                <div className="term-auth-checks">
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={`${bot.name} 读取输出`}
                      checked={draft.read}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "read")}
                    />
                    <span>读取输出 (read)</span>
                  </label>
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={`${bot.name} 写入输入`}
                      checked={draft.write}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "write")}
                    />
                    <span>写入输入 (write)</span>
                  </label>
                  <label className="term-auth-check">
                    <input
                      type="checkbox"
                      aria-label={`${bot.name} 执行命令`}
                      checked={draft.execute}
                      disabled={busy || target.status !== "running"}
                      onChange={() => togglePerm(bot.id, "execute")}
                    />
                    <span>执行命令 (execute)</span>
                  </label>
                </div>

                <div className="term-auth-actions">
                  <button
                    type="button"
                    className="btn term-auth-save-btn"
                    disabled={busy || target.status !== "running"}
                    onClick={() => void saveBotGrant(bot.id)}
                  >
                    {busy ? "保存中…" : "应用权限"}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {audit.length > 0 && (
        <div className="term-auth-audit">
          <strong>近期访问记录</strong>
          <div className="term-auth-audit-list">
            {audit.slice(-6).reverse().map((item) => (
              <div key={item.id} className="term-auth-audit-row" data-decision={item.decision}>
                <span className={`term-source-tag ${item.decision === "allowed" ? "structured" : "heuristic"}`}>
                  {decisionLabel(item.decision)}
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
