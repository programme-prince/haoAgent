import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { MessageRecord, MessageRevisionRecord } from "@haoagent/shared";
import { MarkdownContent } from "./MarkdownContent.js";
import { MessageRevisionDrawer } from "./MessageRevisionOverlay.js";
import {
  buildQuotePreview,
  formatQuotedReplyMarkdown,
  formatQuotePreviewLine,
} from "./revision-highlight.js";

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

  function renderRevision(content: string, revisedMarkdown: string, revisedText = revisedMarkdown) {
    const patch = {
      ...sampleRevision.patches[0],
      originalMarkdown: "$$f(x)$$",
      revisedMarkdown,
      revisedText,
      prefixContext: "",
      suffixContext: "",
    };
    return renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content,
        revisions: [{ ...sampleRevision, patches: [patch] }],
      })
    );
  }

  it("marks a formula replaced by bold prose, paragraphs, math and a list in the original body", () => {
    const replacement = [
      "**一句话：在 $x$ 处展开。**",
      "",
      "逐段读这个式子：",
      "$$\\underbrace{f(x)}_{求值}=\\sum_{n=0}^\\infty a_n$$",
      "",
      "- $a$：展开点",
      "- $x$：目标点",
      "",
      "**直观类比**：积木。",
    ].join("\n");
    const content = "## 原标题 $x$\n\n" + replacement + "\n\n原文结尾";
    const html = renderRevision(content, replacement, replacement.replaceAll("**", ""));
    const marks = [...html.matchAll(/<mark ([^>]*)>([\s\S]*?)<\/mark>/g)];
    expect(marks.map(([, , body]) => body.startsWith("<span") ? "math" : body)).toEqual([
      "一句话：在 ", "math", " 处展开。", "逐段读这个式子：", "math",
      "math", "：展开点", "math", "：目标点", "直观类比", "：积木。",
    ]);
    for (const [, attrs] of marks) {
      expect(attrs).toContain('data-revision-id="rev_1" data-revision-patch="0"');
    }
    expect(marks[4][2]).toContain('class="katex-display"');
    expect(marks[4][2]).toContain('encoding="application/x-tex"');
    expect(marks.at(-1)?.[1]).toContain('data-revision-end="true"');
    expect(html.match(/data-revision-end/g)).toHaveLength(1);
    // 去掉修订外壳后，公式、列表、相邻原文应与无修订时完全一致。
    expect(html.replace(/<\/?mark\b[^>]*>/g, "")).toBe(
      renderToStaticMarkup(React.createElement(MarkdownContent, { content }))
    );
  });

  it.each(["$x^2$", "\\(x^2\\)", "$$x^2$$", "\\[x^2\\]"])(
    "keeps %s as a single locatable KaTeX expression",
    (formula) => {
      const html = renderRevision("前文\n" + formula + "\n后文", formula);
      expect(html).toMatch(/<mark [^>]*data-revision-end="true"[^>]*><span class="katex/);
      expect(html.match(/<mark /g)).toHaveLength(1);
      expect(html.match(/<annotation /g)).toHaveLength(1);
    }
  );

  it("targets the right duplicate formula, preserves patch indices and removes marks on undo", () => {
    const content = "保留 $x$。修订 $x$。结论：**收敛**。\n\n```tex\n$x$\n```";
    const patch = sampleRevision.patches[0];
    const rev = {
      ...sampleRevision,
      patches: [
        { ...patch, revisedMarkdown: "$x$", revisedText: "$x$", prefixContext: "修订", suffixContext: "。结论" },
        { ...patch, revisedMarkdown: "**收敛**", revisedText: "收敛", prefixContext: "结论：", suffixContext: "。" },
      ],
    };
    const render = (revisions: MessageRevisionRecord[]) =>
      renderToStaticMarkup(React.createElement(MarkdownContent, { content, revisions }));
    const html = render([rev]);
    expect(html).toMatch(/保留 <span class="katex"/);
    expect(html).toMatch(/修订 <mark [^>]*data-revision-patch="0"[^>]*><span class="katex"/);
    expect(html).toMatch(/<strong><mark [^>]*data-revision-patch="1"[^>]*>收敛<\/mark><\/strong>/);
    expect(html.match(/<mark /g)).toHaveLength(2);
    expect(render([{ ...rev, status: "reverted" }])).toBe(render([]));
  });

  it("keeps neighboring text out of a partial edit next to escaped Markdown", () => {
    const html = renderRevision("前文 &amp; **说明**：A &amp; 新值，后文", "新值");
    expect(html).toMatch(/A &amp; <mark [^>]*>新值<\/mark>，后文/);
  });

  it("marks text on both sides of soft breaks without marking generated separators", () => {
    const replacement = "第一行\n第二行 $x$\n第三行\n末行";
    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content: replacement,
        preserveLineBreaks: true,
        revisions: [{
          ...sampleRevision,
          patches: [{ ...sampleRevision.patches[0], revisedMarkdown: replacement, revisedText: replacement }],
        }],
      })
    );
    expect(html.match(/<br\/>/g)).toHaveLength(3);
    expect(html.match(/<mark /g)).toHaveLength(5);
    expect(html).toMatch(/<mark [^>]*>第一行<\/mark>/);
    expect(html).toMatch(/<mark [^>]*data-revision-end="true"[^>]*>末行<\/mark>/);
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

  it("formats nested LaTeX fractions and symbols into readable single-line previews", () => {
    const cauchy = "$R_n(x)=\\dfrac{f^{(n+1)}(\\xi)}{n!}(x-\\xi)^n(x-a)$";
    expect(formatQuotePreviewLine(cauchy)).toBe("R_n(x)=f^(n+1)(ξ)/n!(x-ξ)^n(x-a)");

    const taylor = "$$ f(x)=\\sum_{k=0}^{n}\\frac{f^{(k)}(a)}{k!}(x-a)^k $$";
    expect(formatQuotePreviewLine(taylor)).toBe("f(x)=∑_k=0^nf^(k)(a)/k!(x-a)^k");
  });

  it("avoids cutting inside a LaTeX formula when building quote previews", () => {
    const longFormula = `前缀说明 $$ f(x) = \\sum_{k=0}^{n} \\frac{f^{(k)}(a)}{k!}(x-a)^k + R_n(x) $$ 后续文字`;
    const preview = buildQuotePreview(longFormula, 40);
    expect(preview).toContain("$$ f(x) = \\sum_{k=0}^{n} \\frac{f^{(k)}(a)}{k!}(x-a)^k + R_n(x) $$");
    expect(preview.endsWith("…")).toBe(true);
  });

  it("formats block-math quoted replies so KaTeX renders display math inside blockquote", () => {
    const md = formatQuotedReplyMarkdown(
      "haohao",
      "$$ f(x)=\\sum_{k=0}^{n}\\frac{f^{(k)}(a)}{k!}(x-a)^k + R_n(x) $$"
    );
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { content: md }));
    expect(html).toContain("<blockquote>");
    expect(html).toContain("引用 haohao：");
    expect(html).toContain("katex-display");
  });
});
