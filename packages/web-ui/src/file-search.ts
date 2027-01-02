import type { WorkspaceFileSearchRequest } from "@haoagent/shared";
import { filterQuickOpenPaths } from "./quick-open.js";

export const MAX_VISIBLE_FILE_MATCHES = 50;
export const SEARCH_DEBOUNCE_MS = 250;

export interface FileSearchOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
  scopePath: string;
}

export const DEFAULT_FILE_SEARCH_OPTIONS: FileSearchOptions = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  include: "",
  exclude: "",
  scopePath: "",
};

/** Splits include/exclude glob input on commas/newlines while keeping `{a,b}` braces intact. */
export function splitGlobInput(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let braceDepth = 0;
  for (const ch of value) {
    if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    if ((ch === "," || ch === "\n" || ch === "\r") && braceDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) out.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) out.push(tail);
  return out;
}

export function buildTextSearchRequest(query: string, options: FileSearchOptions): WorkspaceFileSearchRequest {
  const include = splitGlobInput(options.include);
  const exclude = splitGlobInput(options.exclude);
  const scopePath = options.scopePath.trim();
  return {
    query: query.trim(),
    ...(options.caseSensitive ? { caseSensitive: true } : {}),
    ...(options.wholeWord ? { wholeWord: true } : {}),
    ...(options.regex ? { regex: true } : {}),
    ...(include.length > 0 ? { include } : {}),
    ...(exclude.length > 0 ? { exclude } : {}),
    ...(scopePath ? { scopePath } : {}),
  };
}

export interface HighlightParts {
  before: string;
  match: string;
  after: string;
}

/** Slices a server match (1-based UTF-16 column + highlight length) into render segments. */
export function splitMatchHighlight(text: string, column: number, length: number): HighlightParts {
  const safeLength = Math.max(0, Math.floor(length));
  if (safeLength === 0) return { before: text, match: "", after: "" };
  const start = Math.max(0, Math.min(Math.floor(column) - 1, text.length));
  const end = Math.max(start, Math.min(start + safeLength, text.length));
  return {
    before: text.slice(0, start),
    match: text.slice(start, end),
    after: text.slice(end),
  };
}

export function searchFileMatches(
  paths: string[],
  query: string,
  limit = MAX_VISIBLE_FILE_MATCHES,
): { visible: string[]; hidden: number } {
  const matches = filterQuickOpenPaths(paths, query);
  if (matches.length <= limit) return { visible: matches, hidden: 0 };
  return { visible: matches.slice(0, limit), hidden: matches.length - limit };
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError";
}

/**
 * Tracks the newest search request so stale responses are dropped and
 * in-flight requests are aborted when the query changes or the view unmounts.
 */
export class LatestSearchGate {
  private seq = 0;
  private controller: AbortController | null = null;

  begin(): { seq: number; signal: AbortSignal } {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.seq += 1;
    return { seq: this.seq, signal: controller.signal };
  }

  isCurrent(seq: number): boolean {
    return seq === this.seq;
  }

  cancel(): void {
    this.seq += 1;
    this.controller?.abort();
    this.controller = null;
  }
}

export interface TreeScopeContext {
  projectView: boolean;
  group: boolean;
  /** True when the visible group tree is rooted at the workspace itself (custom root or remote). */
  treeIsWorkspaceRoot: boolean;
}

/** Maps a file-tree directory path to the workspace search scopePath (null = folder not searchable). */
export function mapTreePathToSearchScope(treePath: string, ctx: TreeScopeContext): string | null {
  if (ctx.projectView) return treePath;
  if (!ctx.group) return null;
  if (ctx.treeIsWorkspaceRoot) return treePath;
  if (treePath === "workspace") return "";
  if (treePath.startsWith("workspace/")) return treePath.slice("workspace/".length);
  return null;
}
