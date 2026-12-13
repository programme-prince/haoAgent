import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageRecord, MessageRevisionRecord } from "@haoagent/shared";
import { MarkdownContent } from "./MarkdownContent.js";
import { MessageRevisionDrawer } from "./MessageRevisionOverlay.js";

describe("revision highlight rendering", () => {
  const sampleRevision: MessageRevisionRecord = {
    id: "rev_1",
    messageId: "msg_1",
    channelId: "ch_1",
    selectedText: "会话 → 活动记录",
    userInstruction: '我希望的是"会话 → hook记录"',
    assistantNote: "已将入口改为「会话 → hook记录」。",
    patches: [
      {
        originalMarkdown: "**会话 → 活动记录**",
        revisedMarkdown: "**会话 → hook记录**",
        originalText: "会话 → 活动记录",
        revisedText: "会话 → hook记录",
        prefixContext: "首版主入口",
        suffixContext: "显示本轮触发了哪些 Hook",
      },
    ],
    status: "applied",
    syncedToRuntime: true,
    createdAt: "2026-12-13T11:30:00.000Z",
  };

  it("wraps only the revised table cell text with a revision mark without breaking table or bold syntax", () => {
    const md = [
      "| 位置 | 用途 |",
      "| --- | --- |",
      "| **项目设置 → Hooks** | 首版主入口 |",
      "| **会话 → hook记录** | 显示本轮触发了哪些 Hook |",
      "",
      "```ts",
      'const label = "会话 → hook记录";',
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content: md,
        revisions: [sampleRevision],
      })
    );

    expect(html).toContain('<table>');
    expect(html).toContain('<strong><mark class="msg-revision-mark" data-revision-id="rev_1"');
    expect(html).toContain('data-revision-end="true"');
    // 代码块内不应被误标高亮
    const markMatches = html.match(/class="msg-revision-mark"/g) ?? [];
    expect(markMatches).toHaveLength(1);
  });

  it("does not highlight reverted revisions", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content: "| **会话 → hook记录** | 说明 |",
        revisions: [{ ...sampleRevision, status: "reverted" }],
      })
    );
    expect(html).not.toContain("msg-revision-mark");
  });

  it("renders a collapsed low-profile drawer trigger for revised messages", () => {
    const message: MessageRecord = {
      id: "msg_1",
      channelId: "ch_1",
      traceId: "trc_1",
      parentMessageId: null,
      senderType: "bot",
      senderBotId: "bot_1",
      targetBotId: null,
      hopDepth: 0,
      content: "正文",
      thought: "",
      toolCalls: [],
      attachments: [],
      status: "done",
      sourceGateway: "desktop",
      createdAt: "2026-12-13T11:00:00.000Z",
      updatedAt: "2026-12-13T11:01:00.000Z",
      revisions: [sampleRevision],
    };

    const html = renderToStaticMarkup(
      React.createElement(MessageRevisionDrawer, {
        message,
        onRevert: async () => {},
      })
    );
    expect(html).toContain("已修订 1 处");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("msg-revision-timeline");
  });
});
