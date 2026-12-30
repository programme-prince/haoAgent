import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CodeHostProviderId,
  GitHubIssueDetail,
  GitHubIssueSummary,
} from "@haoagent/shared";
import { api } from "../api.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconExternalLink,
  IconRefresh,
  IconSparkles,
} from "../icons.js";

export interface CodeHostIssuesBrowserProps {
  channelId: string;
  provider?: CodeHostProviderId;
  repo?: string;
  onDispatchToAi?: (prompt: string) => void;
  onCreateWorktree?: () => void;
  onToast?: (msg: string) => void;
}

export function CodeHostIssuesBrowser(props: CodeHostIssuesBrowserProps) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const provider = props.provider ?? "github";
  const [stateFilter, setStateFilter] = useState<"OPEN" | "CLOSED" | "ALL">("OPEN");
  const [query, setQuery] = useState("");
  const [issues, setIssues] = useState<GitHubIssueSummary[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expandedNum, setExpandedNum] = useState<number | null>(null);
  const [details, setDetails] = useState<Record<number, { loading?: boolean; data?: GitHubIssueDetail; error?: string }>>({});

  const loadIssues = useCallback(async () => {
    if (!props.repo) return;
    setLoading(true);
    setError("");
    try {
      const res = await api.githubListIssues(props.channelId, props.repo, {
        state: stateFilter,
        q: query.trim() || undefined,
        limit: 30,
      });
      setIssues(res.issues);
      setTotalCount(res.totalCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("pull.issues.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [props.channelId, props.repo, stateFilter, query, t]);

  // Auto-refresh only when the repo or state filter changes; the free-text
  // query fires on Enter / refresh button to avoid a request per keystroke.
  const repoKey = props.repo ?? "";
  useEffect(() => {
    void loadIssues();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoKey, stateFilter]);

  const toggleIssue = async (num: number) => {
    if (expandedNum === num) {
      setExpandedNum(null);
      return;
    }
    setExpandedNum(num);
    if (!props.repo || details[num]?.data || details[num]?.loading) return;
    setDetails((prev) => ({ ...prev, [num]: { loading: true } }));
    try {
      const data = await api.githubGetIssue(props.channelId, props.repo, num);
      setDetails((prev) => ({ ...prev, [num]: { data } }));
    } catch (err) {
      setDetails((prev) => ({
        ...prev,
        [num]: { error: err instanceof Error ? err.message : t("pull.issues.detailFailed") },
      }));
    }
  };

  if (!props.repo) {
    return <div className="gh-wb-muted">{t("pull.issues.noRepo")}</div>;
  }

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
        {(["OPEN", "CLOSED", "ALL"] as const).map((st) => (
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
          const isOpen = expandedNum === issue.number;
          const detailState = details[issue.number];
          return (
            <div key={issue.number} className="gh-wb-issue-card">
              <button
                type="button"
                className="gh-wb-issue-head"
                aria-expanded={isOpen}
                onClick={() => void toggleIssue(issue.number)}
              >
                <span className="gh-wb-head-left">
                  {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  <span className={`gh-pill ${issue.state === "OPEN" ? "pass" : "pend"}`}>#{issue.number}</span>
                  <span className="gh-wb-issue-title" title={issue.title}>{issue.title}</span>
                </span>
              </button>
              <div className="gh-wb-issue-meta">
                <span>{issue.author}</span>
                <span>·</span>
                <span>{formatDateTime(issue.updatedAt, locale)}</span>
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
                                  number: issue.number,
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
                          <IconExternalLink size={11} /> GitHub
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
