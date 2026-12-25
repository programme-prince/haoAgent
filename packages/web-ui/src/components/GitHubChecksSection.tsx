import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type { GitHubCheckItem, GitHubChecksSummary } from "@haoagent/shared";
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

function checkTone(item: GitHubCheckItem): "failed" | "passed" | "pending" {
  const c = (item.conclusion || "").toUpperCase();
  if (["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"].includes(c)) {
    return "failed";
  }
  if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c)) return "passed";
  return "pending";
}

export function GitHubChecksSection(props: {
  channelId: string;
  repo: string;
  prUrl: string;
  checks: GitHubCheckItem[];
  summary?: GitHubChecksSummary;
  onFixWithAi?: (prompt: string) => void;
}) {
  const { t } = useTranslation("git");
  const [expandedList, setExpandedList] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [logs, setLogs] = useState<Record<string, { loading?: boolean; text?: string; error?: string }>>({});
  const [fixingAll, setFixingAll] = useState(false);

  const summary = props.summary ?? {
    passed: props.checks.filter((c) => checkTone(c) === "passed").length,
    failed: props.checks.filter((c) => checkTone(c) === "failed").length,
    pending: props.checks.filter((c) => checkTone(c) === "pending").length,
  };
  const failedChecks = props.checks.filter((c) => checkTone(c) === "failed");

  const loadLog = async (item: GitHubCheckItem): Promise<string> => {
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
    if (!logs[item.id]?.text && !logs[item.id]?.loading) {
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
          const snippet = logText.length > 3000 ? logText.slice(-3000) : logText;
          return `### ${item.name} (${item.conclusion || item.status})\n${item.detailsUrl ? `${item.detailsUrl}\n` : ""}\`\`\`\n${snippet}\n\`\`\``;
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

  if (props.checks.length === 0) return null;

  return (
    <div className="gh-wb-section">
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
                  {item.detailsUrl && (
                    <a
                      href={item.detailsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="gh-wb-icon-link"
                      title={t("pull.workbench.openCheckExternal")}
                    >
                      <IconExternalLink size={12} />
                    </a>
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
                    {logState?.loading ? (
                      <div className="gh-wb-muted">{t("pull.workbench.loadingLog")}</div>
                    ) : logState?.error ? (
                      <div className="gh-wb-error">{logState.error}</div>
                    ) : (
                      <pre className="gh-wb-log-pre">{logState?.text || item.summary || t("pull.workbench.emptyLog")}</pre>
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
