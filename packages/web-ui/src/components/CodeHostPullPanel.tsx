import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CodeHostCapabilities,
  CodeHostProviderId,
  GitHubMergeMethod,
  GitHubPullAction,
  GitHubPullView,
} from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { formatDateTime, useLocale } from "../i18n/index.js";
import {
  IconChevronDown,
  IconExternalLink,
  IconRefresh,
} from "../icons.js";
import { CodeHostIssuesBrowser } from "./CodeHostIssuesBrowser.js";
import { GitHubChecksSection } from "./GitHubChecksSection.js";
import { GitHubCommentsSection } from "./GitHubCommentsSection.js";
import "./github-links.css";

const KNOWN_PULL_LABELS = new Set([
  "SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED",
  "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED",
  "MERGEABLE", "CONFLICTING", "UNKNOWN", "NONE",
  "OPEN", "CLOSED", "MERGED",
]);

const DEFAULT_CAPABILITIES: CodeHostCapabilities = {
  checkLogs: true,
  reviewThreadsResolved: true,
  draftPr: true,
  linkedIssues: true,
};

export interface CodeHostPullPanelProps {
  channelId: string;
  provider?: CodeHostProviderId;
  repo?: string;
  branch?: string;
  capabilities?: Partial<CodeHostCapabilities>;
  onAnalyze?: (text: string) => void;
  onFile?: (path: string, line?: number) => void;
  onWorktree?: () => void;
  onToast?: (msg: string) => void;
  onAlertChange?: (count: number) => void;
}

