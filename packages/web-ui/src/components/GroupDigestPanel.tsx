import React, { useCallback, useEffect, useState } from "react";
import type {
  GroupContextDigest,
  GroupEpochArchive,
  RuntimeContextUsage,
} from "@haoagent/shared";
import { api } from "../api.js";

function formatCompactTokens(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(Math.round(n));
}

export function GroupDigestEntry(props: {
  channelId: string;
  onOpen: () => void;
}) {
  const { channelId, onOpen } = props;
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
      title="打开右侧群聊状态卡摘要（阶段归档与摘要）"
      onClick={onOpen}
    >
      <span>{digest ? `状态卡 · Epoch #${digest.epoch}` : "状态卡"}</span>
      {archiveCount > 0 && (
        <span className="group-digest-entry-count">{archiveCount} 条归档</span>
      )}
    </button>
  );
}

export function GroupDigestPanel(props: {
  channelId: string;
  onToast?: (msg: string) => void;
  onJumpToMessage?: (messageId: string) => void;
}) {
  const { channelId, onToast, onJumpToMessage } = props;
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

  const tokens = usage?.tokens ?? 0;
  const windowLimit = usage?.window ?? 200_000;
  const ratio = windowLimit > 0 ? Math.min(1, tokens / windowLimit) : 0;
  const percent = Math.round(ratio * 100);
  const epoch = digest?.epoch ?? 1;

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await api.updateGroupDigest(channelId, {
        digestMarkdown: draftMarkdown,
      });
      setDigest(res.digest);
      setEditing(false);
      onToast?.("已保存群聊状态卡（L1）");
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : "保存失败");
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
      onToast?.(`已归档至 Epoch #${res.archive.epoch} 并开启新阶段`);
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : "阶段归档失败");
    } finally {
      setArchiving(false);
    }
  };

  return (
    <section className="ins-section group-digest-panel" aria-label="群聊上下文状态">
      <div className="group-digest-meter">
        <div className="group-digest-meter-row">
          <span>上下文状态</span>
          <span>Epoch #{epoch}</span>
        </div>
        <div className="group-digest-meter-row">
          <span>主 Bot 水位</span>
          <span className="mono">
            {usage?.tokens != null
              ? `${formatCompactTokens(tokens)} / ${formatCompactTokens(windowLimit)} (${percent}%)`
              : "未连接原生窗口"}
          </span>
        </div>
        <div className="group-digest-bar" aria-hidden="true">
          <div
            className="group-digest-bar-fill"
            style={{ width: `${usage?.tokens != null ? percent : 0}%` }}
          />
        </div>
      </div>

      {editing ? (
        <>
          <textarea
            className="group-digest-editor"
            value={draftMarkdown}
            onChange={(e) => setDraftMarkdown(e.target.value)}
            placeholder="填写当前目标、已敲定决策、里程碑与未决项…"
          />
          <div className="group-digest-actions">
            <button
              type="button"
              className="btn xs primary"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存状态卡"}
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                setDraftMarkdown(digest?.digestMarkdown ?? "");
                setEditing(false);
              }}
            >
              取消
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="dispatch-capsule-prompt">
            {loading && !digest
              ? "加载中…"
              : digest?.digestMarkdown || "暂无 L1 状态卡，积累讨论或手动归档后自动生成。"}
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
              编辑状态卡
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={archiving}
              onClick={() => void handleMilestone()}
            >
              {archiving ? "归档中…" : "阶段归档 / 新开议题"}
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
            <span>历史阶段归档（{archives.length}）</span>
          </button>
          {archivesOpen && (
            <div className="group-digest-archive-list" style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
              {archives.map((item) => {
                const isOpen = expandedArchiveId === item.id;
                const reasonLabel =
                  item.triggerReason === "auto_watermark"
                    ? "自动"
                    : item.triggerReason === "project_switch"
                      ? "切换项目"
                      : "手动";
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
                      {item.createdAt ? new Date(item.createdAt).toLocaleString() : ""}
                    </div>
                    {isOpen && (
                      <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="dispatch-capsule-prompt" style={{ margin: 0 }}>
                          {item.summaryMarkdown || "（无摘要内容）"}
                        </div>
                        {item.dividerMessageId && onJumpToMessage && (
                          <button
                            type="button"
                            className="btn xs"
                            style={{ alignSelf: "flex-start" }}
                            onClick={() => onJumpToMessage(item.dividerMessageId!)}
                          >
                            跳转分隔消息 ↗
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
