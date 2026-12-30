import { describe, expect, it } from "vitest";
import {
  alignReasoningEffort,
  clampReasoningEffort,
  cloneDefaultNotificationPreferences,
  cloneDefaultSubsessionRouting,
  CreateAutomationInputSchema,
  CreateBotInputSchema,
  CreateGlobalMcpInputSchema,
  CreateOfferInputSchema,
  getModelReasoningEffortOptions,
  getModelReasoningEfforts,
  getReasoningEffortMeta,
  mergeNotificationPreferences,
  mergeOnboardingState,
  mergeSubsessionRouting,
  modelGovernanceKey,
  normalizeMcpServerPayload,
  normalizeNotificationPreferences,
  normalizeOnboardingState,
  normalizeSubsessionRouting,
  ONBOARDING_SCHEMA_VERSION,
  ONBOARDING_STEP_IDS,
  parseMcpServerInput,
  ReasoningEffortSchema,
  resolveReasoningEffortForModel,
  slugifyBotId,
  UpdateAppSettingsInputSchema,
  UpdateBotInputSchema,
  UpdateGlobalMcpInputSchema,
  HookChangeRequestSchema,
  UserHookRuleSchema,
} from "./index.js";

describe("shared Zod v4 schemas", () => {
  it("accepts the blocking hook in create and update rules and rejects unknown events", () => {
    const rule = { event: "dispatch.before", command: "node" };
    expect(UserHookRuleSchema.parse(rule)).toEqual(rule);
    expect(HookChangeRequestSchema.safeParse({ action: "create", scope: "global", rule }).success).toBe(true);
    expect(HookChangeRequestSchema.safeParse({
      action: "update", scope: "global", id: "hook_1", patch: { event: "dispatch.before" },
    }).success).toBe(true);
    expect(UserHookRuleSchema.safeParse({ ...rule, event: "dispatch.invalid" }).success).toBe(false);
  });

  it("does not inject default fields when parsing partial bot updates", () => {
    expect(UpdateBotInputSchema.parse({ name: "Renamed Bot" })).toEqual({
      name: "Renamed Bot",
    });
    expect(UpdateBotInputSchema.parse({ enabled: false })).toEqual({
      enabled: false,
    });
  });

  it("does not inject default fields when parsing partial global MCP updates", () => {
    expect(UpdateGlobalMcpInputSchema.parse({ url: "http://127.0.0.1:9000/mcp" })).toEqual({
      url: "http://127.0.0.1:9000/mcp",
    });
  });

  it("still applies defaults on create schemas and validates record fields", () => {
    const bot = CreateBotInputSchema.parse({
      name: "Helper",
      role: "Assistant",
      persona: "Be helpful",
      runtimeConfig: { env: { FOO: "bar" } },
    });
    expect(bot.runtimeType).toBe("claude-sdk");
    expect(bot.approvalPolicy).toBe("auto-safe");
    expect(bot.runtimeConfig.env).toEqual({ FOO: "bar" });

    const mcp = CreateGlobalMcpInputSchema.parse({
      name: "demo",
      transport: "http",
      url: "http://127.0.0.1:8080/mcp",
      headers: { Authorization: "Bearer token" },
    });
    expect(mcp.enabled).toBe(true);
    expect(mcp.description).toBe("");
    expect(mcp.headers).toEqual({ Authorization: "Bearer token" });

    const automation = CreateAutomationInputSchema.parse({
      name: "Daily check",
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      eventFilter: { source: "github", count: 2 },
      prompt: "Check PRs",
    });
    expect(automation.eventFilter).toEqual({ source: "github", count: 2 });

    const offer = CreateOfferInputSchema.parse({
      kind: "human_decision",
      title: "Approve?",
      payload: { pr: 9 },
    });
    expect(offer.payload).toEqual({ pr: 9 });

    const settings = UpdateAppSettingsInputSchema.parse({
      runtimeBinaryOverrides: { codex: "/usr/local/bin/codex" },
      onboardingCompletedAt: "2026-12-30T06:00:00.000Z",
      onboardingDismissed: true,
    });
    expect(settings.runtimeBinaryOverrides).toEqual({ codex: "/usr/local/bin/codex" });
    expect(settings.onboardingCompletedAt).toBe("2026-12-30T06:00:00.000Z");
    expect(settings.onboardingDismissed).toBe(true);
  });

  it("validates, normalizes, and merges structured onboarding state", () => {
    expect(ONBOARDING_SCHEMA_VERSION).toBe(2);
    expect(ONBOARDING_STEP_IDS).toEqual(["showcase", "engines", "teamSetup"]);

    const patch = UpdateAppSettingsInputSchema.parse({
      onboarding: {
        version: 2,
        lastStep: "engines",
        selectedScenario: "browser",
        dismissedHints: ["hint:browser_intro", "hint:browser_intro"],
        checklist: { teamCreated: true },
      },
    });
    expect(patch.onboarding?.lastStep).toBe("engines");

    expect(
      UpdateAppSettingsInputSchema.safeParse({
        onboarding: { lastStep: "nonexistent" },
      }).success
    ).toBe(false);

    const normalized = normalizeOnboardingState({
      version: 0,
      lastStep: "invalid",
      selectedScenario: "  coding  ",
      dismissedHints: ["hint:a", " ", 42, "hint:a", "hint:b"],
      checklist: { teamCreated: true, exploredFeature: "yes" },
    });
    expect(normalized).toEqual({
      selectedScenario: "coding",
      dismissedHints: ["hint:a", "hint:b"],
      checklist: { teamCreated: true },
    });

    const merged = mergeOnboardingState(
      {
        version: 2,
        lastStep: "showcase",
        selectedScenario: "coding",
        dismissedHints: ["hint:a"],
        checklist: { teamCreated: true },
      },
      {
        lastStep: "engines",
        dismissedHints: ["hint:a", "hint:b"],
        checklist: { firstDispatchSeen: true },
      }
    );
    expect(merged).toEqual({
      version: 2,
      lastStep: "engines",
      selectedScenario: "coding",
      dismissedHints: ["hint:a", "hint:b"],
      checklist: { teamCreated: true, firstDispatchSeen: true },
    });

    const clearedScenario = mergeOnboardingState(merged, { selectedScenario: "" });
    expect(clearedScenario?.selectedScenario).toBeUndefined();
    expect(clearedScenario?.lastStep).toBe("engines");
  });

  it("validates, normalizes, and deep-merges onboarding guide module progress", () => {
    const parsed = UpdateAppSettingsInputSchema.parse({
      onboarding: {
        version: 2,
        guide: {
          lastModuleId: "quickStart",
          progress: {
            quickStart: { completedAt: "2026-12-30T08:00:00.000Z", completedStepIds: ["showcase"] },
          },
        },
      },
    });
    expect(parsed.onboarding?.guide?.progress?.quickStart?.completedAt).toBe("2026-12-30T08:00:00.000Z");

    expect(
      UpdateAppSettingsInputSchema.safeParse({
        onboarding: { guide: { progress: { quickStart: { completedAt: "not-a-date" } } } },
      }).success
    ).toBe(false);

    const tooManyModules = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`mod${i}`, { lastStepId: "s1" }])
    );
    expect(
      UpdateAppSettingsInputSchema.safeParse({
        onboarding: { guide: { progress: tooManyModules } },
      }).success
    ).toBe(false);

    expect(
      UpdateAppSettingsInputSchema.safeParse({
        onboarding: {
          guide: { progress: { m1: { completedStepIds: Array.from({ length: 101 }, (_, i) => `s${i}`) } } },
        },
      }).success
    ).toBe(false);

    const current = {
      version: 2,
      lastStep: "engines" as const,
      dismissedHints: ["hint:a"],
      checklist: { teamCreated: true },
      guide: {
        lastModuleId: "quickStart",
        progress: {
          quickStart: { completedAt: "2026-12-30T08:00:00.000Z", completedStepIds: ["showcase"] },
          teamCollaboration: { lastStepId: "s1" },
        },
      },
    };

    // Updating one module must preserve sibling modules and non-guide onboarding fields.
    const next = mergeOnboardingState(current, {
      guide: {
        lastModuleId: "teamCollaboration",
        progress: { teamCollaboration: { lastStepId: "s2", completedStepIds: ["s2"] } },
      },
    });
    expect(next).toEqual({
      version: 2,
      lastStep: "engines",
      dismissedHints: ["hint:a"],
      checklist: { teamCreated: true },
      guide: {
        lastModuleId: "teamCollaboration",
        progress: {
          quickStart: { completedAt: "2026-12-30T08:00:00.000Z", completedStepIds: ["showcase"] },
          teamCollaboration: { lastStepId: "s2", completedStepIds: ["s2"] },
        },
      },
    });

    // Patching an existing module merges steps and keeps prior completedAt unless cleared with "".
    const mergedStep = mergeOnboardingState(next, {
      guide: { progress: { teamCollaboration: { completedStepIds: ["s2", "s3"] } } },
    });
    expect(mergedStep?.guide?.progress?.teamCollaboration).toEqual({
      lastStepId: "s2",
      completedStepIds: ["s2", "s3"],
    });

    const clearedCompletion = mergeOnboardingState(
      {
        guide: {
          progress: {
            quickStart: { completedAt: "2026-12-30T08:00:00.000Z", lastStepId: "teamSetup" },
          },
        },
      },
      { guide: { progress: { quickStart: { lastStepId: "showcase", completedAt: "" } } } }
    );
    expect(clearedCompletion?.guide?.progress?.quickStart).toEqual({ lastStepId: "showcase" });

    const capped = normalizeOnboardingState({
      guide: {
        progress: Object.fromEntries(
          Array.from({ length: 120 }, (_, i) => [
            `mod${i}`,
            { completedStepIds: Array.from({ length: 120 }, (_, j) => `step-${j}`) },
          ])
        ),
      },
    });
    expect(Object.keys(capped?.guide?.progress ?? {})).toHaveLength(100);
    for (const entry of Object.values(capped?.guide?.progress ?? {})) {
      expect(entry.completedStepIds).toHaveLength(100);
    }
  });

  it("validates, merges, and normalizes notification preferences", () => {
    const patch = UpdateAppSettingsInputSchema.parse({
      notifications: {
        sound: false,
        completionMinDurationSec: 25,
        kinds: {
          turn_completed: { system: false },
        },
      },
    });
    expect(patch.notifications?.kinds?.turn_completed).toEqual({ system: false });
    expect(patch.notifications?.kinds?.approval_requested).toBeUndefined();

    const base = cloneDefaultNotificationPreferences();
    const merged = mergeNotificationPreferences(base, {
      ...patch.notifications,
      completionMinDurationSec: 9999,
      mutedChannelIds: ["ch_1", " ch_1 ", ""],
    });
    expect(merged.sound).toBe(false);
    expect(merged.completionMinDurationSec).toBe(3600);
    expect(merged.mutedChannelIds).toEqual(["ch_1"]);
    expect(merged.kinds.turn_completed).toEqual({ inApp: true, system: false });
    expect(merged.kinds.approval_requested).toEqual({ inApp: true, system: true });

    const normalized = normalizeNotificationPreferences({
      systemEnabled: "invalid",
      completionMinDurationSec: -5,
      mutedChannelIds: ["ch_a", 123, ""],
      kinds: {
        automation_completed: { system: true },
      },
    });
    expect(normalized.systemEnabled).toBe(true);
    expect(normalized.completionMinDurationSec).toBe(0);
    expect(normalized.mutedChannelIds).toEqual(["ch_a"]);
    expect(normalized.kinds.automation_completed).toEqual({ inApp: true, system: true });
    expect(normalized.kinds.turn_failed).toEqual({ inApp: true, system: true });
  });

  it("validates, merges, and normalizes subsession routing preferences", () => {
    const key62 = modelGovernanceKey("codex-app", "gpt-6.2-astra");
    const key63 = modelGovernanceKey("codex-app", "gpt-6.3-astra");
    const patch = UpdateAppSettingsInputSchema.parse({
      subsessionRouting: {
        routingGuidance: "  小任务用 OpenCode 便宜模型，审查用 Codex 最新版  ",
        inheritPrimaryModel: false,
        restrictToAllowedModels: true,
        maxReasoningEffort: "high",
        presets: {
          deep: { runtimeType: "codex-app", model: "gpt-6.3-astra", reasoningEffort: "high" },
        },
        modelGovernance: {
          [key62]: { hidden: true, recommended: true },
          [key63]: { recommended: true, note: "  性价比主力  " },
        },
      },
    });

    const base = cloneDefaultSubsessionRouting();
    expect(base.inheritPrimaryModel).toBe(false);
    expect(base.routingGuidance).toBe("");
    const merged = mergeSubsessionRouting(base, patch.subsessionRouting!);
    expect(merged.routingGuidance).toBe("小任务用 OpenCode 便宜模型，审查用 Codex 最新版");
    expect(merged.restrictToAllowedModels).toBe(true);
    expect(merged.maxReasoningEffort).toBe("high");
    expect(merged.presets.deep).toEqual({
      runtimeType: "codex-app",
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
    });
    // hidden supersedes recommended
    expect(merged.modelGovernance[key62]).toEqual({ hidden: true });
    expect(merged.modelGovernance[key63]).toEqual({ recommended: true, note: "性价比主力" });

    // clearing preset / governance entries removes them cleanly
    const cleared = mergeSubsessionRouting(merged, {
      presets: { deep: null },
      modelGovernance: { [key62]: null },
    });
    expect(cleared.presets.deep).toBeUndefined();
    expect(cleared.modelGovernance[key62]).toBeUndefined();

    expect(normalizeSubsessionRouting({ maxReasoningEffort: "invalid" }).maxReasoningEffort).toBeNull();
    expect(clampReasoningEffort("xhigh", "high")).toBe("high");
    expect(clampReasoningEffort("persistent", "high")).toBe("high");
    expect(clampReasoningEffort("none", "high")).toBe("none");
    expect(clampReasoningEffort("medium", "high")).toBe("medium");
    expect(alignReasoningEffort("max", ["low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(alignReasoningEffort("low", ["medium", "high"])).toBe("medium");
    expect(alignReasoningEffort("persistent", ["low", "medium", "high", "xhigh", "max"])).toBe("max");
  });

  it("supports open-ended per-model reasoning efforts including none, minimal, ultra, persistent, and future modes", () => {
    for (const valid of ["none", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "adaptive_deep"]) {
      expect(ReasoningEffortSchema.parse(valid)).toBe(valid);
    }
    expect(ReasoningEffortSchema.safeParse("").success).toBe(false);
    expect(ReasoningEffortSchema.safeParse("has spaces").success).toBe(false);

    const astra = {
      id: "gpt-6.3-astra",
      label: "gpt-6.3-astra",
      reasoningEffortOptions: [
        { id: "low", description: "Fast responses" },
        { id: "medium" },
        { id: "high" },
        { id: "xhigh" },
        { id: "max" },
        { id: "persistent", description: "Keep working on long-running tasks" },
      ],
      defaultReasoningEffort: "low",
    };
    expect(getModelReasoningEfforts(astra, "codex-app")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "persistent",
    ]);
    expect(resolveReasoningEffortForModel(astra, "codex-app", "persistent")).toBe("persistent");
    // `none` is NOT supported on gpt-6.3-astra -> snaps to closest supported mode (`low`)
    expect(resolveReasoningEffortForModel(astra, "codex-app", "none")).toBe("low");

    const glmWithNone = {
      id: "zcode/GLM-5.2",
      label: "GLM-5.2",
      reasoningEfforts: ["none", "high", "max"],
      defaultReasoningEffort: "high",
    };
    expect(getModelReasoningEfforts(glmWithNone, "codex-app")).toEqual(["none", "high", "max"]);
    expect(resolveReasoningEffortForModel(glmWithNone, "codex-app", "none")).toBe("none");

    const noThinking = {
      id: "baobao321/codex-auto-review",
      label: "codex-auto-review",
      reasoningEfforts: [],
    };
    expect(getModelReasoningEffortOptions(noThinking, "codex-app")).toEqual([]);
    expect(resolveReasoningEffortForModel(noThinking, "codex-app", "high")).toBeUndefined();

    // A probed default outside the generic fallback list stays selectable (e.g. remote codex minimal).
    const probedMinimal = { id: "remote-model", label: "remote-model", defaultReasoningEffort: "minimal" };
    expect(getModelReasoningEfforts(probedMinimal, "codex-app")).toEqual(["minimal", "low", "medium", "high", "xhigh"]);
    expect(resolveReasoningEffortForModel(probedMinimal, "codex-app")).toBe("minimal");

    const customMeta = getReasoningEffortMeta("deep_research", {
      id: "deep_research",
      description: "Multi-step verification",
    });
    expect(customMeta.label).toBe("Deep Research");
    expect(customMeta.desc).toBe("Multi-step verification");
  });
});

