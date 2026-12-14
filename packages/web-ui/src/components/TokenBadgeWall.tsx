import {
  TOKEN_MILESTONES,
  computeMilestoneStarProgress,
  type TokenMilestoneId,
  type TokenMilestonesResponse,
} from "@haoagent/shared";
import { IconCheck } from "../icons.js";
import { TOKEN_BADGE_PALETTES, TokenBadgeMedal } from "./TokenBadgeArt.js";
import {
  formatCompactCnTokens,
  formatEtaToMilestone,
  formatLiveMedallionLabel,
} from "./token-badge-export.js";
import "./token-badges.css";

function ChargeProgressRing({ pct, color }: { pct: number; color: string }) {
  const size = 60;
  const stroke = 2.5;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const dashOffset = circumference * (1 - clamped / 100);
  return (
    <svg
      className="token-wall-charge-ring"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke="rgba(20, 38, 43, 0.08)"
        strokeWidth={stroke}
      />
      {clamped > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
    </svg>
  );
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function TokenBadgeWall({
  data,
  onOpenBadge,
}: {
  data: TokenMilestonesResponse;
  onOpenBadge: (id: TokenMilestoneId) => void;
}) {
  const unlockedCount = data.milestones.filter((m) => m.unlocked).length;
  const nextLocked = TOKEN_MILESTONES.find(
    (def) => !data.milestones.some((m) => m.id === def.id && m.unlocked)
  );
  const nextProgress = nextLocked
    ? Math.min(100, (data.totalTokens / nextLocked.threshold) * 100)
    : 100;
  const nextRemaining = nextLocked ? Math.max(0, nextLocked.threshold - data.totalTokens) : 0;
  const nextEta = nextLocked
    ? formatEtaToMilestone(nextRemaining, data.recentDailyAverage ?? 0)
    : null;
  const highestStar = data.highestUnlockedId
    ? computeMilestoneStarProgress(data.highestUnlockedId, data.totalTokens)
    : null;

  return (
    <section className="token-wall" aria-label="Token 纪念徽章勋章墙">
      <div className="token-wall-head">
        <div className="token-wall-head-title">
          <strong>Token 纪念勋章墙</strong>
          <span className="token-wall-count mono">
            {unlockedCount} / {TOKEN_MILESTONES.length} 已点亮
          </span>
        </div>
        <small className="token-wall-summary">
          {nextLocked ? (
            <>
              跨平台累计 <b className="mono">{formatCompactCnTokens(data.totalTokens)}</b> · 距{" "}
              {nextLocked.shortValue} 还差{" "}
              <b className="mono">{formatCompactCnTokens(Math.max(0, nextLocked.threshold - data.totalTokens))}</b>
            </>
          ) : (
            <>
              已达成全部 5 档里程碑 · 跨平台累计 <b className="mono">{formatCompactCnTokens(data.totalTokens)}</b>
            </>
          )}
        </small>
      </div>

      <div className="token-wall-grid">
        {TOKEN_MILESTONES.map((def) => {
          const status = data.milestones.find((m) => m.id === def.id);
          const unlocked = Boolean(status?.unlocked);
          const isNext = !unlocked && nextLocked?.id === def.id;
          const isHighest = unlocked && data.highestUnlockedId === def.id;
          const palette = TOKEN_BADGE_PALETTES[def.id];
          const pct = Math.min(100, (data.totalTokens / def.threshold) * 100);
          const starInfo = unlocked
            ? computeMilestoneStarProgress(def.id, data.totalTokens)
            : null;
          const stars = starInfo?.stars ?? 0;
          const showLiveBadge = isHighest && data.totalTokens >= def.threshold * 1.1;

          return (
            <button
              key={def.id}
              type="button"
              className={`token-wall-card${unlocked ? " is-unlocked" : isNext ? " is-next" : " is-locked"}${isHighest ? " is-current" : ""}`}
              style={
                {
                  "--wall-aura": palette.auraPrimary,
                  "--wall-pill-bg": palette.accentPillBg,
                  "--wall-pill-text": palette.accentPillText,
                } as React.CSSProperties
              }
              onClick={() => onOpenBadge(def.id)}
              title={
                unlocked
                  ? `${def.title}${starInfo?.starLabel ? ` · ${starInfo.starLabel}` : ""}（已于 ${formatShortDate(status?.achievedAt ?? null)} 点亮，点击打开毛玻璃弹窗）`
                  : `${def.title}（当前进度 ${pct.toFixed(1)}%，点击预览毛玻璃弹窗）`
              }
            >
              <div className="token-wall-medal">
                {isNext && <ChargeProgressRing pct={pct} color="var(--color-accent)" />}
                <TokenBadgeMedal
                  tierId={def.id}
                  size={68}
                  stars={stars}
                  customLabel={showLiveBadge ? formatLiveMedallionLabel(data.totalTokens) : undefined}
                />
                {unlocked && (
                  <span className="token-wall-check" aria-hidden="true">
                    <IconCheck size={10} />
                  </span>
                )}
              </div>
              <div className="token-wall-meta">
                <span className="token-wall-value">
                  {showLiveBadge ? `${formatLiveMedallionLabel(data.totalTokens)}` : def.shortValue}
                </span>
                <small className="token-wall-tier">
                  {stars > 0 ? `${def.tierName} · ${"★".repeat(stars)}` : def.tierName}
                </small>
              </div>
              {unlocked ? (
                <span className="token-wall-status unlocked mono">
                  {showLiveBadge
                    ? `已越 ${def.shortValue}`
                    : formatShortDate(status?.achievedAt ?? null) || "已解锁"}
                </span>
              ) : (
                <div className="token-wall-progress-wrap">
                  <div className="token-wall-progress-track">
                    <i style={{ width: `${Math.max(pct > 0 ? 4 : 0, pct)}%` }} />
                  </div>
                  <span className="token-wall-status mono">
                    {pct >= 1 ? `${pct.toFixed(0)}%` : pct > 0 ? "<1%" : "预览"}
                  </span>
                </div>
              )}
            </button>
          );
        })}
      </div>

      {nextLocked && (
        <div className="token-wall-foot">
          <small>
            {nextEta ? (
              <>
                {nextEta}
                {highestStar?.nextStarThreshold
                  ? ` · 距下一颗精锻星（${formatCompactCnTokens(highestStar.nextStarThreshold)}）还差 ${formatCompactCnTokens(Math.max(0, highestStar.nextStarThreshold - data.totalTokens))}`
                  : ""}
              </>
            ) : (
              "统计全部平台在 haoAgent 中的 Token 总和，点击任意勋章可打开毛玻璃纪念弹窗或保存分享"
            )}
          </small>
          <span className="token-wall-next-pct mono">{nextProgress.toFixed(1)}%</span>
        </div>
      )}
    </section>
  );
}

export function TokenBadgeCompactPill({
  data,
  onOpenBadge,
}: {
  data: TokenMilestonesResponse;
  onOpenBadge: (id: TokenMilestoneId) => void;
}) {
  const targetId: TokenMilestoneId = data.highestUnlockedId ?? "1m";
  const def = TOKEN_MILESTONES.find((item) => item.id === targetId) ?? TOKEN_MILESTONES[0];
  const unlocked = Boolean(data.highestUnlockedId);
  const showLive = unlocked && data.totalTokens >= def.threshold * 1.1;
  const labelText = showLive
    ? `${formatLiveMedallionLabel(data.totalTokens)} 战绩`
    : unlocked
      ? `${def.shortValue} 徽章`
      : "纪念徽章";

  return (
    <button
      type="button"
      className={`token-compact-pill${unlocked ? " is-unlocked" : ""}`}
      onClick={() => onOpenBadge(targetId)}
      title={
        unlocked
          ? `查看已点亮的「${def.title}」（跨平台累计 ${formatCompactCnTokens(data.totalTokens)} Token）`
          : `跨平台累计 ${formatCompactCnTokens(data.totalTokens)} Token，点击预览 Token 纪念徽章`
      }
    >
      <TokenBadgeMedal tierId={targetId} size={20} />
      <span>{labelText}</span>
    </button>
  );
}
