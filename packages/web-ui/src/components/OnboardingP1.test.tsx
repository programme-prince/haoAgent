import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  BotConfig,
  ChannelRecord,
  GitWorkspace,
  WorkItemRecord,
} from "@haoagent/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCommands, findCommands, type Catalog } from "../command-palette.js";
import { i18n, initI18n } from "../i18n/index.js";
import { ApplicationMenu } from "./ApplicationMenu.js";
import { AutomationsPanel } from "./AutomationsPanel.js";
import { BrowserNewTabPage } from "./BrowserNewTabPage.js";
import { ContextualHintBanner } from "./ContextualHintBanner.js";
import { GitPanel } from "./GitPanel.js";
import { OnboardingChecklist } from "./OnboardingChecklist.js";
import {
  AUTOMATION_STARTER_TEMPLATES,
  ONBOARDING_HINT_IDS,
  ONBOARDING_SCHEMA_VERSION,
  appendDismissedHint,
  isOnboardingChecklistComplete,
  isOnboardingHintDismissed,
  shouldShowMemoryIntroHint,
  shouldShowOnboardingChecklist,
  shouldShowResumeOnboardingBanner,
} from "./onboarding-utils.js";
import { WorkItemsPanel } from "./WorkItemsPanel.js";

function makeGitWorkspace(overrides: Partial<GitWorkspace> = {}): GitWorkspace {
  return {
    directory: "/repo/demo",
    hasGit: true,
    branch: "main",
    ahead: 0,
    behind: 0,
    worktrees: [{ path: "/repo/demo", branch: "main" }],
    registeredWorktrees: [],
    changes: [],
    ...overrides,
  };
}