describe("linear-time slug and MCP parsing", () => {
  it("handles pathological repeated dashes in slugifyBotId without backtracking", () => {
    expect(slugifyBotId("--my_Bot 01--")).toBe("my_bot-01");
    expect(slugifyBotId(`${"-".repeat(20_000)}a`)).toBe("");
    expect(slugifyBotId(`ab${"-".repeat(20_000)}`)).toBe("ab");
  });

  it("parses fenced json and scoped npm MCP names linearly", () => {
    const fenced = parseMcpServerInput(
      '```json\n{"mcpServers":{"@scope/mcp-server-demo@1.2.3":{"command":"npx","args":["-y","@scope/mcp-server-demo@1.2.3"]}}}\n```'
    );
    expect(fenced.ok).toBe(true);
    expect(fenced.servers[0]?.name).toBe("@scope/mcp-server-demo@1.2.3");

    const fromCmd = parseMcpServerInput("npx -y @modelcontextprotocol/server-github@latest");
    expect(fromCmd.ok).toBe(true);
    expect(fromCmd.servers[0]?.name).toBe("github");

    const hostile = parseMcpServerInput(`${"```"}${" ".repeat(20_000)}not-closed`);
    expect(hostile.ok).toBe(false);
  });

  it("normalizes standard mcpServers JSON payloads including Windows executable paths with spaces", () => {
    const normalized = normalizeMcpServerPayload({
      mcpServers: {
        "kimi-cu": {
          command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
          args: ["mcp"],
          type: "stdio",
        },
      },
    });
    expect(normalized).toEqual([
      {
        name: "kimi-cu",
        transport: "stdio",
        command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
        args: ["mcp"],
        description: "",
        enabled: true,
      },
    ]);

    // Windows executable with spaces and no args must not be split into bogus args
    const noArgs = normalizeMcpServerPayload({
      mcpServers: {
        "kimi-cu": {
          command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
          type: "stdio",
        },
      },
    });
    expect(noArgs[0]?.command).toBe("C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe");
    expect(noArgs[0]?.args).toBeUndefined();

    // Multi-server JSON + raw config string wrapper
    const multi = normalizeMcpServerPayload({
      config: JSON.stringify({
        mcpServers: {
          local: { command: "npx", args: ["-y", "demo-mcp"], type: "stdio" },
          remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer tok" } },
        },
      }),
    });
    expect(multi.map((s) => `${s.name}:${s.transport}`)).toEqual(["local:stdio", "remote:http"]);

    expect(() =>
      normalizeMcpServerPayload({ mcpServers: { "haoagent-hub": { url: "http://127.0.0.1:18790/mcp" } } })
    ).toThrow("保留");
    expect(() => normalizeMcpServerPayload({})).toThrow("未识别");
  });
});
