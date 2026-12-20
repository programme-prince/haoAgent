import React, { useEffect, useMemo, useState } from "react";
import type {
  BrowserImportCookieSite,
  BrowserImportProfile,
  BrowserImportResult,
  BrowserImportSourceId,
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

export function BrowserDataImportModal(props: {
  partition: string;
  profileLabel: string;
  onClose: () => void;
  onHistoryImported: () => void;
  onToast: (msg: string) => void;
}) {
  const bridge = getDesktopBrowserBridge();
  const [profiles, setProfiles] = useState<BrowserImportProfile[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(true);
  const [selectedKey, setSelectedKey] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);

  const [catPasswords, setCatPasswords] = useState(false);
  const [catCookies, setCatCookies] = useState(true);
  const [catHistory, setCatHistory] = useState(true);

  const [sitePickerOpen, setSitePickerOpen] = useState(false);
  const [loadingSites, setLoadingSites] = useState(false);
  const [sites, setSites] = useState<BrowserImportCookieSite[]>([]);
  const [siteError, setSiteError] = useState("");
  const [siteQuery, setSiteQuery] = useState("");
  const [selectedSites, setSelectedSites] = useState<Set<string> | null>(null);

  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<BrowserImportResult | null>(null);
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
        if (active) props.onToast(err instanceof Error ? err.message : "探测本地浏览器失败");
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

  useEffect(() => {
    setSelectedSites(null);
    setSites([]);
    setSiteError("");
    setSitePickerOpen(false);
    setReport(null);
  }, [selectedKey]);

  const openSitePicker = async () => {
    if (!selectedProfile || !bridge?.listImportCookieSites) return;
    setSitePickerOpen(true);
    if (sites.length > 0) return;
    setLoadingSites(true);
    setSiteError("");
    try {
      const res = await bridge.listImportCookieSites({
        browserId: selectedProfile.browserId,
        profileDir: selectedProfile.profileDir,
      });
      if (res.error) setSiteError(res.error);
      setSites(res.sites ?? []);
    } catch (err) {
      setSiteError(err instanceof Error ? err.message : "扫描 Cookie 站点失败");
    } finally {
      setLoadingSites(false);
    }
  };

  const filteredSites = useMemo(() => {
    const q = siteQuery.trim().toLowerCase();
    if (!q) return sites;
    return sites.filter((s) => s.domain.toLowerCase().includes(q));
  }, [sites, siteQuery]);

  const toggleSite = (domain: string) => {
    setSelectedSites((prev) => {
      const next = new Set(prev ?? sites.map((s) => s.domain));
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const handleImportCookieFile = async () => {
    if (!bridge?.importCookieFile) {
      props.onToast("Cookie 文件导入仅在桌面端可用");
      return;
    }
    setRunning(true);
    try {
      const res = await bridge.importCookieFile(props.partition);
      if (res.cancelled) return;
      if (res.ok) {
        props.onToast(`已从 ${res.format} 文件导入 ${res.imported} 条 Cookie`);
        recordImport({
          sourceLabel: `Cookie 文件（${res.format || "file"}）`,
          importedAt: Date.now(),
          cookiesImported: res.imported,
        });
        setReport({
          ok: true,
          browserName: "Cookie 文件",
          profileName: res.format || "file",
          cookies: { imported: res.imported, skipped: res.skipped, failed: res.failed },
          messages: [`已成功从 ${res.format} 文件导入 ${res.imported} 条 Cookie${res.skipped > 0 ? `，跳过 ${res.skipped} 条` : ""}`],
        });
      } else {
        props.onToast(res.error || "Cookie 文件导入失败");
        setReport({
          ok: false,
          browserName: "Cookie 文件",
          profileName: "file",
          error: res.error,
          messages: [res.error || "Cookie 文件导入失败"],
        });
      }
    } finally {
      setRunning(false);
    }
  };

  const handleImportPasswordCsv = async () => {
    if (!bridge?.importPasswordCsv) {
      props.onToast("密码 CSV 导入仅在桌面端可用");
      return;
    }
    setRunning(true);
    try {
      const res = await bridge.importPasswordCsv();
      if (res.cancelled) return;
      if (res.ok) {
        const count = res.imported > 0 ? Math.floor(res.imported) >>> 0 : 0;
        props.onToast(`已从 CSV 安全导入 ${count} 条密码`);
        recordImport({
          sourceLabel: "密码 CSV 文件",
          importedAt: Date.now(),
          autofillImported: count,
        });
        setReport({
          ok: true,
          browserName: "密码 CSV",
          profileName: "csv",
          passwords: { imported: count, skipped: res.skipped, failed: 0 },
          messages: [`已从 CSV 安全导入 ${count} 条密码（使用系统 safeStorage 加密保存）`],
        });
      } else {
        props.onToast(res.error || "密码 CSV 导入失败");
      }
    } finally {
      setRunning(false);
    }
  };

  const effectivePasswords = catPasswords && Boolean(selectedProfile?.available.passwords);
  const effectiveCookies = catCookies && Boolean(selectedProfile?.available.cookies);
  const effectiveHistory = catHistory && Boolean(selectedProfile?.available.history);
  const hasAnySelectedCategory = effectivePasswords || effectiveCookies || effectiveHistory;

  const handleRunImport = async () => {
    if (!selectedProfile || !bridge?.runBrowserImport) return;
    if (!hasAnySelectedCategory) {
      props.onToast("请至少选择一项当前配置可用的数据");
      return;
    }
    setRunning(true);
    setReport(null);
    try {
      const cookieSites = selectedSites ? Array.from(selectedSites) : undefined;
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
            sourceLabel: `${selectedProfile.browserName} ${selectedProfile.displayName}`,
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
      if (res.ok) {
        props.onToast("浏览器数据导入完成");
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "导入失败");
    } finally {
      setRunning(false);
    }
  };

  const hasV20Warning = Boolean(
    (report?.cookies?.v20SkippedCount ?? 0) > 0 || (report?.passwords?.v20SkippedCount ?? 0) > 0
  );

  const cookieScopeLabel = selectedSites
    ? selectedSites.size === 0
      ? "未选择站点"
      : `已选 ${selectedSites.size} 个站点`
    : "所有网站";

  return (
    <div
      className="browser-import-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="从浏览器导入"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !running) props.onClose();
      }}
    >
      <div className="browser-import-modal">
        <div className="browser-import-head">
          <div>
            <h2 className="browser-import-title">
              {sitePickerOpen ? "选择要导入 Cookie 的网站" : "从浏览器导入"}
            </h2>
            <p className="browser-import-sub">
              {sitePickerOpen
                ? `${selectedProfile?.browserName ?? ""} ${selectedProfile?.displayName ?? ""}`
                : `选择要导入内置浏览器的数据（目标配置：${props.profileLabel}）`}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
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
                  placeholder="筛选域名（如 github.com）…"
                  value={siteQuery}
                  onChange={(e) => setSiteQuery(e.target.value)}
                />
              </div>
              <button type="button" className="btn sm" onClick={() => setSelectedSites(null)}>
                全选
              </button>
              <button type="button" className="btn sm" onClick={() => setSelectedSites(new Set())}>
                清空
              </button>
            </div>
            {loadingSites ? (
              <div className="browser-import-empty">正在扫描 Cookie 站点…</div>
            ) : siteError ? (
              <div className="browser-import-notice is-warning">{siteError}</div>
            ) : filteredSites.length === 0 ? (
              <div className="browser-import-empty">未找到匹配的 Cookie 站点</div>
            ) : (
              <div className="browser-import-sites-list">
                {filteredSites.map((site) => {
                  const checked = selectedSites === null || selectedSites.has(site.domain);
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
                完成选择
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="browser-import-body">
              {lastImport && (
                <div className="browser-import-last-record">
                  <div className="browser-import-last-head">
                    <span className="browser-import-last-title">上次导入：{lastImport.sourceLabel}</span>
                    <span className="browser-import-last-time mono">{formatImportTimestamp(lastImport.importedAt)}</span>
                  </div>
                  <div className="browser-import-last-counts">
                    {typeof lastImport.cookiesImported === "number" && (
                      <span>Cookie {lastImport.cookiesImported} 条</span>
                    )}
                    {(lastImport.cookiesV20Skipped ?? 0) > 0 && (
                      <span className="is-warn">跳过 v20 Cookie {lastImport.cookiesV20Skipped} 条</span>
                    )}
                    {typeof lastImport.historyImported === "number" && (
                      <span>浏览记录 {lastImport.historyImported} 条</span>
                    )}
                    {typeof lastImport.autofillImported === "number" && (
                      <span>密码 {lastImport.autofillImported} 条</span>
                    )}
                    {(lastImport.autofillV20Skipped ?? 0) > 0 && (
                      <span className="is-warn">跳过 v20 密码 {lastImport.autofillV20Skipped} 条</span>
                    )}
                  </div>
                </div>
              )}
              <label className="browser-import-field-label">来源浏览器配置</label>
              {loadingProfiles ? (
                <div className="browser-import-picker-btn is-disabled">正在探测本地浏览器…</div>
              ) : profiles.length === 0 ? (
                <div className="browser-import-notice">
                  未检测到本地 Chrome / Edge / Brave / Firefox 配置，仍可通过左下角「Cookie 文件...」导入。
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
                      <div className="browser-import-row-title">已保存的密码</div>
                      <div className="browser-import-row-sub">
                        加密保存在本机（不对 AI 暴露）·{" "}
                        <button
                          type="button"
                          className="browser-import-inline-link"
                          onClick={() => void handleImportPasswordCsv()}
                        >
                          从 CSV 导入…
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
                      <div className="browser-import-row-title">Cookie</div>
                      <div className="browser-import-row-sub">保持网站登录状态</div>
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
                      <div className="browser-import-row-title">浏览记录</div>
                      <div className="browser-import-row-sub">用于地址栏补全与新标签常用站点</div>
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
                      <div className="browser-import-row-title">扩展程序</div>
                      <div className="browser-import-row-sub">即将支持（按需加载本地解包 MV3 扩展）</div>
                    </div>
                  </div>
                  <span className="pill-tag">即将支持</span>
                </div>
              </div>

              {report && (report.messages.length > 0 || report.error || hasV20Warning) && (
                <div
                  className={`browser-import-notice ${
                    report.locked || (!report.ok && !hasV20Warning)
                      ? "is-error"
                      : hasV20Warning
                        ? "is-warning"
                        : "is-success"
                  }`}
                >
                  {(report.messages.length > 0 ? report.messages : [report.error || "导入未完成"]).map((msg, idx) => (
                    <div key={idx}>{msg}</div>
                  ))}
                  {hasV20Warning && (
                    <div className="browser-import-v20-hint">
                      提示：Chrome 127+ / Edge 新写入的 Cookie 使用应用绑定加密（v20）。可使用 Cookie-Editor 扩展导出 JSON 后点击左下角「Cookie 文件...」导入。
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
                Cookie 文件…
              </button>
              <div className="browser-import-footer-right">
                <button type="button" className="btn" disabled={running} onClick={props.onClose}>
                  {report?.ok ? "完成" : "取消"}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={running || !selectedProfile || !hasAnySelectedCategory}
                  onClick={() => void handleRunImport()}
                >
                  {running ? "正在导入…" : "导入"}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
