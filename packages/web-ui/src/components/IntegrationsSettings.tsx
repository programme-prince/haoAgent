import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
import {
  IconChevronLeft,
  IconChevronRight,
  IconPlus,
  IconRefresh,
  IconTrash,
} from "../icons.js";
import { ImPlatformLogo } from "./ImPlatformLogo.js";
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

function isFeishuDraftsDirty(
  visibleDrafts: FeishuAppDraft[],
  savedApps: FeishuAppConfig[],
  removedIds: string[]
): boolean {
  if (removedIds.length > 0) return true;
  if (visibleDrafts.some((d) => d.isNew || d.appSecretDraft.trim().length > 0)) return true;
  if (visibleDrafts.length !== savedApps.length) return true;
  for (const draft of visibleDrafts) {
    const saved = savedApps.find((s) => s.id === draft.id);
    if (!saved) return true;
    if (
      draft.name.trim() !== (saved.name ?? "").trim() ||
      draft.enabled !== Boolean(saved.enabled) ||
      draft.appId.trim() !== (saved.appId ?? "").trim()
    ) {
      return true;
    }
  }
  return false;
}

export function IntegrationsSettings(props: {
  preferences?: ImGatewayPreferences;
  bots: BotConfig[];
  channels: ChannelRecord[];
  onSave: (patch: ImGatewayPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
  /** Optional initial platform view (defaults to overview). */
  initialPlatform?: ImPlatform | null;
}) {
  const { t } = useTranslation("settings");
  const uid = useId().replace(/:/g, "");
  const prefs = props.preferences;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feishuChatsRequestRef = useRef(0);

  const [activePlatform, setActivePlatform] = useState<ImPlatform | null>(props.initialPlatform ?? null);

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
  const [selectedFeishuAccountId, setSelectedFeishuAccountId] = useState(prefs?.feishuApps?.[0]?.id ?? "");
  const [newExternalIds, setNewExternalIds] = useState<Record<ImPlatform, string>>({
    telegram: "",
    feishu: "",
  });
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

  const tgDirty =
    tgEnabled !== Boolean(prefs?.telegram.enabled) || tgTokenDraft.trim().length > 0;
  const feishuDirty = useMemo(
    () => isFeishuDraftsDirty(visibleFeishuDrafts, savedFeishuApps, removedFeishuIds),
    [visibleFeishuDrafts, savedFeishuApps, removedFeishuIds]
  );
  const notificationsDirty =
    notifyOnBotReply !== (prefs?.notifyOnBotReply ?? true) ||
    notifyOnDispatch !== (prefs?.notifyOnDispatch ?? true) ||
    notifyOnApproval !== (prefs?.notifyOnApproval ?? true);
  const hasAnyUnsavedChanges = tgDirty || feishuDirty || notificationsDirty;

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

  const handleAddMapping = async (e: React.FormEvent, platform: ImPlatform) => {
    e.preventDefault();
    const externalId = newExternalIds[platform].trim();
    if (!externalId || !newBotId || !newChannelId) return;
    if (platform === "feishu" && !selectedFeishuAccountId) {
      props.onToast(t("integrations.feishuNoAppForMapping"));
      return;
    }
    try {
      await api.saveImMapping({
        platform,
        ...(platform === "feishu" ? { accountId: selectedFeishuAccountId } : {}),
        externalId,
        botId: newBotId,
        channelId: newChannelId,
      });
      setNewExternalIds((prev) => ({ ...prev, [platform]: "" }));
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
      activePlatform === "feishu" &&
      selectedFeishuAccountId &&
      selectedFsAccountStatus?.running &&
      feishuChatsLoadedFor !== selectedFeishuAccountId &&
      !feishuChatsLoading
    ) {
      void refreshFeishuChats(selectedFeishuAccountId);
    }
  }, [
    activePlatform,
    selectedFeishuAccountId,
    selectedFsAccountStatus?.running,
    feishuChatsLoadedFor,
    feishuChatsLoading,
    refreshFeishuChats,
  ]);

  const fsConfiguredCount = savedFeishuApps.length;
  const fsRunningCount = savedFeishuApps.filter((app) =>
    fsAccountStatuses.some((st) => st.accountId === app.id && st.running)
  ).length;
  const fsHasError = Boolean(fsStatus?.lastError) || fsAccountStatuses.some((st) => Boolean(st.lastError));

  const renderSaveBar = () => (
    <div className="settings-card">
      <div className="im-save-bar">
        <div className="im-save-actions">
          <button type="button" className="btn primary sm" disabled={saving} onClick={() => void saveConfig()}>
            {t("integrations.saveAndReconnect")}
          </button>
          <button
            type="button"
            className="btn sm"
            title={t("integrations.refreshStatus")}
            aria-label={t("integrations.refreshStatus")}
            onClick={() => void refresh()}
          >
            <IconRefresh size={14} />
          </button>
        </div>
        {hasAnyUnsavedChanges && (
          <span className="settings-page-note">{t("integrations.unsavedChangesHint")}</span>
        )}
      </div>
    </div>
  );

  // ── Overview (Platform list + global notification preferences) ──
  if (activePlatform === null) {
    const platformCards: Array<{
      platform: ImPlatform;
      name: string;
      running: boolean;
      dirty: boolean;
      hasError: boolean;
      description: string;
      summary: string;
    }> = [
      {
        platform: "telegram",
        name: t("integrations.telegramName"),
        running: Boolean(tgStatus?.running),
        dirty: tgDirty,
        hasError: Boolean(tgStatus?.lastError),
        description: t("integrations.telegramSummary"),
        summary: prefs?.telegram.hasBotToken
          ? t("integrations.telegramTokenConfigured")
          : t("integrations.telegramTokenNotConfigured"),
      },
      {
        platform: "feishu",
        name: t("integrations.feishuName"),
        running: Boolean(fsStatus?.running),
        dirty: feishuDirty,
        hasError: fsHasError,
        description: t("integrations.feishuSummary"),
        summary:
          fsConfiguredCount === 0
            ? t("integrations.feishuNotConfigured")
            : t("integrations.feishuAppsSummary", {
                total: fsConfiguredCount,
                running: fsRunningCount,
              }),
      },
    ];

    return (
      <div className="settings-section">
        <div className="settings-section-head">
          <div>
            <h3>{t("integrations.title")}</h3>
            <p className="settings-desc">{t("integrations.description")}</p>
          </div>
        </div>

        <div className="im-platform-grid">
          {platformCards.map((card) => (
            <button
              key={card.platform}
              type="button"
              className="im-platform-card"
              data-platform={card.platform}
              onClick={() => setActivePlatform(card.platform)}
            >
              <div className="im-platform-card-head">
                <ImPlatformLogo platform={card.platform} size={40} />
                <div className="im-platform-card-title-group">
                  <div className="im-platform-card-title-row">
                    <span className="im-platform-card-name">{card.name}</span>
                    <span className={`status-pill ${card.running ? "ok" : ""}`}>
                      {card.running ? t("integrations.running") : t("integrations.stopped")}
                    </span>
                    {card.dirty && (
                      <span className="status-pill warn">{t("integrations.unsaved")}</span>
                    )}
                    {card.hasError && (
                      <span className="status-pill error">{t("integrations.hasError")}</span>
                    )}
                  </div>
                </div>
              </div>
              <p className="im-platform-card-desc">{card.description}</p>
              <div className="im-platform-card-foot">
                <span className="im-platform-card-meta">{card.summary}</span>
                <span className="im-platform-card-action">
                  <span>{t("integrations.configure")}</span>
                  <IconChevronRight size={14} />
                </span>
              </div>
            </button>
          ))}
        </div>

        {/* Global notification switches & save */}
        <div className="settings-card">
          <div className="settings-card-head">
            <div>
              <div className="settings-card-title-row">
                <span className="settings-card-title">{t("integrations.notificationsTitle")}</span>
              </div>
              <p className="settings-card-desc">{t("integrations.notificationsDesc")}</p>
            </div>
          </div>
          <div className="im-notify-list">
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
          <div className="im-save-bar settings-card--mt">
            <div className="im-save-actions">
              <button type="button" className="btn primary sm" disabled={saving} onClick={() => void saveConfig()}>
                {t("integrations.saveAndReconnect")}
              </button>
              <button
                type="button"
                className="btn sm"
                title={t("integrations.refreshStatus")}
                aria-label={t("integrations.refreshStatus")}
                onClick={() => void refresh()}
              >
                <IconRefresh size={14} />
              </button>
            </div>
            {hasAnyUnsavedChanges && (
              <span className="settings-page-note">{t("integrations.unsavedChangesHint")}</span>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ── Platform Detail View ──
  const isFeishu = activePlatform === "feishu";
  const currentStatus = isFeishu ? fsStatus : tgStatus;
  const currentDirty = isFeishu ? feishuDirty : tgDirty;
  const currentHasError = isFeishu ? fsHasError : Boolean(tgStatus?.lastError);
  const currentName = isFeishu ? t("integrations.feishuName") : t("integrations.telegramName");
  const currentTitle = isFeishu ? t("integrations.feishuTitle") : t("integrations.telegramTitle");
  const currentHint = isFeishu ? t("integrations.feishuHint") : t("integrations.telegramHint");
  const platformMappings = mappings.filter((m) => m.platform === activePlatform);
  const currentExternalId = newExternalIds[activePlatform];
  const externalIdInputId = `im-mapping-external-${activePlatform}-${uid}`;
  const tgTokenInputId = `im-tg-token-${uid}`;

  return (
    <div className="settings-section">
      {/* Breadcrumb back to overview */}
      <div className="bot-detail-breadcrumb">
        <button
          type="button"
          className="bot-detail-back-btn"
          onClick={() => setActivePlatform(null)}
        >
          <IconChevronLeft size={15} />
          <span>{t("integrations.title")}</span>
        </button>
        <span className="bot-detail-sep">/</span>
        <span className="bot-detail-crumb-cur">{currentName}</span>
      </div>

      {/* Platform hero card */}
      <div className="settings-card">
        <div className="im-detail-hero">
          <div className="im-detail-hero-main">
            <ImPlatformLogo platform={activePlatform} size={44} />
            <div className="im-detail-hero-copy">
              <div className="settings-card-title-row">
                <span className="settings-card-title">{currentTitle}</span>
                <span className={`status-pill ${currentStatus?.running ? "ok" : ""}`}>
                  {currentStatus?.running ? t("integrations.running") : t("integrations.stopped")}
                </span>
                {currentDirty && (
                  <span className="status-pill warn">{t("integrations.unsaved")}</span>
                )}
                {currentHasError && (
                  <span className="status-pill error">{t("integrations.hasError")}</span>
                )}
              </div>
              <p className="settings-card-desc">{currentHint}</p>
            </div>
          </div>
          <div className="im-detail-hero-actions">
            {isFeishu ? (
              <button type="button" className="btn sm" disabled={saving} onClick={handleAddFeishuApp}>
                <IconPlus size={14} />
                <span>{t("integrations.addFeishuApp")}</span>
              </button>
            ) : (
              <label className="settings-check">
                <input type="checkbox" checked={tgEnabled} onChange={(e) => setTgEnabled(e.target.checked)} />
                <span>{t("integrations.enable")}</span>
              </label>
            )}
          </div>
        </div>
      </div>

      {/* Platform configuration card */}
      {isFeishu ? (
        <div className="settings-card">
          <div className="settings-card-head">
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("integrations.feishuAppsSectionTitle")}</span>
              <span className="status-pill">{visibleFeishuDrafts.length}</span>
            </div>
          </div>

          {visibleFeishuDrafts.length === 0 ? (
            <p className="settings-page-note settings-card--mt">{t("integrations.feishuAppsEmpty")}</p>
          ) : (
            <div className="im-feishu-app-list">
              {visibleFeishuDrafts.map((app) => {
                const acctStatus = fsAccountStatuses.find((a) => a.accountId === app.id);
                const appNameId = `im-fs-name-${app.id}-${uid}`;
                const appIdInputId = `im-fs-appid-${app.id}-${uid}`;
                const appSecretInputId = `im-fs-secret-${app.id}-${uid}`;
                const appDisplayTitle = app.name.trim() || t("integrations.feishuUntitledApp");

                return (
                  <div key={app.id} className="im-feishu-app-card">
                    <div className="im-feishu-app-head">
                      <div className="im-feishu-app-title">
                        <span>{appDisplayTitle}</span>
                        <span
                          className={`status-pill ${
                            app.isNew ? "warn" : acctStatus?.running ? "ok" : ""
                          }`}
                        >
                          {app.isNew
                            ? t("integrations.unsaved")
                            : acctStatus?.running
                              ? t("integrations.running")
                              : t("integrations.stopped")}
                        </span>
                        {!app.isNew && acctStatus?.lastError && (
                          <span className="status-pill error">{t("integrations.hasError")}</span>
                        )}
                      </div>
                      <div className="im-feishu-app-actions">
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
                    </div>

                    <div className="im-form-grid">
                      <div className="im-field-group">
                        <label htmlFor={appNameId} className="im-field-label">
                          {t("integrations.feishuAppNameLabel")}
                        </label>
                        <input
                          id={appNameId}
                          type="text"
                          className="input"
                          value={app.name}
                          onChange={(e) => updateFeishuDraft(app.id, { name: e.target.value })}
                          placeholder={t("integrations.feishuAppNamePlaceholder")}
                        />
                      </div>

                      <div className="im-field-group">
                        <label htmlFor={appIdInputId} className="im-field-label">
                          {t("integrations.feishuAppIdLabel")}
                        </label>
                        <input
                          id={appIdInputId}
                          type="text"
                          autoComplete="off"
                          className="input"
                          value={app.appId}
                          onChange={(e) => updateFeishuDraft(app.id, { appId: e.target.value })}
                          placeholder={t("integrations.feishuAppIdPlaceholder")}
                        />
                      </div>

                      <div className="im-field-group im-form-grid-full">
                        <label htmlFor={appSecretInputId} className="im-field-label">
                          {t("integrations.feishuSecretLabel")}
                        </label>
                        <div className="im-field-row">
                          <input
                            id={appSecretInputId}
                            type="password"
                            autoComplete="new-password"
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
                      </div>
                    </div>

                    {acctStatus?.lastError && (
                      <p className="im-error-banner">{acctStatus.lastError}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {removedFeishuIds.length > 0 && (
            <div className="im-pending-removal">
              <span className="settings-page-note">
                {t("integrations.feishuPendingRemoval", { count: removedFeishuIds.length })}
              </span>
              <button type="button" className="btn sm" onClick={() => setRemovedFeishuIds([])}>
                {t("integrations.undoRemove")}
              </button>
            </div>
          )}

          {fsStatus?.lastError && (
            <p className="im-error-banner">{fsStatus.lastError}</p>
          )}
        </div>
      ) : (
        <div className="settings-card">
          <div className="im-field-group">
            <div className="im-field-label-row">
              <label htmlFor={tgTokenInputId} className="im-field-label">
                {t("integrations.telegramTokenLabel")}
              </label>
              <span className={`status-pill ${prefs?.telegram.hasBotToken ? "ok" : "muted"}`}>
                {prefs?.telegram.hasBotToken
                  ? t("integrations.telegramTokenConfigured")
                  : t("integrations.telegramTokenNotConfigured")}
              </span>
            </div>
            <div className="im-field-row">
              <input
                id={tgTokenInputId}
                type="password"
                autoComplete="new-password"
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
          </div>
          {tgStatus?.lastError && (
            <p className="im-error-banner">{tgStatus.lastError}</p>
          )}
        </div>
      )}

      {/* Channel mappings scoped to activePlatform */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("integrations.mappingsTitle")}</span>
              {platformMappings.length > 0 && (
                <span className="status-pill">{platformMappings.length}</span>
              )}
            </div>
            <p className="settings-card-desc">
              {isFeishu ? t("integrations.feishuMappingsDesc") : t("integrations.telegramMappingsDesc")}
            </p>
          </div>
        </div>

        {platformMappings.length === 0 ? (
          <p className="settings-page-note settings-card--mt">{t("integrations.mappingsEmpty")}</p>
        ) : (
          <div className="im-mapping-list">
            {platformMappings.map((m) => (
              <div key={m.id} className="im-mapping-row">
                <div className="im-mapping-main">
                  {m.platform === "feishu" && m.accountId && (
                    <span className="status-pill">
                      {formatFeishuAppLabel(m.accountId, savedFeishuApps, fsAccountStatuses)}
                    </span>
                  )}
                  <code className="settings-code-inline">{m.externalId}</code>
                  <span className="settings-page-note">
                    → {props.bots.find((b) => b.id === m.botId)?.name || m.botId} ·{" "}
                    {props.channels.find((c) => c.id === m.channelId)?.name || m.channelId}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn sm"
                  title={t("integrations.deleteMapping")}
                  aria-label={t("integrations.deleteMapping")}
                  onClick={() => void handleDeleteMapping(m.id)}
                >
                  <IconTrash size={14} />
                </button>
              </div>
            ))}
          </div>
        )}

        {isFeishu && (
          <div className="im-feishu-discover-box">
            <span className="im-field-label">{t("integrations.feishuDiscoverTitle")}</span>
            {savedFeishuApps.length === 0 ? (
              <p className="settings-page-note">{t("integrations.feishuNoAppForMapping")}</p>
            ) : (
              <>
                <div className="im-feishu-discover-controls">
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
                      value={
                        feishuChats.some((c) => c.chatId === currentExternalId.trim())
                          ? currentExternalId.trim()
                          : ""
                      }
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
                        if (val) setNewExternalIds((prev) => ({ ...prev, feishu: val }));
                      }}
                    />
                  )}
                </div>
                {feishuChatsError && <p className="im-error-banner">{feishuChatsError}</p>}
                {feishuChatsLoadedFor === selectedFeishuAccountId &&
                  !feishuChatsError &&
                  feishuChats.length === 0 && (
                    <p className="settings-page-note">{t("integrations.feishuChatsEmpty")}</p>
                  )}
              </>
            )}
          </div>
        )}

        <form onSubmit={(e) => void handleAddMapping(e, activePlatform)} className="im-mapping-form">
          <div className="im-mapping-fields">
            <div className="im-field-group">
              <label htmlFor={externalIdInputId} className="im-field-label">
                {t("integrations.externalIdPlaceholder")}
              </label>
              <input
                id={externalIdInputId}
                type="text"
                autoComplete="off"
                className="input"
                value={currentExternalId}
                onChange={(e) =>
                  setNewExternalIds((prev) => ({ ...prev, [activePlatform]: e.target.value }))
                }
                placeholder={
                  isFeishu
                    ? t("integrations.feishuExternalIdPlaceholder")
                    : t("integrations.telegramExternalIdPlaceholder")
                }
              />
            </div>

            <div className="im-field-group">
              <span className="im-field-label">{t("integrations.botLabel")}</span>
              <InspectorCompactSelect
                ariaLabel={t("integrations.botLabel")}
                value={newBotId}
                options={props.bots.map((b) => ({ value: b.id, label: b.name }))}
                onChange={(val) => setNewBotId(val)}
              />
            </div>

            <div className="im-field-group">
              <span className="im-field-label">{t("integrations.channelLabel")}</span>
              <InspectorCompactSelect
                ariaLabel={t("integrations.channelLabel")}
                value={newChannelId}
                options={activeChannels.map((c) => ({ value: c.id, label: c.name }))}
                onChange={(val) => setNewChannelId(val)}
              />
            </div>

            <button
              type="submit"
              className="btn sm"
              disabled={
                !currentExternalId.trim() ||
                !newBotId ||
                !newChannelId ||
                (isFeishu && !selectedFeishuAccountId)
              }
            >
              <IconPlus size={14} />
              <span>{t("integrations.addMapping")}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Save & reconnect */}
      {renderSaveBar()}
    </div>
  );
}
