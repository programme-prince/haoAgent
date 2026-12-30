export const CHAT_SEARCH_HIGHLIGHT_NAME = "msg-search-match";
export const CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME = "msg-search-current-match";
export const CHAT_SEARCH_CURRENT_CLASS = "msg-search-current";
export const CHAT_SEARCH_MARK_CLASS = "msg-search-mark";
export const CHAT_SEARCH_MARK_CURRENT_CLASS = "msg-search-mark-current";

export interface ChatSearchMatchGroup {
  messageId: string;
  count: number;
}

export function findCaseInsensitiveRanges(text: string, query: string): Array<[number, number]> {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle || !text) return [];
  const haystack = text.toLocaleLowerCase();
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    ranges.push([idx, idx + needle.length]);
    from = idx + needle.length;
  }
  return ranges;
}

/**
 * True for Ctrl+F / Cmd+F without Shift or Alt.
 */
export function isFindShortcut(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">
): boolean {
  if (e.ctrlKey === e.metaKey) return false;
  if (e.shiftKey || e.altKey) return false;
  return e.key.toLowerCase() === "f";
}

/**
 * Focus targets whose own Ctrl+F handler should win (Monaco, terminal, rich editors, browser preview, open search bar).
 */
export function shouldYieldFindShortcut(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      ".monaco-editor, .monaco-diff-editor, .xterm, .term-screen, .term-dock, .rich-md-editor, .browser-pane, .browser-find-bar, .chat-search-bar"
    )
  );
}

const IGNORED_NODE_SELECTOR = "button, .msg-actions-bar, .md-code-bar, .msg-search-ignore, script, style, mark";

function collectTextSegments(root: HTMLElement): Array<{ node: Text; text: string; start: number; end: number }> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(IGNORED_NODE_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const segments: Array<{ node: Text; text: string; start: number; end: number }> = [];
  let offset = 0;
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    const text = node.nodeValue ?? "";
    if (text) {
      segments.push({ node, text, start: offset, end: offset + text.length });
      offset += text.length;
    }
    current = walker.nextNode();
  }
  return segments;
}

function getMessageTextRoots(msgEl: HTMLElement): HTMLElement[] {
  const explicit = Array.from(
    msgEl.querySelectorAll<HTMLElement>(".msg-bot-text, .md-body-user, .msg-system-card")
  );
  if (explicit.length > 0) {
    return explicit.filter((el) => !explicit.some((other) => other !== el && other.contains(el)));
  }
  return [msgEl];
}

/**
 * Collects all case-insensitive match ranges in rendered message text (Markdown plain text as displayed).
 * Returns one group per matching message (in document order) and DOM Ranges per message.
 */
export function computeSearchMatches(
  container: HTMLElement,
  query: string
): { groups: ChatSearchMatchGroup[]; rangesByMessage: Map<string, Range[]> } {
  const groups: ChatSearchMatchGroup[] = [];
  const rangesByMessage = new Map<string, Range[]>();
  const trimmed = query.trim();
  if (!trimmed) return { groups, rangesByMessage };

  const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-msg-id]"));
  for (const row of rows) {
    const messageId = row.dataset.msgId;
    if (!messageId) continue;
    const textSegments: Array<{ node: Text; start: number; end: number }> = [];
    let combined = "";
    for (const root of getMessageTextRoots(row)) {
      for (const seg of collectTextSegments(root)) {
        textSegments.push({ node: seg.node, start: combined.length, end: combined.length + seg.text.length });
        combined += seg.text;
      }
      combined += "\n";
    }
    const matches = findCaseInsensitiveRanges(combined, trimmed);
    if (matches.length === 0) continue;
    const ranges: Range[] = [];
    for (const [start, end] of matches) {
      const range = document.createRange();
      let started = false;
      for (const seg of textSegments) {
        if (!started && seg.end > start) {
          range.setStart(seg.node, Math.max(0, start - seg.start));
          started = true;
        }
        if (started && seg.end >= end) {
          range.setEnd(seg.node, Math.max(0, end - seg.start));
          break;
        }
      }
      if (started && !range.collapsed) ranges.push(range);
    }
    if (ranges.length > 0) {
      groups.push({ messageId, count: ranges.length });
      rangesByMessage.set(messageId, ranges);
    }
  }
  return { groups, rangesByMessage };
}

export interface ChatSearchHighlightHandle {
  matches: ChatSearchMatchGroup[];
  clear: () => void;
  /** Bounding rect of the active occurrence (or active row), if available. */
  getActiveRect: () => DOMRect | null;
}

