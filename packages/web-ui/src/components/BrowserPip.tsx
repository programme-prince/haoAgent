import React from "react";
import { useTranslation } from "react-i18next";

export interface BrowserPipProps {
  url: string;
  title?: string;
  visible: boolean;
  onExpand: () => void;
  onClose: () => void;
}

/**
 * Compact picture-in-picture floating preview shown when an agent opens a URL
 * while the right-hand inspector sidebar is collapsed.
 */
export function BrowserPip({ url, title, visible, onExpand, onClose }: BrowserPipProps) {
  const { t } = useTranslation("activity");
  if (!visible || !url) return null;

  return (
    <div className="browser-pip-mini" role="region" aria-label={t("browserPip.aria")}>
      <div className="browser-pip-mini-bar">
        <span className="browser-pip-mini-title" title={url}>
          {title || url}
        </span>
        <div className="browser-pip-mini-actions">
          <button type="button" className="btn xs primary" onClick={onExpand}>
            {t("browserPip.expand")}
          </button>
          <button type="button" className="btn xs" onClick={onClose}>
            {t("browserPip.close")}
          </button>
        </div>
      </div>
      <div className="browser-pip-mini-url">{url}</div>
    </div>
  );
}
