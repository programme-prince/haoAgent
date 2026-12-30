import { useCallback, useEffect, useRef, useState } from "react";
import type { OnboardingGuideProgress, OnboardingGuideStatePatch } from "@haoagent/shared";
import {
  ONBOARDING_GUIDE_MODULES,
  isGuideModuleCompleted,
  type OnboardingGuideModuleDefinition,
  type OnboardingGuideStepDefinition,
  type OnboardingGuideTarget,
} from "./onboarding-guide-registry.js";
import {
  computeTourPopoverPosition,
  queryOnboardingAnchor,
  resolveResumeStepIndex,
  resolveStepAdvance,
  type TourPopoverPosition,
  type TourRect,
} from "./onboarding-tour-controller.js";

export interface TourNavigationState {
  showSettings: boolean;
  settingsTab: string;
  workspaceView: string;
}

export interface UseOnboardingTourOptions {
  guide?: { progress?: Record<string, OnboardingGuideProgress> };
  navigationState: TourNavigationState;
  /** Perform workspace / settings / panel navigation for the given target. */
  onNavigateTarget: (target: OnboardingGuideTarget) => void;
  /** Reuse P0 debounced persistence (scheduleGuideProgressPatch) + flush on exit/finish. */
  onScheduleProgress: (patch: OnboardingGuideStatePatch) => void;
  onFlushProgress: () => void;
  onModuleCompleted?: (mod: OnboardingGuideModuleDefinition) => void;
  /** Notified when the user chooses to return to the module hub. */
  onReturnToHub: () => void;
}

export interface UseOnboardingTourResult {
  activeModule: OnboardingGuideModuleDefinition | null;
  stepIndex: number;
  stepCount: number;
  currentStep: OnboardingGuideStepDefinition | null;
  completedStepIds: string[];
  isFinished: boolean;
  /** True once completion feedback replaces the normal step bubble. */
  showCompletion: boolean;
  targetMissing: boolean;
  targetRect: TourRect | null;
  popoverPos: TourPopoverPosition | null;
  /** Attach to the popover DOM element so its real size is used for boundary clamping. */
  popoverRef: React.MutableRefObject<HTMLDivElement | null>;
  openModule: (mod: OnboardingGuideModuleDefinition) => void;
  closeTour: () => void;
  returnToHub: () => void;
  nextStep: () => void;
  prevStep: () => void;
  goToStep: (index: number) => void;
  finishModule: () => void;
  nextRecommendedModule: OnboardingGuideModuleDefinition | null;
  startNextModule: () => void;
}

function measureRect(el: HTMLElement): TourRect {
  const r = el.getBoundingClientRect();
  return {
    top: r.top,
    left: r.left,
    width: r.width,
    height: r.height,
    right: r.right,
    bottom: r.bottom,
  };
}

export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    );
  } catch {
    return false;
  }
}

export function findNextRecommendedModule(
  current: OnboardingGuideModuleDefinition,
  guide: { progress?: Record<string, OnboardingGuideProgress> } | undefined,
  settings?: { onboardingCompletedAt?: string; onboarding?: { guide?: { progress?: Record<string, OnboardingGuideProgress> } } } | null
): OnboardingGuideModuleDefinition | null {
  const idx = ONBOARDING_GUIDE_MODULES.findIndex((m) => m.id === current.id);
  const ordered = [
    ...ONBOARDING_GUIDE_MODULES.slice(idx + 1),
    ...ONBOARDING_GUIDE_MODULES.slice(0, Math.max(idx, 0)),
  ];
  const guideState = guide ?? settings?.onboarding?.guide;
  return (
    ordered.find(
      (m) =>
        m.runner === "tour" &&
        m.id !== current.id &&
        !isGuideModuleCompleted(m, guideState, settings ?? undefined)
    ) ??
    ordered.find((m) => m.runner === "tour" && m.id !== current.id) ??
    null
  );
}

