import { getSchema } from "@tiptap/core";
import { TableKit } from "@tiptap/extension-table";
import StarterKit from "@tiptap/starter-kit";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BlockMath, InlineMath } from "./components/composer-extensions.js";
import { MarkdownContent, normalizeLatexDelimiters } from "./components/MarkdownContent.js";
import {
  formatCodeFence,
  hasRichFormatting,
  looksLikeMarkdownSource,
  markdownToEditorHtml,
  plainTextToEditorHtml,
  prosemirrorDocToMarkdown,
  resolveClipboardPaste,
} from "./rich-paste.js";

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

describe("markdownToEditorHtml & plainTextToEditorHtml", () => {
  it("converts Markdown + LaTeX math inside blockquotes into canonical editor nodes", () => {
    const md = [
      "> 将 $1,2,3$ 排成一列，定义",
      "> $$S=\\sum_{i=1}^{9}|a_i-a_{i+1}|$$",
      "> **(1)** 求 $S$ 的最大值",
    ].join("\n");

    const html = markdownToEditorHtml(md);
    expect(html).toContain("<blockquote>");
    expect(html).toContain('data-type="inline-math"');
    expect(html).toContain('data-latex="1,2,3"');
    expect(html).toContain('data-type="block-math"');
    expect(html).toContain('data-latex="S=\\sum_{i=1}^{9}|a_i-a_{i+1}|"');
    expect(html).toContain("<strong>(1)</strong>");
  });

  it("preserves plain text line breaks and escapes raw HTML safely", () => {
    expect(plainTextToEditorHtml("第一行\n第二行\n\n第三段")).toBe(
      "<p>第一行<br>第二行</p><p>第三段</p>"
    );
    expect(markdownToEditorHtml("第一行\n第二行")).toBe("<p>第一行<br>第二行</p>");
    const xss = markdownToEditorHtml("**注意** <img src=x onerror=alert(1)>");
    expect(xss).toContain("<strong>注意</strong>");
    expect(xss).not.toContain("<img");
    expect(xss).toContain("&lt;img");
  });

  it("converts GFM tables, lists, links, and fenced code blocks cleanly", () => {
    const md = [
      "## 汇总",
      "",
      "- **条目一**：运行 `pnpm test`",
      "- [文档](https://example.com)",
      "",
      "| 列 A | 列 B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const ok = true;",
      "```",
    ].join("\n");
    const html = markdownToEditorHtml(md);
    expect(html).toContain("<h2>汇总</h2>");
    expect(html).toContain("<ul><li><p><strong>条目一</strong>：运行 <code>pnpm test</code></p></li>");
    expect(html).toContain('<a href="https://example.com">文档</a>');
    expect(html).toContain("<table><tbody><tr><th><p>列 A</p></th><th><p>列 B</p></th></tr>");
    expect(html).toContain('<pre><code class="language-ts">const ok = true;</code></pre>');
  });

  it("does not turn currency amounts into math nodes", () => {
    const html = markdownToEditorHtml("预算 $100 到 $200 左右，请 **确认**");
    expect(html).not.toContain('data-type="inline-math"');
    expect(html).toContain("$100");
    expect(html).toContain("<strong>确认</strong>");
  });
});

describe("resolveClipboardPaste", () => {
  it("forces plain text on Shift+Paste (isPlainPaste) and inside code blocks", () => {
    const md = "**加粗** 与 $x^2$";
    expect(
      resolveClipboardPaste({
        plainText: md,
        html: "<p><strong>加粗</strong></p>",
        isPlainPaste: true,
      })
    ).toEqual({ kind: "plain", text: md });

    expect(
      resolveClipboardPaste({
        plainText: md,
        html: "<p><strong>加粗</strong></p>",
        insideCodeBlock: true,
      })
    ).toEqual({ kind: "plain", text: md });
  });

  it("handles VS Code clipboard metadata smartly (code block for multi-line code, plain for single-line, markdown for .md)", () => {
    const multiCode = resolveClipboardPaste({
      plainText: "function add(a: number, b: number) {\n  return a + b;\n}\n",
      vscodeEditorData: JSON.stringify({ mode: "typescript" }),
    });
    expect(multiCode.kind).toBe("html");
    if (multiCode.kind === "html") {
      expect(multiCode.html).toContain('<pre><code class="language-typescript">');
      expect(multiCode.html).toContain("return a + b;");
    }

    const singleIdent = resolveClipboardPaste({
      plainText: "handleComposerPaste",
      vscodeEditorData: JSON.stringify({ mode: "typescript" }),
    });
    expect(singleIdent).toEqual({ kind: "plain", text: "handleComposerPaste" });

    const mdFile = resolveClipboardPaste({
      plainText: "## 标题\n\n- **要点**",
      vscodeEditorData: JSON.stringify({ mode: "markdown" }),
    });
    expect(mdFile.kind).toBe("html");
    if (mdFile.kind === "html") {
      expect(mdFile.html).toContain("<h2>标题</h2>");
      expect(mdFile.html).toContain("<strong>要点</strong>");
    }
  });

  it("parses pasted Markdown/LaTeX plain text into rich editor HTML", () => {
    const res = resolveClipboardPaste({
      plainText: "> 求 $S=a+b$ 的 **最大值**",
    });
    expect(res.kind).toBe("html");
    if (res.kind === "html") {
      expect(res.html).toContain("<blockquote>");
      expect(res.html).toContain('data-type="inline-math"');
      expect(res.html).toContain("<strong>最大值</strong>");
    }
  });

  it("keeps normal plain text untouched", () => {
    expect(resolveClipboardPaste({ plainText: "你好，帮我看一下这个报错" })).toEqual({
      kind: "plain",
      text: "你好，帮我看一下这个报错",
    });
  });
});

