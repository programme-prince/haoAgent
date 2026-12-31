/**
 * 富文本剪贴板处理、HTML 清洗以及 Markdown/LaTeX ↔ ProseMirror 双向转换。
 * 参考 Codex 桌面端富文本输入框体验：
 * - 粘贴来自网页、ChatGPT、Claude、Codex、飞书、Notion、Word 或本应用消息的富文本 HTML 时，
 *   直接清洗为语义化结构并实时渲染在输入框内，而非退化为原始 Markdown + 外挂预览框。
 * - 粘贴包含 Markdown/LaTeX 源码的纯文本时，自动解析为富文本节点；
 *   Shift+粘贴（粘贴为纯文本）或在代码块内粘贴时，严格保留原始纯文本。
 * - 粘贴来自 VS Code / IDE 的语法高亮代码时，避免把高亮 <span> 误转为斜体/加粗，
 *   多行代码自动保留语言与缩进为干净代码块，单行代码保持纯文本。
 */

import type { Fragment as PMFragment, Mark as PMMark, Node as PMNode } from "@tiptap/pm/model";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { normalizeLatexDelimiters, remarkSoftBreaks } from "./components/MarkdownContent.js";

const RICH_FORMAT_TAG_SELECTOR =
  "strong, b, em, i, del, s, strike, u, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, code, table, hr, a[href], .katex, .katex-display, mjx-container, math, annotation[encoding='application/x-tex'], [data-latex], [data-math], [data-type='inline-math'], [data-type='block-math']";

const SEMANTIC_BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, ul, ol, blockquote, table, .katex, .katex-display, mjx-container, math, annotation[encoding='application/x-tex'], [data-latex], [data-math], [data-type='inline-math'], [data-type='block-math']";

const MONOSPACE_FONT_RE =
  /\b(consolas|menlo|monaco|courier|monospace|jetbrains|fira\s*code|cascadia|sf\s*mono|source\s*code|hack|inconsolata)\b/i;

const SAFE_LINK_RE = /^(https?:\/\/|mailto:)/i;

const NON_CODE_EDITOR_MODES = new Set([
  "",
  "plaintext",
  "text",
  "txt",
  "log",
  "markdown",
  "md",
  "mdx",
]);

interface MdastNode {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  checked?: boolean | null;
  lang?: string | null;
  url?: string;
  children?: MdastNode[];
}

export interface ClipboardPasteInput {
  html?: string;
  plainText?: string;
  vscodeEditorData?: string;
  isPlainPaste?: boolean;
  insideCodeBlock?: boolean;
}

export type ClipboardPasteResult =
  | { kind: "html"; html: string }
  | { kind: "plain"; text: string }
  | { kind: "empty" };

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(remarkSoftBreaks as never);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function isLikelyMathExpression(tex: string): boolean {
  const trimmed = tex.trim();
  if (!trimmed) return false;
  if (trimmed !== tex) return false;
  // 排除纯数字或含中文金额区间（例如 "$100 到 $200"）
  if (/[\u4e00-\u9fff]/.test(trimmed) && !/[\\_^={}]/.test(trimmed)) return false;
  if (/^\d+(?:\s*,\s*\d+)+$/.test(trimmed)) return true;
  return /[A-Za-z\\_^=+\-*/{}()<>|]/.test(trimmed);
}

/**
 * 判断纯文本是否已经包含显式 Markdown / LaTeX 源码语法。
 */
export function looksLikeMarkdownSource(plainText: string): boolean {
  if (!plainText) return false;
  return (
    /```[\s\S]*```/.test(plainText) ||
    /\$\$[\s\S]+?\$\$/.test(plainText) ||
    /\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]/.test(plainText) ||
    /(^|[^\\])\$(?!\s)[^$\r\n]+?(?<!\s)\$/.test(plainText) ||
    /(^|\n)\s{0,3}#{1,6}\s+\S/.test(plainText) ||
    /(^|\n)\s*>\s+\S/.test(plainText) ||
    /\*\*[^*\r\n]+?\*\*/.test(plainText)
  );
}

/**
 * 检测文本中是否包含值得按 Markdown / LaTeX 解析的富文本语法。
 * 避免对普通纯文本或孤立金额（如 "$100"）误触发。
 */
