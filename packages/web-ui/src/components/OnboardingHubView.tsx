import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings } from "@haoagent/shared";
import {
  IconArrowLeft,
  IconArrowRight,
  IconBook,
  IconCheckCircle,
  IconClock,
  IconPlay,
  IconSparkles,
} from "../icons.js";
import {
  ONBOARDING_GUIDE_CATEGORIES,
  ONBOARDING_GUIDE_MODULES,
  countUncompletedGuideModules,
  getGuideModuleStatus,
  getGuideModulesByCategory,
  isQuickStartCompleted,
  type OnboardingGuideCategory,
  type OnboardingGuideModuleDefinition,
} from "./onboarding-guide-registry.js";
import "./onboarding-guide.css";

export interface OnboardingHubViewProps {
  settings?: Pick<AppSettings, "onboarding" | "onboardingCompletedAt"> | null;
  onClose: () => void;
  onStartQuickStart: () => void;
  /** P0: deep-links to the module's target page and shows a toast. P1: starts OnboardingTourOverlay. */
  onOpenTourModule: (module: OnboardingGuideModuleDefinition) => void;
}

type CategoryFilter = OnboardingGuideCategory | "all";

const TONE_ICONS: Record<OnboardingGuideModuleDefinition["tone"], string> = {
  accent: "is-tone-accent",
  success: "is-tone-success",
  warning: "is-tone-warning",
  neutral: "is-tone-neutral",
};

