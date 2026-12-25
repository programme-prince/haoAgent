import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { IconExternalLink, IconRefresh, IconTrash } from "../icons.js";
import { formatDateTime } from "../i18n/format.js";
import { readLanguagePref, resolveLocale } from "../i18n/index.js";

interface OAuthStatusRow {
  id: string;
  serverName: string;
  oauthEnabled: boolean;
  authorized: boolean;
  issuerUrl?: string;
  expiresAt?: number;
  updatedAt?: string;
  scope?: string;
  expired?: boolean;
  lastRefreshError?: string;
}

export function McpOAuthSection(props: { onToast: (msg: string) => void }) {
  const { t } = useTranslation("settings");
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const [statuses, setStatuses] = useState<OAuthStatusRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [busyServer, setBusyServer] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const res = await api.getMcpOAuthStatus();
      setStatuses(res.statuses);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("mcpOAuth.loadFailed");
      setLoadError(msg);
      onToastRef.current(msg);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleStart = async (row: OAuthStatusRow) => {
    setBusyServer(row.serverName);
    try {
      const res = await api.startMcpOAuth({ mcpId: row.id });
      window.open(res.authUrl, "_blank", "noopener,noreferrer");
      props.onToast(t("mcpOAuth.openedBrowser"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("mcpOAuth.startFailed"));
    } finally {
      setBusyServer(null);
    }
  };

  const handleRefreshToken = async (row: OAuthStatusRow) => {
    setBusyServer(row.serverName);
    try {
      const res = await api.refreshMcpOAuth(row.serverName);
      if (res.ok) {
        props.onToast(t("mcpOAuth.refreshed"));
      } else {
        props.onToast(res.error || t("mcpOAuth.refreshFailed"));
      }
      await refresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("mcpOAuth.refreshFailed"));
    } finally {
      setBusyServer(null);
    }
  };

  const handleDisconnect = async (row: OAuthStatusRow) => {
    const ok = await confirmDialog(`${t("mcpOAuth.disconnect")} ${row.serverName}?`);
    if (!ok) return;
    setBusyServer(row.serverName);
    try {
      await api.deleteMcpOAuthToken(row.serverName);
      onToastRef.current(t("mcpOAuth.disconnected"));
      await refresh();
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("mcpOAuth.disconnectFailed"));
    } finally {
      setBusyServer(null);
    }
  };

  if (statuses.length === 0 && !loading && !loadError) return null;

  return (
    <div className="mcp-block" style={{ marginTop: 18 }}>
      <div className="mcp-block-head">
        <div>
          <h4>{t("mcpOAuth.title")}</h4>
          <p>{t("mcpOAuth.description")}</p>
        </div>
        <button type="button" className="btn sm" onClick={() => void refresh()} disabled={loading}>
          <IconRefresh size={14} />
          <span>{t("mcpOAuth.refresh")}</span>
        </button>
      </div>
      <div className="mcp-server-stack">
        {loadError && statuses.length === 0 && (
          <div style={{ fontSize: 12, color: "var(--color-error)" }}>{loadError}</div>
        )}
        {statuses.map((row) => (
          <div key={row.id} className="settings-kv-row" style={{ gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <strong>{row.serverName}</strong>
                <span className={`status-pill ${row.authorized && !row.expired ? "ok" : row.expired ? "warn" : ""}`}>
                  {row.authorized
                    ? row.expired
                      ? t("mcpOAuth.statusExpired")
                      : t("mcpOAuth.statusConnected")
                    : t("mcpOAuth.statusDisconnected")}
                </span>
              </div>
              {row.expiresAt && (
                <span style={{ fontSize: 11, color: "var(--color-secondary)" }}>
                  {t("mcpOAuth.expiresAt", { time: formatDateTime(row.expiresAt, resolveLocale(readLanguagePref())) })}
                </span>
              )}
              {row.lastRefreshError && (
                <span style={{ fontSize: 11, color: "var(--color-error)" }}>
                  {row.lastRefreshError}
                </span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                className="btn sm primary"
                disabled={busyServer === row.serverName}
                onClick={() => void handleStart(row)}
              >
                <IconExternalLink size={13} />
                <span>{t("mcpOAuth.authorize")}</span>
              </button>
              {row.authorized && (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busyServer === row.serverName}
                    onClick={() => void handleRefreshToken(row)}
                  >
                    <IconRefresh size={13} />
                    <span>{t("mcpOAuth.refreshToken")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busyServer === row.serverName}
                    onClick={() => void handleDisconnect(row)}
                  >
                    <IconTrash size={13} />
                    <span>{t("mcpOAuth.disconnect")}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
