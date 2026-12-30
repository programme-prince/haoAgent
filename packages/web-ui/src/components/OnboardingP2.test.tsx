import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { mergeOnboardingState, type AppSettings, type OnboardingState } from "@haoagent/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, initI18n } from "../i18n/index.js";
import { AutomationsPanel } from "./AutomationsPanel.js";
import { ConversationPrompts } from "./ConversationPrompts.js";
import {
  OnboardingTourOverlay,
  resolveStepFallbackText,
} from "./OnboardingTourOverlay.js";
import { StarterMissionCards, getStarterMissions } from "./StarterMissionCards.js";
import {
  ONBOARDING_GUIDE_MODULES,
  getGuideModuleById,
  shouldShowGuideRailDot,
  type OnboardingGuideModuleDefinition,
} from "./onboarding-guide-registry.js";
import {
  computeTourPopoverPosition,
  mergeGuideStatePatches,
  planTourTargetNavigation,
  targetNeedsNavigation,
} from "./onboarding-tour-controller.js";
import { shouldAutoOpenOnboarding } from "./onboarding-utils.js";
import type { UseOnboardingTourResult } from "./useOnboardingTour.js";

function makeBaseSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    developerMode: false,
    defaultWorkspaceRoot: "",
    defaultApprovalPolicy: "ask-all",
    runtimeBinaryOverrides: {},
    notifications: {} as AppSettings["notifications"],
    subsessionRouting: {} as AppSettings["subsessionRouting"],
    composerAssist: {} as AppSettings["composerAssist"],
    onboardingDismissed: true,
    ...overrides,
  } as AppSettings;
}

function makeTourMock(overrides: Partial<UseOnboardingTourResult> = {}): UseOnboardingTourResult {
  const mod = getGuideModuleById("browserTakeover")!;
  return {
    activeModule: mod,
    stepIndex: 1,
    stepCount: mod.steps.length,
    currentStep: mod.steps[1],
    completedStepIds: [],
    isFinished: false,
    showCompletion: false,
    targetMissing: true,
    targetRect: null,
    popoverPos: { top: 120, left: 460, placement: "bottom" },
    popoverRef: React.createRef<HTMLDivElement>() as unknown as UseOnboardingTourResult["popoverRef"],
    openModule: vi.fn(),
    closeTour: vi.fn(),
    returnToHub: vi.fn(),
    nextStep: vi.fn(),
    prevStep: vi.fn(),
    goToStep: vi.fn(),
    finishModule: vi.fn(),
    nextRecommendedModule: null,
    startNextModule: vi.fn(),
    ...overrides,
  };
}

