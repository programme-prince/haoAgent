import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  buildTokenMilestones,
  computeMilestoneStarProgress,
  type TokenMilestoneId,
  type TokenMilestonesResponse,
} from "@haoagent/shared";
import { formatNumber, useLocale } from "../i18n/index.js";
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose } from "../icons.js";
import { LaurelSprig, TokenBadgeMedal, getTokenBadgePalette } from "./TokenBadgeArt.js";
import { getMilestoneTexts } from "./milestone-labels.js";
import {
  copyTokenBadgePngToClipboard,
  downloadTokenBadgePng,
  formatChineseBadgeDate,
  formatCompactCnTokens,
  formatEtaToMilestone,
  formatLiveMedallionLabel,
} from "./token-badge-export.js";
import "./token-badges.css";

const PLATFORM_DOT_COLORS = [
  "var(--color-accent)",
  "var(--color-usage-heat)",
  "var(--color-usage-orange)",
  "var(--color-usage-iris)",
  "var(--color-usage-leaf)",
];

function IconCalendarSmall() {
  return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="16" rx="3" />
      <line x1="3" y1="10" x2="21" y2="10" />
      <line x1="8" y1="3" x2="8" y2="7" />
      <line x1="16" y1="3" x2="16" y2="7" />
    </svg>
  );
}

function IconDownloadSmall() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v11" />
      <path d="M7.5 10.5 12 15l4.5-4.5" />
      <path d="M4.5 18.5h15" />
    </svg>
  );
}

