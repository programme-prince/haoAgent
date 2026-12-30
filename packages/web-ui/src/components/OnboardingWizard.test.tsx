import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cloneDefaultComposerAssist,
  cloneDefaultNotificationPreferences,
  cloneDefaultSubsessionRouting,
  type AppSettings,
  type BotConfig,
  type ChannelRecord,
  type RuntimeHealthInfo,
} from "@haoagent/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, initI18n } from "../i18n/index.js";
import type { CliUpdatesController } from "../use-cli-updates.js";
import { OnboardingShowcase } from "./OnboardingShowcase.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import { getStarterMissions, StarterMissionCards } from "./StarterMissionCards.js";
import {
  CC_SWITCH_GITHUB_URL,
  CC_SWITCH_URL,
  MAGPIE_GITHUB_URL,
  MAGPIE_URL,
  ONBOARDING_STEPS,
  TEAM_TEMPLATE_IDS,
  buildTeamSetupPlan,
  getEngineStepState,
  isAllowedOnboardingExternalUrl,
  pickRecommendedOnboardingModel,
  pickRecommendedOnboardingRuntime,
  shouldAutoOpenOnboarding,
  toOnboardingBotSlug,
  toUniqueGroupName,
  type TeamSetupTemplateLabels,
} from "./onboarding-utils.js";

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    developerMode: false,
    defaultWorkspaceRoot: "",
    defaultApprovalPolicy: "ask-all",
    runtimeBinaryOverrides: {},
    notifications: cloneDefaultNotificationPreferences(),
    subsessionRouting: cloneDefaultSubsessionRouting(),
    composerAssist: cloneDefaultComposerAssist(),
    onboardingDismissed: false,
    ...overrides,
  };
}

function makeCliUpdates(overrides: Partial<CliUpdatesController> = {}): CliUpdatesController {
  return {
    updatable: [],
    busyRuntime: null,
    updatingAll: false,
    isBusy: false,
    rowStates: {},
    actionLogs: {},
    runInstallOrUpdate: vi.fn(async () => true),
    updateAll: vi.fn(async () => true),
    beginLogin: vi.fn(() => true),
    endLogin: vi.fn(),
    dismissRowState: vi.fn(),
    setActionLogVisible: vi.fn(),
    ...overrides,
  };
}

function makeBot(id: string, name: string): BotConfig {
  return {
    id,
    name,
    avatar: "cat",
    role: "helper",
    persona: "",
    personaPath: "",
    memoryPath: "",
    isMaster: true,
    runtimeType: "opencode",
    runtimeConfig: {},
    workspaceRoot: "",
    approvalPolicy: "ask-all",
    extraMcpServers: [],
    enabled: true,
    createdAt: "",
    updatedAt: "",
  };
}

const sampleRuntimesNeedsConfig: RuntimeHealthInfo[] = [
  {
    type: "opencode",
    available: false,
    canInstall: true,
    installCommand: "npm i -g @opencode/cli",
    authStatus: "free",
    models: [
      { id: "opencode/big-model", label: "Big Model" },
      { id: "opencode/gpt-free", label: "GPT Free", description: "Built-in free model" },
    ],
  },
  {
    type: "claude-sdk",
    available: true,
    version: "2.1.0",
    authStatus: "unauthenticated",
    canInstall: true,
  },
  {
    type: "codex-app",
    available: false,
    canInstall: true,
    installCommand: "npm i -g @openai/codex",
    authStatus: "unknown",
  },
];

const sampleRuntimesReadyMix: RuntimeHealthInfo[] = [
  {
    type: "opencode",
    available: true,
    version: "1.0.0",
    authStatus: "free",
    models: [{ id: "opencode/gpt-free", label: "GPT Free", description: "free" }],
  },
  {
    type: "claude-sdk",
    available: true,
    version: "2.1.0",
    authStatus: "authenticated",
    models: [{ id: "claude-sonnet", label: "Claude Sonnet" }],
  },
  {
    type: "codex-app",
    available: true,
    version: "0.9.0",
    authStatus: "authenticated",
    models: [{ id: "gpt-codex", label: "Codex" }],
  },
];

