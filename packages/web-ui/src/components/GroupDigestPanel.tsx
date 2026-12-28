import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import type {
  GroupContextDigest,
  GroupEpochArchive,
  RuntimeContextUsage,
  RuntimeHealthInfo,
} from "@haoagent/shared";
import { api } from "../api.js";
import { formatTokenCount, getContextLimit } from "./ContextMeter.js";

function positiveFinite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function resolveGroupMasterWatermark(params: {
  usage: RuntimeContextUsage | null;
  modelId?: string;
  modelLabel?: string;
  runtimeType?: string;
  runtime?: RuntimeHealthInfo;
}): {
  connected: boolean;
  tokens: number;
  windowLimit: number;
  ratio: number;
  percent: number;
} {
  const { usage, modelId, modelLabel, runtimeType, runtime } = params;
  const catalogModel = runtime?.models?.find((m) =>
    modelId ? m.id === modelId : m.isDefault
  );
  const contextModelId = modelId ?? (runtimeType === "dsh" ? catalogModel?.id : undefined);
  const contextModelLabel = modelLabel ?? catalogModel?.label;
  const declaredWindow =
    positiveFinite(usage?.window) ?? positiveFinite(catalogModel?.contextWindow);
  const windowLimit =
    declaredWindow ?? getContextLimit(contextModelId, runtimeType, contextModelLabel);
  const connected = usage?.tokens != null;
  const tokens = usage?.tokens ?? 0;
  const ratio = windowLimit > 0 ? Math.min(1, Math.max(0, tokens / windowLimit)) : 0;
  const percent = Math.round(ratio * 100);
  return { connected, tokens, windowLimit, ratio, percent };
}

export function GroupDigestMeter(props: {
  epoch: number;
  usage: RuntimeContextUsage | null;
  masterModelId?: string;
  masterModelLabel?: string;
  masterRuntimeType?: string;
  masterRuntime?: RuntimeHealthInfo;
}) {
  const { t } = useTranslation("projects");
  const { connected, tokens, windowLimit, percent } = resolveGroupMasterWatermark({
    usage: props.usage,
    modelId: props.masterModelId,
    modelLabel: props.masterModelLabel,
    runtimeType: props.masterRuntimeType,
    runtime: props.masterRuntime,
  });

  return (
    <div className="group-digest-meter">
      <div className="group-digest-meter-row">
        <span>{t("digest.contextState")}</span>
        <span>Epoch #{props.epoch}</span>
      </div>
      <div className="group-digest-meter-row">
        <span>{t("digest.masterWatermark")}</span>
        <span className="mono">
          {connected
            ? `${formatTokenCount(tokens)} / ${formatTokenCount(windowLimit)} (${percent}%)`
            : t("digest.notConnected")}
        </span>
      </div>
      <div className="group-digest-bar" aria-hidden="true">
        <div
          className="group-digest-bar-fill"
          style={{ width: `${connected ? percent : 0}%` }}
        />
      </div>
    </div>
  );
}

export function GroupDigestEntry(props: {
  channelId: string;
  onOpen: () => void;
}) {
  const { channelId, onOpen } = props;
  const { t } = useTranslation("projects");
  const [digest, setDigest] = useState<GroupContextDigest | null>(null);
  const [archiveCount, setArchiveCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setDigest(null);
    setArchiveCount(0);
    const load = async () => {
      try {
        const res = await api.getGroupDigest(channelId);
        if (cancelled) return;
        setDigest(res.digest);
        setArchiveCount(res.archives.length);
      } catch {
        // keep the entry silent when digest is unavailable
      }
    };
    void load();
    const onDigestUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ channelId?: string }>).detail;
      if (!detail?.channelId || detail.channelId !== channelId) return;
      void load();
    };
    window.addEventListener("haoagent:group-digest-updated", onDigestUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener("haoagent:group-digest-updated", onDigestUpdated);
    };
  }, [channelId]);

  return (
    <button
      type="button"
      className="btn xs group-digest-entry"
      title={t("digest.entryTitle")}
      onClick={onOpen}
    >
      <span>{digest ? t("digest.entryWithEpoch", { epoch: digest.epoch }) : t("digest.entryLabel")}</span>
      {archiveCount > 0 && (
        <span className="group-digest-entry-count">{t("digest.archiveCount", { count: archiveCount })}</span>
      )}
    </button>
  );
}

