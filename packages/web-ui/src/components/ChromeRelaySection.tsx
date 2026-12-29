import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserBackendMode, BrowserPreferencesPatch, ChromeRelayStatus } from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { IconCopy, IconRefresh } from "../icons.js";

export function ChromeRelaySection(props: {
  browserBackend: BrowserBackendMode;
  onSave: (patch: BrowserPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [status, setStatus] = useState<ChromeRelayStatus | null>(null);
  const [token, setToken] = useState<string>("");
  const [showToken, setShowToken] = useState(false);
  const [rotating, setRotating] = useState(false);

  const refresh = useCallback(async (signal?: { cancelled: boolean }) => {
    try {
      const res = await api.getChromeRelayStatus();
      if (signal?.cancelled) return;
      setStatus(res.status);
      setToken(res.token ?? "");
    } catch {
      // Non-fatal polling error.
    }
  }, []);

  useEffect(() => {
    const signal = { cancelled: false };
    void refresh(signal);
    const timer = setInterval(() => void refresh(signal), 5000);
    return () => {
      signal.cancelled = true;
      clearInterval(timer);
    };
  }, [refresh]);

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(t("chromeRelay.copied"));
    } catch {
      props.onToast(t("chromeRelay.copyFailed"));
    }
  };

  const handleRotate = async () => {
    const ok = await confirmDialog(t("chromeRelay.rotateConfirm"));
    if (!ok) return;
    setRotating(true);
    try {
      const res = await api.rotateChromeRelayToken();
      setToken(res.token);
      setStatus(res.status);
      props.onToast(t("chromeRelay.rotated"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("chromeRelay.rotateFailed"));
    } finally {
      setRotating(false);
    }
  };

  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <div>
          <div className="settings-card-title-row">
            <span className="settings-card-title">{t("chromeRelay.title")}</span>
          </div>
          <p className="settings-card-desc">{t("chromeRelay.description")}</p>
        </div>
        <div className="settings-card-actions">
          <button type="button" className="btn sm" onClick={() => void refresh()}>
            <IconRefresh size={14} />
            <span>{t("chromeRelay.refresh")}</span>
          </button>
        </div>
      </div>

      <div className="settings-kv-list settings-card--mt">
        <div className="settings-kv-row">
          <span>{t("chromeRelay.statusLabel")}</span>
          <div className="settings-hstack settings-hstack--wrap">
            <span className={`status-pill ${status?.connected ? "ok" : ""}`}>
              {status?.connected ? t("chromeRelay.connected") : t("chromeRelay.disconnected")}
            </span>
            {status?.extensionVersion && (
              <span className="settings-page-note">v{status.extensionVersion}</span>
            )}
            {status?.tabGroupId !== undefined && (
              <span className="settings-page-note">
                {t("chromeRelay.groupLabel", { id: status.tabGroupId })}
              </span>
            )}
          </div>
        </div>

        <div className="settings-kv-row">
          <span>{t("chromeRelay.backendLabel")}</span>
          <div className="settings-hstack settings-hstack--wrap">
            <label className="settings-check">
              <input
                type="radio"
                name="browser-backend"
                checked={props.browserBackend !== "system-chrome"}
                onChange={() => {
                  void props.onSave({ browserBackend: "embedded" }).catch((err) => {
                    props.onToast(err instanceof Error ? err.message : t("chromeRelay.rotateFailed"));
                  });
                }}
              />
              <span>{t("chromeRelay.backendEmbedded")}</span>
            </label>
            <label
              className="settings-check"
              style={!status?.connected && props.browserBackend !== "system-chrome" ? { opacity: 0.6 } : undefined}
              title={!status?.connected ? t("chromeRelay.backendSystemChromeOfflineFallback") : undefined}
            >
              <input
                type="radio"
                name="browser-backend"
                checked={props.browserBackend === "system-chrome"}
                disabled={!status?.connected && props.browserBackend !== "system-chrome"}
                onChange={() => {
                  void props.onSave({ browserBackend: "system-chrome" }).catch((err) => {
                    props.onToast(err instanceof Error ? err.message : t("chromeRelay.rotateFailed"));
                  });
                }}
              />
              <span>{t("chromeRelay.backendSystemChrome")}</span>
              {!status?.connected && (
                <span className="settings-mini-pill">{t("chromeRelay.offlineBadge")}</span>
              )}
            </label>
          </div>
        </div>

        {status?.wsUrl && (
          <div className="settings-kv-row">
            <span>{t("chromeRelay.wsUrlLabel")}</span>
            <div className="settings-hstack settings-hstack--wrap">
              <code className="settings-code-inline">{status.wsUrl}</code>
              <button type="button" className="btn sm" onClick={() => void copyText(status.wsUrl!)}>
                <IconCopy size={13} />
              </button>
            </div>
          </div>
        )}

        {token && (
          <div className="settings-kv-row">
            <span>{t("chromeRelay.tokenLabel")}</span>
            <div className="settings-hstack settings-hstack--wrap">
              <code className="settings-code-inline">{showToken ? token : "••••••••••••••••"}</code>
              <button type="button" className="btn sm" onClick={() => setShowToken((v) => !v)}>
                {showToken ? t("chromeRelay.hide") : t("chromeRelay.show")}
              </button>
              <button type="button" className="btn sm" onClick={() => void copyText(token)}>
                <IconCopy size={13} />
              </button>
              <button type="button" className="btn sm" disabled={rotating} onClick={() => void handleRotate()}>
                {t("chromeRelay.rotate")}
              </button>
            </div>
          </div>
        )}
      </div>

      <p className="settings-page-note settings-page-note--mt">{t("chromeRelay.installGuide")}</p>
    </div>
  );
}
