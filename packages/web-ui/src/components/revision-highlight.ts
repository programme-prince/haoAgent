import type { MessageRevisionRecord } from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import zhCNEditor from "../locales/zh-CN/editor.json";

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{{${k}}}`
  );
}

function editorText(
  getter: () => string,
  fallback: string,
  vars?: Record<string, string | number>
): string {
  if (i18n.isInitialized) return getter();
  return interpolate(fallback, vars);
}

interface SourcePosition {
  start: { offset: number };
  end: { offset: number };
}

interface HastTextNode {
  type: "text";
  value: string;
  position?: SourcePosition;
}

interface HastElementNode {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
  position?: SourcePosition;
}

interface HastRootNode {
  type: "root";
  children: HastNode[];
}

type HastNode = HastTextNode | HastElementNode | HastRootNode | { type: "raw" | "comment" | "doctype" };

interface HighlightSpan {
  start: number;
  end: number;
  revisionId: string;
  patchIndex: number;
}

interface Entry {
  node: HastTextNode | HastElementNode;
  parent: HastRootNode | HastElementNode;
  value: string;
  start: number;
  end: number;
  position?: SourcePosition;
}

// remark-math 生成行内 code 或块级 pre > code。整颗公式作为一个单元，
// 保留 pre 和 code 的父子关系，否则 rehype-katex 会把块公式当成行内公式。
function isMath(node: HastElementNode): boolean {
  const code = node.tagName === "pre" ? node.children[0] : node;
  if (code?.type !== "element" || code.tagName !== "code") return false;
  const classes = code.properties?.className;
  return Array.isArray(classes) && classes.includes("language-math");
}

function collectEntries(tree: HastRootNode, source: string): Entry[] {
  const entries: Entry[] = [];
  let offset = 0;
  let cursor = 0;
  function visit(parent: HastRootNode | HastElementNode, bounds?: SourcePosition) {
    if (bounds) cursor = Math.max(cursor, bounds.start.offset);
    for (const node of parent.children) {
      if (node.type !== "text" && node.type !== "element") continue;
      let position = node.position;
      // 软换行与文件链接插件拆出的文本没有 position，只在父节点范围内顺序补齐。
      if (!position && bounds && node.type === "text" && node.value.trim()) {
        const start = source.indexOf(node.value, cursor);
        const end = start + node.value.length;
        if (start >= 0 && end <= bounds.end.offset) {
          position = { start: { offset: start }, end: { offset: end } };
        }
      }
      if (node.type === "element" && !isMath(node)) {
        if (!["pre", "script", "style", "mark"].includes(node.tagName)) {
          visit(node, position ?? bounds);
        }
        cursor = position?.end.offset ?? cursor;
        continue;
      }
      cursor = position?.end.offset ?? cursor;
      const value = node.type === "text"
        ? node.value
        : position ? source.slice(position.start.offset, position.end.offset) : "";
      if (!value) continue;
      entries.push({ node, parent, value, position, start: offset, end: offset + value.length });
      offset += value.length;
    }
  }
  visit(tree);
  return entries;
}

// 将 Markdown 区间投影到可见节点。列表符号、加粗定界符和段间空行
// 不占可见文字，公式只允许整块标注。
function projectRange(entries: Entry[], source: string, start: number, end: number, first: number) {
  let from: number | undefined;
  let to = 0;
  for (let i = first; i < entries.length; i++) {
    const entry = entries[i];
    const pos = entry.position;
    if (!pos || pos.end.offset <= start) continue;
    if (pos.start.offset >= end) break;
    if (entry.node.type === "element" || (start <= pos.start.offset && end >= pos.end.offset)) {
      from ??= entry.start;
      to = entry.end;
      continue;
    }
    const raw = source.slice(pos.start.offset, pos.end.offset);
    const offset = raw.indexOf(entry.value);
    // 实体、反斜杠转义等会改变字符数，部分命中时不能把源码下标当成显示下标。
    if (offset < 0) return null;
    const base = pos.start.offset + offset;
    const left = Math.max(start - base, 0);
    const right = Math.min(end - base, entry.value.length);
    if (left >= right) continue;
    from ??= entry.start + left;
    to = entry.start + right;
  }
  return from === undefined ? null : { start: from, end: to };
}

function normalizeForScore(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

function findAllIndices(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const res: number[] = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    res.push(idx);
    idx = haystack.indexOf(needle, idx + Math.max(1, needle.length));
  }
  return res;
}

function scoreMatch(
  fullText: string,
  start: number,
  length: number,
  prefixContext: string,
  suffixContext: string
): number {
  let score = 0;
  const wantPrefix = normalizeForScore(prefixContext);
  const wantSuffix = normalizeForScore(suffixContext);
  if (wantPrefix) {
    const before = normalizeForScore(fullText.slice(Math.max(0, start - 120), start));
    const maxLen = Math.min(wantPrefix.length, before.length);
    let matched = 0;
    for (let i = 1; i <= maxLen; i++) {
      if (wantPrefix[wantPrefix.length - i] === before[before.length - i]) matched++;
      else break;
    }
    score += matched * 3;
    const tail = wantPrefix.slice(-10);
    if (tail && before.includes(tail)) score += 16;
  }
  if (wantSuffix) {
    const after = normalizeForScore(fullText.slice(start + length, Math.min(fullText.length, start + length + 120)));
    const maxLen = Math.min(wantSuffix.length, after.length);
    let matched = 0;
    for (let i = 0; i < maxLen; i++) {
      if (wantSuffix[i] === after[i]) matched++;
      else break;
    }
    score += matched * 3;
    const head = wantSuffix.slice(0, 10);
    if (head && after.includes(head)) score += 16;
  }
  return score;
}

function overlapsExisting(spans: HighlightSpan[], start: number, end: number): boolean {
  return spans.some((s) => start < s.end && end > s.start);
}

function makeMark(span: HighlightSpan, child: HastNode, isEnd: boolean): HastElementNode {
  return {
    type: "element",
    tagName: "mark",
    properties: {
      className: ["msg-revision-mark"],
      dataRevisionId: span.revisionId,
      dataRevisionPatch: String(span.patchIndex),
      ...(isEnd ? { dataRevisionEnd: "true" } : {}),
      tabIndex: 0,
      role: "button",
      ariaLabel: editorText(
        () => i18n.t("editor:revisionHighlight.markAriaLabel"),
        zhCNEditor.revisionHighlight.markAriaLabel
      ),
    },
    children: [child],
  };
}

/** 使用与正文相同的公式定界符归一化，匹配后仅修改渲染树。 */
export function rehypeRevisionHighlights(
  revisions: MessageRevisionRecord[],
  normalize: (markdown: string) => string
) {
  const applied = revisions.filter((r) => r.status === "applied" && r.patches.length > 0).reverse();
  return (tree: HastRootNode, file: { value: string }) => {
    if (!applied.length) return;
    const source = file.value;
    const entries = collectEntries(tree, source);
    const fullText = entries.map((e) => e.value).join("");
    const spans: HighlightSpan[] = [];

    // 优先保留最新修订的归属，同文多处时依照可见上下文选取。
    for (const rev of applied) {
      rev.patches.forEach((patch, patchIndex) => {
        const needle = normalize(patch.revisedMarkdown).trim();
        const ranges = [];
        let first = 0;
        for (const pos of findAllIndices(source, needle)) {
          // 候选按源码顺序排列，重复词也只需向前移动。
          while (first < entries.length && (entries[first].position?.end.offset ?? 0) <= pos) first++;
          const range = projectRange(entries, source, pos, pos + needle.length, first);
          if (range) ranges.push(range);
        }
        let best: HighlightSpan | undefined;
        let bestScore = -1;
        for (const { start, end } of ranges) {
          if (overlapsExisting(spans, start, end)) continue;
          const score = scoreMatch(fullText, start, end - start, patch.prefixContext, patch.suffixContext);
          if (score > bestScore) {
            best = { start, end, revisionId: rev.id, patchIndex };
            bestScore = score;
          }
        }
        // 转义文本或缺少源码位置的插件节点保留原有纯文本匹配；
        // 投影出的候选全部与已有标注重叠时，纯文本匹配仍可能找到空闲位置。
        if (!best) {
          const plain = patch.revisedText.trim();
          for (const start of findAllIndices(fullText, plain)) {
            if (overlapsExisting(spans, start, start + plain.length)) continue;
            best = { start, end: start + plain.length, revisionId: rev.id, patchIndex };
            break;
          }
        }
        if (best) spans.push(best);
      });
    }

    if (!spans.length) return;
    spans.sort((a, b) => a.start - b.start);
    const replacements = new Map<HastNode, HastNode[]>();
    const parents = new Set<HastElementNode | HastRootNode>();
    for (const entry of entries) {
      const overlapping = spans.filter((s) => s.start < entry.end && s.end > entry.start);
      if (!overlapping.length || !entry.value.trim()) continue;
      parents.add(entry.parent);
      if (entry.node.type === "element") {
        const span = overlapping[0];
        replacements.set(entry.node, [makeMark(span, entry.node, span.end <= entry.end)]);
        continue;
      }

      const pieces: HastNode[] = [];
      let cursor = 0;
      for (const span of overlapping) {
        const start = Math.max(0, span.start - entry.start);
        const end = Math.min(entry.value.length, span.end - entry.start);
        if (start > cursor) pieces.push({ type: "text", value: entry.value.slice(cursor, start) });
        const child: HastTextNode = { type: "text", value: entry.value.slice(start, end) };
        pieces.push(makeMark(span, child, span.end <= entry.end));
        cursor = end;
      }
      if (cursor < entry.value.length) pieces.push({ type: "text", value: entry.value.slice(cursor) });
      replacements.set(entry.node, pieces);
    }

    for (const parent of parents) {
      parent.children = parent.children.flatMap((child) => replacements.get(child) ?? [child]);
    }
  };
}

export interface SelectionAnchorInfo {
  messageId: string;
  selectedText: string;
  prefixContext: string;
  suffixContext: string;
  rect: DOMRect;
}

const KATEX_TEX_ANNOTATION_SELECTOR = 'annotation[encoding="application/x-tex"]';

const SELECTION_BLOCK_TAGS = new Set([
  "P",
  "DIV",
  "SECTION",
  "ARTICLE",
  "LI",
  "UL",
  "OL",
  "TR",
  "TABLE",
  "BLOCKQUOTE",
  "PRE",
  "FIGURE",
  "FIGCAPTION",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
]);

function getKatexSourceText(el: Element): string {
  const annotation = el.querySelector(KATEX_TEX_ANNOTATION_SELECTOR);
  const tex = annotation?.textContent?.trim();
  if (tex) return tex;
  const html = el.querySelector(".katex-html");
  return (html?.textContent || el.textContent || "").trim();
}

function serializeSelectionNode(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const tag = el.tagName.toUpperCase();
  if (tag === "BR") return "\n";
  if (el.classList.contains("katex-display")) {
    return `\n$$\n${getKatexSourceText(el)}\n$$\n`;
  }
  if (el.classList.contains("katex")) {
    return `$${getKatexSourceText(el)}$`;
  }
  if (
    el.classList.contains("katex-mathml") ||
    el.classList.contains("katex-html") ||
    el.classList.contains("md-code-bar") ||
    el.classList.contains("md-code-copy-btn")
  ) {
    return "";
  }
  let inner = "";
  for (const child of Array.from(el.childNodes)) {
    inner += serializeSelectionNode(child);
  }
  if (tag === "TD" || tag === "TH") return `${inner} `;
  if (SELECTION_BLOCK_TAGS.has(tag)) return `\n${inner}\n`;
  return inner;
}

/**
 * 将 Range 内容序列化为干净文本：KaTeX 公式替换为 LaTeX 源码，避免选区包含隐藏的
 * MathML 与 HTML 双份渲染文本而变成乱码。
 */
export function serializeSelectionRange(range: Range): string {
  const fragment = range.cloneContents();
  let text = "";
  for (const child of Array.from(fragment.childNodes)) {
    text += serializeSelectionNode(child);
  }
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function expandRangeOutOfKatex(range: Range, body: HTMLElement): Range {
  const adjusted = range.cloneRange();
  const toElement = (node: Node): Element | null =>
    node.nodeType === 1 ? (node as Element) : node.parentElement;

  const startEl = toElement(adjusted.startContainer);
  const startKatex = startEl?.closest(".katex");
  if (startKatex && body.contains(startKatex)) {
    const startDisplay = startKatex.closest(".katex-display");
    if (startDisplay && body.contains(startDisplay)) adjusted.setStartBefore(startDisplay);
    else adjusted.setStartBefore(startKatex);
  }

  const endEl = toElement(adjusted.endContainer);
  const endKatex = endEl?.closest(".katex");
  if (endKatex && body.contains(endKatex)) {
    const endDisplay = endKatex.closest(".katex-display");
    if (endDisplay && body.contains(endDisplay)) adjusted.setEndAfter(endDisplay);
    else adjusted.setEndAfter(endKatex);
  }
  return adjusted;
}

/**
 * 将用户选区（可能起止于 KaTeX 公式内部）扩展为完整公式并序列化为干净的 Markdown/LaTeX 文本。
 */
export function serializeRangeWithMath(range: Range, body: HTMLElement): string {
  return serializeSelectionRange(expandRangeOutOfKatex(range, body)) || range.toString().trim();
}

/**
 * 从当前浏览器选区中提取合法的可修订 Bot 回复锚点。
 */
export function extractSelectionAnchor(
  selection: Selection | null,
  container: HTMLElement | null
): SelectionAnchorInfo | null {
  if (!selection || !container || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const rawSelectedText = selection.toString().trim();
  if (!rawSelectedText) return null;

  const rawRange = selection.getRangeAt(0);
  const startEl =
    rawRange.startContainer.nodeType === Node.ELEMENT_NODE
      ? (rawRange.startContainer as HTMLElement)
      : rawRange.startContainer.parentElement;
  const endEl =
    rawRange.endContainer.nodeType === Node.ELEMENT_NODE
      ? (rawRange.endContainer as HTMLElement)
      : rawRange.endContainer.parentElement;
  if (!startEl || !endEl) return null;
  if (!container.contains(startEl) || !container.contains(endEl)) return null;

  // 忽略操作栏、代码块工具栏、修订历史抽屉和折叠轨迹区
  const ignoredSelector = ".msg-actions-bar, .md-code-bar, .msg-revision-drawer, .activity-trace";
  if (startEl.closest(ignoredSelector) || endEl.closest(ignoredSelector)) return null;

  const body = '[data-revisable-body="true"], .msg-bot-text, .md-body-user';
  const startBody = startEl.closest<HTMLElement>(body);
  const endBody = endEl.closest<HTMLElement>(body);
  if (!startBody || startBody !== endBody) return null;

  const msgRow = startBody.closest<HTMLElement>("[data-msg-id]");
  const messageId = msgRow?.dataset.msgId;
  if (!messageId) return null;

  const range = expandRangeOutOfKatex(rawRange, startBody);
  const selectedText = serializeSelectionRange(range) || rawSelectedText;

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  let prefixContext = "";
  let suffixContext = "";
  try {
    const beforeRange = document.createRange();
    beforeRange.setStart(startBody, 0);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    prefixContext = serializeSelectionRange(beforeRange).replace(/\s+/g, " ").trim().slice(-40);

    const afterRange = document.createRange();
    afterRange.setStart(range.endContainer, range.endOffset);
    afterRange.setEnd(startBody, startBody.childNodes.length);
    suffixContext = serializeSelectionRange(afterRange).replace(/\s+/g, " ").trim().slice(0, 40);
  } catch {
    // 忽略跨边界 Range 异常，保留基本选区
  }

  return {
    messageId,
    selectedText,
    prefixContext,
    suffixContext,
    rect,
  };
}

const PREVIEW_TEX_SYMBOLS: Record<string, string> = {
  sum: "∑",
  prod: "∏",
  int: "∫",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  cdot: "·",
  times: "×",
  div: "÷",
  pm: "±",
  mp: "∓",
  le: "≤",
  leq: "≤",
  ge: "≥",
  geq: "≥",
  ne: "≠",
  neq: "≠",
  approx: "≈",
  equiv: "≡",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  leftrightarrow: "↔",
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
};

function readBalancedGroup(input: string, start: number): { content: string; end: number } | null {
  let i = start;
  while (i < input.length && /\s/.test(input[i])) i++;
  if (input[i] !== "{") return null;
  let depth = 0;
  const contentStart = i + 1;
  for (; i < input.length; i++) {
    if (input[i] === "\\" && i + 1 < input.length) {
      i++;
      continue;
    }
    if (input[i] === "{") depth++;
    else if (input[i] === "}") {
      depth--;
      if (depth === 0) {
        return { content: input.slice(contentStart, i), end: i + 1 };
      }
    }
  }
  return null;
}

function simplifyTexFractions(input: string): string {
  const macro = /\\(?:d|t)?frac\b/g;
  let result = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = macro.exec(input)) !== null) {
    const num = readBalancedGroup(input, match.index + match[0].length);
    const den = num ? readBalancedGroup(input, num.end) : null;
    if (!num || !den) continue;
    result += input.slice(cursor, match.index);
    result += `${simplifyTexFractions(num.content)}/${simplifyTexFractions(den.content)}`;
    cursor = den.end;
    macro.lastIndex = den.end;
  }
  return result + input.slice(cursor);
}

/**
 * 将可能包含 Markdown / LaTeX 的引用文本转换为单行可读摘要，
 * 供原生 title 提示、aria-label 或单行收起胶囊等无法渲染富文本的场景使用。
 */
export function formatQuotePreviewLine(text: string, maxLength = 80): string {
  let out = simplifyTexFractions(
    text
      .replace(/\r\n/g, "\n")
      .replace(/\$\$([\s\S]*?)\$\$/g, " $1 ")
      .replace(/\$([^$\n]+?)\$/g, "$1")
  )
    .replace(/\\(?:mathbf|mathrm|mathit|mathcal|mathbb|text|operatorname)\s*\{([^{}]*)\}/g, "$1")
    .replace(/\\(?:left|right|big|Big|bigg|Bigg)\b/g, "")
    .replace(/\\([A-Za-z]+)/g, (_, cmd: string) => PREVIEW_TEX_SYMBOLS[cmd] ?? cmd)
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/[*`~]/g, "")
    .replace(/[{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength).trimEnd()}…`;
  }
  return out;
}

/**
 * 构建用于输入框引用条和发送消息的预览文本：
 * 尽量避免在 `$...$` 或 `$$...$$` 公式中间拦腰截断导致语法损坏。
 */
export function buildQuotePreview(rawText: string, maxLength: number): string {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length <= maxLength) return normalized;

  const mathRanges: Array<{ start: number; end: number }> = [];
  const mathRe = /\$\$[\s\S]*?\$\$|\$[^$\n]+?\$/g;
  let match: RegExpExecArray | null;
  while ((match = mathRe.exec(normalized)) !== null) {
    mathRanges.push({ start: match.index, end: match.index + match[0].length });
  }

  const crossing = mathRanges.find((r) => r.start < maxLength && r.end > maxLength);
  if (crossing) {
    // 若跨边界公式本身不算极端冗长，优先完整保留该公式避免破坏闭合定界符。
    if (crossing.end <= maxLength * 2) {
      const tail = normalized.slice(crossing.end).trim();
      return tail ? `${normalized.slice(0, crossing.end).trimEnd()}…` : normalized.slice(0, crossing.end);
    }
    const before = normalized.slice(0, crossing.start).trimEnd();
    if (before.length >= 16) {
      return `${before}…`;
    }
    return formatQuotePreviewLine(normalized, maxLength);
  }

  return `${normalized.slice(0, maxLength).trimEnd()}…`;
}

/**
 * 将引用目标格式化为发送消息头部的 Markdown blockquote。
 * 当引用内容包含块级公式 `$$...$$` 或多行内容时自动拆行，防止块级公式和行首文字混在同一行而失效。
 */
export function formatQuotedReplyMarkdown(senderName: string, preview: string): string {
  const trimmed = preview.trim();
  if (!trimmed) {
    return editorText(
      () => i18n.t("editor:revisionHighlight.quoteHeader", { senderName }),
      zhCNEditor.revisionHighlight.quoteHeader,
      { senderName }
    );
  }

  const hasBlockMath = /\$\$[\s\S]+?\$\$/.test(trimmed);
  const hasNewline = trimmed.includes("\n");
  if (!hasBlockMath && !hasNewline) {
    return editorText(
      () => i18n.t("editor:revisionHighlight.quoteHeaderWithContent", { senderName, content: trimmed }),
      zhCNEditor.revisionHighlight.quoteHeaderWithContent,
      { senderName, content: trimmed }
    );
  }

  // 把 `$$ ... $$` 拆成独立的 blockquote 块级公式行，其余文本保持在引用块内。
  const parts = trimmed.split(/(\$\$[\s\S]+?\$\$)/g);
  const lines: string[] = [
    editorText(
      () => i18n.t("editor:revisionHighlight.quoteHeaderBlock", { senderName }),
      zhCNEditor.revisionHighlight.quoteHeaderBlock,
      { senderName }
    ),
  ];
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    const blockMatch = seg.match(/^\$\$([\s\S]+?)\$\$$/);
    if (blockMatch) {
      lines.push(">", "> $$", `> ${blockMatch[1].trim()}`, "> $$");
    } else {
      for (const line of seg.split("\n")) {
        const clean = line.trim();
        if (clean) lines.push(`> ${clean}`);
      }
    }
  }
  return lines.join("\n");
}
