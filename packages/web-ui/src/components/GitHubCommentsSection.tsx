import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CodeHostCapabilities, CodeHostProviderId, GitHubReviewComment } from "@haoagent/shared";
import { api } from "../api.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import { IconChevronDown, IconChevronRight, IconPlus, IconSparkles } from "../icons.js";

type AuthorFilter = "all" | "human" | "bot";

export function GitHubCommentsSection(props: {
  channelId: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  comments: GitHubReviewComment[];
  provider?: CodeHostProviderId;
  capabilities?: Partial<CodeHostCapabilities>;
  onFile?: (path: string, line?: number) => void;
  onFixWithAi?: (prompt: string) => void;
  onCommentPosted?: () => void;
  onToast?: (msg: string) => void;
}) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const showResolvedBadges = props.capabilities?.reviewThreadsResolved !== false;
  const [filter, setFilter] = useState<AuthorFilter>("all");
  const [showResolved, setShowResolved] = useState(false);
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [posting, setPosting] = useState(false);

  const counts = useMemo(() => {
    const human = props.comments.filter((c) => !c.isBot).length;
    const bot = props.comments.filter((c) => c.isBot).length;
    return { all: props.comments.length, human, bot };
  }, [props.comments]);

  const filtered = useMemo(
    () =>
      props.comments.filter((c) => {
        if (filter === "human") return !c.isBot;
        if (filter === "bot") return c.isBot;
        return true;
      }),
    [props.comments, filter]
  );

  const activeComments = showResolvedBadges ? filtered.filter((c) => !c.isResolved) : filtered;
  const resolvedComments = showResolvedBadges ? filtered.filter((c) => c.isResolved) : [];

  const handlePost = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || posting) return;
    setPosting(true);
    try {
      await api.codeHostCommentPull(props.channelId, props.prUrl, draft.trim());
      setDraft("");
      setComposing(false);
      props.onToast?.(t("pull.workbench.commentPosted"));
      props.onCommentPosted?.();
    } catch (err) {
      props.onToast?.(err instanceof Error ? err.message : t("pull.workbench.commentFailed"));
    } finally {
      setPosting(false);
    }
  };

  const renderCard = (c: GitHubReviewComment) => {
    const lineLabel = c.path
      ? c.startLine && c.line && c.startLine !== c.line
        ? `${c.path}:L${c.startLine}-L${c.line}`
        : c.line
          ? `${c.path}:L${c.line}`
          : c.path
      : "";
    return (
      <div key={c.id} className="gh-wb-comment-card">
        <div className="gh-wb-comment-head">
          <div className="gh-wb-comment-author">
            <strong>{c.author}</strong>
            {c.isBot && <span className="gh-pill bot">{t("pull.workbench.botBadge")}</span>}
            <span className="gh-wb-muted">{formatDateTime(c.updatedAt, locale)}</span>
          </div>
          {props.onFixWithAi && (
            <button
              type="button"
              className="btn xs gh-wb-ai-btn"
              title={t("pull.workbench.fixCommentTitle")}
              onClick={() =>
                props.onFixWithAi?.(
                  t("pull.workbench.fixCommentPrompt", {
                    url: c.url || props.prUrl,
                    author: c.author,
                    location: lineLabel || props.prUrl,
                    body: c.body,
                  })
                )
              }
            >
              <IconSparkles size={11} /> {t("pull.workbench.fixAction")}
            </button>
          )}
        </div>
        {c.path && (
          <button
            type="button"
            className="gh-wb-file-ref"
            title={t("common.openPathAria", { path: c.path })}
            onClick={() => props.onFile?.(c.path!, c.startLine ?? c.line)}
          >
            {lineLabel}
          </button>
        )}
        <div className="gh-wb-comment-body">{c.body}</div>
      </div>
    );
  };

  return (
    <div className="gh-wb-section">
      <div className="gh-wb-comments-bar">
        <span className="gh-wb-head-left">
          <strong>{t("pull.workbench.commentsTitle")}</strong>
          <span className="gh-pill">{counts.all}</span>
        </span>
        <button
          type="button"
          className="btn xs"
          title={t("pull.workbench.addComment")}
          onClick={() => setComposing((v) => !v)}
        >
          <IconPlus size={11} /> {t("pull.workbench.addComment")}
        </button>
      </div>

      {composing && (
        <form className="gh-wb-compose" onSubmit={(e) => void handlePost(e)}>
          <textarea
            className="input"
            rows={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("pull.workbench.commentPlaceholder")}
          />
          <div className="gh-line">
            <button type="button" className="btn xs" onClick={() => setComposing(false)}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="btn xs primary" disabled={posting || !draft.trim()}>
              {posting ? t("pull.workbench.posting") : t("pull.workbench.postComment")}
            </button>
          </div>
        </form>
      )}

      <div className="gh-wb-filter-bar" role="tablist">
        {(["all", "human", "bot"] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            role="tab"
            aria-selected={filter === kind}
            className={`gh-wb-filter-btn ${filter === kind ? "active" : ""}`}
            onClick={() => setFilter(kind)}
          >
            {t(`pull.workbench.filter.${kind}`, { count: counts[kind] })}
          </button>
        ))}
      </div>

      {activeComments.length === 0 && resolvedComments.length === 0 ? (
        <div className="gh-wb-muted" style={{ padding: "6px 0" }}>
          {t("pull.workbench.noComments")}
        </div>
      ) : (
        <>
          {activeComments.length > 0 && (
            <div className="gh-wb-group">
              <div className="gh-wb-group-label">
                {t("pull.workbench.needsReviewGroup", { count: activeComments.length })}
              </div>
              {activeComments.map(renderCard)}
            </div>
          )}
          {resolvedComments.length > 0 && (
            <div className="gh-wb-group">
              <button
                type="button"
                className="gh-wb-collapse-head"
                aria-expanded={showResolved}
                onClick={() => setShowResolved((v) => !v)}
              >
                <span className="gh-wb-head-left">
                  {showResolved ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  <span>{t("pull.workbench.resolvedGroup", { count: resolvedComments.length })}</span>
                </span>
              </button>
              {showResolved && resolvedComments.map(renderCard)}
            </div>
          )}
        </>
      )}
    </div>
  );
}