export function hasRichFormatting(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // 1. LaTeX 数学公式：$$...$$, \[...\], \(...\), 或非纯数字金额的行内 $...$
  if (/\$\$[\s\S]+?\$\$/.test(trimmed)) return true;
  if (/\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/.test(trimmed)) return true;
  if (
    /(?:^|[^\\$])\$(?!\s)(?=[^$\r\n]*[A-Za-z\\_^=+\-*/{}()])[^$\r\n]+?(?<!\s)\$(?!\$)/.test(
      trimmed
    )
  ) {
    return true;
  }

  // 2. 围栏代码块 / 行内代码
  if (/```[\s\S]*?```/.test(trimmed)) return true;
  if (/`[^`\r\n]+`/.test(trimmed)) return true;

  // 3. 加粗 / 删除线 / 链接
  if (/\*\*[^*\r\n]+?\*\*/.test(trimmed)) return true;
  if (/~~[^~\r\n]+?~~/.test(trimmed)) return true;
  if (/\[[^\]\r\n]+\]\(https?:\/\/[^\s)]+\)/.test(trimmed)) return true;

  // 4. 块级 Markdown：标题、引用块、分点列表、表格
  if (/^[ \t]{0,3}#{1,6}\s+\S/m.test(trimmed)) return true;
  if (/^[ \t]{0,3}>\s+\S/m.test(trimmed)) return true;
  if (/^[ \t]{0,3}(?:[-*+]|[0-9]+\.)\s+\S/m.test(trimmed)) return true;
  if (/^\|.+\|\s*\n\|[\s:|-]+\|/m.test(trimmed)) return true;

  return false;
}

function isEditorCodeHtml(root: HTMLElement): boolean {
  if (root.querySelector(SEMANTIC_BLOCK_SELECTOR)) return false;
  if (root.querySelector("pre, code, a[href], strong, b, em, i")) return false;
  const firstEl = root.firstElementChild as HTMLElement | null;
  if (!firstEl) return false;
  const style = firstEl.getAttribute("style") || "";
  return MONOSPACE_FONT_RE.test(style);
}

function hasBoldStyle(el: HTMLElement): boolean {
  const fw = (el.style?.fontWeight || "").trim().toLowerCase();
  if (!fw) return false;
  if (fw === "bold" || fw === "bolder") return true;
  const num = Number.parseInt(fw, 10);
  return Number.isFinite(num) && num >= 600;
}

function hasItalicStyle(el: HTMLElement): boolean {
  const fs = (el.style?.fontStyle || "").trim().toLowerCase();
  return fs === "italic" || fs === "oblique";
}

function hasStrikeStyle(el: HTMLElement): boolean {
  const td = (el.style?.textDecoration || el.style?.textDecorationLine || "").toLowerCase();
  return td.includes("line-through");
}

function hasMonospaceStyle(el: HTMLElement): boolean {
  const ff = el.style?.fontFamily || "";
  return MONOSPACE_FONT_RE.test(ff);
}

function hasRichHtmlNodes(body: HTMLElement): boolean {
  if (body.querySelector(RICH_FORMAT_TAG_SELECTOR)) return true;
  return Array.from(body.querySelectorAll("span[style], font[style]")).some((el) => {
    const h = el as HTMLElement;
    return hasBoldStyle(h) || hasItalicStyle(h) || hasStrikeStyle(h);
  });
}

function wrapInlineMarker(content: string, marker: string): string {
  if (!content.trim()) return content;
  const match = content.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!match) return `${marker}${content}${marker}`;
  const [, lead, core, trail] = match;
  if (!core) return content;
  return `${lead}${marker}${core}${marker}${trail}`;
}

function extractTexAnnotation(el: Element): string | null {
  const direct = el.getAttribute("data-latex") || el.getAttribute("data-math");
  if (direct && direct.trim()) return direct.trim();
  const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
  if (annotation?.textContent?.trim()) {
    return annotation.textContent.trim();
  }
  const scriptTex = el.querySelector('script[type^="math/tex"]');
  if (scriptTex?.textContent?.trim()) {
    return scriptTex.textContent.trim();
  }
  return null;
}

function extractCodeFenceLang(el: Element): string {
  const candidates = [el.className || "", el.querySelector("code")?.className || ""];
  for (const cls of candidates) {
    if (typeof cls !== "string") continue;
    const match = cls.match(/(?:^|\s)(?:language|lang)-([A-Za-z0-9_+-]+)/);
    if (match) return match[1].toLowerCase();
  }
  return "";
}

export function formatCodeFence(rawCode: string, lang: string): string {
  const collapsed = rawCode.replace(/\r\n/g, "\n");
  // Linear-time newline trim: `/^\n+|\n+$/g` suffers polynomial backtracking on
  // long `\n` runs (same CodeQL js/polynomial-redos family).
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed.charCodeAt(start) === 10) start += 1;
  while (end > start && collapsed.charCodeAt(end - 1) === 10) end -= 1;
  const normalized = collapsed.slice(start, end);
  let fence = "```";
  while (normalized.includes(fence)) {
    fence += "`";
  }
  return `\n\n${fence}${lang}\n${normalized}\n${fence}\n\n`;
}

function formatInlineCode(rawCode: string): string {
  const cleaned = rawCode.replace(/\r?\n/g, " ");
  if (!cleaned) return "";
  let ticks = "`";
  while (cleaned.includes(ticks)) {
    ticks += "`";
  }
  const padded = cleaned.startsWith("`") || cleaned.endsWith("`") ? ` ${cleaned} ` : cleaned;
  return `${ticks}${padded}${ticks}`;
}

