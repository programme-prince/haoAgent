import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BrowserImportCookieSite,
  BrowserImportProfile,
  BrowserImportResult,
  BrowserImportSourceId,
  BrowserImportStatus,
  DesktopBrowserBridge,
} from "@haoagent/shared";
import {
  IconCheck,
  IconChevronRight,
  IconClock,
  IconClose,
  IconCookie,
  IconGlobe,
  IconKey,
  IconPuzzle,
  IconSearch,
} from "../icons.js";
import {
  describeImportSource,
  formatImportTimestamp,
  loadLastBrowserImport,
  saveLastBrowserImport,
  type LastBrowserImportRecord,
} from "./browser-utils.js";

function getDesktopBrowserBridge(): DesktopBrowserBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
  return bridge?.supported ? bridge : null;
}

function BrowserBrandIcon({ id, size = 16 }: { id: BrowserImportSourceId; size?: number }) {
  if (id === "chrome") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="#ea4335" />
        <path d="M12 12L21.5 12A10 10 0 0 1 12 22Z" fill="#fbbc05" />
        <path d="M12 12L12 22A10 10 0 0 1 2.5 12A10 10 0 0 1 12 2A10 10 0 0 1 20.6 7L12 7Z" fill="#34a853" opacity="0.9" />
        <path d="M12 2A10 10 0 0 1 20.6 7L12 7A5 5 0 0 0 7.7 9.5L3.4 7A10 10 0 0 1 12 2Z" fill="#ea4335" />
        <circle cx="12" cy="12" r="4.6" fill="#ffffff" />
        <circle cx="12" cy="12" r="3.4" fill="#4285f4" />
      </svg>
    );
  }
  if (id === "edge") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="#0f766e" />
        <path d="M6 13c0-3.5 3-6.5 7-6.5 3 0 5 1.5 5 3.5 0 2-2.2 3-4.8 3H9.5c.3 2.1 2.1 3.6 4.4 3.6 1.5 0 2.8-.5 3.8-1.4A8.5 8.5 0 0 1 12 20.5C7.8 20.5 6 16.5 6 13z" fill="#e6f4f1" />
      </svg>
    );
  }
  if (id === "brave") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 2l7 3-1 9-6 8-6-8-1-9 7-3z" fill="#b45309" />
        <path d="M12 6l4 2-.5 5.5L12 18l-3.5-4.5L8 8l4-2z" fill="#fef3c7" />
      </svg>
    );
  }
  if (id === "firefox") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="#c2410c" />
        <circle cx="13" cy="13" r="5" fill="#1e3a5f" />
      </svg>
    );
  }
  return <IconGlobe size={size} />;
}

function resolveReportStatus(report: BrowserImportResult): BrowserImportStatus {
  if (report.status) return report.status;
  const imported =
    (report.cookies?.imported ?? 0) +
    (report.history?.imported ?? 0) +
    (report.passwords?.imported ?? 0);
  const failed =
    (report.cookies?.failed ?? 0) +
    (report.history?.failed ?? 0) +
    (report.passwords?.failed ?? 0);
  if (report.locked || (report.error && imported === 0) || (imported === 0 && failed > 0)) {
    return "failed";
  }
  if (imported === 0) return "none";
  const skipped =
    (report.cookies?.skipped ?? 0) +
    (report.cookies?.v20SkippedCount ?? 0) +
    (report.history?.skipped ?? 0) +
    (report.passwords?.skipped ?? 0) +
    (report.passwords?.v20SkippedCount ?? 0);
  if (skipped > 0 || failed > 0 || report.error) return "partial";
  return "success";
}

