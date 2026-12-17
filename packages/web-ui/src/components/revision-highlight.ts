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
  const selectedText = selection.toString().trim();
  if (!selectedText) return null;

  const range = selection.getRangeAt(0);
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as HTMLElement)
      : range.endContainer.parentElement;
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

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;

  let prefixContext = "";
  let suffixContext = "";
  try {
    const beforeRange = document.createRange();
    beforeRange.setStart(startBody, 0);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    prefixContext = beforeRange.toString().replace(/\s+/g, " ").trim().slice(-40);

    const afterRange = document.createRange();
    afterRange.setStart(range.endContainer, range.endOffset);
    afterRange.setEnd(startBody, startBody.childNodes.length);
    suffixContext = afterRange.toString().replace(/\s+/g, " ").trim().slice(0, 40);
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
