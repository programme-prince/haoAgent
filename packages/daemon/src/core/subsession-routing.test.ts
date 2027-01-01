import { describe, expect, it } from "vitest";
import {
  cloneDefaultSubsessionRouting,
  modelGovernanceKey,
  type RuntimeHealthInfo,
  type SubsessionRoutingPreferences,
} from "@haoagent/shared";
import {
  annotateFamilyFreshness,
  buildAvailableRuntimesSummaryForListSubsessions,
  buildLeanSubsessionPromptContext,
  detectRuntimeConnectivityError,
  extractModelFamilyVersion,
  formatAvailableModelsToolOutput,
  resolveSubsessionDispatchConfig,
} from "./subsession-routing.js";

function makeRuntimes(): RuntimeHealthInfo[] {
  return [
    {
      type: "codex-app",
      available: true,
      models: [
        {
          id: "gpt-6.2-astra",
          label: "GPT 6.2 Astra",
          providerId: "openai",
          providerLabel: "OpenAI",
          isDefault: true,
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "gpt-6.3-astra",
          label: "GPT 6.3 Astra",
          providerId: "openai",
          providerLabel: "OpenAI",
          description: "更快更便宜的新主力代码模型",
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "gpt-6.4-astra",
          label: "GPT 6.4 Astra",
          providerId: "openai",
          providerLabel: "OpenAI",
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        },
      ],
    },
    {
      type: "claude-sdk",
      available: true,
      models: [
        {
          id: "deepseek/deepseek-v3.2",
          label: "DeepSeek V3.2",
          providerId: "deepseek",
          providerLabel: "DeepSeek",
          isDefault: true,
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "trae-cn/glm-5.2[1m]",
          label: "GLM 5.2",
          providerId: "trae-cn",
          providerLabel: "Trae CN",
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "trae-cn/glm-5.3[1m]",
          label: "GLM 5.3",
          providerId: "trae-cn",
          providerLabel: "Trae CN",
          reasoningEfforts: ["low", "medium", "high"],
        },
      ],
    },
    {
      type: "opencode",
      available: true,
      models: Array.from({ length: 120 }, (_, idx) => ({
        id: idx < 60 ? `deepseek/model-${idx + 1}` : `kimi/model-${idx + 1}`,
        label: `Model ${idx + 1}`,
        providerId: idx < 60 ? "deepseek" : "kimi",
        providerLabel: idx < 60 ? "DeepSeek" : "Kimi",
        isFree: idx % 5 === 0,
        costLabel: idx % 5 === 0 ? "free" : "$0.2/$0.6",
        contextWindow: 128_000,
        reasoningEfforts: ["low", "medium", "high"] as Array<"low" | "medium" | "high">,
      })),
    },
  ];
}