function summarizeReportCounts(report: BrowserImportResult): {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  cookiesWritten: number;
} {
  const cookieImported = report.cookies?.imported ?? 0;
  const cookieCreated =
    typeof report.cookies?.created === "number" ? report.cookies.created : cookieImported;
  const cookieUpdated =
    typeof report.cookies?.updated === "number" ? report.cookies.updated : 0;

  const historyCreated =
    typeof report.history?.created === "number"
      ? report.history.created
      : (report.history?.imported ?? 0);
  const historyUpdated =
    typeof report.history?.updated === "number" ? report.history.updated : 0;

  const passwordCreated =
    typeof report.passwords?.created === "number"
      ? report.passwords.created
      : (report.passwords?.imported ?? 0);
  const passwordUpdated =
    typeof report.passwords?.updated === "number" ? report.passwords.updated : 0;

  const skipped =
    (report.cookies?.skipped ?? 0) +
    (report.cookies?.v20SkippedCount ?? 0) +
    (report.history?.skipped ?? 0) +
    (report.passwords?.skipped ?? 0) +
    (report.passwords?.v20SkippedCount ?? 0);
  const failed =
    (report.cookies?.failed ?? 0) +
    (report.history?.failed ?? 0) +
    (report.passwords?.failed ?? 0);

  return {
    created: cookieCreated + historyCreated + passwordCreated,
    updated: cookieUpdated + historyUpdated + passwordUpdated,
    skipped,
    failed,
    cookiesWritten: cookieImported,
  };
}

