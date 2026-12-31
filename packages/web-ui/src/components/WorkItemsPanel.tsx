import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CODE_HOST_META, formatIssueKey, parseCodeHostIssueUrl } from "@haoagent/shared";
import type { BotConfig, ChannelRecord, WorkItemRecord, WorkItemStatus } from "@haoagent/shared";
import { api } from "../api.js";
import { IconCheckSquare, IconGithub, IconGitee, IconPlus } from "../icons.js";
import { CodeHostIssueForm } from "./CodeHostIssueForm.js";
import "./work-items.css";
import "./contextual-hint.css";

const STATUS_LABEL_KEYS = {
  in_progress: "workItems.status.in_progress",
  waiting: "workItems.status.waiting",
  needs_you: "workItems.status.needs_you",
  done: "workItems.status.done",
  cancelled: "workItems.status.cancelled",
} as const satisfies Record<WorkItemStatus, string>;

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
  const { t } = useTranslation("memory");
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
  const issueProviderName = (url?: string) =>
    CODE_HOST_META[parseCodeHostIssueUrl(url ?? "")?.provider ?? "github"].name;
  const locate = (item: WorkItemRecord, duplicate: boolean) => {
    setLocated(item);
    if (duplicate) {
      setScopeAll(true);
      if (item.closedAt) setIncludeClosed(true);
    }
    props.onToast(t(duplicate ? "workItems.toasts.duplicateIssue" : "workItems.toasts.linkedIssue", {
      provider: issueProviderName(item.githubIssueUrl),
    }));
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
      props.onToast(t("workItems.toasts.unlinkedIssue", {
        provider: issueProviderName(item.githubIssueUrl),
      }));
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
      props.onToast(t("workItems.toasts.created"));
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
      props.onToast(t("workItems.toasts.answered"));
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
      await api.closeItem(
        itemId,
        status,
        status === "done" ? t("workItems.closeReasons.done") : t("workItems.closeReasons.cancelled")
      );
      await load();
      props.onToast(t(status === "done" ? "workItems.toasts.done" : "workItems.toasts.cancelled"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const botName = (id: string | null) =>
    (id && props.bots.find((b) => b.id === id)?.name) || id || t("workItems.unassigned");

  const createForm = showCreate && props.activeChannel && (
    <div className="wi-create">
      <div className="wi-create-head">
        <span className="wi-create-title">{t("workItems.create.title")}</span>
        <span className="wi-create-hint">{t("workItems.create.hint", { channel: props.activeChannel.name })}</span>
      </div>
      <input
        className="input"
        placeholder={t("workItems.create.titlePlaceholder")}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void handleCreate(); }}
      />
      <input
        className="input"
        placeholder={t("workItems.create.doneMeansPlaceholder")}
        value={doneMeans}
        onChange={(e) => setDoneMeans(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") void handleCreate(); }}
      />
      <div className="wi-create-actions">
        <button type="button" className="btn sm primary" onClick={() => void handleCreate()} disabled={!title.trim()}>
          {t("workItems.create.submit")}
        </button>
        <button type="button" className="btn sm" onClick={() => setShowCreate(false)}>
          {t("workItems.create.cancel")}
        </button>
      </div>
    </div>
  );

  return (
    <div className="wi-board">
      <div className="wi-toolbar" data-onboarding-anchor="tasks-hub-filter">
        <div className="wi-toolbar-left">
          {props.activeChannel && (
            <div className="wi-segmented" role="group" aria-label={t("workItems.toolbar.scopeAria")}>
              <button
                type="button"
                className={`wi-seg-btn ${scopeAll ? "active" : ""}`}
                aria-pressed={scopeAll}
                onClick={() => { setLocated(undefined); setScopeAll(true); }}
              >
                {t("workItems.toolbar.allSessions")}
              </button>
              <button
                type="button"
                className={`wi-seg-btn ${!scopeAll ? "active" : ""}`}
                aria-pressed={!scopeAll}
                onClick={() => { setLocated(undefined); setScopeAll(false); }}
              >
                {t("workItems.toolbar.currentSession")}
              </button>
            </div>
          )}
          <span className="wi-count">{t("workItems.toolbar.count", { count: displayed.length })}</span>
        </div>
        <div className="wi-toolbar-right">
          <label className="wi-check">
            <input
              type="checkbox"
              checked={includeClosed}
              onChange={(e) => { setLocated(undefined); setIncludeClosed(e.target.checked); }}
            />
            {t("workItems.toolbar.includeClosed")}
          </label>
          {props.activeChannel && (
            <button type="button" className="btn sm" data-onboarding-anchor="tasks-hub-new" onClick={() => setShowCreate((v) => !v)}>
              <IconPlus size={12} />
              {showCreate ? t("workItems.toolbar.collapse") : t("workItems.toolbar.new")}
            </button>
          )}
        </div>
      </div>

      {props.activeChannel && <CodeHostIssueForm channel={props.activeChannel} bots={props.bots} items={items} onImported={locate} />}
      {createForm}

      {displayed.length === 0 ? (
        <div className="wi-empty" data-onboarding-anchor="tasks-hub-list">
          <div className="wi-empty-icon">
            <IconCheckSquare size={20} />
          </div>
          <div className="wi-empty-title">{t("workItems.empty.title")}</div>
          <p className="wi-empty-desc">{t("workItems.empty.desc")}</p>
          {props.activeChannel && (
            <>
              <button type="button" className="btn sm primary" onClick={() => setShowCreate(true)}>
                <IconPlus size={12} />
                {t("workItems.create.submit")}
              </button>
              <div className="wi-starter-chips">
                <button
                  type="button"
                  className="wi-starter-chip"
                  onClick={() => {
                    setTitle(t("workItems.starterTemplates.prefillBug.title"));
                    setDoneMeans(t("workItems.starterTemplates.prefillBug.doneMeans"));
                    setShowCreate(true);
                  }}
                >
                  <IconPlus size={11} />
                  {t("workItems.starterTemplates.prefillBug.chip")}
                </button>
                <button
                  type="button"
                  className="wi-starter-chip"
                  onClick={() => {
                    setTitle(t("workItems.starterTemplates.prefillDoc.title"));
                    setDoneMeans(t("workItems.starterTemplates.prefillDoc.doneMeans"));
                    setShowCreate(true);
                  }}
                >
                  <IconPlus size={11} />
                  {t("workItems.starterTemplates.prefillDoc.chip")}
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="wi-list" data-onboarding-anchor="tasks-hub-list">
          {displayed.map((item) => {
            const status = STATUS_LABEL_KEYS[item.status] ? item.status : "in_progress";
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
                  <span className={`wi-status is-${status}`}>{t(STATUS_LABEL_KEYS[status])}</span>
                </div>

                <div className="wi-card-meta">
                  <span>{t("workItems.card.owner", { name: botName(item.ownerBotId) })}</span>
                  <span className="wi-meta-dot" aria-hidden="true">·</span>
                  <span className="wi-version">v{item.version}</span>
                </div>

                {item.githubIssueUrl && (() => {
                  const parsedIssue = parseCodeHostIssueUrl(item.githubIssueUrl);
                  const BrandIcon = parsedIssue?.provider === "gitee" ? IconGitee : IconGithub;
                  return (
                  <div className="wi-issue-row">
                    <a className="wi-issue-link" href={item.githubIssueUrl} target="_blank" rel="noreferrer">
                      <BrandIcon size={13} />
                      {parsedIssue
                        ? `${parsedIssue.repo} ${formatIssueKey(parsedIssue.provider, parsedIssue.key)}`
                        : item.githubIssueUrl}
                    </a>
                    <button type="button" className="btn xs" onClick={() => props.onOpenChannel(item.channelId)}>
                      {t("workItems.card.openSession", {
                        name: props.channels.find(c => c.id === item.channelId)?.name ?? t("workItems.card.viewSessionFallback"),
                      })}
                    </button>
                    <button type="button" className="btn xs" disabled={busyId === item.id} onClick={() => void unlink(item)}>
                      {t("workItems.card.unlinkIssue")}
                    </button>
                  </div>
                  );
                })()}

                {item.doneMeans && (
                  <div className="wi-done">
                    <span className="wi-field-label">{t("workItems.card.acceptanceLabel")}</span>
                    <span>{item.doneMeans}</span>
                  </div>
                )}

                {item.waitingNote && item.status === "waiting" && (
                  <div className="wi-note is-waiting">
                    <span className="wi-field-label">{t("workItems.card.waitingLabel")}</span>
                    <span>{item.waitingNote}</span>
                  </div>
                )}

                {unanswered.length > 0 && (
                  <div className="wi-question">
                    <div className="wi-question-head">{t("workItems.card.questionHead")}</div>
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
                                title={idx === q.recommendedIndex ? t("workItems.card.recommendedTitle") : undefined}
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
                        placeholder={t("workItems.card.replyPlaceholder")}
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
                        {t("workItems.card.reply")}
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
                      {t("workItems.card.markDone")}
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={busyId === item.id}
                      onClick={() => void handleClose(item.id, "cancelled")}
                    >
                      {t("workItems.card.cancel")}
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
