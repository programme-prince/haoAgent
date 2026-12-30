import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  cloneDefaultComposerAssist,
  cloneDefaultNotificationPreferences,
  cloneDefaultSubsessionRouting,
  type AppSettings,
  type BotConfig,
  type RuntimeHealthInfo,
} from "@haoagent/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n, initI18n } from "../i18n/index.js";
import type { CliUpdatesController } from "../use-cli-updates.js";
import { OnboardingWizard } from "./OnboardingWizard.js";
import {
  CC_SWITCH_GITHUB_URL,
  CC_SWITCH_URL,
  MAGPIE_GITHUB_URL,
  MAGPIE_URL,
  ONBOARDING_STEPS,
  isAllowedOnboardingExternalUrl,
  pickRecommendedOnboardingModel,
  pickRecommendedOnboardingRuntime,
  shouldAutoOpenOnboarding,
  toOnboardingBotSlug,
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

const sampleRuntimes: RuntimeHealthInfo[] = [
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

  it("controls auto-open timing based on persisted settings and guards", () => {
    expect(shouldAutoOpenOnboarding({ settings: undefined })).toBe(false);
    // Fail-safe: missing onboardingDismissed on legacy/partial settings must not auto-open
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

  it("recommends OpenCode and free model when available", () => {
    const installedOpenCode = sampleRuntimes.map((rt) =>
      rt.type === "opencode" ? { ...rt, available: true } : rt
    );
    expect(pickRecommendedOnboardingRuntime(installedOpenCode)).toBe("opencode");
    expect(pickRecommendedOnboardingModel(installedOpenCode[0])).toBe("opencode/gpt-free");

    // Falls back to first available non-mock runtime when OpenCode isn't installed
    expect(pickRecommendedOnboardingRuntime(sampleRuntimes)).toBe("claude-sdk");
    expect(pickRecommendedOnboardingRuntime([{ type: "mock", available: true, isDebug: true }])).toBe("opencode");
  });

  it("generates valid unique bot slugs including non-ASCII names", () => {
    expect(toOnboardingBotSlug("My Helper")).toBe("my-helper");
    expect(toOnboardingBotSlug("小助手")).toBe("assistant");
    expect(toOnboardingBotSlug("小助手", ["assistant"])).toBe("assistant-2");
    expect(toOnboardingBotSlug("小助手", ["assistant", "assistant-2"])).toBe("assistant-3");
    expect(toOnboardingBotSlug("A", [])).toBe("assistant");
  });
});

describe("OnboardingWizard rendering & i18n", () => {
  beforeEach(() => {
    initI18n();
  });

  it.each(["zh-CN", "en-US"] as const)(
    "renders all steps cleanly without raw keys in %s",
    async (lng) => {
      await i18n.changeLanguage(lng);
      for (const step of ONBOARDING_STEPS) {
        const html = renderToStaticMarkup(
          <OnboardingWizard
            runtimes={sampleRuntimes}
            bots={emptyBots}
            cliUpdates={makeCliUpdates()}
            initialStep={step}
            onRefreshRuntimes={async () => true}
            onCreateBot={async (input) => ({
              bot: {
                ...input,
                createdAt: "",
                updatedAt: "",
              } as BotConfig,
            })}
            onOpenRuntimeSettings={() => {}}
            onComplete={() => {}}
          />
        );
        expect(html).not.toContain("onboarding:");
        expect(html).toContain('role="dialog"');
        expect(html).toContain('aria-current="step"');
      }
    }
  );

  it("renders OpenCode install, installing, ready, and error states plus tool links", async () => {
    await i18n.changeLanguage("zh-CN");

    // 1. Not installed + CC Switch / Magpie official links
    const notInstalledHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(notInstalledHtml).toContain("一键安装 OpenCode");
    expect(notInstalledHtml).toContain('href="https://ccswitch.io"');
    expect(notInstalledHtml).toContain('href="https://github.com/farion1231/cc-switch"');
    expect(notInstalledHtml).toContain('href="https://usemagpie.ai"');
    expect(notInstalledHtml).toContain('href="https://github.com/yetone/magpie"');
    expect(notInstalledHtml).toContain('rel="noopener noreferrer"');
    expect(notInstalledHtml).toContain("刷新引擎状态");

    // 2. Installing state disables button
    const installingHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates({
          busyRuntime: { type: "opencode", action: "install" },
          isBusy: true,
        })}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(installingHtml).toContain("正在安装 OpenCode…");
    expect(installingHtml).toContain("disabled");

    // 3. Installed / ready state
    const readyRuntimes = sampleRuntimes.map((rt) =>
      rt.type === "opencode" ? { ...rt, available: true, version: "1.0.0" } : rt
    );
    const readyHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={readyRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(readyHtml).toContain("已就绪");
    expect(readyHtml).toContain("下一步去创建 Bot");

    // 4. Failed install shows error and retry action
    const failedHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimes}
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
    expect(failedHtml).toContain("重试安装");
    expect(failedHtml).toContain("打开引擎设置页手动处理");

    // 5. Failed install on secondary runtime shows error class, ellipsis, and tooltip
    const longErr = "E".repeat(100);
    const otherFailedHtml = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={sampleRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates({
          actionLogs: {
            "codex-app": { action: "install", ok: false, text: longErr, visible: true },
          },
        })}
        initialStep="engines"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(otherFailedHtml).toContain("onboarding-engine-row-sub is-error");
    expect(otherFailedHtml).toContain(`${"E".repeat(80)}…`);
    expect(otherFailedHtml).toContain(`title="${longErr}"`);
  });

  it("renders loading skeleton on engines step before runtimes finish loading", async () => {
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

  it("reuses PromptCard when no engine is installed on createBot step", async () => {
    await i18n.changeLanguage("zh-CN");
    const unavailableRuntimes = sampleRuntimes.map((rt) => ({ ...rt, available: false }));
    const html = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={unavailableRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="createBot"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(html).toContain('class="user-question-form"');
    expect(html).toContain('class="question-option"');
    expect(html).toContain("返回安装 OpenCode（推荐）");
  });

  it("renders bot creation form with recommended engine and model when ready", async () => {
    await i18n.changeLanguage("en-US");
    const readyRuntimes = sampleRuntimes.map((rt) =>
      rt.type === "opencode" ? { ...rt, available: true, version: "1.0.0" } : rt
    );
    const html = renderToStaticMarkup(
      <OnboardingWizard
        runtimes={readyRuntimes}
        bots={emptyBots}
        cliUpdates={makeCliUpdates()}
        initialStep="createBot"
        onRefreshRuntimes={async () => true}
        onCreateBot={async (input) => ({ bot: input as unknown as BotConfig })}
        onOpenRuntimeSettings={() => {}}
        onComplete={() => {}}
      />
    );
    expect(html).toContain('id="onboarding-create-bot-form"');
    expect(html).toContain('for="onboarding-bot-engine"');
    expect(html).toContain('id="onboarding-bot-engine"');
    expect(html).toContain('for="onboarding-bot-model"');
    expect(html).toContain('id="onboarding-bot-model"');
    expect(html).toContain('value="Assistant"');
    expect(html).toContain("opencode/gpt-free");
    expect(html).toContain("Create &amp; start chatting");
  });
});
