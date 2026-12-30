import React from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { i18n, initI18n } from "../i18n/index.js";
import { OnboardingTourOverlay } from "./OnboardingTourOverlay.js";
import { getGuideModuleById, ONBOARDING_GUIDE_MODULES } from "./onboarding-guide-registry.js";
import {
  computeTourPopoverPosition,
  isEditableKeyTarget,
  resolveResumeStepIndex,
  resolveStepAdvance,
  resolveTourKeyboardAction,
  targetNeedsNavigation,
} from "./onboarding-tour-controller.js";
import type { UseOnboardingTourResult } from "./useOnboardingTour.js";

initI18n();

function makeTourMock(overrides: Partial<UseOnboardingTourResult> = {}): UseOnboardingTourResult {
  const mod = getGuideModuleById("tasksAndWorkItems")!;
  return {
    activeModule: mod,
    stepIndex: 0,
    stepCount: mod.steps.length,
    currentStep: mod.steps[0],
    completedStepIds: [],
    isFinished: false,
    showCompletion: false,
    targetMissing: false,
    targetRect: { top: 100, left: 100, width: 200, height: 40, right: 300, bottom: 140 },
    popoverPos: { top: 154, left: 100, placement: "bottom" },
    popoverRef: React.createRef<HTMLDivElement>() as unknown as UseOnboardingTourResult["popoverRef"],
    openModule: vi.fn(),
    closeTour: vi.fn(),
    returnToHub: vi.fn(),
    nextStep: vi.fn(),
    prevStep: vi.fn(),
    goToStep: vi.fn(),
    finishModule: vi.fn(),
    nextRecommendedModule: getGuideModuleById("automations")!,
    startNextModule: vi.fn(),
    ...overrides,
  };
}

describe("onboarding tour controller (pure logic)", () => {
  it("clamps popover inside small viewports and flips placement near bottom/right edges", () => {
    const pop = { width: 360, height: 240 };
    const bottomRight = computeTourPopoverPosition(
      { top: 680, left: 1180, width: 90, height: 30, right: 1270, bottom: 710 },
      pop,
      { width: 1280, height: 720 }
    );
    expect(bottomRight.placement).not.toBe("bottom");
    expect(bottomRight.left + pop.width).toBeLessThanOrEqual(1280 - 12);
    expect(bottomRight.top + pop.height).toBeLessThanOrEqual(720 - 12);
    expect(bottomRight.left).toBeGreaterThanOrEqual(12);

    // Narrow window with very wide English popover
    const narrow = computeTourPopoverPosition(
      null,
      { width: 900, height: 300 },
      { width: 600, height: 400 }
    );
    expect(narrow.left).toBeGreaterThanOrEqual(12);
    expect(narrow.left + Math.min(900, 600 - 24)).toBeLessThanOrEqual(600);
  });

  it("resolves resume step from lastStepId unless module is already completed", () => {
    const mod = getGuideModuleById("automations")!;
    expect(resolveResumeStepIndex(mod, undefined)).toBe(0);
    expect(resolveResumeStepIndex(mod, { lastStepId: "schedule" })).toBe(1);
    expect(resolveResumeStepIndex(mod, { lastStepId: "missing-step" })).toBe(0);
    expect(
      resolveResumeStepIndex(mod, { lastStepId: "schedule", completedAt: "2026-12-30T10:00:00.000Z" })
    ).toBe(0);
  });

  it("advances forward marking current step completed, goes back without erasing, and finishes cleanly", () => {
    const mod = getGuideModuleById("automations")!;
    const fwd = resolveStepAdvance(mod, 0, 1, []);
    expect(fwd).toMatchObject({ kind: "ok", stepIndex: 1, completedStepIds: ["pickTemplate"] });

    const back = resolveStepAdvance(mod, 2, 1, fwd.completedStepIds);
    expect(back.kind).toBe("ok");
    expect(back.completedStepIds).toEqual(["pickTemplate"]);

    const finished = resolveStepAdvance(mod, 2, 3, ["pickTemplate"]);
    expect(finished.kind).toBe("completed");
    expect(finished.completedStepIds).toHaveLength(3);
  });

  it("handles keyboard Esc / arrows / Enter and never hijacks typing in inputs or textareas", () => {
    expect(resolveTourKeyboardAction({ key: "Escape", target: null }, { insidePopover: false })).toBe("exit");
    expect(resolveTourKeyboardAction({ key: "ArrowRight", target: null }, { insidePopover: false })).toBe("next");
    expect(resolveTourKeyboardAction({ key: "ArrowLeft", target: null }, { insidePopover: false })).toBe("prev");

    const inputEl = { tagName: "INPUT", closest: (sel: string) => (sel.includes("input") ? inputEl : null) };
    expect(
      resolveTourKeyboardAction({ key: "ArrowRight", target: inputEl as never }, { insidePopover: false })
    ).toBeNull();
    expect(
      resolveTourKeyboardAction({ key: "Enter", target: inputEl as never }, { insidePopover: true })
    ).toBeNull();
    expect(
      resolveTourKeyboardAction({ key: "Escape", target: inputEl as never }, { insidePopover: false })
    ).toBeNull();
    expect(isEditableKeyTarget(inputEl as never)).toBe(true);

    const modalTarget = {
      tagName: "BUTTON",
      closest: (sel: string) => (sel.includes("aria-modal") ? modalTarget : null),
    };
    expect(
      resolveTourKeyboardAction(
        { key: "Escape", target: modalTarget as never },
        { insidePopover: false, insideModal: true }
      )
    ).toBeNull();
    expect(
      resolveTourKeyboardAction(
        { key: "ArrowRight", target: modalTarget as never },
        { insidePopover: false, insideModal: true }
      )
    ).toBeNull();

    // Modifier chords (Ctrl+Arrow, Alt+Arrow) are not hijacked
    expect(
      resolveTourKeyboardAction(
        { key: "ArrowRight", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, target: null },
        { insidePopover: false }
      )
    ).toBeNull();

    const bodyTarget = { tagName: "DIV", closest: () => null };
    expect(
      resolveTourKeyboardAction({ key: "Enter", target: bodyTarget as never }, { insidePopover: true })
    ).toBe("next");
    expect(
      resolveTourKeyboardAction({ key: "Enter", target: bodyTarget as never }, { insidePopover: false })
    ).toBeNull();
  });

  it("computes whether a target requires workspace or settings tab navigation", () => {
    expect(
      targetNeedsNavigation(
        { kind: "settings", tab: "mcp", anchor: "settings-mcp-servers" },
        { showSettings: true, settingsTab: "runtimes", workspaceView: "chat" }
      )
    ).toBe(true);
    expect(
      targetNeedsNavigation(
        { kind: "workspace", view: "tasks", anchor: "tasks-hub-new" },
        { showSettings: false, settingsTab: "runtimes", workspaceView: "tasks" }
      )
    ).toBe(false);
  });
});