function hasCssHighlightsSupport(): boolean {
  return (
    typeof Highlight !== "undefined" &&
    typeof CSS !== "undefined" &&
    typeof CSS.highlights?.set === "function" &&
    typeof CSS.highlights?.delete === "function"
  );
}

export function applyChatSearchHighlights(
  container: HTMLElement,
  query: string,
  activeMessageId: string | null,
  activeOccurrence = 0,
  precomputed?: { groups: ChatSearchMatchGroup[]; rangesByMessage: Map<string, Range[]> }
): ChatSearchHighlightHandle {
  clearChatSearchHighlights(container);
  const trimmed = query.trim();
  const { groups, rangesByMessage } = precomputed ?? computeSearchMatches(container, trimmed);
  const activeRow = activeMessageId
    ? container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(activeMessageId)}"]`)
    : null;
  activeRow?.classList.add(CHAT_SEARCH_CURRENT_CLASS);

  if (hasCssHighlightsSupport()) {
    const allRanges: Range[] = [];
    for (const ranges of rangesByMessage.values()) allRanges.push(...ranges);
    if (allRanges.length > 0) {
      CSS.highlights.set(CHAT_SEARCH_HIGHLIGHT_NAME, new Highlight(...allRanges));
    }
    const activeRanges = (activeMessageId && rangesByMessage.get(activeMessageId)) || [];
    const activeRange =
      activeRanges[Math.min(Math.max(0, activeOccurrence), Math.max(0, activeRanges.length - 1))];
    if (activeRange) {
      CSS.highlights.set(CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME, new Highlight(activeRange));
    }
    return {
      matches: groups,
      clear: () => clearChatSearchHighlights(container),
      getActiveRect: () => {
        try {
          return activeRange?.getBoundingClientRect() ?? activeRow?.getBoundingClientRect() ?? null;
        } catch {
          return activeRow?.getBoundingClientRect() ?? null;
        }
      },
    };
  }

  // Fallback: wrap text nodes in temporary <mark> elements (cleaned up on close).
  const createdMarks: HTMLElement[] = [];
  let activeMark: HTMLElement | null = null;
  if (trimmed) {
    for (const [messageId, ranges] of rangesByMessage.entries()) {
      const sorted = ranges.slice().sort((a, b) => -a.compareBoundaryPoints(Range.START_TO_START, b));
      const batch: HTMLElement[] = [];
      sorted.forEach((range, idx) => {
        try {
          const mark = document.createElement("mark");
          mark.className = CHAT_SEARCH_MARK_CLASS;
          const targetOcc = idx === Math.min(Math.max(0, activeOccurrence), ranges.length - 1);
          if (messageId === activeMessageId && targetOcc) {
            mark.classList.add(CHAT_SEARCH_MARK_CURRENT_CLASS);
          }
          range.surroundContents(mark);
          batch.push(mark);
          createdMarks.push(mark);
          if (messageId === activeMessageId && targetOcc) activeMark = mark;
        } catch {
          // Ignore partial-element ranges that cannot be surrounded cleanly.
        }
      });
      batch.reverse();
      if (!activeMark && messageId === activeMessageId && batch[0]) {
        batch[0].classList.add(CHAT_SEARCH_MARK_CURRENT_CLASS);
        activeMark = batch[0];
      }
    }
  }

  return {
    matches: groups,
    clear: () => clearChatSearchHighlights(container),
    getActiveRect: () => {
      try {
        return activeMark?.getBoundingClientRect() ?? activeRow?.getBoundingClientRect() ?? null;
      } catch {
        return activeRow?.getBoundingClientRect() ?? null;
      }
    },
  };
}

export function clearChatSearchHighlights(container: HTMLElement | null): void {
  if (typeof CSS !== "undefined" && typeof CSS.highlights?.delete === "function") {
    try {
      CSS.highlights.delete(CHAT_SEARCH_HIGHLIGHT_NAME);
      CSS.highlights.delete(CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME);
    } catch {
      // ignore
    }
  }
  if (!container) return;
  container.querySelectorAll(`.${CHAT_SEARCH_CURRENT_CLASS}`).forEach((el) => {
    el.classList.remove(CHAT_SEARCH_CURRENT_CLASS);
  });
  const marks = Array.from(container.querySelectorAll(`mark.${CHAT_SEARCH_MARK_CLASS}`));
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(mark.textContent ?? ""), mark);
    parent.normalize();
  }
}