describe("dynamic subsession routing, freshness inference, and anti-truncation model tool", () => {
  it("enforces the strict allowlist for implicit defaults, reused models and upgrade targets", () => {
    const routing = { ...cloneDefaultSubsessionRouting(), restrictToAllowedModels: true };
    const input = {
      primary: { runtimeType: "codex-app" as const, model: "gpt-6.3-astra" },
      bot: { runtimeType: "codex-app" as const },
      routing, availableRuntimes: makeRuntimes(),
    };
    expect(resolveSubsessionDispatchConfig(input).model).toBe("gpt-6.3-astra");
    routing.presets.fast = { runtimeType: "codex-app", model: "gpt-6.2-astra" };
    expect(resolveSubsessionDispatchConfig({ ...input, profile: "fast" }).model).toBe("gpt-6.3-astra");
    for (const extra of [{ model: "gpt-6.2-astra" }, { isReuse: true, existing: { model: "gpt-6.4-astra" } }]) {
      expect(resolveSubsessionDispatchConfig({ ...input, ...extra }).model).toBe("gpt-6.3-astra");
    }
    expect(() => resolveSubsessionDispatchConfig({ ...input, runtimeType: "claude-sdk" })).toThrow(/白名单/);
    routing.modelGovernance[modelGovernanceKey("claude-sdk", "trae-cn/glm-5.3[1m]")] = { recommended: true };
    expect(resolveSubsessionDispatchConfig({ ...input, runtimeType: "claude-sdk" }).model).toBe("trae-cn/glm-5.3[1m]");
  });

  it("detects connectivity/region failures conservatively and switches away from runtimes in cooldown", () => {
    expect(detectRuntimeConnectivityError("fetch failed: ECONNREFUSED 127.0.0.1:443")).toMatchObject({
      isUnavailable: true,
      kind: "network",
    });
    expect(detectRuntimeConnectivityError("User location is not supported for the API use.")).toMatchObject({
      isUnavailable: true,
      kind: "region",
    });
    expect(detectRuntimeConnectivityError("ENOENT: missing file")).toEqual({ isUnavailable: false });
    expect(detectRuntimeConnectivityError("vitest command timeout after 5000ms")).toEqual({ isUnavailable: false });
    expect(detectRuntimeConnectivityError("stdio connection closed")).toEqual({ isUnavailable: false });

    const runtimes: RuntimeHealthInfo[] = [
      ...makeRuntimes(),
      {
        type: "antigravity",
        available: true,
        models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro", isDefault: true }],
      },
    ];
    const unavailableRuntimes = {
      antigravity: { reason: "网络连接失败或超时", kind: "network" as const },
    };

    const switched = resolveSubsessionDispatchConfig({
      runtimeType: "antigravity",
      model: "gemini-3-pro",
      primary: { runtimeType: "opencode", model: "deepseek/model-1" },
      bot: { runtimeType: "opencode" },
      availableRuntimes: runtimes,
      unavailableRuntimes,
    });
    expect(switched.runtimeType).toBe("opencode");
    expect(switched.model).not.toBe("gemini-3-pro");
    expect(switched.routingNote).toContain("antigravity");
    expect(switched.routingNote).toContain("opencode");

    const overview = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing: cloneDefaultSubsessionRouting(),
      unavailableRuntimes,
      query: {},
    });
    expect(overview).toContain("[暂不可用/冷却中]");
    expect(overview).toContain("网络连接失败或超时");

    const detail = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing: cloneDefaultSubsessionRouting(),
      unavailableRuntimes,
      query: { runtimeType: "antigravity" },
    });
    expect(detail).toContain("暂不可用/冷却中");

    const summary = buildAvailableRuntimesSummaryForListSubsessions({
      cachedRuntimes: runtimes,
      routing: cloneDefaultSubsessionRouting(),
      unavailableRuntimes,
    });
    expect(summary.find((r) => r.runtime_type === "antigravity")).toMatchObject({
      unavailable: true,
      unavailable_reason: "网络连接失败或超时",
    });

    const restrictedRouting = cloneDefaultSubsessionRouting();
    restrictedRouting.restrictToAllowedModels = true;
    restrictedRouting.modelGovernance = {
      [modelGovernanceKey("claude-sdk", "trae-cn/glm-5.3[1m]")]: { recommended: true },
    };
    const restrictedSwitch = resolveSubsessionDispatchConfig({
      runtimeType: "antigravity",
      model: "gemini-3-pro",
      primary: { runtimeType: "antigravity", model: "gemini-3-pro" },
      bot: { runtimeType: "antigravity" },
      routing: restrictedRouting,
      availableRuntimes: [
        runtimes[runtimes.length - 1],
        runtimes[0],
        runtimes[1],
      ],
      unavailableRuntimes,
    });
    expect(restrictedSwitch.runtimeType).toBe("claude-sdk");
    expect(restrictedSwitch.model).toBe("trae-cn/glm-5.3[1m]");

    expect(() =>
      resolveSubsessionDispatchConfig({
        runtimeType: "antigravity",
        primary: { runtimeType: "antigravity" },
        bot: { runtimeType: "antigravity" },
        availableRuntimes: [runtimes[runtimes.length - 1]],
        unavailableRuntimes,
      })
    ).toThrow(/请勿反复重试/);
  });

  it("rejects a model whose lowest supported effort exceeds the ceiling", () => {
    const availableRuntimes = makeRuntimes();
    const model = availableRuntimes[0].models![0];
    model.reasoningEfforts = ["medium", "high"];
    const input = {
      primary: { runtimeType: "codex-app" as const },
      bot: { runtimeType: "codex-app" as const },
      routing: { ...cloneDefaultSubsessionRouting(), maxReasoningEffort: "low" as const },
      reasoningEffort: "high" as const, availableRuntimes,
    };
    expect(() => resolveSubsessionDispatchConfig(input)).toThrow(/上限/);
    expect(() => resolveSubsessionDispatchConfig({ ...input, reasoningEffort: undefined })).toThrow(/上限/);
    model.reasoningEfforts = ["low", "high"];
    expect(resolveSubsessionDispatchConfig(input).reasoningEffort).toBe("low");
  });

  it("extracts generic model family and versions without hardcoding vendor names", () => {
    expect(extractModelFamilyVersion("gpt-6.3-astra")).toEqual({
      familyKey: "gpt-<v>-astra",
      version: [6, 3, 0],
    });
    expect(extractModelFamilyVersion("claude-sonnet-4-6")).toEqual({
      familyKey: "claude-sonnet-<v>",
      version: [4, 6, 0],
    });
    expect(extractModelFamilyVersion("trae-cn/glm-5.3[1m]")).toEqual({
      familyKey: "trae-cn/glm-<v>[1m]",
      version: [5, 3, 0],
    });

    const runtimes = makeRuntimes();
    const freshness = annotateFamilyFreshness(
      runtimes[0].models!,
      cloneDefaultSubsessionRouting(),
      "codex-app"
    );
    expect(freshness.get("gpt-6.4-astra")?.freshness).toBe("latest");
    expect(freshness.get("gpt-6.3-astra")).toMatchObject({
      freshness: "superseded",
      supersededBy: "gpt-6.4-astra",
    });
    expect(freshness.get("gpt-6.2-astra")).toMatchObject({
      freshness: "superseded",
      supersededBy: "gpt-6.4-astra",
    });
  });

  it("keeps model-family parsing linear on long unclosed bracket suffixes", () => {
    const brackets = "[".repeat(60_000);
    const start = performance.now();
    const family = extractModelFamilyVersion(`gpt-6.3-astra${brackets}`);
    expect(family?.familyKey).toBe(`gpt-<v>-astra${brackets}`);
    expect(performance.now() - start).toBeLessThan(750);
    expect(extractModelFamilyVersion("gpt-6.3-astra[x[7.4]tail][9.8]")?.version).toEqual([6, 3, 0]);
  });

  it("does NOT force-inherit primary model by default and supports cross-Agent dynamic selection", () => {
    const res = resolveSubsessionDispatchConfig({
      runtimeType: "codex-app",
      model: "gpt-6.4-astra",
      reasoningEffort: "high",
      selectionReason: "代码审查选 Codex 同系最新 gpt-6.4-astra + high",
      primary: {
        runtimeType: "claude-sdk",
        model: "deepseek/deepseek-v3.2",
        reasoningEffort: "medium",
      },
      bot: { runtimeType: "claude-sdk" },
      routing: cloneDefaultSubsessionRouting(),
      availableRuntimes: makeRuntimes(),
    });

    expect(res).toEqual({
      runtimeType: "codex-app",
      model: "gpt-6.4-astra",
      reasoningEffort: "high",
      profile: undefined,
      selectionReason: "代码审查选 Codex 同系最新 gpt-6.4-astra + high",
      routingNote: undefined,
    });
  });

  it("rejects cross-Agent mismatched models and unknown models when target runtime has a live catalog", () => {
    expect(() =>
      resolveSubsessionDispatchConfig({
        runtimeType: "codex-app",
        model: "deepseek/deepseek-v3.2",
        primary: { runtimeType: "claude-sdk", model: "deepseek/deepseek-v3.2" },
        bot: { runtimeType: "claude-sdk" },
        routing: cloneDefaultSubsessionRouting(),
        availableRuntimes: makeRuntimes(),
      })
    ).toThrow(/属于引擎 "claude-sdk".*不属于目标引擎 "codex-app"/);

    expect(() =>
      resolveSubsessionDispatchConfig({
        runtimeType: "codex-app",
        model: "nonexistent-model-9.9",
        primary: { runtimeType: "codex-app" },
        bot: { runtimeType: "codex-app" },
        routing: cloneDefaultSubsessionRouting(),
        availableRuntimes: makeRuntimes(),
      })
    ).toThrow(/list_available_models/);
  });

  it("auto-upgrades hidden old models to their newest non-hidden sibling and clamps reasoningEffort", () => {
    const routing: SubsessionRoutingPreferences = {
      ...cloneDefaultSubsessionRouting(),
      maxReasoningEffort: "high",
      modelGovernance: {
        [modelGovernanceKey("codex-app", "gpt-6.2-astra")]: { hidden: true },
        [modelGovernanceKey("codex-app", "gpt-6.4-astra")]: { hidden: true },
      },
    };

    const res = resolveSubsessionDispatchConfig({
      runtimeType: "codex-app",
      model: "gpt-6.2-astra",
      reasoningEffort: "xhigh",
      primary: { runtimeType: "claude-sdk", model: "deepseek/deepseek-v3.2" },
      bot: { runtimeType: "claude-sdk" },
      routing,
      availableRuntimes: makeRuntimes(),
    });

    expect(res.model).toBe("gpt-6.3-astra");
    expect(res.reasoningEffort).toBe("high");
    expect(res.routingNote).toContain("已拦截隐藏旧模型 gpt-6.2-astra，改用 gpt-6.3-astra");
    expect(res.routingNote).toContain("xhigh→high");
  });

  it("routes DeepSeek Harness as an interactive runtime and lists its opaque model values", () => {
    const modelId = '["deepseek-official","deepseek-v4-pro"]';
    const runtimes: RuntimeHealthInfo[] = [
      {
        type: "dsh",
        available: true,
        models: [
          {
            id: modelId,
            label: "DeepSeek-V4-Pro",
            providerId: "deepseek-official",
            providerLabel: "DeepSeek API",
            isDefault: true,
          },
        ],
      },
    ];
    const routing = cloneDefaultSubsessionRouting();
    const resolved = resolveSubsessionDispatchConfig({
      runtimeType: "dsh",
      primary: { runtimeType: "claude-sdk" },
      bot: { runtimeType: "claude-sdk" },
      availableRuntimes: runtimes,
    });
    expect(resolved.runtimeType).toBe("dsh");
    const output = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      query: { runtimeType: "dsh" },
    });
    expect(output).toContain("DeepSeek Harness");
    expect(output).toContain("DeepSeek-V4-Pro");
  });

  it("list_available_models overview stays compact (<2KB) while detail mode paginates ALL 120 models with zero silent truncation", () => {
    const runtimes = makeRuntimes();
    const routing: SubsessionRoutingPreferences = {
      ...cloneDefaultSubsessionRouting(),
      routingGuidance: "轻量任务优先用 OpenCode 免费模型",
    };

    // Mode A: Overview across all 3 Agents (total 126 models) stays compact
    const overview = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      primary: { runtimeType: "claude-sdk", model: "deepseek/deepseek-v3.2", reasoningEffort: "medium" },
      query: {},
    });
    expect(overview.length).toBeLessThan(2200);
    expect(overview).toContain("codex-app");
    expect(overview).toContain("claude-sdk");
    expect(overview).toContain("opencode");
    expect(overview).toContain("DeepSeek(60)");
    expect(overview).toContain("Kimi(60)");

    // Mode B: Paginate through ALL 120 opencode models with pageSize=50
    const page1 = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      query: { runtimeType: "opencode", page: 1, pageSize: 50 },
    });
    const page2 = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      query: { runtimeType: "opencode", page: 2, pageSize: 50 },
    });
    const page3 = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      query: { runtimeType: "opencode", page: 3, pageSize: 50 },
    });

    expect(page1).toContain("第 1/3 页，展示 1-50 / 共 120 个");
    expect(page1).toContain('page=2');
    expect(page2).toContain("第 2/3 页，展示 51-100 / 共 120 个");
    expect(page3).toContain("第 3/3 页，展示 101-120 / 共 120 个");

    const allIds = new Set<string>();
    for (const page of [page1, page2, page3]) {
      for (const m of page.matchAll(/^- `([^`]+)`/gm)) {
        allIds.add(m[1]);
      }
    }
    expect(allIds.size).toBe(120);

    // Filter by provider + latest_only
    const codexLatest = formatAvailableModelsToolOutput({
      cachedRuntimes: runtimes,
      routing,
      query: { runtimeType: "codex-app", latestOnly: true },
    });
    expect(codexLatest).toContain("gpt-6.4-astra");
    expect(codexLatest).toContain("同系最新");
    expect(codexLatest).not.toContain("gpt-6.2-astra");
    expect(codexLatest).toContain("已折叠 2 个同系旧版");
  });

  it("keeps system prompt lean without dumping raw model lists", () => {
    const lean = buildLeanSubsessionPromptContext({
      cachedRuntimes: makeRuntimes(),
      routing: {
        ...cloneDefaultSubsessionRouting(),
        routingGuidance: "小任务用 OpenCode 免费模型",
      },
      primary: { runtimeType: "claude-sdk", model: "deepseek/deepseek-v3.2", reasoningEffort: "medium" },
    });
    expect(lean.length).toBeLessThan(600);
    expect(lean).toContain("list_available_models");
    expect(lean).toContain("opencode`(120 模型)");
    expect(lean).toContain("小任务用 OpenCode 免费模型");
    expect(lean).not.toContain("deepseek/model-1");
    expect(lean).not.toContain("gpt-6.2-astra");
  });
});
