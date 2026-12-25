import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import type { ChannelSessionStats, CostCurrency, GitWorkspace } from "@haoagent/shared";
import { IconBot, IconFolder, IconGitFork } from "../icons.js";
import {
  buildCostBreakdownTooltip,
  formatCacheHitRate,
  formatCompactTokens,
  formatCostAmount,
} from "../session-stats.js";

export function ComposerWorkspace({
  bot,
  directory,
  git,
  onCopy,
  onOpenGit,
  actions,
  stats,
  busy = false,
  currency = "CNY",
  onToggleCurrency,
}: {
  actions?: React.ReactNode;
  bot?: string;
  directory: string;
  git?: GitWorkspace;
  onCopy: (path: string) => void;
  onOpenGit?: () => void;
  stats?: ChannelSessionStats | null;
  /** The channel is running a turn, so usage may still be arriving. */
  busy?: boolean;
  currency?: CostCurrency;
  onToggleCurrency?: () => void;
}) {
  const { t } = useTranslation("activity");
  const hasStats = Boolean(
    stats && (stats.usageRecords > 0 || stats.totalInputTokens > 0 || stats.totalOutputTokens > 0)
  );
  // A brand-new session (e.g. a dispatched subsession) has no usage until its first
  // request reports; show that the meter is waiting instead of hiding it entirely.
  const pendingStats = !hasStats && busy;
  if (!directory && !hasStats && !pendingStats) return null;
  const folder = directory ? directory.split(/[\\/]/).filter(Boolean).pop() || directory : "";
  const tree =
    git?.mainWorktree === undefined
      ? ""
      : git.mainWorktree
        ? t("workspace.mainWorktree")
        : t("workspace.linkedWorktree");
  const branch = git?.branch === "(detached)" ? t("workspace.detachedHead") : git?.branch;
  const branchLabel = <><IconGitFork size={13} /><span className="project-text">{branch}</span></>;
  const costText = stats
    ? `${stats.hasUnpricedModels && stats.totalCostUsd !== null ? "~" : ""}${formatCostAmount(
        stats.totalCostUsd,
        currency,
        stats.usdToCnyRate
      )}`
    : null;
  const costTitle = stats ? buildCostBreakdownTooltip(stats, currency) : undefined;
  const cacheRateText = stats && stats.cacheHitRate !== null ? formatCacheHitRate(stats.cacheHitRate) : null;
  const highCacheHit = Boolean(stats && stats.cacheHitRate !== null && stats.cacheHitRate >= 0.5);
  return (
    <div className="composer-foot" role="group" aria-label={t("workspace.aria")}>
      {directory && bot && (
        <span className="composer-bot" title={bot}>
          <IconBot size={14} />
          <span className="project-text">{bot}</span>
        </span>
      )}
      {directory && (
        <button type="button" title={t("workspace.copyPathTitle", { path: directory })} onClick={() => onCopy(directory)}>
          <IconFolder size={14} />
          <span className="project-text">{folder}</span>
          {tree && <span className="composer-tree-kind">· {tree}</span>}
        </button>
      )}
      {directory && branch && (onOpenGit ? (
        <button type="button" className="mono" title={t("workspace.openGitTitle", { branch })} onClick={onOpenGit}>{branchLabel}</button>
      ) : <span className="mono" title={branch}>{branchLabel}</span>)}
      {hasStats && stats && (
        <div className="composer-session-stats" aria-label={t("workspace.statsAria")}>
          {costText && (
            <button
              type="button"
              className="composer-stat-cost"
              title={costTitle}
              onClick={() => onToggleCurrency?.()}
            >
              {costText}
            </button>
          )}
          <span
            className="composer-stat-tok"
            title={t("workspace.inputTokensTitle", { count: stats.totalInputTokens.toLocaleString(i18n.language) })}
          >
            <span className="composer-stat-arrow" aria-hidden="true">↑</span>
            {formatCompactTokens(stats.totalInputTokens)}
            <span className="composer-stat-unit"> tok</span>
          </span>
          <span
            className="composer-stat-tok"
            title={t("workspace.outputTokensTitle", { count: stats.totalOutputTokens.toLocaleString(i18n.language) })}
          >
            <span className="composer-stat-arrow" aria-hidden="true">↓</span>
            {formatCompactTokens(stats.totalOutputTokens)}
            <span className="composer-stat-unit"> tok</span>
          </span>
          {cacheRateText && (
            <span
              className={`composer-stat-cache${highCacheHit ? " is-good" : ""}`}
              title={t("workspace.cacheHitTitle", {
                cached: stats.totalCachedTokens?.toLocaleString(i18n.language) ?? 0,
                input: stats.totalInputTokens.toLocaleString(i18n.language),
              })}
            >
              {cacheRateText}
            </span>
          )}
        </div>
      )}
      {pendingStats && (
        <div className="composer-session-stats" aria-label={t("workspace.statsAria")}>
          <span className="composer-stat-pending" title={t("workspace.pendingTitle")}>{t("workspace.pending")}</span>
        </div>
      )}
      {actions}
    </div>
  );
}