describe("prosemirrorDocToMarkdown serialization", () => {
  const schema = getSchema([
    StarterKit.configure({ underline: false }),
    TableKit.configure({ table: { resizable: false } }),
    InlineMath,
    BlockMath,
  ]);

  it("serializes rich ProseMirror documents back to clean Markdown + LaTeX", () => {
    const doc = schema.node("doc", null, [
      schema.node("heading", { level: 2 }, [schema.text("解题思路")]),
      schema.node("blockquote", null, [
        schema.node("paragraph", null, [
          schema.text("定义 "),
          schema.node("inlineMath", { latex: "a_1,a_2" }),
          schema.text(" 并求 "),
          schema.text("最大值", [schema.mark("bold")]),
        ]),
        schema.node("blockMath", { latex: "S=\\sum_{i=1}^{9}|a_i-a_{i+1}|" }),
      ]),
      schema.node("bulletList", null, [
        schema.node("listItem", null, [
          schema.node("paragraph", null, [
            schema.text("运行 "),
            schema.text("pnpm test", [schema.mark("code")]),
          ]),
        ]),
        schema.node("listItem", null, [
          schema.node("paragraph", null, [
            schema.text("参考 "),
            schema.text("文档", [schema.mark("link", { href: "https://example.com" })]),
          ]),
        ]),
      ]),
      schema.node("codeBlock", { language: "ts" }, [schema.text("const x = 1;")]),
      schema.node("table", null, [
        schema.node("tableRow", null, [
          schema.node("tableHeader", null, [schema.node("paragraph", null, [schema.text("名称")])]),
          schema.node("tableHeader", null, [schema.node("paragraph", null, [schema.text("值")])]),
        ]),
        schema.node("tableRow", null, [
          schema.node("tableCell", null, [schema.node("paragraph", null, [schema.text("A")])]),
          schema.node("tableCell", null, [schema.node("paragraph", null, [schema.text("42")])]),
        ]),
      ]),
      // 模拟 TrailingNode 末尾空段落
      schema.node("paragraph"),
    ]);

    const md = prosemirrorDocToMarkdown(doc);
    expect(md).toBe(
      [
        "## 解题思路",
        "",
        "> 定义 $a_1,a_2$ 并求 **最大值**",
        ">",
        "> $$",
        "> S=\\sum_{i=1}^{9}|a_i-a_{i+1}|",
        "> $$",
        "",
        "- 运行 `pnpm test`",
        "- 参考 [文档](https://example.com)",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "| 名称 | 值 |",
        "| --- | --- |",
        "| A | 42 |",
      ].join("\n")
    );
  });

  it("escapes backslashes before pipes inside table cells", () => {
    const doc = schema.node("doc", null, [
      schema.node("table", null, [
        schema.node("tableRow", null, [
          schema.node("tableHeader", null, [schema.node("paragraph", null, [schema.text("path")])]),
          schema.node("tableHeader", null, [schema.node("paragraph", null, [schema.text("regex")])]),
        ]),
        schema.node("tableRow", null, [
          schema.node("tableCell", null, [schema.node("paragraph", null, [schema.text("C:\\a|b")])]),
          schema.node("tableCell", null, [schema.node("paragraph", null, [schema.text("a|b")])]),
        ]),
      ]),
    ]);

    expect(prosemirrorDocToMarkdown(doc)).toBe(
      [
        "| path | regex |",
        "| --- | --- |",
        "| C:\\\\a\\|b | a\\|b |",
      ].join("\n")
    );
  });

  it("serializes empty docs and soft breaks accurately", () => {
    const emptyDoc = schema.node("doc", null, [schema.node("paragraph")]);
    expect(prosemirrorDocToMarkdown(emptyDoc)).toBe("");

    const softBreakDoc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("第一行"),
        schema.node("hardBreak"),
        schema.text("第二行"),
      ]),
    ]);
    expect(prosemirrorDocToMarkdown(softBreakDoc)).toBe("第一行\n第二行");
  });
});

describe("formatCodeFence", () => {
  it("trims leading/trailing newlines and normalizes CRLF", () => {
    expect(formatCodeFence("\n\ncode\n\n", "ts")).toBe("\n\n```ts\ncode\n```\n\n");
    expect(formatCodeFence("a\r\nb", "js")).toBe("\n\n```js\na\nb\n```\n\n");
    expect(formatCodeFence("\n", "txt")).toBe("\n\n```txt\n\n```\n\n");
  });

  it("trims long interior newline runs in linear time (polynomial-redos regression)", () => {
    const code = `x${"\n".repeat(100_000)}x`;
    const t0 = Date.now();
    formatCodeFence(code, "ts");
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
