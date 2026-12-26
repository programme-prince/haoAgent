import React, { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PromptCard, PromptOption } from "./PromptCard.js";

export function DecisionPrompt({
  label, heading, summary, options: rawOptions, confirmLabel, rejectLabel, onConfirm, onReject, children,
}: {
  label: string;
  heading: string;
  summary: string;
  options?: unknown;
  confirmLabel: string;
  rejectLabel?: string;
  onConfirm: (option?: string) => Promise<void>;
  onReject?: () => Promise<void>;
  children?: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const groupId = useId();
  const options = Array.isArray(rawOptions)
    ? [...new Set(rawOptions.filter((option): option is string => typeof option === "string"))]
    : [];
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canConfirm = options.length === 0 || (selected !== undefined && options.includes(selected));

  async function decide(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("prompts.actionFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PromptCard
      label={label}
      heading={heading}
      error={error}
      onSubmit={(event) => {
        event.preventDefault();
        if (canConfirm) void decide(() => onConfirm(options.length > 0 ? selected : undefined));
      }}
      secondaryAction={onReject && (
        <button type="button" className="btn ghost xs" disabled={busy} onClick={() => void decide(onReject)}>
          {rejectLabel}
        </button>
      )}
      actions={(
        <button type="submit" className="btn primary xs" disabled={busy || !canConfirm}>
          {busy ? t("prompts.submitting") : confirmLabel}
        </button>
      )}
    >
      <fieldset disabled={busy}>
        <legend>{summary}</legend>
        {children}
        {options.map((option, index) => (
          <PromptOption key={option} name={groupId} index={index} checked={selected === option} onChange={() => {
            setSelected(option);
            setError("");
          }}>
            {option}
          </PromptOption>
        ))}
      </fieldset>
    </PromptCard>
  );
}
