import React, { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OfferRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconCopy, IconExternalLink, IconGithub } from "../icons.js";
import { PROJECT_URL, type FeedbackDraft } from "./FeedbackDialog.js";
import { PromptCard } from "./PromptCard.js";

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

export function IssueDraftCard({ offer, botName, onResolved, onOpenFullEditor }: {
  offer: OfferRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
  onOpenFullEditor: (draft: FeedbackDraft) => void;
}) {
  const { t } = useTranslation("projects");
  const [currentValues, setCurrentValues] = useState(() => initialValuesForOffer(offer));
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const bodyId = useId();

  const updateCurrent = (patch: Partial<IssueDraftValues>) => {
    setCurrentValues((prev) => ({ ...prev, ...patch }));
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
      await api.decideOffer(offer.id, "reject");
      onResolved(offer.id, t("issueDraft.rejectedToast"));
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.code === "core.offerAlreadyHandled")) {
        onResolved(offer.id, t("issueDraft.alreadyHandledToast"));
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
    const id = offer.id;
    void api
      .decideOffer(id, "accept", { note: t("issueDraft.openedNote") })
      .then(() => onResolved(id, t("issueDraft.openedToast")))
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 404 || err.code === "core.offerAlreadyHandled")) {
          onResolved(id);
          return;
        }
        setError(err instanceof Error ? err.message : t("issueDraft.statusUpdateFailed"));
      });
  };

  const canOpenGithub = Boolean(currentValues.title.trim() && currentValues.body.trim());

  return (
    <PromptCard
      label={t("issueDraft.cardAria", { botName })}
      heading={<span className="issue-draft-heading"><IconGithub size={13} />{t("issueDraft.cardHeading", { botName })}</span>}
      error={error}
      secondaryAction={(
        <button
          type="button"
          className="btn ghost xs"
          disabled={busy}
          onClick={() => void handleReject()}
        >
          {t("issueDraft.ignore")}
        </button>
      )}
      actions={<>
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
              onOpenFullEditor({
                offerId: offer.id,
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
      </>}
    >
      <div className="issue-draft-fields">
        <label className="issue-draft-field" htmlFor={titleId}>
          <span>{t("issueDraft.titleLabel")}</span>
          <input id={titleId} type="text" maxLength={160} disabled={busy} value={currentValues.title}
            placeholder={t("issueDraft.titlePlaceholder")} onChange={(e) => updateCurrent({ title: e.target.value })} />
        </label>
        <label className="issue-draft-field" htmlFor={bodyId}>
          <span>{t("issueDraft.bodyLabel")}</span>
          <textarea id={bodyId} className="issue-draft-textarea" rows={4} disabled={busy} value={currentValues.body}
            placeholder={t("issueDraft.bodyPlaceholder")} onChange={(e) => updateCurrent({ body: e.target.value })} />
        </label>
        <p className="issue-draft-hint">{t(tooLongForUrl ? "issueDraft.hintTooLong" : "issueDraft.hintDefault")}</p>
      </div>
    </PromptCard>
  );
}