export function useOnboardingTour(options: UseOnboardingTourOptions): UseOnboardingTourResult {
  const { guide, navigationState } = options;

  const [activeModule, setActiveModule] = useState<OnboardingGuideModuleDefinition | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [completedStepIds, setCompletedStepIds] = useState<string[]>([]);
  const [showCompletion, setShowCompletion] = useState(false);
  const [targetMissing, setTargetMissing] = useState(false);
  const [targetRect, setTargetRect] = useState<TourRect | null>(null);
  const [popoverPos, setPopoverPos] = useState<TourPopoverPosition | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverSizeRef = useRef({ width: 360, height: 230 });
  const lastFoundRectRef = useRef<TourRect | null>(null);

  const cbRef = useRef(options);
  cbRef.current = options;
  const guideRef = useRef(guide);
  guideRef.current = guide;

  const stateRef = useRef({ activeModule, stepIndex, completedStepIds, showCompletion });
  stateRef.current = { activeModule, stepIndex, completedStepIds, showCompletion };

  const safeSchedule = useCallback((patch: Parameters<UseOnboardingTourOptions["onScheduleProgress"]>[0]) => {
    try {
      const ret = cbRef.current.onScheduleProgress(patch) as unknown;
      if (ret && typeof (ret as Promise<unknown>).catch === "function") {
        (ret as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Offline / storage failures must never block guide navigation or exit.
    }
  }, []);

  const safeFlush = useCallback(() => {
    try {
      const ret = cbRef.current.onFlushProgress() as unknown;
      if (ret && typeof (ret as Promise<unknown>).catch === "function") {
        (ret as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Exiting the tour must always succeed even if persistence fails.
    }
  }, []);

  const persistStep = useCallback(
    (mod: OnboardingGuideModuleDefinition, stepId: string, doneIds: string[]) => {
      safeSchedule({
        lastModuleId: mod.id,
        progress: {
          [mod.id]: {
            lastStepId: stepId,
            completedStepIds: doneIds.slice(0, 100),
          },
        },
      });
    },
    [safeSchedule]
  );

  const openModule = useCallback(
    (mod: OnboardingGuideModuleDefinition) => {
      if (mod.runner !== "tour" || mod.steps.length === 0) return;
      const progress = guideRef.current?.progress?.[mod.id];
      const initialIndex = resolveResumeStepIndex(mod, progress);
      const initialDone = Array.isArray(progress?.completedStepIds)
        ? progress.completedStepIds.slice(0, 100)
        : [];
      const firstStep = mod.steps[initialIndex];
      lastFoundRectRef.current = null;
      stateRef.current = {
        activeModule: mod,
        stepIndex: initialIndex,
        completedStepIds: initialDone,
        showCompletion: false,
      };
      setActiveModule(mod);
      setStepIndex(initialIndex);
      setCompletedStepIds(initialDone);
      setShowCompletion(false);
      setTargetMissing(false);
      try {
        cbRef.current.onNavigateTarget(firstStep.target);
      } catch {
        // Navigation errors degrade into target-missing fallback UI.
      }
      persistStep(mod, firstStep.id, initialDone);
    },
    [persistStep]
  );

  const closeTour = useCallback(() => {
    safeFlush();
    stateRef.current = {
      activeModule: null,
      stepIndex: 0,
      completedStepIds: [],
      showCompletion: false,
    };
    setActiveModule(null);
    setTargetRect(null);
    setPopoverPos(null);
    setTargetMissing(false);
    setShowCompletion(false);
  }, [safeFlush]);

  const returnToHub = useCallback(() => {
    safeFlush();
    closeTour();
    cbRef.current.onReturnToHub();
  }, [closeTour, safeFlush]);

  const completeModuleNow = useCallback(
    (mod: OnboardingGuideModuleDefinition, currentStepIdx: number, doneIds: string[]) => {
      const resolution = resolveStepAdvance(mod, currentStepIdx, mod.steps.length, doneIds);
      const completedAt = new Date().toISOString();
      const stepId = mod.steps[mod.steps.length - 1]?.id ?? "done";
      safeSchedule({
        lastModuleId: mod.id,
        progress: {
          [mod.id]: {
            lastStepId: stepId,
            completedStepIds: resolution.completedStepIds,
            completedAt,
          },
        },
      });
      safeFlush();
      cbRef.current.onModuleCompleted?.(mod);
      lastFoundRectRef.current = null;
      setTargetRect(null);
      setCompletedStepIds(resolution.completedStepIds);
      setTargetMissing(false);
      setShowCompletion(true);
      stateRef.current = {
        ...stateRef.current,
        completedStepIds: resolution.completedStepIds,
        showCompletion: true,
      };
    },
    [safeSchedule, safeFlush]
  );

  const goToStep = useCallback(
    (index: number, markCurrentDone = false) => {
      const mod = stateRef.current.activeModule;
      if (!mod || mod.steps.length === 0) return;
      const clamped = Math.min(Math.max(index, 0), mod.steps.length - 1);
      const step = mod.steps[clamped];
      if (markCurrentDone) {
        const curId = mod.steps[stateRef.current.stepIndex]?.id;
        if (curId && !stateRef.current.completedStepIds.includes(curId)) {
          stateRef.current = {
            ...stateRef.current,
            completedStepIds: [...stateRef.current.completedStepIds, curId].slice(0, 100),
          };
          setCompletedStepIds(stateRef.current.completedStepIds);
        }
      }
      lastFoundRectRef.current = null;
      setTargetRect(null);
      setShowCompletion(false);
      setTargetMissing(false);
      stateRef.current = {
        ...stateRef.current,
        stepIndex: clamped,
        showCompletion: false,
      };
      setStepIndex(clamped);
      try {
        cbRef.current.onNavigateTarget(step.target);
      } catch {
        // Navigation errors degrade into target-missing fallback UI.
      }
      persistStep(mod, step.id, stateRef.current.completedStepIds);
    },
    [persistStep]
  );

  const nextStep = useCallback(() => {
    const st = stateRef.current;
    const mod = st.activeModule;
    if (!mod) return;
    if (st.showCompletion) {
      const next = findNextRecommendedModule(mod, guideRef.current);
      if (next) openModule(next);
      else returnToHub();
      return;
    }
    if (st.stepIndex >= mod.steps.length - 1) {
      completeModuleNow(mod, st.stepIndex, st.completedStepIds);
      return;
    }
    goToStep(st.stepIndex + 1, true);
  }, [goToStep, completeModuleNow, openModule, returnToHub]);

  const prevStep = useCallback(() => {
    const st = stateRef.current;
    if (!st.activeModule) return;
    if (st.showCompletion) {
      goToStep(Math.max(0, st.activeModule.steps.length - 1));
      return;
    }
    if (st.stepIndex <= 0) return;
    goToStep(st.stepIndex - 1);
  }, [goToStep]);

  const finishModule = useCallback(() => {
    const st = stateRef.current;
    if (!st.activeModule) return;
    completeModuleNow(st.activeModule, st.stepIndex, st.completedStepIds);
  }, [completeModuleNow]);

  const startNextModule = useCallback(() => {
    const mod = stateRef.current.activeModule;
    if (!mod) return;
    const next = findNextRecommendedModule(mod, guideRef.current);
    if (next) openModule(next);
    else returnToHub();
  }, [openModule, returnToHub]);

  const nextRecommendedModule = activeModule
    ? findNextRecommendedModule(activeModule, guide)
    : null;

  const currentStep = activeModule?.steps[stepIndex] ?? null;

  // Ensure settings tab   // Smooth scroll anchor into view once per step (skipped under reduced motion).
  useEffect(() => {
    if (!activeModule || !currentStep || showCompletion) return;
    let cancelled = false;
    const anchorName = currentStep.target.anchor;
    let tries = 0;
    const attempt = () => {
      if (cancelled) return;
      const el = queryOnboardingAnchor(document, anchorName);
      if (el) {
        try {
          el.scrollIntoView({
            block: "nearest",
            inline: "nearest",
            behavior: prefersReducedMotion() ? "auto" : "smooth",
          });
        } catch {
          // scrollIntoView optional in non-browser test environments.
        }
        return;
      }
      tries += 1;
      if (tries < 10) {
        const id = setTimeout(attempt, 120);
        timers.push(id);
      }
    };
    const timers: ReturnType<typeof setTimeout>[] = [];
    timers.push(setTimeout(attempt, 50));
    return () => {
      cancelled = true;
      timers.forEach((id) => clearTimeout(id));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule?.id, stepIndex, currentStep?.target.anchor, showCompletion]);

  // Measure anchor, follow scroll/resize/ResizeObserver, clamp bubble within viewport.
  useEffect(() => {
    if (!activeModule || !currentStep || showCompletion) {
      if (!activeModule || showCompletion) {
        setTargetRect(null);
        setPopoverPos(null);
      }
      return;
    }

    let cancelled = false;
    let measureFrame: number | null = null;
    const anchorName = currentStep.target.anchor;
    const effectStartedAt = Date.now();
    let missingReported = false;
    let prevRectKey = "";

    setTargetRect(null);
    setTargetMissing(false);

    const sameSize = (a: { width: number; height: number }, b: { width: number; height: number }) =>
      Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;

    const measureAndPosition = () => {
      if (cancelled) return;
      const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      const vh = window.innerHeight || document.documentElement.clientHeight || 720;
      const el = queryOnboardingAnchor(document, anchorName);
      const rect = el ? measureRect(el) : null;
      const rectKey = rect
        ? `${rect.top.toFixed(1)},${rect.left.toFixed(1)},${rect.width.toFixed(1)},${rect.height.toFixed(1)}`
        : "";

      const size = popoverRef.current
        ? {
            width: popoverRef.current.offsetWidth || popoverSizeRef.current.width,
            height: popoverRef.current.offsetHeight || popoverSizeRef.current.height,
          }
        : popoverSizeRef.current;
      const sizeChanged = !sameSize(size, popoverSizeRef.current);
      popoverSizeRef.current = size;

      if (rect) {
        lastFoundRectRef.current = rect;
        if (missingReported) {
          missingReported = false;
          setTargetMissing(false);
        }
        if (rectKey !== prevRectKey || sizeChanged) {
          prevRectKey = rectKey;
          setTargetRect(rect);
          setPopoverPos(computeTourPopoverPosition(rect, size, { width: vw, height: vh }));
        }
        return;
      }

      // Grace period so lazy-mounted panels can render before fallback UI appears.
      if (Date.now() - effectStartedAt > 450 && !missingReported) {
        missingReported = true;
        setTargetMissing(true);
        prevRectKey = "";
        setTargetRect(null);
        setPopoverPos(computeTourPopoverPosition(null, size, { width: vw, height: vh }));
      }
    };
    const scheduleMeasure = () => {
      if (cancelled || measureFrame !== null) return;
      measureFrame = window.requestAnimationFrame(() => {
        measureFrame = null;
        measureAndPosition();
      });
    };

    // Initial immediate measure + delayed passes for smooth scrolling / async data.
    measureAndPosition();
    const t1 = setTimeout(measureAndPosition, 120);
    const t2 = setTimeout(measureAndPosition, 420);
    const poll = setInterval(measureAndPosition, 300);

    window.addEventListener("resize", scheduleMeasure);
    window.addEventListener("scroll", scheduleMeasure, true);
    window.visualViewport?.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("scroll", scheduleMeasure);

    return () => {
      cancelled = true;
      clearTimeout(t1);
      clearTimeout(t2);
      clearInterval(poll);
      if (measureFrame !== null) window.cancelAnimationFrame(measureFrame);
      window.removeEventListener("resize", scheduleMeasure);
      window.removeEventListener("scroll", scheduleMeasure, true);
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("scroll", scheduleMeasure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule?.id, stepIndex, currentStep?.target.anchor, showCompletion]);

  // Re-clamp popover when popover box changes size (catalog open, fallback notice, locale switch).
  useEffect(() => {
    if (!activeModule || typeof ResizeObserver === "undefined") return;
    let cleanup = () => {};
    const raf = window.requestAnimationFrame(() => {
      const el = popoverRef.current;
      if (!el) return;
      const ro = new ResizeObserver(() => {
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const size = {
          width: el.offsetWidth || popoverSizeRef.current.width,
          height: el.offsetHeight || popoverSizeRef.current.height,
        };
        popoverSizeRef.current = size;
        const mod = stateRef.current.activeModule;
        const step = mod?.steps[stateRef.current.stepIndex];
        const found =
          !stateRef.current.showCompletion && step
            ? queryOnboardingAnchor(document, step.target.anchor)
            : null;
        const rect = found ? measureRect(found) : null;
        setPopoverPos(computeTourPopoverPosition(rect, size, { width: vw, height: vh }));
      });
      ro.observe(el);
      cleanup = () => ro.disconnect();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      cleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeModule?.id, stepIndex, showCompletion]);

  return {
    activeModule,
    stepIndex,
    stepCount: activeModule?.steps.length ?? 0,
    currentStep: showCompletion ? null : currentStep,
    completedStepIds,
    isFinished: Boolean(activeModule && (showCompletion || activeModule.steps.every((s) => completedStepIds.includes(s.id)))),
    showCompletion,
    targetMissing,
    targetRect,
    popoverPos,
    popoverRef,
    openModule,
    closeTour,
    returnToHub,
    nextStep,
    prevStep,
    goToStep,
    finishModule,
    nextRecommendedModule,
    startNextModule,
  };
}
