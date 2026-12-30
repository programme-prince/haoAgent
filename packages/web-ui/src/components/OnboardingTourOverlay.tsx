import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconArrowRight,
  IconCheck,
  IconCheckCircle,
  IconChevronRight,
  IconClose,
  IconListTree,
} from "../icons.js";
import type { OnboardingGuideModuleDefinition } from "./onboarding-guide-registry.js";
import { resolveTourKeyboardAction } from "./onboarding-tour-controller.js";
import type { UseOnboardingTourResult } from "./useOnboardingTour.js";

export interface OnboardingTourOverlayProps {
  tour: UseOnboardingTourResult;
  settings?: { onboardingCompletedAt?: string } | null;
  /** Notified after the tour closes itself via Exit or Esc (for App toast / cleanup). */
  onExited?: (module: OnboardingGuideModuleDefinition) => void;
}

/** Resolve a step-specific fallback string, falling back to the generic notice if missing. */
export function resolveStepFallbackText(
  fallbackKey: string | undefined,
  translate: (key: string) => string
): string {
  if (fallbackKey) {
    const text = translate(fallbackKey);
    if (text && text !== fallbackKey) return text;
  }
  return translate("onboarding:tour.fallbackBody");
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function OnboardingTourOverlay({ tour, onExited }: OnboardingTourOverlayProps) {
  const { t } = useTranslation(["onboarding"]);
  const { activeModule, stepIndex, stepCount, currentStep, completedStepIds } = tour;
  const target = currentStep?.target;
  const workspaceInteractive =
    target?.kind === "notification" ||
    target?.kind === "memory" ||
    target?.anchor === "chat-approval-card" ||
    Boolean(target?.anchor.startsWith("git-panel-")) ||
    (target?.kind === "workspace" && target.view === "automations");
  const [catalogOpen, setCatalogOpen] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const catalogPanelId = "onboarding-tour-catalog";

  // Remember previously focused element and restore on close.
  useEffect(() => {
    if (!activeModule) return;
    previousFocusRef.current =
      (document.activeElement as HTMLElement | null)?.closest?.(".onboarding-tour-popover")
        ? null
        : (document.activeElement as HTMLElement | null);
    return () => {
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        try {
          prev.focus({ preventScroll: true });
        } catch {
          // Element may not be focusable anymore.
        }
      }
      previousFocusRef.current = null;
    };
  }, [activeModule?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Move focus into the popover when a step changes or completion screen opens.
  useEffect(() => {
    if (!activeModule) return;
    const pop = tour.popoverRef.current;
    if (pop) {
      try {
        pop.focus({ preventScroll: true });
      } catch {
        // ignore focus failures in non-browser environments
      }
    }
    setCatalogOpen(false);
  }, [activeModule, stepIndex, tour.showCompletion, tour.popoverRef]);

  // Global keyboard navigation (Esc, ArrowLeft, ArrowRight, Enter).
  useEffect(() => {
    if (!activeModule) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const pop = tour.popoverRef.current;
      const insidePopover = Boolean(pop && event.target instanceof Node && pop.contains(event.target));
      const insideModal = Boolean(
        event.target instanceof Element && event.target.closest('[aria-modal="true"], dialog[open]')
      );
      const action = resolveTourKeyboardAction(event, { insidePopover, insideModal, workspaceInteractive });
      if (!action) return;
      event.preventDefault();
      if (action === "exit") {
        tour.closeTour();
        if (activeModule) onExited?.(activeModule);
      } else if (action === "next") {
        tour.nextStep();
      } else if (action === "prev") {
        tour.prevStep();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeModule, tour, onExited, workspaceInteractive]);

  // Keep popover within viewport if window shrinks dramatically (CSS max constraints handle rest).
  const style = useMemo<React.CSSProperties>(() => {
    const pos = tour.popoverPos;
    return {
      top: pos ? pos.top : "50%",
      left: pos ? pos.left : "50%",
      transform: pos ? undefined : "translate(-50%, -50%)",
    };
  }, [tour.popoverPos]);

  if (!activeModule) return null;

  const mod = activeModule;
  const title = t(mod.titleKey as never);
  const stepTitle = currentStep ? t(currentStep.titleKey as never) : title;
  const stepBody = currentStep ? t(currentStep.bodyKey as never) : "";
  const isFirst = stepIndex === 0;
  const isLast = stepIndex >= stepCount - 1;

  const handleTrapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (workspaceInteractive || e.key !== "Tab") return;
    const pop = tour.popoverRef.current;
    if (!pop) return;
    const items = Array.from(pop.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.tabIndex !== -1 && !el.hasAttribute("disabled")
    );
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      if (active === first || active === pop || !pop.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const renderScrim = () => {
    // When target is found, cut a clean hole around it so it stays un-dimmed.
    const r = tour.targetRect;
    if (!r || tour.showCompletion || tour.targetMissing) {
      return <div className="onboarding-tour-scrim-full" aria-hidden="true" />;
    }
    const pad = 4;
    const top = Math.max(0, r.top - pad);
    const left = Math.max(0, r.left - pad);
    const bottom = r.bottom + pad;
    const right = r.right + pad;
    const holeHeight = Math.max(0, r.height + pad * 2);
    return (
      <>
        <div
          className="onboarding-tour-scrim-piece"
          aria-hidden="true"
          style={{ top: 0, left: 0, width: "100%", height: top }}
        />
        <div
          className="onboarding-tour-scrim-piece"
          aria-hidden="true"
          style={{ top: bottom, left: 0, width: "100%", height: `max(0px, calc(100vh - ${bottom}px))` }}
        />
        <div
          className="onboarding-tour-scrim-piece"
          aria-hidden="true"
          style={{ top, left: 0, width: left, height: holeHeight }}
        />
        <div
          className="onboarding-tour-scrim-piece"
          aria-hidden="true"
          style={{ top, left: right, width: `max(0px, calc(100vw - ${right}px))`, height: holeHeight }}
        />
        <div
          className="onboarding-tour-focus-ring"
          aria-hidden="true"
          data-testid="onboarding-tour-focus-ring"
          style={{
            top: r.top - pad,
            left: r.left - pad,
            width: Math.max(0, r.width + pad * 2),
            height: Math.max(0, r.height + pad * 2),
          }}
        />
      </>
    );
  };

  return (
    <div
      className="onboarding-tour-root"
      data-testid="onboarding-tour-overlay"
      data-module-id={mod.id}
      data-step-index={stepIndex}
      data-target-missing={tour.targetMissing ? "true" : "false"}
      data-complete={tour.showCompletion ? "true" : "false"}
    >
      <div
        className={workspaceInteractive ? "onboarding-tour-shield is-interactive" : "onboarding-tour-shield"}
        aria-hidden="true"
      >
        {renderScrim()}
      </div>

      <div
        ref={tour.popoverRef}
        className={`onboarding-tour-popover${tour.showCompletion ? " is-complete" : ""}${tour.targetMissing ? " is-fallback" : ""}`}
        role="dialog"
        aria-modal="false"
        aria-label={t("onboarding:tour.dialogAria", { module: title })}
        aria-labelledby="onboarding-tour-step-title"
        aria-describedby="onboarding-tour-step-body"
        tabIndex={-1}
        style={style}
        onKeyDown={handleTrapTab}
      >
        <div className="onboarding-tour-head">
          <div className="onboarding-tour-module-title" title={title}>
            {title}
          </div>
          <div className="onboarding-tour-head-actions">
            <button
              type="button"
              className="onboarding-tour-exit-btn"
              onClick={() => {
                tour.closeTour();
                onExited?.(mod);
              }}
              title={t("onboarding:tour.exit") as string}
            >
              <IconClose size={13} />
              <span>{t("onboarding:tour.exit")}</span>
            </button>
          </div>
        </div>

        {tour.showCompletion ? (
          <div className="onboarding-tour-completion" data-testid="onboarding-tour-completion">
            <div className="onboarding-tour-complete-badge" aria-hidden="true">
              <IconCheckCircle size={22} />
            </div>
            <h3 id="onboarding-tour-step-title" className="onboarding-tour-step-title" aria-live="polite">
              {t("onboarding:tour.completeTitle")}
            </h3>
            <p id="onboarding-tour-step-body" className="onboarding-tour-step-body">
              {t("onboarding:tour.completeBody", { module: title })}
            </p>
            <div className="onboarding-tour-actions">
              {tour.nextRecommendedModule && (
                <button type="button" className="btn primary sm" onClick={tour.startNextModule}>
                  <span>{t("onboarding:tour.nextModule")}</span>
                  <IconArrowRight size={13} />
                </button>
              )}
              <button type="button" className="btn sm" onClick={tour.returnToHub}>
                {t("onboarding:tour.backToHub")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="onboarding-tour-meta-row">
              <div className="onboarding-tour-dots" aria-hidden="true">
                {mod.steps.map((s, idx) => (
                  <span
                    key={s.id}
                    className={`onboarding-tour-dot${idx === stepIndex ? " is-current" : ""}${completedStepIds.includes(s.id) ? " is-done" : ""}`}
                  />
                ))}
              </div>
              <span className="onboarding-tour-counter" data-testid="onboarding-tour-counter" aria-live="polite">
                {t("onboarding:tour.stepCount", { current: stepIndex + 1, total: stepCount })}
              </span>
            </div>

            <div className="onboarding-tour-toolbar">
              <button
                type="button"
                className="onboarding-tour-tool-btn"
                aria-expanded={catalogOpen}
                aria-controls={catalogPanelId}
                onClick={() => setCatalogOpen((v) => !v)}
              >
                <IconListTree size={14} />
                <span>{t("onboarding:tour.catalog")}</span>
              </button>
              <button
                type="button"
                className="onboarding-tour-tool-btn"
                onClick={tour.returnToHub}
              >
                <IconChevronRight size={12} className="is-flipped" />
                <span>{t("onboarding:tour.allModules")}</span>
              </button>
            </div>

            {catalogOpen && (
              <div
                id={catalogPanelId}
                className="onboarding-tour-catalog"
                role="list"
                aria-label={t("onboarding:tour.catalogAria") as string}
              >
                {mod.steps.map((step, idx) => {
                  const active = idx === stepIndex;
                  const done = completedStepIds.includes(step.id);
                  return (
                    <button
                      key={step.id}
                      type="button"
                      role="listitem"
                      className={`onboarding-tour-catalog-item${active ? " is-current" : ""}`}
                      aria-current={active ? "step" : undefined}
                      onClick={() => tour.goToStep(idx)}
                    >
                      <span className="onboarding-tour-catalog-index">
                        {done ? <IconCheck size={12} /> : idx + 1}
                      </span>
                      <span className="onboarding-tour-catalog-label">
                        {t(step.titleKey as never)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            <h3 id="onboarding-tour-step-title" className="onboarding-tour-step-title">
              {stepTitle}
            </h3>
            <p id="onboarding-tour-step-body" className="onboarding-tour-step-body">
              {stepBody}
            </p>

            {tour.targetMissing && (
              <div className="onboarding-tour-fallback" role="status" data-testid="onboarding-tour-fallback">
                <IconAlertCircle size={14} />
                <p data-testid="onboarding-tour-fallback-text">
                  {resolveStepFallbackText(currentStep?.fallbackKey, t as unknown as (key: string) => string)}
                </p>
                <button
                  type="button"
                  className="btn xs"
                  onClick={tour.nextStep}
                >
                  {t("onboarding:tour.skip")}
                </button>
              </div>
            )}

            <div className="onboarding-tour-footer">
              <span className="onboarding-tour-observe-hint">
                {t("onboarding:tour.observeHint")}
              </span>
              <div className="onboarding-tour-nav-btns">
                <button
                  type="button"
                  className="btn sm"
                  disabled={isFirst}
                  onClick={tour.prevStep}
                >
                  <IconArrowLeft size={13} />
                  <span>{t("onboarding:tour.prev")}</span>
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={isLast ? tour.finishModule : tour.nextStep}
                  data-testid="onboarding-tour-next"
                >
                  <span>{isLast ? t("onboarding:tour.finish") : t("onboarding:tour.next")}</span>
                  <IconArrowRight size={13} />
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