export function GroupDigestPanel(props: {
  channelId: string;
  masterModelId?: string;
  masterModelLabel?: string;
  masterRuntimeType?: string;
  masterRuntime?: RuntimeHealthInfo;
  onToast?: (msg: string) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const {
    channelId,
    masterModelId,
    masterModelLabel,
    masterRuntimeType,
    masterRuntime,
    onToast,
    onJumpToMessage,
  } = props;
  const { t } = useTranslation("projects");
  const [digest, setDigest] = useState<GroupContextDigest | null>(null);
  const [archives, setArchives] = useState<GroupEpochArchive[]>([]);
  const [archivesOpen, setArchivesOpen] = useState(false);
  const [expandedArchiveId, setExpandedArchiveId] = useState<string | null>(null);
  const [usage, setUsage] = useState<RuntimeContextUsage | null>(null);
  const [draftMarkdown, setDraftMarkdown] = useState("");
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getGroupDigest(channelId);
      setDigest(res.digest);
      setArchives(res.archives);
      setUsage(res.masterContextUsage);
      setDraftMarkdown(res.digest?.digestMarkdown ?? "");
    } catch {
      // keep silent in panel load
    } finally {
      setLoading(false);
    }
  }, [channelId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Reflect auto-compaction / other tabs' digest updates in real time.
  useEffect(() => {
    const onDigestUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ channelId?: string; digest?: GroupContextDigest }>).detail;
      if (!detail?.digest || detail.channelId !== channelId) return;
      setDigest(detail.digest);
      if (!editing) setDraftMarkdown(detail.digest.digestMarkdown ?? "");
      void load();
    };
    window.addEventListener("haoagent:group-digest-updated", onDigestUpdated);
    return () => window.removeEventListener("haoagent:group-digest-updated", onDigestUpdated);
  }, [channelId, editing, load]);

  const epoch = digest?.epoch ?? 1;

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await api.updateGroupDigest(channelId, {
        digestMarkdown: draftMarkdown,
      });
      setDigest(res.digest);
      setEditing(false);
      onToast?.(t("digest.savedToast"));
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("digest.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleMilestone = async () => {
    setArchiving(true);
    try {
      const res = await api.createGroupMilestone(channelId);
      setDigest(res.digest);
      setDraftMarkdown(res.digest.digestMarkdown);
      setArchives((prev) => [res.archive, ...prev]);
      onToast?.(t("digest.archivedToast", { epoch: res.archive.epoch }));
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("digest.archiveFailed"));
    } finally {
      setArchiving(false);
    }
  };

  return (
    <section className="ins-section group-digest-panel" aria-label={t("digest.panelAria")}>
      <GroupDigestMeter
        epoch={epoch}
        usage={usage}
        masterModelId={masterModelId}
        masterModelLabel={masterModelLabel}
        masterRuntimeType={masterRuntimeType}
        masterRuntime={masterRuntime}
      />

      {editing ? (
        <>
          <textarea
            className="group-digest-editor"
            value={draftMarkdown}
            onChange={(e) => setDraftMarkdown(e.target.value)}
            placeholder={t("digest.placeholder")}
          />
          <div className="group-digest-actions">
            <button
              type="button"
              className="btn xs primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? t("digest.saving") : t("digest.save")}
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                setDraftMarkdown(digest?.digestMarkdown ?? "");
                setEditing(false);
              }}
            >
              {t("digest.cancel")}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="dispatch-capsule-prompt">
            {loading && !digest
              ? t("digest.loading")
              : digest?.digestMarkdown || t("digest.empty")}
          </div>
          <div className="group-digest-actions">
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                setDraftMarkdown(digest?.digestMarkdown ?? "");
                setEditing(true);
              }}
            >
              {t("digest.edit")}
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={archiving}
              onClick={() => void handleMilestone()}
            >
              {archiving ? t("digest.archiving") : t("digest.milestone")}
            </button>
          </div>
        </>
      )}

      {archives.length > 0 && (
        <div className="group-digest-archives">
          <button
            type="button"
            className="dispatch-capsule-section-label group-digest-archives-toggle"
            aria-expanded={archivesOpen}
            onClick={() => setArchivesOpen((v) => !v)}
            style={{ background: "none", border: 0, padding: 0, cursor: "pointer", display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left" }}
          >
            <span>{archivesOpen ? "▾" : "▸"}</span>
            <span>{t("digest.historyHeader", { count: archives.length })}</span>
          </button>
          {archivesOpen && (
            <div className="group-digest-archive-list" style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
              {archives.map((item) => {
                const isOpen = expandedArchiveId === item.id;
                const reasonLabel =
                  item.triggerReason === "auto_watermark"
                    ? t("digest.reasonAuto")
                    : item.triggerReason === "project_switch"
                      ? t("digest.reasonProjectSwitch")
                      : t("digest.reasonManual");
                return (
                  <div
                    key={item.id}
                    className="group-digest-archive-item"
                    style={{ border: "1px solid var(--border)", borderRadius: 6, padding: "6px 8px" }}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedArchiveId(isOpen ? null : item.id)}
                      style={{ background: "none", border: 0, padding: 0, width: "100%", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, textAlign: "left", color: "inherit", fontSize: 12 }}
                    >
                      <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        Epoch #{item.epoch} · {item.title}
                      </span>
                      <span style={{ fontSize: 11, opacity: 0.7, flexShrink: 0 }}>{reasonLabel}</span>
                    </button>
                    <div style={{ fontSize: 11, opacity: 0.65, marginTop: 2 }}>
                      {item.createdAt ? new Date(item.createdAt).toLocaleString(i18n.language) : ""}
                    </div>
                    {isOpen && (
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="dispatch-capsule-prompt" style={{ margin: 0 }}>
                          {item.summaryMarkdown || t("digest.noSummary")}
                        </div>
                        {item.dividerMessageId && onJumpToMessage && (
                          <button
                            type="button"
                            className="btn xs"
                            style={{ alignSelf: "flex-start" }}
                            onClick={() => onJumpToMessage(item.dividerMessageId!)}
                          >
                            {t("digest.jumpToDivider")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
