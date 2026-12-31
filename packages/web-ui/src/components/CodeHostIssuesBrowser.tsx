import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatIssueKey, normalizeCodeHostState } from "@haoagent/shared";
import type {
  CodeHostIssueDetail,
  CodeHostIssueSummary,
  CodeHostProviderId,
} from "@haoagent/shared";
import { api } from "../api.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import { CODE_HOST_META } from "@haoagent/shared";
import {
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconRefresh,
  IconSparkles,
} from "../icons.js";

/** Unified issue shape: GitHub legacy rows carry `number`, Gitee rows carry `key`. */
type UnifiedIssue = CodeHostIssueSummary & { number?: number; state: string };

const GITHUB_STATE_FILTERS = ["OPEN", "CLOSED", "ALL"] as const;
const GITEE_STATE_FILTERS = ["OPEN", "PROGRESSING", "CLOSED", "REJECTED", "ALL"] as const;
type StateFilter = (typeof GITHUB_STATE_FILTERS)[number] | (typeof GITEE_STATE_FILTERS)[number];

export interface CodeHostIssuesBrowserProps {
  channelId: string;
  provider?: CodeHostProviderId;
  repo?: string;
  onDispatchToAi?: (prompt: string) => void;
  onCreateWorktree?: () => void;
  onToast?: (msg: string) => void;
}

function issueKeyOf(issue: UnifiedIssue): string {
  return issue.key ?? String(issue.number ?? "");
}