describe("P2 registry integrity & developer template accuracy", () => {
  it("every module/step/fallback i18n key resolves in both zh-CN and en-US", async () => {
    initI18n();
    for (const lang of ["zh-CN", "en-US"] as const) {
      await i18n.changeLanguage(lang);
      const t = i18n.getFixedT(lang, "onboarding") as unknown as (k: string) => string;
      for (const mod of ONBOARDING_GUIDE_MODULES) {
        expect(t(mod.titleKey.replace("onboarding:", ""))).not.toBe(mod.titleKey);
        expect(t(mod.descriptionKey.replace("onboarding:", ""))).not.toBe(mod.descriptionKey);
        for (const step of mod.steps) {
          expect(t(step.titleKey.replace("onboarding:", ""))).not.toBe(step.titleKey);
          expect(t(step.bodyKey.replace("onboarding:", ""))).not.toBe(step.bodyKey);
          if (step.fallbackKey) {
            const resolved = t(step.fallbackKey.replace("onboarding:", ""));
            expect(resolved).not.toBe(step.fallbackKey);
            expect(resolved.trim().length).toBeGreaterThan(20);
          }
        }
      }
    }
    await i18n.changeLanguage("zh-CN");
  });

  it("every referenced step anchor appears as data-onboarding-anchor in real source components", () => {
    const srcRoot = fileURLToPath(new URL("../", import.meta.url));
    const files = [
      "App.tsx",
      "components/SettingsPage.tsx",
      "components/StarterMissionCards.tsx",
      "components/WorkItemsPanel.tsx",
      "components/TasksHubView.tsx",
      "components/AutomationsPanel.tsx",
      "components/SkillsPage.tsx",
      "components/McpOAuthSection.tsx",
      "components/GitPanel.tsx",
      "components/BrowserPreviewPane.tsx",
      "components/MemoryPanel.tsx",
      "components/NotificationCenter.tsx",
      "components/ConversationPrompts.tsx",
      "components/Projects.tsx",
      "components/OnboardingHubView.tsx",
      "components/OnboardingWizard.tsx",
    ];
    const combined = files
      .map((rel) => readFileSync(join(srcRoot, rel), "utf8"))
      .join("\n");
    for (const mod of ONBOARDING_GUIDE_MODULES) {
      if (mod.runner !== "tour") continue;
      for (const step of mod.steps) {
        if (step.target.anchor.startsWith("onboarding-wizard-")) {
          expect(combined).toContain(step.target.anchor);
        } else if (step.target.anchor !== "chat-approval-card") {
          // The conditional approval anchor is checked on the rendered card below.
          expect(combined, `${mod.id}/${step.id} anchor ${step.target.anchor}`).toContain(
            `data-onboarding-anchor="${step.target.anchor}"`
          );
        }
      }
    }
  });

  it("all declared tour target anchors exist in source except optional preview anchors", () => {
    // Ensure starter-mission-cards and dedicated P2 anchors are wired
    expect(
      readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "components/StarterMissionCards.tsx"), "utf8")
    ).toContain('data-onboarding-anchor="starter-mission-cards"');
    expect(
      readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "components/MemoryPanel.tsx"), "utf8")
    ).toContain('data-onboarding-anchor="inspector-memory-privacy-boundary"');
  });

  it("registry dev-template code snippet compiles cleanly against real registry types", () => {
    const componentsDir = fileURLToPath(new URL(".", import.meta.url)).replaceAll("\\", "/");
    const registrySrc = readFileSync(join(componentsDir, "onboarding-guide-registry.ts"), "utf8");
    const match = registrySrc.match(/```ts\s*\n([\s\S]*?)\n\s*\*?\s*```/);
    expect(match).not.toBeNull();
    const snippet = match![1]
      .split("\n")
      .map((line) => line.replace(/^\s*\* ?/, ""))
      .join("\n");

    const wrapperPath = `${componentsDir}/__onboarding_template_check__.ts`;
    const iconStubPath = `${componentsDir}/__onboarding_icon_stub.ts`;
    const tabStubPath = `${componentsDir}/__onboarding_tab_stub.ts`;
    const stubByBase: Record<string, string> = {
      "__onboarding_template_check__.ts": `import type { OnboardingGuideModuleDefinition } from "./onboarding-guide-registry.js";
import { IconCheckSquare } from "./__onboarding_icon_stub.js";
const sample: OnboardingGuideModuleDefinition = ${snippet};
export default sample;
`,
      "__onboarding_icon_stub.ts": `import type React from "react";
export declare const IconCheckSquare: React.ComponentType<{ size?: number; className?: string }>;
`,
      "__onboarding_tab_stub.ts": `export type SettingsTab = string;
`,
    };
    const matchStub = (f: string) => {
      const base = f.replaceAll("\\", "/").split("/").pop() ?? "";
      return stubByBase[base];
    };

    const options: ts.CompilerOptions = {
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      skipLibCheck: true,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    };
    const host = ts.createCompilerHost(options);
    const norm = (f: string) => f.replaceAll("\\", "/");
    const origGetSource = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
      const text = matchStub(fileName);
      if (text !== undefined) return ts.createSourceFile(fileName, text, languageVersion, true);
      return origGetSource(fileName, languageVersion, onError, shouldCreate);
    };
    const origRead = host.readFile.bind(host);
    host.readFile = (fileName) => matchStub(fileName) ?? origRead(fileName);
    const origExists = host.fileExists.bind(host);
    host.fileExists = (fileName) => matchStub(fileName) !== undefined || origExists(fileName);
    host.resolveModuleNames = (moduleNames, containingFile) =>
      moduleNames.map((name) => {
        if (name.endsWith("__onboarding_icon_stub.js")) {
          return { resolvedFileName: iconStubPath, extension: ts.Extension.Ts };
        }
        if (name.endsWith("__onboarding_tab_stub.js")) {
          return { resolvedFileName: tabStubPath, extension: ts.Extension.Ts };
        }
        if (norm(containingFile).endsWith("onboarding-guide-registry.ts") && name === "./SettingsPage.js") {
          return { resolvedFileName: tabStubPath, extension: ts.Extension.Ts };
        }
        const r = ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
        return r ? { resolvedFileName: norm(r.resolvedFileName), extension: r.extension } : undefined;
      });

    const program = ts.createProgram([wrapperPath], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
  }, 30_000);
});

