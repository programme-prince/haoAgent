import React, { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconEye, IconEyeOff, IconLock } from "../icons.js";

interface PrivateCandidateItem {
  id: string;
  privateLabel: string;
  category: string;
  preselected?: boolean;
}

export function PrivateMemoryApprovalCard(props: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const { t } = useTranslation("memory");

  const candidates = useMemo<PrivateCandidateItem[]>(() => {
    const raw = props.approval.detail.candidates;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((x) => ({
        id: String(x.id || ""),
        privateLabel: String(x.privateLabel || t("approvalCard.defaultLabel")),
        category: String(x.category || "general"),
        preselected: Boolean(x.preselected),
      }))
      .filter((x) => Boolean(x.id));
  }, [props.approval.detail.candidates, t]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const pre = candidates.filter((c) => c.preselected).map((c) => c.id);
    return new Set(pre.length > 0 ? pre : candidates.map((c) => c.id));
  });
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const headingId = useId();

  // Clear local revealed plaintext on unmount or approval change
  useEffect(() => {
    setRevealed({});
    setError("");
    const pre = candidates.filter((c) => c.preselected).map((c) => c.id);
    setSelectedIds(new Set(pre.length > 0 ? pre : candidates.map((c) => c.id)));
  }, [props.approval.id, candidates]);

  const toggleSelect = (id: string) => {
    setError("");
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleReveal = async (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (revealed[id] !== undefined) {
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    try {
      const res = await api.revealPrivateMemoryFact(id);
      setRevealed((prev) => ({ ...prev, [id]: res.text }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("approvalCard.errors.decryptPreview"));
    }
  };

  const submitAllow = async (grantMode: "once" | "session") => {
    if (busy) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) {
      setError(t("approvalCard.errors.selectAtLeastOne"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(
        props.approval.id,
        "allow",
        JSON.stringify({
          selectedFactIds: ids,
          grantMode,
          ttlMinutes: 30,
        })
      );
      props.onResolved(
        props.approval.id,
        grantMode === "session"
          ? t("approvalCard.notices.grantedSession", { count: ids.length })
          : t("approvalCard.notices.grantedOnce", { count: ids.length })
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(props.approval.id, t("approvalCard.errors.expired"));
        return;
      }
      setError(err instanceof Error ? err.message : t("approvalCard.errors.submitFailed"));
      setBusy(false);
    }
  };

  const submitDeny = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(props.approval.id, "deny", t("approvalCard.denyReason"));
      props.onResolved(props.approval.id, t("approvalCard.notices.denied"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(props.approval.id, t("approvalCard.errors.expired"));
        return;
      }
      setError(err instanceof Error ? err.message : t("approvalCard.errors.actionFailed"));
      setBusy(false);
    }
  };

  const reason =
    typeof props.approval.detail.reason === "string" && props.approval.detail.reason.trim()
      ? props.approval.detail.reason.trim()
      : props.approval.summary;

  return (
    <form
      className="user-question-form"
      aria-label={t("approvalCard.heading", { botName: props.botName })}
      onSubmit={(e) => {
        e.preventDefault();
        void submitAllow("once");
      }}
    >
      <div className="question-heading">
        <strong className="priv-q-heading">
          <IconLock size={13} />
          <span>{t("approvalCard.heading", { botName: props.botName })}</span>
        </strong>
        <span>
          {selectedIds.size} / {candidates.length}
        </span>
      </div>

      <div className="question-body">
        <fieldset disabled={busy} aria-labelledby={headingId}>
          <legend id={headingId}>
            {reason}
            <small>{t("approvalCard.multiHint")}</small>
          </legend>

          {candidates.length > 0 ? (
            candidates.map((item, index) => {
              const checked = selectedIds.has(item.id);
              const shown = revealed[item.id];
              return (
                <div className="priv-q-option-row" key={item.id}>
                  <label className="question-option priv-q-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleSelect(item.id)}
                    />
                    <span className="question-number" aria-hidden="true">
                      {checked ? <IconCheck size={12} /> : index + 1}
                    </span>
                    <span className="question-choice-text">
                      {item.privateLabel}
                      <small className={shown === undefined ? "priv-q-mask" : undefined}>
                        {shown ?? "••••••••"}
                      </small>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="mem-icon-btn priv-q-eye"
                    disabled={busy}
                    title={shown !== undefined ? t("approvalCard.hidePlaintext") : t("approvalCard.revealPlaintext")}
                    aria-label={shown !== undefined ? t("approvalCard.hidePlaintext") : t("approvalCard.revealPlaintext")}
                    onClick={(e) => void toggleReveal(e, item.id)}
                  >
                    {shown !== undefined ? <IconEyeOff size={13} /> : <IconEye size={13} />}
                  </button>
                </div>
              );
            })
          ) : (
            <p className="priv-q-empty">{t("approvalCard.empty")}</p>
          )}
        </fieldset>
      </div>

      <div className="question-footer">
        {error && <span role="alert">{error}</span>}
        <button
          type="button"
          className="btn ghost xs"
          disabled={busy}
          onClick={() => void submitDeny()}
        >
          {t("approvalCard.deny")}
        </button>
        <div className="question-navigation">
          <button
            type="button"
            className="btn xs"
            disabled={busy || selectedIds.size === 0}
            onClick={() => void submitAllow("session")}
          >
            {t("approvalCard.allowSession")}
          </button>
          <button
            type="submit"
            className="btn primary xs"
            disabled={busy || selectedIds.size === 0}
          >
            {busy ? t("approvalCard.submitting") : t("approvalCard.allowOnce", { count: selectedIds.size })}
          </button>
        </div>
      </div>
    </form>
  );
}
