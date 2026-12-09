import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent, normalizeLatexDelimiters } from "./components/MarkdownContent.js";
import { hasRichFormatting, looksLikeMarkdownSource } from "./rich-paste.js";

describe("MarkdownContent user message rendering", () => {
  const screenshotPrompt = [
    "[主会话派发任务] Claude Code 分会话 2 · 解题",
    "",
    "请独立求解以下题目，给出简洁、完整的证明，用中文回答。直接返回解答即可。",
    "",
    "> 将 $1,2,3,\\ldots,10$ 这十个数字各使用一次，排成一列 $a_1,a_2,\\ldots,a_{10}$。定义",
    "> $$S=\\sum_{i=1}^{9}\\lvert a_i-a_{i+1}\\rvert .$$",
    "> **(1)** 求 $S$ 能取到的最大值；",
    "> **(2)** 写出一个使 $S$ 取到该最大值的具体排列 $a_1,a_2,\\ldots,a_{10}$。",
    ">",
    "> 请给出最大值、说明它为何不可能更大，并算出你所给排列对应的 $S$ 值以作验证。",
  ].join("\n");

  it("normalizes standalone $$...$$ inside blockquotes into display math blocks", () => {
    const normalized = normalizeLatexDelimiters(screenshotPrompt);
    expect(normalized).toContain(">\n> $$\n> S=\\sum_{i=1}^{9}\\lvert a_i-a_{i+1}\\rvert .\n> $$\n>");
  });

  it("renders KaTeX display/inline math, bold, blockquote, and preserved line breaks", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content: screenshotPrompt,
        preserveLineBreaks: true,
        className: "md-body-user",
      })
    );

    expect(html).toContain("<blockquote>");
    expect(html).toContain("katex-display");
    expect(html).toContain("katex");
    expect(html).toContain("<strong>(1)</strong>");
    expect(html).toContain("<strong>(2)</strong>");
    expect(html).toContain("<br/>");
    // 原始定界符不应裸露在正文中
    expect(html).not.toContain("**(1)**");
    expect(html).not.toContain("$$S=");
  });

  it("keeps code fences untouched when normalizing LaTeX delimiters", () => {
    const sample = "```tex\n\\[a + b\\]\n$$c + d$$\n```";
    expect(normalizeLatexDelimiters(sample)).toBe(sample);
  });

  it("handles deeply nested blockquote prefixes in linear time", () => {
    const nested = `${" >".repeat(1000)} hello $x$`;
    const started = performance.now();
    const normalized = normalizeLatexDelimiters(nested);
    expect(performance.now() - started).toBeLessThan(200);
    expect(normalized).toBe(nested);
  });

  it("renders bullet lists, numbered lists, inline code, and @mentions", () => {
    const html = renderToStaticMarkup(
      React.createElement(MarkdownContent, {
        content: "@haohao 请看要点：\n- **第一点**：使用 `pnpm build`\n- 第二点：验证 $x^2 + y^2 = z^2$",
        mentionTokens: ["haohao"],
        preserveLineBreaks: true,
        className: "md-body-user",
      })
    );
    expect(html).toContain('class="mention-tag">@haohao</span>');
    expect(html).toContain("<ul>");
    expect(html).toContain("<strong>第一点</strong>");
    expect(html).toContain("<code>pnpm build</code>");
    expect(html).toContain("katex");
  });
});

describe("rich-paste detection helpers", () => {
  it("detects rich formatting accurately without false positives on plain text", () => {
    expect(hasRichFormatting("你好，帮我看一下这个文件")).toBe(false);
    expect(hasRichFormatting("预算大约 $100 左右")).toBe(false);
    expect(hasRichFormatting("第一行\n第二行")).toBe(false);

    expect(hasRichFormatting("求 $S$ 的最大值")).toBe(true);
    expect(hasRichFormatting("$$a^2 + b^2 = c^2$$")).toBe(true);
    expect(hasRichFormatting("请重点关注 **性能** 问题")).toBe(true);
    expect(hasRichFormatting("- 项目一\n- 项目二")).toBe(true);
    expect(hasRichFormatting("1. 第一步\n2. 第二步")).toBe(true);
    expect(hasRichFormatting("> 引用一段内容")).toBe(true);
    expect(hasRichFormatting("## 标题")).toBe(true);
    expect(hasRichFormatting("使用 `git status` 检查")).toBe(true);
  });

  it("recognizes existing Markdown/LaTeX source text", () => {
    expect(looksLikeMarkdownSource("普通文本内容")).toBe(false);
    expect(looksLikeMarkdownSource("求 $S$ 的最大值")).toBe(true);
    expect(looksLikeMarkdownSource("**加粗** 文本")).toBe(true);
    expect(looksLikeMarkdownSource("> 引用内容")).toBe(true);
  });
});
