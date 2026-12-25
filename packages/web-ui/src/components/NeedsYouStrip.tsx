import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PendingAsk } from "@haoagent/shared";
import { api } from "../api.js";
import { IconChevronDown, IconChevronRight } from "../icons.js";

export interface NeedsYouStripProps {
  channelId: string;
  /** Increment when approval/dispatch events arrive so the strip refreshes without polling. */
  refreshSignal: number;
  onJumpToSession?: (channelId: string) => void;
  onNotify?: (message: string) => void;
}

function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function NeedsYouStrip(props: NeedsYouStripProps) {
  const { channelId, refreshSignal, onJumpToSession, onNotify } = props;
  const { t } = useTranslation("activity");
  const [asks, setAsks] = useState<PendingAsk[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string>("");
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, Record<string, string>>>({});
  const reqGenRef = React.useRef(0);

  const load = useCallback(async () => {
    const gen = ++reqGenRef.current;
    if (!channelId) {
      setAsks([]);
      setExpanded(false);
      setQuestionDrafts({});
      return;
    }
    try {
      const res = await api.listNeedsYou(channelId);
      if (gen !== reqGenRef.current) return;
      setAsks(res.asks);
      if (res.asks.length === 0) setExpanded(false);
      const validIds = new Set(res.asks.map((a) => a.askId));
      setQuestionDrafts((prev) => {
        let changed = false;
        const next: Record<string, Record<string, string>> = {};
        for (const [id, val] of Object.entries(prev)) {
          if (validIds.has(id)) next[id] = val;
          else changed = true;
        }
        return changed ? next : prev;
      });
    } catch {
      // Keep last known state on transient network errors.
    }
  }, [channelId]);

  useEffect(() => {
    setAsks([]);
    setExpanded(false);
    setQuestionDrafts({});
  }, [channelId]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  if (asks.length === 0) return null;

  const approvalCount = asks.filter((a) => a.source === "approval").length;
  const questionCount = asks.filter((a) => a.source === "question").length;
  const ciCount = asks.filter((a) => a.source === "ci_failed").length;

  const submitAnswer = async (
    ask: PendingAsk,
    decision: "allow" | "deny" | "dismiss",
    answers?: Record<string, string>
  ) => {
    setBusyId(ask.askId);
    try {
      await api.answerNeedsYou(ask.askId, { decision, answers });
      setAsks((prev) => prev.filter((item) => item.askId !== ask.askId));
      setQuestionDrafts((prev) => {
        const next = { ...prev };
        delete next[ask.askId];
        return next;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotify?.(msg || t("needsYou.staleError"));
      await load();
    } finally {
      setBusyId("");
    }
  };

  return (
    <div className={`needs-you-strip ${expanded ? "is-expanded" : ""}`} role="region" aria-label={t("needsYou.regionAria")}>
      <button
        type="button"
        className="needs-you-bar"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="needs-you-dot" aria-hidden="true" />
        <span className="needs-you-count">{t("needsYou.total", { count: asks.length })}</span>
        <span className="needs-you-badges">
          {approvalCount > 0 && (
            <span className="needs-you-badge">{t("needsYou.approvals", { count: approvalCount })}</span>
          )}
          {questionCount > 0 && (
            <span className="needs-you-badge">{t("needsYou.questions", { count: questionCount })}</span>
          )}
          {ciCount > 0 && (
            <span className="needs-you-badge danger">{t("needsYou.ciFailures", { count: ciCount })}</span>
          )}
        </span>
        <span className="needs-you-toggle">
          {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          <span>{expanded ? t("needsYou.collapse") : t("needsYou.expand")}</span>
        </span>
      </button>

      {expanded && (
        <div className="needs-you-list">
          {asks.map((ask) => {
            const isBusy = busyId === ask.askId;
            const isChild = ask.channelId !== channelId;
            const draft = questionDrafts[ask.askId] ?? {};
            const canSubmitQuestions =
              !ask.questions ||
              ask.questions.length === 0 ||
              ask.questions.every((q) => Boolean(draft[q.question]?.trim()));

            return (
              <div key={ask.askId} className={`needs-you-item source-${ask.source}`}>
                <div className="needs-you-item-head">
                  <span className={`needs-you-pill ${ask.danger ? "danger" : ""}`}>
                    {t(`needsYou.source.${ask.source}`)}
                  </span>
                  <span className="needs-you-item-title" title={ask.summary}>
                    {ask.title}
                  </span>
                  {isChild && onJumpToSession && (
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => onJumpToSession(ask.channelId)}
                    >
                      {t("needsYou.openSession")}
                    </button>
                  )}
                </div>

                {ask.source === "ci_failed" && (
                  <div className="needs-you-item-meta">
                    <span>{ask.summary}</span>
                    {isSafeHttpUrl(ask.prUrl) && (
                      <a href={ask.prUrl} target="_blank" rel="noreferrer" className="needs-you-link">
                        {t("needsYou.viewPr")}
                      </a>
                    )}
                  </div>
                )}

                {ask.source !== "ci_failed" && ask.summary && ask.summary !== ask.title && (
                  <div className="needs-you-item-meta">
                    <span>{ask.summary}</span>
                  </div>
                )}

                {ask.source === "question" && ask.questions && ask.questions.length > 0 && (
                  <div className="needs-you-questions">
                    {ask.questions.map((q) => (
                      <div key={q.question} className="needs-you-question-block">
                        <div className="needs-you-question-text">{q.question}</div>
                        <div className="needs-you-question-options" role="group" aria-label={q.question}>
                          {q.options.map((opt) => {
                            const selected = draft[q.question] === opt.label;
                            return (
                              <button
                                key={opt.label}
                                type="button"
                                disabled={isBusy}
                                aria-pressed={selected}
                                className={`needs-you-opt-btn ${selected ? "active" : ""}`}
                                onClick={() =>
                                  setQuestionDrafts((prev) => ({
                                    ...prev,
                                    [ask.askId]: { ...(prev[ask.askId] ?? {}), [q.question]: opt.label },
                                  }))
                                }
                              >
                                {opt.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="needs-you-item-actions">
                  {ask.source === "approval" && (
                    <>
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={isBusy}
                        onClick={() => void submitAnswer(ask, "allow")}
                      >
                        {t("needsYou.allow")}
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={isBusy}
                        onClick={() => void submitAnswer(ask, "deny")}
                      >
                        {t("needsYou.deny")}
                      </button>
                    </>
                  )}
                  {ask.source === "question" && (
                    <>
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={isBusy || !canSubmitQuestions}
                        onClick={() => void submitAnswer(ask, "allow", draft)}
                      >
                        {t("needsYou.submitAnswer")}
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={isBusy}
                        onClick={() => void submitAnswer(ask, "deny")}
                      >
                        {t("needsYou.skip")}
                      </button>
                    </>
                  )}
                  {ask.source === "ci_failed" && (
                    <button
                      type="button"
                      className="btn xs"
                      disabled={isBusy}
                      onClick={() => void submitAnswer(ask, "dismiss")}
                    >
                      {t("needsYou.dismiss")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