function makeBot(id = "lead", name = "Lead Bot"): BotConfig {
  return {
    id,
    name,
    avatar: "🧭",
    role: "Coordinator",
    persona: "Coordinate tasks.",
    runtimeType: "claude-sdk",
    model: "",
    approvalPolicy: "ask-all",
    enabled: true,
    workspaceRoot: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as BotConfig;
}

function makeChannel(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  return {
    id: "ch_grp_demo",
    name: "Demo Squad",
    type: "group",
    memberBotIds: ["lead"],
    masterBotId: "lead",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  } as ChannelRecord;
}

describe("onboarding-utils P1 helpers", () => {
  it("checks and appends dismissedHints with deduplication", () => {
    expect(isOnboardingHintDismissed(undefined, ONBOARDING_HINT_IDS.browserIntro)).toBe(false);
    expect(
      isOnboardingHintDismissed(
        { dismissedHints: [ONBOARDING_HINT_IDS.browserIntro] },
        ONBOARDING_HINT_IDS.browserIntro
      )
    ).toBe(true);
    expect(
      appendDismissedHint([ONBOARDING_HINT_IDS.browserIntro], ONBOARDING_HINT_IDS.browserIntro)
    ).toEqual([ONBOARDING_HINT_IDS.browserIntro]);
    expect(
      appendDismissedHint([ONBOARDING_HINT_IDS.browserIntro], ONBOARDING_HINT_IDS.gitWorktree)
    ).toEqual([ONBOARDING_HINT_IDS.browserIntro, ONBOARDING_HINT_IDS.gitWorktree]);
    expect(appendDismissedHint(undefined, "  ")).toEqual([]);
  });

  it("evaluates checklist completion and newbie-only visibility", () => {
    expect(isOnboardingChecklistComplete(undefined)).toBe(false);
    expect(
      isOnboardingChecklistComplete({
        teamCreated: true,
        firstDispatchSeen: true,
        exploredFeature: false,
      })
    ).toBe(false);
    expect(
      isOnboardingChecklistComplete({
        teamCreated: true,
        firstDispatchSeen: true,
        exploredFeature: true,
      })
    ).toBe(true);

    // Veteran (no onboarding / no version) must not see checklist
    expect(shouldShowOnboardingChecklist({ settings: {} })).toBe(false);
    expect(
      shouldShowOnboardingChecklist({ settings: { onboarding: { version: 1 } } })
    ).toBe(false);
    // Newbie v2 sees checklist unless dismissed
    expect(
      shouldShowOnboardingChecklist({
        settings: { onboarding: { version: ONBOARDING_SCHEMA_VERSION } },
      })
    ).toBe(true);
    expect(
      shouldShowOnboardingChecklist({
        settings: {
          onboarding: {
            version: ONBOARDING_SCHEMA_VERSION,
            checklist: { dismissed: true },
          },
        },
      })
    ).toBe(false);
  });

  it("defines 3 automation starter templates covering cron and interval schedules", () => {
    expect(AUTOMATION_STARTER_TEMPLATES.length).toBe(3);
    expect(AUTOMATION_STARTER_TEMPLATES.some((t) => t.triggerType === "cron" && t.cronExpr)).toBe(true);
    expect(
      AUTOMATION_STARTER_TEMPLATES.some((t) => t.triggerType === "interval" && t.intervalMin)
    ).toBe(true);
  });

  it("gates MemoryPanel intro hint until user scope snapshot is loaded", () => {
    const base = {
      scopeMode: "user" as const,
      loading: false,
      snapshotScope: "user",
      expectedScope: "user",
      factCount: 0,
      hasDshMigration: false,
      hasDismissHandler: true,
    };
    expect(shouldShowMemoryIntroHint(base)).toBe(true);
    expect(shouldShowMemoryIntroHint({ ...base, loading: true })).toBe(false);
    expect(shouldShowMemoryIntroHint({ ...base, snapshotScope: null })).toBe(false);
    expect(shouldShowMemoryIntroHint({ ...base, snapshotScope: "bot:lead" })).toBe(false);
    expect(shouldShowMemoryIntroHint({ ...base, factCount: 1 })).toBe(false);
    expect(shouldShowMemoryIntroHint({ ...base, hasDshMigration: true })).toBe(false);
    expect(shouldShowMemoryIntroHint({ ...base, scopeMode: "bot" })).toBe(false);
  });

  it("gates SettingsPage resume onboarding banner across return step and dismissed state", () => {
    expect(
      shouldShowResumeOnboardingBanner({
        hasReturnHandler: true,
        onboardingReturnStep: "engines",
        onboarding: {
          dismissedHints: [ONBOARDING_HINT_IDS.resumeSettings],
        },
      })
    ).toBe(true);
    // After dismissing (returnStep cleared + hint recorded), banner stays hidden
    expect(
      shouldShowResumeOnboardingBanner({
        hasReturnHandler: true,
        onboardingReturnStep: null,
        onboarding: {
          lastStep: "engines",
          dismissedHints: [ONBOARDING_HINT_IDS.resumeSettings],
        },
      })
    ).toBe(false);
    // Veteran without lastStep or active returnStep never sees it
    expect(
      shouldShowResumeOnboardingBanner({
        hasReturnHandler: true,
        onboardingReturnStep: null,
        onboarding: undefined,
      })
    ).toBe(false);
    // Active unfinished onboarding without dismissal shows it
    expect(
      shouldShowResumeOnboardingBanner({
        hasReturnHandler: true,
        onboardingReturnStep: null,
        onboarding: { lastStep: "engines" },
      })
    ).toBe(true);
  });
});

describe("P1 contextual hints, checklist, empty templates, and entrypoints", () => {
  beforeEach(async () => {
    initI18n();
    await i18n.changeLanguage("en-US");
  });

  it("renders ContextualHintBanner when active and hides it once dismissed", () => {
    const visible = renderToStaticMarkup(
      <ContextualHintBanner
        hintId={ONBOARDING_HINT_IDS.memoryIntro}
        dismissedHints={[]}
        title="Memory tip"
        description="Shared across Bots."
        actionLabel="Add preference"
        onAction={() => {}}
        onDismiss={() => {}}
      />
    );
    expect(visible).toContain('data-hint-id="hint:memory_intro"');
    expect(visible).toContain("Memory tip");
    expect(visible).toContain("Add preference");
    expect(visible).toContain("Don&#x27;t show again");

    const hidden = renderToStaticMarkup(
      <ContextualHintBanner
        hintId={ONBOARDING_HINT_IDS.memoryIntro}
        dismissedHints={[ONBOARDING_HINT_IDS.memoryIntro]}
        description="Shared across Bots."
        onDismiss={() => {}}
      />
    );
    expect(hidden).toBe("");
  });

  it("renders OnboardingChecklist progress, completion state, and dismiss guard", () => {
    const partial = renderToStaticMarkup(
      <OnboardingChecklist
        onboarding={{
          version: ONBOARDING_SCHEMA_VERSION,
          checklist: { teamCreated: true, firstDispatchSeen: false, exploredFeature: false },
        }}
        onUpdateChecklist={() => {}}
        onStartTeam={() => {}}
        onExploreFeature={() => {}}
      />
    );
    expect(partial).toContain("Starter checklist");
    expect(partial).toContain("1 / 3");
    expect(partial).toContain('data-complete="false"');

    const completed = renderToStaticMarkup(
      <OnboardingChecklist
        onboarding={{
          version: ONBOARDING_SCHEMA_VERSION,
          checklist: { teamCreated: true, firstDispatchSeen: true, exploredFeature: true },
        }}
        onUpdateChecklist={() => {}}
      />
    );
    expect(completed).toContain("All starter steps complete");
    expect(completed).toContain("3 / 3");
    expect(completed).toContain('data-complete="true"');

    const dismissed = renderToStaticMarkup(
      <OnboardingChecklist
        onboarding={{
          version: ONBOARDING_SCHEMA_VERSION,
          checklist: { dismissed: true },
        }}
        onUpdateChecklist={() => {}}
      />
    );
    expect(dismissed).toBe("");
  });

  it("coordinates BrowserNewTabPage intro hint with import banner and dismissedHints", () => {
    // When import banner is visible, intro hint must NOT stack on top of it
    const withImport = renderToStaticMarkup(
      <BrowserNewTabPage
        history={[]}
        profileLabel="Default"
        canImport
        suggestImportOnLogin
        dismissedHints={[]}
        onOpenImport={() => {}}
        onDismissHint={() => {}}
        onTryBotBrowse={() => {}}
        onNavigate={() => {}}
      />
    );
    expect(withImport).toContain("browser-ntp-import-banner");
    expect(withImport).not.toContain("hint:browser_intro");

    // When import banner is absent, intro hint appears
    const withoutImport = renderToStaticMarkup(
      <BrowserNewTabPage
        history={[]}
        profileLabel="Default"
        canImport={false}
        dismissedHints={[]}
        onDismissHint={() => {}}
        onTryBotBrowse={() => {}}
        onNavigate={() => {}}
      />
    );
    expect(withoutImport).toContain("hint:browser_intro");
    expect(withoutImport).toContain("Try in chat");

    // When dismissed, intro hint stays hidden
    const dismissed = renderToStaticMarkup(
      <BrowserNewTabPage
        history={[]}
        profileLabel="Default"
        canImport={false}
        dismissedHints={[ONBOARDING_HINT_IDS.browserIntro]}
        onDismissHint={() => {}}
        onTryBotBrowse={() => {}}
        onNavigate={() => {}}
      />
    );
    expect(dismissed).not.toContain("hint:browser_intro");
  });

  it("shows GitPanel worktree hint only for Git repos without managed worktrees", () => {
    const baseData = (git: GitWorkspace) => ({
      git,
      error: undefined,
      marks: new Map(),
      refresh: vi.fn(),
      applyGit: vi.fn(),
    });

    const noWorktree = renderToStaticMarkup(
      <GitPanel
        data={baseData(makeGitWorkspace()) as unknown as Parameters<typeof GitPanel>[0]["data"]}
        channelId="ch_1"
        pr={false}
        onWorktree={() => {}}
        onFile={() => {}}
        dismissedHints={[]}
        onDismissHint={() => {}}
      />
    );
    expect(noWorktree).toContain("hint:git_worktree");
    expect(noWorktree).toContain("View worktrees");

    const hasRegistered = renderToStaticMarkup(
      <GitPanel
        data={
          baseData(
            makeGitWorkspace({
              registeredWorktrees: [
                { path: "/repo/wt-1", branch: "feat/demo", createdAt: "2026-01-01" },
              ] as unknown as GitWorkspace["registeredWorktrees"],
            })
          ) as unknown as Parameters<typeof GitPanel>[0]["data"]
        }
        channelId="ch_1"
        pr={false}
        onWorktree={() => {}}
        onFile={() => {}}
        dismissedHints={[]}
        onDismissHint={() => {}}
      />
    );
    expect(hasRegistered).not.toContain("hint:git_worktree");

    const dismissed = renderToStaticMarkup(
      <GitPanel
        data={baseData(makeGitWorkspace()) as unknown as Parameters<typeof GitPanel>[0]["data"]}
        channelId="ch_1"
        pr={false}
        onWorktree={() => {}}
        onFile={() => {}}
        dismissedHints={[ONBOARDING_HINT_IDS.gitWorktree]}
        onDismissHint={() => {}}
      />
    );
    expect(dismissed).not.toContain("hint:git_worktree");
  });

  it("renders 3 starter template cards in empty AutomationsPanel and starter chips in WorkItemsPanel", () => {
    const autoHtml = renderToStaticMarkup(
      <AutomationsPanel
        activeChannel={makeChannel()}
        bots={[makeBot()]}
        onToast={() => {}}
      />
    );
    expect(autoHtml).toContain("auto-starter-grid");
    expect(autoHtml).toContain("Summarize yesterday&#x27;s Git commits");
    expect(autoHtml).toContain("Read-only patrol for open PRs");
    expect(autoHtml).toContain("Digest pending work items");

    const wiHtml = renderToStaticMarkup(
      <WorkItemsPanel
        activeChannel={makeChannel()}
        bots={[makeBot()]}
        channels={[makeChannel()]}
        onOpenChannel={() => {}}
        onToast={() => {}}
      />
    );
    expect(wiHtml).toContain("wi-starter-chips");
    expect(wiHtml).toContain("Example: Bug fix");
    expect(wiHtml).toContain("Example: Design doc");
  });

  it("adds Help -> Quick start item to ApplicationMenu only when onOpenOnboarding is passed", () => {
    const origWin = globalThis.window;
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    try {
      const withEntry = renderToStaticMarkup(
        <ApplicationMenu
          onCommands={() => {}}
          onCreateBot={() => {}}
          onCreateGroup={() => {}}
          onToggleSidebar={() => {}}
          onOpenOnboarding={() => {}}
        />
      );
      expect(withEntry).toContain("Quick start &amp; multi-Bot demo");

      const withoutEntry = renderToStaticMarkup(
        <ApplicationMenu
          onCommands={() => {}}
          onCreateBot={() => {}}
          onCreateGroup={() => {}}
          onToggleSidebar={() => {}}
        />
      );
      expect(withoutEntry).not.toContain("Quick start &amp; multi-Bot demo");
    } finally {
      Object.defineProperty(globalThis, "window", { value: origWin, configurable: true });
    }
  });

  it("exposes onboarding command in CommandPalette for both EN and ZH keywords", () => {
    const catalog: Catalog = {
      channels: new Map(),
      bots: new Map(),
      projects: [],
    };
    const rows = buildCommands(catalog, {} as Record<string, string>, [] as WorkItemRecord[]);
    for (const q of ["onboarding", "tour", "quick start", "新手", "引导", "快速上手"]) {
      const matches = findCommands(rows, q);
      expect(matches.some((m) => m.target.kind === "onboarding")).toBe(true);
    }
  });

  it("renders Chinese copy cleanly in zh-CN locale", async () => {
    await i18n.changeLanguage("zh-CN");
    const autoZh = renderToStaticMarkup(
      <AutomationsPanel
        activeChannel={makeChannel()}
        bots={[makeBot()]}
        onToast={() => {}}
      />
    );
    expect(autoZh).toContain("工作日早 9 点汇总昨日 Git 提交");
    expect(autoZh).toContain("每 2 小时只读巡检待审 PR");

    const checklistZh = renderToStaticMarkup(
      <OnboardingChecklist
        onboarding={{
          version: ONBOARDING_SCHEMA_VERSION,
          checklist: { teamCreated: true },
        }}
        onUpdateChecklist={() => {}}
      />
    );
    expect(checklistZh).toContain("新手探索清单");
    expect(checklistZh).toContain("在群聊看一次真实的派活胶囊");
  });
});
