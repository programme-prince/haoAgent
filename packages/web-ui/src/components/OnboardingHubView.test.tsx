import React from "react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n, initI18n } from "../i18n/index.js";
import { OnboardingHubView } from "./OnboardingHubView.js";
import {
  ONBOARDING_GUIDE_CATEGORIES,
  ONBOARDING_GUIDE_MODULES,
  countUncompletedGuideModules,
  getGuideModuleById,
  getGuideModuleStatus,
  getGuideModulesByCategory,
  isQuickStartCompleted,
  shouldShowGuideRailDot,
} from "./onboarding-guide-registry.js";

initI18n();

function lookupResource(locale: string, key: string): string | undefined {
  const ns = key.startsWith("onboarding:") ? "onboarding" : "onboarding";
  const stripped = key.startsWith(`${ns}:`) ? key.slice(ns.length + 1) : key;
  return i18n.getResource(locale, ns, stripped);
}

describe("OnboardingHubView (P0)", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh-CN");
  });

  it("registers all 10 modules with unique IDs and complete zh/en translations", () => {
    expect(ONBOARDING_GUIDE_MODULES).toHaveLength(10);
    const ids = new Set(ONBOARDING_GUIDE_MODULES.map((m) => m.id));
    expect(ids.size).toBe(10);

    expect(getGuideModuleById("quickStart")?.runner).toBe("wizard");
    expect(getGuideModuleById("quickStart")?.category).toBe("start");
    for (const mod of ONBOARDING_GUIDE_MODULES) {
      if (mod.id !== "quickStart") expect(mod.runner).toBe("tour");
      expect(mod.steps.length).toBeGreaterThan(0);
      expect(ONBOARDING_GUIDE_CATEGORIES).toContain(mod.category);
      expect(mod.estimatedMinutes).toBeGreaterThan(0);

      for (const loc of ["zh-CN", "en-US"]) {
        expect(lookupResource(loc, mod.titleKey)).toBeTruthy();
        expect(lookupResource(loc, mod.descriptionKey)).toBeTruthy();
        for (const step of mod.steps) {
          expect(lookupResource(loc, step.titleKey)).toBeTruthy();
          expect(lookupResource(loc, step.bodyKey)).toBeTruthy();
          expect(step.target.anchor).toBeTruthy();
        }
      }
    }
  });

  it("supports lookup and category filtering without layout changes", () => {
    expect(getGuideModuleById("automations")?.titleKey).toContain("automations");
    expect(getGuideModuleById("missing-module")).toBeUndefined();
    expect(getGuideModulesByCategory("all")).toHaveLength(10);
    expect(getGuideModulesByCategory()).toHaveLength(10);
    const workspaceOnly = getGuideModulesByCategory("workspace");
    expect(workspaceOnly.length).toBeGreaterThan(0);
    expect(workspaceOnly.every((m) => m.category === "workspace")).toBe(true);
  });

  it("computes completed, in-progress, and not-started statuses and remaining counts", () => {
    const settings = {
      onboardingCompletedAt: "2026-12-30T10:00:00.000Z",
      onboarding: {
        version: 2,
        guide: {
          lastModuleId: "teamCollaboration",
          progress: {
            teamCollaboration: { lastStepId: "dispatchCapsule" },
          },
        },
      },
    };
    const quickStart = getGuideModuleById("quickStart")!;
    const team = getGuideModuleById("teamCollaboration")!;
    const auto = getGuideModuleById("automations")!;

    expect(getGuideModuleStatus(quickStart, settings.onboarding.guide, settings)).toBe("completed");
    expect(getGuideModuleStatus(team, settings.onboarding.guide, settings)).toBe("inProgress");
    expect(getGuideModuleStatus(auto, settings.onboarding.guide, settings)).toBe("notStarted");
    expect(countUncompletedGuideModules(settings.onboarding.guide, settings)).toBe(9);
    expect(
      isQuickStartCompleted({ onboarding: { guide: { progress: { quickStart: { completedAt: "2026-12-30T10:00:00Z" } } } } })
    ).toBe(true);
  });

  it("shows Rail dot only for fresh installs that have not completed quick start", () => {
    expect(shouldShowGuideRailDot({ onboardingDismissed: false })).toBe(true);
    expect(shouldShowGuideRailDot({ onboardingDismissed: true })).toBe(false);
    expect(
      shouldShowGuideRailDot({ onboardingDismissed: false, onboardingCompletedAt: "2026-12-30T10:00:00Z" })
    ).toBe(false);
  });

  it("renders 10 cards and displays completed / continue / not-started badges", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      <OnboardingHubView
        settings={{
          onboardingCompletedAt: "2026-12-30T10:00:00.000Z",
          onboarding: {
            guide: {
              progress: { teamCollaboration: { lastStepId: "dispatchCapsule" } },
            },
          },
        }}
        onClose={() => {}}
        onStartQuickStart={() => {}}
        onOpenTourModule={() => {}}
      />
    );
    const cardMatches = html.match(/data-module-id="/g) ?? [];
    expect(cardMatches).toHaveLength(10);
    expect(html).toContain('data-status="completed"');
    expect(html).toContain('data-status="inProgress"');
    expect(html).toContain('data-status="notStarted"');
    expect(html).toContain("已完成");
    expect(html).toContain("继续学习");
    expect(html).toContain("快速上手（剧场演示）");
    expect(html).not.toContain("onboarding:hub.");
  });

  it("renders English labels cleanly without untranslated keys", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      <OnboardingHubView
        settings={{}}
        onClose={vi.fn()}
        onStartQuickStart={vi.fn()}
        onOpenTourModule={vi.fn()}
      />
    );
    expect(html).toContain("Onboarding Guide");
    expect(html).toContain("Multi-Bot Collaboration");
    expect(html).toContain("Restart quick start");
    expect(html).not.toContain("onboarding:hub.");
    // Fresh user: quickStart is not completed so banner recommends it, and all cards are notStarted.
    expect(html.match(/data-status="notStarted"/g)).toHaveLength(10);
  });

  it("flushes pending guide progress when the workspace closes or the app unmounts", () => {
    const appSource = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "App.tsx"), "utf8")
      .replaceAll("\r\n", "\n");
    expect(appSource).toContain("return () => flushGuideProgressPatch();");
    expect(appSource).toContain('if (workspaceView !== "onboarding") flushGuideProgressPatch();');
    expect(appSource).toContain("flushGuideProgressPatch();\n                setWorkspaceView(\"chat\");");
  });
});
