import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  DEFAULT_BROWSER_DOWNLOAD_PREFERENCES,
  DEFAULT_BROWSER_PROXY,
  DEFAULT_BROWSER_SECURITY_GUARD,
  type BrowserPreferences,
  type BrowserPreferencesPatch,
  type BrowserProxyMode,
  type BrowserProxyProtocol,
  type BrowserProxyRuleConfig,
  type BrowserProxyTestResult,
  type BrowserSecurityNetworkPolicy,
  type DesktopBrowserBridge,
} from "@haoagent/shared";
import { BROWSER_PROFILES } from "./browser-utils.js";
import { IconFolder, IconRefresh } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

function getBridge(): DesktopBrowserBridge | null {
  if (typeof window === "undefined") return null;
  const b = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
  return b?.supported ? b : null;
}

export function BrowserHardeningSettings(props: {
  preferences: BrowserPreferences;
  onSave: (patch: BrowserPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const bridge = getBridge();
  const prefs = props.preferences;
  const proxy = prefs.proxy ?? DEFAULT_BROWSER_PROXY;
  const guard = prefs.securityGuard ?? DEFAULT_BROWSER_SECURITY_GUARD;
  const downloads = prefs.downloads ?? DEFAULT_BROWSER_DOWNLOAD_PREFERENCES;

  const [proxyDraft, setProxyDraft] = useState<BrowserProxyRuleConfig>(proxy);
  const [portDraft, setPortDraft] = useState(String(proxy.port ?? 1080));
  const [proxyPassword, setProxyPassword] = useState("");
  const [hasSavedSecret, setHasSavedSecret] = useState(false);
  const [testUrl, setTestUrl] = useState("https://www.bing.com/favicon.ico");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<BrowserProxyTestResult | null>(null);

  const [blockedText, setBlockedText] = useState((guard.blockedDomains ?? []).join("\n"));
  const [sensitiveText, setSensitiveText] = useState((guard.sensitiveDomains ?? []).join("\n"));
  const [maxSizeDraft, setMaxSizeDraft] = useState(String(downloads.maxFileSizeMb ?? 500));

  useEffect(() => {
    setProxyDraft(proxy);
    setPortDraft(String(proxy.port ?? 1080));
  }, [proxy]);
  useEffect(() => {
    setBlockedText((guard.blockedDomains ?? []).join("\n"));
    setSensitiveText((guard.sensitiveDomains ?? []).join("\n"));
  }, [guard.blockedDomains, guard.sensitiveDomains]);
  useEffect(() => {
    setMaxSizeDraft(String(downloads.maxFileSizeMb ?? 500));
  }, [downloads.maxFileSizeMb]);

  const refreshSecretStatus = useCallback(async () => {
    if (!bridge?.getProxySecretStatus) return;
    try {
      const res = await bridge.getProxySecretStatus(["persist:haoagent-browser-default"]);
      setHasSavedSecret(Boolean(res["persist:haoagent-browser-default"]));
    } catch {
      setHasSavedSecret(false);
    }
  }, [bridge]);

  useEffect(() => {
    void refreshSecretStatus();
  }, [refreshSecretStatus]);

  const saveProxy = async (next: BrowserProxyRuleConfig) => {
    setProxyDraft(next);
    await props.onSave({ proxy: next });
    if (bridge?.syncProxyConfig) {
      await bridge.syncProxyConfig({
        global: next,
        overrides: prefs.profileProxyOverrides ?? {},
      });
    }
  };

  const handleSaveProxyPassword = async () => {
    if (!bridge?.setProxyPassword || !proxyPassword.trim()) return;
    try {
      const res = await bridge.setProxyPassword("persist:haoagent-browser-default", proxyPassword);
      setHasSavedSecret(res.hasSecret);
      setProxyPassword("");
      props.onToast(t("browser.proxy.secretSavedToast"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("browser.saveFailed"));
    }
  };

  const handleClearProxyPassword = async () => {
    if (!bridge?.clearProxyPassword) return;
    await bridge.clearProxyPassword("persist:haoagent-browser-default");
    setHasSavedSecret(false);
    props.onToast(t("browser.proxy.secretClearedToast"));
  };

  const handleTestProxy = async () => {
    if (!bridge?.testProxy) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await bridge.testProxy({
        config: proxyDraft,
        testUrl: testUrl.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        resolvedProxy: "",
        latencyMs: 0,
        error: err instanceof Error ? err.message : t("browser.proxy.testFailed"),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleProfileOverrideChange = async (partition: string, mode: BrowserProxyMode | "inherit") => {
    const nextOverrides = { ...(prefs.profileProxyOverrides ?? {}) };
    if (mode === "inherit") {
      delete nextOverrides[partition];
    } else {
      nextOverrides[partition] = {
        ...(nextOverrides[partition] ?? DEFAULT_BROWSER_PROXY),
        mode,
      };
    }
    await props.onSave({ profileProxyOverrides: nextOverrides });
    if (bridge?.syncProxyConfig) {
      await bridge.syncProxyConfig({
        global: proxyDraft,
        overrides: nextOverrides,
      });
    }
  };

  const saveSecurity = async (patch: Partial<typeof guard>) => {
    const next = { ...guard, ...patch };
    await props.onSave({ securityGuard: next });
    if (bridge?.syncSecurityConfig) {
      await bridge.syncSecurityConfig({ guard: next });
    }
  };

  const saveDownloads = async (patch: Partial<typeof downloads>) => {
    const next = { ...downloads, ...patch };
    await props.onSave({ downloads: next });
    if (bridge?.syncDownloadPrefs) {
      await bridge.syncDownloadPrefs(next);
    }
  };

  const handleChooseDownloadDir = async () => {
    if (!bridge?.chooseDownloadDir) return;
    const pick = await bridge.chooseDownloadDir();
    if (pick.ok && pick.path) {
      await saveDownloads({ customDir: pick.path });
      props.onToast(t("common.saved"));
    }
  };

  const allProfiles = [
    ...BROWSER_PROFILES.map((p) => ({ partition: p.partition, label: t(`browser.profiles.${p.id}`, { defaultValue: p.id }) })),
    ...(prefs.customProfiles ?? []).map((p) => ({ partition: p.partition, label: p.name })),
  ];

  const PROXY_MODES: BrowserProxyMode[] = ["system", "direct", "custom", "pac", "remote-workspace"];
  const NETWORK_POLICIES: BrowserSecurityNetworkPolicy[] = ["strict", "balanced", "permissive"];

  return (
    <>
      {/* Module B: Network & Proxy */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title">{t("browser.proxy.title")}</div>
            <p className="settings-card-desc">{t("browser.proxy.description")}</p>
          </div>
        </div>

        <div className="settings-kv-list settings-card--mt">
          <div className="settings-kv-row">
            <span>{t("browser.proxy.modeLabel")}</span>
            <div className="settings-hstack settings-hstack--wrap">
              {PROXY_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`btn sm ${proxyDraft.mode === m ? "primary" : ""}`}
                  onClick={() => void saveProxy({ ...proxyDraft, mode: m })}
                >
                  {t(`browser.proxy.modes.${m}`)}
                </button>
              ))}
            </div>
          </div>

          {proxyDraft.mode === "custom" && (
            <>
              <div className="settings-kv-row">
                <span>{t("browser.proxy.endpointLabel")}</span>
                <div className="settings-hstack settings-hstack--wrap">
                  <InspectorCompactSelect
                    ariaLabel={t("browser.proxy.protocolLabel")}
                    value={proxyDraft.protocol}
                    options={[
                      { value: "socks5", label: "SOCKS5" },
                      { value: "socks4", label: "SOCKS4" },
                      { value: "https", label: "HTTPS" },
                      { value: "http", label: "HTTP" },
                    ]}
                    onChange={(val) =>
                      setProxyDraft((d) => ({ ...d, protocol: val as BrowserProxyProtocol }))
                    }
                  />
                  <input
                    type="text"
                    className="settings-input"
                    placeholder="127.0.0.1"
                    value={proxyDraft.host}
                    onChange={(e) => setProxyDraft((d) => ({ ...d, host: e.target.value }))}
                  />
                  <input
                    type="number"
                    className="settings-input"
                    style={{ width: 92 }}
                    min={1}
                    max={65535}
                    value={portDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setPortDraft(raw);
                      const n = Math.round(Number(raw));
                      if (Number.isInteger(n) && n >= 1 && n <= 65535) {
                        setProxyDraft((d) => ({ ...d, port: n }));
                      }
                    }}
                    onBlur={() => {
                      const n = Math.round(Number(portDraft));
                      const valid = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : proxyDraft.port || 1080;
                      setPortDraft(String(valid));
                      setProxyDraft((d) => ({ ...d, port: valid }));
                    }}
                  />
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => {
                      const n = Math.round(Number(portDraft));
                      const valid = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : proxyDraft.port || 1080;
                      setPortDraft(String(valid));
                      void saveProxy({ ...proxyDraft, port: valid });
                    }}
                  >
                    {t("common.save")}
                  </button>
                </div>
              </div>

              <div className="settings-kv-row">
                <span>{t("browser.proxy.authLabel")}</span>
                <div className="settings-hstack settings-hstack--wrap">
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={proxyDraft.authEnabled}
                      onChange={(e) => void saveProxy({ ...proxyDraft, authEnabled: e.target.checked })}
                    />
                    <span className="settings-switch-slider" />
                  </label>
                  {proxyDraft.authEnabled && (
                    <>
                      <input
                        type="text"
                        className="settings-input"
                        placeholder={t("browser.proxy.usernamePlaceholder")}
                        value={proxyDraft.username}
                        onChange={(e) => setProxyDraft((d) => ({ ...d, username: e.target.value }))}
                        onBlur={() => void saveProxy(proxyDraft)}
                      />
                      <input
                        type="password"
                        className="settings-input"
                        placeholder={
                          hasSavedSecret
                            ? t("browser.proxy.passwordSavedPlaceholder")
                            : t("browser.proxy.passwordPlaceholder")
                        }
                        value={proxyPassword}
                        onChange={(e) => setProxyPassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn sm"
                        disabled={!proxyPassword.trim()}
                        onClick={() => void handleSaveProxyPassword()}
                      >
                        {t("browser.proxy.savePassword")}
                      </button>
                      {hasSavedSecret && (
                        <button type="button" className="btn ghost sm" onClick={() => void handleClearProxyPassword()}>
                          {t("browser.proxy.clearPassword")}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              <div className="settings-kv-row">
                <span>{t("browser.proxy.bypassLabel")}</span>
                <input
                  type="text"
                  className="settings-input"
                  value={proxyDraft.bypassRules}
                  onChange={(e) => setProxyDraft((d) => ({ ...d, bypassRules: e.target.value }))}
                  onBlur={() => void saveProxy(proxyDraft)}
                />
              </div>

              {proxyDraft.protocol === "socks5" && (
                <div className="settings-kv-row">
                  <span>{t("browser.proxy.remoteDnsLabel")}</span>
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={proxyDraft.proxyDns}
                      onChange={(e) => void saveProxy({ ...proxyDraft, proxyDns: e.target.checked })}
                    />
                    <span className="settings-switch-slider" />
                  </label>
                </div>
              )}
            </>
          )}

          {proxyDraft.mode === "pac" && (
            <div className="settings-kv-row">
              <span>{t("browser.proxy.pacUrlLabel")}</span>
              <div className="settings-hstack">
                <input
                  type="text"
                  className="settings-input"
                  placeholder="https://example.com/proxy.pac"
                  value={proxyDraft.pacUrl}
                  onChange={(e) => setProxyDraft((d) => ({ ...d, pacUrl: e.target.value }))}
                />
                <button type="button" className="btn sm primary" onClick={() => void saveProxy(proxyDraft)}>
                  {t("common.save")}
                </button>
              </div>
            </div>
          )}

          {bridge?.testProxy && (
            <div className="settings-kv-row">
              <span>{t("browser.proxy.testLabel")}</span>
              <div className="settings-hstack settings-hstack--wrap">
                <input
                  type="text"
                  className="settings-input"
                  value={testUrl}
                  onChange={(e) => setTestUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="btn sm"
                  disabled={testing}
                  onClick={() => void handleTestProxy()}
                >
                  <IconRefresh size={13} />
                  <span>{testing ? t("browser.proxy.testing") : t("browser.proxy.testButton")}</span>
                </button>
                {testResult && (
                  <span className={`status-pill ${testResult.ok ? "ok" : ""}`}>
                    {testResult.ok
                      ? t("browser.proxy.testOk", {
                          ms: testResult.latencyMs,
                          rule: testResult.resolvedProxy || proxyDraft.mode,
                        })
                      : testResult.error || t("browser.proxy.testFailed")}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className="settings-kv-row">
            <span>{t("browser.proxy.profileOverridesLabel")}</span>
            <div className="settings-stack" style={{ gap: 6 }}>
              {allProfiles.map((p) => {
                const current = prefs.profileProxyOverrides?.[p.partition]?.mode ?? "inherit";
                return (
                  <div key={p.partition} className="settings-hstack">
                    <span className="settings-page-note">{p.label}</span>
                    <InspectorCompactSelect
                      ariaLabel={`${t("browser.proxy.profileOverridesLabel")} - ${p.label}`}
                      value={current}
                      options={[
                        { value: "inherit", label: t("browser.proxy.modes.inherit") },
                        ...PROXY_MODES.map((m) => ({
                          value: m,
                          label: t(`browser.proxy.modes.${m}`),
                        })),
                      ]}
                      onChange={(val) =>
                        void handleProfileOverrideChange(p.partition, val as BrowserProxyMode | "inherit")
                      }
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Module E: Security Access Guard */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title">{t("browser.securityGuard.title")}</div>
            <p className="settings-card-desc">{t("browser.securityGuard.description")}</p>
          </div>
        </div>
        <div className="settings-kv-list settings-card--mt">
          <div className="settings-kv-row">
            <span>{t("browser.securityGuard.networkPolicyLabel")}</span>
            <div className="settings-hstack settings-hstack--wrap">
              {NETWORK_POLICIES.map((pol) => (
                <button
                  key={pol}
                  type="button"
                  className={`btn sm ${guard.networkPolicy === pol ? "primary" : ""}`}
                  onClick={() => void saveSecurity({ networkPolicy: pol })}
                >
                  {t(`browser.securityGuard.policies.${pol}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.securityGuard.evalApprovalLabel")}</span>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={guard.requireApprovalForEval}
                onChange={(e) => void saveSecurity({ requireApprovalForEval: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.securityGuard.uploadGuardLabel")}</span>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={guard.uploadWorkspaceGuard}
                onChange={(e) => void saveSecurity({ uploadWorkspaceGuard: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.securityGuard.blockedDomainsLabel")}</span>
            <textarea
              className="settings-input"
              rows={3}
              placeholder="*.corp.internal"
              value={blockedText}
              onChange={(e) => setBlockedText(e.target.value)}
              onBlur={() =>
                void saveSecurity({
                  blockedDomains: blockedText
                    .split(/[\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.securityGuard.sensitiveDomainsLabel")}</span>
            <textarea
              className="settings-input"
              rows={3}
              placeholder="stripe.com"
              value={sensitiveText}
              onChange={(e) => setSensitiveText(e.target.value)}
              onBlur={() =>
                void saveSecurity({
                  sensitiveDomains: sensitiveText
                    .split(/[\n,]+/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }
            />
          </div>
        </div>
      </div>

      {/* Module D: Downloads */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title">{t("browser.downloads.title")}</div>
            <p className="settings-card-desc">{t("browser.downloads.description")}</p>
          </div>
        </div>
        <div className="settings-kv-list settings-card--mt">
          <div className="settings-kv-row">
            <span>{t("browser.downloads.dirLabel")}</span>
            <div className="settings-hstack">
              <span className="settings-page-note mono">
                {downloads.customDir || t("browser.downloads.defaultDirHint")}
              </span>
              {bridge?.chooseDownloadDir && (
                <button type="button" className="btn sm" onClick={() => void handleChooseDownloadDir()}>
                  <IconFolder size={13} />
                  <span>{t("browser.downloads.chooseDir")}</span>
                </button>
              )}
              {downloads.customDir && (
                <button type="button" className="btn ghost sm" onClick={() => void saveDownloads({ customDir: "" })}>
                  {t("browser.downloads.resetDir")}
                </button>
              )}
            </div>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.downloads.botAppDataLabel")}</span>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={downloads.saveBotDownloadsInAppData}
                onChange={(e) => void saveDownloads({ saveBotDownloadsInAppData: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.downloads.askManualLabel")}</span>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={downloads.askEachTimeForManual}
                onChange={(e) => void saveDownloads({ askEachTimeForManual: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>
          <div className="settings-kv-row">
            <span>{t("browser.downloads.maxSizeLabel")}</span>
            <div className="settings-hstack">
              <input
                type="number"
                className="settings-input"
                style={{ width: 100 }}
                min={1}
                max={10240}
                value={maxSizeDraft}
                onChange={(e) => setMaxSizeDraft(e.target.value)}
                onBlur={() => {
                  const n = Math.max(1, Math.min(10240, Math.round(Number(maxSizeDraft) || 500)));
                  setMaxSizeDraft(String(n));
                  void saveDownloads({ maxFileSizeMb: n });
                }}
              />
              <span className="settings-page-note">MB</span>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
