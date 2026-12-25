import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotConfig,
  ChannelRecord,
  ImChannelMappingRecord,
  ImGatewayPlatformStatus,
  ImGatewayPreferences,
  ImGatewayPreferencesPatch,
  ImPlatform,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

export function IntegrationsSettings(props: {
  preferences?: ImGatewayPreferences;
  bots: BotConfig[];
  channels: ChannelRecord[];
  onSave: (patch: ImGatewayPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const prefs = props.preferences;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [tgEnabled, setTgEnabled] = useState(Boolean(prefs?.telegram.enabled));
  const [tgTokenDraft, setTgTokenDraft] = useState("");
  const [fsEnabled, setFsEnabled] = useState(Boolean(prefs?.feishu.enabled));
  const [fsAppId, setFsAppId] = useState(prefs?.feishu.appId ?? "");
  const [fsSecretDraft, setFsSecretDraft] = useState("");
  const [notifyOnBotReply, setNotifyOnBotReply] = useState(prefs?.notifyOnBotReply ?? true);
  const [notifyOnApproval, setNotifyOnApproval] = useState(prefs?.notifyOnApproval ?? true);
  const [saving, setSaving] = useState(false);

  const [statuses, setStatuses] = useState<ImGatewayPlatformStatus[]>([]);
  const [mappings, setMappings] = useState<ImChannelMappingRecord[]>([]);
  const [newPlatform, setNewPlatform] = useState<ImPlatform>("telegram");
  const [newExternalId, setNewExternalId] = useState("");
  const [newBotId, setNewBotId] = useState(props.bots[0]?.id ?? "");
  const [newChannelId, setNewChannelId] = useState(props.channels.find((c) => !c.archived)?.id ?? "");

  useEffect(() => {
    setTgEnabled(Boolean(prefs?.telegram.enabled));
    setFsEnabled(Boolean(prefs?.feishu.enabled));
    setFsAppId(prefs?.feishu.appId ?? "");
    setNotifyOnBotReply(prefs?.notifyOnBotReply ?? true);
    setNotifyOnApproval(prefs?.notifyOnApproval ?? true);
  }, [prefs]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!props.bots.some((b) => b.id === newBotId)) {
      setNewBotId(props.bots[0]?.id ?? "");
    }
  }, [props.bots, newBotId]);

  useEffect(() => {
    const active = props.channels.filter((c) => !c.archived);
    if (!active.some((c) => c.id === newChannelId)) {
      setNewChannelId(active[0]?.id ?? "");
    }
  }, [props.channels, newChannelId]);

  const refresh = useCallback(async () => {
    try {
      const [stRes, mpRes] = await Promise.all([api.getImGatewaysStatus(), api.listImMappings()]);
      setStatuses(stRes.platforms);
      setMappings(mpRes.mappings);
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("integrations.loadFailed"));
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveConfig = async (extra?: ImGatewayPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave({
        telegram: {
          enabled: tgEnabled,
          ...(tgTokenDraft.trim() ? { botToken: tgTokenDraft.trim() } : {}),
          ...(extra?.telegram ?? {}),
        },
        feishu: {
          enabled: fsEnabled,
          appId: fsAppId.trim(),
          ...(fsSecretDraft.trim() ? { appSecret: fsSecretDraft.trim() } : {}),
          ...(extra?.feishu ?? {}),
        },
        notifyOnBotReply,
        notifyOnApproval,
      });
      setTgTokenDraft("");
      setFsSecretDraft("");
      onToastRef.current(t("integrations.saved"));
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => void refresh(), 500);
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("integrations.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const clearSecretOnly = async (patch: ImGatewayPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave(patch);
      onToastRef.current(t("integrations.saved"));
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => void refresh(), 500);
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("integrations.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleAddMapping = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newExternalId.trim() || !newBotId || !newChannelId) return;
    try {
      await api.saveImMapping({
        platform: newPlatform,
        externalId: newExternalId.trim(),
        botId: newBotId,
        channelId: newChannelId,
      });
      setNewExternalId("");
      props.onToast(t("integrations.mappingAdded"));
      await refresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("integrations.saveFailed"));
    }
  };

  const handleDeleteMapping = async (id: string) => {
    try {
      await api.deleteImMapping(id);
      await refresh();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("integrations.saveFailed"));
    }
  };

  const activeChannels = props.channels.filter((c) => !c.archived);
  const tgStatus = statuses.find((s) => s.platform === "telegram");
  const fsStatus = statuses.find((s) => s.platform === "feishu");

  return (
    <div className="settings-section">
      <div className="mcp-page-header">
        <h3>{t("integrations.title")}</h3>
        <p>{t("integrations.description")}</p>
      </div>

      {/* Telegram */}
      <div className="mcp-block">
        <div className="mcp-block-head">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <h4>{t("integrations.telegramTitle")}</h4>
            <span className={`status-pill ${tgStatus?.running ? "ok" : ""}`}>
              {tgStatus?.running ? t("integrations.running") : t("integrations.stopped")}
            </span>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={tgEnabled} onChange={(e) => setTgEnabled(e.target.checked)} />
            <span>{t("integrations.enable")}</span>
          </label>
        </div>
        <p style={{ fontSize: 12, color: "var(--color-secondary)", marginBottom: 8 }}>
          {t("integrations.telegramHint")}
        </p>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input
            type="password"
            style={{ flex: 1, minWidth: 220 }}
            value={tgTokenDraft}
            onChange={(e) => setTgTokenDraft(e.target.value)}
            placeholder={
              prefs?.telegram.hasBotToken
                ? t("integrations.tokenConfiguredPlaceholder")
                : t("integrations.tokenPlaceholder")
            }
          />
          {prefs?.telegram.hasBotToken && (
            <button
              type="button"
              className="btn sm"
              disabled={saving}
              onClick={() => void clearSecretOnly({ telegram: { clearBotToken: true } })}
            >
              {t("integrations.clearSecret")}
            </button>
          )}
        </div>
        {tgStatus?.lastError && (
          <div style={{ fontSize: 11, color: "var(--color-error)", marginTop: 6 }}>
            {tgStatus.lastError}
          </div>
        )}
      </div>

      {/* Feishu */}
      <div className="mcp-block" style={{ marginTop: 16 }}>
        <div className="mcp-block-head">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <h4>{t("integrations.feishuTitle")}</h4>
            <span className={`status-pill ${fsStatus?.running ? "ok" : ""}`}>
              {fsStatus?.running ? t("integrations.running") : t("integrations.stopped")}
            </span>
            <span className="status-pill">{t("integrations.outboundOnly")}</span>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
            <input type="checkbox" checked={fsEnabled} onChange={(e) => setFsEnabled(e.target.checked)} />
            <span>{t("integrations.enable")}</span>
          </label>
        </div>
        <p style={{ fontSize: 12, color: "var(--color-secondary)", marginBottom: 8 }}>
          {t("integrations.feishuHint")}
        </p>
        <div style={{ display: "grid", gap: 8 }}>
          <input
            type="text"
            value={fsAppId}
            onChange={(e) => setFsAppId(e.target.value)}
            placeholder={t("integrations.feishuAppIdPlaceholder")}
          />
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <input
              type="password"
              style={{ flex: 1, minWidth: 220 }}
              value={fsSecretDraft}
              onChange={(e) => setFsSecretDraft(e.target.value)}
              placeholder={
                prefs?.feishu.hasAppSecret
                  ? t("integrations.secretConfiguredPlaceholder")
                  : t("integrations.feishuSecretPlaceholder")
              }
            />
            {prefs?.feishu.hasAppSecret && (
              <button
                type="button"
                className="btn sm"
                disabled={saving}
                onClick={() => void clearSecretOnly({ feishu: { clearAppSecret: true } })}
              >
                {t("integrations.clearSecret")}
              </button>
            )}
          </div>
        </div>
        {fsStatus?.lastError && (
          <div style={{ fontSize: 11, color: "var(--color-error)", marginTop: 6 }}>
            {fsStatus.lastError}
          </div>
        )}
      </div>

      {/* Notifications & Save */}
      <div className="mcp-block" style={{ marginTop: 16 }}>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 10 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={notifyOnBotReply}
              onChange={(e) => setNotifyOnBotReply(e.target.checked)}
            />
            <span>{t("integrations.notifyOnBotReply")}</span>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={notifyOnApproval}
              onChange={(e) => setNotifyOnApproval(e.target.checked)}
            />
            <span>{t("integrations.notifyOnApproval")}</span>
          </label>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="btn primary sm" disabled={saving} onClick={() => void saveConfig()}>
            {t("integrations.saveAndReconnect")}
          </button>
          <button type="button" className="btn sm" onClick={() => void refresh()}>
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      {/* Mappings */}
      <div className="mcp-block" style={{ marginTop: 18 }}>
        <h4>{t("integrations.mappingsTitle")}</h4>
        <p style={{ fontSize: 12, color: "var(--color-secondary)", marginBottom: 8 }}>
          {t("integrations.mappingsDesc")}
        </p>
        {mappings.length > 0 && (
          <div className="mcp-server-stack" style={{ marginBottom: 10 }}>
            {mappings.map((m) => (
              <div key={m.id} className="settings-kv-row">
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className="status-pill">{m.platform}</span>
                  <code style={{ fontSize: 12 }}>{m.externalId}</code>
                  <span style={{ fontSize: 12, color: "var(--color-secondary)" }}>
                    → {props.bots.find((b) => b.id === m.botId)?.name || m.botId} · {props.channels.find((c) => c.id === m.channelId)?.name || m.channelId}
                  </span>
                </div>
                <button type="button" className="btn sm" onClick={() => void handleDeleteMapping(m.id)}>
                  <IconTrash size={14} />
                </button>
              </div>
            ))}
          </div>
        )}
        <form onSubmit={(e) => void handleAddMapping(e)} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <InspectorCompactSelect
            value={newPlatform}
            options={[
              { value: "telegram", label: "Telegram" },
              { value: "feishu", label: t("integrations.feishuName") },
            ]}
            onChange={(val) => setNewPlatform(val as ImPlatform)}
          />
          <input
            type="text"
            value={newExternalId}
            onChange={(e) => setNewExternalId(e.target.value)}
            placeholder={t("integrations.externalIdPlaceholder")}
            style={{ minWidth: 160 }}
          />
          <InspectorCompactSelect
            value={newBotId}
            options={props.bots.map((b) => ({ value: b.id, label: b.name }))}
            onChange={(val) => setNewBotId(val)}
          />
          <InspectorCompactSelect
            value={newChannelId}
            options={activeChannels.map((c) => ({ value: c.id, label: c.name }))}
            onChange={(val) => setNewChannelId(val)}
          />
          <button type="submit" className="btn primary sm" disabled={!newExternalId.trim() || !newBotId || !newChannelId}>
            <IconPlus size={14} />
            <span>{t("integrations.addMapping")}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
