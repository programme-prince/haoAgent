import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageRecord } from "@haoagent/shared";
import {
  computeContextBreakdown,
  ContextMeter,
  formatTokenCount,
  getContextLimit,
} from "./ContextMeter.js";

function makeMsg(content: string): MessageRecord {
  const now = new Date().toISOString();
  return {
    id: "m1",
    channelId: "ch1",
    traceId: "tr1",
    parentMessageId: null,
    senderType: "user",
    senderBotId: null,
    targetBotId: null,
    hopDepth: 0,
    content,
    thought: "",
    toolCalls: [],
    attachments: [],
    status: "done",
    sourceGateway: "desktop",
    createdAt: now,
    updatedAt: now,
  };
}

describe("ContextMeter", () => {
  it("uses 1M for DeepSeek V4/Flash models and 128K for legacy DeepSeek models", () => {
    expect(getContextLimit('["deepseek-official","deepseek-flash"]', "dsh")).toBe(1_000_000);
    expect(getContextLimit('["deepseek-account","deepseek-flash"]', "dsh", "DeepSeek-V4.1-Flash")).toBe(1_000_000);
    expect(getContextLimit('["deepseek-official","deepseek-v4-pro"]', "dsh")).toBe(1_000_000);
    expect(getContextLimit("deepseek-chat", "dsh")).toBe(128_000);
    expect(getContextLimit("deepseek-reasoner", "dsh")).toBe(128_000);
    expect(getContextLimit("deepseek-v3", "dsh")).toBe(128_000);
    expect(getContextLimit(undefined, "dsh")).toBe(128_000);
    expect(getContextLimit("glm-5.3-flash", "claude-sdk")).toBe(128_000);
    expect(getContextLimit("qwen3-coder", "opencode")).toBe(128_000);
    expect(getContextLimit("kimi-k2", "opencode")).toBe(128_000);
  });

  it("explains missing TPS for turn-aggregated runtimes like DSH", () => {
    const html = renderToStaticMarkup(
      React.createElement(ContextMeter, {
        channelId: "ch1",
        busy: false,
        messages: [makeMsg("hello")],
        runtimeType: "dsh",
        modelId: '["deepseek-account","deepseek-flash"]',
        stats: {
          channelId: "ch1",
          totalDurationMs: 5000,
          activeTurnStartedAtMs: null,
          activeTurnPaused: false,
          genMs: 4000,
          toolMs: 1000,
          approvalWaitMs: 0,
          avgTtftMs: null,
          outputTps: null,
          totalInputTokens: 1000,
          totalOutputTokens: 200,
          totalCachedTokens: 0,
          cacheHitRate: 0,
          totalCostUsd: 0.01,
          hasUnpricedModels: false,
          unpricedModels: [],
          usdToCnyRate: 7.25,
          byModel: [],
          usageRecords: 1,
        },
      })
    );
    expect(html).toContain("按轮次汇总");
  });

  it("honors the selected local DSH model's declared context window", () => {
    const modelId = '["deepseek-account","deepseek-flash"]';
    const html = renderToStaticMarkup(React.createElement(ContextMeter, {
      channelId: "ch1",
      messages: [makeMsg("hello")],
      busy: false,
      runtimeType: "dsh",
      modelId,
      runtime: { type: "dsh", available: true, models: [{ id: modelId, label: "Flash", contextWindow: 256_000 }] },
    }));
    expect(html).toContain("256K");
  });

  it("honors catalog contextWindow for non-DSH runtimes and ignores invalid declaredWindow values", () => {
    const html = renderToStaticMarkup(
      React.createElement(ContextMeter, {
        channelId: "ch1",
        messages: [makeMsg("hello")],
        busy: false,
        runtimeType: "claude-sdk",
        modelId: "deepseek-flash",
        runtime: {
          type: "claude-sdk",
          available: true,
          models: [{ id: "deepseek-flash", label: "DeepSeek-V4.1-Flash", contextWindow: 512_000 }],
        },
      })
    );
    expect(html).toContain("512K");

    const invalid = computeContextBreakdown({
      messages: [makeMsg("hello")],
      runtimeType: "claude-sdk",
      modelId: "deepseek-flash",
      actualTokens: 185_000,
      declaredWindow: -100,
    });
    expect(invalid.limit).toBe(1_000_000);
    expect(invalid.percent).toBe(19);
  });

  it("reconciles generic 200K declared/catalog windows to 1M for DeepSeek V4.1 Flash without affecting other models", () => {
    for (const modelId of [
      "deepseek-v4.1-flash",
      "wb-deepseek-v4.1-flash",
      "deepseekv4.1flash",
      "opencode/deepseek-v4.1-flash-free",
    ]) {
      const fromReported = computeContextBreakdown({
        messages: [makeMsg("hello")],
        runtimeType: "codex-app",
        modelId,
        actualTokens: 100_000,
        declaredWindow: 200_000,
      });
      expect(fromReported.limit, modelId).toBe(1_000_000);
      expect(fromReported.percent, modelId).toBe(10);

      const fromCatalog = computeContextBreakdown({
        messages: [makeMsg("hello")],
        runtimeType: "opencode",
        modelId,
        actualTokens: 100_000,
        declaredWindow: null,
        catalogWindow: 200_000,
      });
      expect(fromCatalog.limit, modelId).toBe(1_000_000);
      expect(fromCatalog.percent, modelId).toBe(10);
    }

    // Stale 200K reported window falls back to non-default catalog window before 1M inference.
    const fallbackCatalog = computeContextBreakdown({
      messages: [makeMsg("hello")],
      runtimeType: "codex-app",
      modelId: "deepseek-v4.1-flash",
      actualTokens: 128_000,
      declaredWindow: 200_000,
      catalogWindow: 512_000,
    });
    expect(fallbackCatalog.limit).toBe(512_000);
    expect(fallbackCatalog.percent).toBe(25);

    // Explicit [200k] and non-DeepSeek models stay at 200K.
    expect(
      computeContextBreakdown({
        messages: [makeMsg("hello")],
        runtimeType: "claude-sdk",
        modelId: "deepseek-flash[200k]",
        actualTokens: 100_000,
        declaredWindow: 200_000,
      }).limit
    ).toBe(200_000);
    expect(
      computeContextBreakdown({
        messages: [makeMsg("hello")],
        runtimeType: "claude-sdk",
        modelId: "claude-sonnet-4-6",
        actualTokens: 100_000,
        declaredWindow: 200_000,
      }).limit
    ).toBe(200_000);
  });
  it("labels remote estimates without claiming a missing route for direct usage", () => {
    const render = (remoteCli: boolean) => renderToStaticMarkup(React.createElement(ContextMeter, {
      channelId: "ch1", messages: [makeMsg("hello")], busy: false, remoteCli, runtimeType: "codex-app",
      runtime: { type: "codex-app", available: true, models: [{ id: "r", label: "r", isDefault: true, contextWindow: 32000 }] },
    }));
    expect(render(true)).toContain("远端上下文估算");
    expect(render(true)).toContain("远端上下文不可用");
    expect(render(true)).not.toContain("实际模型未知");
    expect(render(true)).toContain("32K");
    expect(render(false)).not.toContain("远端");
  });

  it("formats token counts cleanly in K / M notation", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(1900)).toBe("1.9K");
    expect(formatTokenCount(29500)).toBe("29.5K");
    expect(formatTokenCount(200_000)).toBe("200K");
    expect(formatTokenCount(1_000_000)).toBe("1M");
  });

  it("renders only the ring (no em-dash) when there are no messages", () => {
    const html = renderToStaticMarkup(
      React.createElement(ContextMeter, {
        channelId: "ch1",
        busy: false,
        messages: [],
        runtimeType: "claude-sdk",
        modelId: "claude-sonnet-4-6",
        systemPromptText: "你是编程助手",
        mcpServerCount: 2,
      })
    );
    expect(html).toContain("ring-only");
    expect(html).not.toContain("—");
    expect(html).not.toContain('class="ctx-pct"');
    expect(html).toContain("系统提示词");
    expect(html).toContain("工具定义");
    expect(html).toContain("对话消息");
  });

  it("reconciles exact runtime tokens into system, tool defs, and conversation breakdown", () => {
    const res = computeContextBreakdown({
      messages: [makeMsg("请帮我分析这个项目的架构设计")],
      runtimeType: "claude-sdk",
      modelId: "claude-sonnet-4-6[1m]",
      systemPromptText: "你是高级架构师",
      mcpServerCount: 3,
      actualTokens: 95_700,
      declaredWindow: 1_000_000,
    });
    expect(res.hasActiveUsage).toBe(true);
    expect(res.isExactTotal).toBe(true);
    expect(res.limit).toBe(1_000_000);
    expect(res.percent).toBe(10);
    expect(res.systemTokens + res.toolDefTokens + res.conversationTokens).toBe(95_700);
    expect(res.systemTokens).toBeGreaterThan(0);
    expect(res.toolDefTokens).toBeGreaterThan(0);
    expect(res.conversationTokens).toBeGreaterThan(0);
  });

  it("scales proportionally if actual runtime tokens are smaller than baseline estimates", () => {
    const res = computeContextBreakdown({
      messages: [makeMsg("hello")],
      runtimeType: "claude-sdk",
      mcpServerCount: 5,
      actualTokens: 5_000,
      declaredWindow: 200_000,
    });
    expect(res.systemTokens + res.toolDefTokens + res.conversationTokens).toBe(5_000);
    expect(res.conversationTokens).toBeGreaterThanOrEqual(0);
  });

  it("ignores legacy aggregatedOutput in tool args during fallback estimation and honors Codex declared window", () => {
    const msg: MessageRecord = {
      ...makeMsg("review"),
      toolCalls: [
        {
          callId: "c1",
          toolName: "commandExecution",
          args: {
            type: "commandExecution",
            command: "git diff",
            aggregatedOutput: "a".repeat(400_000),
          },
          status: "completed",
          resultPreview: "a".repeat(500),
        },
      ],
    };
    const fallback = computeContextBreakdown({
      messages: [msg],
      runtimeType: "codex-app",
      modelId: "codex-auto-review",
      mcpServerCount: 2,
    });
    expect(fallback.isExactTotal).toBe(false);
    expect(fallback.conversationTokens).toBeLessThan(1_000);

    const exact = computeContextBreakdown({
      messages: [msg],
      runtimeType: "codex-app",
      modelId: "codex-auto-review",
      mcpServerCount: 2,
      actualTokens: 206_256,
      declaredWindow: 285_000,
    });
    expect(exact.isExactTotal).toBe(true);
    expect(exact.limit).toBe(285_000);
    expect(exact.percent).toBe(72);
  });

  it("renders session duration, TTFT, TPS, official cost, and cache hit rate inside the tooltip", () => {
    const html = renderToStaticMarkup(
      React.createElement(ContextMeter, {
        channelId: "ch1",
        busy: false,
        messages: [makeMsg("hello")],
        runtimeType: "claude-sdk",
        modelId: "claude-sonnet-4-6",
        currency: "CNY",
        stats: {
          channelId: "ch1",
          totalDurationMs: (113 * 60 + 6) * 1000,
          activeTurnStartedAtMs: null,
          activeTurnPaused: false,
          genMs: 1_800_000,
          toolMs: 4_200_000,
          approvalWaitMs: 600_000,
          avgTtftMs: 3800,
          outputTps: 192,
          totalInputTokens: 94_300_000,
          totalOutputTokens: 601_400,
          totalCachedTokens: 90_528_000,
          cacheHitRate: 0.96,
          totalCostUsd: 1.9214,
          hasUnpricedModels: false,
          unpricedModels: [],
          usdToCnyRate: 7.25,
          byModel: [
            {
              model: "claude-sonnet-4-6",
              runtime: "claude-sdk",
              input: 94_300_000,
              output: 601_400,
              cached: 90_528_000,
              cacheWrite: 0,
              costUsd: 1.9214,
              costSource: "reported",
            },
          ],
          usageRecords: 12,
        },
      })
    );
    expect(html).toContain("总用时");
    expect(html).toContain("113分6秒");
    expect(html).toContain("生成 30分0秒");
    expect(html).toContain("工具执行 70分0秒");
    expect(html).toContain("审批等待 10分0秒");
    expect(html).toContain("3.8秒");
    expect(html).toContain("192 tok/s");
    expect(html).toContain("¥13.93");
    expect(html).toContain("96%");
  });
});
