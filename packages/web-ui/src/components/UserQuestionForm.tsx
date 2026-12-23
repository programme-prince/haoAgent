import React, { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { readUserQuestions, type ApprovalRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconChevronRight } from "../icons.js";

interface DraftAnswer {
  selected: string[];
  other: boolean;
  text: string;
}

export function UserQuestionForm({ request, botName, onResolved }: {
  request: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const { t } = useTranslation("editor");
  const questions = readUserQuestions(request.detail.input);
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<DraftAnswer[]>(() => questions.map(q => ({
    selected: [], other: q.options.length === 0, text: "",
  })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const question = questions[step];
  const draft = drafts[step];
  const answers = drafts.map(d => [...d.selected, ...(d.other && d.text.trim() ? [d.text.trim()] : [])].join(", "));
  const ready = drafts.map((d, i) => Boolean(answers[i]) && (!d.other || Boolean(d.text.trim())));
  const complete = ready.length > 0 && ready.every(Boolean);
  const actionLabel = complete ? t("userQuestion.submit") : step < questions.length - 1 ? t("userQuestion.next") :
    ready.slice(0, step).every(Boolean) ? t("userQuestion.submit") : t("userQuestion.continue");

  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0; }, [step]);

  function changeDraft(next: DraftAnswer) {
    setDrafts(prev => prev.map((d, index) => index === step ? next : d));
    setError("");
  }

  async function submit(skip = false) {
    if (busy || (!skip && !ready[step])) return;
    if (!skip && !complete) {
      const next = ready.findIndex((valid, i) => !valid && i > step);
      setStep(next >= 0 ? next : ready.indexOf(false));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = Object.fromEntries(questions.map((q, i) => [q.question, answers[i]]));
      await api.decideApproval(request.id, skip ? "deny" : "allow", skip ? t("userQuestion.skipReason") : "", skip ? undefined : result);
      onResolved(request.id, skip ? t("userQuestion.skippedNotice") : t("userQuestion.submittedNotice"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onResolved(request.id, t("userQuestion.expiredNotice"));
        return;
      }
      setError(err instanceof Error ? err.message : t("userQuestion.submitFailed"));
      setBusy(false);
    }
  }

  return <form className="user-question-form" aria-label={t("userQuestion.formAria", { botName })}
    onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className="question-heading">
      <strong>{t("userQuestion.heading", { botName })}</strong>
      {questions.length > 1 && <span>{step + 1} / {questions.length}</span>}
    </div>
    {questions.length > 1 && <nav className="question-steps" aria-label={t("userQuestion.stepsAria")}>
      {questions.map((q, i) => <button key={q.question} type="button" disabled={busy}
        aria-current={i === step ? "step" : undefined} onClick={() => setStep(i)}>
        {ready[i] && <IconCheck size={12} />}{q.header || t("userQuestion.stepFallback", { index: i + 1 })}
      </button>)}
    </nav>}
    <div ref={bodyRef} className="question-body">
      {question && draft ? <fieldset key={question.question} disabled={busy} aria-labelledby={headingId}>
        <legend id={headingId}>{question.question}{question.multiSelect && <small>{t("userQuestion.multiSelect")}</small>}</legend>
        {question.options.map((option, index) => {
          const checked = draft.selected.includes(option.label);
          return <label className="question-option" key={option.label}>
            <input type={question.multiSelect ? "checkbox" : "radio"} name={headingId} checked={checked}
              onChange={() => {
                if (!question.multiSelect) changeDraft({ ...draft, selected: [option.label], other: false });
                else changeDraft({ ...draft, selected: checked ? draft.selected.filter(s => s !== option.label) : [...draft.selected, option.label] });
              }} />
            <span className="question-number" aria-hidden="true">{checked ? <IconCheck size={12} /> : index + 1}</span>
            <span className="question-choice-text">{option.label}
              {option.description && <small>{option.description}</small>}
              {option.preview && checked && <pre>{option.preview}</pre>}
            </span>
          </label>;
        })}
        {question.options.length > 0 && <label className="question-option">
          <input type={question.multiSelect ? "checkbox" : "radio"} name={headingId} checked={draft.other}
            onChange={() => {
              changeDraft({ ...draft, selected: question.multiSelect ? draft.selected : [], other: !draft.other });
              if (!draft.other) requestAnimationFrame(() => textRef.current?.focus());
            }} />
          <span className="question-number" aria-hidden="true">{draft.other ? <IconCheck size={12} /> : question.options.length + 1}</span>
          <span className="question-choice-text">{t("userQuestion.otherOption")}</span>
        </label>}
        {draft.other && <input type="text" ref={textRef} aria-label={t("userQuestion.customAria")} placeholder={t("userQuestion.customPlaceholder")} value={draft.text}
          onKeyDown={e => { if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault(); }}
          onChange={e => changeDraft({ ...draft, text: e.target.value })} />}
      </fieldset> : <p>{t("userQuestion.malformed")}</p>}
    </div>
    <div className="question-footer">
      {error && <span role="alert">{error}</span>}
      <button type="button" className="btn ghost xs" disabled={busy} onClick={() => void submit(true)}>{t("userQuestion.skip")}</button>
      <div className="question-navigation">
        {step > 0 && <button type="button" className="btn xs" disabled={busy} onClick={() => setStep(step - 1)}>{t("userQuestion.prev")}</button>}
        <button type="submit" className="btn primary xs" disabled={busy || !ready[step]}>
          {busy ? t("userQuestion.submitting") : actionLabel}
          {!busy && !complete && step < questions.length - 1 && <IconChevronRight size={12} />}
        </button>
      </div>
    </div>
  </form>;
}
