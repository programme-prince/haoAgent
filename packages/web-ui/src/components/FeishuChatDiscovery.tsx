import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { FeishuChatSummary } from "@haoagent/shared";
import { api } from "../api.js";
import { IconRefresh } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

export const FEISHU_DISCOVERY_INTERVAL_MS = 2_500;
export const FEISHU_DISCOVERY_TIMEOUT_MS = 60_000;

interface ChatList {
  chats: FeishuChatSummary[];
  error?: string;
}

export function FeishuChatDiscovery({
  accountId,
  accountOptions,
  running,
  saving,
  externalId,
  onAccountChange,
  onChatSelect,
}: {
  accountId: string;
  accountOptions: Array<{ value: string; label: string }>;
  running: boolean;
  saving: boolean;
  externalId: string;
  onAccountChange: (accountId: string) => void;
  onChatSelect: (chatId: string) => void;
}) {
  const { t } = useTranslation("settings");
  const refreshLabel = t("integrations.refreshFeishuChats");
  const [remoteList, setRemoteList] = useState<ChatList>({ chats: [] });
  const [discoveredChats, setDiscoveredChats] = useState<FeishuChatSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [waitOutcome, setWaitOutcome] = useState<"stopped" | "timedOut" | "failed">();
  const [pollError, setPollError] = useState<string>();
  const listRequest = useRef<AbortController | undefined>(undefined);
  const chats = useMemo(() => {
    const remoteIds = new Set(remoteList.chats.map((chat) => chat.chatId));
    return [...remoteList.chats, ...discoveredChats.filter((chat) => !remoteIds.has(chat.chatId))];
  }, [remoteList.chats, discoveredChats]);
  const waiting = running && !saving && chats.length === 0 && !waitOutcome;

  const refreshChats = useCallback(async () => {
    if (!accountId) return;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setLoading(true);
    try {
      const result = await api.listFeishuChats(accountId, { signal: controller.signal });
      if (!controller.signal.aborted) setRemoteList(result);
    } catch (err) {
      if (!controller.signal.aborted) {
        setRemoteList({ chats: [], error: err instanceof Error ? err.message : t("integrations.loadFailed") });
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [accountId, t]);

  useEffect(() => () => listRequest.current?.abort(), []);

  useEffect(() => {
    if (running && !saving) void refreshChats();
  }, [running, saving, refreshChats]);

  useEffect(() => {
    if (!waiting) return;
    const controller = new AbortController();
    const { signal } = controller;
    let next = setTimeout(poll, FEISHU_DISCOVERY_INTERVAL_MS);
    const timeout = setTimeout(() => {
      controller.abort();
      clearTimeout(next);
      setWaitOutcome("timedOut");
    }, FEISHU_DISCOVERY_TIMEOUT_MS);

    async function poll() {
      try {
        const { chats: found, error } = await api.listFeishuChats(accountId, { discoveredOnly: true, signal });
        if (signal.aborted) return;
        if (found.length) setDiscoveredChats(found);
        if (error) {
          setPollError(error);
          setWaitOutcome("failed");
        } else if (!found.length) {
          next = setTimeout(poll, FEISHU_DISCOVERY_INTERVAL_MS);
        }
      } catch (err) {
        if (signal.aborted) return;
        setPollError(err instanceof Error ? err.message : t("integrations.loadFailed"));
        setWaitOutcome("failed");
      }
    }

    return () => {
      controller.abort();
      clearTimeout(next);
      clearTimeout(timeout);
    };
  }, [accountId, t, waiting]);

  const handleRefresh = () => {
    setWaitOutcome(undefined);
    setPollError(undefined);
    void refreshChats();
  };

  const error = remoteList.error || pollError;
  return (
    <div className="im-feishu-discover-box">
      <span className="im-field-label">{t("integrations.feishuDiscoverTitle")}</span>
      {accountOptions.length === 0 ? (
        <p className="settings-page-note">{t("integrations.feishuNoAppForMapping")}</p>
      ) : (
        <div className="im-feishu-discover-controls">
          <InspectorCompactSelect
            ariaLabel={t("integrations.feishuAppSelectLabel")}
            value={accountId}
            options={accountOptions}
            onChange={onAccountChange}
          />
          <button type="button" className="btn sm" disabled={loading || saving || !accountId} onClick={handleRefresh}>
            <IconRefresh size={14} />
            <span>{loading ? t("integrations.loadingFeishuChats") : refreshLabel}</span>
          </button>
          {chats.length > 0 && (
            <InspectorCompactSelect
              ariaLabel={t("integrations.feishuChatSelectPlaceholder")}
              value={chats.some((chat) => chat.chatId === externalId.trim()) ? externalId.trim() : ""}
              options={[
                { value: "", label: t("integrations.feishuChatSelectPlaceholder") },
                ...chats.map((chat) => ({
                  value: chat.chatId,
                  label: chat.kind === "p2p"
                    ? `${t("integrations.feishuDirectChat")} (${chat.chatId})`
                    : chat.name ? `${chat.name} (${chat.chatId})` : chat.chatId,
                })),
              ]}
              onChange={(chatId) => { if (chatId) onChatSelect(chatId); }}
            />
          )}
        </div>
      )}
      {error && <p className="im-error-banner">{error}</p>}
      {chats.length === 0 && (
        <>
          {waiting && (
            <div className="im-feishu-discover-wait">
              <p className="settings-page-note" role="status">{t("integrations.feishuWaiting")}</p>
              <button type="button" className="btn sm" onClick={() => setWaitOutcome("stopped")}>
                {t("integrations.feishuStopWaiting")}
              </button>
            </div>
          )}
          {waitOutcome === "stopped" && (
            <p className="settings-page-note" role="status">{t("integrations.feishuWaitStopped", { refresh: refreshLabel })}</p>
          )}
          {waitOutcome === "timedOut" && (
            <p className="settings-page-note" role="status">{t("integrations.feishuWaitTimedOut", { refresh: refreshLabel })}</p>
          )}
          <ol className="im-feishu-discover-guide settings-page-note">
            <li>{t("integrations.feishuGuideConnect", { save: t("integrations.saveAndReconnect") })}</li>
            <li>{t("integrations.feishuGuideSendMessage")}</li>
            <li>{t("integrations.feishuGuideAddMapping", { add: t("integrations.addMapping") })}</li>
          </ol>
          <p className="settings-page-note">
            {t("integrations.feishuGuidePrerequisites", { event: "im.message.receive_v1" })}
          </p>
        </>
      )}
    </div>
  );
}
