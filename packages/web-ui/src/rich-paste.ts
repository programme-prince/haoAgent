/**
 * 富文本剪贴板 HTML -> Markdown/LaTeX 转换与格式检测。
 * 让用户从网页、ChatGPT、Claude、Codex、飞书、Notion、Word 或本应用消息中复制带格式内容并粘贴到输入框时，
 * 自动保留公式（KaTeX/MathJax）、加粗、斜体、删除线、标题、分点列表、引用块、代码块、表格和链接。
 */

const RICH_FORMAT_TAG_SELECTOR =
  "strong, b, em, i, del, s, strike, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, code, table, hr, a[href], .katex, .katex-display, mjx-container, math, annotation[encoding='application/x-tex'], [data-latex], [data-math]";

const SEMANTIC_BLOCK_SELECTOR =
  "h1, h2, h3, h4, h5, h6, ul, ol, blockquote, table, .katex, .katex-display, mjx-container, math, annotation[encoding='application/x-tex'], [data-latex], [data-math]";

const MONOSPACE_FONT_RE =
  /\b(consolas|menlo|monaco|courier|monospace|jetbrains|fira\s*code|cascadia|sf\s*mono|source\s*code|hack|inconsolata)\b/i;

/**
 * 判断纯文本是否已经包含显式 Markdown / LaTeX 源码语法。
 * 若剪贴板纯文本本身已是 Markdown/LaTeX 源码（例如从编辑器或「复制 Markdown」按钮复制），
 * 直接保留纯文本，避免二次转换或转义破坏原格式。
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
 * 检测草稿中是否包含值得实时预览的 Markdown / LaTeX 格式语法。
 * 避免对普通纯文本或孤立金额（如 "$100"）误触发。
 */
export function hasRichFormatting(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // 1. LaTeX 数学公式：$$...$$, \[...\], \(...\), 或非纯数字金额的行内 $...$
  if (/\$\$[\s\S]+?\$\$/.test(trimmed)) return true;
  if (/\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/.test(trimmed)) return true;
  if (/(?:^|[^\\$])\$(?!\s)(?=[^$\r\n]*[A-Za-z\\_^=+\-*/{}()])[^$\r\n]+?(?<!\s)\$(?!\$)/.test(trimmed)) {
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

function formatCodeFence(rawCode: string, lang: string): string {
  const normalized = rawCode.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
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

function convertTable(tableEl: Element, convertChildren: (node: Node) => string): string {
  const rowEls = Array.from(tableEl.querySelectorAll("tr"));
  if (rowEls.length === 0) return "";

  const rows: string[][] = [];
  for (const tr of rowEls) {
    const cellEls = Array.from(tr.children).filter(
      (c) => c.tagName === "TH" || c.tagName === "TD"
    );
    if (cellEls.length === 0) continue;
    const cells = cellEls.map((cell) =>
      convertChildren(cell)
        .replace(/\r?\n+/g, " ")
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .trim()
    );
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
    // TEXT_NODE
    const raw = node.textContent || "";
    if (!raw) return "";
    // HTML 源码中的纯缩进换行折叠为单个空格
    if (/^[\t\r\n]+$/.test(raw)) return "";
    return raw.replace(/[\r\n\t]+/g, " ");
  }

  if (node.nodeType !== 1) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  // 忽略不可见或 UI 控件节点（例如代码块工具栏、复制按钮）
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

  // KaTeX / MathJax / data-latex 数学公式
  if (
    el.classList.contains("katex-display") ||
    (tag === "mjx-container" && el.getAttribute("display") === "true")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) return `\n\n$$\n${tex}\n$$\n\n`;
  }
  if (
    el.classList.contains("katex") ||
    tag === "mjx-container" ||
    tag === "math" ||
    el.hasAttribute("data-latex") ||
    el.hasAttribute("data-math")
  ) {
    const tex = extractTexAnnotation(el);
    if (tex) {
      const isDisplay =
        el.getAttribute("display") === "block" ||
        el.getAttribute("data-display") === "block" ||
        el.classList.contains("katex-display");
      return isDisplay ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
    }
  }

  // 本应用代码块壳体：只提取内部 <pre>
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
    if (/^(https?:\/\/|mailto:)/i.test(href) && href !== label) {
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
        // 已带嵌套列表缩进的行直接保留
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

  // span / 通用内联元素：检查 inline style（常见于飞书/Notion/Word 复制）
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
 * 若 HTML 不含富文本格式，或来源为代码编辑器语法着色，或纯文本本身已是 Markdown/LaTeX 源码，
 * 返回 null，交由输入框按默认纯文本粘贴。
 */
export function htmlToMarkdown(html: string, plainText = ""): string | null {
  if (!html || !html.trim()) return null;
  if (looksLikeMarkdownSource(plainText)) return null;
  if (typeof DOMParser === "undefined") return null;

  const doc = new DOMParser().parseFromString(html, "text/html");
  const body = doc.body;
  if (!body) return null;

  if (isEditorCodeHtml(body)) return null;

  const hasStyledInline = Array.from(body.querySelectorAll("span[style]")).some((el) => {
    const h = el as HTMLElement;
    return hasBoldStyle(h) || hasItalicStyle(h) || hasStrikeStyle(h);
  });

  if (!body.querySelector(RICH_FORMAT_TAG_SELECTOR) && !hasStyledInline) {
    return null;
  }

  const rawMd = Array.from(body.childNodes)
    .map((child) => serializeNode(child, 0))
    .join("");
  const markdown = collapseExcessBlankLines(rawMd);
  if (!markdown) return null;

  // 若转换结果没有产生任何格式提升（与纯文本完全一致），退回默认粘贴以保留浏览器原生撤回栈
  if (plainText && markdown.trim() === plainText.replace(/\r\n/g, "\n").trim()) {
    return null;
  }

  return markdown;
}
