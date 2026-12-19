import type { MessageRevisionRecord } from "@haoagent/shared";

interface HastTextNode {
  type: "text";
  value: string;
}

interface HastElementNode {
  type: "element";
  tagName: string;
  properties?: Record<string, unknown>;
  children: HastNode[];
}

interface HastRootNode {
  type: "root";
  children: HastNode[];
}

type HastNode = HastTextNode | HastElementNode | HastRootNode | { type: string; children?: HastNode[] };

interface TextNodeEntry {
  parent: HastElementNode | HastRootNode;
  node: HastTextNode;
  start: number;
  end: number;
}

interface HighlightSpan {
  start: number;
  end: number;
  revisionId: string;
  patchIndex: number;
}

function getClassList(node: HastElementNode): string[] {
  const cls = node.properties?.className;
  if (Array.isArray(cls)) return cls.map(String);
  if (typeof cls === "string") return cls.split(/\s+/).filter(Boolean);
  return [];
}

function shouldSkipElement(node: HastElementNode): boolean {
  const tag = node.tagName.toLowerCase();
  if (tag === "pre" || tag === "script" || tag === "style" || tag === "mark") return true;
  const classes = getClassList(node);
  if (classes.includes("katex") || classes.includes("md-code-shell") || classes.includes("md-code-bar")) {
    return true;
  }
  return false;
}

function collectTextEntries(
  node: HastNode,
  entries: TextNodeEntry[],
  cursor: { offset: number }
): void {
  if (node.type === "element") {
    const el = node as HastElementNode;
    if (shouldSkipElement(el)) return;
    for (const child of el.children) {
      if (child.type === "text") {
        const textNode = child as HastTextNode;
        if (textNode.value.length > 0) {
          const start = cursor.offset;
          cursor.offset += textNode.value.length;
          entries.push({ parent: el, node: textNode, start, end: cursor.offset });
        }
      } else {
        collectTextEntries(child, entries, cursor);
      }
    }
    return;
  }
  if (node.type === "root") {
    const root = node as HastRootNode;
    for (const child of root.children) {
      if (child.type === "text") {
        const textNode = child as HastTextNode;
        if (textNode.value.length > 0) {
          const start = cursor.offset;
          cursor.offset += textNode.value.length;
          entries.push({ parent: root, node: textNode, start, end: cursor.offset });
        }
      } else {
        collectTextEntries(child, entries, cursor);
      }
    }
  }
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

/**
 * 轻量 rehype 插件：基于已生效的修订记录，在渲染树中无侵入包裹高亮 <mark>，
 * 不污染原始 Markdown 表格/加粗/代码与复制文本。
 */
export function rehypeRevisionHighlights(revisions: MessageRevisionRecord[]) {
  const applied = revisions.filter((r) => r.status === "applied" && r.patches.length > 0);
  return (tree: HastRootNode) => {
    if (applied.length === 0) return;

    const entries: TextNodeEntry[] = [];
    collectTextEntries(tree, entries, { offset: 0 });
    if (entries.length === 0) return;

    const fullText = entries.map((e) => e.node.value).join("");
    const spans: HighlightSpan[] = [];

    // 从最新修订向前匹配，优先保留最新一次修订的高亮归属
    for (let rIdx = applied.length - 1; rIdx >= 0; rIdx--) {
      const rev = applied[rIdx];
      rev.patches.forEach((patch, patchIndex) => {
        const needle = patch.revisedText.trim();
        if (!needle) return;
        const positions = findAllIndices(fullText, needle);
        if (positions.length === 0) return;

        let bestPos = -1;
        let bestScore = -1;
        for (const pos of positions) {
          const end = pos + needle.length;
          if (overlapsExisting(spans, pos, end)) continue;
          const score = scoreMatch(fullText, pos, needle.length, patch.prefixContext, patch.suffixContext);
          if (bestPos === -1 || score > bestScore) {
            bestPos = pos;
            bestScore = score;
          }
        }
        if (bestPos !== -1) {
          spans.push({
            start: bestPos,
            end: bestPos + needle.length,
            revisionId: rev.id,
            patchIndex,
          });
        }
      });
    }

    if (spans.length === 0) return;
    spans.sort((a, b) => a.start - b.start);

    // 按节点分组拆分并替换为 [text?, mark, text?, ...]
    const replacements = new Map<HastTextNode, HastNode[]>();
    for (const entry of entries) {
      const overlapping = spans.filter((s) => s.start < entry.end && s.end > entry.start);
      if (overlapping.length === 0) continue;

      const pieces: HastNode[] = [];
      let localCursor = 0;
      const val = entry.node.value;

      for (const span of overlapping) {
        const relStart = Math.max(0, span.start - entry.start);
        const relEnd = Math.min(val.length, span.end - entry.start);
        if (relStart > localCursor) {
          pieces.push({ type: "text", value: val.slice(localCursor, relStart) });
        }
        if (relEnd > relStart) {
          const isEndSegment = span.end <= entry.end;
          pieces.push({
            type: "element",
            tagName: "mark",
            properties: {
              className: ["msg-revision-mark"],
              dataRevisionId: span.revisionId,
              dataRevisionPatch: String(span.patchIndex),
              ...(isEndSegment ? { dataRevisionEnd: "true" } : {}),
              tabIndex: 0,
              role: "button",
              ariaLabel: "已修订，点击查看对比或撤销",
            },
            children: [{ type: "text", value: val.slice(relStart, relEnd) }],
          });
        }
        localCursor = Math.max(localCursor, relEnd);
      }

      if (localCursor < val.length) {
        pieces.push({ type: "text", value: val.slice(localCursor) });
      }
      replacements.set(entry.node, pieces);
    }

    const touchedParents = new Set<HastElementNode | HastRootNode>();
    for (const entry of entries) {
      if (replacements.has(entry.node)) {
        touchedParents.add(entry.parent);
      }
    }

    for (const parent of touchedParents) {
      const nextChildren: HastNode[] = [];
      for (const child of parent.children) {
        if (child.type === "text" && replacements.has(child as HastTextNode)) {
          nextChildren.push(...replacements.get(child as HastTextNode)!);
        } else {
          nextChildren.push(child);
        }
      }
      parent.children = nextChildren;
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
