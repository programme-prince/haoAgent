import type { OnboardingGuideProgress, OnboardingGuideStatePatch } from "@haoagent/shared";
import type { SettingsTab } from "./SettingsPage.js";
import type {
  OnboardingGuideModuleDefinition,
  OnboardingGuideTarget,
} from "./onboarding-guide-registry.js";

export interface TourRect {
  top: number;
  left: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface TourViewport {
  width: number;
  height: number;
}

export interface TourPopoverPosition {
  top: number;
  left: number;
  placement: "bottom" | "top" | "right" | "left";
}

export type TourStepResolution =
  | {
      kind: "ok";
      stepIndex: number;
      completedStepIds: string[];
      completed: false;
    }
  | {
      kind: "completed";
      stepIndex: number;
      completedStepIds: string[];
      completed: true;
    };

export const ONBOARDING_ANCHOR_SELECTOR = (anchor: string): string => {
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(anchor)
      : anchor.replace(/["\\]/g, "\\$&");
  return `[data-onboarding-anchor="${escaped}"]`;
};

/** CSS selector escaping when called outside a browser (unit tests pass explicit document roots). */
export function queryOnboardingAnchor(
  root: ParentNode,
  anchor: string
): HTMLElement | null {
  if (!anchor) return null;
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    const found = root.querySelector<HTMLElement>(ONBOARDING_ANCHOR_SELECTOR(anchor));
    if (isElementVisible(found)) return found;
  }
  // Fallback avoids CSS.escape dependency and skips hidden containers (e.g. display:none browser host).
  const candidates = Array.from(
    root.querySelectorAll<HTMLElement>("[data-onboarding-anchor]")
  ).filter((el) => el.getAttribute("data-onboarding-anchor") === anchor);
  return candidates.find((el) => isElementVisible(el)) ?? null;
}

export function isElementVisible(el: HTMLElement | null): boolean {
  if (!el) return false;
  if (el.closest("[hidden], [aria-hidden='true']")) return false;
  if (typeof el.getBoundingClientRect === "function") {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
  }
  return true;
}

/** Clamp a bubble rectangle inside the viewport so long English strings never overflow the window. */
export function computeTourPopoverPosition(
  target: TourRect | null,
  popover: { width: number; height: number },
  viewport: TourViewport,
  options?: { gap?: number; margin?: number }
): TourPopoverPosition {
  const gap = options?.gap ?? 14;
  const margin = options?.margin ?? 12;
  const maxWidth = Math.max(200, viewport.width - margin * 2);
  const width = Math.min(popover.width, maxWidth);
  const height = Math.min(popover.height, Math.max(120, viewport.height - margin * 2));
  const clamp = (value: number, min: number, max: number) =>
    Math.min(Math.max(value, min), Math.max(min, max));

  if (!target) {
    return {
      left: clamp((viewport.width - width) / 2, margin, viewport.width - width - margin),
      top: clamp((viewport.height - height) / 2, margin, viewport.height - height - margin),
      placement: "bottom",
    };
  }

  const targetCenterX = target.left + target.width / 2;
  const targetCenterY = target.top + target.height / 2;
  const bottomY = target.bottom + gap;
  const topY = target.top - height - gap;
  const rightX = target.right + gap;
  const leftX = target.left - width - gap;

  const bottomFits = bottomY + height <= viewport.height - margin;
  const topFits = topY >= margin;
  const rightFits = rightX + width <= viewport.width - margin;
  const leftFits = leftX >= margin;

  let placement: TourPopoverPosition["placement"] = "bottom";
  let left = clamp(targetCenterX - width / 2, margin, viewport.width - width - margin);
  let top = bottomY;

  if (bottomFits) {
    placement = "bottom";
    top = bottomY;
  } else if (topFits) {
    placement = "top";
    top = topY;
  } else if (rightFits) {
    placement = "right";
    top = clamp(targetCenterY - height / 2, margin, viewport.height - height - margin);
    left = rightX;
  } else if (leftFits) {
    placement = "left";
    top = clamp(targetCenterY - height / 2, margin, viewport.height - height - margin);
    left = leftX;
  } else {
    // Tall target or tiny window: pick side with more free space and clamp.
    const spaceBelow = viewport.height - target.bottom;
    const spaceAbove = target.top;
    const spaceRight = viewport.width - target.right;
    const spaceLeft = target.left;
    const maxSpace = Math.max(spaceBelow, spaceAbove, spaceRight, spaceLeft);
    if (maxSpace === spaceBelow) {
      placement = "bottom";
      top = clamp(bottomY, margin, viewport.height - height - margin);
    } else if (maxSpace === spaceAbove) {
      placement = "top";
      top = clamp(topY, margin, viewport.height - height - margin);
    } else if (maxSpace === spaceRight) {
      placement = "right";
      left = clamp(rightX, margin, viewport.width - width - margin);
      top = clamp(targetCenterY - height / 2, margin, viewport.height - height - margin);
    } else {
      placement = "left";
      left = clamp(leftX, margin, viewport.width - width - margin);
      top = clamp(targetCenterY - height / 2, margin, viewport.height - height - margin);
    }
  }

  return {
    left: Math.round(clamp(left, margin, viewport.width - width - margin)),
    top: Math.round(clamp(top, margin, viewport.height - height - margin)),
    placement,
  };
}

export function resolveResumeStepIndex(
  mod: OnboardingGuideModuleDefinition,
  progress?: Pick<OnboardingGuideProgress, "lastStepId" | "completedAt">
): number {
  if (!progress?.lastStepId || progress.completedAt) return 0;
  const idx = mod.steps.findIndex((step) => step.id === progress.lastStepId);
  return idx >= 0 ? idx : 0;
}

/** Pure step transition: marks the step being left as completed, caps step IDs, and detects completion. */
export function resolveStepAdvance(
  mod: OnboardingGuideModuleDefinition,
  currentIndex: number,
  targetIndex: number,
  previousCompletedIds: readonly string[],
  options?: { markCurrentDone?: boolean }
): TourStepResolution {
  if (mod.steps.length === 0) {
    return { kind: "completed", stepIndex: 0, completedStepIds: [], completed: true };
  }
  const safeCurrent = Math.min(Math.max(currentIndex, 0), mod.steps.length - 1);
  const clampedTarget = Math.min(Math.max(targetIndex, 0), mod.steps.length - 1);
  const done = new Set(previousCompletedIds);
  const currentId = mod.steps[safeCurrent]?.id;
  if (currentId && (options?.markCurrentDone ?? targetIndex > currentIndex)) done.add(currentId);
  const completedStepIds = Array.from(done).slice(0, 100);

  if (targetIndex >= mod.steps.length) {
    for (const step of mod.steps) {
      if (!completedStepIds.includes(step.id) && completedStepIds.length < 100) {
        completedStepIds.push(step.id);
      }
    }
    return { kind: "completed", stepIndex: mod.steps.length - 1, completedStepIds, completed: true };
  }
  return { kind: "ok", stepIndex: clampedTarget, completedStepIds, completed: false };
}

export function isEditableKeyTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const el = target as Element;
  return Boolean(
    el.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='textbox'], .monaco-editor"
    )
  );
}

