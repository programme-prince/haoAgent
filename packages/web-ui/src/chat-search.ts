export const CHAT_SEARCH_HIGHLIGHT_NAME = "msg-search-match";
export const CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME = "msg-search-current-match";
const MATCH_ROW_ATTRIBUTE = "data-chat-search-match";
const CURRENT_ROW_ATTRIBUTE = "data-chat-search-current";
const MESSAGE_TEXT = ".msg-bot-text, .md-body-user, .msg-system-card";
const OMIT_TEXT = "button, [hidden], .msg-actions-bar, .md-code-bar, .katex-mathml, script, style";
const BLOCK = "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, h1, h2, h3, h4, h5, h6, li, ol, p, pre, section, table, td, th, tr, ul";

export interface ChatSearchMatch {
  row: HTMLElement;
  range: Range;
}

function makeSearchPattern(query: string): RegExp | null {
  const needle = query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return needle ? new RegExp(needle, "giu") : null;
}

export function findCaseInsensitiveRanges(text: string, query: string): Array<[number, number]> {
  const pattern = makeSearchPattern(query);
  return pattern
    ? Array.from(text.matchAll(pattern), (match) => [match.index, match.index + match[0].length])
    : [];
}

export function isFindShortcut(
  e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">
): boolean {
  return e.ctrlKey !== e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f";
}

export function shouldYieldFindShortcut(target: EventTarget | null): boolean {
  return typeof Element !== "undefined" && target instanceof Element && Boolean(
    (target instanceof HTMLElement && target.isContentEditable) ||
    target.closest(".monaco-editor, .monaco-diff-editor, .xterm, .term-screen, .term-dock, .rich-md-editor, .browser-pane, iframe, webview")
  );
}

function collectText(root: HTMLElement) {
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let text = "";
  let separate = false;

  function visit(node: Node) {
    if (node instanceof Text) {
      if (!node.data) return;
      if (separate && text) text += "\n";
      separate = false;
      const start = text.length;
      text += node.data;
      segments.push({ node, start, end: text.length });
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.matches(OMIT_TEXT) || node.tagName === "BR") {
      separate = true;
      return;
    }
    const block = node.matches(BLOCK);
    if (block) separate = true;
    if (node instanceof HTMLDetailsElement && !node.open) {
      const summary = Array.from(node.children).find((child) => child.tagName === "SUMMARY");
      if (summary) visit(summary);
      separate = true;
      return;
    }
    node.childNodes.forEach(visit);
    if (block) separate = true;
  }

  visit(root);
  return { text, segments };
}

export function computeSearchMatches(container: HTMLElement, query: string): ChatSearchMatch[] {
  if (!query.trim()) return [];
  const matches: ChatSearchMatch[] = [];

  for (const row of container.querySelectorAll<HTMLElement>("[data-msg-id]")) {
    const explicit = Array.from(row.querySelectorAll<HTMLElement>(MESSAGE_TEXT));
    const roots = explicit.length ? explicit : [row];
    for (const root of roots) {
      if (root.parentElement?.closest(MESSAGE_TEXT)) continue;
      if (root.closest(OMIT_TEXT)) continue;
      const closedDetails = root.closest("details:not([open])");
      if (closedDetails && root.closest("summary")?.parentElement !== closedDetails) continue;

      const { text, segments } = collectText(root);
      let segmentIndex = 0;
      for (const [start, end] of findCaseInsensitiveRanges(text, query)) {
        while (segments[segmentIndex].end <= start) segmentIndex++;
        const first = segments[segmentIndex];
        while (segments[segmentIndex].end < end) segmentIndex++;
        const last = segments[segmentIndex];
        const range = container.ownerDocument.createRange();
        range.setStart(first.node, start - first.start);
        range.setEnd(last.node, end - last.start);
        matches.push({ row, range });
      }
    }
  }
  return matches;
}

export function applyChatSearchHighlights(matches: ChatSearchMatch[], active: ChatSearchMatch | undefined): () => void {
  active?.row.setAttribute(CURRENT_ROW_ATTRIBUTE, "");
  const registry = globalThis.CSS?.highlights;
  if (registry && typeof Highlight === "function") {
    const all = new Highlight();
    for (const { range } of matches) all.add(range);
    if (all.size) registry.set(CHAT_SEARCH_HIGHLIGHT_NAME, all);
    const current = active && new Highlight(active.range);
    if (current) {
      current.priority = 1;
      registry.set(CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME, current);
    }
    return () => {
      if (registry.get(CHAT_SEARCH_HIGHLIGHT_NAME) === all) registry.delete(CHAT_SEARCH_HIGHLIGHT_NAME);
      if (current && registry.get(CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME) === current) {
        registry.delete(CHAT_SEARCH_CURRENT_HIGHLIGHT_NAME);
      }
      active?.row.removeAttribute(CURRENT_ROW_ATTRIBUTE);
    };
  }

  // Highlight matching rows without replacing React-owned text nodes.
  const rows = new Set(matches.map(({ row }) => row));
  for (const row of rows) row.setAttribute(MATCH_ROW_ATTRIBUTE, "");
  return () => {
    for (const row of rows) row.removeAttribute(MATCH_ROW_ATTRIBUTE);
    active?.row.removeAttribute(CURRENT_ROW_ATTRIBUTE);
  };
}