export function CodeHostPullPanel({
  channelId,
  provider = "github",
  repo,
  branch,
  capabilities: capabilitiesProp,
  onAnalyze,
  onFile,
  onWorktree,
  onToast,
  onAlertChange,
}: CodeHostPullPanelProps) {
  const { t } = useTranslation("git");
  const locale = useLocale();
  const [subTab, setSubTab] = useState<"pr" | "issues">("pr");
  const [view, setView] = useState<GitHubPullView>({});
  const [pending, setPending] = useState(false);
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [showBindForm, setShowBindForm] = useState(false);
  const [mergeMenuOpen, setMergeMenuOpen] = useState(false);
  const [merging, setMerging] = useState(false);

  const capabilities: CodeHostCapabilities = {
    ...DEFAULT_CAPABILITIES,
    ...capabilitiesProp,
  };
  const pr = view.details;
  const effectiveRepo = pr?.repo || repo;

  const label = (value?: string) => {
    if (!value) return t("pull.labels.unknown");
    return KNOWN_PULL_LABELS.has(value) ? t(`pull.labels.${value}` as "pull.labels.unknown") : value;
  };
  const date = (iso: string) => formatDateTime(iso, locale);

  async function update(action: GitHubPullAction) {
    setPending(true);
    setError("");
    try {
      const payload: GitHubPullAction =
        action.action === "refresh"
          ? { action: "refresh", ...(repo ? { repo } : {}), ...(branch ? { branch } : {}) }
          : action;
      const next = await api.githubPull(channelId, payload);
      if (action.action === "watch" && !action.enabled && !next.failure && next.url === pr?.url) {
        next.details = pr;
      }
      setView(next);
      if (next.url) {
        setUrl("");
        setShowBindForm(false);
      }
    } catch (err) {
      setView((prev) => ({ url: prev.url, watching: prev.watching }));
      setError(err instanceof Error ? err.message : t("pull.fetchFailed"));
    } finally {
      setPending(false);
    }
  }

  useEffect(() => {
    void update({ action: "refresh" });
  }, [channelId, repo, branch]);

  const failedCount = pr?.checksSummary?.failed ?? 0;
  const unresolvedComments = (pr?.commentsList ?? []).filter((c) => !c.isResolved).length;
  const alertCount = failedCount + unresolvedComments;

  useEffect(() => {
    onAlertChange?.(alertCount);
    return () => onAlertChange?.(0);
  }, [alertCount, onAlertChange]);

  const handleMerge = async (method: GitHubMergeMethod) => {
    if (!pr || merging) return;
    setMergeMenuOpen(false);
    const ok = await confirmDialog(
      t("pull.workbench.mergeConfirmBody", {
        number: pr.number,
        base: pr.baseRefName || "main",
        method: t(`pull.workbench.mergeMethods.${method}`),
      }),
      {
        title: t("pull.workbench.mergeConfirmTitle", { number: pr.number }),
        confirmLabel: t("pull.workbench.mergeAction"),
      }
    );
    if (!ok) return;
    setMerging(true);
    try {
      await api.githubMergePull(channelId, pr.repo, pr.number, method);
      onToast?.(t("pull.workbench.mergedToast", { number: pr.number }));
      await update({ action: "refresh" });
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("pull.workbench.mergeFailed"));
    } finally {
      setMerging(false);
    }
  };

  const mergeButtonLabel =
    pr?.state === "MERGED"
      ? t("pull.labels.MERGED")
      : pr?.mergeable === "CONFLICTING"
        ? t("pull.workbench.mergeBlockedConflict")
        : pr?.review === "REVIEW_REQUIRED" || pr?.review === "CHANGES_REQUESTED"
          ? t("pull.workbench.mergeNeedsApproval")
          : t("pull.workbench.mergeAction");
  const canMerge = Boolean(pr && pr.state === "OPEN" && !pr.isDraft && pr.mergeable !== "CONFLICTING");

  return (
    <section
      className="gh-card gh-workbench"
      data-provider={provider}
      data-check-logs={capabilities.checkLogs ? "true" : "false"}
      aria-label={t("pull.sectionAria")}
    >
      <div className="gh-wb-subtabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "pr"}
          className={`gh-wb-subtab ${subTab === "pr" ? "active" : ""}`}
          onClick={() => setSubTab("pr")}
        >
          <span>{t("pull.workbench.tabPr")}</span>
          {alertCount > 0 && <span className="gh-wb-dot" aria-label={String(alertCount)} />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === "issues"}
          className={`gh-wb-subtab ${subTab === "issues" ? "active" : ""}`}
          onClick={() => setSubTab("issues")}
        >
          <span>{t("pull.workbench.tabIssues")}</span>
        </button>
      </div>

      {subTab === "issues" ? (
        <CodeHostIssuesBrowser
          channelId={channelId}
          provider={provider}
          repo={effectiveRepo}
          onDispatchToAi={onAnalyze}
          onCreateWorktree={onWorktree}
          onToast={onToast}
        />
      ) : (
        <>
          <div className="gh-line">
            <span className="gh-wb-head-left">
              <strong>{pr ? `#${pr.number}` : t("pull.title")}</strong>
              {pr && (
                <span className={`gh-pill ${pr.state === "OPEN" ? "pass" : pr.state === "MERGED" ? "bot" : "pend"}`}>
                  {label(pr.state)}
                </span>
              )}
              {view.autoDiscovered && (
                <span className="gh-pill">{t("pull.workbench.autoDetectedBadge")}</span>
              )}
            </span>
            <span className="gh-wb-head-actions">
              {view.url && (
                <a href={view.url} target="_blank" rel="noreferrer" className="gh-wb-icon-link" title="GitHub">
                  <IconExternalLink size={12} />
                </a>
              )}
              <button
                type="button"
                className="btn xs"
                disabled={pending}
                title={t("pull.refreshStatus")}
                onClick={() => void update({ action: "refresh" })}
              >
                <IconRefresh size={12} />
              </button>
            </span>
          </div>

          {!view.url || showBindForm ? (
            <>
              <span className="gh-wb-muted">
                {t("pull.readOnlyHint")}
                {repo ? ` · ${repo}` : ""}
                {branch ? ` (${branch})` : ""}
              </span>
              <form
                className="gh-line"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (pending) return;
                  const value = url.trim();
                  void update({
                    action: "bind",
                    url:
                      repo && /^#?\d+$/.test(value)
                        ? `https://github.com/${repo}/pull/${value.replace("#", "")}`
                        : value,
                  });
                }}
              >
                <input
                  className="input"
                  aria-label={t("pull.urlAria")}
                  placeholder={repo ? t("pull.placeholderWithRepo") : t("pull.placeholderDefault")}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                <button className="btn xs" disabled={pending || !url.trim()}>
                  {t("pull.bindButton")}
                </button>
              </form>
            </>
          ) : (
            <>
              {pr && (
                <>
                  <a href={view.url} target="_blank" rel="noreferrer" className="gh-wb-pr-title">
                    {pr.title}
                  </a>
                  <span className="gh-wb-muted">
                    {t("pull.updatedComments", { time: date(pr.updatedAt), count: pr.comments })}
                    {pr.headRefName && pr.baseRefName ? ` · ${pr.headRefName} → ${pr.baseRefName}` : ""}
                  </span>

                  {pr.state === "OPEN" && (
                    <div className="gh-wb-merge-wrap">
                      <button
                        type="button"
                        className={`btn xs gh-wb-merge-btn ${canMerge ? "ready" : ""}`}
                        disabled={merging || pending || !canMerge}
                        onClick={() => void handleMerge("squash")}
                      >
                        <span>{merging ? t("pull.workbench.merging") : mergeButtonLabel}</span>
                      </button>
                      <button
                        type="button"
                        className={`btn xs gh-wb-merge-caret ${canMerge ? "ready" : ""}`}
                        disabled={merging || pending || !canMerge}
                        aria-label={t("pull.workbench.mergeOptionsAria")}
                        onClick={() => setMergeMenuOpen((v) => !v)}
                      >
                        <IconChevronDown size={12} />
                      </button>
                      {mergeMenuOpen && (
                        <div className="gh-wb-merge-menu">
                          {(["squash", "merge", "rebase"] as const).map((method) => (
                            <button
                              key={method}
                              type="button"
                              className="gh-wb-merge-item"
                              onClick={() => void handleMerge(method)}
                            >
                              {t(`pull.workbench.mergeMethods.${method}`)}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="gh-states">
                    <span data-alert={["ERROR", "FAILURE"].includes(pr.checks ?? "")}>
                      {t("pull.checks", { status: label(pr.checks) })}
                    </span>
                    <span data-alert={pr.review === "CHANGES_REQUESTED"}>
                      {t("pull.review", { status: label(pr.review) })}
                    </span>
                    <span data-alert={pr.mergeable === "CONFLICTING"}>{label(pr.mergeable)}</span>
                  </div>

                  {pr.checksList && pr.checksList.length > 0 && (
                    <GitHubChecksSection
                      channelId={channelId}
                      repo={pr.repo}
                      prUrl={pr.url}
                      checks={pr.checksList}
                      summary={pr.checksSummary}
                      onFixWithAi={onAnalyze}
                    />
                  )}

                  {pr.commentsList && (
                    <GitHubCommentsSection
                      channelId={channelId}
                      repo={pr.repo}
                      prNumber={pr.number}
                      prUrl={pr.url}
                      comments={pr.commentsList}
                      onFile={onFile}
                      onFixWithAi={onAnalyze}
                      onCommentPosted={() => void update({ action: "refresh" })}
                      onToast={onToast}
                    />
                  )}
                </>
              )}

              {!view.autoDiscovered && (
                <label>
                  <input
                    type="checkbox"
                    checked={!!view.watching}
                    disabled={pending}
                    onChange={(event) =>
                      void update({ action: "watch", url: view.url!, enabled: event.target.checked })
                    }
                  />
                  {t("pull.watchLabel")}
                </label>
              )}

              <div className="gh-line">
                {pr && onAnalyze && (
                  <button
                    className="btn xs"
                    disabled={pending}
                    title={t("pull.analyzeTitle")}
                    onClick={() =>
                      onAnalyze(
                        t("pull.analyzePrompt", {
                          url: pr.url,
                          checks: label(pr.checks),
                          review: label(pr.review),
                          mergeable: label(pr.mergeable),
                        })
                      )
                    }
                  >
                    {t("pull.analyzeButton")}
                  </button>
                )}
                {view.autoDiscovered ? (
                  <button
                    type="button"
                    className="btn xs"
                    disabled={pending}
                    onClick={() => setShowBindForm(true)}
                  >
                    {t("pull.workbench.bindOtherPr")}
                  </button>
                ) : (
                  <button
                    className="btn xs"
                    disabled={pending}
                    onClick={() => void update({ action: "unlink", url: view.url! })}
                  >
                    {t("pull.unlinkButton")}
                  </button>
                )}
              </div>
            </>
          )}

          {pending && <span role="status">{t("pull.loading")}</span>}
          {!pending && (error || view.failure) && (
            <span role="alert">{error || view.failure?.message}</span>
          )}
        </>
      )}
    </section>
  );
}
