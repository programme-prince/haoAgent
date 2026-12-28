import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AiAccountLoginResult,
  AiAccountProvider,
  AiAccountQuotaSnapshot,
  AiAccountRecord,
  AiAccountsSnapshot,
  AiMagpieRoute,
  AiProviderAccountGroup,
  AiQuotaBucket,
  CcSwitchProviderSummary,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import { api, type RuntimeLoginMode } from "../api.js";
import { confirmDialog, promptDialog } from "../app-dialog.js";
import { CcSwitchImportDialog } from "./CcSwitchImportDialog.js";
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
  formatQuotaAmount,
  formatRemainingPercent,
  formatResetTime,
  getActiveQuota,
  isAmountBucket,
  pickHeaderQuotaBuckets,
  providerHeaderStatusText,
  quotaBucketLabel,
  quotaTone,
  remainingPercent,
} from "./ai-account-shared.js";
import { CustomApiAccountModal } from "./CustomApiAccountModal.js";
import { QuotaRing } from "./QuotaRing.js";
import {
  localizeAuthDetail,
  localizeCodedText,
  localizePlanLabel,
  localizeProviderSubtitle,
} from "../i18n/daemon-compat.js";

interface AiAccountsPanelProps {
  runtimes: RuntimeHealthInfo[];
  onRefreshRuntimes: (forceRefresh?: boolean, types?: RuntimeType[]) => Promise<unknown>;
  onToast: (message: string) => void;
}

