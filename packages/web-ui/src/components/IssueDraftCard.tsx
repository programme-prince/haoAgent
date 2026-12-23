import React, { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, OfferRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconCopy, IconExternalLink, IconGithub } from "../icons.js";
import { PROJECT_URL, type FeedbackDraft } from "./FeedbackDialog.js";

interface IssueDraftValues {
  title: string;
  body: string;
}

function initialValuesForOffer(offer: OfferRecord): IssueDraftValues {
  const rawBody = typeof offer.payload.body === "string" && offer.payload.body.trim()
    ? offer.payload.body
    : offer.summary;
  return {
    title: offer.title || "",
    body: rawBody || "",
  };
}

export function IssueDraftCard(props: {
  offers: OfferRecord[];
  botMap: ReadonlyMap<string, BotConfig>;
  onResolved: (id: string, notice?: string) => void;
  onOpenFullEditor: (draft: FeedbackDraft) => void;
}) {
  const { t } = useTranslation("projects");
  const [selectedId, setSelectedId] = useState<string>(props.offers[0]?.id ?? "");
  const [draftMap, setDraftMap] = useState<Record<string, IssueDraftValues>>({});
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const bodyId = useId();

  const activeOffer = useMemo(
    () => props.offers.find((o) => o.id === selectedId) ?? props.offers[0],
    [props.offers, selectedId]
  );
  const activeIndex = activeOffer ? props.offers.findIndex((o) => o.id === activeOffer.id) : 0;

  useEffect(() => {
    if (activeOffer && activeOffer.id !== selectedId) {
      setSelectedId(activeOffer.id);
    }
  }, [activeOffer, selectedId]);

  useEffect(() => {
    setError("");
    setCopied(false);
  }, [activeOffer?.id]);

  if (!activeOffer) return null;

  const currentValues = draftMap[activeOffer.id] ?? initialValuesForOffer(activeOffer);
  const botName = props.botMap.get(activeOffer.botId)?.name || activeOffer.botId;

  const updateCurrent = (patch: Partial<IssueDraftValues>) => {
    setDraftMap((prev) => ({
      ...prev,
      [activeOffer.id]: { ...currentValues, ...patch },
    }));
    setError("");
  };

  const githubUrl = new URL(`${PROJECT_URL}/issues/new`);
  githubUrl.searchParams.set("title", currentValues.title.trim());
  githubUrl.searchParams.set("body", currentValues.body.trim());
  const tooLongForUrl = githubUrl.href.length > 7500;
  if (tooLongForUrl) {
    githubUrl.searchParams.delete("body");
  }

  const handleReject = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.decideOffer(activeOffer.id, "reject");
      props.onResolved(activeOffer.id, t("issueDraft.rejectedToast"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(activeOffer.id, t("issueDraft.alreadyHandledToast"));
        return;
      }
      setError(err instanceof Error ? err.message : t("issueDraft.actionFailed"));
      setBusy(false);
    }
  };

  const handleCopyBody = async () => {
    try {
      await navigator.clipboard.writeText(currentValues.body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError(t("issueDraft.copyFailed"));
    }
  };

  const handleOpenedGithub = () => {
    const id = activeOffer.id;
    void api
      .decideOffer(id, "accept", { note: t("issueDraft.openedNote") })
      .then(() => props.onResolved(id, t("issueDraft.openedToast")))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) {
          props.onResolved(id);
          return;
        }
        setError(err instanceof Error ? err.message : t("issueDraft.statusUpdateFailed"));
      });
  };

  const canOpenGithub = Boolean(currentValues.title.trim() && currentValues.body.trim());

  return (
    <section className="user-question-form issue-draft-card" aria-label={t("issueDraft.cardAria", { botName })}>
      <div className="question-heading">
        <strong className="issue-draft-heading">
          <IconGithub size={13} />
          <span>{t("issueDraft.cardHeading", { botName })}</span>
        </strong>
        {props.offers.length > 1 && (
          <span>
            {activeIndex + 1} / {props.offers.length}
          </span>
        )}
      </div>

      {props.offers.length > 1 && (
        <nav className="question-steps" aria-label={t("issueDraft.stepsAria")}>
          {props.offers.map((offer, i) => (
            <button
              key={offer.id}
              type="button"
              disabled={busy}
              aria-current={offer.id === activeOffer.id ? "step" : undefined}
              onClick={() => setSelectedId(offer.id)}
            >
              {offer.title ? offer.title.slice(0, 18) : t("issueDraft.draftFallback", { index: i + 1 })}
            </button>
          ))}
        </nav>
      )}

      <div className="question-body">
        <div className="issue-draft-fields">
          <label className="issue-draft-field" htmlFor={titleId}>
            <span>{t("issueDraft.titleLabel")}</span>
            <input
              id={titleId}
              type="text"
              maxLength={160}
              disabled={busy}
              value={currentValues.title}
              placeholder={t("issueDraft.titlePlaceholder")}
              onChange={(e) => updateCurrent({ title: e.target.value })}
            />
          </label>
          <label className="issue-draft-field" htmlFor={bodyId}>
            <span>{t("issueDraft.bodyLabel")}</span>
            <textarea
              id={bodyId}
              className="issue-draft-textarea"
              rows={4}
              disabled={busy}
              value={currentValues.body}
              placeholder={t("issueDraft.bodyPlaceholder")}
              onChange={(e) => updateCurrent({ body: e.target.value })}
            />
          </label>
          <p className="issue-draft-hint">
            {tooLongForUrl
              ? t("issueDraft.hintTooLong")
              : t("issueDraft.hintDefault")}
          </p>
        </div>
      </div>

      <div className="question-footer">
        {error && <span role="alert">{error}</span>}
        <button
          type="button"
          className="btn ghost xs"
          disabled={busy}
          onClick={() => void handleReject()}
        >
          {t("issueDraft.ignore")}
        </button>
        <div className="question-navigation">
          <button
            type="button"
            className="btn xs"
            disabled={busy || !currentValues.body.trim()}
            onClick={() => void handleCopyBody()}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? t("issueDraft.copied") : t("issueDraft.copyBody")}</span>
          </button>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              props.onOpenFullEditor({
                offerId: activeOffer.id,
                title: currentValues.title,
                body: currentValues.body,
              })
            }
          >
            {t("issueDraft.fullEdit")}
          </button>
          {canOpenGithub && !busy ? (
            <a
              className="btn primary xs"
              href={githubUrl.href}
              target="_blank"
              rel="noreferrer"
              onClick={handleOpenedGithub}
            >
              <span>{t("issueDraft.openGithub")}</span>
              <IconExternalLink size={12} />
            </a>
          ) : (
            <button type="button" className="btn primary xs" disabled>
              <span>{t("issueDraft.openGithub")}</span>
              <IconExternalLink size={12} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