export function CodeHostIssuesBrowser(props: CodeHostIssuesBrowserProps) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const provider = props.provider ?? "github";
  const stateFilters = provider === "gitee" ? GITEE_STATE_FILTERS : GITHUB_STATE_FILTERS;
  const [stateFilter, setStateFilter] = useState<StateFilter>("OPEN");
  const [query, setQuery] = useState("");
  const [issues, setIssues] = useState<UnifiedIssue[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, { loading?: boolean; data?: CodeHostIssueDetail; error?: string }>>({});

  useEffect(() => {
    // Reset the filter when switching providers so a Gitee-only tab never persists on GitHub.
    setStateFilter("OPEN");
    setExpandedKey(null);
    setDetails({});
  }, [provider]);

  const loadIssues = useCallback(async () => {
    if (!props.repo) return;
    setLoading(true);
    setError("");
    try {
      const res = await api.githubListIssues(props.channelId, props.repo, {
        state: stateFilter,
        q: query.trim() || undefined,
        limit: 30,
        provider,
      });
      setIssues((res.issues ?? []) as UnifiedIssue[]);
      setTotalCount(res.totalCount ?? 0);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("pull.issues.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [props.channelId, props.repo, provider, stateFilter, query, t]);

  // Auto-refresh only when the repo or state filter changes; the free-text
  // query fires on Enter / refresh button to avoid a request per keystroke.
  const repoKey = props.repo ?? "";
  useEffect(() => {
    void loadIssues();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoKey, stateFilter, provider]);

  const toggleIssue = (issue: UnifiedIssue) => {
    const key = issueKeyOf(issue);
    if (expandedKey === key) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(key);
    if (!props.repo || details[key]?.data || details[key]?.loading) return;
    setDetails((prev) => ({ ...prev, [key]: { loading: true } }));
    api
      .githubGetIssue(props.channelId, props.repo, key, provider)
      .then((data) => {
        setDetails((prev) => ({ ...prev, [key]: { data } }));
      })
      .catch((err: unknown) => {
        setDetails((prev) => ({
          ...prev,
          [key]: { error: err instanceof Error ? err.message : t("pull.issues.detailFailed") },
        }));
      });
  };

  if (!props.repo) {
    return <div className="gh-wb-muted">{t("pull.issues.noRepo", { provider: CODE_HOST_META[provider].name })}</div>;
  }

  const brandName = CODE_HOST_META[provider].name;

  return (
    <div className="gh-wb-section" data-provider={provider}>
      <div className="gh-line">
        <input
          type="text"
          className="input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void loadIssues();
          }}
          placeholder={t("pull.issues.searchPlaceholder")}
        />
        <button
          type="button"
          className="btn xs"
          disabled={loading}
          onClick={() => void loadIssues()}
          title={t("pull.refreshStatus")}
        >
          <IconRefresh size={12} />
        </button>
      </div>

      <div className="gh-wb-filter-bar" role="tablist">
        {stateFilters.map((st) => (
          <button
            key={st}
            type="button"
            role="tab"
            aria-selected={stateFilter === st}
            className={`gh-wb-filter-btn ${stateFilter === st ? "active" : ""}`}
            onClick={() => setStateFilter(st)}
          >
            {t(`pull.issues.states.${st}`)}
          </button>
        ))}
        <span className="gh-wb-muted" style={{ marginLeft: "auto", fontSize: 11 }}>
          {t("pull.issues.totalCount", { count: totalCount })}
        </span>
      </div>

      {loading && <div className="gh-wb-muted">{t("pull.loading")}</div>}
      {!loading && error && <div role="alert">{error}</div>}
      {!loading && !error && issues.length === 0 && (
        <div className="gh-wb-muted">{t("pull.issues.empty")}</div>
      )}

      <div className="gh-wb-issue-list">
        {issues.map((issue) => {
          const key = issueKeyOf(issue);
          const isOpen = expandedKey === key;
          const detailState = details[key];
          const normalizedState = normalizeCodeHostState(issue.rawState || issue.state);
          const formattedKey = formatIssueKey(provider, key, issue.number);
          return (
            <div key={key} className="gh-wb-issue-card">
              <button
                type="button"
                className="gh-wb-issue-head"
                aria-expanded={isOpen}
                onClick={() => toggleIssue(issue)}
              >
                <span className="gh-wb-head-left">
                  {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  <span className={`gh-pill ${normalizedState === "open" ? "pass" : normalizedState === "in_progress" ? "pend" : "bot"}`}>
                    {formattedKey}
                  </span>
                  <span className="gh-wb-issue-title" title={issue.title}>{issue.title}</span>
                </span>
              </button>
              <div className="gh-wb-issue-meta">
                <span>{issue.author}</span>
                <span>·</span>
                <span>{formatDateTime(issue.updatedAt, locale)}</span>
                {issue.rawState && issue.rawState.toLowerCase() !== issue.state.toLowerCase() && (
                  <>
                    <span>·</span>
                    <span className="gh-pill">{issue.rawState}</span>
                  </>
                )}
                {issue.commentsCount > 0 && (
                  <>
                    <span>·</span>
                    <span>{t("pull.issues.commentCount", { count: issue.commentsCount })}</span>
                  </>
                )}
              </div>
              {issue.labels.length > 0 && (
                <div className="gh-wb-label-row">
                  {issue.labels.map((l) => (
                    <span key={l.name} className="gh-pill">
                      {l.name}
                    </span>
                  ))}
                </div>
              )}
              {isOpen && (
                <div className="gh-wb-issue-detail">
                  {detailState?.loading ? (
                    <div className="gh-wb-muted">{t("pull.loading")}</div>
                  ) : detailState?.error ? (
                    <div className="gh-wb-error">{detailState.error}</div>
                  ) : (
                    <>
                      <div className="gh-wb-comment-body">
                        {detailState?.data?.body?.trim() || t("pull.issues.noBody")}
                      </div>
                      <div className="gh-line" style={{ marginTop: 8 }}>
                        {props.onDispatchToAi && (
                          <button
                            type="button"
                            className="btn xs gh-wb-ai-btn"
                            onClick={() =>
                              props.onDispatchToAi?.(
                                t("pull.issues.dispatchPrompt", {
                                  key: formattedKey,
                                  number: formattedKey,
                                  title: issue.title,
                                  url: issue.url,
                                  body: (detailState?.data?.body || "").slice(0, 2000),
                                })
                              )
                            }
                          >
                            <IconSparkles size={11} /> {t("pull.issues.sendToAi")}
                          </button>
                        )}
                        {props.onCreateWorktree && (
                          <button
                            type="button"
                            className="btn xs"
                            onClick={() => props.onCreateWorktree?.()}
                          >
                            {t("pull.issues.newWorktree")}
                          </button>
                        )}
                        <a href={issue.url} target="_blank" rel="noreferrer" className="btn xs">
                          <IconExternalLink size={11} /> {brandName}
                        </a>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
