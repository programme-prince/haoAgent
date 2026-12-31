import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CodeHostCapabilities,
  CodeHostProviderId,
  GitHubMergeMethod,
  GitHubPullAction,
  GitHubPullView,
} from "@haoagent/shared";
import { CODE_HOST_CAPABILITIES_BY_PROVIDER, CODE_HOST_META } from "@haoagent/shared";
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

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);

export interface CodeHostPullPanelProps {
  channelId: string;
  provider?: CodeHostProviderId;
  /** PR web URL of the currently bound/auto-discovered PR (used to route merge/comment). */
  prUrl?: string;
  repo?: string;
  branch?: string;
  capabilities?: Partial<CodeHostCapabilities>;
  onAnalyze?: (text: string) => void;
  onFile?: (path: string, line?: number) => void;
  onWorktree?: () => void;
  onToast?: (msg: string) => void;
  onAlertChange?: (count: number) => void;
  /** Rendered instead of the PR area when the workspace remote belongs to an unconnected host. */
  emptyState?: React.ReactNode;
}

export function normalizeProviderHost(value?: string): CodeHostProviderId | undefined {
  if (!value) return undefined;
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (GITHUB_HOSTS.has(host)) return "github";
    if (host === "gitee.com") return "gitee";
    return undefined;
  } catch {
    return undefined;
  }
}

export function CodeHostPullPanel({
  channelId,
  provider = "github",
  prUrl,
  repo,
  branch,
  capabilities: capabilitiesProp,
  onAnalyze,
  onFile,
  onWorktree,
  onToast,
  onAlertChange,
  emptyState,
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

  const effectiveProvider: CodeHostProviderId = view.provider ?? provider;
  const capabilities: CodeHostCapabilities = {
    ...CODE_HOST_CAPABILITIES_BY_PROVIDER[effectiveProvider],
    ...view.capabilities,
    ...capabilitiesProp,
  };
  const pr = view.details;
  const prState = pr?.state?.toUpperCase();
  const effectiveRepo = pr?.repo || repo;
  const boundPrUrl = pr?.url || prUrl;
  const hasEmptyState = Boolean(emptyState);

  const label = (value?: string) => {
    if (!value) return t("pull.labels.unknown");
    const upper = value.toUpperCase();
    return KNOWN_PULL_LABELS.has(upper) ? t(`pull.labels.${upper}` as "pull.labels.unknown") : value;
  };
  const date = (iso: string) => formatDateTime(iso, locale);

  async function update(action: GitHubPullAction) {
    setPending(true);
    setError("");
    try {
      const payload: GitHubPullAction =
        action.action === "refresh"
          ? { action: "refresh", ...(provider !== "github" ? { provider } : {}), ...(repo ? { repo } : {}), ...(branch ? { branch } : {}) }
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
    if (hasEmptyState) return;
    void update({ action: "refresh" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, provider, repo, branch, hasEmptyState]);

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
      await api.codeHostMergePull(channelId, boundPrUrl || pr.url, method);
      onToast?.(t("pull.workbench.mergedToast", { number: pr.number }));
      await update({ action: "refresh" });
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("pull.workbench.mergeFailed"));
    } finally {
      setMerging(false);
    }
  };

  const mergeButtonLabel =
    prState === "MERGED"
      ? t("pull.labels.MERGED")
      : pr?.mergeable === "CONFLICTING"
        ? t("pull.workbench.mergeBlockedConflict")
        : pr?.canMergeCheck === false
          ? t("pull.workbench.mergeNeedsGates")
          : pr?.review === "REVIEW_REQUIRED" || pr?.review === "CHANGES_REQUESTED"
            ? t("pull.workbench.mergeNeedsApproval")
            : t("pull.workbench.mergeAction");
  const canMerge = Boolean(pr && prState === "OPEN" && !pr.isDraft && pr.mergeable !== "CONFLICTING");

  const externalHostLabel = CODE_HOST_META[effectiveProvider].name;

  if (emptyState && !view.url) {
    return (
      <section
        className="gh-card gh-workbench"
        data-provider={provider}
        aria-label={t("pull.sectionAria")}
      >
        <div className="gh-wb-subtabs" role="tablist">
          <button type="button" role="tab" aria-selected className="gh-wb-subtab active">
            <span>{t("pull.workbench.tabPr")}</span>
          </button>
        </div>
        {emptyState}
      </section>
    );
  }

  return (
    <section
      className="gh-card gh-workbench"
      data-provider={effectiveProvider}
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
        capabilities.issuesBrowser === false ? (
          <div className="gh-wb-muted">{t("pull.issues.unsupportedProvider")}</div>
        ) : (
          <CodeHostIssuesBrowser
            channelId={channelId}
            provider={provider}
            repo={effectiveRepo}
            onDispatchToAi={onAnalyze}
            onCreateWorktree={onWorktree}
            onToast={onToast}
          />
        )
      ) : (
        <>
          <div className="gh-line">
            <span className="gh-wb-head-left">
              <strong>{pr ? `#${pr.number ?? pr.key}` : t("pull.title")}</strong>
              {pr && (
                <span className={`gh-pill ${prState === "OPEN" ? "pass" : prState === "MERGED" ? "bot" : "pend"}`}>
                  {label(pr.state)}
                </span>
              )}
              {view.autoDiscovered && (
                <span className="gh-pill">{t("pull.workbench.autoDetectedBadge")}</span>
              )}
            </span>
            <span className="gh-wb-head-actions">
              {view.url && (
                <a href={view.url} target="_blank" rel="noreferrer" className="gh-wb-icon-link" title={externalHostLabel}>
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
                {effectiveProvider === "gitee" ? t("pull.readOnlyHintGitee") : t("pull.readOnlyHint")}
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
                        ? effectiveProvider === "gitee"
                          ? `https://gitee.com/${repo}/pulls/${value.replace("#", "")}`
                          : `https://github.com/${repo}/pull/${value.replace("#", "")}`
                        : value,
                  });
                }}
              >
                <input
                  className="input"
                  aria-label={t("pull.urlAria")}
                  placeholder={repo ? t("pull.placeholderWithRepo") : t("pull.placeholderDefault", { host: externalHostLabel })}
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

                  {prState === "OPEN" && (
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
                          {/* Gitee PUT /merge accepts merge/squash/rebase per G0 §1-10. */}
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
                    {capabilities.checkLogs ? (
                      <span data-alert={["ERROR", "FAILURE"].includes(pr.checks ?? "")}>
                        {t("pull.checks", { status: label(pr.checks) })}
                      </span>
                    ) : (
                      <a href={view.url} target="_blank" rel="noreferrer" className="gh-wb-muted">
                        {t("pull.workbench.viewChecksExternal", { host: externalHostLabel })}
                      </a>
                    )}
                    <span data-alert={pr.review === "CHANGES_REQUESTED"}>
                      {t("pull.review", { status: label(pr.review) })}
                    </span>
                    <span data-alert={pr.mergeable === "CONFLICTING"}>{label(pr.mergeable)}</span>
                  </div>

                  {((pr.checksList && pr.checksList.length > 0) || pr.ciSupported === false) && (
                    <GitHubChecksSection
                      channelId={channelId}
                      repo={pr.repo}
                      prUrl={pr.url}
                      checks={pr.checksList ?? []}
                      summary={pr.checksSummary}
                      provider={effectiveProvider}
                      capabilities={capabilities}
                      ciSupported={pr.ciSupported}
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
                      capabilities={capabilities}
                      provider={effectiveProvider}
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
