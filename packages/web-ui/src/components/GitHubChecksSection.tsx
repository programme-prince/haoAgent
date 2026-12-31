import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CodeHostCapabilities,
  CodeHostCheckAnnotation,
  CodeHostProviderId,
  GitHubCheckItem,
  GitHubChecksSummary,
} from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClock,
  IconClose,
  IconExternalLink,
  IconSparkles,
} from "../icons.js";

const GITEE_CHECKS_HELP_URL = "https://help.gitee.com/";
const CHECK_TEXT_MAX_CHARS = 4000;
const CHECK_SUMMARY_MAX_CHARS = 400;

function checkTone(item: GitHubCheckItem): "failed" | "passed" | "pending" {
  const c = (item.conclusion || "").toUpperCase();
  const s = (item.status || "").toUpperCase();
  if (s && s !== "COMPLETED") return "pending";
  if (["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(c)) {
    return "failed";
  }
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c)) return "passed";
  return "pending";
}

function sanitizeExternalUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

function formatAnnotationLine(ann: CodeHostCheckAnnotation): string {
  const loc = ann.path
    ? ann.startLine !== undefined
      ? `${ann.path}:${ann.endLine !== undefined && ann.endLine !== ann.startLine ? `${ann.startLine}-${ann.endLine}` : ann.startLine}`
      : ann.path
    : "";
  const prefix = [loc, ann.level ? `[${ann.level}]` : ""].filter(Boolean).join(" ");
  const text = ann.title && ann.message && ann.title !== ann.message ? `${ann.title}: ${ann.message}` : ann.message;
  return prefix ? `${prefix} ${text}` : text;
}

function buildStaticCheckSnippet(item: GitHubCheckItem): string {
  const parts: string[] = [];
  if (item.summary) parts.push(item.summary.slice(0, CHECK_SUMMARY_MAX_CHARS));
  if (item.text) parts.push(item.text.slice(0, CHECK_TEXT_MAX_CHARS));
  if (item.annotations && item.annotations.length > 0) {
    parts.push(item.annotations.map(formatAnnotationLine).join("\n"));
  }
  return parts.join("\n\n");
}

