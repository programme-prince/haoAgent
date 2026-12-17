import React, { useEffect, useState } from "react";
import type { BotConfig, ChannelRecord, WorkItemRecord, WorkItemStatus } from "@haoagent/shared";
import { api } from "../api.js";
import { GitHubIssueForm } from "./GitHubIssueForm.js";

const STATUS_META: Record<WorkItemStatus, { label: string; color: string; bg: string }> = {
  in_progress: { label: "进行中", color: "#0f766e", bg: "#e6f7f5" },
  waiting: { label: "等待外部", color: "#b45309", bg: "#fef3c7" },
  needs_you: { label: "待你拍板", color: "#b91c1c", bg: "#fee2e2" },
  done: { label: "已完成", color: "#15803d", bg: "#dcfce7" },
  cancelled: { label: "已取消", color: "#6b7280", bg: "#f3f4f6" },
};

export function WorkItemsPanel(props: {
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  channels: ChannelRecord[];
  onOpenChannel: (id: string) => void;
  refreshSignal?: number;
  showAllByDefault?: boolean;
  target?: { id: string; closed: boolean };
  onLocated?: () => void;
  onToast: (msg: string) => void;
}) {
  const targetRef = React.useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState("");
  const [items, setItems] = useState<WorkItemRecord[]>([]);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [scopeAll, setScopeAll] = useState(Boolean(props.showAllByDefault));
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState("");
  const [doneMeans, setDoneMeans] = useState("");
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState("");
  const [located, setLocated] = useState<WorkItemRecord>();
  const requestId = React.useRef(0);
  const displayed = located ? [items.find(i => i.id === located.id) ?? located, ...items.filter(i => i.id !== located.id)] : items;
  const locate = (item: WorkItemRecord, duplicate: boolean) => {
    setLocated(item);
    if (duplicate) {
      setScopeAll(true);
      if (item.closedAt) setIncludeClosed(true);
    }
    props.onToast(duplicate ? "此 Issue 已导入，已定位原工作项" : "已关联 GitHub Issue");
    void load();
  };

  const unlink = async (item: WorkItemRecord) => {
    if (!item.githubIssueUrl) return;
    setBusyId(item.id);
    try {
      await api.githubIssue({ action: "unlink", itemId: item.id, channelId: item.channelId,
        expectedVersion: item.version, url: item.githubIssueUrl });
      setLocated(undefined);
      await load();
      props.onToast("已解除本地关联，GitHub Issue 保持不变");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      setBusyId("");
    }
  };

  const load = async (current = () => true) => {
    const seq = ++requestId.current;
    try {
      const res = await api.listItems({
        channelId: scopeAll ? undefined : props.activeChannel?.id,
        includeClosed, limit: 200,
      });
      if (current() && seq === requestId.current) setItems(res.items);
    } catch {
      // ignore transient load failure
    }
  };

  useEffect(() => {
    if (props.target) {
      setScopeAll(true);
      if (props.target.closed) setIncludeClosed(true);
      setHighlight(props.target.id);
    }
  }, [props.target]);

  useEffect(() => {
    let alive = true;
    void load(() => alive);
    return () => { alive = false; };
  }, [props.activeChannel?.id, scopeAll, includeClosed, props.refreshSignal, props.target]);

  useEffect(() => {
    if (!props.target || !targetRef.current || props.target.id !== highlight) return;
    targetRef.current.focus({ preventScroll: true });
    targetRef.current.scrollIntoView({ block: "center" });
    props.onLocated?.();
  }, [items, props.target, highlight]);

  const handleCreate = async () => {
    if (!props.activeChannel || !title.trim()) return;
    try {
      await api.createItem({
        channelId: props.activeChannel.id,
        ownerBotId: props.activeChannel.masterBotId ?? props.activeChannel.memberBotIds[0] ?? null,
        title: title.trim(),
        doneMeans: doneMeans.trim(),
        description: "",
        linkedUrls: [],
      });
      setTitle("");
      setDoneMeans("");
      setShowCreate(false);
      await load();
      props.onToast("已创建工作项");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAnswer = async (itemId: string, answer: string, questionId?: string) => {
    if (!answer.trim()) return;
    setBusyId(itemId);
    try {
      await api.answerItem(itemId, answer.trim(), questionId);
      setAnswerDrafts((prev) => ({ ...prev, [itemId]: "" }));
      await load();
      props.onToast("已提交回复，Bot 将继续推进");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const handleClose = async (itemId: string, status: "done" | "cancelled") => {
    setBusyId(itemId);
    try {
      setLocated(undefined);
      await api.closeItem(itemId, status, status === "done" ? "用户手动标记完成" : "用户取消");
      await load();
      props.onToast(status === "done" ? "工作项已完成" : "工作项已取消");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const botName = (id: string | null) =>
    (id && props.bots.find((b) => b.id === id)?.name) || id || "未指派";

  return (
    <div className="ins-section">
      <div className="ins-row-between">
        <div className="ins-title">工作项看板 ({displayed.length})</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          {props.activeChannel && (
            <div className="skills-filter-pills" style={{ gap: 4 }}>
              <button
                type="button"
                className={`skills-pill ${scopeAll ? "active" : ""}`}
                style={{ padding: "3px 8px", fontSize: 11.5 }}
                onClick={() => { setLocated(undefined); setScopeAll(true); }}
              >
                全部会话
              </button>
              <button
                type="button"
                className={`skills-pill ${!scopeAll ? "active" : ""}`}
                style={{ padding: "3px 8px", fontSize: 11.5 }}
                onClick={() => { setLocated(undefined); setScopeAll(false); }}
              >
                当前会话
              </button>
            </div>
          )}
          <label style={{ fontSize: 11.5, color: "var(--muted)", display: "flex", gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={includeClosed}
              onChange={(e) => { setLocated(undefined); setIncludeClosed(e.target.checked); }}
            />
            含已关闭
          </label>
          {props.activeChannel && (
            <button className="btn xs" onClick={() => setShowCreate((v) => !v)}>
              {showCreate ? "收起" : "+ 新建"}
            </button>
          )}
        </div>
      </div>

      {props.activeChannel && <GitHubIssueForm channel={props.activeChannel} bots={props.bots} items={items} onImported={locate} />}

      {showCreate && (
        <div
          style={{
            border: "1px solid var(--border)",
            borderRadius: 10,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            background: "var(--bg-elevated, #fafafa)",
          }}
        >
          <input
            className="input"
            placeholder="工作项标题（例如：修复登录态刷新异常）"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <input
            className="input"
            placeholder="验收标准 done means（可选）"
            value={doneMeans}
            onChange={(e) => setDoneMeans(e.target.value)}
          />
          <button className="btn primary xs" onClick={() => void handleCreate()} disabled={!title.trim()}>
            创建工作项
          </button>
        </div>
      )}

      {displayed.length === 0 ? (
        <div className="ins-empty">
          当前频道暂无活跃工作项。Bot 接手正式交付任务或你点击「+ 新建」后会在此集中跟踪状态。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {displayed.map((item) => {
            const meta = STATUS_META[item.status] ?? STATUS_META.in_progress;
            const unanswered = item.questions.filter((q) => !q.answer);
            const isClosed = item.status === "done" || item.status === "cancelled";
            return (
              <div
                key={item.id}
                ref={highlight === item.id ? targetRef : undefined}
                tabIndex={-1} data-palette-item={highlight === item.id}
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 10,
                  padding: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div className="ins-row-between" style={{ gap: 6, alignItems: "flex-start" }}>
                  <div style={{ fontWeight: 600, fontSize: 13, lineHeight: 1.35, flex: 1 }}>
                    {item.title}
                  </div>
                  <span
                    style={{
                      fontSize: 11,
                      padding: "2px 7px",
                      borderRadius: 999,
                      color: meta.color,
                      background: meta.bg,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {meta.label}
                  </span>
                </div>

                <div style={{ fontSize: 11.5, color: "var(--muted)" }}>
                  负责人：{botName(item.ownerBotId)} · v{item.version}
                </div>

                {item.githubIssueUrl && (
                  <div className="gh-line">
                    <a href={item.githubIssueUrl} target="_blank" rel="noreferrer">
                      {item.githubIssueUrl.replace("https://github.com/", "").replace("/issues/", " #")}
                    </a>
                    <button className="btn xs" onClick={() => props.onOpenChannel(item.channelId)}>
                      处理会话 · {props.channels.find(c => c.id === item.channelId)?.name ?? "查看"}
                    </button>
                    <button className="btn xs" disabled={busyId === item.id} onClick={() => void unlink(item)}>解除 Issue 关联</button>
                  </div>
                )}

                {item.doneMeans && (
                  <div style={{ fontSize: 12, color: "var(--text)" }}>
                    <strong>验收：</strong>
                    {item.doneMeans}
                  </div>
                )}

                {item.waitingNote && item.status === "waiting" && (
                  <div style={{ fontSize: 12, color: "#92400e", background: "#fffbeb", padding: "5px 8px", borderRadius: 6 }}>
                    等待：{item.waitingNote}
                  </div>
                )}

                {unanswered.length > 0 && (
                  <div
                    style={{
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      borderRadius: 8,
                      padding: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    {unanswered.map((q) => (
                      <div key={q.id} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                        <div style={{ fontSize: 12, fontWeight: 600, color: "#991b1b" }}>
                          ❓ {q.prompt}
                        </div>
                        {q.options.length > 0 && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                            {q.options.map((opt, idx) => (
                              <button
                                key={opt}
                                className={`btn xs ${idx === q.recommendedIndex ? "primary" : ""}`}
                                disabled={busyId === item.id}
                                onClick={() => void handleAnswer(item.id, opt, q.id)}
                              >
                                {idx === q.recommendedIndex ? `★ ${opt}` : opt}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                    <div style={{ display: "flex", gap: 5 }}>
                      <input
                        className="input"
                        style={{ flex: 1, fontSize: 12, padding: "4px 8px" }}
                        placeholder="或输入自定义回复..."
                        value={answerDrafts[item.id] ?? ""}
                        onChange={(e) =>
                          setAnswerDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void handleAnswer(item.id, answerDrafts[item.id] ?? "");
                          }
                        }}
                      />
                      <button
                        className="btn primary xs"
                        disabled={busyId === item.id || !(answerDrafts[item.id] ?? "").trim()}
                        onClick={() => void handleAnswer(item.id, answerDrafts[item.id] ?? "")}
                      >
                        回复
                      </button>
                    </div>
                  </div>
                )}

                {!isClosed && (
                  <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                    <button
                      className="btn xs"
                      disabled={busyId === item.id}
                      onClick={() => void handleClose(item.id, "done")}
                    >
                      ✓ 标记完成
                    </button>
                    <button
                      className="btn xs"
                      disabled={busyId === item.id}
                      onClick={() => void handleClose(item.id, "cancelled")}
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