/**
 * Decides whether a global keydown advances, goes back, or exits the tour.
 * Never hijacks typing inside inputs/textareas/contenteditable or modifier chords.
 */
export function resolveTourKeyboardAction(
  event: Pick<KeyboardEvent, "key"> &
    Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">> & {
      target: EventTarget | null;
    },
  options: { insidePopover: boolean; insideModal?: boolean; workspaceInteractive?: boolean }
): "exit" | "next" | "prev" | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (isEditableKeyTarget(event.target)) return null;
  if (options.insideModal && !options.insidePopover) return null;
  if (event.key === "Escape") {
    return "exit";
  }
  if (options.workspaceInteractive && !options.insidePopover) return null;
  if (event.key === "ArrowLeft") return "prev";
  if (event.key === "ArrowRight") return "next";
  if (event.key === "Enter" && options.insidePopover) {
    const tag = (event.target as Element | null)?.tagName?.toUpperCase();
    // Let focused interactive controls inside the popover activate natively.
    if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A") return null;
    return "next";
  }
  return null;
}

export function targetNeedsNavigation(
  target: OnboardingGuideTarget,
  state: {
    showSettings: boolean;
    settingsTab: string;
    workspaceView: string;
  }
): boolean {
  if (target.kind === "settings") {
    return !state.showSettings || state.settingsTab !== target.tab;
  }
  if (target.kind === "workspace") {
    return state.showSettings || state.workspaceView !== target.view;
  }
  if (target.kind === "chat" || target.kind === "notification") {
    return state.showSettings || state.workspaceView !== "chat";
  }
  return false;
}

