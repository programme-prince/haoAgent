import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageTimeline } from "./ActivityTrace.js";

function renderTimeline(overrides: Partial<React.ComponentProps<typeof MessageTimeline>> = {}) {
  return renderToStaticMarkup(React.createElement(MessageTimeline, {
    messageId: "test-message",
    status: "done",
    content: "已用搜索结果完成回答。",
    thought: "先搜索，再尝试抓取。",
    toolCalls: [
      { callId: "search", toolName: "WebSearch", args: {}, status: "completed" },
      { callId: "fetch", toolName: "WebFetch", args: {}, status: "error" },
    ],
    mentionTokens: [],
    ...overrides,
  }));
}

describe("MessageTimeline turn outcome", () => {
  it("keeps the summary neutral when a tool failed and the Bot finished with a reply", () => {
    const html = renderTimeline();
    expect(html).toContain('class="activity-status-dot ok"');
    expect(html).toContain("已用搜索结果完成回答。");
    expect(html).not.toContain("activity-summary-outcome");
  });

  it.each([
    { status: "error", content: "任务失败", tone: "err", label: "执行失败" },
    { status: "cancelled", content: "已有部分内容", tone: "warn", label: "已中断" },
    { status: "done", content: "", tone: "warn", label: "未生成回复" },
  ] as const)("shows $label from the turn outcome", ({ status, content, tone, label }) => {
    const html = renderTimeline({ status, content });
    expect(html).toContain(`class="activity-status-dot ${tone}"`);
    expect(html).toContain(label);
  });

  it("counts an attachment as a result without a text reply", () => {
    const html = renderTimeline({ content: "", hasAttachments: true });
    expect(html).toContain('class="activity-status-dot ok"');
    expect(html).not.toContain("未生成回复");
  });
});
