import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  AiAccountProvider,
  AiAccountQuotaSnapshot,
  AiAccountRecord,
  AiAccountsSnapshot,
  AiMagpieRoute,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconChevronDown,
  IconChevronUp,
  IconRefresh,
  IconSearch,
  IconUser,
  RuntimeBrandIcon,
} from "../icons.js";
import "./ai-accounts.css";
import {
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
import { QuotaRing } from "./QuotaRing.js";
import {
  localizeAuthDetail,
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
        <span>
          {t("panel.magpie.upstreams", {
            upstreams: new Intl.ListFormat(i18n.resolvedLanguage, { style: "short" }).format(
              route.upstreams
            ),
          })}
        </span>
      )}
      {route.route?.startsWith("group/") && route.upstreams.length === 0 && (
        <span>{t("panel.magpie.unresolved")}</span>
      )}
    </div>
  );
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
            <div
              className="ai-quota-track"
              aria-label={t("panel.quota.trackAria", { label, percent: pct })}
            >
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
    setSnapshotState((current) =>
      !current || next.updatedAt >= current.updatedAt ? next : current
    );
  }, []);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState<Partial<Record<AiAccountProvider, boolean>>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const runtimeMap = useMemo(
    () => new Map(runtimes.map((r) => [r.type, r])),
    [runtimes]
  );

  const applyQuotaSnapshot = useCallback(
    (data: AiAccountsSnapshot) => {
      setSnapshot(data);
      window.dispatchEvent(
        new CustomEvent("haoagent:accounts-updated", {
          detail: { reason: "quota", snapshot: data },
        })
      );
    },
    [setSnapshot]
  );

  const handleRefreshProviderQuota = useCallback(
    async (provider: AiAccountProvider, force = true) => {
      setQuotaLoading((prev) => ({ ...prev, [provider]: true }));
      try {
        const data = await api.refreshProviderQuota(provider, { force });
        applyQuotaSnapshot(data);
        if (force) onToast(t("panel.toasts.quotaRefreshed"));
      } catch (err) {
        if (force) {
          onToast(
            t("panel.toasts.quotaRefreshFailed", {
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      } finally {
        setQuotaLoading((prev) => ({ ...prev, [provider]: false }));
      }
    },
    [applyQuotaSnapshot, onToast, t]
  );

  useEffect(() => {
    // Publishing quota updates rerenders the parent. Keep background reads
    // independent of its toast callback so they cannot restart hydration.
    let active = true;
    const loadSnapshot = async (externalRefresh = false) => {
      try {
        const data = await api.getAiAccounts({ externalRefresh });
        if (active) setSnapshot(data);
      } catch {
        // Keep the previous snapshot until the next poll or manual refresh.
      } finally {
        if (active) setLoading(false);
      }
    };
    void loadSnapshot().then(async () => {
      if (!active) return;
      try {
        const data = await api.refreshAllAiAccountsQuota(false);
        if (active) applyQuotaSnapshot(data);
      } catch {
        // A background refresh should not interrupt the cached view.
      }
    });
    const onExternalUpdate = (event: Event) => {
      const detail = (
        event as CustomEvent<{ reason?: string; snapshot?: AiAccountsSnapshot } | undefined>
      ).detail;
      if (detail?.reason === "quota" && detail.snapshot) {
        setSnapshot(detail.snapshot);
        return;
      }
      void loadSnapshot(detail?.reason === "external" || detail?.reason === "system-write");
    };
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void loadSnapshot();
    };
    const refreshTimer = window.setInterval(refreshIfVisible, 45_000);
    window.addEventListener("haoagent:accounts-updated", onExternalUpdate);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      active = false;
      window.removeEventListener("haoagent:accounts-updated", onExternalUpdate);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.clearInterval(refreshTimer);
    };
  }, [applyQuotaSnapshot, setSnapshot]);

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
      if (group.systemDefaultConnection?.ccSwitchProvider?.toLowerCase().includes(q)) return true;
      if (group.systemDefaultConnection?.magpieRoute?.route?.toLowerCase().includes(q)) return true;
      if (group.currentNativeAccount?.email?.toLowerCase().includes(q)) return true;
      return false;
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
              onToast(
                t("panel.toasts.refreshFailed", {
                  error: err instanceof Error ? err.message : String(err),
                })
              );
            } finally {
              setRefreshing(false);
            }
          }}
        >
          <IconRefresh size={13} />{" "}
          {refreshing ? t("panel.toolbar.refreshing") : t("panel.toolbar.refreshAll")}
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
            const activeQuota = getActiveQuota(group);
            const headerQuotaBuckets = pickHeaderQuotaBuckets(activeQuota);
            const isProviderQuotaLoading = Boolean(quotaLoading[group.provider]);
            const supportsQuota = group.provider !== "opencode" && group.provider !== "pi";
            const systemConnection = group.systemDefaultConnection;
            const activeLabel =
              systemConnection?.ccSwitchProvider ||
              systemConnection?.endpointOrigin ||
              activeSummaryLabel(group);
            const activeRoute = systemConnection?.magpieRoute;
            const sourceKey = group.effectiveSource || (group.isolationMode === "native-vault" ? "native" : "system-default");
            const sourceLabel = t(`panel.sources.${sourceKey}`);
            const effectiveLabel =
              activeLabel === sourceLabel
                ? t("panel.sources.effectiveSimple", { account: activeLabel })
                : t("panel.sources.effective", {
                    account: activeLabel,
                    source: sourceLabel,
                  });
            const hasDetectedAccount =
              group.isolationMode === "native-vault"
                ? Boolean(group.currentNativeAccount)
                : group.systemDefaultStatus?.authState === "authenticated" ||
                  group.systemDefaultStatus?.authState === "configured";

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
                      {hasDetectedAccount ? 1 : 0}
                    </span>
                    <span className="ai-provider-active-summary" title={effectiveLabel}>
                      {effectiveLabel}
                    </span>
                    {activeRoute && (
                      <span className="ai-account-badge plan">{t("panel.magpie.badge")}</span>
                    )}
                  </div>

                  <div
                    className="ai-provider-header-right"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {headerQuotaBuckets.length > 0 ? (
                      <div
                        className="ai-header-quota-stack"
                        title={t("panel.quota.headerTooltip")}
                      >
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
                                <span className="ai-header-quota-pct">
                                  {t("panel.quota.remaining", {
                                    percent: formatRemainingPercent(b),
                                  })}
                                </span>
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
                    ) : (
                      (() => {
                        const st = providerHeaderStatusText(group);
                        return (
                          <span
                            className={`ai-provider-usage-tag ${usageText || !st.muted ? "" : "muted"}`}
                          >
                            {usageText || st.text}
                          </span>
                        );
                      })()
                    )}

                    {supportsQuota && (
                      <button
                        type="button"
                        className="icon-btn ai-provider-icon-btn"
                        title={t("panel.quota.refreshProviderTitle", {
                          provider: group.displayName,
                        })}
                        disabled={isProviderQuotaLoading}
                        onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                      >
                        <IconRefresh size={13} />
                      </button>
                    )}

                    <button
                      type="button"
                      className="icon-btn ai-provider-icon-btn"
                      aria-label={
                        isOpen ? t("panel.provider.collapse") : t("panel.provider.expand")
                      }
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

                    {group.isolationMode === "native-vault" ? (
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
                              </>
                            ) : (
                              t("panel.native.notDetectedReadOnly")
                            )}
                          </div>
                          {group.currentNativeAccount && (
                            <span className="ai-account-badge current">
                              {t("panel.account.currentBadge")}
                            </span>
                          )}
                        </div>
                        {group.currentNativeAccount && (
                          <QuotaDetailsStrip quota={group.currentNativeAccount.quota} />
                        )}
                      </div>
                    ) : (
                      <div className="ai-account-list">
                        <div className="ai-account-row active">
                          <div className="ai-account-row-top">
                            <div className="ai-account-main">
                              <div className="ai-account-title-row">
                                <span className="ai-account-title">
                                  {systemConnection?.ccSwitchProvider || t("panel.account.systemDefault")}
                                </span>
                                <span className="ai-account-badge current">
                                  {t("panel.account.currentBadge")}
                                </span>
                                <span className="ai-account-badge plan">
                                  {t(`panel.sources.${sourceKey}`)}
                                </span>
                                {group.systemDefaultStatus?.planLabel && (
                                  <span className="ai-account-badge plan">
                                    {localizePlanLabel(group.systemDefaultStatus.planLabel)}
                                  </span>
                                )}
                                {group.systemDefaultStatus && (
                                  <span
                                    className={`ai-account-badge ${
                                      authStateBadge(
                                        group.systemDefaultStatus.authState,
                                        t as (k: string) => string
                                      ).tone
                                    }`}
                                  >
                                    {
                                      authStateBadge(
                                        group.systemDefaultStatus.authState,
                                        t as (k: string) => string
                                      ).label
                                    }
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
                                  <span>
                                    {t("panel.ccSwitch.writtenBy", {
                                      name: systemConnection.ccSwitchProvider,
                                    })}
                                  </span>
                                )}
                                {systemConnection?.endpointOrigin && (
                                  <span>{systemConnection.endpointOrigin}</span>
                                )}
                                {systemConnection?.model && <span>{systemConnection.model}</span>}
                              </div>
                              {systemConnection?.magpieRoute && (
                                <MagpieRouteSummary route={systemConnection.magpieRoute} />
                              )}
                            </div>
                          </div>
                          <QuotaDetailsStrip quota={group.systemDefaultStatus?.quota} />
                        </div>
                      </div>
                    )}

                    {supportsQuota && (
                      <div className="ai-account-footer-actions">
                        <button
                          type="button"
                          className="btn-ghost sm"
                          disabled={isProviderQuotaLoading}
                          onClick={() => void handleRefreshProviderQuota(group.provider, true)}
                        >
                          <IconRefresh size={13} />{" "}
                          {isProviderQuotaLoading
                            ? t("panel.quota.refreshing")
                            : t("panel.quota.refresh")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