function IconShareSmall() {
  return (
    <svg width={15} height={15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 15V4" />
      <path d="M7.5 8.5 12 4l4.5 4.5" />
      <path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
    </svg>
  );
}

export interface TokenBadgeModalProps {
  data: TokenMilestonesResponse;
  milestoneId: TokenMilestoneId;
  allowBrowse?: boolean;
  onSelectMilestone?: (id: TokenMilestoneId) => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

export function TokenBadgeModal({
  data,
  milestoneId,
  allowBrowse = true,
  onSelectMilestone,
  onClose,
  onToast,
}: TokenBadgeModalProps) {
  const { t } = useTranslation("misc");
  const locale = useLocale();
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [tilt, setTilt] = useState({ rx: 0, ry: 0 });
  const stageRef = useRef<HTMLDivElement>(null);

  const milestones = useMemo(() => buildTokenMilestones(data.totalTokens), [data.totalTokens]);
  const activeIndex = Math.max(
    0,
    milestones.findIndex((item) => item.id === milestoneId)
  );
  const milestone = milestones[activeIndex] ?? milestones[0];
  const status = data.milestones.find((m) => m.id === milestone.id) ?? {
    id: milestone.id,
    threshold: milestone.threshold,
    unlocked: data.totalTokens >= milestone.threshold,
    achievedAt: null,
  };
  const palette = getTokenBadgePalette(milestone.id);
  const progressPct = Math.min(100, (data.totalTokens / milestone.threshold) * 100);
  const remaining = Math.max(0, milestone.threshold - data.totalTokens);
  const starProgress = computeMilestoneStarProgress(milestone.id, data.totalTokens);
  const earnedStars = status.unlocked ? starProgress.stars : 0;
  const milestoneTexts = getMilestoneTexts(milestone.id);
  const milestoneTitle = milestoneTexts.title;
  const milestoneTierName = milestoneTexts.tierName;
  const milestoneShortValue = milestoneTexts.shortValue;
  const milestoneHeadlineNumber = milestoneTexts.headlineNumber;
  const localizedStarLabel =
    earnedStars > 0 ? t(`tokenBadge.stars.${earnedStars}` as "tokenBadge.stars.1") : "";
  const isHighestUnlocked = data.highestUnlockedId === milestone.id;
  const isHeroTier = status.unlocked && (isHighestUnlocked || Boolean(palette.hasStarFacets));
  const hasStarRays = status.unlocked && (isHighestUnlocked || Boolean(palette.hasStarFacets));
  const sparkleCount =
    status.unlocked && (isHighestUnlocked || palette.hasStarFacets || earnedStars > 0) ? 6 : 4;
  const canToggleLive =
    status.unlocked && isHighestUnlocked && data.totalTokens >= milestone.threshold * 1.1;
  const [displayMode, setDisplayMode] = useState<"live" | "milestone">(
    canToggleLive ? "live" : "milestone"
  );
  const isLiveMode = canToggleLive && displayMode === "live";
  const liveShort = formatLiveMedallionLabel(data.totalTokens);
  const etaText = !status.unlocked
    ? formatEtaToMilestone(remaining, data.recentDailyAverage ?? 0)
    : null;

  useEffect(() => {
    setCopied(false);
    setDisplayMode(canToggleLive ? "live" : "milestone");
  }, [milestoneId, canToggleLive]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      } else if (allowBrowse && onSelectMilestone && ev.key === "ArrowLeft" && activeIndex > 0) {
        ev.preventDefault();
        onSelectMilestone(milestones[activeIndex - 1].id);
      } else if (
        allowBrowse &&
        onSelectMilestone &&
        ev.key === "ArrowRight" &&
        activeIndex < milestones.length - 1
      ) {
        ev.preventDefault();
        onSelectMilestone(milestones[activeIndex + 1].id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, allowBrowse, milestones, onClose, onSelectMilestone]);

  const handleStageMouseMove = (ev: React.MouseEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = (ev.clientX - rect.left) / rect.width - 0.5;
    const ny = (ev.clientY - rect.top) / rect.height - 0.5;
    setTilt({ rx: -ny * 10, ry: nx * 12 });
  };

  const handleStageMouseLeave = () => {
    setTilt({ rx: 0, ry: 0 });
  };

  const exportPayload = {
    milestone,
    status,
    totalTokens: data.totalTokens,
    platforms: data.platforms,
    mode: isLiveMode ? ("live" as const) : ("milestone" as const),
    stars: earnedStars,
    starLabel: localizedStarLabel,
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await downloadTokenBadgePng(exportPayload);
      onToast?.(
        isLiveMode
          ? t("tokenBadge.modal.toastSavedLive", { total: formatCompactCnTokens(data.totalTokens) })
          : t("tokenBadge.modal.toastSavedMilestone", { title: milestoneTitle })
      );
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("tokenBadge.modal.toastSaveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleCopyShare = async () => {
    if (copying) return;
    setCopying(true);
    try {
      await copyTokenBadgePngToClipboard(exportPayload);
      setCopied(true);
      onToast?.(t("tokenBadge.modal.toastCopied"));
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t("tokenBadge.modal.toastCopyFailed"));
    } finally {
      setCopying(false);
    }
  };

  const topPlatforms = data.platforms.slice(0, 4);

  return (
    <div
      className="token-badge-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={milestoneTitle}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <div
        className={`token-badge-modal${status.unlocked ? " is-unlocked" : " is-preview"}${status.unlocked && isHighestUnlocked ? " is-current" : ""}${isHeroTier ? " is-hero" : ""}`}
        style={
          {
            "--badge-aura-1": palette.auraPrimary,
            "--badge-aura-2": palette.auraSecondary,
            "--badge-pill-bg": palette.accentPillBg,
            "--badge-pill-text": palette.accentPillText,
            "--badge-rim-light": palette.rimLight,
            "--badge-rim-mid": palette.rimMid,
            "--badge-rim-stroke": palette.rimStroke,
            "--badge-sparkle": palette.hasVioletHalo ? palette.logoStar : palette.rimStroke,
            "--badge-star-glow": palette.logoStarGlow,
          } as React.CSSProperties
        }
      >
        {/* Ambient refractive glow layer inside frosted glass */}
        <div className="token-badge-aura" aria-hidden="true" />
        <div className="token-badge-sheen" aria-hidden="true" />

        <div className="token-badge-modal-scroll">
        {/* Top brand bar */}
        <div className="token-badge-topbar">
          <div className="token-badge-brand">
            <img
              src="./haoagent-logo.svg"
              width={24}
              height={20}
              alt="haoAgent"
              draggable={false}
            />
            <span>haoAgent</span>
          </div>
          <div className="token-badge-top-right">
            <span className="token-badge-tier-chip">
              {status.unlocked
                ? `${milestoneTierName}${earnedStars > 0 ? ` · ${"★".repeat(earnedStars)}` : ""}`
                : t("tokenBadge.modal.previewChip", { tier: milestoneTierName })}
            </span>
            <button
              type="button"
              className="token-badge-close"
              onClick={onClose}
              aria-label={t("tokenBadge.modal.closeAria")}
              title={t("tokenBadge.modal.closeTitle")}
            >
              <IconClose size={13} />
            </button>
          </div>
        </div>

        {/* Live forged vs Historical milestone mode toggle */}
        {canToggleLive && (
          <div className="token-badge-mode-switch" role="tablist" aria-label={t("tokenBadge.modal.modeSwitchAria")}>
            <button
              type="button"
              role="tab"
              aria-selected={isLiveMode}
              className={isLiveMode ? "is-active" : undefined}
              onClick={() => setDisplayMode("live")}
            >
              {t("tokenBadge.modal.modeLive", { value: liveShort })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isLiveMode}
              className={!isLiveMode ? "is-active" : undefined}
              onClick={() => setDisplayMode("milestone")}
            >
              {t("tokenBadge.modal.modeMilestone", { value: milestoneShortValue })}
            </button>
          </div>
        )}

        {/* Hero medal showcase with optional left/right browse arrows */}
        <div
          ref={stageRef}
          className="token-badge-stage"
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
        >
          {allowBrowse && onSelectMilestone && (
            <button
              type="button"
              className="token-badge-nav prev"
              disabled={activeIndex <= 0}
              onClick={() => onSelectMilestone(milestones[activeIndex - 1].id)}
              aria-label={t("tokenBadge.modal.prevAria")}
              title={t("tokenBadge.modal.prevTitle")}
            >
              <IconChevronLeft size={16} />
            </button>
          )}

          <div
            className={`token-badge-medal-wrap${palette.hasStarFacets ? " has-shimmer" : ""}${status.unlocked ? " is-unlocked" : " is-preview"}${status.unlocked && isHighestUnlocked ? " is-current" : ""}`}
            style={{
              transform: `perspective(680px) rotateX(${tilt.rx.toFixed(2)}deg) rotateY(${tilt.ry.toFixed(2)}deg)`,
            }}
          >
            <div key={milestone.id} className="token-badge-medal-enter">
              <div className="token-badge-medal-glow" aria-hidden="true" />
              {hasStarRays && <div className="token-badge-medal-rays" aria-hidden="true" />}
              {status.unlocked && <div className="token-badge-medal-halo" aria-hidden="true" />}
              {status.unlocked && (
                <div className="token-badge-sparkles" aria-hidden="true">
                  {Array.from({ length: sparkleCount }, (_, idx) => (
                    <span key={idx} className={`token-badge-sparkle s${idx + 1}`} />
                  ))}
                </div>
              )}
              <TokenBadgeMedal
                tierId={milestone.id}
                size={188}
                customLabel={isLiveMode ? liveShort : undefined}
                stars={earnedStars}
                className="token-badge-medal-art"
              />
              {status.unlocked && <span className="token-badge-medal-sheen" aria-hidden="true" />}
            </div>
          </div>

          {allowBrowse && onSelectMilestone && (
            <button
              type="button"
              className="token-badge-nav next"
              disabled={activeIndex >= milestones.length - 1}
              onClick={() => onSelectMilestone(milestones[activeIndex + 1].id)}
              aria-label={t("tokenBadge.modal.nextAria")}
              title={t("tokenBadge.modal.nextTitle")}
            >
              <IconChevronRight size={16} />
            </button>
          )}
        </div>

        {/* Title flanked by laurel sprigs */}
        <div className="token-badge-title-row">
          <LaurelSprig side="left" color={palette.sprigColor} size={22} />
          <h2>
            {isLiveMode
              ? t("tokenBadge.export.titleLive", { total: formatCompactCnTokens(data.totalTokens) })
              : milestoneTitle}
          </h2>
          <LaurelSprig side="right" color={palette.sprigColor} size={22} />
        </div>

        {/* Greeting & commemorative copy */}
        <p className="token-badge-greeting">{t("tokenBadge.export.greeting")}</p>
        <div className="token-badge-copy">
          {isLiveMode ? (
            <>
              <p>
                {t("tokenBadge.modal.liveCopyLead")}{" "}
                <strong className="mono">{formatCompactCnTokens(data.totalTokens)}</strong>{" "}
                {t("tokenBadge.modal.liveCopyTokenSuffix")}
                {localizedStarLabel ? t("tokenBadge.modal.liveCopyStarWrap", { starLabel: localizedStarLabel }) : ""}
                {locale === "en-US" ? "." : "。"}
              </p>
              {starProgress.nextStarThreshold ? (
                <p>
                  {t("tokenBadge.modal.liveCopyNextStarBefore")}
                  <strong className="mono">{formatCompactCnTokens(starProgress.nextStarThreshold)}</strong>
                  {t("tokenBadge.modal.liveCopyNextStarMiddle")}{" "}
                  <strong className="mono">
                    {formatCompactCnTokens(Math.max(0, starProgress.nextStarThreshold - data.totalTokens))}
                  </strong>
                  {t("tokenBadge.modal.liveCopyNextStarAfter")}
                </p>
              ) : (
                <p>
                  {t("tokenBadge.modal.liveCopyMaxStars")}
                </p>
              )}
            </>
          ) : status.unlocked ? (
            <>
              <p>
                {t("tokenBadge.modal.unlockedCopyBefore")}{" "}
                <strong>{milestoneHeadlineNumber}</strong>{" "}
                {t("tokenBadge.modal.unlockedCopyAfter")}
              </p>
              <p>
                {t("tokenBadge.export.thanksLine1")}
                <br />
                {t("tokenBadge.export.thanksLine2")}
              </p>
            </>
          ) : (
            <>
              <p>
                {t("tokenBadge.modal.previewCopyBefore")}{" "}
                <strong>{milestoneHeadlineNumber}</strong>{" "}
                {t("tokenBadge.modal.previewCopyAfter")}
              </p>
              <p>
                {t("tokenBadge.modal.previewProgressBefore")}{" "}
                <strong className="mono">{formatCompactCnTokens(data.totalTokens)}</strong>{" "}
                {t("tokenBadge.modal.previewProgressMiddle", { pct: progressPct.toFixed(1) })}{" "}
                <strong className="mono">{formatCompactCnTokens(remaining)}</strong>
                {t("tokenBadge.modal.previewProgressAfter")}
              </p>
              {etaText && <p className="token-badge-eta">{etaText}</p>}
            </>
          )}
        </div>

        {/* Multi-platform token share strip */}
        {topPlatforms.length > 0 && (
          <div
            className="token-badge-platforms"
            title={t("tokenBadge.modal.platformsTitle", { total: formatNumber(data.totalTokens, locale) })}
          >
            <div className="token-badge-platform-bar" aria-hidden="true">
              {topPlatforms.map((plat, idx) => (
                <i
                  key={plat.runtime}
                  style={{
                    width: `${Math.max(4, plat.share * 100)}%`,
                    background: PLATFORM_DOT_COLORS[idx % PLATFORM_DOT_COLORS.length],
                  }}
                />
              ))}
            </div>
            <div className="token-badge-platform-list">
              {topPlatforms.map((plat, idx) => (
                <span
                  key={plat.runtime}
                  title={t("tokenBadge.modal.platformItemTitle", {
                    label: plat.label,
                    tokens: formatNumber(plat.tokens, locale),
                  })}
                >
                  <i style={{ background: PLATFORM_DOT_COLORS[idx % PLATFORM_DOT_COLORS.length] }} />
                  {plat.label} {(plat.share * 100).toFixed(0)}%
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Achieved date or preview progress pill */}
        <div className="token-badge-date-pill">
          <IconCalendarSmall />
          <span>
            {isLiveMode
              ? t("tokenBadge.export.dateLive", { date: formatChineseBadgeDate(null) })
              : status.unlocked
                ? formatChineseBadgeDate(status.achievedAt)
                : t("tokenBadge.modal.dateLocked", { pct: progressPct.toFixed(1) })}
          </span>
        </div>

        {/* 5-tier dot switcher for quick preview */}
        {allowBrowse && onSelectMilestone && (
          <div className="token-badge-dots" role="tablist" aria-label={t("tokenBadge.modal.dotsAria")}>
            {milestones.map((item) => {
              const itemUnlocked = data.milestones.some((m) => m.id === item.id && m.unlocked);
              const isActive = item.id === milestone.id;
              const itemTexts = getMilestoneTexts(item.id);
              const itemTitle = itemTexts.title;
              const itemShortValue = itemTexts.shortValue;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`token-badge-dot${isActive ? " is-active" : ""}${itemUnlocked ? " is-unlocked" : ""}`}
                  onClick={() => onSelectMilestone(item.id)}
                  title={
                    itemUnlocked
                      ? t("tokenBadge.modal.dotTitleUnlocked", { title: itemTitle })
                      : t("tokenBadge.modal.dotTitlePreview", { title: itemTitle })
                  }
                >
                  {itemShortValue}
                </button>
              );
            })}
          </div>
        )}

        {/* Bottom dual action buttons */}
        <div className="token-badge-actions">
          <button
            type="button"
            className="token-badge-btn secondary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <IconDownloadSmall />
            <span>{saving ? t("tokenBadge.modal.saving") : t("tokenBadge.modal.save")}</span>
          </button>
          <button
            type="button"
            className="token-badge-btn primary"
            disabled={copying}
            onClick={() => void handleCopyShare()}
          >
            {copied ? <IconCheck size={15} /> : <IconShareSmall />}
            <span>
              {copying
                ? t("tokenBadge.modal.copying")
                : copied
                  ? t("tokenBadge.modal.copied")
                  : t("tokenBadge.modal.share")}
            </span>
          </button>
        </div>
        </div>
      </div>
    </div>
  );
}
