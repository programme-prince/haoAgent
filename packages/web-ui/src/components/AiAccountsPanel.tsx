import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AiAccountLoginResult,
  AiAccountProvider,
  AiAccountQuotaSnapshot,
  AiAccountRecord,
  AiAccountsSnapshot,
  AiProviderAccountGroup,
  AiQuotaBucket,
  RuntimeHealthInfo,
} from "@haoagent/shared";
import { api, type RuntimeLoginMode } from "../api.js";
import { confirmDialog, promptDialog } from "../app-dialog.js";
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconClose,
  IconCopy,
  IconEdit,
  IconExternalLink,
  IconKey,
  IconPause,
  IconPlay,
  IconPlug,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTerminal,
  IconTrash,
  IconUser,
  RuntimeBrandIcon,
} from "../icons.js";
import "./ai-accounts.css";
import {
  accountPrimaryLabel,
  activeSummaryLabel,
  formatCompactTokens,
  formatRemainingPercent,
  formatResetTime,
  getActiveQuota,
  pickHeaderQuotaBuckets,
  providerHeaderStatusText,
  quotaTone,
  remainingPercent,
} from "./ai-account-shared.js";
import { CustomApiAccountModal } from "./CustomApiAccountModal.js";

interface AiAccountsPanelProps {
  runtimes: RuntimeHealthInfo[];
  onRefreshRuntimes: (forceRefresh?: boolean) => Promise<unknown>;
  onToast: (message: string) => void;
}