export interface TourUiPreparationPlan {
  closeSettings: boolean;
  showNotifications: boolean;
  workspaceView?: "chat" | "tasks" | "automations" | "skills" | "onboarding";
  settingsTab?: SettingsTab;
  showSidebar: boolean;
  showInspector: boolean;
  inspectorTab?: "git";
  inspectorSubview?: "memory";
  openBrowser: boolean;
  openAutomationsCreate: boolean;
  collapseExpandedPanes: boolean;
}

/**
 * Pure description of UI-only preparation needed to reach a step's anchor safely.
 * Never triggers model calls, form submissions, or data mutations — it only flips
 * view/panel/scope UI state so the target component can mount if its data exists.
 */
export function planTourTargetNavigation(target: OnboardingGuideTarget): TourUiPreparationPlan {
  const base: TourUiPreparationPlan = {
    closeSettings: false,
    showNotifications: false,
    showSidebar: false,
    showInspector: false,
    openBrowser: false,
    openAutomationsCreate: false,
    collapseExpandedPanes: false,
  };

  switch (target.kind) {
    case "settings":
      return {
        ...base,
        settingsTab: target.tab,
      };
    case "notification":
      return {
        ...base,
        closeSettings: true,
        showNotifications: true,
        workspaceView: "chat",
      };
    case "browser":
      return {
        ...base,
        closeSettings: true,
        workspaceView: "chat",
        openBrowser: true,
        collapseExpandedPanes: true,
      };
    case "memory":
      return {
        ...base,
        closeSettings: true,
        workspaceView: "chat",
        showSidebar: true,
        showInspector: true,
        inspectorSubview: "memory",
        collapseExpandedPanes: true,
      };
    case "workspace": {
      const plan: TourUiPreparationPlan = {
        ...base,
        closeSettings: true,
        workspaceView: target.view,
      };
      if (target.view === "automations" && target.anchor === "automations-schedule") {
        plan.openAutomationsCreate = true;
      }
      return plan;
    }
    case "rail":
      return {
        ...base,
        closeSettings: true,
        workspaceView: "chat",
      };
    case "chat": {
      const plan: TourUiPreparationPlan = {
        ...base,
        closeSettings: true,
        workspaceView: "chat",
        collapseExpandedPanes: true,
      };
      if (target.anchor === "chat-session-list" || target.anchor === "sidebar-projects") {
        plan.showSidebar = true;
      }
      if (target.anchor.startsWith("git-panel-")) {
        plan.showSidebar = true;
        plan.showInspector = true;
        plan.inspectorTab = "git";
      }
      return plan;
    }
    default:
      return base;
  }
}

/** Merge debounced guide progress patches locally without dropping prior modules/steps. */
export function mergeGuideStatePatches(
  pending: OnboardingGuideStatePatch,
  patch: OnboardingGuideStatePatch
): OnboardingGuideStatePatch {
  const mergedProgress: NonNullable<OnboardingGuideStatePatch["progress"]> = { ...(pending.progress ?? {}) };
  for (const [modId, entry] of Object.entries(patch.progress ?? {})) {
    if (!entry) continue;
    const previous = mergedProgress[modId];
    mergedProgress[modId] = {
      ...previous,
      ...(entry.lastStepId !== undefined ? { lastStepId: entry.lastStepId } : {}),
      ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
      ...(entry.completedStepIds !== undefined
        ? { completedStepIds: [...new Set([...(previous?.completedStepIds ?? []), ...entry.completedStepIds])].slice(0, 100) }
        : {}),
    };
  }
  return {
    ...pending,
    ...(patch.lastModuleId !== undefined ? { lastModuleId: patch.lastModuleId } : {}),
    ...(Object.keys(mergedProgress).length > 0 ? { progress: mergedProgress } : {}),
  };
}