export function BrowserDataImportModal(props: {
  partition: string;
  profileLabel: string;
  onClose: () => void;
  onHistoryImported: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("browser");
  const tRef = useRef(t);
  tRef.current = t;
  const bridge = getDesktopBrowserBridge();
  const [profiles, setProfiles] = useState<BrowserImportProfile[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(true);
  const [selectedKey, setSelectedKey] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);

  const [catPasswords, setCatPasswords] = useState(false);
  const [catCookies, setCatCookies] = useState(false);
  const [catHistory, setCatHistory] = useState(false);

  const [sitePickerOpen, setSitePickerOpen] = useState(false);
  const [loadingSites, setLoadingSites] = useState(false);
  const [sites, setSites] = useState<BrowserImportCookieSite[]>([]);
  const [siteError, setSiteError] = useState("");
  const [siteQuery, setSiteQuery] = useState("");
  const [selectedSites, setSelectedSites] = useState<Set<string>>(() => new Set());

  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<BrowserImportResult | null>(null);
  const siteScanReqIdRef = useRef(0);
  const [lastImport, setLastImport] = useState<LastBrowserImportRecord | null>(() =>
    loadLastBrowserImport(props.partition)
  );

  useEffect(() => {
    setLastImport(loadLastBrowserImport(props.partition));
  }, [props.partition]);

  const recordImport = (rec: LastBrowserImportRecord) => {
    saveLastBrowserImport(props.partition, rec);
    setLastImport(rec);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!bridge?.detectImportProfiles) {
        setLoadingProfiles(false);
        return;
      }
      try {
        const res = await bridge.detectImportProfiles();
        if (!active) return;
        const list = res.profiles ?? [];
        setProfiles(list);
        if (list[0]) {
          setSelectedKey(`${list[0].browserId}:${list[0].profileDir}`);
        }
      } catch (err) {
        if (active) props.onToast(err instanceof Error ? err.message : tRef.current("import.errors.detectFailed"));
      } finally {
        if (active) setLoadingProfiles(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [bridge, props.onToast]);

  const selectedProfile = useMemo(
    () => profiles.find((p) => `${p.browserId}:${p.profileDir}` === selectedKey) ?? profiles[0] ?? null,
    [profiles, selectedKey]
  );

  // Clear selected sites and categories whenever the source profile or target partition changes
  useEffect(() => {
    siteScanReqIdRef.current += 1;
    setLoadingSites(false);
    setSelectedSites(new Set());
    setSites([]);
    setSiteQuery("");
    setSiteError("");
    setSitePickerOpen(false);
    setReport(null);
    setCatCookies(false);
    setCatPasswords(false);
    setCatHistory(false);
  }, [selectedKey, props.partition]);

  const openSitePicker = async () => {
    if (!selectedProfile || !bridge?.listImportCookieSites) return;
    setSitePickerOpen(true);
    if (sites.length > 0) return;
    const reqId = ++siteScanReqIdRef.current;
    setLoadingSites(true);
    setSiteError("");
    try {
      const res = await bridge.listImportCookieSites({
        browserId: selectedProfile.browserId,
        profileDir: selectedProfile.profileDir,
      });
      if (siteScanReqIdRef.current !== reqId) return;
      if (res.error) setSiteError(res.error);
      setSites(res.sites ?? []);
    } catch (err) {
      if (siteScanReqIdRef.current !== reqId) return;
      setSiteError(err instanceof Error ? err.message : t("import.errors.scanSitesFailed"));
    } finally {
      if (siteScanReqIdRef.current === reqId) setLoadingSites(false);
    }
  };

  const hasSiteFilter = siteQuery.trim().length > 0;

  const filteredSites = useMemo(() => {
    const q = siteQuery.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) => s.domain.toLowerCase().includes(q));
  }, [sites, siteQuery]);

  const toggleSite = (domain: string) => {
    setSelectedSites((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const selectVisibleSites = () => {
    if (!hasSiteFilter) {
      setSelectedSites(new Set(sites.map((s) => s.domain)));
      return;
    }
    setSelectedSites((prev) => {
      const next = new Set(prev);
      for (const s of filteredSites) next.add(s.domain);
      return next;
    });
  };

  const clearVisibleSites = () => {
    if (!hasSiteFilter) {
      setSelectedSites(new Set());
      return;
    }
    setSelectedSites((prev) => {
      const next = new Set(prev);
      for (const s of filteredSites) next.delete(s.domain);
      return next;
    });
  };

  const handleImportCookieFile = async () => {
    if (!bridge?.importCookieFile) {
      props.onToast(t("import.errors.cookieFileDesktopOnly"));
      return;
    }
    setRunning(true);
    try {
      const res = await bridge.importCookieFile(props.partition);
      if (res.cancelled) return;
      const format = res.format || "file";
      const fileStatus: BrowserImportStatus = res.status ?? (
        res.ok
          ? res.imported === 0
            ? "none"
            : res.skipped > 0 || res.failed > 0
              ? "partial"
              : "success"
          : res.imported === 0 && !res.error && res.failed === 0
            ? "none"
            : "failed"
      );
      if (fileStatus === "success" || fileStatus === "partial") {
        props.onToast(
          fileStatus === "partial"
            ? t("import.cookieFile.toastPartial", {
                format,
                imported: res.imported,
                skipped: res.skipped,
                failed: res.failed,
              })
            : t("import.cookieFile.toastSuccess", { format, imported: res.imported })
        );
        recordImport({
          sourceKind: "cookie-file",
          sourceFormat: format,
          importedAt: Date.now(),
          cookiesImported: res.imported,
        });
        setReport({
          ok: true,
          status: fileStatus,
          browserName: t("import.cookieFile.browserName"),
          profileName: format,
          cookies: {
            imported: res.imported,
            created: res.created,
            updated: res.updated,
            skipped: res.skipped,
            failed: res.failed,
          },
          messages: [
            fileStatus === "partial"
              ? t("import.cookieFile.reportPartial", {
                  format,
                  imported: res.imported,
                  skipped: res.skipped,
                  failed: res.failed,
                })
              : t("import.cookieFile.reportSuccess", { format, imported: res.imported }),
          ],
        });
      } else if (fileStatus === "none") {
        props.onToast(t("import.cookieFile.toastNone", { skipped: res.skipped }));
        setReport({
          ok: false,
          status: "none",
          browserName: t("import.cookieFile.browserName"),
          profileName: format,
          cookies: {
            imported: 0,
            created: 0,
            updated: 0,
            skipped: res.skipped,
            failed: res.failed,
          },
          error: res.error,
          messages: [
            res.error ||
              t("import.cookieFile.reportNone", {
                format,
                skipped: res.skipped,
                failed: res.failed,
              }),
          ],
        });
      } else {
        props.onToast(res.error || t("import.errors.cookieFileFailed"));
        setReport({
          ok: false,
          status: "failed",
          browserName: t("import.cookieFile.browserName"),
          profileName: format,
          cookies: {
            imported: res.imported,
            created: res.created,
            updated: res.updated,
            skipped: res.skipped,
            failed: res.failed,
          },
          error: res.error,
          messages: [res.error || t("import.errors.cookieFileFailed")],
        });
      }
    } finally {
      setRunning(false);
    }
  };

  const handleImportPasswordCsv = async () => {
    if (!bridge?.importPasswordCsv) {
      props.onToast(t("import.errors.passwordCsvDesktopOnly"));
      return;
    }
    setRunning(true);
    try {
      const res = await bridge.importPasswordCsv();
      if (res.cancelled) return;
      if (res.ok) {
        const count = res.imported > 0 ? Math.floor(res.imported) >>> 0 : 0;
        const csvStatus: BrowserImportStatus =
          count > 0 ? (res.skipped > 0 ? "partial" : "success") : "none";
        if (csvStatus === "success") {
          props.onToast(t("import.passwordCsv.toastSuccess", { count }));
        } else if (csvStatus === "partial") {
          props.onToast(t("import.result.toastPartial"));
        } else {
          props.onToast(t("import.result.toastNone"));
        }
        if (count > 0) {
          recordImport({
            sourceKind: "password-csv",
            importedAt: Date.now(),
            autofillImported: count,
          });
        }
        setReport({
          ok: count > 0,
          status: csvStatus,
          browserName: t("import.passwordCsv.browserName"),
          profileName: "csv",
          passwords: { imported: count, skipped: res.skipped, failed: 0 },
          messages: [
            count > 0
              ? t("import.passwordCsv.reportSuccess", { count })
              : t("import.result.toastNone"),
          ],
        });
      } else {
        props.onToast(res.error || t("import.errors.passwordCsvFailed"));
      }
    } finally {
      setRunning(false);
    }
  };

  const effectivePasswords = catPasswords && Boolean(selectedProfile?.available.passwords);
  const effectiveCookies = catCookies && Boolean(selectedProfile?.available.cookies);
  const effectiveHistory = catHistory && Boolean(selectedProfile?.available.history);
  const hasAnySelectedCategory = effectivePasswords || effectiveCookies || effectiveHistory;
  const cookiesMissingSites = effectiveCookies && selectedSites.size === 0;

  const handleRunImport = async () => {
    if (!selectedProfile || !bridge?.runBrowserImport) return;
    if (!hasAnySelectedCategory) {
      props.onToast(t("import.errors.selectCategory"));
      return;
    }
    if (cookiesMissingSites) {
      props.onToast(t("import.scope.selectRequired"));
      return;
    }
    setRunning(true);
    setReport(null);
    try {
      // Never fall back to undefined ("all sites"): always pass the explicit selected site set.
      const cookieSites = Array.from(selectedSites);
      const res = await bridge.runBrowserImport({
        browserId: selectedProfile.browserId,
        profileDir: selectedProfile.profileDir,
        partition: props.partition,
        categories: {
          passwords: effectivePasswords,
          cookies: effectiveCookies,
          history: effectiveHistory,
        },
        cookieSites,
      });
      setReport(res);
      const status = resolveReportStatus(res);
      if (!res.locked) {
        const totalImported =
          (res.cookies?.imported ?? 0) +
          (res.history?.imported ?? 0) +
          (res.passwords?.imported ?? 0);
        if (totalImported > 0 || (res.cookies?.v20SkippedCount ?? 0) > 0 || (res.passwords?.v20SkippedCount ?? 0) > 0) {
          const autofillImported =
            typeof res.passwords?.imported === "number" ? Math.max(0, Math.floor(res.passwords.imported)) >>> 0 : undefined;
          const autofillV20Skipped =
            typeof res.passwords?.v20SkippedCount === "number"
              ? Math.max(0, Math.floor(res.passwords.v20SkippedCount)) >>> 0
              : undefined;
          recordImport({
            sourceKind: "profile",
            sourceBrowser: selectedProfile.browserName,
            sourceProfile: selectedProfile.displayName,
            importedAt: Date.now(),
            cookiesImported: res.cookies?.imported,
            cookiesV20Skipped: res.cookies?.v20SkippedCount,
            historyImported: res.history?.imported,
            autofillImported,
            autofillV20Skipped,
          });
        }
      }
      if (res.history && res.history.imported > 0) {
        props.onHistoryImported();
      }
      if (status === "success") {
        props.onToast(t("import.completedToast"));
      } else if (status === "partial") {
        props.onToast(t("import.result.toastPartial"));
      } else if (status === "none") {
        props.onToast(t("import.result.toastNone"));
      } else {
        props.onToast(res.error || t("import.errors.importFailed"));
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("import.errors.importFailed"));
    } finally {
      setRunning(false);
    }
  };

  const hasV20Warning = Boolean(
    (report?.cookies?.v20SkippedCount ?? 0) > 0 || (report?.passwords?.v20SkippedCount ?? 0) > 0
  );

  const reportStatus = report ? resolveReportStatus(report) : null;
  const reportCounts = report ? summarizeReportCounts(report) : null;

  const cookieScopeLabel =
    selectedSites.size === 0
      ? t("import.scope.none")
      : t("import.scope.selected", { count: selectedSites.size });

  const willImportLabels: string[] = [];
  const willSkipLabels: string[] = [];
  if (effectivePasswords) willImportLabels.push(t("import.categories.passwords.title"));
  else willSkipLabels.push(t("import.categories.passwords.title"));
  if (effectiveCookies) {
    willImportLabels.push(
      selectedSites.size > 0
        ? t("import.summary.cookiesWithCount", { count: selectedSites.size })
        : t("import.categories.cookies.title")
    );
  } else {
    willSkipLabels.push(t("import.categories.cookies.title"));
  }
  if (effectiveHistory) willImportLabels.push(t("import.categories.history.title"));
  else willSkipLabels.push(t("import.categories.history.title"));

  const selectedSiteList = Array.from(selectedSites);
  const selectedSitesPreview =
    selectedSiteList.length > 5
      ? `${selectedSiteList.slice(0, 5).join(", ")} ${t("import.summary.sitesMore", { count: selectedSiteList.length - 5 })}`
      : selectedSiteList.join(", ");

  return (
    <div
      className="browser-import-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("import.title")}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) props.onClose();
      }}
    >
      <div className="browser-import-modal">
        <div className="browser-import-head">
          <div>
            <h2 className="browser-import-title">
              {sitePickerOpen ? t("import.titleSites") : t("import.title")}
            </h2>
            <p className="browser-import-sub">
              {sitePickerOpen
                ? `${selectedProfile?.browserName ?? ""} ${selectedProfile?.displayName ?? ""}`
                : t("import.subtitle", { profileLabel: props.profileLabel })}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("import.close")}
            onClick={() => (sitePickerOpen ? setSitePickerOpen(false) : props.onClose())}
          >
            <IconClose size={15} />
          </button>
        </div>

        {sitePickerOpen ? (
          <div className="browser-import-sites-view">
            <div className="browser-import-sites-toolbar">
              <div className="browser-import-search">
                <IconSearch size={13} />
                <input
                  type="text"
                  placeholder={t("import.sites.filterPlaceholder")}
                  value={siteQuery}
                  onChange={(e) => setSiteQuery(e.target.value)}
                />
              </div>
              <button type="button" className="btn sm" onClick={selectVisibleSites}>
                {hasSiteFilter ? t("import.sites.selectFiltered") : t("import.sites.selectAll")}
              </button>
              <button type="button" className="btn sm" onClick={clearVisibleSites}>
                {hasSiteFilter ? t("import.sites.clearFiltered") : t("import.sites.clear")}
              </button>
            </div>
            {loadingSites ? (
              <div className="browser-import-empty">{t("import.sites.scanning")}</div>
            ) : siteError ? (
              <div className="browser-import-notice is-warning">{siteError}</div>
            ) : filteredSites.length === 0 ? (
              <div className="browser-import-empty">{t("import.sites.empty")}</div>
            ) : (
              <div className="browser-import-sites-list">
                {filteredSites.map((site) => {
                  const checked = selectedSites.has(site.domain);
                  return (
                    <label key={site.domain} className="browser-import-site-row">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSite(site.domain)}
                      />
                      <span className="browser-import-site-domain">{site.domain}</span>
                      <span className="browser-import-site-count mono">{site.count}</span>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="browser-import-footer">
              <span className="browser-import-meta-text">{cookieScopeLabel}</span>
              <button type="button" className="btn primary" onClick={() => setSitePickerOpen(false)}>
                {t("import.sites.done")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="browser-import-body">
              {lastImport && (
                <div className="browser-import-last-record">
                  <div className="browser-import-last-head">
                    <span className="browser-import-last-title">{t("import.lastRecord.title", { sourceLabel: describeImportSource(lastImport, t) })}</span>
                    <span className="browser-import-last-time mono">{formatImportTimestamp(lastImport.importedAt)}</span>
                  </div>
                  <div className="browser-import-last-counts">
                    {typeof lastImport.cookiesImported === "number" && (
                      <span>{t("import.lastRecord.cookies", { count: lastImport.cookiesImported })}</span>
                    )}
                    {(lastImport.cookiesV20Skipped ?? 0) > 0 && (
                      <span className="is-warn">{t("import.lastRecord.cookiesV20Skipped", { count: lastImport.cookiesV20Skipped ?? 0 })}</span>
                    )}
                    {typeof lastImport.historyImported === "number" && (
                      <span>{t("import.lastRecord.history", { count: lastImport.historyImported })}</span>
                    )}
                    {typeof lastImport.autofillImported === "number" && (
                      <span>{t("import.lastRecord.passwords", { count: lastImport.autofillImported })}</span>
                    )}
                    {(lastImport.autofillV20Skipped ?? 0) > 0 && (
                      <span className="is-warn">{t("import.lastRecord.passwordsV20Skipped", { count: lastImport.autofillV20Skipped ?? 0 })}</span>
                    )}
                  </div>
                </div>
              )}
              <label className="browser-import-field-label">{t("import.sourceLabel")}</label>
              {loadingProfiles ? (
                <div className="browser-import-picker-btn is-disabled">{t("import.detecting")}</div>
              ) : profiles.length === 0 ? (
                <div className="browser-import-notice">
                  {t("import.noProfiles")}
                </div>
              ) : (
                <div className="browser-import-picker">
                  <button
                    type="button"
                    className="browser-import-picker-btn"
                    onClick={() => setDropdownOpen((v) => !v)}
                  >
                    {selectedProfile && (
                      <span className="browser-import-picker-label">
                        <BrowserBrandIcon id={selectedProfile.browserId} size={16} />
                        <span className="browser-import-picker-name">
                          {selectedProfile.browserName} {selectedProfile.displayName}
                        </span>
                        {selectedProfile.email && (
                          <span className="browser-import-picker-email">· {selectedProfile.email}</span>
                        )}
                      </span>
                    )}
                    <IconChevronRight size={14} className={dropdownOpen ? "is-rotated" : ""} />
                  </button>
                  {dropdownOpen && (
                    <div className="browser-import-dropdown" role="listbox">
                      {profiles.map((p) => {
                        const key = `${p.browserId}:${p.profileDir}`;
                        const active = key === selectedKey;
                        return (
                          <button
                            key={key}
                            type="button"
                            className={`browser-import-dropdown-item ${active ? "active" : ""}`}
                            onClick={() => {
                              setSelectedKey(key);
                              setDropdownOpen(false);
                            }}
                          >
                            <BrowserBrandIcon id={p.browserId} size={15} />
                            <span className="browser-import-picker-name">
                              {p.browserName} {p.displayName}
                            </span>
                            {p.email && (
                              <span className="browser-import-picker-email">· {p.email}</span>
                            )}
                            {active && <IconCheck size={13} />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              <div className="browser-import-group">
                <div className="browser-import-row">
                  <div className="browser-import-row-left">
                    <span className="browser-import-row-icon"><IconKey size={15} /></span>
                    <div>
                      <div className="browser-import-row-title">{t("import.categories.passwords.title")}</div>
                      <div className="browser-import-row-sub">
                        {selectedProfile?.unsupportedReasons?.passwords === "platform_unsupported"
                          ? t("import.categories.passwords.platformUnsupported")
                          : t("import.categories.passwords.sub")}{" "}
                        ·{" "}
                        <button
                          type="button"
                          className="browser-import-inline-link"
                          onClick={() => void handleImportPasswordCsv()}
                        >
                          {t("import.categories.passwords.importCsv")}
                        </button>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={catPasswords}
                    disabled={!selectedProfile?.available.passwords}
                    className={`browser-toggle ${catPasswords ? "on" : ""}`}
                    onClick={() => setCatPasswords((v) => !v)}
                  >
                    <span className="browser-toggle-knob" />
                  </button>
                </div>

                <div className="browser-import-row">
                  <div className="browser-import-row-left">
                    <span className="browser-import-row-icon"><IconCookie size={15} /></span>
                    <div>
                      <div className="browser-import-row-title">{t("import.categories.cookies.title")}</div>
                      <div className="browser-import-row-sub">
                        {selectedProfile?.unsupportedReasons?.cookies === "platform_unsupported"
                          ? t("import.categories.cookies.platformUnsupported")
                          : t("import.categories.cookies.sub")}
                      </div>
                    </div>
                  </div>
                  <div className="browser-import-row-right">
                    {selectedProfile?.available.cookies && (
                      <button
                        type="button"
                        className="browser-import-site-btn"
                        onClick={() => void openSitePicker()}
                      >
                        <span>{cookieScopeLabel}</span>
                        <IconChevronRight size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={catCookies}
                      disabled={!selectedProfile?.available.cookies}
                      className={`browser-toggle ${catCookies ? "on" : ""}`}
                      onClick={() => setCatCookies((v) => !v)}
                    >
                      <span className="browser-toggle-knob" />
                    </button>
                  </div>
                </div>

                <div className="browser-import-row">
                  <div className="browser-import-row-left">
                    <span className="browser-import-row-icon"><IconClock size={15} /></span>
                    <div>
                      <div className="browser-import-row-title">{t("import.categories.history.title")}</div>
                      <div className="browser-import-row-sub">{t("import.categories.history.sub")}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={catHistory}
                    disabled={!selectedProfile?.available.history}
                    className={`browser-toggle ${catHistory ? "on" : ""}`}
                    onClick={() => setCatHistory((v) => !v)}
                  >
                    <span className="browser-toggle-knob" />
                  </button>
                </div>

                <div className="browser-import-row is-disabled">
                  <div className="browser-import-row-left">
                    <span className="browser-import-row-icon"><IconPuzzle size={15} /></span>
                    <div>
                      <div className="browser-import-row-title">{t("import.categories.extensions.title")}</div>
                      <div className="browser-import-row-sub">{t("import.categories.extensions.sub")}</div>
                    </div>
                  </div>
                  <span className="pill-tag">{t("import.categories.extensions.badge")}</span>
                </div>
              </div>

              {selectedProfile && (
                <div className="browser-import-summary">
                  <div className="browser-import-summary-title">{t("import.summary.title")}</div>
                  <div className="browser-import-summary-row">
                    <span className="browser-import-summary-label">{t("import.summary.source")}</span>
                    <span className="browser-import-summary-value">
                      {selectedProfile.browserName} {selectedProfile.displayName}
                    </span>
                  </div>
                  <div className="browser-import-summary-row">
                    <span className="browser-import-summary-label">{t("import.summary.target")}</span>
                    <span className="browser-import-summary-value">{props.profileLabel}</span>
                  </div>
                  <div className="browser-import-summary-row">
                    <span className="browser-import-summary-label">{t("import.summary.willImport")}</span>
                    <span className="browser-import-summary-value">
                      {willImportLabels.length > 0 ? willImportLabels.join(" · ") : t("import.summary.none")}
                    </span>
                  </div>
                  <div className="browser-import-summary-row">
                    <span className="browser-import-summary-label">{t("import.summary.willSkip")}</span>
                    <span className="browser-import-summary-value">
                      {willSkipLabels.length > 0 ? willSkipLabels.join(" · ") : t("import.summary.none")}
                    </span>
                  </div>
                  {effectiveCookies && (
                    <div className="browser-import-summary-row">
                      <span className="browser-import-summary-label">{t("import.summary.selectedSites")}</span>
                      <span className={`browser-import-summary-value${cookiesMissingSites ? " is-warn" : ""}`}>
                        {cookiesMissingSites ? t("import.scope.selectRequired") : selectedSitesPreview}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {report && reportStatus && reportCounts && (
                <div
                  className={`browser-import-notice ${
                    reportStatus === "failed"
                      ? "is-error"
                      : reportStatus === "success"
                        ? "is-success"
                        : "is-warning"
                  }`}
                >
                  <div className="browser-import-result-head">
                    {reportStatus === "success"
                      ? t("import.result.statusSuccess")
                      : reportStatus === "partial"
                        ? t("import.result.statusPartial")
                        : reportStatus === "none"
                          ? t("import.result.statusNone")
                          : t("import.result.statusFailed")}
                  </div>
                  <div className="browser-import-result-metrics mono">
                    <span>{t("import.result.created")}: {reportCounts.created}</span>
                    <span>{t("import.result.updated")}: {reportCounts.updated}</span>
                    <span>{t("import.result.skipped")}: {reportCounts.skipped}</span>
                    <span>{t("import.result.failed")}: {reportCounts.failed}</span>
                  </div>
                  {(report.messages.length > 0 ? report.messages : report.error ? [report.error] : []).map((msg, idx) => (
                    <div key={idx}>{msg}</div>
                  ))}
                  {reportCounts.cookiesWritten > 0 && (
                    <div className="browser-import-result-note">
                      {t("import.result.loginNotVerified")}
                    </div>
                  )}
                  {hasV20Warning && (
                    <div className="browser-import-v20-hint">
                      {t("import.v20Hint")}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="browser-import-footer">
              <button
                type="button"
                className="btn"
                disabled={running || !bridge?.importCookieFile}
                onClick={() => void handleImportCookieFile()}
              >
                {t("import.footer.cookieFileBtn")}
              </button>
              <div className="browser-import-footer-right">
                <button type="button" className="btn" disabled={running} onClick={props.onClose}>
                  {reportStatus === "success" || reportStatus === "partial"
                    ? t("import.footer.done")
                    : t("import.footer.cancel")}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={running || !selectedProfile || !hasAnySelectedCategory || cookiesMissingSites}
                  onClick={() => void handleRunImport()}
                >
                  {running ? t("import.footer.importing") : t("import.footer.import")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