function formatCooldownRemaining(cooldownUntil: number | null): string | null {
  if (!cooldownUntil) return null;
  const diffMs = cooldownUntil - Date.now();
  if (diffMs <= 0) return null;
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins}m`;
}

function authStateBadge(state: AiAccountRecord["authState"]): { label: string; tone: "ok" | "warn" | "err" | "muted" } {
  switch (state) {
    case "authenticated":
      return { label: "已登录", tone: "ok" };
    case "configured":
      return { label: "已配置", tone: "ok" };
    case "expired":
      return { label: "凭证过期", tone: "err" };
    case "unauthenticated":
      return { label: "未登录", tone: "warn" };
    default:
      return { label: "未知", tone: "muted" };
  }
}

const QuotaDetailsStrip: React.FC<{ quota?: AiAccountQuotaSnapshot | null }> = ({ quota }) => {
  if (!quota) return null;
  if (quota.status !== "ok" || quota.buckets.length === 0) {
    if (!quota.error) return null;
    return <div className="ai-quota-note">{quota.error}</div>;
  }
  return (
    <div className="ai-quota-grid">
      {quota.buckets.map((bucket) => {
        const tone = quotaTone(bucket.usedPercent);
        const resetLabel = formatResetTime(bucket.resetsAt);
        return (
          <div key={bucket.id} className="ai-quota-item">
            <div className="ai-quota-item-head">
              <span className="ai-quota-label">{bucket.label}</span>
              <span className="ai-quota-values">
                剩余 {formatRemainingPercent(bucket)}%
              </span>
            </div>
            <div className="ai-quota-track" aria-label={`${bucket.label} 剩余 ${formatRemainingPercent(bucket)}%`}>
              <div
                className={`ai-quota-fill ${tone}`}
                style={{ width: `${remainingPercent(bucket)}%` }}
              />
            </div>
            {resetLabel && <div className="ai-quota-reset">{resetLabel}</div>}
          </div>
        );
      })}
    </div>
  );
};

export const AiAccountsPanel: React.FC<AiAccountsPanelProps> = ({
  runtimes,
  onRefreshRuntimes,
  onToast,
}) => {
  const [snapshot, setSnapshot] = useState<AiAccountsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState<Partial<Record<AiAccountProvider, boolean>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loginFlows, setLoginFlows] = useState<Partial<Record<AiAccountProvider, AiAccountLoginResult>>>({});
  const [customApiModal, setCustomApiModal] = useState<{
    provider: AiAccountProvider;
    displayName: string;
    account?: AiAccountRecord | null;
  } | null>(null);
  const pollTimersRef = useRef<Partial<Record<AiAccountProvider, number>>>({});

  const runtimeMap = useMemo(
    () => new Map(runtimes.map((r) => [r.type, r])),
    [runtimes]
  );

  const loadSnapshot = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true);
    try {
      const data = await api.getAiAccounts();
      setSnapshot(data);
    } catch (err) {
      if (!silent) {
        onToast(`读取 AI 账户失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [onToast]);

  const handleRefreshProviderQuota = useCallback(
    async (provider: AiAccountProvider, force = true) => {
      setQuotaLoading((prev) => ({ ...prev, [provider]: true }));
      try {
        const data = await api.refreshProviderQuota(provider, { force });
        setSnapshot(data);
        if (force) onToast("已刷新额度信息");
      } catch (err) {
        if (force) {
          onToast(`刷新额度失败：${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        setQuotaLoading((prev) => ({ ...prev, [provider]: false }));
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadSnapshot(true).then(() => {
      // Gently fetch/hydrate cached quotas on open (honors 2-min backend TTL)
      void api
        .refreshAllAiAccountsQuota(false)
        .then((data) => setSnapshot(data))
        .catch(() => {});
    });
    const onExternalUpdate = () => {
      void loadSnapshot(true);
    };
    window.addEventListener("haoagent:accounts-updated", onExternalUpdate);
    return () => {
      window.removeEventListener("haoagent:accounts-updated", onExternalUpdate);
      for (const id of Object.values(pollTimersRef.current)) {
        if (id) window.clearInterval(id);
      }
      pollTimersRef.current = {};
    };
  }, [loadSnapshot]);

  const stopPolling = useCallback((provider: AiAccountProvider) => {
    const timer = pollTimersRef.current[provider];
    if (timer) {
      window.clearInterval(timer);
      delete pollTimersRef.current[provider];
    }
  }, []);

  const startPolling = useCallback(
    (provider: AiAccountProvider) => {
      stopPolling(provider);
      const timer = window.setInterval(async () => {
        try {
          const { login } = await api.getAiAccountLoginStatus(provider);
          if (!login) {
            stopPolling(provider);
            return;
          }
          setLoginFlows((prev) => ({ ...prev, [provider]: login }));
          if (login.status === "success" || login.status === "failed" || login.status === "cancelled") {
            stopPolling(provider);
            await loadSnapshot(true);
            if (login.status === "success") {
              await onRefreshRuntimes(true);
              onToast("新账号授权登录成功，已自动设为当前使用账号");
            }
          }
        } catch {
          // ignore transient poll error
        }
      }, 1800);
      pollTimersRef.current[provider] = timer;
    },
    [loadSnapshot, onRefreshRuntimes, onToast, stopPolling]
  );

  const handleToggleAutoSwitch = async () => {
    if (!snapshot) return;
    const next = !snapshot.autoSwitchEnabled;
    setBusyKey("settings:autoSwitch");
    try {
      const updated = await api.updateAiAccountsSettings({ autoSwitchEnabled: next });
      setSnapshot(updated);
      onToast(next ? "已开启自动切换账户（达到用量上限时自动故障转移）" : "已关闭自动切换账户");
    } catch (err) {
      onToast(`更新设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleCodexHistory = async () => {
    if (!snapshot) return;
    const next = !snapshot.shareCodexHistory;
    setBusyKey("settings:shareCodexHistory");
    try {
      const updated = await api.updateAiAccountsSettings({ shareCodexHistory: next });
      setSnapshot(updated);
      onToast(next ? "已开启 Codex 多账号共享对话历史" : "已关闭 Codex 历史共享（各账号独立历史）");
    } catch (err) {
      onToast(`更新设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleStartLogin = async (
    provider: AiAccountProvider,
    options?: { accountId?: string; mode?: RuntimeLoginMode }
  ) => {
    setExpanded((prev) => ({ ...prev, [provider]: true }));
    setBusyKey(`login:${provider}:${options?.accountId ?? "new"}`);
    try {
      const result = await api.startAiAccountLogin(provider, options);
      setLoginFlows((prev) => ({ ...prev, [provider]: result }));
      if (result.status === "waiting" && result.mode !== "terminal") {
        startPolling(provider);
      } else if (result.status === "success") {
        await loadSnapshot(true);
        await onRefreshRuntimes(true);
        onToast("账号授权登录已完成");
      } else if (result.mode === "terminal") {
        onToast(result.message);
      }
    } catch (err) {
      onToast(`启动账号登录失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancelLogin = async (provider: AiAccountProvider) => {
    stopPolling(provider);
    try {
      await api.cancelAiAccountLogin(provider);
      setLoginFlows((prev) => {
        const next = { ...prev };
        delete next[provider];
        return next;
      });
      await loadSnapshot(true);
    } catch (err) {
      onToast(`取消登录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportCurrent = async (provider: AiAccountProvider) => {
    setBusyKey(`import:${provider}`);
    try {
      const { account, snapshot: nextSnapshot } = await api.importCurrentAiAccount(provider);
      setSnapshot(nextSnapshot);
      await onRefreshRuntimes(true);
      onToast(
        provider === "antigravity"
          ? `已保存当前 Antigravity 账户：${accountPrimaryLabel(account)}`
          : `已将当前系统账号导入为托管账户：${accountPrimaryLabel(account)}`
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSelectAccount = async (provider: AiAccountProvider, accountId: string | null) => {
    setBusyKey(`select:${provider}:${accountId ?? "system"}`);
    try {
      const nextSnapshot = await api.selectAiAccount(provider, accountId);
      setSnapshot(nextSnapshot);
      await onRefreshRuntimes(true);
      const group = nextSnapshot.providers.find((p) => p.provider === provider);
      const label = accountId
        ? group?.accounts.find((a) => a.id === accountId)
          ? accountPrimaryLabel(group.accounts.find((a) => a.id === accountId)!)
          : accountId
        : "系统默认";
      onToast(`已将 ${group?.displayName ?? provider} 切换至「${label}」`);
    } catch (err) {
      onToast(`切换账号失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleTestCustomApiAccount = async (
    provider: AiAccountProvider,
    account: AiAccountRecord
  ) => {
    setBusyKey(`test:${account.id}`);
    try {
      const res = await api.testCustomApiConnection(provider, { accountId: account.id });
      const label = accountPrimaryLabel(account);
      onToast(res.ok ? `「${label}」${res.message}` : `「${label}」${res.message}`);
    } catch (err) {
      onToast(`测试连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRenameAccount = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    const nextName = await promptDialog(
      `为账号「${account.email || account.id}」设置别名（留空则恢复显示邮箱）`,
      account.displayName ?? "",
      { title: "重命名 AI 账户", confirmLabel: "保存" }
    );
    if (nextName === null) return;
    setBusyKey(`rename:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.updateAiAccount(provider, account.id, {
        displayName: nextName.trim() || null,
      });
      setSnapshot(nextSnapshot);
      onToast("已更新账号名称");
    } catch (err) {
      onToast(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleTogglePause = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    setBusyKey(`pause:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.updateAiAccount(provider, account.id, {
        paused: !account.paused,
      });
      setSnapshot(nextSnapshot);
      onToast(account.paused ? "已恢复该账号参与自动切换" : "已暂停该账号（自动切换时将跳过）");
    } catch (err) {
      onToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleClearCooldown = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    setBusyKey(`cooldown:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.updateAiAccount(provider, account.id, {
        clearCooldown: true,
      });
      setSnapshot(nextSnapshot);
      onToast("已解除该账号的冷却状态");
    } catch (err) {
      onToast(`解除冷却失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleMoveAccount = async (
    provider: AiAccountProvider,
    accounts: AiAccountRecord[],
    index: number,
    direction: -1 | 1
  ) => {
    const target = index + direction;
    if (target < 0 || target >= accounts.length) return;
    const ids = accounts.map((a) => a.id);
    const [item] = ids.splice(index, 1);
    ids.splice(target, 0, item);
    setBusyKey(`reorder:${provider}`);
    try {
      const nextSnapshot = await api.reorderAiAccounts(provider, ids);
      setSnapshot(nextSnapshot);
    } catch (err) {
      onToast(`调整优先级失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveAccount = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    const ok = await confirmDialog(
      `确定移除托管账号「${accountPrimaryLabel(account)}」吗？\n${
        provider === "antigravity"
          ? "这仅会从 haoAgent 凭据库中删除该快照，不会影响 Google 账号本身。"
          : "这会删除该账号在 haoAgent 内的独立登录目录与本地凭证。"
      }`,
      { title: "移除 AI 账户", confirmLabel: "移除", danger: true }
    );
    if (!ok) return;
    setBusyKey(`remove:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.removeAiAccount(provider, account.id);
      setSnapshot(nextSnapshot);
      await onRefreshRuntimes(true);
      onToast(`已移除账号「${accountPrimaryLabel(account)}」`);
    } catch (err) {
      onToast(`移除账号失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`已复制${label}`);
    } catch {
      onToast(`复制${label}失败`);
    }
  };

  const filteredProviders = useMemo(() => {
    if (!snapshot) return [];
    const q = searchQuery.trim().toLowerCase();
    if (!q) return snapshot.providers;
    return snapshot.providers.filter((group) => {
      if (group.displayName.toLowerCase().includes(q) || group.provider.toLowerCase().includes(q)) {
        return true;
      }
      if (group.systemDefaultStatus?.email?.toLowerCase().includes(q)) return true;
      if (group.currentNativeAccount?.email?.toLowerCase().includes(q)) return true;
      return group.accounts.some(
        (acc) =>
          acc.displayName?.toLowerCase().includes(q) ||
          acc.email?.toLowerCase().includes(q) ||
          acc.planLabel?.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, snapshot]);

  return (
    <div className="settings-section ai-accounts-panel">
      <div className="settings-section-head">
        <div>
          <h3>AI 账户</h3>
          <p>
            同时登录多个 OpenAI Codex、Claude Code、Antigravity (Google/Gemini) 或 OpenCode 账号，支持随时一键切换与达到限额时自动切换。
          </p>
        </div>
      </div>

      {/* Top controls matching Orca's clean cards */}
      <div className="ai-accounts-top-grid">
        <div className="ai-accounts-toggle-card">
          <div className="ai-accounts-toggle-meta">
            <div className="ai-accounts-toggle-title-row">
              <span className="ai-accounts-toggle-title">自动切换账户</span>
              <span className="ai-accounts-beta-pill">测试版</span>
            </div>
            <p className="ai-accounts-toggle-desc">
              默认关闭。开启后，仅当回合遇到用量上限/速率限制时，将当前账号标记为冷却并按优先级切换至下一个可用账户。建议仅用于个人多订阅或工作/个人账号正常切换，请勿用于高频自动化刷额度。
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${snapshot?.autoSwitchEnabled ? "on" : ""}`}
            disabled={loading || busyKey === "settings:autoSwitch"}
            onClick={() => void handleToggleAutoSwitch()}
            aria-label="自动切换账户"
          >
            <span className="switch-knob" />
          </button>
        </div>

        <div className="ai-accounts-toggle-card">
          <div className="ai-accounts-toggle-meta">
            <div className="ai-accounts-toggle-title-row">
              <span className="ai-accounts-toggle-title">Codex 多账号共享对话历史</span>
            </div>
            <p className="ai-accounts-toggle-desc">
              开启后，托管 Codex 账号将链接到系统 ~/.codex 的 sessions 目录，切换账号后仍可延续历史会话与技能配置。
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${snapshot?.shareCodexHistory !== false ? "on" : ""}`}
            disabled={loading || busyKey === "settings:shareCodexHistory"}
            onClick={() => void handleToggleCodexHistory()}
            aria-label="Codex 多账号共享对话历史"
          >
            <span className="switch-knob" />
          </button>
        </div>
      </div>

      {/* Search & Refresh bar */}
      <div className="ai-accounts-toolbar">
        <div className="ai-accounts-search-wrap">
          <span className="ai-accounts-search-icon">
            <IconSearch size={14} />
          </span>
          <input
            type="text"
            className="input ai-accounts-search-input"
            placeholder="搜索所有提供商和账户…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
        <button
          type="button"
          className="btn sm"
          disabled={refreshing}
          onClick={async () => {
            setRefreshing(true);
            try {
              const [data] = await Promise.all([
                api.refreshAllAiAccountsQuota(true),
                onRefreshRuntimes(true),
              ]);
              setSnapshot(data);
              onToast("已刷新所有 AI 账户状态与额度");
            } catch (err) {
              onToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <IconRefresh size={13} /> {refreshing ? "刷新中..." : "刷新状态与额度"}
        </button>
      </div>

      {/* Provider accordions */}
      {loading && !snapshot ? (
        <div className="settings-card subtle">
          <p className="settings-card-desc">正在读取本机 AI 账户状态…</p>
        </div>
      ) : (
        <div className="ai-accounts-provider-stack">
          {filteredProviders.map((group) => {
            const isOpen = Boolean(expanded[group.provider]) || searchQuery.trim().length > 0;
            const rtHealth = runtimeMap.get(group.provider);
            const cliAvailable = rtHealth?.available ?? true;
            const usageText = formatCompactTokens(group.todayTokens);
            const activeLogin = loginFlows[group.provider];
            const isSystemDefaultActive =
              group.isolationMode === "env-home" && group.activeAccountId === null;
            const activeQuota = getActiveQuota(group);
            const headerQuotaBuckets = pickHeaderQuotaBuckets(activeQuota);
            const isProviderQuotaLoading = Boolean(quotaLoading[group.provider]);
            const supportsQuota = group.provider !== "opencode";

            return (
              <div
                key={group.provider}
                className={`ai-provider-card ${isOpen ? "expanded" : ""}`}
              >
                <div
                  className="ai-provider-header"
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    setExpanded((prev) => ({ ...prev, [group.provider]: !prev[group.provider] }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setExpanded((prev) => ({ ...prev, [group.provider]: !prev[group.provider] }));
                    }
                  }}
                >
                  <div className="ai-provider-header-left">
                    <span className="ai-provider-icon-wrap">
                      <RuntimeBrandIcon type={group.provider} size={16} />
                    </span>
                    <span className="ai-provider-name">{group.displayName}</span>
                    <span className="ai-provider-count" title="已保存的托管账号数">
                      <IconUser size={12} />
                      {group.accounts.length}
                    </span>
                    <span className="ai-provider-active-summary">
                      {activeSummaryLabel(group)}
                    </span>
                  </div>

                  <div
                    className="ai-provider-header-right"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {headerQuotaBuckets.length > 0 ? (
                      <div className="ai-header-quota-stack" title="当前激活账号的周期剩余额度">
                        {headerQuotaBuckets.map((b) => (
                          <div key={b.id} className="ai-header-quota-row">
                            <span className="ai-header-quota-label">{b.label}</span>
                            <span className="ai-header-quota-bar">
                              <span
                                className={`ai-quota-fill ${quotaTone(b.usedPercent)}`}
                                style={{ width: `${remainingPercent(b)}%` }}
                              />
                            </span>
                            <span className="ai-header-quota-pct">剩余 {formatRemainingPercent(b)}%</span>
                          </div>
                        ))}
                      </div>
                    ) : (() => {
                      const st = providerHeaderStatusText(group);
                      return (
                        <span className={`ai-provider-usage-tag ${usageText || !st.muted ? "" : "muted"}`}>
                          {usageText || st.text}
                        </span>
                      );
                    })()}

                    {supportsQuota && (
                      <button
                        type="button"
                        className="icon-btn ai-provider-icon-btn"
                        title={`刷新 ${group.displayName} 额度`}
                        disabled={isProviderQuotaLoading}
                        onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                      >
                        <IconRefresh size={13} />
                      </button>
                    )}

                    <button
                      type="button"
                      className="icon-btn ai-provider-icon-btn"
                      title={`添加 ${group.displayName} 账号`}
                      disabled={Boolean(busyKey)}
                      onClick={() =>
                        void handleStartLogin(
                          group.provider,
                          group.provider === "opencode" ? { mode: "terminal" } : undefined
                        )
                      }
                    >
                      <IconPlus size={14} />
                    </button>

                    <button
                      type="button"
                      className="icon-btn ai-provider-icon-btn"
                      aria-label={isOpen ? "收起" : "展开"}
                      onClick={() =>
                        setExpanded((prev) => ({ ...prev, [group.provider]: !prev[group.provider] }))
                      }
                    >
                      {isOpen ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="ai-provider-body">
                    <p className="ai-provider-subtitle">{group.subtitle}</p>

                    {!cliAvailable && (
                      <div className="ai-account-cli-missing">
                        <span>
                          此主机上尚未检测到 {group.displayName} CLI，可在「设置 → 智能体 CLI」中一键安装。
                        </span>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void onRefreshRuntimes(true)}
                        >
                          再次检查
                        </button>
                      </div>
                    )}

                    {/* Antigravity live host credential notice (only show when unsigned or not yet saved) */}
                    {group.isolationMode === "native-vault" &&
                      (!group.currentNativeAccount || !group.currentNativeAccount.matchedAccountId) && (
                        <div className="ai-account-native-card">
                          <div className="ai-account-native-banner">
                            <div className="ai-account-native-text">
                              {group.currentNativeAccount ? (
                                <>
                                  <strong>本机当前 agy 登录：</strong>
                                  {group.currentNativeAccount.email || "Google 账号"}
                                  {group.currentNativeAccount.tierLabel
                                    ? ` · ${group.currentNativeAccount.tierLabel}`
                                    : ""}
                                  （尚未保存到多账号列表）
                                </>
                              ) : (
                                <>
                                  尚未检测到本机 agy 登录凭证。要添加账户，请点击下方「启动 agy 登录新账户」或在 agy 中运行{" "}
                                  <code>/logout</code> 重新登录后点击「保存当前登录」。
                                </>
                              )}
                            </div>
                            <button
                              type="button"
                              className="btn sm"
                              disabled={busyKey === "import:antigravity"}
                              onClick={() => void handleImportCurrent("antigravity")}
                            >
                              <IconKey size={13} />{" "}
                              {busyKey === "import:antigravity" ? "保存中..." : "保存当前登录"}
                            </button>
                          </div>
                          {group.currentNativeAccount && (
                            <QuotaDetailsStrip quota={group.currentNativeAccount.quota} />
                          )}
                        </div>
                      )}

                    {/* Active login progress card */}
                    {activeLogin && (
                      <div className="ai-account-login-box">
                        <div className="ai-account-login-head">
                          <span className="ai-account-login-title">
                            {activeLogin.status === "success"
                              ? "账号授权登录成功"
                              : activeLogin.status === "failed"
                                ? "账号登录未完成"
                                : "正在等待新账号完成授权…"}
                          </span>
                          <button
                            type="button"
                            className="icon-btn"
                            title="关闭/取消登录"
                            onClick={() => void handleCancelLogin(group.provider)}
                          >
                            <IconClose size={13} />
                          </button>
                        </div>
                        <p className="ai-account-login-msg">{activeLogin.message}</p>

                        {activeLogin.mode === "terminal" && activeLogin.command && (
                          <div className="ai-account-cmd-box">
                            <code className="ai-account-cmd-code">{activeLogin.command}</code>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => void copyText(activeLogin.command, "登录命令")}
                            >
                              <IconCopy size={12} /> 复制命令
                            </button>
                          </div>
                        )}

                        {activeLogin.userCode && (
                          <div className="ai-account-device-code">
                            <span>{activeLogin.userCode}</span>
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() => void copyText(activeLogin.userCode!, "设备验证码")}
                            >
                              <IconCopy size={12} /> 复制
                            </button>
                          </div>
                        )}

                        <div className="ai-account-login-actions">
                          {activeLogin.loginUrl && (
                            <>
                              <a
                                href={activeLogin.loginUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="btn primary sm"
                              >
                                <IconExternalLink size={12} /> 打开浏览器登录
                              </a>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => void copyText(activeLogin.loginUrl!, "登录链接")}
                              >
                                <IconCopy size={12} /> 复制链接
                              </button>
                            </>
                          )}
                          {activeLogin.mode === "terminal" && group.isolationMode === "env-home" && (
                            <button
                              type="button"
                              className="btn primary sm"
                              onClick={async () => {
                                await Promise.all([loadSnapshot(false), onRefreshRuntimes(true)]);
                                setLoginFlows((prev) => {
                                  const next = { ...prev };
                                  delete next[group.provider];
                                  return next;
                                });
                                onToast("已刷新账号登录状态");
                              }}
                            >
                              <IconCheck size={12} /> 已完成登录，刷新状态
                            </button>
                          )}
                          {group.isolationMode === "native-vault" && (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => void handleImportCurrent("antigravity")}
                            >
                              <IconCheck size={12} /> 登录完成后保存
                            </button>
                          )}
                          {activeLogin.status === "waiting" && (
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() => void handleCancelLogin(group.provider)}
                            >
                              取消
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Account rows */}
                    <div className="ai-account-list">
                      {/* System default row for env-isolated providers */}
                      {group.isolationMode === "env-home" && (
                        <div className={`ai-account-row ${isSystemDefaultActive ? "active" : ""}`}>
                          <div className="ai-account-row-top">
                            <div className="ai-account-main">
                              <div className="ai-account-title-row">
                                <span className="ai-account-title">系统默认</span>
                                {isSystemDefaultActive && (
                                  <span className="ai-account-badge current">当前使用</span>
                                )}
                                {group.systemDefaultStatus?.planLabel && (
                                  <span className="ai-account-badge plan">
                                    {group.systemDefaultStatus.planLabel}
                                  </span>
                                )}
                                {group.systemDefaultStatus && (
                                  <span
                                    className={`ai-account-badge ${
                                      authStateBadge(group.systemDefaultStatus.authState).tone
                                    }`}
                                  >
                                    {authStateBadge(group.systemDefaultStatus.authState).label}
                                  </span>
                                )}
                              </div>
                              <div className="ai-account-sub">
                                <span>
                                  {group.systemDefaultStatus?.email ||
                                    group.systemDefaultStatus?.detail ||
                                    "使用本机默认 CLI 配置文件"}
                                </span>
                              </div>
                            </div>
                            <div className="ai-account-actions">
                              {!isSystemDefaultActive && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleSelectAccount(group.provider, null)}
                                >
                                  切换使用
                                </button>
                              )}
                              {group.provider === "opencode" &&
                                group.systemDefaultStatus?.authState === "configured" && (
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busyKey === `import:${group.provider}`}
                                    title="将系统默认 API Key 配置复制为一个独立的托管配置"
                                    onClick={() => void handleImportCurrent(group.provider)}
                                  >
                                    导入为托管配置
                                  </button>
                                )}
                            </div>
                          </div>
                          <QuotaDetailsStrip quota={group.systemDefaultStatus?.quota} />
                        </div>
                      )}

                      {/* Managed accounts */}
                      {group.accounts.map((account, idx) => {
                        const isActive = group.activeAccountId === account.id;
                        const badge = authStateBadge(account.authState);
                        const cooldownText = formatCooldownRemaining(account.cooldownUntil);
                        const title = accountPrimaryLabel(account);
                        const showSubEmail = Boolean(account.displayName && account.email);
                        const isCustomApi = account.accountKind === "custom-api";
                        const redundantDetail = Boolean(
                          account.email &&
                            account.authDetail &&
                            account.authDetail.includes(account.email)
                        );
                        const subDetail =
                          !showSubEmail && !redundantDetail ? account.authDetail : null;
                        const keyMask = isCustomApi ? account.customApi?.apiKeyMask : null;
                        const hasSubLine = Boolean(
                          showSubEmail || subDetail || keyMask || group.accounts.length > 1
                        );

                        return (
                          <div
                            key={account.id}
                            className={`ai-account-row ${isActive ? "active" : ""} ${
                              account.paused ? "paused" : ""
                            }`}
                          >
                            <div className="ai-account-row-top">
                              <div className="ai-account-main">
                                <div className="ai-account-title-row">
                                  <span className="ai-account-title" title={title}>
                                    {title}
                                  </span>
                                  {isActive && (
                                    <span className="ai-account-badge current">当前使用</span>
                                  )}
                                  {account.planLabel && (
                                    <span className="ai-account-badge plan">{account.planLabel}</span>
                                  )}
                                  <span className={`ai-account-badge ${badge.tone}`}>
                                    {badge.label}
                                  </span>
                                  {account.paused && (
                                    <span className="ai-account-badge muted">已暂停自动切换</span>
                                  )}
                                  {cooldownText && (
                                    <span
                                      className="ai-account-badge warn"
                                      title={account.cooldownReason || "已达用量上限冷却中"}
                                    >
                                      冷却中 · 约 {cooldownText}
                                    </span>
                                  )}
                                </div>
                                {hasSubLine && (
                                  <div className="ai-account-sub">
                                    {showSubEmail && <span>{account.email}</span>}
                                    {subDetail && <span>{subDetail}</span>}
                                    {keyMask && <span className="mono">{keyMask}</span>}
                                    {group.accounts.length > 1 && <span>优先级 #{idx + 1}</span>}
                                  </div>
                                )}
                              </div>

                              <div className="ai-account-actions">
                                {!isActive && (
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={Boolean(busyKey)}
                                    onClick={() => void handleSelectAccount(group.provider, account.id)}
                                  >
                                    切换使用
                                  </button>
                                )}
                                {cooldownText && (
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busyKey === `cooldown:${account.id}`}
                                    onClick={() => void handleClearCooldown(group.provider, account)}
                                  >
                                    解除冷却
                                  </button>
                                )}
                                {isCustomApi ? (
                                  <>
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title="测试第三方 API 连通性与鉴权"
                                      onClick={() =>
                                        void handleTestCustomApiAccount(group.provider, account)
                                      }
                                    >
                                      {busyKey === `test:${account.id}` ? "测试中…" : "测试连接"}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title="编辑第三方 API 配置"
                                      onClick={() =>
                                        setCustomApiModal({
                                          provider: group.provider,
                                          displayName: group.displayName,
                                          account,
                                        })
                                      }
                                    >
                                      编辑
                                    </button>
                                  </>
                                ) : (
                                  group.isolationMode === "env-home" && (
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title="重新登录或刷新此账号的凭证"
                                      onClick={() =>
                                        void handleStartLogin(group.provider, {
                                          accountId: account.id,
                                          mode: group.provider === "opencode" ? "terminal" : undefined,
                                        })
                                      }
                                    >
                                      重新登录
                                    </button>
                                  )
                                )}
                                {group.accounts.length > 1 && (
                                  <>
                                    <button
                                      type="button"
                                      className="icon-btn ai-provider-icon-btn"
                                      title="提高自动切换优先级"
                                      disabled={idx === 0 || Boolean(busyKey)}
                                      onClick={() =>
                                        void handleMoveAccount(group.provider, group.accounts, idx, -1)
                                      }
                                    >
                                      <IconArrowUp size={13} />
                                    </button>
                                    <button
                                      type="button"
                                      className="icon-btn ai-provider-icon-btn"
                                      title="降低自动切换优先级"
                                      disabled={idx === group.accounts.length - 1 || Boolean(busyKey)}
                                      onClick={() =>
                                        void handleMoveAccount(group.provider, group.accounts, idx, 1)
                                      }
                                    >
                                      <IconArrowDown size={13} />
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  className="icon-btn ai-provider-icon-btn"
                                  title="重命名别名"
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleRenameAccount(group.provider, account)}
                                >
                                  <IconEdit size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn ai-provider-icon-btn"
                                  title={account.paused ? "恢复参与自动切换" : "暂停参与自动切换"}
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleTogglePause(group.provider, account)}
                                >
                                  {account.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn ai-provider-icon-btn danger"
                                  title="移除此账号"
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleRemoveAccount(group.provider, account)}
                                >
                                  <IconTrash size={13} />
                                </button>
                              </div>
                            </div>
                            {!isCustomApi && <QuotaDetailsStrip quota={account.quota} />}
                          </div>
                        );
                      })}
                    </div>

                    {/* Footer quick actions */}
                    <div className="ai-account-footer-actions">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void handleStartLogin(
                            group.provider,
                            group.provider === "opencode" ? { mode: "terminal" } : undefined
                          )
                        }
                      >
                        <IconPlus size={13} />{" "}
                        {group.isolationMode === "native-vault"
                          ? "启动 agy 登录新账户"
                          : "添加新账号"}
                      </button>

                      {group.supportsCustomApi && (
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            setCustomApiModal({
                              provider: group.provider,
                              displayName: group.displayName,
                              account: null,
                            })
                          }
                        >
                          <IconPlug size={13} /> 接入第三方 API
                        </button>
                      )}

                      {group.supportsDeviceLogin && (
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void handleStartLogin(group.provider, { mode: "device" })
                          }
                        >
                          <IconKey size={13} /> 设备码登录
                        </button>
                      )}

                      {group.supportsTerminalLogin && group.provider !== "opencode" && (
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={Boolean(busyKey)}
                          onClick={() =>
                            void handleStartLogin(group.provider, { mode: "terminal" })
                          }
                        >
                          <IconTerminal size={13} /> 在终端登录
                        </button>
                      )}

                      {supportsQuota && (
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={isProviderQuotaLoading}
                          onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                        >
                          <IconRefresh size={13} /> {isProviderQuotaLoading ? "查询额度中..." : "刷新额度"}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {customApiModal && (
        <CustomApiAccountModal
          provider={customApiModal.provider}
          providerDisplayName={customApiModal.displayName}
          account={customApiModal.account}
          onClose={() => setCustomApiModal(null)}
          onSaved={(nextSnapshot, savedAccount, isEdit) => {
            setSnapshot(nextSnapshot);
            setExpanded((prev) => ({ ...prev, [customApiModal.provider]: true }));
            setCustomApiModal(null);
            void onRefreshRuntimes(true);
            onToast(
              isEdit
                ? `已更新第三方 API 账户「${accountPrimaryLabel(savedAccount)}」`
                : `已接入第三方 API 账户「${accountPrimaryLabel(savedAccount)}」`
            );
          }}
        />
      )}
    </div>
  );
};
