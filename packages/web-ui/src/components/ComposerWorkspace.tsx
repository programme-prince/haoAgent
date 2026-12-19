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
  const hasStats = Boolean(
    stats && (stats.usageRecords > 0 || stats.totalInputTokens > 0 || stats.totalOutputTokens > 0)
  );
  // A brand-new session (e.g. a dispatched subsession) has no usage until its first
  // request reports; show that the meter is waiting instead of hiding it entirely.
  const pendingStats = !hasStats && busy;
  if (!directory && !hasStats && !pendingStats) return null;
  const folder = directory ? directory.split(/[\\/]/).filter(Boolean).pop() || directory : "";
  const tree = git?.mainWorktree === undefined ? "" : git.mainWorktree ? "主工作树" : "关联工作树";
  const branch = git?.branch === "(detached)" ? "HEAD 已分离" : git?.branch;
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
    <div className="composer-foot" role="group" aria-label="当前工作区与会话统计">
      {directory && bot && (
        <span className="composer-bot" title={bot}>
          <IconBot size={14} />
          <span className="project-text">{bot}</span>
        </span>
      )}
      {directory && (
        <button type="button" title={`${directory}\n点击复制完整路径`} onClick={() => onCopy(directory)}>
          <IconFolder size={14} />
          <span className="project-text">{folder}</span>
          {tree && <span className="composer-tree-kind">· {tree}</span>}
        </button>
      )}
      {directory && branch && (onOpenGit ? (
        <button type="button" className="mono" title={`${branch}\n查看 Git 更改`} onClick={onOpenGit}>{branchLabel}</button>
      ) : <span className="mono" title={branch}>{branchLabel}</span>)}
      {hasStats && stats && (
        <div className="composer-session-stats" aria-label="当前会话用量与费用">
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
            title={`累计输入 ${stats.totalInputTokens.toLocaleString()} tokens`}
          >
            <span className="composer-stat-arrow" aria-hidden="true">↑</span>
            {formatCompactTokens(stats.totalInputTokens)}
            <span className="composer-stat-unit"> tok</span>
          </span>
          <span
            className="composer-stat-tok"
            title={`累计输出 ${stats.totalOutputTokens.toLocaleString()} tokens`}
          >
            <span className="composer-stat-arrow" aria-hidden="true">↓</span>
            {formatCompactTokens(stats.totalOutputTokens)}
            <span className="composer-stat-unit"> tok</span>
          </span>
          {cacheRateText && (
            <span
              className={`composer-stat-cache${highCacheHit ? " is-good" : ""}`}
              title={`缓存命中 ${stats.totalCachedTokens?.toLocaleString() ?? 0} / ${stats.totalInputTokens.toLocaleString()} tokens`}
            >
              {cacheRateText}
            </span>
          )}
        </div>
      )}
      {pendingStats && (
        <div className="composer-session-stats" aria-label="当前会话用量与费用">
          <span className="composer-stat-pending" title="本会话尚未收到用量上报，执行中会自动更新">统计中…</span>
        </div>
      )}
      {actions}
    </div>
  );
}