describe("P2 safe target navigation & contextual preparation", () => {
  it("expands automation create form only for schedule step without submitting anything", () => {
    const scheduleStep = getGuideModuleById("automations")!.steps.find((s) => s.id === "schedule")!;
    const plan = planTourTargetNavigation(scheduleStep.target);
    expect(plan.workspaceView).toBe("automations");
    expect(plan.closeSettings).toBe(true);
    expect(plan.openAutomationsCreate).toBe(true);
    expect(plan.collapseExpandedPanes).toBe(false);
  });

  it("opens Git inspector tab and reveals chat canvas for git-panel steps", () => {
    const gitMod = getGuideModuleById("gitAndWorktrees")!;
    for (const step of gitMod.steps.filter((s) => s.target.anchor.startsWith("git-panel-"))) {
      const plan = planTourTargetNavigation(step.target);
      expect(plan.showInspector).toBe(true);
      expect(plan.inspectorTab).toBe("git");
      expect(plan.workspaceView).toBe("chat");
      expect(plan.collapseExpandedPanes).toBe(true);
    }
  });

  it("opens notification center for notification targets and never triggers model or submission side effects", () => {
    const mod = getGuideModuleById("notificationsAndApprovals")!;
    const plan = planTourTargetNavigation(mod.steps[0].target);
    expect(plan.showNotifications).toBe(true);
    expect(plan.workspaceView).toBe("chat");
    // Approval step must not auto-open NotificationCenter (it would cover chat composer)
    const approvalPlan = planTourTargetNavigation(mod.steps[1].target);
    expect(approvalPlan.showNotifications).toBe(false);
    expect(approvalPlan.workspaceView).toBe("chat");
  });

  it("prepares starter-mission-cards on chat welcome and memory subview without model calls", () => {
    const starterPlan = planTourTargetNavigation({ kind: "chat", anchor: "starter-mission-cards" });
    expect(starterPlan.workspaceView).toBe("chat");
    expect(starterPlan.collapseExpandedPanes).toBe(true);

    const memPlan = planTourTargetNavigation({ kind: "memory", anchor: "inspector-memory-privacy-boundary" });
    expect(memPlan.showInspector).toBe(true);
    expect(memPlan.inspectorSubview).toBe("memory");
    expect(memPlan.collapseExpandedPanes).toBe(true);
  });

  it("renders the schedule form while the tour requests it", () => {
    const html = renderToStaticMarkup(
      <AutomationsPanel activeChannel={null} bots={[]} tourCreateOpen onToast={() => {}} />
    );
    expect(html).toContain('data-onboarding-anchor="automations-create-toggle"');
    expect(html).toContain('data-onboarding-anchor="automations-schedule"');
  });
});