export function GitHubChecksSection(props: {
  channelId: string;
  repo: string;
  prUrl: string;
  checks: GitHubCheckItem[];
  summary?: GitHubChecksSummary;
  provider?: CodeHostProviderId;
  capabilities?: Partial<CodeHostCapabilities>;
  ciSupported?: boolean;
  ciHelpUrl?: string;
  onFixWithAi?: (prompt: string) => void;
}) {
  const { t } = useTranslation("git");
  const [expandedList, setExpandedList] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [logs, setLogs] = useState<Record<string, { loading?: boolean; text?: string; error?: string }>>({});
  const [fixingAll, setFixingAll] = useState(false);

  const canReadLogs = props.capabilities?.checkLogs !== false;
  const hostName = props.provider === "gitee" ? "Gitee" : "GitHub";
  const viewExternalLabel =
    props.provider === "gitee"
      ? t("pull.workbench.openCheckOnGitee")
      : t("pull.workbench.openCheckExternalHost", { host: hostName });
  const helpUrl = sanitizeExternalUrl(props.ciHelpUrl) ?? GITEE_CHECKS_HELP_URL;

  const summary = props.summary ?? {
    passed: props.checks.filter((c) => checkTone(c) === "passed").length,
    failed: props.checks.filter((c) => checkTone(c) === "failed").length,
    pending: props.checks.filter((c) => checkTone(c) === "pending").length,
  };
  const failedChecks = props.checks.filter((c) => checkTone(c) === "failed");

  const loadLog = async (item: GitHubCheckItem): Promise<string> => {
    if (!canReadLogs) {
      return buildStaticCheckSnippet(item) || item.title || t("pull.workbench.emptyLog");
    }
    const cached = logs[item.id]?.text;
    if (cached) return cached;
    if (!item.jobId && !item.runId) {
      return item.summary || item.title || "";
    }
    setLogs((prev) => ({ ...prev, [item.id]: { loading: true } }));
    try {
      const res = await api.githubCheckLog(props.channelId, props.repo, {
        jobId: item.jobId,
        runId: item.runId,
      });
      const text = res.log || item.summary || t("pull.workbench.emptyLog");
      setLogs((prev) => ({ ...prev, [item.id]: { text } }));
      return text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("pull.workbench.logLoadFailed");
      setLogs((prev) => ({ ...prev, [item.id]: { error: msg } }));
      return item.summary || msg;
    }
  };

  const toggleItem = (item: GitHubCheckItem) => {
    if (expandedId === item.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(item.id);
    if (canReadLogs && !logs[item.id]?.text && !logs[item.id]?.loading) {
      void loadLog(item);
    }
  };

  const handleFixFailed = async () => {
    if (!props.onFixWithAi || failedChecks.length === 0 || fixingAll) return;
    setFixingAll(true);
    try {
      const sections = await Promise.all(
        failedChecks.slice(0, 4).map(async (item) => {
          const logText = await loadLog(item);
          const snippet =
            canReadLogs && logText.length > 3000
              ? logText.slice(-3000)
              : logText.slice(0, CHECK_TEXT_MAX_CHARS + CHECK_SUMMARY_MAX_CHARS);
          const safeUrl = sanitizeExternalUrl(item.detailsUrl);
          return `### ${item.name} (${item.conclusion || item.status})\n${safeUrl ? `${safeUrl}\n` : ""}\`\`\`\n${snippet}\n\`\`\``;
        })
      );
      props.onFixWithAi(
        t("pull.workbench.fixChecksPrompt", {
          url: props.prUrl,
          count: failedChecks.length,
          details: sections.join("\n\n"),
        })
      );
    } finally {
      setFixingAll(false);
    }
  };

  if (props.ciSupported === false) {
    return (
      <div className="gh-wb-section">
        <div className="gh-wb-ci-unsupported" data-ci-unsupported="true" role="status">
          <span>{t("pull.workbench.ciGateNotConfigured")}</span>
          <a href={helpUrl} target="_blank" rel="noreferrer" className="gh-wb-external-link">
            <span>{t("pull.workbench.ciGateHelpLink")}</span>
            <IconExternalLink size={11} />
          </a>
        </div>
      </div>
    );
  }

  if (props.checks.length === 0) return null;

  return (
    <div className="gh-wb-section" data-check-logs={canReadLogs ? "true" : "false"}>
      {failedChecks.length > 0 && (
        <div className="gh-wb-alert-banner">
          <div className="gh-wb-alert-copy">
            <strong>{t("pull.workbench.failedChecksBanner", { count: failedChecks.length })}</strong>
            <span>{t("pull.workbench.failedChecksHint")}</span>
          </div>
          {props.onFixWithAi && (
            <button
              type="button"
              className="btn xs gh-wb-ai-btn"
              disabled={fixingAll}
              onClick={() => void handleFixFailed()}
            >
              <IconSparkles size={12} />
              <span>{fixingAll ? t("pull.workbench.loadingLog") : t("pull.workbench.fixAction")}</span>
            </button>
          )}
        </div>
      )}

      <button
        type="button"
        className="gh-wb-collapse-head"
        aria-expanded={expandedList}
        onClick={() => setExpandedList((v) => !v)}
      >
        <span className="gh-wb-head-left">
          {expandedList ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          <span>{t("pull.workbench.checksTitle")}</span>
        </span>
        <span className="gh-wb-summary-pills">
          {summary.passed > 0 && <span className="gh-pill pass">{t("pull.workbench.passedCount", { count: summary.passed })}</span>}
          {summary.failed > 0 && <span className="gh-pill fail">{t("pull.workbench.failedCount", { count: summary.failed })}</span>}
          {summary.pending > 0 && <span className="gh-pill pend">{t("pull.workbench.pendingCount", { count: summary.pending })}</span>}
        </span>
      </button>

      {expandedList && (
        <div className="gh-wb-check-list">
          {props.checks.map((item) => {
            const tone = checkTone(item);
            const isOpen = expandedId === item.id;
            const logState = logs[item.id];
            const safeDetailsUrl = sanitizeExternalUrl(item.detailsUrl);
            const staticSnippet = !canReadLogs ? buildStaticCheckSnippet(item) : "";
            return (
              <div key={item.id} className={`gh-wb-check-item tone-${tone}`}>
                <div className="gh-wb-check-row">
                  <span className={`gh-wb-check-icon tone-${tone}`}>
                    {tone === "failed" ? (
                      <IconClose size={11} />
                    ) : tone === "passed" ? (
                      <IconCheck size={11} />
                    ) : (
                      <IconClock size={11} />
                    )}
                  </span>
                  <button
                    type="button"
                    className="gh-wb-check-name"
                    title={item.name}
                    onClick={() => toggleItem(item)}
                  >
                    {item.name}
                  </button>
                  {safeDetailsUrl && (
                    canReadLogs ? (
                      <a
                        href={safeDetailsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="gh-wb-icon-link"
                        title={t("pull.workbench.openCheckExternal", { host: hostName })}
                      >
                        <IconExternalLink size={12} />
                      </a>
                    ) : (
                      <a
                        href={safeDetailsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="gh-wb-external-link"
                        data-check-external="true"
                      >
                        <span>{viewExternalLabel}</span>
                        <IconExternalLink size={11} />
                      </a>
                    )
                  )}
                  <button
                    type="button"
                    className="gh-wb-icon-link"
                    aria-expanded={isOpen}
                    onClick={() => toggleItem(item)}
                    title={t("pull.workbench.toggleCheckDetails")}
                  >
                    {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  </button>
                </div>
                {isOpen && (
                  <div className="gh-wb-check-detail">
                    {item.title && <div className="gh-wb-check-subtitle">{item.title}</div>}
                    {canReadLogs ? (
                      logState?.loading ? (
                        <div className="gh-wb-muted">{t("pull.workbench.loadingLog")}</div>
                      ) : logState?.error ? (
                        <div className="gh-wb-error">{logState.error}</div>
                      ) : (
                        <pre className="gh-wb-log-pre">{logState?.text || item.summary || t("pull.workbench.emptyLog")}</pre>
                      )
                    ) : (
                      <>
                        {staticSnippet && <pre className="gh-wb-log-pre">{staticSnippet}</pre>}
                        {safeDetailsUrl && (
                          <a
                            href={safeDetailsUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="gh-wb-external-link"
                            data-check-external-detail="true"
                          >
                            <span>{viewExternalLabel}</span>
                            <IconExternalLink size={11} />
                          </a>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
