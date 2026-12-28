import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_WINDOW,
  getContextLimit,
  inferExplicitContextWindow,
  inferModelContextWindow,
} from "./context-window.js";

describe("context-window", () => {
  it("infers 1M for DeepSeek V4 / Flash variants without [1m] suffix", () => {
    const cases: Array<[string, string?]> = [
      ["deepseek-flash"],
      ["provider/deepseek-flash"],
      ["deepseek/deepseek-flash"],
      ["deepseek-official/deepseek-flash"],
      ["deepseek-v4"],
      ["deepseek-v4-pro"],
      ["deepseek-v4-flash"],
      ["deepseek-v4.1-flash"],
      ["DeepSeek-V4.1-Flash"],
      ["deepseek-v4.1-flash-max"],
      ["deepseek_v4_flash"],
      ["deepseek-v4-1-flash"],
      ["group/wb-deepseek-v4.1-flash"],
      ['["deepseek-official","deepseek-flash"]'],
      ['["deepseek-account","deepseek-flash"]', "DeepSeek-V4.1-Flash"],
      ["deepseek/v4-pro"],
      ["deepseek/flash"],
      ["openrouter/deepseek/v4-pro"],
      ["openrouter/deepseek/v4.1-flash"],
      ["deepseek_flash_max"],
      ["wb_deepseek_v4.1_flash"],
      ["deepseek-flash/"],
    ];
    for (const [modelId, label] of cases) {
      expect(inferModelContextWindow(modelId, label), modelId).toBe(1_000_000);
      expect(getContextLimit(modelId, "claude-sdk", label), modelId).toBe(1_000_000);
    }
  });

  it("honors explicit [1m] and [Nk] window tags before family heuristics", () => {
    expect(inferModelContextWindow("routing[1m]")).toBe(1_000_000);
    expect(inferModelContextWindow("claude-opus-4-6[1m]")).toBe(1_000_000);
    expect(inferModelContextWindow("model-1m")).toBe(1_000_000);
    expect(inferModelContextWindow("deepseek-chat_1m")).toBe(1_000_000);
    expect(inferModelContextWindow("deepseek-flash[200k]")).toBe(200_000);
    expect(inferModelContextWindow("deepseek-v4-flash-128k")).toBe(128_000);
    expect(inferModelContextWindow("deepseek-flash_128k")).toBe(128_000);
    expect(inferModelContextWindow("deepseek-chat[1m]")).toBe(1_000_000);
    expect(inferModelContextWindow("proxy-128k/deepseek-flash")).toBe(1_000_000);
    expect(inferModelContextWindow("proxy-1m/deepseek-chat")).toBe(128_000);
    expect(inferExplicitContextWindow("proxy-1m/deepseek-chat")).toBeNull();
    expect(inferExplicitContextWindow("claude-opus-4-6[1m]")).toBe(1_000_000);
    expect(inferExplicitContextWindow("claude-sonnet-4-6")).toBeNull();
    expect(inferModelContextWindow("model-21m")).toBeNull();
    expect(inferModelContextWindow("model-1mb")).toBeNull();
    expect(inferModelContextWindow("custom-16k")).toBe(16_000);
    expect(inferModelContextWindow("custom-8k")).toBeNull();
  });

  it("keeps legacy DeepSeek models at 128K and avoids false positives", () => {
    const legacy = [
      "deepseek-chat",
      "deepseek-reasoner",
      "deepseek-v3",
      "deepseek-v3.2",
      "deepseek-v3-flash",
      "deepseek-r1",
      "deepseek-r1-0528",
      "deepseek-v2.5",
      "deepseek-coder",
      "deepseek/chat",
      "deepseek/v3",
      "openrouter/deepseek/r1",
      "openrouter/deepseek/chat",
      "deepseek-flash2",
      "deepseek-v40-custom",
      '["deepseek-official","deepseek-chat"]',
    ];
    for (const modelId of legacy) {
      expect(inferModelContextWindow(modelId), modelId).toBe(128_000);
    }

    expect(inferModelContextWindow("deepseek-official/custom-declared")).toBeNull();
    expect(inferModelContextWindow('["deepseek-official","custom-declared"]', "Custom")).toBeNull();
    expect(getContextLimit("deepseek-official/custom-declared", "dsh")).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  it("preserves existing non-DeepSeek model family rules and avoids false matches", () => {
    expect(inferModelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(inferModelContextWindow("google/gemini-3-flash")).toBe(1_000_000);
    expect(inferModelContextWindow("gemini-proxy/claude-sonnet-4-6")).toBe(200_000);
    expect(inferModelContextWindow("glm-5.3-flash")).toBe(128_000);
    expect(inferModelContextWindow("qwen3-coder")).toBe(128_000);
    expect(inferModelContextWindow("kimi-k2")).toBe(128_000);
    expect(inferModelContextWindow("moonshot-v1")).toBe(128_000);
    expect(inferModelContextWindow("gpt-5")).toBe(400_000);
    expect(inferModelContextWindow("gpt-5.1-codex")).toBe(400_000);
    expect(inferModelContextWindow("gpt-6")).toBe(400_000);
    expect(inferModelContextWindow("codex-auto-review")).toBe(272_000);
    expect(inferModelContextWindow("o3-mini")).toBe(272_000);
    expect(inferModelContextWindow("o4-mini")).toBe(272_000);
    expect(inferModelContextWindow("claude-sonnet-4-6")).toBe(200_000);
    expect(inferModelContextWindow("opus-4.6")).toBe(200_000);
    expect(inferModelContextWindow("haiku-4.5")).toBe(200_000);

    expect(inferModelContextWindow("other")).toBeNull();
    expect(inferModelContextWindow("foo3")).toBeNull();
    expect(inferModelContextWindow("proto4")).toBeNull();
    expect(inferModelContextWindow("v1mini")).toBeNull();
    expect(inferModelContextWindow("")).toBeNull();
    expect(inferModelContextWindow(undefined)).toBeNull();
  });

  it("applies runtime fallback only when model does not determine the window", () => {
    expect(getContextLimit(undefined, "dsh")).toBe(128_000);
    expect(getContextLimit(undefined, "codex-app")).toBe(272_000);
    expect(getContextLimit(undefined, "claude-sdk")).toBe(200_000);
    expect(getContextLimit("other", "codex-app")).toBe(272_000);
    expect(getContextLimit("other", "dsh")).toBe(200_000);
    expect(getContextLimit("other", undefined)).toBe(200_000);
    expect(getContextLimit("deepseek-flash", "claude-sdk")).toBe(1_000_000);
    expect(getContextLimit("deepseek-flash", "codex-app")).toBe(1_000_000);
  });
});