export function OnboardingHubView({
  settings,
  onClose,
  onStartQuickStart,
  onOpenTourModule,
}: OnboardingHubViewProps) {
  const { t } = useTranslation(["onboarding"]);
  const [category, setCategory] = useState<CategoryFilter>("all");

  const guide = settings?.onboarding?.guide;
  const quickStartDone = isQuickStartCompleted(settings);
  const remaining = useMemo(
    () => countUncompletedGuideModules(guide, settings),
    [guide, settings]
  );
  const completedCount = ONBOARDING_GUIDE_MODULES.length - remaining;
  const modules = useMemo(() => getGuideModulesByCategory(category), [category]);

  const handleOpenModule = (mod: OnboardingGuideModuleDefinition) => {
    if (mod.runner === "wizard") onStartQuickStart();
    else onOpenTourModule(mod);
  };

  return (
    <div className="hub-view onboarding-hub" data-testid="onboarding-hub">
      <div className="hub-view-head onboarding-hub-head">
        <div className="hub-view-title-group">
          <div className="hub-view-icon onboarding-hub-icon">
            <IconBook size={18} />
          </div>
          <div className="onboarding-hub-heading">
            <h2>{t("onboarding:hub.title")}</h2>
            <p>{t("onboarding:hub.subtitle")}</p>
          </div>
        </div>
        <div className="hub-view-actions onboarding-hub-actions">
          <button type="button" className="btn sm" onClick={onStartQuickStart}>
            <IconSparkles size={14} />
            <span>{t("onboarding:hub.restartQuickStart")}</span>
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={onClose}
            aria-label={t("onboarding:hub.closeAria")}
            title={t("onboarding:hub.closeAria")}
          >
            <IconArrowLeft size={14} />
            <span>{t("onboarding:hub.close")}</span>
          </button>
        </div>
      </div>

      <div className="hub-view-scroll onboarding-hub-scroll">
        <section
          className={`onboarding-hub-banner${quickStartDone ? " is-returning" : ""}`}
          aria-label={t("onboarding:hub.welcome.startRecommended")}
          data-testid="onboarding-hub-banner"
        >
          <div className="onboarding-hub-banner-main">
            <div className="onboarding-hub-banner-eyebrow">
              <span className="onboarding-hub-progress-pill">
                {t("onboarding:hub.welcome.completedCount", {
                  done: completedCount,
                  total: ONBOARDING_GUIDE_MODULES.length,
                })}
              </span>
              <span className="onboarding-hub-remaining">
                {remaining === 0
                  ? t("onboarding:hub.welcome.allDone")
                  : t("onboarding:hub.welcome.remaining", { count: remaining })}
              </span>
            </div>
            <h3>{quickStartDone ? t("onboarding:hub.welcome.titleReturning") : t("onboarding:hub.welcome.titleFirst")}</h3>
            <p>{quickStartDone ? t("onboarding:hub.welcome.subtitleModules") : t("onboarding:hub.welcome.subtitleFirst")}</p>
          </div>
          {!quickStartDone && (
            <button type="button" className="btn primary" onClick={onStartQuickStart}>
              <IconPlay size={14} />
              <span>{t("onboarding:hub.welcome.startRecommended")}</span>
            </button>
          )}
        </section>

        <div className="onboarding-hub-filter-bar">
          <div
            className="onboarding-hub-filter-tabs"
            role="group"
            aria-label={t("onboarding:hub.filter.aria")}
          >
            {(["all", ...ONBOARDING_GUIDE_CATEGORIES] as const).map((cat) => {
              const active = category === cat;
              return (
                <button
                  key={cat}
                  type="button"
                  className={`onboarding-hub-filter-btn${active ? " is-active" : ""}`}
                  aria-pressed={active}
                  onClick={() => setCategory(cat)}
                >
                  {t(`onboarding:hub.filter.${cat}` as never)}
                </button>
              );
            })}
          </div>
        </div>

        <div
          className="onboarding-guide-grid"
          data-testid="onboarding-guide-grid"
          data-onboarding-anchor="onboarding-hub-grid"
        >
          {modules.map((mod) => {
            const Icon = mod.IconComponent;
            const status = getGuideModuleStatus(mod, guide, settings);
            const statusLabel = t(`onboarding:hub.status.${status}` as never);
            return (
              <button
                key={mod.id}
                type="button"
                className={`onboarding-guide-card is-status-${status}`}
                data-module-id={mod.id}
                data-status={status}
                data-runner={mod.runner}
                aria-label={t("onboarding:hub.cardAria", { title: t(mod.titleKey as never), status: statusLabel })}
                onClick={() => handleOpenModule(mod)}
              >
                <div className="onboarding-guide-card-top">
                  <span className={`onboarding-guide-card-icon ${TONE_ICONS[mod.tone]}`} aria-hidden="true">
                    <Icon size={18} />
                  </span>
                  <span className={`onboarding-guide-status is-${status}`} data-testid={`status-${mod.id}`}>
                    {status === "completed" && <IconCheckCircle size={13} />}
                    <span>{statusLabel}</span>
                    {status === "notStarted" && <IconArrowRight size={12} />}
                  </span>
                </div>
                <div className="onboarding-guide-card-title">{t(mod.titleKey as never)}</div>
                <div className="onboarding-guide-card-desc">{t(mod.descriptionKey as never)}</div>
                <div className="onboarding-guide-card-footer">
                  <span className="onboarding-guide-meta">
                    <IconClock size={12} />
                    <span>{t("onboarding:hub.meta.minutes", { count: mod.estimatedMinutes })}</span>
                  </span>
                  <span className="onboarding-guide-meta">
                    {t("onboarding:hub.meta.steps", { count: mod.steps.length })}
                  </span>
                  {mod.runner === "tour" && (
                    <span className="onboarding-guide-tour-hint">{t("onboarding:hub.badge.tourComingSoon")}</span>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <section className="onboarding-hub-footer-card" data-testid="onboarding-hub-footer">
          <div className="onboarding-hub-footer-icon" aria-hidden="true">
            <IconSparkles size={18} />
          </div>
          <div className="onboarding-hub-footer-copy">
            <div className="onboarding-hub-footer-title">{t("onboarding:hub.footer.quickStartTitle")}</div>
            <p>{t("onboarding:hub.footer.quickStartDesc")}</p>
          </div>
          <button type="button" className="btn" onClick={onStartQuickStart}>
            <IconPlay size={13} />
            <span>{t("onboarding:hub.footer.quickStartBtn")}</span>
          </button>
        </section>
      </div>
    </div>
  );
}
