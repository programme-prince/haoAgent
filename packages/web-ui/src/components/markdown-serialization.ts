export interface MarkdownSourceMeta {
  eol: "\r\n" | "\n";
  trailingNewline: boolean;
}

export function extractMarkdownSourceMeta(source: string): MarkdownSourceMeta {
  return {
    eol: source.includes("\r\n") ? "\r\n" : "\n",
    trailingNewline: source.endsWith("\n"),
  };
}

/**
 * Restore the original file's line-ending convention (CRLF vs LF) and trailing newline
 * when serializing Tiptap's Markdown output back to disk.
 */
export function applyMarkdownSourceMeta(markdown: string, meta: MarkdownSourceMeta): string {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ");
  if (!normalized.trim()) {
    return "";
  }
  const withoutTrailing = normalized.replace(/\n+$/, "");
  const withTrailing = meta.trailingNewline ? `${withoutTrailing}\n` : withoutTrailing;
  return meta.eol === "\r\n" ? withTrailing.replace(/\n/g, "\r\n") : withTrailing;
}

export function normalizeMarkdownForCompare(markdown: string): string {
  return markdown.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").replace(/\n+$/, "");
}
