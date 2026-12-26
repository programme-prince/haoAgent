import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  buildTokenMilestones,
  computeMilestoneStarProgress,
  type TokenMilestoneId,
  type TokenMilestonesResponse,
} from "@haoagent/shared";
import { formatDate, useLocale } from "../i18n/index.js";
import { IconCheck } from "../icons.js";
import { TokenBadgeMedal, getTokenBadgePalette } from "./TokenBadgeArt.js";
import { getMilestoneTexts } from "./milestone-labels.js";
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

export function TokenBadgeWall({
  data,
  onOpenBadge,
}: {
  data: TokenMilestonesResponse;
  onOpenBadge: (id: TokenMilestoneId) => void;
}) {
  const { t } = useTranslation("misc");
  const locale = useLocale();
  const formatShortDate = (iso: string | null) =>
    iso ? formatDate(iso, locale, { year: "numeric", month: "numeric", day: "numeric" }) : "";
  const milestones = useMemo(() => buildTokenMilestones(data.totalTokens), [data.totalTokens]);
  const unlockedCount = data.milestones.filter((m) => m.unlocked).length;
  const nextLocked = milestones.find(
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
    <section className="token-wall" aria-label={t("tokenBadge.wall.aria")}>
      <div className="token-wall-head">
        <div className="token-wall-head-title">
          <strong>{t("tokenBadge.wall.title")}</strong>
          <span className="token-wall-count mono">
            {t("tokenBadge.wall.count", { unlocked: unlockedCount, total: milestones.length })}
          </span>
        </div>
        <small className="token-wall-summary">
          {nextLocked ? (
            <>
              {t("tokenBadge.wall.summaryNextBefore")}{" "}
              <b className="mono">{formatCompactCnTokens(data.totalTokens)}</b>{" "}
              {t("tokenBadge.wall.summaryNextMiddle", {
                target: getMilestoneTexts(nextLocked.id).shortValue,
              })}{" "}
              <b className="mono">{formatCompactCnTokens(Math.max(0, nextLocked.threshold - data.totalTokens))}</b>
            </>
          ) : (
            <>
              {t("tokenBadge.wall.summaryAllDone", { total: milestones.length })}{" "}
              <b className="mono">{formatCompactCnTokens(data.totalTokens)}</b>
            </>
          )}
        </small>
      </div>

      <div className="token-wall-grid">
        {milestones.map((def, index) => {
          const status = data.milestones.find((m) => m.id === def.id);
          const unlocked = Boolean(status?.unlocked);
          const isNext = !unlocked && nextLocked?.id === def.id;
          const isHighest = unlocked && data.highestUnlockedId === def.id;
          const palette = getTokenBadgePalette(def.id);
          const pct = Math.min(100, (data.totalTokens / def.threshold) * 100);
          const starInfo = unlocked
            ? computeMilestoneStarProgress(def.id, data.totalTokens)
            : null;
          const stars = starInfo?.stars ?? 0;
          const showLiveBadge = isHighest && data.totalTokens >= def.threshold * 1.1;
          const defTexts = getMilestoneTexts(def.id);
          const defTitle = defTexts.title;
          const defShortValue = defTexts.shortValue;
          const defTierName = defTexts.tierName;
          const localizedStar =
            stars > 0 ? t(`tokenBadge.stars.${stars}` as "tokenBadge.stars.1") : "";

          return (
            <button
              key={def.id}
              type="button"
              className={`token-wall-card${unlocked ? " is-unlocked" : isNext ? " is-next" : " is-locked"}${isHighest ? " is-current" : ""}`}
              style={
                {
                  "--wall-aura": palette.auraPrimary,
                  "--wall-aura-secondary": palette.auraSecondary,
                  "--wall-pill-bg": palette.accentPillBg,
                  "--wall-pill-text": palette.accentPillText,
                  "--wall-index": index,
                } as React.CSSProperties
              }
              onClick={() => onOpenBadge(def.id)}
              title={
                unlocked
                  ? t("tokenBadge.wall.cardTitleUnlocked", {
                      title: defTitle,
                      starSuffix: localizedStar ? ` · ${localizedStar}` : "",
                      date: formatShortDate(status?.achievedAt ?? null),
                    })
                  : t("tokenBadge.wall.cardTitleLocked", {
                      title: defTitle,
                      pct: pct.toFixed(1),
                    })
              }
            >
              <div className="token-wall-medal">
                {isNext && <ChargeProgressRing pct={pct} color="var(--color-accent)" />}
                <TokenBadgeMedal
                  tierId={def.id}
                  size={68}
                  stars={stars}
                  className="token-wall-medal-art"
                  customLabel={showLiveBadge ? formatLiveMedallionLabel(data.totalTokens) : undefined}
                />
                {unlocked && <span className="token-wall-sheen" aria-hidden="true" />}
                {unlocked && (
                  <span className="token-wall-check" aria-hidden="true">
                    <IconCheck size={10} />
                  </span>
                )}
              </div>
              <div className="token-wall-meta">
                <span className="token-wall-value">
                  {showLiveBadge ? `${formatLiveMedallionLabel(data.totalTokens)}` : defShortValue}
                </span>
                <small className="token-wall-tier">
                  {stars > 0 ? `${defTierName} · ${"★".repeat(stars)}` : defTierName}
                </small>
              </div>
              {unlocked ? (
                <span className="token-wall-status unlocked mono">
                  {showLiveBadge
                    ? t("tokenBadge.wall.passedShort", { value: defShortValue })
                    : formatShortDate(status?.achievedAt ?? null) || t("tokenBadge.wall.unlockedFallback")}
                </span>
              ) : (
                <div className="token-wall-progress-wrap">
                  <div className="token-wall-progress-track">
                    <i style={{ width: `${Math.max(pct > 0 ? 4 : 0, pct)}%` }} />
                  </div>
                  <span className="token-wall-status mono">
                    {pct >= 1 ? `${pct.toFixed(0)}%` : pct > 0 ? "<1%" : t("tokenBadge.wall.preview")}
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
                  ? ` ${t("tokenBadge.wall.nextStarHint", {
                      target: formatCompactCnTokens(highestStar.nextStarThreshold),
                      remaining: formatCompactCnTokens(Math.max(0, highestStar.nextStarThreshold - data.totalTokens)),
                    })}`
                  : ""}
              </>
            ) : (
              t("tokenBadge.wall.footHint")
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
  const { t } = useTranslation("misc");
  const milestones = buildTokenMilestones(data.totalTokens);
  const targetId: TokenMilestoneId = data.highestUnlockedId ?? "1m";
  const def = milestones.find((item) => item.id === targetId) ?? milestones[0];
  const unlocked = Boolean(data.highestUnlockedId);
  const showLive = unlocked && data.totalTokens >= def.threshold * 1.1;
  const defTexts = getMilestoneTexts(def.id);
  const defTitle = defTexts.title;
  const defShortValue = defTexts.shortValue;
  const labelText = showLive
    ? t("tokenBadge.wall.pillLive", { value: formatLiveMedallionLabel(data.totalTokens) })
    : unlocked
      ? t("tokenBadge.wall.pillMilestone", { value: defShortValue })
      : t("tokenBadge.wall.pillDefault");

  return (
    <button
      type="button"
      className={`token-compact-pill${unlocked ? " is-unlocked" : ""}`}
      onClick={() => onOpenBadge(targetId)}
      title={
        unlocked
          ? t("tokenBadge.wall.pillTitleUnlocked", {
              title: defTitle,
              total: formatCompactCnTokens(data.totalTokens),
            })
          : t("tokenBadge.wall.pillTitleLocked", {
              total: formatCompactCnTokens(data.totalTokens),
            })
      }
    >
      <TokenBadgeMedal tierId={targetId} size={20} />
      <span>{labelText}</span>
    </button>
  );
}