describe("OnboardingTourOverlay component", () => {
  it("renders dialog, controls and zh/en copy without untranslated keys, and declares all P1 anchors in source", async () => {
    const srcRoot = fileURLToPath(new URL("../", import.meta.url));
    const componentsDir = join(srcRoot, "components");
    const sourceFiles = [
      join(srcRoot, "App.tsx"),
      join(componentsDir, "SettingsPage.tsx"),
      join(componentsDir, "McpOAuthSection.tsx"),
      join(componentsDir, "WorkItemsPanel.tsx"),
      join(componentsDir, "AutomationsPanel.tsx"),
      join(componentsDir, "SkillsPage.tsx"),
      join(componentsDir, "TasksHubView.tsx"),
    ];
    const combined = sourceFiles
      .map((f) => readFileSync(f, "utf8"))
      .join("\n");
    for (const modId of ["enginesAndBots", "tasksAndWorkItems", "automations", "skillsAndMcp"]) {
      const mod = getGuideModuleById(modId)!;
      for (const step of mod.steps) {
        expect(combined).toContain(`data-onboarding-anchor="${step.target.anchor}"`);
      }
    }
    // Every registered anchor string is non-empty and kebab-case stable.
    for (const mod of ONBOARDING_GUIDE_MODULES) {
      for (const step of mod.steps) {
        expect(step.target.anchor).toMatch(/^[a-z0-9-]+$/);
      }
    }

    await i18n.changeLanguage("zh-CN");
    const zh = renderToStaticMarkup(<OnboardingTourOverlay tour={makeTourMock()} />);
    expect(zh).toContain('role="dialog"');
    expect(zh).toContain('aria-modal="false"');
    expect(zh).toContain("步骤 1 / 3");
    expect(zh).toContain("步骤目录");
    expect(zh).toContain("全部模块");
    expect(zh).toContain("退出引导");
    expect(zh).toContain("上一步");
    expect(zh).toContain("下一步");
    expect(zh).not.toContain("onboarding:tour.");

    await i18n.changeLanguage("en-US");
    const en = renderToStaticMarkup(
      <OnboardingTourOverlay tour={makeTourMock({ stepIndex: 2, currentStep: getGuideModuleById("tasksAndWorkItems")!.steps[2] })} />
    );
    expect(en).toContain("Step 3 of 3");
    expect(en).toContain("Exit tour");
    expect(en).toContain("Finish tour");
    expect(en).not.toContain("onboarding:tour.");
    await i18n.changeLanguage("zh-CN");
  });

  it("renders non-blocking fallback notice when target is missing and completion feedback when finished", () => {
    const fallback = renderToStaticMarkup(
      <OnboardingTourOverlay tour={makeTourMock({ targetMissing: true, targetRect: null })} />
    );
    expect(fallback).toContain('data-target-missing="true"');
    expect(fallback).toContain("onboarding-tour-fallback");
    expect(fallback).toContain("当前页面暂未显示该区域");
    expect(fallback).toContain("跳过此步");

    const complete = renderToStaticMarkup(
      <OnboardingTourOverlay tour={makeTourMock({ showCompletion: true, currentStep: null })} />
    );
    expect(complete).toContain("模块已完成");
    expect(complete).toContain("下一个推荐模块");
    expect(complete).toContain("返回引导中心");
  });
});