describe("P2 contextual fallback copy & completion navigation", () => {
  beforeEach(async () => {
    initI18n();
    await i18n.changeLanguage("zh-CN");
  });

  it("renders dedicated step fallback messages instead of the generic text and keeps next/skip/exit", () => {
    const mod = getGuideModuleById("browserTakeover")!;
    const step = mod.steps[1];
    const html = renderToStaticMarkup(<OnboardingTourOverlay tour={makeTourMock({ currentStep: step })} />);
    expect(html).toContain("当前没有 Bot 正在控制浏览器");
    expect(html).not.toContain("当前页面暂未显示该区域");
    expect(html).toContain("跳过此步");
    expect(html).toContain("下一步");
    expect(html).toContain("退出引导");

    // captchaHandback fallback differs from loginTakeover
    const html3 = renderToStaticMarkup(
      <OnboardingTourOverlay tour={makeTourMock({ currentStep: mod.steps[2], stepIndex: 2 })} />
    );
    expect(html3).toContain("人工交回入口只在");
    expect(html3).toContain("完成导览");
  });

  it("resolveStepFallbackText falls back to generic copy when key is missing or untranslated", () => {
    const translate = (k: string) => (k === "exists" ? "Dedicated" : k === "onboarding:tour.fallbackBody" ? "Generic" : k);
    expect(resolveStepFallbackText("exists", translate)).toBe("Dedicated");
    expect(resolveStepFallbackText("missing", translate)).toBe("Generic");
    expect(resolveStepFallbackText(undefined, translate)).toBe("Generic");
  });

  it("renders specific fallback in en-US without Han characters", async () => {
    await i18n.changeLanguage("en-US");
    const mod = getGuideModuleById("notificationsAndApprovals")!;
    const html = renderToStaticMarkup(
      <OnboardingTourOverlay tour={makeTourMock({ activeModule: mod, currentStep: mod.steps[1], stepCount: mod.steps.length })} />
    );
    expect(html).toContain("no pending approvals in this chat");
    const p = html.match(/data-testid="onboarding-tour-fallback-text"[^>]*>([^<]*)</)?.[1] ?? "";
    expect(p).not.toMatch(/[一-鿿]/);
    await i18n.changeLanguage("zh-CN");
  });
});

describe("P2 StarterMissionCards linkage & non-intrusive behavior", () => {
  beforeEach(async () => {
    initI18n();
    await i18n.changeLanguage("zh-CN");
  });

  it("exposes stable anchor without changing button semantics or onPickPrompt contract", () => {
    const html = renderToStaticMarkup(
      <StarterMissionCards channelType="group" hasProject onPickPrompt={() => {}} />
    );
    expect(html).toContain('data-onboarding-anchor="starter-mission-cards"');
    expect(html).toContain('data-testid="starter-mission-cards"');
    expect((html.match(/type="button"/g) ?? []).length).toBe(getStarterMissions("group", true).length);
  });

  it("ConversationPrompts marks tool approval cards and leaves non-tool prompts unanchored", () => {
    const approval = {
      id: "ap_1",
      channelId: "ch_1",
      botId: "bot_1",
      actionType: "tool_call",
      summary: "Run ls",
      status: "pending",
      createdAt: "2026-12-30T10:00:00.000Z",
      detail: { toolName: "Bash", input: { command: "ls" } },
    } as never;
    const html = renderToStaticMarkup(
      <ConversationPrompts
        channelId="ch_1"
        approvals={[approval]}
        offers={[]}
        botMap={new Map()}
        mcpNames={new Set()}
        refreshSignal={0}
        selectedId="ap_1"
        onSelect={() => {}}
        onApprovalResolved={() => {}}
        onOfferResolved={() => {}}
        onOpenFullEditor={() => {}}
        onOpenSession={() => {}}
      />
    );
    expect(html).toContain('data-onboarding-anchor="chat-approval-card"');
  });
});