const sampleRuntimesNone: RuntimeHealthInfo[] = sampleRuntimesNeedsConfig.map((rt) => ({
  ...rt,
  available: false,
}));

const sampleTemplateLabels: TeamSetupTemplateLabels = {
  groupName: "Engineering Squad",
  bots: [
    { slugHint: "lead", avatar: "owl", name: "Coordinator", role: "Lead", persona: "Coordinate" },
    { slugHint: "frontend", avatar: "fox", name: "Frontend", role: "UI", persona: "Build UI" },
    { slugHint: "backend", avatar: "panda", name: "Backend", role: "API", persona: "Build API" },
  ],
};

const emptyBots: BotConfig[] = [];

describe("onboarding utilities", () => {
  it("exposes verified CC Switch and Magpie URLs with strict allowlist", () => {
    expect(CC_SWITCH_URL).toBe("https://ccswitch.io");
    expect(CC_SWITCH_GITHUB_URL).toBe("https://github.com/farion1231/cc-switch");
    expect(MAGPIE_URL).toBe("https://usemagpie.ai");
    expect(MAGPIE_GITHUB_URL).toBe("https://github.com/yetone/magpie");

    expect(isAllowedOnboardingExternalUrl(CC_SWITCH_URL)).toBe(true);
    expect(isAllowedOnboardingExternalUrl(MAGPIE_URL)).toBe(true);
    expect(isAllowedOnboardingExternalUrl("http://ccswitch.io")).toBe(false);
    expect(isAllowedOnboardingExternalUrl("https://evil.example/ccswitch.io")).toBe(false);
    expect(isAllowedOnboardingExternalUrl("javascript:alert(1)")).toBe(false);
  });

  it("uses the 3-step studio flow and 4 starter team templates", () => {
    expect(ONBOARDING_STEPS).toEqual(["showcase", "engines", "teamSetup"]);
    expect(TEAM_TEMPLATE_IDS).toEqual([
      "devSquad",
      "researchSquad",
      "multiEngineSquad",
      "soloAssistant",
    ]);
  });

  it("controls auto-open timing based on persisted settings and guards", () => {
    expect(shouldAutoOpenOnboarding({ settings: undefined })).toBe(false);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings({ onboardingDismissed: undefined }),
      })
    ).toBe(false);
    expect(shouldAutoOpenOnboarding({ settings: makeSettings() })).toBe(true);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings({ onboardingCompletedAt: "2026-12-30T06:00:00.000Z" }),
      })
    ).toBe(false);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings({ onboardingDismissed: true }),
      })
    ).toBe(false);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings(),
        startupOverlayActive: true,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings(),
        isChildWindow: true,
      })
    ).toBe(false);
    expect(
      shouldAutoOpenOnboarding({
        settings: makeSettings(),
        sessionDismissed: true,
      })
    ).toBe(false);
  });

  it("classifies engine step state into ready, needsConfig, and none", () => {
    const ready = getEngineStepState(sampleRuntimesReadyMix);
    expect(ready.mode).toBe("ready");
    expect(ready.readyRuntimes).toHaveLength(3);
    expect(ready.supportsMix).toBe(true);

    const singleReady = getEngineStepState([sampleRuntimesReadyMix[0]!]);
    expect(singleReady.mode).toBe("ready");
    expect(singleReady.supportsMix).toBe(false);

    const needsConfig = getEngineStepState(sampleRuntimesNeedsConfig);
    expect(needsConfig.mode).toBe("needsConfig");
    expect(needsConfig.installedRuntimes.map((r) => r.type)).toEqual(["claude-sdk"]);

    const none = getEngineStepState(sampleRuntimesNone);
    expect(none.mode).toBe("none");
    expect(none.installedRuntimes).toHaveLength(0);
  });

  it("recommends OpenCode and free model when available", () => {
    expect(pickRecommendedOnboardingRuntime(sampleRuntimesReadyMix)).toBe("opencode");
    expect(pickRecommendedOnboardingModel(sampleRuntimesReadyMix[0])).toBe("opencode/gpt-free");
    expect(pickRecommendedOnboardingRuntime(sampleRuntimesNeedsConfig)).toBe("claude-sdk");
    expect(pickRecommendedOnboardingRuntime([{ type: "mock", available: true, isDebug: true }])).toBe("opencode");
  });

  it("generates unique bot slugs and group names including non-ASCII", () => {
    expect(toOnboardingBotSlug("My Helper")).toBe("my-helper");
    expect(toOnboardingBotSlug("小助手")).toBe("assistant");
    expect(toOnboardingBotSlug("小助手", ["assistant"])).toBe("assistant-2");
    expect(toOnboardingBotSlug("小助手", ["assistant", "assistant-2"])).toBe("assistant-3");
    expect(toUniqueGroupName("项目协作群", ["项目协作群"])).toBe("项目协作群 2");
    expect(toUniqueGroupName("Engineering Squad", ["engineering squad", "Engineering Squad 2"])).toBe(
      "Engineering Squad 3"
    );
  });

  it("builds heterogeneous multi-engine team plans and prevents collisions for veteran users", () => {
    const mixPlan = buildTeamSetupPlan({
      templateId: "multiEngineSquad",
      runtimes: sampleRuntimesReadyMix,
      existingBotIds: ["lead", "frontend"],
      existingChannelNames: ["Engineering Squad"],
      labels: sampleTemplateLabels,
    });
    expect(mixPlan.bots).toHaveLength(3);
    expect(mixPlan.bots.map((b) => b.slug)).toEqual(["lead-2", "frontend-2", "backend"]);
    expect(mixPlan.bots.map((b) => b.runtimeType)).toEqual([
      "claude-sdk",
      "codex-app",
      "opencode",
    ]);
    expect(mixPlan.bots[2]?.model).toBe("opencode/gpt-free");
    expect(mixPlan.group).toEqual({
      name: "Engineering Squad 2",
      memberSlugs: ["lead-2", "frontend-2", "backend"],
      masterSlug: "lead-2",
    });

    const singlePlan = buildTeamSetupPlan({
      templateId: "devSquad",
      runtimes: [sampleRuntimesReadyMix[0]!],
      labels: sampleTemplateLabels,
    });
    expect(singlePlan.bots.every((b) => b.runtimeType === "opencode")).toBe(true);
    expect(singlePlan.group?.name).toBe("Engineering Squad");

    const soloPlan = buildTeamSetupPlan({
      templateId: "soloAssistant",
      runtimes: sampleRuntimesReadyMix,
      labels: {
        bots: [
          { slugHint: "assistant", avatar: "cat", name: "Assistant", role: "Helper", persona: "Help" },
        ],
      },
    });
    expect(soloPlan.bots).toHaveLength(1);
    expect(soloPlan.group).toBeUndefined();
    expect(soloPlan.bots[0]?.runtimeType).toBe("opencode");
  });
});

