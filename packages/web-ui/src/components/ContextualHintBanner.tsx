import React from "react";
import { useTranslation } from "react-i18next";
import { IconClose, IconSparkles } from "../icons.js";
import { isOnboardingHintDismissed } from "./onboarding-utils.js";
import "./contextual-hint.css";

export interface ContextualHintBannerProps {
  hintId: string;
  dismissedHints?: readonly string[];
  icon?: React.ReactNode;
  title?: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss: (hintId: string) => void;
  dismissLabel?: string;
  tone?: "default" | "accent" | "success";
  className?: string;
}

export function ContextualHintBanner({
  hintId,
  dismissedHints,
  icon,
  title,
  description,
  actionLabel,
  onAction,
  onDismiss,
  dismissLabel,
  tone = "default",
  className,
}: ContextualHintBannerProps) {
  const { t } = useTranslation("onboarding");

  if (isOnboardingHintDismissed({ dismissedHints: dismissedHints ? [...dismissedHints] : undefined }, hintId)) {
    return null;
  }

  const closeLabel = dismissLabel || t("contextualHint.dismiss");
  const toneClass = tone === "accent" ? "is-accent" : tone === "success" ? "is-success" : "";
  const classes = ["ctx-hint-banner", toneClass, className].filter(Boolean).join(" ");

  return (
    <div className={classes} role="note" data-hint-id={hintId}>
      <div className="ctx-hint-main">
        <span className="ctx-hint-icon" aria-hidden="true">
          {icon ?? <IconSparkles size={14} />}
        </span>
        <div className="ctx-hint-copy">
          {title && <span className="ctx-hint-title">{title}</span>}
          <span className="ctx-hint-desc">{description}</span>
        </div>
      </div>
      <div className="ctx-hint-actions">
        {actionLabel && onAction && (
          <button
            type="button"
            className="btn xs ctx-hint-action-btn"
            onClick={onAction}
          >
            {actionLabel}
          </button>
        )}
        <button
          type="button"
          className="icon-btn ctx-hint-dismiss"
          title={closeLabel}
          aria-label={closeLabel}
          onClick={() => onDismiss(hintId)}
        >
          <IconClose size={12} />
        </button>
      </div>
    </div>
  );
}