function MagpieRouteSummary({ route }: { route: AiMagpieRoute }) {
  const { t, i18n } = useTranslation("accounts");
  return (
    <div className="ai-account-sub">
      <span>{t("panel.magpie.gateway", { endpoint: route.gatewayOrigin })}</span>
      {route.route && <span>{t("panel.magpie.route", { route: route.route })}</span>}
      {route.upstreams.length > 0 && (
        <span>{t("panel.magpie.upstreams", {
          upstreams: new Intl.ListFormat(i18n.resolvedLanguage, { style: "short" }).format(route.upstreams),
        })}</span>
      )}
      {route.route?.startsWith("group/") && route.upstreams.length === 0 && <span>{t("panel.magpie.unresolved")}</span>}
    </div>
  );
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

function authStateBadge(
  state: AiAccountRecord["authState"],
  t: (key: string) => string
): { label: string; tone: "ok" | "warn" | "err" | "muted" } {
  switch (state) {
    case "authenticated":
      return { label: t("panel.authBadge.authenticated"), tone: "ok" };
    case "configured":
      return { label: t("panel.authBadge.configured"), tone: "ok" };
    case "expired":
      return { label: t("panel.authBadge.expired"), tone: "err" };
    case "unauthenticated":
      return { label: t("panel.authBadge.unauthenticated"), tone: "warn" };
    default:
      return { label: t("panel.authBadge.unknown"), tone: "muted" };
  }
}

const QuotaDetailsStrip: React.FC<{ quota?: AiAccountQuotaSnapshot | null }> = ({ quota }) => {
  const { t } = useTranslation("accounts");
  if (!quota) return null;
  if (quota.status !== "ok" || quota.buckets.length === 0) {
    if (!quota.error) return null;
    return <div className="ai-quota-note">{quota.error}</div>;
  }
  return (
    <div className="ai-quota-grid">
      {quota.buckets.map((bucket) => {
        const label = quotaBucketLabel(bucket);
        if (isAmountBucket(bucket)) {
          return (
            <div key={bucket.id} className="ai-quota-item ai-quota-item-amount">
              <div className="ai-quota-item-head">
                <span className="ai-quota-label">{label}</span>
                <span className="ai-quota-values">{formatQuotaAmount(bucket)}</span>
              </div>
            </div>
          );
        }
        const tone = quotaTone(bucket.usedPercent);
        const resetLabel = formatResetTime(bucket.resetsAt);
        const pct = formatRemainingPercent(bucket);
        return (
          <div key={bucket.id} className="ai-quota-item">
            <div className="ai-quota-item-head">
              <span className="ai-quota-label">{label}</span>
              <span className="ai-quota-values">
                {t("panel.quota.remaining", { percent: pct })}
              </span>
            </div>
            <div className="ai-quota-track" aria-label={t("panel.quota.trackAria", { label, percent: pct })}>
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
  const { t } = useTranslation("accounts");
  const [snapshot, setSnapshotState] = useState<AiAccountsSnapshot | null>(null);
  const setSnapshot = useCallback((next: AiAccountsSnapshot) => {
    setSnapshotState((current) => !current || next.updatedAt >= current.updatedAt ? next : current);
  }, []);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState<Partial<Record<AiAccountProvider, boolean>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [ccSwitchProvider, setCcSwitchProvider] = useState<NonNullable<CcSwitchProviderSummary["provider"]> | null>(null);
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

  const loadSnapshot = useCallback(async (silent = false, externalRefresh = false) => {
    if (!silent) setRefreshing(true);
    try {
      const data = await api.getAiAccounts({ externalRefresh });
      setSnapshot(data);
    } catch (err) {
      if (!silent) {
        onToast(t("panel.toasts.loadFailed", { error: err instanceof Error ? err.message : String(err) }));
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [onToast, setSnapshot, t]);

  const applyQuotaSnapshot = useCallback((data: AiAccountsSnapshot) => {
    setSnapshot(data);
    window.dispatchEvent(new CustomEvent("haoagent:accounts-updated", {
      detail: { reason: "quota", snapshot: data },
    }));
  }, [setSnapshot]);

  const handleRefreshProviderQuota = useCallback(
    async (provider: AiAccountProvider, force = true) => {
      setQuotaLoading((prev) => ({ ...prev, [provider]: true }));
      try {
        const data = await api.refreshProviderQuota(provider, { force });
        applyQuotaSnapshot(data);
        if (force) onToast(t("panel.toasts.quotaRefreshed"));
      } catch (err) {
        if (force) {
          onToast(t("panel.toasts.quotaRefreshFailed", { error: err instanceof Error ? err.message : String(err) }));
        }
      } finally {
        setQuotaLoading((prev) => ({ ...prev, [provider]: false }));
      }
    },
    [applyQuotaSnapshot, onToast, t]
  );

  useEffect(() => {
    void loadSnapshot(true).then(() => {
      // Gently fetch/hydrate cached quotas on open (honors 2-min backend TTL)
      void api
        .refreshAllAiAccountsQuota(false)
        .then((data) => applyQuotaSnapshot(data))
        .catch(() => {});
    });
    const onExternalUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{ reason?: string; snapshot?: AiAccountsSnapshot } | undefined>).detail;
      if (detail?.reason === "quota" && detail.snapshot) {
        setSnapshot(detail.snapshot);
        return;
      }
      void loadSnapshot(true, detail?.reason === "external" || detail?.reason === "system-write");
    };
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void loadSnapshot(true);
    };
    const refreshTimer = window.setInterval(refreshIfVisible, 45_000);
    window.addEventListener("haoagent:accounts-updated", onExternalUpdate);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.removeEventListener("haoagent:accounts-updated", onExternalUpdate);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.clearInterval(refreshTimer);
      for (const id of Object.values(pollTimersRef.current)) {
        if (id) window.clearInterval(id);
      }
      pollTimersRef.current = {};
    };
  }, [applyQuotaSnapshot, loadSnapshot, setSnapshot]);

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
              onToast(t("panel.toasts.loginSuccessAutoSwitch"));
              void onRefreshRuntimes(false, [provider]);
            }
          }
        } catch {
          // ignore transient poll error
        }
      }, 1800);
      pollTimersRef.current[provider] = timer;
    },
    [loadSnapshot, onRefreshRuntimes, onToast, stopPolling, t]
  );

  const handleToggleAutoSwitch = async () => {
    if (!snapshot) return;
    const next = !snapshot.autoSwitchEnabled;
    setBusyKey("settings:autoSwitch");
    try {
      const updated = await api.updateAiAccountsSettings({ autoSwitchEnabled: next });
      setSnapshot(updated);
      onToast(next ? t("panel.toasts.autoSwitchEnabled") : t("panel.toasts.autoSwitchDisabled"));
    } catch (err) {
      onToast(t("panel.toasts.updateSettingsFailed", { error: err instanceof Error ? err.message : String(err) }));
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
      onToast(next ? t("panel.toasts.codexHistoryEnabled") : t("panel.toasts.codexHistoryDisabled"));
    } catch (err) {
      onToast(t("panel.toasts.updateSettingsFailed", { error: err instanceof Error ? err.message : String(err) }));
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
        void loadSnapshot(true);
        void onRefreshRuntimes(false, [provider]);
        onToast(t("panel.toasts.loginDone"));
      } else if (result.mode === "terminal") {
        onToast(localizeCodedText(result.messageCode, result.messageParams, result.message));
      }
    } catch (err) {
      onToast(t("panel.toasts.loginStartFailed", { error: err instanceof Error ? err.message : String(err) }));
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
      onToast(t("panel.toasts.loginCancelFailed", { error: err instanceof Error ? err.message : String(err) }));
    }
  };

  const handleImportCurrent = async (provider: AiAccountProvider) => {
    setBusyKey(`import:${provider}`);
    try {
      const { account, snapshot: nextSnapshot } = await api.importCurrentAiAccount(provider);
      let latestSnapshot = nextSnapshot;
      let importedAccount = account;
      if (provider === "dsh") {
        try {
          latestSnapshot = await api.refreshProviderQuota(provider, { force: true });
          const fresh = latestSnapshot.providers
            .find((p) => p.provider === provider)
            ?.accounts.find((a) => a.id === account.id);
          if (fresh) importedAccount = fresh;
        } catch {
          // Profile / balance is best-effort; the imported account itself is already saved.
        }
      }
      applyQuotaSnapshot(latestSnapshot);
      onToast(
        provider === "antigravity"
          ? t("panel.toasts.savedAntigravity", { label: accountPrimaryLabel(importedAccount) })
          : t("panel.toasts.importedManaged", { label: accountPrimaryLabel(importedAccount) })
      );
      void onRefreshRuntimes(false, [provider]);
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
      const group = nextSnapshot.providers.find((p) => p.provider === provider);
      const label = accountId
        ? group?.accounts.find((a) => a.id === accountId)
          ? accountPrimaryLabel(group.accounts.find((a) => a.id === accountId)!)
          : accountId
        : t("panel.account.systemDefault");
      const providerName = group?.displayName ?? provider;
      const sync = nextSnapshot.modelSync;
      if (sync && sync.updatedBots > 0 && sync.updatedSessions > 0) {
        onToast(
          t("panel.toasts.switchedAccountSyncedBoth", {
            provider: providerName,
            label,
            botCount: sync.updatedBots,
            sessionCount: sync.updatedSessions,
          })
        );
      } else if (sync && sync.updatedBots > 0) {
        onToast(
          t("panel.toasts.switchedAccountSyncedBots", {
            provider: providerName,
            label,
            botCount: sync.updatedBots,
          })
        );
      } else if (sync && sync.updatedSessions > 0) {
        onToast(
          t("panel.toasts.switchedAccountSyncedSessions", {
            provider: providerName,
            label,
            sessionCount: sync.updatedSessions,
          })
        );
      } else {
        onToast(t("panel.toasts.switchedAccount", { provider: providerName, label }));
      }
      // Daemon kicks off a single-engine background probe and emits runtimes.updated when ready.
      // Trigger a non-blocking targeted read so quickModels reflect immediately without waiting.
      void onRefreshRuntimes(false, [provider]);
    } catch (err) {
      onToast(t("panel.toasts.switchFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSystemWrite = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    setBusyKey(`system-write:${account.id}`);
    try {
      const preview = await api.prepareAiSystemWrite(provider, account.id);
      const message = t("panel.systemWrite.confirm", { account: accountPrimaryLabel(account) });
      const confirmed = await confirmDialog(
        preview.ccSwitchMayOverwrite ? `${message} ${t("panel.systemWrite.ccSwitchWarning")}` : message,
        { title: t("panel.systemWrite.title"), confirmLabel: t("panel.systemWrite.confirmAction"), danger: true },
      );
      if (!confirmed) return;
      await api.writeAiSystemDefault(provider, account.id, preview.confirmation);
      onToast(t("panel.systemWrite.success"));
      await loadSnapshot(true);
    } catch (error) {
      onToast(t("panel.systemWrite.failed", { error: error instanceof Error ? error.message : String(error) }));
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
      onToast(t("panel.toasts.testResult", { label, message: res.message }));
    } catch (err) {
      onToast(t("panel.toasts.testFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRenameAccount = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    const nextName = await promptDialog(
      t("panel.dialogs.renameMessage", { account: account.email || account.id }),
      account.displayName ?? "",
      { title: t("panel.dialogs.renameTitle"), confirmLabel: t("panel.dialogs.renameConfirm") }
    );
    if (nextName === null) return;
    setBusyKey(`rename:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.updateAiAccount(provider, account.id, {
        displayName: nextName.trim() || null,
      });
      setSnapshot(nextSnapshot);
      onToast(t("panel.toasts.renamed"));
    } catch (err) {
      onToast(t("panel.toasts.renameFailed", { error: err instanceof Error ? err.message : String(err) }));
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
      onToast(account.paused ? t("panel.toasts.resumed") : t("panel.toasts.paused"));
    } catch (err) {
      onToast(t("panel.toasts.actionFailed", { error: err instanceof Error ? err.message : String(err) }));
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
      onToast(t("panel.toasts.cooldownCleared"));
    } catch (err) {
      onToast(t("panel.toasts.cooldownClearFailed", { error: err instanceof Error ? err.message : String(err) }));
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
      onToast(t("panel.toasts.reorderFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveAccount = async (provider: AiAccountProvider, account: AiAccountRecord) => {
    const ok = await confirmDialog(
      t("panel.dialogs.removeMessage", {
        account: accountPrimaryLabel(account),
        detail:
          provider === "antigravity"
            ? t("panel.dialogs.removeDetailNative")
            : t("panel.dialogs.removeDetailIsolated"),
      }),
      { title: t("panel.dialogs.removeTitle"), confirmLabel: t("panel.dialogs.removeConfirm"), danger: true }
    );
    if (!ok) return;
    setBusyKey(`remove:${account.id}`);
    try {
      const { snapshot: nextSnapshot } = await api.removeAiAccount(provider, account.id);
      setSnapshot(nextSnapshot);
      onToast(t("panel.toasts.removed", { label: accountPrimaryLabel(account) }));
      void onRefreshRuntimes(false, [provider]);
    } catch (err) {
      onToast(t("panel.toasts.removeFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(t("panel.toasts.copied", { label }));
    } catch {
      onToast(t("panel.toasts.copyFailed", { label }));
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
      if (group.systemDefaultStatus?.displayName?.toLowerCase().includes(q)) return true;
      if (group.systemDefaultStatus?.email?.toLowerCase().includes(q)) return true;
      if (group.currentNativeAccount?.email?.toLowerCase().includes(q)) return true;
      return group.accounts.some(
        (acc) =>
          acc.displayName?.toLowerCase().includes(q) ||
          acc.email?.toLowerCase().includes(q) ||
          acc.planLabel?.toLowerCase().includes(q) ||
          localizePlanLabel(acc.planLabel)?.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, snapshot]);

  return (
    <div className="settings-section ai-accounts-panel">
      <div className="settings-section-head">
        <div>
          <h3>{t("panel.title")}</h3>
          <p>{t("panel.description")}</p>
        </div>
      </div>

      <div className="ai-accounts-top-grid">
        <div className="ai-accounts-toggle-card">
          <div className="ai-accounts-toggle-meta">
            <div className="ai-accounts-toggle-title-row">
              <span className="ai-accounts-toggle-title">{t("panel.toggles.autoSwitchTitle")}</span>
              <span className="ai-accounts-beta-pill">{t("panel.toggles.beta")}</span>
            </div>
            <p className="ai-accounts-toggle-desc">
              {t("panel.toggles.autoSwitchDesc")}
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${snapshot?.autoSwitchEnabled ? "on" : ""}`}
            disabled={loading || busyKey === "settings:autoSwitch"}
            onClick={() => void handleToggleAutoSwitch()}
            aria-label={t("panel.toggles.autoSwitchTitle")}
          >
            <span className="switch-knob" />
          </button>
        </div>

        <div className="ai-accounts-toggle-card">
          <div className="ai-accounts-toggle-meta">
            <div className="ai-accounts-toggle-title-row">
              <span className="ai-accounts-toggle-title">{t("panel.toggles.shareCodexTitle")}</span>
            </div>
            <p className="ai-accounts-toggle-desc">
              {t("panel.toggles.shareCodexDesc")}
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${snapshot?.shareCodexHistory !== false ? "on" : ""}`}
            disabled={loading || busyKey === "settings:shareCodexHistory"}
            onClick={() => void handleToggleCodexHistory()}
            aria-label={t("panel.toggles.shareCodexTitle")}
          >
            <span className="switch-knob" />
          </button>
        </div>
      </div>

      <div className="ai-accounts-toolbar">
        <div className="ai-accounts-search-wrap">
          <span className="ai-accounts-search-icon">
            <IconSearch size={14} />
          </span>
          <input
            type="text"
            className="input ai-accounts-search-input"
            placeholder={t("panel.toolbar.searchPlaceholder")}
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
              applyQuotaSnapshot(data);
              onToast(t("panel.toasts.refreshAllDone"));
            } catch (err) {
              onToast(t("panel.toasts.refreshFailed", { error: err instanceof Error ? err.message : String(err) }));
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <IconRefresh size={13} /> {refreshing ? t("panel.toolbar.refreshing") : t("panel.toolbar.refreshAll")}
        </button>
      </div>

      {loading && !snapshot ? (
        <div className="settings-card subtle">
          <p className="settings-card-desc">{t("panel.loading")}</p>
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
            const systemDefaultLoggedIn =
              group.isolationMode === "env-home" &&
              (group.systemDefaultStatus?.authState === "authenticated" ||
                group.systemDefaultStatus?.authState === "configured");
            const visibleAccountCount = group.accounts.length + (systemDefaultLoggedIn ? 1 : 0);
            const externalConfigProvider = group.provider === "codex-app" || group.provider === "claude-sdk"
              ? group.provider : null;
            const systemConnection = group.systemDefaultConnection;
            const activeLabel = (isSystemDefaultActive && (systemConnection?.ccSwitchProvider || systemConnection?.endpointOrigin))
              || activeSummaryLabel(group);
            const activeRoute = isSystemDefaultActive ? systemConnection?.magpieRoute
              : group.accounts.find((account) => account.id === group.activeAccountId)?.magpieRoute;
            const effectiveLabel = group.effectiveSource
              ? t("panel.sources.effective", { account: activeLabel, source: t(`panel.sources.${group.effectiveSource}`) })
              : activeLabel;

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
                    <span className="ai-provider-count" title={t("panel.provider.countTitle")}>
                      <IconUser size={12} />
                      {visibleAccountCount}
                    </span>
                    <span className="ai-provider-active-summary" title={effectiveLabel}>
                      {effectiveLabel}
                    </span>
                    {activeRoute && <span className="ai-account-badge plan">{t("panel.magpie.badge")}</span>}
                  </div>

                  <div
                    className="ai-provider-header-right"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {headerQuotaBuckets.length > 0 ? (
                      <div className="ai-header-quota-stack" title={t("panel.quota.headerTooltip")}>
                        {headerQuotaBuckets.map((b) => (
                          <div
                            key={b.id}
                            className={`ai-header-quota-row${isAmountBucket(b) ? " amount" : ""}`}
                          >
                            <span className="ai-header-quota-label">{quotaBucketLabel(b)}</span>
                            {isAmountBucket(b) ? (
                              <span className="ai-header-quota-amount">{formatQuotaAmount(b)}</span>
                            ) : (
                              <>
                                <span className="ai-header-quota-pct">{t("panel.quota.remaining", { percent: formatRemainingPercent(b) })}</span>
                                <QuotaRing
                                  percent={remainingPercent(b)}
                                  tone={quotaTone(b.usedPercent)}
                                  size={15}
                                  strokeWidth={2.6}
                                />
                              </>
                            )}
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
                        title={t("panel.quota.refreshProviderTitle", { provider: group.displayName })}
                        disabled={isProviderQuotaLoading}
                        onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                      >
                        <IconRefresh size={13} />
                      </button>
                    )}

                    {group.provider !== "dsh" && (
                      <button
                        type="button"
                        className="icon-btn ai-provider-icon-btn"
                        title={t("panel.provider.addAccountTitle", { provider: group.displayName })}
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
                    )}

                    <button
                      type="button"
                      className="icon-btn ai-provider-icon-btn"
                      aria-label={isOpen ? t("panel.provider.collapse") : t("panel.provider.expand")}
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
                    <p className="ai-provider-subtitle">
                      {localizeProviderSubtitle(group.provider, group.subtitle)}
                    </p>

                    {!cliAvailable && (
                      <div className="ai-account-cli-missing">
                        <span>
                          {t("panel.provider.cliMissing", { provider: group.displayName })}
                        </span>
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => void onRefreshRuntimes(true)}
                        >
                          {t("panel.provider.recheck")}
                        </button>
                      </div>
                    )}

                    {group.isolationMode === "native-vault" &&
                      (!group.currentNativeAccount || !group.currentNativeAccount.matchedAccountId) && (
                        <div className="ai-account-native-card">
                          <div className="ai-account-native-banner">
                            <div className="ai-account-native-text">
                              {group.currentNativeAccount ? (
                                <>
                                  <strong>{t("panel.native.currentPrefix")}</strong>
                                  {group.currentNativeAccount.email || t("panel.native.defaultGoogle")}
                                  {group.currentNativeAccount.tierLabel
                                    ? ` · ${group.currentNativeAccount.tierLabel}`
                                    : ""}
                                  {t("panel.native.unsavedSuffix")}
                                </>
                              ) : (
                                <>
                                  {t("panel.native.notDetectedBefore")}
                                  <code>/logout</code>
                                  {t("panel.native.notDetectedAfter")}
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
                              {busyKey === "import:antigravity" ? t("panel.native.saving") : t("panel.native.saveCurrent")}
                            </button>
                          </div>
                          {group.currentNativeAccount && (
                            <QuotaDetailsStrip quota={group.currentNativeAccount.quota} />
                          )}
                        </div>
                      )}

                    {activeLogin && (
                      <div className="ai-account-login-box">
                        <div className="ai-account-login-head">
                          <span className="ai-account-login-title">
                            {activeLogin.status === "success"
                              ? t("panel.login.statusSuccess")
                              : activeLogin.status === "failed"
                                ? t("panel.login.statusFailed")
                                : t("panel.login.statusWaiting")}
                          </span>
                          <button
                            type="button"
                            className="icon-btn"
                            title={t("panel.login.closeTitle")}
                            onClick={() => void handleCancelLogin(group.provider)}
                          >
                            <IconClose size={13} />
                          </button>
                        </div>
                        <p className="ai-account-login-msg">{localizeCodedText(activeLogin.messageCode, activeLogin.messageParams, activeLogin.message)}</p>

                        {activeLogin.mode === "terminal" && activeLogin.command && (
                          <div className="ai-account-cmd-box">
                            <code className="ai-account-cmd-code">{activeLogin.command}</code>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => void copyText(activeLogin.command, t("panel.login.copyCommandLabel"))}
                            >
                              <IconCopy size={12} /> {t("panel.login.copyCommand")}
                            </button>
                          </div>
                        )}

                        {activeLogin.userCode && (
                          <div className="ai-account-device-code">
                            <span>{activeLogin.userCode}</span>
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() => void copyText(activeLogin.userCode!, t("panel.login.copyCodeLabel"))}
                            >
                              <IconCopy size={12} /> {t("panel.login.copyCode")}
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
                                <IconExternalLink size={12} /> {t("panel.login.openBrowser")}
                              </a>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => void copyText(activeLogin.loginUrl!, t("panel.login.copyLinkLabel"))}
                              >
                                <IconCopy size={12} /> {t("panel.login.copyLink")}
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
                                onToast(t("panel.toasts.loginStatusRefreshed"));
                              }}
                            >
                              <IconCheck size={12} /> {t("panel.login.doneAndRefresh")}
                            </button>
                          )}
                          {group.isolationMode === "native-vault" && (
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => void handleImportCurrent("antigravity")}
                            >
                              <IconCheck size={12} /> {t("panel.login.doneAndSave")}
                            </button>
                          )}
                          {activeLogin.status === "waiting" && (
                            <button
                              type="button"
                              className="btn-ghost sm"
                              onClick={() => void handleCancelLogin(group.provider)}
                            >
                              {t("panel.login.cancel")}
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="ai-account-list">
                      {group.isolationMode === "env-home" && (
                        <div className={`ai-account-row ${isSystemDefaultActive ? "active" : ""}`}>
                          <div className="ai-account-row-top">
                            <div className="ai-account-main">
                              <div className="ai-account-title-row">
                                <span className="ai-account-title">{t("panel.account.systemDefault")}</span>
                                {isSystemDefaultActive && (
                                  <span className="ai-account-badge current">{t("panel.account.currentBadge")}</span>
                                )}
                                {group.systemDefaultStatus?.planLabel && (
                                  <span className="ai-account-badge plan">
                                    {localizePlanLabel(group.systemDefaultStatus.planLabel)}
                                  </span>
                                )}
                                {group.systemDefaultStatus && (
                                  <span
                                    className={`ai-account-badge ${
                                      authStateBadge(group.systemDefaultStatus.authState, t as (k: string) => string).tone
                                    }`}
                                  >
                                    {authStateBadge(group.systemDefaultStatus.authState, t as (k: string) => string).label}
                                  </span>
                                )}
                              </div>
                              <div className="ai-account-sub">
                                <span>
                                  {group.systemDefaultStatus?.displayName ||
                                    group.systemDefaultStatus?.email ||
                                    localizeAuthDetail(group.systemDefaultStatus?.detail) ||
                                    t("panel.account.systemDefaultDesc")}
                                </span>
                                {systemConnection?.ccSwitchProvider && (
                                  <span>{t("panel.ccSwitch.writtenBy", { name: systemConnection.ccSwitchProvider })}</span>
                                )}
                                {systemConnection?.model && <span>{systemConnection.model}</span>}
                              </div>
                              {systemConnection?.magpieRoute && <MagpieRouteSummary route={systemConnection.magpieRoute} />}
                            </div>
                            <div className="ai-account-actions">
                              {externalConfigProvider && (
                                <button type="button" className="btn sm" disabled={Boolean(busyKey)}
                                  onClick={() => setCcSwitchProvider(externalConfigProvider)}>
                                  {t("panel.ccSwitch.title")}
                                </button>
                              )}
                              {!isSystemDefaultActive && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleSelectAccount(group.provider, null)}
                                >
                                  {t("panel.account.switchTo")}
                                </button>
                              )}
                              {(group.provider === "opencode"
                                ? group.systemDefaultStatus?.authState === "configured"
                                : Boolean(group.supportsImportCurrent) &&
                                  (group.systemDefaultStatus?.authState === "authenticated" ||
                                    group.systemDefaultStatus?.authState === "configured")) && (
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={busyKey === `import:${group.provider}`}
                                  title={t("panel.account.importManagedTitle")}
                                  onClick={() => void handleImportCurrent(group.provider)}
                                >
                                  {t("panel.account.importManaged")}
                                </button>
                              )}
                            </div>
                          </div>
                          <QuotaDetailsStrip quota={group.systemDefaultStatus?.quota} />
                        </div>
                      )}

                      {group.accounts.map((account, idx) => {
                        const isActive = group.activeAccountId === account.id;
                        const badge = authStateBadge(account.authState, t as (k: string) => string);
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
                          !showSubEmail && !redundantDetail
                            ? localizeAuthDetail(account.authDetail)
                            : null;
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
                                    <span className="ai-account-badge current">{t("panel.account.currentBadge")}</span>
                                  )}
                                  {account.planLabel && (
                                    <span className="ai-account-badge plan">
                                      {localizePlanLabel(account.planLabel)}
                                    </span>
                                  )}
                                  <span className={`ai-account-badge ${badge.tone}`}>
                                    {badge.label}
                                  </span>
                                  {account.paused && (
                                    <span className="ai-account-badge muted">{t("panel.account.pausedBadge")}</span>
                                  )}
                                  {cooldownText && (
                                    <span
                                      className="ai-account-badge warn"
                                      title={account.cooldownReason || t("panel.account.cooldownTitle")}
                                    >
                                      {t("panel.account.cooldownBadge", { time: cooldownText })}
                                    </span>
                                  )}
                                </div>
                                {hasSubLine && (
                                  <div className="ai-account-sub">
                                    {showSubEmail && <span>{account.email}</span>}
                                    {subDetail && <span>{subDetail}</span>}
                                    {keyMask && <span className="mono">{keyMask}</span>}
                                    {group.accounts.length > 1 && <span>{t("panel.account.priority", { index: idx + 1 })}</span>}
                                  </div>
                                )}
                                {account.magpieRoute && <MagpieRouteSummary route={account.magpieRoute} />}
                              </div>

                              <div className="ai-account-actions">
                                {!isActive && (
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={Boolean(busyKey)}
                                    onClick={() => void handleSelectAccount(group.provider, account.id)}
                                  >
                                    {t("panel.account.switchTo")}
                                  </button>
                                )}
                                {cooldownText && (
                                  <button
                                    type="button"
                                    className="btn sm"
                                    disabled={busyKey === `cooldown:${account.id}`}
                                    onClick={() => void handleClearCooldown(group.provider, account)}
                                  >
                                    {t("panel.account.clearCooldown")}
                                  </button>
                                )}
                                {group.isolationMode === "env-home" && (
                                  <button type="button" className="btn-ghost sm"
                                    disabled={Boolean(busyKey) || !externalConfigProvider || !isCustomApi}
                                    title={externalConfigProvider && isCustomApi ? t("panel.systemWrite.title")
                                      : t(externalConfigProvider ? "panel.systemWrite.oauthUnsupported" : "panel.systemWrite.engineUnsupported")}
                                    onClick={() => void handleSystemWrite(group.provider, account)}>
                                    {t("panel.systemWrite.title")}
                                  </button>
                                )}
                                {isCustomApi ? (
                                  <>
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title={t("panel.account.testTitle")}
                                      onClick={() =>
                                        void handleTestCustomApiAccount(group.provider, account)
                                      }
                                    >
                                      {busyKey === `test:${account.id}` ? t("panel.account.testing") : t("panel.account.test")}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title={t("panel.account.editTitle")}
                                      onClick={() =>
                                        setCustomApiModal({
                                          provider: group.provider,
                                          displayName: group.displayName,
                                          account,
                                        })
                                      }
                                    >
                                      {t("panel.account.edit")}
                                    </button>
                                  </>
                                ) : (
                                  group.isolationMode === "env-home" &&
                                    group.provider !== "dsh" && (
                                    <button
                                      type="button"
                                      className="btn-ghost sm"
                                      disabled={Boolean(busyKey)}
                                      title={t("panel.account.reloginTitle")}
                                      onClick={() =>
                                        void handleStartLogin(group.provider, {
                                          accountId: account.id,
                                          mode: group.provider === "opencode" ? "terminal" : undefined,
                                        })
                                      }
                                    >
                                      {t("panel.account.relogin")}
                                    </button>
                                  )
                                )}
                                {group.accounts.length > 1 && (
                                  <>
                                    <button
                                      type="button"
                                      className="icon-btn ai-provider-icon-btn"
                                      title={t("panel.account.moveUpTitle")}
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
                                      title={t("panel.account.moveDownTitle")}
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
                                  title={t("panel.account.renameTitle")}
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleRenameAccount(group.provider, account)}
                                >
                                  <IconEdit size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn ai-provider-icon-btn"
                                  title={account.paused ? t("panel.account.resumeTitle") : t("panel.account.pauseTitle")}
                                  disabled={Boolean(busyKey)}
                                  onClick={() => void handleTogglePause(group.provider, account)}
                                >
                                  {account.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                                </button>
                                <button
                                  type="button"
                                  className="icon-btn ai-provider-icon-btn danger"
                                  title={t("panel.account.removeTitle")}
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

                    <div className="ai-account-footer-actions">
                      {group.provider !== "dsh" && (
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
                            ? t("panel.footer.agyLogin")
                            : t("panel.footer.addAccount")}
                        </button>
                      )}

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
                          <IconPlug size={13} /> {t("panel.footer.connectCustomApi")}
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
                          <IconKey size={13} /> {t("panel.footer.deviceLogin")}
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
                          <IconTerminal size={13} /> {t("panel.footer.terminalLogin")}
                        </button>
                      )}

                      {supportsQuota && (
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={isProviderQuotaLoading}
                          onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                        >
                          <IconRefresh size={13} /> {isProviderQuotaLoading ? t("panel.quota.refreshing") : t("panel.quota.refresh")}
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
      {ccSwitchProvider && (
        <CcSwitchImportDialog provider={ccSwitchProvider}
          onClose={() => setCcSwitchProvider(null)}
          onImported={() => {
            setCcSwitchProvider(null);
            onToast(t("panel.ccSwitch.imported"));
            void loadSnapshot(true);
          }}
        />
      )}
      {customApiModal && (
        <CustomApiAccountModal
          provider={customApiModal.provider}
          providerDisplayName={customApiModal.displayName}
          account={customApiModal.account}
          onClose={() => setCustomApiModal(null)}
          onSaved={(nextSnapshot, savedAccount, isEdit) => {
            const isActive = nextSnapshot.providers.find((group) => group.provider === savedAccount.provider)
              ?.activeAccountId === savedAccount.id;
            const base = t(isEdit ? "panel.toasts.customApiUpdated" : "panel.toasts.customApiCreated", {
              label: accountPrimaryLabel(savedAccount),
            });
            setSnapshot(nextSnapshot);
            setExpanded((prev) => ({ ...prev, [customApiModal.provider]: true }));
            setCustomApiModal(null);
            void onRefreshRuntimes(false, [savedAccount.provider]);
            onToast(isActive ? t("panel.toasts.customApiActive", { base }) : base);
          }}
        />
      )}
    </div>
  );
};
