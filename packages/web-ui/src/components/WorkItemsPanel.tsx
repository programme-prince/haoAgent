import React, { useEffect, useState } from "react";
import type { BotConfig, ChannelRecord, WorkItemRecord, WorkItemStatus } from "@haoagent/shared";
import { api } from "../api.js";
import { IconCheckSquare, IconGithub, IconPlus } from "../icons.js";
import { GitHubIssueForm } from "./GitHubIssueForm.js";
import "./work-items.css";

const STATUS_LABEL: Record<WorkItemStatus, string> = {
  in_progress: "进行中",
  waiting: "等待外部",
  needs_you: "待你拍板",
  done: "已完成",
  cancelled: "已取消",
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

  const createForm = showCreate && props.activeChannel && (
    <div className="wi-create">
      <div className="wi-create-head">
        <span className="wi-create-title">新建工作项</span>
        <span className="wi-create-hint">归属于「{props.activeChannel.name}」</span>
      </div>
      <input
        className="input"
        placeholder="工作项标题（例如：修复登录态刷新异常）"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void handleCreate(); }}
      />
      <input
        className="input"
        placeholder="验收标准 done means（可选）"
        value={doneMeans}
        onChange={(e) => setDoneMeans(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void handleCreate(); }}
      />
      <div className="wi-create-actions">
        <button type="button" className="btn sm primary" onClick={() => void handleCreate()} disabled={!title.trim()}>
          创建工作项
        </button>
        <button type="button" className="btn sm" onClick={() => setShowCreate(false)}>取消</button>
      </div>
    </div>
  );

  return (
    <div className="wi-board">
      <div className="wi-toolbar">
        <div className="wi-toolbar-left">
          {props.activeChannel && (
            <div className="wi-segmented" role="group" aria-label="看板范围">
              <button
                type="button"
                className={`wi-seg-btn ${scopeAll ? "active" : ""}`}
                aria-pressed={scopeAll}
                onClick={() => { setLocated(undefined); setScopeAll(true); }}
              >
                全部会话
              </button>
              <button
                type="button"
                className={`wi-seg-btn ${!scopeAll ? "active" : ""}`}
                aria-pressed={!scopeAll}
                onClick={() => { setLocated(undefined); setScopeAll(false); }}
              >
                当前会话
              </button>
            </div>
          )}
          <span className="wi-count">{displayed.length} 个工作项</span>
        </div>
        <div className="wi-toolbar-right">
          <label className="wi-check">
            <input
              type="checkbox"
              checked={includeClosed}
              onChange={(e) => { setLocated(undefined); setIncludeClosed(e.target.checked); }}
            />
            含已关闭
          </label>
          {props.activeChannel && (
            <button type="button" className="btn sm" onClick={() => setShowCreate((v) => !v)}>
              <IconPlus size={12} />
              {showCreate ? "收起" : "新建"}
            </button>
          )}
        </div>
      </div>

      {props.activeChannel && <GitHubIssueForm channel={props.activeChannel} bots={props.bots} items={items} onImported={locate} />}
      {createForm}

      {displayed.length === 0 ? (
        <div className="wi-empty">
          <div className="wi-empty-icon">
            <IconCheckSquare size={20} />
          </div>
          <div className="wi-empty-title">还没有工作项</div>
          <p className="wi-empty-desc">Bot 接手正式交付任务后会在这里登记进展与待你拍板的问题；也可以手动新建一条。</p>
          {props.activeChannel && (
            <button type="button" className="btn sm primary" onClick={() => setShowCreate(true)}>
              <IconPlus size={12} />
              新建工作项
            </button>
          )}
        </div>
      ) : (
        <div className="wi-list">
          {displayed.map((item) => {
            const status = STATUS_LABEL[item.status] ? item.status : "in_progress";
            const unanswered = item.questions.filter((q) => !q.answer);
            const isClosed = item.status === "done" || item.status === "cancelled";
            return (
              <article
                key={item.id}
                ref={highlight === item.id ? targetRef : undefined}
                tabIndex={-1}
                data-palette-item={highlight === item.id ? "" : undefined}
                className={`wi-card is-${status}`}
              >
                <div className="wi-card-head">
                  <h3 className="wi-card-title">{item.title}</h3>
                  <span className={`wi-status is-${status}`}>{STATUS_LABEL[status]}</span>
                </div>

                <div className="wi-card-meta">
                  <span>负责人 · {botName(item.ownerBotId)}</span>
                  <span className="wi-meta-dot" aria-hidden="true">·</span>
                  <span className="wi-version">v{item.version}</span>
                </div>

                {item.githubIssueUrl && (
                  <div className="wi-issue-row">
                    <a className="wi-issue-link" href={item.githubIssueUrl} target="_blank" rel="noreferrer">
                      <IconGithub size={13} />
                      {item.githubIssueUrl.replace("https://github.com/", "").replace("/issues/", " #")}
                    </a>
                    <button type="button" className="btn xs" onClick={() => props.onOpenChannel(item.channelId)}>
                      处理会话 · {props.channels.find(c => c.id === item.channelId)?.name ?? "查看"}
                    </button>
                    <button type="button" className="btn xs" disabled={busyId === item.id} onClick={() => void unlink(item)}>
                      解除 Issue 关联
                    </button>
                  </div>
                )}

                {item.doneMeans && (
                  <div className="wi-done">
                    <span className="wi-field-label">验收</span>
                    <span>{item.doneMeans}</span>
                  </div>
                )}

                {item.waitingNote && item.status === "waiting" && (
                  <div className="wi-note is-waiting">
                    <span className="wi-field-label">等待</span>
                    <span>{item.waitingNote}</span>
                  </div>
                )}

                {unanswered.length > 0 && (
                  <div className="wi-question">
                    <div className="wi-question-head">需要你拍板</div>
                    {unanswered.map((q) => (
                      <div key={q.id} className="wi-question-item">
                        <div className="wi-question-prompt">{q.prompt}</div>
                        {q.options.length > 0 && (
                          <div className="wi-options">
                            {q.options.map((opt, idx) => (
                              <button
                                key={opt}
                                type="button"
                                className={`wi-option ${idx === q.recommendedIndex ? "is-recommended" : ""}`}
                                disabled={busyId === item.id}
                                title={idx === q.recommendedIndex ? "推荐选项" : undefined}
                                onClick={() => void handleAnswer(item.id, opt, q.id)}
                              >
                                {idx === q.recommendedIndex && <span className="wi-option-star" aria-hidden="true">★</span>}
                                {opt}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                    <div className="wi-reply-row">
                      <input
                        className="input"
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
                        type="button"
                        className="btn sm primary"
                        disabled={busyId === item.id || !(answerDrafts[item.id] ?? "").trim()}
                        onClick={() => void handleAnswer(item.id, answerDrafts[item.id] ?? "")}
                      >
                        回复
                      </button>
                    </div>
                  </div>
                )}

                {!isClosed && (
                  <div className="wi-card-actions">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={busyId === item.id}
                      onClick={() => void handleClose(item.id, "done")}
                    >
                      ✓ 标记完成
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={busyId === item.id}
                      onClick={() => void handleClose(item.id, "cancelled")}
                    >
                      取消
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