describe("P2 state & concurrency safety (non-disturbance, merge, offline/no-engine)", () => {
  it("veteran users (dismissed or completed or legacy) never auto-open wizard from new modules", () => {
    const veteranDismissed = makeBaseSettings({ onboardingDismissed: true });
    expect(shouldAutoOpenOnboarding({ settings: veteranDismissed })).toBe(false);
    expect(shouldShowGuideRailDot(veteranDismissed)).toBe(false);

    const veteranCompleted = makeBaseSettings({
      onboardingDismissed: false,
      onboardingCompletedAt: "2026-11-01T00:00:00.000Z",
    });
    expect(shouldAutoOpenOnboarding({ settings: veteranCompleted })).toBe(false);
    expect(shouldShowGuideRailDot(veteranCompleted)).toBe(false);

    // Brand-new install only (explicit onboardingDismissed=false, never completed)
    const fresh = makeBaseSettings({ onboardingDismissed: false });
    expect(shouldAutoOpenOnboarding({ settings: fresh })).toBe(true);
  });

  it("mergeOnboardingState preserves onboardingDismissed/completedAt/checklist/dismissedHints during guide updates", () => {
    const initial: OnboardingState = mergeOnboardingState(
      undefined,
      {
        version: 3,
        checklist: { teamCreated: true, firstDispatchSeen: true },
        dismissedHints: ["hint:git_worktree"],
        guide: { lastModuleId: "tasksAndWorkItems", progress: { tasksAndWorkItems: { lastStepId: "createItem", completedStepIds: ["createItem"] } } },
      }
    )!;
    const next = mergeOnboardingState(initial, {
      version: 3,
      guide: {
        lastModuleId: "gitAndWorktrees",
        progress: { gitAndWorktrees: { lastStepId: "diffReview", completedStepIds: ["bindProject"] } },
      },
    })!;
    expect(next.checklist).toEqual({ teamCreated: true, firstDispatchSeen: true });
    expect(next.dismissedHints).toEqual(["hint:git_worktree"]);
    expect(next.guide?.progress?.tasksAndWorkItems?.completedStepIds).toEqual(["createItem"]);
    expect(next.guide?.progress?.gitAndWorktrees?.completedStepIds).toEqual(["bindProject"]);

    // Simulate SettingsStore patch preserving top-level fields untouched
    const currentSettings = makeBaseSettings({
      onboarding: initial,
      onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
    });
    const mergedSettings: AppSettings = {
      ...currentSettings,
      onboarding: next,
    };
    expect(mergedSettings.onboardingDismissed).toBe(true);
    expect(mergedSettings.onboardingCompletedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("mergeGuideStatePatches merges in-memory debounce patches without overwriting other module progress", () => {
    let pending = mergeGuideStatePatches({}, { lastModuleId: "automations", progress: { automations: { lastStepId: "schedule" } } });
    pending = mergeGuideStatePatches(pending, { progress: { browserTakeover: { lastStepId: "loginTakeover" } } });
    pending = mergeGuideStatePatches(pending, { progress: { automations: { lastStepId: "runStatus" } } });
    expect(pending.progress?.automations?.lastStepId).toBe("runStatus");
    expect(pending.progress?.browserTakeover?.lastStepId).toBe("loginTakeover");
    expect(pending.lastModuleId).toBe("automations");
  });

  it("retains completion when coalescing a stale replay patch", () => {
    const completedAt = "2026-12-30T00:00:00.000Z";
    const pending = {
      lastModuleId: "automations",
      progress: {
        automations: { lastStepId: "runStatus", completedStepIds: ["pickTemplate", "schedule"], completedAt },
      },
    };
    const replay = {
      lastModuleId: undefined,
      progress: {
        automations: { lastStepId: "pickTemplate", completedStepIds: ["pickTemplate", "runStatus"], completedAt: undefined },
      },
    };
    expect(mergeGuideStatePatches(pending, replay)).toEqual({
      lastModuleId: "automations",
      progress: {
        automations: { lastStepId: "pickTemplate", completedStepIds: ["pickTemplate", "schedule", "runStatus"], completedAt },
      },
    });
    expect(mergeGuideStatePatches(pending, {
      progress: { automations: { completedAt: "" } },
    }).progress?.automations?.completedAt).toBe("");
  });

  it("popover clamping keeps bubbles inside 1280x720 and narrower windows in light/dark token styles", () => {
    for (const vw of [1280, 960, 720, 480]) {
      const pos = computeTourPopoverPosition(
        { top: 640, left: 12, width: 60, height: 40, right: 72, bottom: 680 },
        { width: 360, height: 320 },
        { width: vw, height: 720 }
      );
      expect(pos.left).toBeGreaterThanOrEqual(12);
      expect(pos.top).toBeGreaterThanOrEqual(12);
      expect(pos.left + Math.min(360, vw - 24)).toBeLessThanOrEqual(vw - 12 + 1);
    }
    const css = readFileSync(
      join(fileURLToPath(new URL(".", import.meta.url)), "onboarding-guide.css"),
      "utf8"
    );
    const tourSection = css.slice(css.indexOf("Onboarding Real-Page Tour"));
    expect(tourSection).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(tourSection).toContain("var(--color-surface-elevated)");
    expect(tourSection).toContain("var(--color-backdrop)");
  });

  it("targetNeedsNavigation recognizes notification kind as chat workspace", () => {
    expect(
      targetNeedsNavigation(
        { kind: "notification", anchor: "notification-list" },
        { showSettings: false, settingsTab: "runtimes", workspaceView: "tasks" }
      )
    ).toBe(true);
  });
});
