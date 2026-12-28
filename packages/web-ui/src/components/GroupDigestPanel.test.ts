import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { computeContextBreakdown } from "./ContextMeter.js";
import { GroupDigestMeter, resolveGroupMasterWatermark } from "./GroupDigestPanel.js";

describe("GroupDigestPanel watermark", () => {
  it("shows 1M (not 200K) for claude-sdk + deepseek-flash even when usage.window is null", () => {
    const usage = { tokens: 185_000, window: null, lastCompaction: null };
    const wm = resolveGroupMasterWatermark({
      usage,
      modelId: "deepseek-flash",
      runtimeType: "claude-sdk",
    });
    expect(wm.windowLimit).toBe(1_000_000);
    expect(wm.percent).toBe(19);

    const meter = computeContextBreakdown({
      messages: [],
      modelId: "deepseek-flash",
      runtimeType: "claude-sdk",
      actualTokens: usage.tokens,
      declaredWindow: usage.window,
    });
    expect(wm.windowLimit).toBe(meter.limit);
    expect(wm.percent).toBe(meter.percent);

    const html = renderToStaticMarkup(
      React.createElement(GroupDigestMeter, {
        epoch: 1,
        usage,
        masterModelId: "deepseek-flash",
        masterRuntimeType: "claude-sdk",
      })
    );
    expect(html).toContain("185K / 1M (19%)");
    expect(html).not.toContain("200K");
    expect(html).not.toContain("92%");
    expect(html).not.toContain("93%");
  });

  it("prefers reported usage.window, then catalog contextWindow, then shared model inference", () => {
    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 185_000, window: 512_000, lastCompaction: null },
        modelId: "deepseek-flash",
        runtimeType: "claude-sdk",
      })
    ).toMatchObject({ windowLimit: 512_000, percent: 36 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 128_000, window: null, lastCompaction: null },
        modelId: '["deepseek-official","deepseek-flash"]',
        runtimeType: "dsh",
        runtime: {
          type: "dsh",
          available: true,
          models: [
            {
              id: '["deepseek-official","deepseek-flash"]',
              label: "DeepSeek-V4.1-Flash",
              contextWindow: 256_000,
            },
          ],
        },
      })
    ).toMatchObject({ windowLimit: 256_000, percent: 50 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 64_000, window: null, lastCompaction: null },
        modelId: "deepseek-chat",
        runtimeType: "dsh",
      })
    ).toMatchObject({ windowLimit: 128_000, percent: 50 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 50_000, window: null, lastCompaction: null },
      })
    ).toMatchObject({ windowLimit: 200_000, percent: 25 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 100_000, window: 200_000, lastCompaction: null },
        modelId: "deepseekv4.1flash",
        runtimeType: "codex-app",
      })
    ).toMatchObject({ windowLimit: 1_000_000, percent: 10 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 100_000, window: null, lastCompaction: null },
        modelId: "wb-deepseek-v4.1-flash",
        runtimeType: "opencode",
        runtime: {
          type: "opencode",
          available: true,
          models: [{ id: "wb-deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", contextWindow: 200_000 }],
        },
      })
    ).toMatchObject({ windowLimit: 1_000_000, percent: 10 });

    expect(
      resolveGroupMasterWatermark({
        usage: { tokens: 100_000, window: 200_000, lastCompaction: null },
        modelId: "claude-sonnet-4-6",
        runtimeType: "claude-sdk",
      })
    ).toMatchObject({ windowLimit: 200_000, percent: 50 });
  });

  it("renders disconnected state when usage tokens are unavailable", () => {
    const html = renderToStaticMarkup(
      React.createElement(GroupDigestMeter, {
        epoch: 2,
        usage: null,
        masterModelId: "deepseek-flash",
        masterRuntimeType: "claude-sdk",
      })
    );
    expect(html).toContain("Epoch #2");
    expect(html).toContain("width:0%");
    expect(html).not.toContain("/ 1M");
  });
});
