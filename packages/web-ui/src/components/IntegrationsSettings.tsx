import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  generateFeishuAccountId,
  type BotConfig,
  type ChannelRecord,
  type FeishuAppConfig,
  type FeishuChatSummary,
  type ImChannelMappingRecord,
  type ImGatewayAccountStatus,
  type ImGatewayPlatformStatus,
  type ImGatewayPreferences,
  type ImGatewayPreferencesPatch,
  type ImPlatform,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

interface FeishuAppDraft {
  id: string;
  name: string;
  enabled: boolean;
  appId: string;
  appSecretDraft: string;
  hasAppSecret: boolean;
  isNew: boolean;
}

function toDrafts(apps?: FeishuAppConfig[]): FeishuAppDraft[] {
  return (apps ?? []).map((app) => ({
    id: app.id,
    name: app.name ?? "",
    enabled: Boolean(app.enabled),
    appId: app.appId ?? "",
    appSecretDraft: "",
    hasAppSecret: Boolean(app.hasAppSecret),
    isNew: false,
  }));
}

function formatFeishuAppLabel(
  accountId: string,
  apps: FeishuAppConfig[],
  statuses?: ImGatewayAccountStatus[]
): string {
  const cfg = apps.find((a) => a.id === accountId);
  const st = statuses?.find((a) => a.accountId === accountId);
  const name = cfg?.name?.trim() || st?.name?.trim();
  const appId = cfg?.appId?.trim() || st?.appId?.trim();
  if (name && appId) return `${name} (${appId})`;
  return name || appId || accountId;
}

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
  const feishuChatsRequestRef = useRef(0);

  const [tgEnabled, setTgEnabled] = useState(Boolean(prefs?.telegram.enabled));
  const [tgTokenDraft, setTgTokenDraft] = useState("");
  const [feishuDrafts, setFeishuDrafts] = useState<FeishuAppDraft[]>(() => toDrafts(prefs?.feishuApps));
  const [removedFeishuIds, setRemovedFeishuIds] = useState<string[]>([]);
  const [notifyOnBotReply, setNotifyOnBotReply] = useState(prefs?.notifyOnBotReply ?? true);
  const [notifyOnDispatch, setNotifyOnDispatch] = useState(prefs?.notifyOnDispatch ?? true);
  const [notifyOnApproval, setNotifyOnApproval] = useState(prefs?.notifyOnApproval ?? true);
  const [saving, setSaving] = useState(false);

  const [statuses, setStatuses] = useState<ImGatewayPlatformStatus[]>([]);
  const [mappings, setMappings] = useState<ImChannelMappingRecord[]>([]);
  const [newPlatform, setNewPlatform] = useState<ImPlatform>("telegram");
  const [selectedFeishuAccountId, setSelectedFeishuAccountId] = useState(prefs?.feishuApps?.[0]?.id ?? "");
  const [newExternalId, setNewExternalId] = useState("");
  const [newBotId, setNewBotId] = useState(props.bots[0]?.id ?? "");
  const [newChannelId, setNewChannelId] = useState(props.channels.find((c) => !c.archived)?.id ?? "");
  const [feishuChats, setFeishuChats] = useState<FeishuChatSummary[]>([]);
  const [feishuChatsLoading, setFeishuChatsLoading] = useState(false);
  const [feishuChatsLoadedFor, setFeishuChatsLoadedFor] = useState<string | undefined>(undefined);
  const [feishuChatsError, setFeishuChatsError] = useState<string | undefined>(undefined);

  const savedFeishuApps = useMemo(() => prefs?.feishuApps ?? [], [prefs?.feishuApps]);

  const resetFeishuChats = useCallback(() => {
    // Invalidate any in-flight chat request so results for a previously
    // selected account can never be shown/selected for another account.
    feishuChatsRequestRef.current += 1;
    setFeishuChats([]);
    setFeishuChatsError(undefined);
    setFeishuChatsLoadedFor(undefined);
    setFeishuChatsLoading(false);
  }, []);

  useEffect(() => {
    setTgEnabled(Boolean(prefs?.telegram.enabled));
    setFeishuDrafts(toDrafts(prefs?.feishuApps));
    setRemovedFeishuIds([]);
    setNotifyOnBotReply(prefs?.notifyOnBotReply ?? true);
    setNotifyOnDispatch(prefs?.notifyOnDispatch ?? true);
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

  useEffect(() => {
    if (savedFeishuApps.length === 0) {
      if (selectedFeishuAccountId) setSelectedFeishuAccountId("");
      return;
    }
    if (!savedFeishuApps.some((a) => a.id === selectedFeishuAccountId)) {
      setSelectedFeishuAccountId(savedFeishuApps[0].id);
    }
  }, [savedFeishuApps, selectedFeishuAccountId]);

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

  const updateFeishuDraft = (id: string, patch: Partial<FeishuAppDraft>) => {
    setFeishuDrafts((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const handleAddFeishuApp = () => {
    setFeishuDrafts((prev) => [
      ...prev,
      {
        id: generateFeishuAccountId(),
        name: "",
        enabled: true,
        appId: "",
        appSecretDraft: "",
        hasAppSecret: false,
        isNew: true,
      },
    ]);
  };

  const handleRemoveFeishuApp = (app: FeishuAppDraft) => {
    if (app.isNew) {
      setFeishuDrafts((prev) => prev.filter((row) => row.id !== app.id));
      return;
    }
    const boundCount = mappings.filter((m) => m.platform === "feishu" && m.accountId === app.id).length;
    if (boundCount > 0) {
      onToastRef.current(t("integrations.feishuDeleteInUse", { count: boundCount }));
      return;
    }
    setRemovedFeishuIds((prev) => (prev.includes(app.id) ? prev : [...prev, app.id]));
  };

  const visibleFeishuDrafts = useMemo(
    () => feishuDrafts.filter((app) => !removedFeishuIds.includes(app.id)),
    [feishuDrafts, removedFeishuIds]
  );

  const saveConfig = async (extra?: ImGatewayPreferencesPatch) => {
    const seenAppIds = new Set<string>();
    for (const row of visibleFeishuDrafts) {
      const appId = row.appId.trim();
      if (!appId) continue;
      if (seenAppIds.has(appId)) {
        onToastRef.current(t("integrations.feishuDuplicateAppId", { appId }));
        return;
      }
      seenAppIds.add(appId);
    }

    setSaving(true);
    try {
      const upsert = visibleFeishuDrafts.map((row) => ({
        id: row.id,
        name: row.name.trim(),
        enabled: row.enabled,
        appId: row.appId.trim(),
        ...(row.appSecretDraft.trim() ? { appSecret: row.appSecretDraft.trim() } : {}),
      }));
      await props.onSave({
        telegram: {
          enabled: tgEnabled,
          ...(tgTokenDraft.trim() ? { botToken: tgTokenDraft.trim() } : {}),
          ...(extra?.telegram ?? {}),
        },
        feishuApps: {
          upsert,
          ...(removedFeishuIds.length > 0 ? { remove: removedFeishuIds } : {}),
        },
        notifyOnBotReply,
        notifyOnDispatch,
        notifyOnApproval,
      });
      setTgTokenDraft("");
      setRemovedFeishuIds([]);
      resetFeishuChats();
      onToastRef.current(t("integrations.saved"));
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => void refresh(), 500);
    } catch (err) {
      setRemovedFeishuIds([]);
      onToastRef.current(err instanceof Error ? err.message : t("integrations.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const clearSecretOnly = async (patch: ImGatewayPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave(patch);
      if (patch.feishu || patch.feishuApps) {
        resetFeishuChats();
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
    if (newPlatform === "feishu" && !selectedFeishuAccountId) {
      props.onToast(t("integrations.feishuNoAppForMapping"));
      return;
    }
    try {
      await api.saveImMapping({
        platform: newPlatform,
        ...(newPlatform === "feishu" ? { accountId: selectedFeishuAccountId } : {}),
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

  const refreshFeishuChats = useCallback(
    async (accountId: string) => {
      if (!accountId) return;
      const reqId = ++feishuChatsRequestRef.current;
      setFeishuChatsLoading(true);
      setFeishuChatsError(undefined);
      try {
        const res = await api.listFeishuChats(accountId);
        if (feishuChatsRequestRef.current !== reqId) return;
        setFeishuChats(res.chats);
        setFeishuChatsError(res.error);
        setFeishuChatsLoadedFor(accountId);
      } catch (err) {
        if (feishuChatsRequestRef.current !== reqId) return;
        setFeishuChats([]);
        setFeishuChatsError(err instanceof Error ? err.message : t("integrations.loadFailed"));
        setFeishuChatsLoadedFor(accountId);
      } finally {
        if (feishuChatsRequestRef.current === reqId) setFeishuChatsLoading(false);
      }
    },
    [t]
  );

  const activeChannels = props.channels.filter((c) => !c.archived);
  const tgStatus = statuses.find((s) => s.platform === "telegram");
  const fsStatus = statuses.find((s) => s.platform === "feishu");
  const fsAccountStatuses = useMemo(() => fsStatus?.accounts ?? [], [fsStatus?.accounts]);
  const selectedFsAccountStatus = fsAccountStatuses.find((a) => a.accountId === selectedFeishuAccountId);

  useEffect(() => {
    resetFeishuChats();
  }, [selectedFeishuAccountId, resetFeishuChats]);

  useEffect(() => {
    if (
      newPlatform === "feishu" &&
      selectedFeishuAccountId &&
      selectedFsAccountStatus?.running &&
      feishuChatsLoadedFor !== selectedFeishuAccountId &&
      !feishuChatsLoading
    ) {
      void refreshFeishuChats(selectedFeishuAccountId);
    }
  }, [
    newPlatform,
    selectedFeishuAccountId,
    selectedFsAccountStatus?.running,
    feishuChatsLoadedFor,
    feishuChatsLoading,
    refreshFeishuChats,
  ]);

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

      {/* Feishu multi-app list */}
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
          <button type="button" className="btn sm" disabled={saving} onClick={handleAddFeishuApp}>
            <IconPlus size={14} />
            <span>{t("integrations.addFeishuApp")}</span>
          </button>
        </div>

        {visibleFeishuDrafts.length === 0 ? (
          <p className="settings-page-note settings-card--mt">{t("integrations.feishuAppsEmpty")}</p>
        ) : (
          <div className="settings-kv-list settings-card--mt">
            {visibleFeishuDrafts.map((app) => {
              const acctStatus = fsAccountStatuses.find((a) => a.accountId === app.id);
              return (
                <div key={app.id} className="settings-kv-row settings-kv-row--loose">
                  <div className="settings-vstack settings-grow-input">
                    <div className="settings-hstack settings-hstack--wrap">
                      <input
                        type="text"
                        className="input settings-grow-input"
                        value={app.name}
                        onChange={(e) => updateFeishuDraft(app.id, { name: e.target.value })}
                        placeholder={t("integrations.feishuAppNamePlaceholder")}
                      />
                      <span className={`status-pill ${acctStatus?.running ? "ok" : ""}`}>
                        {app.isNew
                          ? t("integrations.unsaved")
                          : acctStatus?.running
                            ? t("integrations.running")
                            : t("integrations.stopped")}
                      </span>
                      <label className="settings-check">
                        <input
                          type="checkbox"
                          checked={app.enabled}
                          onChange={(e) => updateFeishuDraft(app.id, { enabled: e.target.checked })}
                        />
                        <span>{t("integrations.enable")}</span>
                      </label>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={saving}
                        title={t("integrations.feishuDeleteApp")}
                        aria-label={t("integrations.feishuDeleteApp")}
                        onClick={() => handleRemoveFeishuApp(app)}
                      >
                        <IconTrash size={14} />
                      </button>
                    </div>
                    <div className="settings-hstack settings-hstack--wrap">
                      <input
                        type="text"
                        className="input settings-grow-input"
                        value={app.appId}
                        onChange={(e) => updateFeishuDraft(app.id, { appId: e.target.value })}
                        placeholder={t("integrations.feishuAppIdPlaceholder")}
                      />
                      <input
                        type="password"
                        className="input settings-grow-input"
                        value={app.appSecretDraft}
                        onChange={(e) => updateFeishuDraft(app.id, { appSecretDraft: e.target.value })}
                        placeholder={
                          app.hasAppSecret
                            ? t("integrations.secretConfiguredPlaceholder")
                            : t("integrations.feishuSecretPlaceholder")
                        }
                      />
                      {!app.isNew && app.hasAppSecret && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={saving}
                          onClick={() =>
                            void clearSecretOnly({
                              feishuApps: { upsert: [{ id: app.id, clearAppSecret: true }] },
                            })
                          }
                        >
                          {t("integrations.clearSecret")}
                        </button>
                      )}
                    </div>
                    {acctStatus?.lastError && (
                      <p className="settings-error-note">{acctStatus.lastError}</p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {removedFeishuIds.length > 0 && (
          <div className="settings-hstack settings-hstack--wrap settings-page-note--mt">
            <span className="settings-page-note">
              {t("integrations.feishuPendingRemoval", { count: removedFeishuIds.length })}
            </span>
            <button type="button" className="btn sm" onClick={() => setRemovedFeishuIds([])}>
              {t("integrations.undoRemove")}
            </button>
          </div>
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
              checked={notifyOnDispatch}
              onChange={(e) => setNotifyOnDispatch(e.target.checked)}
            />
            <span>{t("integrations.notifyOnDispatch")}</span>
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
              <div key={m.id} className="settings-kv-row settings-kv-row--loose">
                <div className="settings-hstack settings-hstack--wrap">
                  <span className="status-pill">{m.platform}</span>
                  {m.platform === "feishu" && m.accountId && (
                    <span className="status-pill">
                      {formatFeishuAppLabel(m.accountId, savedFeishuApps, fsAccountStatuses)}
                    </span>
                  )}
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
            {savedFeishuApps.length === 0 ? (
              <p className="settings-page-note">{t("integrations.feishuNoAppForMapping")}</p>
            ) : (
              <>
                <div className="settings-hstack settings-hstack--wrap">
                  <InspectorCompactSelect
                    ariaLabel={t("integrations.feishuAppSelectLabel")}
                    value={selectedFeishuAccountId}
                    options={savedFeishuApps.map((app) => ({
                      value: app.id,
                      label: formatFeishuAppLabel(app.id, savedFeishuApps, fsAccountStatuses),
                    }))}
                    onChange={(val) => setSelectedFeishuAccountId(val)}
                  />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={feishuChatsLoading || !selectedFeishuAccountId}
                    onClick={() => void refreshFeishuChats(selectedFeishuAccountId)}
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
                {feishuChatsLoadedFor === selectedFeishuAccountId &&
                  !feishuChatsError &&
                  feishuChats.length === 0 && (
                    <p className="settings-page-note">{t("integrations.feishuChatsEmpty")}</p>
                  )}
              </>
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
          <button
            type="submit"
            className="btn sm"
            disabled={
              !newExternalId.trim() ||
              !newBotId ||
              !newChannelId ||
              (newPlatform === "feishu" && !selectedFeishuAccountId)
            }
          >
            <IconPlus size={14} />
            <span>{t("integrations.addMapping")}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
