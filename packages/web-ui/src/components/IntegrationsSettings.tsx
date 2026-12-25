import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotConfig,
  ChannelRecord,
  FeishuChatSummary,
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
  const [feishuChats, setFeishuChats] = useState<FeishuChatSummary[]>([]);
  const [feishuChatsLoading, setFeishuChatsLoading] = useState(false);
  const [feishuChatsLoaded, setFeishuChatsLoaded] = useState(false);
  const [feishuChatsError, setFeishuChatsError] = useState<string | undefined>(undefined);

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
      setFeishuChats([]);
      setFeishuChatsLoaded(false);
      setFeishuChatsError(undefined);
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
      if (patch.feishu) {
        setFeishuChats([]);
        setFeishuChatsLoaded(false);
        setFeishuChatsError(undefined);
      }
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

  const refreshFeishuChats = useCallback(async () => {
    setFeishuChatsLoading(true);
    setFeishuChatsError(undefined);
    try {
      const res = await api.listFeishuChats();
      setFeishuChats(res.chats);
      setFeishuChatsError(res.error);
      setFeishuChatsLoaded(true);
    } catch (err) {
      setFeishuChats([]);
      setFeishuChatsError(err instanceof Error ? err.message : t("integrations.loadFailed"));
      setFeishuChatsLoaded(true);
    } finally {
      setFeishuChatsLoading(false);
    }
  }, [t]);

  const activeChannels = props.channels.filter((c) => !c.archived);
  const tgStatus = statuses.find((s) => s.platform === "telegram");
  const fsStatus = statuses.find((s) => s.platform === "feishu");

  useEffect(() => {
    if (newPlatform === "feishu" && fsStatus?.running && !feishuChatsLoaded && !feishuChatsLoading) {
      void refreshFeishuChats();
    }
  }, [newPlatform, fsStatus?.running, feishuChatsLoaded, feishuChatsLoading, refreshFeishuChats]);

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("integrations.title")}</h3>
          <p className="settings-desc">{t("integrations.description")}</p>
        </div>
      </div>

      {/* Telegram */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("integrations.telegramTitle")}</span>
              <span className={`status-pill ${tgStatus?.running ? "ok" : ""}`}>
                {tgStatus?.running ? t("integrations.running") : t("integrations.stopped")}
              </span>
            </div>
            <p className="settings-card-desc">{t("integrations.telegramHint")}</p>
          </div>
          <label className="settings-check">
            <input type="checkbox" checked={tgEnabled} onChange={(e) => setTgEnabled(e.target.checked)} />
            <span>{t("integrations.enable")}</span>
          </label>
        </div>
        <div className="settings-hstack settings-hstack--wrap settings-card--mt">
          <input
            type="password"
            className="input settings-grow-input"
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
          <p className="settings-error-note">{tgStatus.lastError}</p>
        )}
      </div>

      {/* Feishu */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("integrations.feishuTitle")}</span>
              <span className={`status-pill ${fsStatus?.running ? "ok" : ""}`}>
                {fsStatus?.running ? t("integrations.running") : t("integrations.stopped")}
              </span>
            </div>
            <p className="settings-card-desc">{t("integrations.feishuHint")}</p>
          </div>
          <label className="settings-check">
            <input type="checkbox" checked={fsEnabled} onChange={(e) => setFsEnabled(e.target.checked)} />
            <span>{t("integrations.enable")}</span>
          </label>
        </div>
        <div className="settings-vstack settings-card--mt">
          <input
            type="text"
            className="input"
            value={fsAppId}
            onChange={(e) => setFsAppId(e.target.value)}
            placeholder={t("integrations.feishuAppIdPlaceholder")}
          />
          <div className="settings-hstack settings-hstack--wrap">
            <input
              type="password"
              className="input settings-grow-input"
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
          <p className="settings-error-note">{fsStatus.lastError}</p>
        )}
      </div>

      {/* Notifications & Save */}
      <div className="settings-card">
        <div className="settings-hstack settings-hstack--wrap">
          <label className="settings-check">
            <input
              type="checkbox"
              checked={notifyOnBotReply}
              onChange={(e) => setNotifyOnBotReply(e.target.checked)}
            />
            <span>{t("integrations.notifyOnBotReply")}</span>
          </label>
          <label className="settings-check">
            <input
              type="checkbox"
              checked={notifyOnApproval}
              onChange={(e) => setNotifyOnApproval(e.target.checked)}
            />
            <span>{t("integrations.notifyOnApproval")}</span>
          </label>
        </div>
        <div className="settings-hstack settings-card--mt">
          <button type="button" className="btn primary sm" disabled={saving} onClick={() => void saveConfig()}>
            {t("integrations.saveAndReconnect")}
          </button>
          <button type="button" className="btn sm" onClick={() => void refresh()}>
            <IconRefresh size={14} />
          </button>
        </div>
      </div>

      {/* Mappings */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("integrations.mappingsTitle")}</span>
            </div>
            <p className="settings-card-desc">{t("integrations.mappingsDesc")}</p>
          </div>
        </div>
        {mappings.length > 0 && (
          <div className="settings-kv-list settings-card--mt">
            {mappings.map((m) => (
              <div key={m.id} className="settings-kv-row">
                <div className="settings-hstack settings-hstack--wrap">
                  <span className="status-pill">{m.platform}</span>
                  <code className="settings-code-inline">{m.externalId}</code>
                  <span className="settings-page-note">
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
        {newPlatform === "feishu" && (
          <div className="settings-vstack settings-vstack--tight settings-card--mt">
            <div className="settings-hstack settings-hstack--wrap">
              <button
                type="button"
                className="btn sm"
                disabled={feishuChatsLoading}
                onClick={() => void refreshFeishuChats()}
              >
                <IconRefresh size={14} />
                <span>
                  {feishuChatsLoading
                    ? t("integrations.loadingFeishuChats")
                    : t("integrations.refreshFeishuChats")}
                </span>
              </button>
              {feishuChats.length > 0 && (
                <InspectorCompactSelect
                  ariaLabel={t("integrations.feishuChatSelectPlaceholder")}
                  value={feishuChats.some((c) => c.chatId === newExternalId.trim()) ? newExternalId.trim() : ""}
                  options={[
                    { value: "", label: t("integrations.feishuChatSelectPlaceholder") },
                    ...feishuChats.map((chat) => ({
                      value: chat.chatId,
                      label:
                        chat.kind === "p2p"
                          ? `${t("integrations.feishuDirectChat")} (${chat.chatId})`
                          : chat.name
                            ? `${chat.name} (${chat.chatId})`
                            : chat.chatId,
                    })),
                  ]}
                  onChange={(val) => {
                    if (val) setNewExternalId(val);
                  }}
                />
              )}
            </div>
            {feishuChatsError && <p className="settings-error-note">{feishuChatsError}</p>}
            {feishuChatsLoaded && !feishuChatsError && feishuChats.length === 0 && (
              <p className="settings-page-note">{t("integrations.feishuChatsEmpty")}</p>
            )}
          </div>
        )}
        <form
          onSubmit={(e) => void handleAddMapping(e)}
          className="settings-hstack settings-hstack--wrap settings-card--mt"
        >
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
            className="input settings-grow-input"
            value={newExternalId}
            onChange={(e) => setNewExternalId(e.target.value)}
            placeholder={t("integrations.externalIdPlaceholder")}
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
          <button type="submit" className="btn sm" disabled={!newExternalId.trim() || !newBotId || !newChannelId}>
            <IconPlus size={14} />
            <span>{t("integrations.addMapping")}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
