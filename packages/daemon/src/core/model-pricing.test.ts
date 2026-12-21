import { describe, expect, it } from "vitest";
import {
  buildModelLookupKeys,
  calculateTokenCostUsd,
  isExplicitlyFreeModel,
  ModelPricingService,
  parseModelsDevPayload,
} from "./model-pricing.js";

describe("model-pricing", () => {
  it("normalizes provider prefixes, date suffixes, modifiers, and Anthropic order variants", () => {
    const keys = buildModelLookupKeys("openrouter/anthropic/claude-sonnet-4.5-20250929[1m]");
    expect(keys).toContain("claude-sonnet-4-5");
    expect(buildModelLookupKeys("claude-4-5-sonnet")).toContain("claude-sonnet-4-5");
    expect(buildModelLookupKeys("openai/gpt-5.3-codex")).toContain("gpt-5.3-codex");
    // Routing groups (`group/*`) and virtual Antigravity Orchestrator IDs must NEVER be guessed
    expect(buildModelLookupKeys("group/wb-deepseek-v4.1-flash[1m]")).toEqual([]);
    expect(buildModelLookupKeys("group/trae-group[1m]")).toEqual([]);
    expect(buildModelLookupKeys("gemini-pro-orchestrator-neon")).toEqual([]);
    expect(buildModelLookupKeys("orchestrator")).toEqual([]);
    // Non-group prefixed model IDs still normalize cleanly
    expect(buildModelLookupKeys("trae-cn/glm-5.3-flash[1m]")).toContain("glm-5.3-flash");
    expect(buildModelLookupKeys("deepseek-v4.1-flash-max")).toContain("deepseek-flash");
    expect(buildModelLookupKeys("opus 5.5")).toContain("claude-opus-5-5");
    expect(buildModelLookupKeys("gemini 4 neon")).toContain("gemini-4-neon");
    expect(buildModelLookupKeys("gemini-neon-high")).toContain("gemini-4-neon");
    expect(buildModelLookupKeys("gemini-carbon-high")).toContain("gemini-4-carbon");
    expect(buildModelLookupKeys("gemini-4-helium-high")).toContain("gemini-helium");
    expect(isExplicitlyFreeModel("opencode/hy4-flash-free")).toBe(true);
    expect(isExplicitlyFreeModel("openrouter/deepseek/deepseek-r1:free")).toBe(true);
    expect(isExplicitlyFreeModel("claude-sonnet-4-6")).toBe(false);
  });

  it("does not apply the >200K long-context tier to aggregated multi-request rows", () => {
    const svc = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });
    const aggregatedCost = svc.resolveUsageCost({
      model: "claude-sonnet-4-6",
      runtime: "claude-sdk",
      input: 300_000,
      output: 1_000,
      cached: 250_000,
      cacheWrite: 10_000,
      aggregated: true,
    });
    expect(aggregatedCost.source).toBe("builtin");
    // 40k uncached*3 + 250k*0.3 + 10k*3.75 + 1k*15 = 0.12 + 0.075 + 0.0375 + 0.015 = 0.2475
    expect(aggregatedCost.costUsd).toBeCloseTo(0.2475, 6);
  });

  it("calculates uncached input, cache read, cache write, and output tokens accurately", () => {
    // Claude Sonnet 4.6: $3/M in, $15/M out, $0.3/M cacheRead, $3.75/M cacheWrite
    const usd = calculateTokenCostUsd(
      { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      1_000_000, // total input = 100k uncached + 800k cacheRead + 100k cacheWrite
      100_000,
      800_000,
      100_000
    );
    // 0.1*3 + 0.8*0.3 + 0.1*3.75 + 0.1*15 = 0.3 + 0.24 + 0.375 + 1.5 = 2.415
    expect(usd).toBeCloseTo(2.415, 6);
  });

  it("prioritizes reported cost, then catalog, then builtin, and returns unknown for unpriced custom models", () => {
    const svc = new ModelPricingService({ disableNetworkSync: true, opencodeCatalogPath: "" });

    // P1: reported cost wins for Claude models on claude-sdk
    expect(
      svc.resolveUsageCost({
        model: "claude-sonnet-4-6",
        runtime: "claude-sdk",
        input: 100_000,
        output: 10_000,
        reportedCostUsd: 0.42,
      })
    ).toEqual({ costUsd: 0.42, source: "reported" });

    // Non-Claude model running through claude-sdk MUST ignore Claude Code's bogus Opus fallback costUSD
    const dsThroughClaude = svc.resolveUsageCost({
      model: "deepseek/deepseek-flash[1m]",
      runtime: "claude-sdk",
      input: 22_383,
      output: 36,
      cached: 0,
      reportedCostUsd: 0.112815,
    });
    expect(dsThroughClaude.source).toBe("builtin");
    expect(dsThroughClaude.costUsd).toBeCloseTo(0.00337905, 6);

    // Custom OpenCode provider reporting cost=0 for a paid model falls through to official pricing
    const zeroReportedPaid = svc.resolveUsageCost({
      model: "deepseek/deepseek-flash",
      runtime: "opencode",
      input: 22_383,
      output: 36,
      reportedCostUsd: 0,
    });
    expect(zeroReportedPaid.source).toBe("builtin");
    expect(zeroReportedPaid.costUsd).toBeCloseTo(0.00337905, 6);

    // Free models resolve to $0
    expect(
      svc.resolveUsageCost({
        model: "opencode/hy4-flash-free",
        input: 100_000,
        output: 10_000,
      })
    ).toEqual({ costUsd: 0, source: "catalog" });

    // P2: synced catalog overrides builtin
    const parsed = parseModelsDevPayload({
      deepseek: {
        models: {
          "deepseek-chat": {
            cost: { input: 0.2, output: 0.4, cache_read: 0.02 },
          },
        },
      },
    });
    svc.loadCatalogEntries(parsed);
    const catalogRes = svc.resolveUsageCost({
      model: "deepseek/deepseek-chat",
      input: 1_000_000,
      output: 500_000,
      cached: 500_000,
    });
    expect(catalogRes.source).toBe("catalog");
    // 0.5*0.2 + 0.5*0.02 + 0.5*0.4 = 0.1 + 0.01 + 0.2 = 0.31
    expect(catalogRes.costUsd).toBeCloseTo(0.31, 6);

    // P3: builtin fallback
    const builtinRes = svc.resolveUsageCost({
      model: "gpt-5.3-codex",
      input: 1_000_000,
      output: 100_000,
      cached: 900_000,
    });
    expect(builtinRes.source).toBe("builtin");
    // 0.1*1.75 + 0.9*0.175 + 0.1*14 = 0.175 + 0.1575 + 1.4 = 1.7325
    expect(builtinRes.costUsd).toBeCloseTo(1.7325, 6);

    // Builtin Gemini 4 / Helium pricing resolves offline for both effort-suffixed and short codenames
    const neonRes = svc.resolveUsageCost({
      model: "gemini-4-neon-high",
      runtime: "antigravity",
      input: 132_372,
      output: 2_842,
      cached: 130_238,
    });
    expect(neonRes.source).toBe("builtin");
    expect(neonRes.costUsd).toBeCloseTo(0.0685677, 6);

    const heliumRes = svc.resolveUsageCost({
      model: "gemini-helium-high",
      runtime: "antigravity",
      input: 114_139,
      output: 265,
      cached: 0,
    });
    expect(heliumRes.source).toBe("builtin");
    expect(heliumRes.costUsd).toBeCloseTo(0.173196, 6);

    // Virtual orchestrator model stays unknown until resolved to concrete planner/executor models
    expect(
      svc.resolveUsageCost({
        model: "gemini-pro-orchestrator-neon",
        runtime: "antigravity",
        input: 100_000,
        output: 1_000,
        cached: 90_000,
      })
    ).toEqual({ costUsd: null, source: "unknown" });

    // Unknown custom model -> null
    expect(
      svc.resolveUsageCost({
        model: "my-private-local-llm-7b",
        input: 10_000,
        output: 2_000,
      })
    ).toEqual({ costUsd: null, source: "unknown" });

    // Routing groups (`group/*`) must stay unknown unless resolved to an actual served model
    expect(
      svc.resolveUsageCost({
        model: "group/wb-deepseek-v4.1-flash[1m]",
        runtime: "claude-sdk",
        input: 22_374,
        output: 105,
        cached: 1_408,
      })
    ).toEqual({ costUsd: null, source: "unknown" });

    // Resolved served model prefers first-party DeepSeek price over discounted resellers
    svc.loadCatalogEntries(
      parseModelsDevPayload({
        korouter: {
          models: {
            "deepseek-v4.1-flash": { cost: { input: 0.066, output: 0.264, cache_read: 0.00132 } },
          },
        },
        deepseek: {
          models: {
            "deepseek-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
          },
        },
      })
    );
    const resolvedRes = svc.resolveUsageCost({
      model: "deepseek-v4.1-flash-max",
      runtime: "claude-sdk",
      input: 22_374,
      output: 105,
      cached: 1_408,
    });
    expect(resolvedRes.source).toBe("catalog");
    // (20966*0.15 + 1408*0.003 + 105*0.6) / 1e6 = 0.003212124
    expect(resolvedRes.costUsd).toBeCloseTo(0.003212, 5);
  });
});
