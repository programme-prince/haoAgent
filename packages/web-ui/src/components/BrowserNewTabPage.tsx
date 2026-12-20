import React, { useMemo, useState } from "react";
import type { BrowserHistoryEntry } from "@haoagent/shared";
import { IconClose, IconGlobe, IconImport, IconSearch } from "../icons.js";
import {
  getTopSites,
  isImportHintDismissed,
  setImportHintDismissed,
} from "./browser-utils.js";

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
  onNavigate: (input: string) => void;
  onOpenImport?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [hintDismissed, setHintDismissed] = useState(() => isImportHintDismissed());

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
          <h1 className="browser-ntp-title">新标签</h1>
          <p className="browser-ntp-sub">
            输入网址或关键词开始浏览；当前配置为「{props.profileLabel}」
          </p>
        </div>

        <form className="browser-ntp-search" onSubmit={handleSubmit}>
          <span className="browser-ntp-search-icon" aria-hidden="true">
            <IconSearch size={15} />
          </span>
          <input
            type="text"
            className="browser-ntp-search-input"
            placeholder="输入网址（如 github.com、localhost:5173）或搜索关键词…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="输入网址或搜索关键词"
          />
          <button type="submit" className="btn primary sm" disabled={!query.trim()}>
            前往
          </button>
        </form>

        {props.canImport && props.onOpenImport && !hintDismissed && (
          <div className="browser-ntp-import-banner">
            <button
              type="button"
              className="browser-ntp-import-btn"
              onClick={props.onOpenImport}
            >
              <IconImport size={14} />
              <span>导入浏览器数据</span>
              <span className="browser-ntp-import-meta">Chrome / Edge / Brave / Firefox · Cookie 文件</span>
            </button>
            <button
              type="button"
              className="icon-btn browser-ntp-import-dismiss"
              title="不再提示（仍可从右上角菜单打开）"
              aria-label="关闭导入提示"
              onClick={() => {
                setImportHintDismissed(true);
                setHintDismissed(true);
              }}
            >
              <IconClose size={12} />
            </button>
          </div>
        )}

        <div className="browser-ntp-section">
          <div className="browser-ntp-section-head">
            <span className="browser-ntp-section-title">
              {isFromHistory ? "常用网站" : "快捷入口"}
            </span>
            {props.canImport && props.onOpenImport && hintDismissed && (
              <button
                type="button"
                className="browser-ntp-link-btn"
                onClick={props.onOpenImport}
              >
                <IconImport size={12} />
                <span>导入浏览器数据</span>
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
