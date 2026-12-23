import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { GitHubPullAction, GitHubPullView } from "@haoagent/shared";
import { api } from "../api.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import "./github-links.css";

const KNOWN_PULL_LABELS = new Set([
  "SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED",
  "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED",
  "MERGEABLE", "CONFLICTING", "UNKNOWN", "NONE",
  "OPEN", "CLOSED", "MERGED",
]);

export function GitHubPullPanel({ channelId, repo, onAnalyze }: {
  channelId: string;
  repo?: string;
  onAnalyze?: (text: string) => void;
}) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const [view, setView] = useState<GitHubPullView>({});
  const [pending, setPending] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const pr = view.details;
  const label = (value?: string) => {
    if (!value) return t("pull.labels.unknown");
    return KNOWN_PULL_LABELS.has(value) ? t(`pull.labels.${value}` as "pull.labels.unknown") : value;
  };
  const date = (iso: string) => formatDateTime(iso, locale);

  async function update(action: GitHubPullAction) {
    setPending(true);
    setError("");
    try {
      const next = await api.githubPull(channelId, action);
      if (action.action === "watch" && !action.enabled && !next.failure && next.url === pr?.url)
        next.details = pr;
      setView(next);
      if (next.url) setUrl("");
    } catch (err) {
      setView(prev => ({ url: prev.url, watching: prev.watching }));
      setError(err instanceof Error ? err.message : t("pull.fetchFailed"));
    } finally {
      setPending(false);
    }
  }

  useEffect(() => { void update({ action: "refresh" }); }, [channelId]);

  return <section className="gh-card" aria-label={t("pull.sectionAria")}>
    <div className="gh-line">
      <strong>{t("pull.title")}</strong>
      {view.url && <button className="btn xs" disabled={pending} onClick={() => void update({ action: "refresh" })}>{t("pull.refreshStatus")}</button>}
    </div>
    {!view.url ? <>
      <span>{t("pull.readOnlyHint")}{repo ? ` · ${repo}` : ""}</span>
      <form className="gh-line" onSubmit={event => {
        event.preventDefault();
        if (pending) return;
        const value = url.trim();
        void update({ action: "bind", url: repo && /^#?\d+$/.test(value)
          ? `https://github.com/${repo}/pull/${value.replace("#", "")}` : value });
      }}>
        <input className="input" aria-label={t("pull.urlAria")} placeholder={repo ? t("pull.placeholderWithRepo") : t("pull.placeholderDefault")}
          value={url} onChange={e => setUrl(e.target.value)} />
        <button className="btn xs" disabled={pending || !url.trim()}>{t("pull.bindButton")}</button>
      </form>
    </> : <>
      <a href={view.url} target="_blank" rel="noreferrer">{pr ? `${pr.repo} #${pr.number} · ${label(pr.state)}` : view.url}</a>
      {pr && <>
        <strong>{pr.title}</strong>
        <div className="gh-states">
          <span data-alert={["ERROR","FAILURE"].includes(pr.checks ?? "")}>{t("pull.checks", { status: label(pr.checks) })}</span>
          <span data-alert={pr.review === "CHANGES_REQUESTED"}>{t("pull.review", { status: label(pr.review) })}</span>
          <span data-alert={pr.mergeable === "CONFLICTING"}>{label(pr.mergeable)}</span>
        </div>
        <span>{t("pull.updatedComments", { time: date(pr.updatedAt), count: pr.comments })}</span>
        {pr.lastComment && <span>{t("pull.lastComment", { time: date(pr.lastComment) })}</span>}
        {pr.lastReview && <span>{t("pull.lastReview", { time: date(pr.lastReview) })}</span>}
      </>}
      <label><input type="checkbox" checked={!!view.watching} disabled={pending}
        onChange={event => void update({ action: "watch", url: view.url!, enabled: event.target.checked })} />
        {t("pull.watchLabel")}</label>
      <div className="gh-line">
        {pr && onAnalyze && <button className="btn xs" disabled={pending} title={t("pull.analyzeTitle")}
          onClick={() => onAnalyze(t("pull.analyzePrompt", { url: pr.url, checks: label(pr.checks), review: label(pr.review), mergeable: label(pr.mergeable) }))}>{t("pull.analyzeButton")}</button>}
        <button className="btn xs" disabled={pending} onClick={() => void update({ action: "unlink", url: view.url! })}>{t("pull.unlinkButton")}</button>
      </div>
    </>}
    {pending && <span role="status">{t("pull.loading")}</span>}
    {!pending && (error || view.failure) && <span role="alert">{error || view.failure?.message}</span>}
  </section>;
}
