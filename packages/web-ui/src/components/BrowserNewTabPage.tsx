import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserHistoryEntry } from "@haoagent/shared";
import { IconClose, IconGlobe, IconImport, IconSearch } from "../icons.js";
import {
  getTopSites,
  isImportHintDismissed,
  setImportHintDismissed,
} from "./browser-utils.js";
import { ContextualHintBanner } from "./ContextualHintBanner.js";
import { ONBOARDING_HINT_IDS } from "./onboarding-utils.js";

const DEFAULT_QUICK_LINKS: Array<{ url: string; title: string; host: string }> = [
  { url: "https://github.com", title: "GitHub", host: "github.com" },
  { url: "https://news.ycombinator.com", title: "Hacker News", host: "news.ycombinator.com" },
  { url: "https://developer.mozilla.org", title: "MDN Docs", host: "developer.mozilla.org" },
  { url: "https://www.npmjs.com", title: "npm", host: "npmjs.com" },
];

export function BrowserNewTabPage(props: {
  history: BrowserHistoryEntry[];
  profileLabel: string;
  canImport: boolean;
  suggestImportOnLogin?: boolean;
  dismissedHints?: readonly string[];
  onDismissHint?: (hintId: string) => void;
  onTryBotBrowse?: (prompt: string) => void;
  onNavigate: (input: string) => void;
  onOpenImport?: () => void;
}) {
  const { t } = useTranslation("browser");
  const [query, setQuery] = useState("");
  const [hintDismissed, setHintDismissed] = useState(() => isImportHintDismissed());
  const showImportBanner =
    props.canImport &&
    Boolean(props.onOpenImport) &&
    props.suggestImportOnLogin !== false &&
    !hintDismissed;

  const topSites = useMemo(() => {
    const sites = getTopSites(props.history, 8);
    if (sites.length > 0) return sites;
    return DEFAULT_QUICK_LINKS.map((l) => ({ ...l, visitCount: 0, favicon: undefined as string | undefined }));
  }, [props.history]);

  const isFromHistory = props.history.length > 0;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    props.onNavigate(trimmed);
  };

  return (
    <div className="browser-ntp">
      <div className="browser-ntp-inner">
        <div className="browser-ntp-hero">
          <div className="browser-ntp-emblem" aria-hidden="true">
            <IconGlobe size={28} />
          </div>
          <h1 className="browser-ntp-title">{t("tabs.newTab")}</h1>
          <p className="browser-ntp-sub">
            {t("newTab.subtitle", { profileLabel: props.profileLabel })}
          </p>
        </div>

        <form className="browser-ntp-search" onSubmit={handleSubmit}>
          <span className="browser-ntp-search-icon" aria-hidden="true">
            <IconSearch size={15} />
          </span>
          <input
            type="text"
            className="browser-ntp-search-input"
            placeholder={t("newTab.searchPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("newTab.searchAriaLabel")}
          />
          <button type="submit" className="btn primary sm" disabled={!query.trim()}>
            {t("newTab.go")}
          </button>
        </form>

        {showImportBanner && (
          <div className="browser-ntp-import-banner">
            <button
              type="button"
              className="browser-ntp-import-btn"
              onClick={props.onOpenImport}
            >
              <IconImport size={14} />
              <span>{t("newTab.importData")}</span>
              <span className="browser-ntp-import-meta">{t("newTab.importMeta")}</span>
            </button>
            <button
              type="button"
              className="icon-btn browser-ntp-import-dismiss"
              title={t("newTab.dismissImportTitle")}
              aria-label={t("newTab.dismissImportAriaLabel")}
              onClick={() => {
                setImportHintDismissed(true);
                setHintDismissed(true);
              }}
            >
              <IconClose size={12} />
            </button>
          </div>
        )}

        {!showImportBanner && props.onDismissHint && (
          <ContextualHintBanner
            hintId={ONBOARDING_HINT_IDS.browserIntro}
            dismissedHints={props.dismissedHints}
            icon={<IconGlobe size={14} />}
            title={t("newTab.introHintTitle")}
            description={t("newTab.introHintDesc")}
            actionLabel={props.onTryBotBrowse ? t("newTab.introHintAction") : undefined}
            onAction={
              props.onTryBotBrowse
                ? () => props.onTryBotBrowse?.(t("newTab.introHintPrompt"))
                : undefined
            }
            onDismiss={props.onDismissHint}
          />
        )}

        <div className="browser-ntp-section">
          <div className="browser-ntp-section-head">
            <span className="browser-ntp-section-title">
              {isFromHistory ? t("newTab.topSites") : t("newTab.quickLinks")}
            </span>
            {props.canImport && props.onOpenImport && hintDismissed && (
              <button
                type="button"
                className="browser-ntp-link-btn"
                onClick={props.onOpenImport}
              >
                <IconImport size={12} />
                <span>{t("newTab.importData")}</span>
              </button>
            )}
          </div>
          <div className="browser-ntp-grid">
            {topSites.map((site) => {
              const initial = (site.host || site.title || "?").charAt(0).toUpperCase();
              return (
                <button
                  key={site.host + site.url}
                  type="button"
                  className="browser-ntp-tile"
                  title={site.url}
                  onClick={() => props.onNavigate(site.url)}
                >
                  <span className="browser-ntp-tile-icon" aria-hidden="true">
                    {site.favicon ? (
                      <img src={site.favicon} alt="" width={18} height={18} />
                    ) : (
                      <span>{initial}</span>
                    )}
                  </span>
                  <span className="browser-ntp-tile-title">{site.title}</span>
                  <span className="browser-ntp-tile-host">{site.host}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