describe("OnboardingWizard 3-step studio rendering & i18n", () => {
  beforeEach(() => {
    initI18n();
  });

  it.each(["zh-CN", "en-US"] as const)(
    "renders all 3 steps cleanly without raw keys in %s",
    async (lng) => {
      await i18n.changeLanguage(lng);
      for (const step of ONBOARDING_STEPS) {
        const html = renderToStaticMarkup(
          <OnboardingWizard
            runtimes={sampleRuntimesReadyMix}
            bots={emptyBots}
            cliUpdates={makeCliUpdates()}
            initialStep={step}
            onRefreshRuntimes={async () => true}
            onCreateBot={async (input) => ({ bot: { ...input, createdAt: "", updatedAt: "" } as BotConfig })}
            onOpenRuntimeSettings={() => {}}
            onComplete={() => {}}
          />
        );
        expect(html).not.toContain("onboarding:");
        expect(html).not.toContain("teamSetup.");
        expect(html).toContain('role="dialog"');
        expect(html).toContain('aria-current="step"');
      }
    }
  );

  it("renders all 3 interactive showcase scenarios without raw keys", async () => {
    await i18n.changeLanguage("zh-CN");
    const devHtml = renderToStaticMarkup(
      <OnboardingShowcase scenario="parallelDev" onScenarioChange={() => {}} readyEngineCount={2} />
    );
    expect(devHtml).toContain("多 Bot 并行开发");
    expect(devHtml).toContain("已发现 2 个引擎");
    expect(devHtml).toContain('data-testid="showcase-replay-btn"');

    const browserHtml = renderToStaticMarkup(
      <OnboardingShowcase scenario="browserTakeover" onScenarioChange={() => {}} />
    );
    expect(browserHtml).toContain("内置浏览器 + 人工接管");
    expect(browserHtml).not.toContain("showcase.");

    const memHtml = renderToStaticMarkup(
      <OnboardingShowcase scenario="memoryAutomation" onScenarioChange={() => {}} />
    );
    expect(memHtml).toContain('data-testid="showcase-memory-save-btn"');
    expect(memHtml).toContain("0 9 * * 1");
    expect(memHtml).toContain("加入偏好");
  });

  it("routes Step 2 engines across ready, needsConfig, and none modes", async () => {
    await i18n.changeLanguage("zh-CN");

    // Ready mode: green banner + mix badge + collapsed third-party tools
    const readyHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesReadyMix}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(readyHtml).toContain('data-engine-mode="ready"');
    expect(readyHtml).toContain('data-testid="engines-ready-banner"');
    expect(readyHtml).toContain("支持多引擎混搭组建团队");
    expect(readyHtml).toContain('aria-expanded="false"');

    // Needs-config mode: amber banner + OpenCode + CC Switch / Magpie official links
    const configHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesNeedsConfig}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(configHtml).toContain('data-engine-mode="needsConfig"');
    expect(configHtml).toContain('data-testid="engines-config-banner"');
    expect(configHtml).toContain("一键安装 OpenCode");
    expect(configHtml).toContain('href="https://ccswitch.io"');
    expect(configHtml).toContain('href="https://github.com/farion1231/cc-switch"');
    expect(configHtml).toContain('href="https://usemagpie.ai"');
    expect(configHtml).toContain('href="https://github.com/yetone/magpie"');
    expect(configHtml).toContain('rel="noopener noreferrer"');

    // None mode: OpenCode hero + installing badge in top bar + error exits
    const installingHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesNone}
        bots={emptyBots}
        cliUpdates={makeCliUpdates({
          busyRuntime: { type: "opencode", action: "install" },
          isBusy: true,
        })}
        initialStep="showcase"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(installingHtml).toContain("onboarding-installing-badge");
    expect(installingHtml).toContain("安装中");

    const failedHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesNone}
        bots={emptyBots}
        cliUpdates={makeCliUpdates({
          actionLogs: {
            opencode: { action: "install", ok: false, text: "npm ERR! network timeout", visible: true },
          },
        })}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(failedHtml).toContain("npm ERR! network timeout");
    expect(failedHtml.match(/重试安装/g)?.length).toBe(1);
    expect(failedHtml).toContain("前往引擎设置页调整");
    expect(failedHtml).toContain("暂不安装，先离线逛工作台");

    const opencodeNeedsConfigHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={[
          {
            type: "opencode",
            available: true,
            version: "1.0.0",
            authStatus: "unauthenticated",
            canInstall: true,
          },
        ]}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(opencodeNeedsConfigHtml).toContain('data-engine-mode="needsConfig"');
    expect(opencodeNeedsConfigHtml).toContain("onboarding-pill is-warning");
    expect(opencodeNeedsConfigHtml).not.toContain("onboarding-pill is-success");
  });

  it("renders loading skeleton on Step 2 before runtimes finish probing", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={[]}
        runtimesLoading
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Detecting installed agent CLIs");
  });

  it("renders Step 3 team templates, multi-engine highlight, veteran protection note, and no-engine PromptCard", async () => {
    await i18n.changeLanguage("zh-CN");
    const existingChannels = [{ id: "ch_1", name: "项目协作群", type: "group" } as ChannelRecord];

    const readyHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesReadyMix}
        bots={[makeBot("existing-bot", "Old Bot")]}
        channels={existingChannels}
        cliUpdates={makeCliUpdates()}
        initialStep="teamSetup"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onAddProject={async (root) => ({
          project: { id: "prj_1", name: "Demo", root, createdAt: "", updatedAt: "" },
        })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(readyHtml).toContain('data-testid="onboarding-veteran-note"');
    expect(readyHtml).toContain("绝不会修改或覆盖现有 Bot");
    expect(readyHtml).toContain('data-template-id="devSquad"');
    expect(readyHtml).toContain('data-template-id="researchSquad"');
    expect(readyHtml).toContain('data-template-id="multiEngineSquad"');
    expect(readyHtml).toContain('data-template-id="soloAssistant"');
    expect(readyHtml).toContain("is-mix-highlight");
    expect(readyHtml).toContain("多引擎推荐");
    expect(readyHtml).toContain('value="项目协作群 2"');
    expect(readyHtml).toContain('id="onboarding-project-root"');
    expect(readyHtml).toContain("创建团队并进入群聊");
    // Must not use native select
    expect(readyHtml).not.toContain("<select");

    const noEngineHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimesNone}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="teamSetup"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(noEngineHtml).toContain('class="user-question-form"');
    expect(noEngineHtml).toContain('class="question-option"');
    expect(noEngineHtml).toContain("返回安装 OpenCode（推荐）");
  });
});

