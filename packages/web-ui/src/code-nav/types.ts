export interface NavRange {
  /** 1-based inclusive line number. */
  startLine: number;
  /** 1-based inclusive UTF-16 column. */
  startColumn: number;
  /** 1-based inclusive line number. */
  endLine: number;
  /** 1-based exclusive UTF-16 column. */
  endColumn: number;
}

export type NavSymbolKind =
  | "file"
  | "module"
  | "namespace"
  | "class"
  | "method"
  | "property"
  | "field"
  | "constructor"
  | "enum"
  | "interface"
  | "function"
  | "variable"
  | "constant"
  | "type"
  | "struct"
  | "enumMember";

export interface NavSymbol {
  name: string;
  kind: NavSymbolKind;
  range: NavRange;
  selectionRange: NavRange;
  detail?: string;
  signature?: string;
  doc?: string;
  scopeId: number;
  exported?: boolean;
  children: NavSymbol[];
}

export interface NavImportBinding {
  local: string;
  imported: string; // "default", "*", or identifier name
  isTypeOnly?: boolean;
}

export interface NavImport {
  specifier: string;
  specifierRange: NavRange;
  isReExport?: boolean;
  isExportAll?: boolean;
  bindings: NavImportBinding[];
}

export interface NavExport {
  exported: string; // "default", "*", or identifier name
  local: string;
  source?: string; // present for `export { x } from "./source"` or `export * from "./source"`
  range?: NavRange;
  selectionRange?: NavRange;
}

export interface NavScope {
  id: number;
  parentId: number | null;
  startOffset: number;
  endOffset: number;
  /** Maps local identifier name -> declaration occurrence range & metadata. */
  declarations: Map<string, NavDeclaration>;
}

export interface NavDeclaration {
  name: string;
  kind: NavSymbolKind;
  selectionRange: NavRange;
  range: NavRange;
  signature?: string;
  doc?: string;
  scopeId: number;
  exported?: boolean;
}

export interface NavOccurrence {
  name: string;
  range: NavRange;
  offset: number;
  scopeId: number;
  isWrite: boolean;
  isDeclaration: boolean;
  isMemberAccess: boolean;
  /** True when the identifier sits inside a property access (`foo.bar` -> `bar`). */
  isTypePosition?: boolean;
}

export interface NavParsedDocument {
  language: string;
  skipped?: "too_large" | "long_line" | "unsupported";
  symbols: NavSymbol[];
  declarations: NavDeclaration[];
  imports: NavImport[];
  exports: NavExport[];
  occurrences: NavOccurrence[];
  scopes: NavScope[];
}

export interface NavLocation {
  channelId: string;
  scope: "workspace" | "channel" | "group-attachment";
  relPath: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

export interface NavHistoryEntry {
  channelId: string;
  scope: "workspace" | "channel" | "group-attachment";
  relPath: string;
  line: number;
  column: number;
}

export interface NavWorkspaceFs {
  readFile(relPath: string): Promise<string | null>;
  pathsExist(relPaths: string[]): Promise<string[]>;
  searchIdentifier(
    query: string,
    options?: { maxResults?: number; scopePath?: string; signal?: AbortSignal },
  ): Promise<Array<{ path: string; matches: Array<{ line: number; column: number; length: number; text: string }> }>>;
}

export interface NavLanguageParser {
  id: string;
  languages: readonly string[];
  parse(code: string, language: string, relPath?: string): NavParsedDocument | Promise<NavParsedDocument>;
}

export const NAV_MAX_FILE_BYTES = 512 * 1024;
export const NAV_MAX_LINE_CHARS = 4_000;

export function shouldSkipNavParsing(code: string): "too_large" | "long_line" | null {
  if (code.length > NAV_MAX_FILE_BYTES) return "too_large";
  let lineStart = 0;
  while (lineStart < code.length) {
    const nl = code.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? code.length : nl;
    if (lineEnd - lineStart > NAV_MAX_LINE_CHARS) return "long_line";
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return null;
}

export function createEmptyParsedDocument(
  language: string,
  skipped?: NavParsedDocument["skipped"],
): NavParsedDocument {
  return {
    language,
    skipped,
    symbols: [],
    declarations: [],
    imports: [],
    exports: [],
    occurrences: [],
    scopes: [{ id: 0, parentId: null, startOffset: 0, endOffset: 0, declarations: new Map() }],
  };
}

export function isTestFilePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() ?? norm;
  if (/(?:^|\/)(?:__tests__|__mocks__|test|tests|spec|specs|e2e|fixtures?)\//.test(norm)) {
    return true;
  }
  return (
    base.includes(".test.") ||
    base.includes(".spec.") ||
    base.endsWith("_test.go") ||
    base.startsWith("test_") && base.endsWith(".py") ||
    base.endsWith("_test.py") ||
    base.endsWith("_spec.rb")
  );
}

export function normalizePosixRelPath(raw: string): string {
  const replaced = raw.replace(/\\/g, "/");
  const parts: string[] = [];
  for (const seg of replaced.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return "";
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

export function dirnamePosix(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx === -1 ? "" : norm.slice(0, idx);
}

export function joinPosix(dir: string, segment: string): string {
  const raw = dir ? `${dir}/${segment}` : segment;
  return normalizePosixRelPath(raw);
}