function collapseExcessBlankLines(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let blankRun = 0;

  for (const rawLine of lines) {
    const trimmedFence = rawLine.trimStart().match(/^(```+|~~~+)/);
    if (trimmedFence) {
      const marker = trimmedFence[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      blankRun = 0;
      out.push(rawLine);
      continue;
    }

    if (inFence) {
      out.push(rawLine);
      continue;
    }

    const line = rawLine.replace(/[ \t]+$/g, "");
    if (line.trim() === "") {
      blankRun++;
      if (blankRun <= 1 && out.length > 0) {
        out.push("");
      }
    } else {
      blankRun = 0;
      out.push(line);
    }
  }

  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out.join("\n").trim();
}

/**
 * Escapes a value for a Markdown table cell. Backslashes must be escaped before pipes,
 * otherwise a literal `\` in the content would consume the `|` escape and break the cell.
 */
function escapeTableCellText(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
}

function convertTable(tableEl: Element, convertChildren: (node: Node) => string): string {
  const rowEls = Array.from(tableEl.querySelectorAll("tr"));
  if (rowEls.length === 0) return "";

  const rows: string[][] = [];
  for (const tr of rowEls) {
    const cellEls = Array.from(tr.children).filter(
      (c) => c.tagName === "TH" || c.tagName === "TD"
    );
    if (cellEls.length === 0) continue;
    const cells = cellEls.map((cell) => escapeTableCellText(convertChildren(cell)));
    rows.push(cells);
  }
  if (rows.length === 0) return "";

  const colCount = Math.max(...rows.map((r) => r.length));
  const padRow = (r: string[]) => {
    const copy = r.slice();
    while (copy.length < colCount) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };

  const header = padRow(rows[0]);
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(padRow);
  return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
}

function serializeNode(node: Node, listDepth = 0): string {
  if (node.nodeType === 3) {
    const raw = node.textContent || "";
    if (!raw) return "";
    if (/^[\t\r\n]+$/.test(raw)) return "";
    return raw.replace(/[\r\n\t]+/g, " ");
  }

  if (node.nodeType !== 1) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (
    tag === "script" ||
    tag === "style" ||
    tag === "noscript" ||
    tag === "template" ||
    tag === "button" ||
    el.classList.contains("md-code-bar") ||
    el.classList.contains("sr-only")
  ) {
    return "";
  }

  if (
    el.getAttribute("data-type") === "block-math" ||
    el.classList.contains("katex-display") ||
    (tag === "mjx-container" && el.getAttribute("display") === "true")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) return `\n\n$$\n${tex}\n$$\n\n`;
  }
  if (
    el.getAttribute("data-type") === "inline-math" ||
    el.classList.contains("katex") ||
    tag === "mjx-container" ||
    tag === "math" ||
    el.hasAttribute("data-latex") ||
    el.hasAttribute("data-math")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) {
      const isDisplay =
        el.getAttribute("data-type") === "block-math" ||
        el.getAttribute("display") === "block" ||
        el.getAttribute("data-display") === "block" ||
        el.classList.contains("katex-display");
      return isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
    }
  }

  if (el.classList.contains("md-code-shell")) {
    const pre = el.querySelector("pre");
    if (pre) return serializeNode(pre, listDepth);
  }

  const childrenToMd = (parent: Node, nextDepth = listDepth) =>
    Array.from(parent.childNodes)
      .map((child) => serializeNode(child, nextDepth))
      .join("");

  if (tag === "br") return "\n";
  if (tag === "hr") return "\n\n---\n\n";

  if (tag === "pre") {
    const codeEl = el.querySelector("code");
    const raw = (codeEl ?? el).textContent || "";
    const lang = extractCodeFenceLang(el);
    return formatCodeFence(raw, lang);
  }

  if (tag === "code") {
    return formatInlineCode(el.textContent || "");
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag[1], 10);
    const inner = childrenToMd(el).replace(/\s*\n\s*/g, " ").trim();
    if (!inner) return "";
    return `\n\n${"#".repeat(level)} ${inner}\n\n`;
  }

  if (tag === "strong" || tag === "b") {
    return wrapInlineMarker(childrenToMd(el), "**");
  }

  if (tag === "em" || tag === "i") {
    return wrapInlineMarker(childrenToMd(el), "*");
  }

  if (tag === "del" || tag === "s" || tag === "strike") {
    return wrapInlineMarker(childrenToMd(el), "~~");
  }

  if (tag === "a") {
    const href = (el.getAttribute("href") || "").trim();
    const label = childrenToMd(el).trim();
    if (!label) return href;
    if (SAFE_LINK_RE.test(href) && href !== label) {
      return `[${label}](${href})`;
    }
    return label;
  }

  if (tag === "blockquote") {
    const inner = collapseExcessBlankLines(childrenToMd(el, listDepth));
    if (!inner) return "";
    const quoted = inner
      .split("\n")
      .map((l) => (l.trim() ? `> ${l}` : ">"))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }

  if (tag === "ul" || tag === "ol") {
    const isOrdered = tag === "ol";
    const start = isOrdered ? Number.parseInt(el.getAttribute("start") || "1", 10) || 1 : 1;
    let index = start;
    const items: string[] = [];

    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== "li") continue;
      const checkbox = child.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const checkPrefix = checkbox ? (checkbox.checked ? "[x] " : "[ ] ") : "";
      const marker = isOrdered ? `${index++}. ` : "- ";
      const indent = "  ".repeat(listDepth);
      const contIndent = "  ".repeat(listDepth + 1);

      const rawItem = Array.from(child.childNodes)
        .filter((n) => n !== checkbox)
        .map((n) => serializeNode(n, listDepth + 1))
        .join("");

      const cleaned = collapseExcessBlankLines(rawItem);
      if (!cleaned) continue;
      const lines = cleaned.split("\n");
      const firstLine = `${indent}${marker}${checkPrefix}${lines[0]}`;
      const restLines = lines.slice(1).map((l) => {
        if (!l.trim()) return "";
        if (l.startsWith(contIndent)) return l;
        return `${contIndent}${l}`;
      });
      items.push([firstLine, ...restLines].join("\n"));
    }

    if (items.length === 0) return "";
    return listDepth === 0 ? `\n\n${items.join("\n")}\n\n` : `\n${items.join("\n")}`;
  }

  if (tag === "table") {
    return convertTable(el, (n) => childrenToMd(n, listDepth));
  }

  if (tag === "p") {
    const inner = childrenToMd(el).trim();
    if (!inner) return "";
    return `\n\n${inner}\n\n`;
  }

  if (tag === "span" || tag === "font") {
    let out = childrenToMd(el);
    if (hasStrikeStyle(el)) out = wrapInlineMarker(out, "~~");
    if (hasItalicStyle(el)) out = wrapInlineMarker(out, "*");
    if (hasBoldStyle(el)) out = wrapInlineMarker(out, "**");
    return out;
  }

  if (tag === "div" || tag === "section" || tag === "article" || tag === "header" || tag === "main") {
    const inner = childrenToMd(el);
    if (!inner.trim()) return "";
    return `\n${inner}\n`;
  }

  return childrenToMd(el);
}

/**
 * 将剪贴板中的 `text/html` 转换为整洁的 Markdown / LaTeX。
 */
export function htmlToMarkdown(html: string, plainText = ""): string | null {
  if (!html || !html.trim()) return null;
  if (looksLikeMarkdownSource(plainText)) return null;
  if (typeof DOMParser === "undefined") return null;

  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return null;

  if (isEditorCodeHtml(body)) return null;
  if (!hasRichHtmlNodes(body)) return null;

  const rawMd = Array.from(body.childNodes)
    .map((child) => serializeNode(child, 0))
    .join("");
  const markdown = collapseExcessBlankLines(rawMd);
  if (!markdown) return null;

  if (plainText && markdown.trim() === plainText.replace(/\r\n/g, "\n").trim()) {
    return null;
  }

  return markdown;
}

// ── Clean HTML Sanitizer for ProseMirror Rich Paste ───────────────────────

const BLOCK_LEVEL_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "header",
  "main",
  "footer",
  "aside",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "table",
  "thead",
  "tbody",
  "tr",
  "hr",
]);

function hasBlockChild(el: HTMLElement): boolean {
  for (const child of Array.from(el.children)) {
    const t = child.tagName.toLowerCase();
    if (
      BLOCK_LEVEL_TAGS.has(t) ||
      child.classList.contains("katex-display") ||
      child.classList.contains("md-code-shell") ||
      child.getAttribute("data-type") === "block-math"
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeDomNodeToEditorHtml(node: Node): string {
  if (node.nodeType === 3) {
    const raw = node.textContent || "";
    if (!raw) return "";
    if (/^[\t\r\n]+$/.test(raw)) return "";
    return escapeHtml(raw.replace(/[\r\n\t]+/g, " "));
  }

  if (node.nodeType !== 1) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (
    tag === "script" ||
    tag === "style" ||
    tag === "noscript" ||
    tag === "template" ||
    tag === "button" ||
    tag === "meta" ||
    tag === "link" ||
    tag === "svg" ||
    el.classList.contains("md-code-bar") ||
    el.classList.contains("sr-only")
  ) {
    return "";
  }

  // KaTeX / MathJax / data-latex 数学公式 -> 规范化为编辑器原生数学节点
  if (
    el.getAttribute("data-type") === "block-math" ||
    el.classList.contains("katex-display") ||
    (tag === "mjx-container" && el.getAttribute("display") === "true")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) return `<div data-type="block-math" data-latex="${escapeAttr(tex)}"></div>`;
  }
  if (
    el.getAttribute("data-type") === "inline-math" ||
    el.classList.contains("katex") ||
    tag === "mjx-container" ||
    tag === "math" ||
    el.hasAttribute("data-latex") ||
    el.hasAttribute("data-math")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) {
      const isDisplay =
        el.getAttribute("data-type") === "block-math" ||
        el.getAttribute("display") === "block" ||
        el.getAttribute("data-display") === "block" ||
        el.classList.contains("katex-display");
      return isDisplay
        ? `<div data-type="block-math" data-latex="${escapeAttr(tex)}"></div>`
        : `<span data-type="inline-math" data-latex="${escapeAttr(tex)}"></span>`;
    }
  }

  // 本应用代码块壳体：只提取内部 <pre>
  if (el.classList.contains("md-code-shell")) {
    const pre = el.querySelector("pre");
    if (pre) return sanitizeDomNodeToEditorHtml(pre);
  }

  const childrenHtml = () =>
    Array.from(el.childNodes)
      .map((child) => sanitizeDomNodeToEditorHtml(child))
      .join("");

  if (tag === "br") return "<br>";
  if (tag === "hr") return "<hr>";

  if (tag === "pre") {
    const codeEl = el.querySelector("code");
    const raw = ((codeEl ?? el).textContent || "").replace(/\r\n/g, "\n").replace(/\n$/, "");
    const lang = extractCodeFenceLang(el);
    const cls = lang ? ` class="language-${escapeAttr(lang)}"` : "";
    return `<pre><code${cls}>${escapeHtml(raw)}</code></pre>`;
  }

  if (tag === "code") {
    const raw = (el.textContent || "").replace(/\r?\n/g, " ");
    return raw ? `<code>${escapeHtml(raw)}</code>` : "";
  }

  if (/^h[1-6]$/.test(tag)) {
    const inner = childrenHtml().trim();
    return inner ? `<${tag}>${inner}</${tag}>` : "";
  }

  if (tag === "strong" || tag === "b") {
    const inner = childrenHtml();
    return inner.trim() ? `<strong>${inner}</strong>` : inner;
  }

  if (tag === "em" || tag === "i") {
    const inner = childrenHtml();
    return inner.trim() ? `<em>${inner}</em>` : inner;
  }

  if (tag === "del" || tag === "s" || tag === "strike") {
    const inner = childrenHtml();
    return inner.trim() ? `<s>${inner}</s>` : inner;
  }

  if (tag === "u") {
    const inner = childrenHtml();
    return inner.trim() ? `<u>${inner}</u>` : inner;
  }

  if (tag === "a") {
    const href = (el.getAttribute("href") || "").trim();
    const inner = childrenHtml();
    if (!inner.trim()) return SAFE_LINK_RE.test(href) ? `<a href="${escapeAttr(href)}">${escapeHtml(href)}</a>` : "";
    if (SAFE_LINK_RE.test(href)) {
      return `<a href="${escapeAttr(href)}">${inner}</a>`;
    }
    return inner;
  }

  if (tag === "blockquote") {
    const inner = childrenHtml().trim();
    if (!inner) return "";
    const wrapped = hasBlockChild(el) ? inner : `<p>${inner}</p>`;
    return `<blockquote>${wrapped}</blockquote>`;
  }

  if (tag === "ul" || tag === "ol") {
    const startAttr =
      tag === "ol" && el.getAttribute("start")
        ? ` start="${escapeAttr(el.getAttribute("start") || "1")}"`
        : "";
    const items = Array.from(el.children)
      .filter((c) => c.tagName.toLowerCase() === "li")
      .map((li) => sanitizeDomNodeToEditorHtml(li))
      .filter(Boolean)
      .join("");
    return items ? `<${tag}${startAttr}>${items}</${tag}>` : "";
  }

  if (tag === "li") {
    const checkbox = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    const prefix = checkbox ? (checkbox.checked ? "[x] " : "[ ] ") : "";
    const inner = Array.from(el.childNodes)
      .filter((n) => n !== checkbox)
      .map((n) => sanitizeDomNodeToEditorHtml(n))
      .join("")
      .trim();
    if (!inner && !prefix) return "";
    if (hasBlockChild(el)) {
      return `<li>${prefix ? `<p>${prefix}</p>` : ""}${inner}</li>`;
    }
    return `<li><p>${prefix}${inner}</p></li>`;
  }

  if (tag === "table") {
    const rows = Array.from(el.querySelectorAll("tr"));
    if (rows.length === 0) return "";
    const sanitizedRows: string[] = [];
    let colCount = 0;
    const parsedRows: Array<{ isHeader: boolean; cells: string[] }> = [];

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const tr = rows[rIdx];
      const cellEls = Array.from(tr.children).filter(
        (c) => c.tagName === "TH" || c.tagName === "TD"
      );
      if (cellEls.length === 0) continue;
      const isHeader =
        rIdx === 0 || cellEls.every((c) => c.tagName === "TH") || tr.parentElement?.tagName === "THEAD";
      const cells = cellEls.map((cell) => {
        const inner = Array.from(cell.childNodes)
          .map((child) => sanitizeDomNodeToEditorHtml(child))
          .join("")
          .trim();
        return inner;
      });
      colCount = Math.max(colCount, cells.length);
      parsedRows.push({ isHeader, cells });
    }

    if (parsedRows.length === 0 || colCount === 0) return "";

    for (let rIdx = 0; rIdx < parsedRows.length; rIdx++) {
      const row = parsedRows[rIdx];
      const cellTag = rIdx === 0 && row.isHeader ? "th" : "td";
      const padded = row.cells.slice();
      while (padded.length < colCount) padded.push("");
      const cellsHtml = padded
        .map((c) => {
          const content = c.startsWith("<p>") ? c : `<p>${c}</p>`;
          return `<${cellTag}>${content}</${cellTag}>`;
        })
        .join("");
      sanitizedRows.push(`<tr>${cellsHtml}</tr>`);
    }

    return `<table><tbody>${sanitizedRows.join("")}</tbody></table>`;
  }

  if (tag === "p") {
    const inner = childrenHtml().trim();
    return inner ? `<p>${inner}</p>` : "";
  }

  if (tag === "span" || tag === "font") {
    let out = childrenHtml();
    if (!out.trim()) return out;
    if (hasMonospaceStyle(el) && !el.querySelector("code, pre") && !hasBlockChild(el)) {
      return `<code>${escapeHtml((el.textContent || "").replace(/\r?\n/g, " "))}</code>`;
    }
    if (hasStrikeStyle(el)) out = `<s>${out}</s>`;
    if (hasItalicStyle(el)) out = `<em>${out}</em>`;
    if (hasBoldStyle(el)) out = `<strong>${out}</strong>`;
    return out;
  }

  if (
    tag === "div" ||
    tag === "section" ||
    tag === "article" ||
    tag === "header" ||
    tag === "main" ||
    tag === "footer" ||
    tag === "aside"
  ) {
    const inner = childrenHtml().trim();
    if (!inner) return "";
    return hasBlockChild(el) ? inner : `<p>${inner}</p>`;
  }

  return childrenHtml();
}

/**
 * 将剪贴板中的 `text/html` 清洗为仅含语义化标签的安全 HTML，供 Tiptap/ProseMirror 直接解析。
 * 若 HTML 不含富文本语义或属于 IDE 代码着色，返回 null。
 */
export function sanitizeClipboardHtmlForEditor(html: string): string | null {
  if (!html || !html.trim()) return null;
  if (typeof DOMParser === "undefined") return null;

  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return null;

  if (isEditorCodeHtml(body)) return null;
  if (!hasRichHtmlNodes(body)) return null;

  const sanitized = Array.from(body.childNodes)
    .map((child) => sanitizeDomNodeToEditorHtml(child))
    .join("")
    .trim();
  return sanitized || null;
}

// ── Markdown/LaTeX -> Editor HTML ─────────────────────────────────────────

function renderMdastChildren(nodes: MdastNode[] | undefined): string {
  if (!nodes || nodes.length === 0) return "";
  return nodes.map(renderMdastNode).join("");
}

function renderMdastNode(node: MdastNode): string {
  switch (node.type) {
    case "root":
      return renderMdastChildren(node.children);

    case "paragraph":
      return `<p>${renderMdastChildren(node.children)}</p>`;

    case "heading": {
      const depth = Math.min(6, Math.max(1, node.depth ?? 1));
      return `<h${depth}>${renderMdastChildren(node.children)}</h${depth}>`;
    }

    case "blockquote":
      return `<blockquote>${renderMdastChildren(node.children)}</blockquote>`;

    case "list": {
      const tag = node.ordered ? "ol" : "ul";
      const startAttr =
        node.ordered && node.start && node.start !== 1 ? ` start="${node.start}"` : "";
      return `<${tag}${startAttr}>${renderMdastChildren(node.children)}</${tag}>`;
    }

    case "listItem": {
      const checkPrefix =
        typeof node.checked === "boolean" ? (node.checked ? "[x] " : "[ ] ") : "";
      const children = node.children ?? [];
      if (children.length === 0) {
        return checkPrefix ? `<li><p>${checkPrefix}</p></li>` : "<li><p></p></li>";
      }
      if (checkPrefix && children[0]?.type === "paragraph") {
        const firstHtml = `<p>${checkPrefix}${renderMdastChildren(children[0].children)}</p>`;
        const restHtml = renderMdastChildren(children.slice(1));
        return `<li>${firstHtml}${restHtml}</li>`;
      }
      return `<li>${checkPrefix ? `<p>${checkPrefix}</p>` : ""}${renderMdastChildren(children)}</li>`;
    }

    case "code": {
      const lang = (node.lang || "").trim().toLowerCase();
      const cls = lang ? ` class="language-${escapeAttr(lang)}"` : "";
      return `<pre><code${cls}>${escapeHtml(node.value || "")}</code></pre>`;
    }

    case "thematicBreak":
      return "<hr>";

    case "table": {
      const rows = node.children ?? [];
      if (rows.length === 0) return "";
      const rowsHtml = rows
        .map((row, rIdx) => {
          const cellTag = rIdx === 0 ? "th" : "td";
          const cells = (row.children ?? [])
            .map((cell) => `<${cellTag}><p>${renderMdastChildren(cell.children)}</p></${cellTag}>`)
            .join("");
          return `<tr>${cells}</tr>`;
        })
        .join("");
      return `<table><tbody>${rowsHtml}</tbody></table>`;
    }

    case "math": {
      const latex = (node.value || "").trim();
      return latex ? `<div data-type="block-math" data-latex="${escapeAttr(latex)}"></div>` : "";
    }

    case "inlineMath": {
      const raw = node.value || "";
      if (!isLikelyMathExpression(raw)) {
        return `$${escapeHtml(raw)}$`;
      }
      return `<span data-type="inline-math" data-latex="${escapeAttr(raw.trim())}"></span>`;
    }

    case "strong":
      return `<strong>${renderMdastChildren(node.children)}</strong>`;

    case "emphasis":
      return `<em>${renderMdastChildren(node.children)}</em>`;

    case "delete":
      return `<s>${renderMdastChildren(node.children)}</s>`;

    case "inlineCode":
      return `<code>${escapeHtml(node.value || "")}</code>`;

    case "link": {
      const href = (node.url || "").trim();
      const inner = renderMdastChildren(node.children);
      if (SAFE_LINK_RE.test(href)) {
        return `<a href="${escapeAttr(href)}">${inner || escapeHtml(href)}</a>`;
      }
      return inner || escapeHtml(href);
    }

    case "break":
      return "<br>";

    case "text":
      return escapeHtml(node.value || "");

    case "html":
      // 安全处理：绝不把 Markdown 里的原始 HTML 直接注入编辑器 DOM
      return escapeHtml(node.value || "");

    default:
      return node.children ? renderMdastChildren(node.children) : escapeHtml(node.value || "");
  }
}

/**
 * 将纯文本（保留原始换行与空行，不解析任何 Markdown 语法）转为编辑器段落 HTML。
 */
export function plainTextToEditorHtml(plainText: string): string {
  if (!plainText) return "";
  const normalized = plainText.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split(/\n{2,}/);
  return paragraphs
    .map((para) => {
      const lines = para.split("\n").map(escapeHtml);
      return `<p>${lines.join("<br>")}</p>`;
    })
    .join("");
}

/**
 * 将 Markdown / LaTeX 字符串转换为 Tiptap/ProseMirror 可直接加载的语义化 HTML。
 * 对于不含任何富文本语法的普通文本，保留逐字与换行无损映射。
 */
export function markdownToEditorHtml(markdown: string): string {
  if (!markdown) return "";
  if (!hasRichFormatting(markdown)) {
    return plainTextToEditorHtml(markdown);
  }
  const normalized = normalizeLatexDelimiters(markdown);
  const tree = markdownParser.runSync(markdownParser.parse(normalized)) as unknown as MdastNode;
  return renderMdastNode(tree);
}

function parseVscodeMode(vscodeEditorData?: string): string | null {
  if (!vscodeEditorData) return null;
  try {
    const parsed = JSON.parse(vscodeEditorData) as { mode?: unknown };
    if (typeof parsed.mode === "string") {
      return parsed.mode.trim().toLowerCase();
    }
  } catch {
    // ignore malformed metadata
  }
  return null;
}

/**
 * 统一决策剪贴板粘贴结果：
 * 1. Shift+粘贴或处于代码块内 -> 严格纯文本
 * 2. VS Code / IDE 复制 -> Markdown 文件按 Markdown 解析；多行代码保留语言为代码块；单行保持纯文本
 * 3. 富文本 HTML -> 清洗为干净语义 HTML 直接渲染在输入框内
 * 4. 含 Markdown/LaTeX 的纯文本 -> 转为富文本 HTML 直接渲染在输入框内
 * 5. 普通纯文本 -> 保留原样纯文本
 */
export function resolveClipboardPaste(input: ClipboardPasteInput): ClipboardPasteResult {
  const plainText = (input.plainText || "").replace(/\r\n/g, "\n");
  const html = input.html || "";

  if (!plainText && !html.trim()) {
    return { kind: "empty" };
  }

  if (input.insideCodeBlock || input.isPlainPaste) {
    return plainText ? { kind: "plain", text: plainText } : { kind: "empty" };
  }

  // VS Code 元数据识别
  const vscodeMode = parseVscodeMode(input.vscodeEditorData);
  if (vscodeMode !== null) {
    if (vscodeMode === "markdown" || vscodeMode === "mdx") {
      if (hasRichFormatting(plainText)) {
        return { kind: "html", html: markdownToEditorHtml(plainText) };
      }
      return { kind: "plain", text: plainText };
    }
    if (!NON_CODE_EDITOR_MODES.has(vscodeMode) && plainText.includes("\n")) {
      const cleanedCode = plainText.replace(/\n$/, "");
      return {
        kind: "html",
        html: `<pre><code class="language-${escapeAttr(vscodeMode)}">${escapeHtml(cleanedCode)}</code></pre>`,
      };
    }
    return { kind: "plain", text: plainText };
  }

  // 检查 HTML 是否包含富文本语义（排除纯等宽语法着色的 IDE 片段）
  if (html.trim()) {
    const sanitized = sanitizeClipboardHtmlForEditor(html);
    if (sanitized) {
      return { kind: "html", html: sanitized };
    }
  }

  // 回退检查纯文本是否本身是 Markdown / LaTeX（如点击「复制」按钮复制的消息）
  if (plainText && hasRichFormatting(plainText)) {
    return { kind: "html", html: markdownToEditorHtml(plainText) };
  }

  return plainText ? { kind: "plain", text: plainText } : { kind: "empty" };
}

// ── ProseMirror Doc / Fragment -> Markdown + LaTeX ────────────────────────

function serializeInlineContent(fragment: PMFragment): string {
  // 合并同 mark 区间，避免 `**a****_b_**`
  let out = "";
  const nodes: PMNode[] = [];
  fragment.forEach((child) => {
    nodes.push(child);
  });

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type.name === "hardBreak") {
      out += "\n";
      continue;
    }
    if (node.type.name === "inlineMath") {
      const latex = String(node.attrs.latex || "").trim();
      if (latex) out += `$${latex}$`;
      continue;
    }
    if (!node.isText) {
      out += node.textContent || "";
      continue;
    }

    let text = node.text || "";
    const marks: readonly PMMark[] = node.marks;
    if (marks.length === 0) {
      out += text;
      continue;
    }

    const codeMark = marks.find((m) => m.type.name === "code");
    const linkMark = marks.find((m) => m.type.name === "link");
    const boldMark = marks.find((m) => m.type.name === "bold");
    const italicMark = marks.find((m) => m.type.name === "italic");
    const strikeMark = marks.find((m) => m.type.name === "strike");

    if (codeMark) {
      text = formatInlineCode(text);
    } else {
      if (italicMark) text = wrapInlineMarker(text, "*");
      if (boldMark) text = wrapInlineMarker(text, "**");
      if (strikeMark) text = wrapInlineMarker(text, "~~");
    }

    if (linkMark) {
      const href = String(linkMark.attrs.href || "").trim();
      if (SAFE_LINK_RE.test(href) && href !== text.trim()) {
        const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (match && match[2]) {
          text = `${match[1]}[${match[2]}](${href})${match[3]}`;
        }
      }
    }

    out += text;
  }

  return out;
}

function serializeTableNode(tableNode: PMNode): string {
  const rows: string[][] = [];
  tableNode.forEach((rowNode) => {
    if (rowNode.type.name !== "tableRow") return;
    const cells: string[] = [];
    rowNode.forEach((cellNode) => {
      const parts: string[] = [];
      cellNode.forEach((child) => {
        if (child.type.name === "paragraph") {
          parts.push(serializeInlineContent(child.content));
        } else {
          parts.push(serializeBlockNode(child, 0));
        }
      });
      const text = escapeTableCellText(parts.join(" "));
      cells.push(text);
    });
    if (cells.length > 0) rows.push(cells);
  });

  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => {
    const copy = r.slice();
    while (copy.length < colCount) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };
  const header = pad(rows[0]);
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(pad);
  return [header, sep, ...body].join("\n");
}

function serializeListNode(listNode: PMNode, depth: number): string {
  const isOrdered = listNode.type.name === "orderedList";
  const start = isOrdered ? Number(listNode.attrs.start) || 1 : 1;
  let index = start;
  const items: string[] = [];

  listNode.forEach((itemNode) => {
    if (itemNode.type.name !== "listItem") return;
    const marker = isOrdered ? `${index++}. ` : "- ";
    const indent = "  ".repeat(depth);
    const contIndent = "  ".repeat(depth + 1);

    const blocks: string[] = [];
    itemNode.forEach((child) => {
      if (child.type.name === "bulletList" || child.type.name === "orderedList") {
        blocks.push(serializeListNode(child, depth + 1));
      } else {
        blocks.push(serializeBlockNode(child, depth + 1));
      }
    });

    const joined = blocks.filter((b) => b.length > 0).join("\n");
    if (!joined) {
      items.push(`${indent}${marker}`);
      return;
    }

    const lines = joined.split("\n");
    const first = `${indent}${marker}${lines[0]}`;
    const rest = lines.slice(1).map((line) => {
      if (!line.trim()) return "";
      if (line.startsWith(contIndent)) return line;
      return `${contIndent}${line}`;
    });
    items.push([first, ...rest].join("\n"));
  });

  return items.join("\n");
}

function serializeBlockNode(node: PMNode, listDepth = 0): string {
  switch (node.type.name) {
    case "paragraph":
      return serializeInlineContent(node.content);

    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
      const inner = serializeInlineContent(node.content).replace(/\n+/g, " ");
      return `${"#".repeat(level)} ${inner}`;
    }

    case "blockquote": {
      const parts: string[] = [];
      node.forEach((child) => {
        parts.push(serializeBlockNode(child, listDepth));
      });
      const inner = parts.join("\n\n");
      return inner
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
    }

    case "bulletList":
    case "orderedList":
      return serializeListNode(node, listDepth);

    case "codeBlock": {
      const raw = (node.textContent || "").replace(/\r\n/g, "\n");
      const lang = String(node.attrs.language || "").trim();
      let fence = "```";
      while (raw.includes(fence)) {
        fence += "`";
      }
      return `${fence}${lang}\n${raw}\n${fence}`;
    }

    case "horizontalRule":
      return "---";

    case "blockMath": {
      const latex = String(node.attrs.latex || "").trim();
      return latex ? `$$\n${latex}\n$$` : "";
    }

    case "table":
      return serializeTableNode(node);

    default:
      if (node.isTextblock) {
        return serializeInlineContent(node.content);
      }
      return node.textContent || "";
  }
}

/**
 * 将 ProseMirror 文档（或选区 Fragment）序列化为干净的 Markdown + LaTeX 文本。
 */
export function prosemirrorFragmentToMarkdown(fragment: PMFragment): string {
  const blocks: string[] = [];
  let hasNonBlock = false;
  fragment.forEach((child) => {
    if (child.isInline || child.isText) {
      hasNonBlock = true;
    }
  });
  if (hasNonBlock) {
    return serializeInlineContent(fragment);
  }

  fragment.forEach((child) => {
    blocks.push(serializeBlockNode(child, 0));
  });

  // 单个空段落视为完全空草稿
  if (blocks.length === 1 && blocks[0] === "") {
    return "";
  }

  // 去除末尾多余空段落（但保留当前行的尾随空格，避免输入 "@bot " 时丢失空格）
  while (blocks.length > 1 && blocks[blocks.length - 1] === "") {
    blocks.pop();
  }

  return blocks.join("\n\n");
}

export function prosemirrorDocToMarkdown(doc: PMNode): string {
  return prosemirrorFragmentToMarkdown(doc.content);
}