describe("StarterMissionCards", () => {
  beforeEach(() => {
    initI18n();
  });

  it("shows 2 group chips without project and 3 with project, never raw keys", async () => {
    await i18n.changeLanguage("zh-CN");
    const noProjectHtml = renderToStaticMarkup(
      <StarterMissionCards channelType="group" hasProject={false} onPickPrompt={() => {}} />
    );
    expect(noProjectHtml).toContain('data-mission-id="relayDemo"');
    expect(noProjectHtml).not.toContain('data-mission-id="projectScan"');
    expect(noProjectHtml).toContain('data-mission-id="browserTry"');
    expect(noProjectHtml).toContain("点击只填入输入框，按 Enter 发送");

    const withProjectHtml = renderToStaticMarkup(
      <StarterMissionCards channelType="group" hasProject onPickPrompt={() => {}} />
    );
    expect(withProjectHtml).toContain('data-mission-id="projectScan"');

    await i18n.changeLanguage("en-US");
    const dmHtml = renderToStaticMarkup(
      <StarterMissionCards channelType="dm" hasProject onPickPrompt={() => {}} />
    );
    expect(dmHtml).toContain('data-mission-id="dmIntro"');
    expect(dmHtml).toContain('data-mission-id="dmProjectScan"');
    expect(dmHtml).toContain('data-mission-id="dmBrowser"');
    expect(dmHtml).not.toContain("starterMissions.");
  });

  it("returns expected mission sets with non-empty localized prompts", async () => {
    await i18n.changeLanguage("zh-CN");
    const groupNoProj = getStarterMissions("group", false);
    expect(groupNoProj.map((m) => m.id)).toEqual(["relayDemo", "browserTry"]);
    const groupWithProj = getStarterMissions("group", true);
    expect(groupWithProj.map((m) => m.id)).toEqual(["relayDemo", "projectScan", "browserTry"]);
    const dmWithProj = getStarterMissions("dm", true);
    expect(dmWithProj.map((m) => m.id)).toEqual(["dmIntro", "dmProjectScan", "dmBrowser"]);

    for (const mission of [...groupWithProj, ...dmWithProj]) {
      const prompt: string = i18n.t(mission.promptKey as never, { ns: "chat" });
      expect(typeof prompt).toBe("string");
      expect(prompt.length).toBeGreaterThan(10);
      expect(prompt).not.toContain("starterMissions.");
    }

    // StarterMissionCards buttons are type="button" so clicking only calls onPickPrompt (never submits a form)
    const html = renderToStaticMarkup(
      <StarterMissionCards channelType="group" hasProject={false} onPickPrompt={() => {}} />
    );
    expect(html).toContain('type="button"');
    expect(html).not.toContain("<form");
  });
});
