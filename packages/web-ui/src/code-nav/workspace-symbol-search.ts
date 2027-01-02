import { parseDocumentWithRegistry } from "./parser-registry.js";
import { isTestFilePath, type NavSymbol, type NavSymbolKind, type NavWorkspaceFs } from "./types.js";

export interface WorkspaceSymbolResult {
  name: string;
  kind: NavSymbolKind;
  path: string;
  line: number;
  column: number;
  containerName?: string;
  signature?: string;
  score: number;
  isTestFile: boolean;
}

const MAX_COARSE_RESULTS = 200;
const MAX_FILES_TO_PARSE = 28;
const MAX_OUTPUT_SYMBOLS = 120;
const BATCH_SIZE = 6;

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  py: "python",
  pyw: "python",
  go: "go",
  rs: "rust",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
};

export function inferLanguageFromRelPath(relPath: string): string {
  const base = relPath.split(/[\\/]/).pop() ?? relPath;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "plaintext";
  return EXT_TO_LANG[base.slice(dotIdx + 1).toLowerCase()] ?? "plaintext";
}

function flattenSymbols(symbols: NavSymbol[], containerName?: string): Array<{ sym: NavSymbol; containerName?: string }> {
  const out: Array<{ sym: NavSymbol; containerName?: string }> = [];
  for (const sym of symbols) {
    out.push({ sym, containerName });
    if (sym.children.length > 0) {
      out.push(...flattenSymbols(sym.children, sym.name));
    }
  }
  return out;
}

export function scoreWorkspaceSymbol(name: string, query: string, isTest: boolean, kind: NavSymbolKind): number {
  const lowerName = name.toLocaleLowerCase();
  const lowerQuery = query.toLocaleLowerCase();
  let score = -1;
  if (lowerName === lowerQuery) score = 200;
  else if (lowerName.startsWith(lowerQuery)) score = 140 - Math.min(40, lowerName.length - lowerQuery.length);
  else if (lowerName.includes(lowerQuery)) score = 90 - Math.min(30, lowerName.indexOf(lowerQuery));
  else {
    // Subsequence fallback
    let cursor = 0;
    for (let i = 0; i < lowerName.length && cursor < lowerQuery.length; i += 1) {
      if (lowerName[i] === lowerQuery[cursor]) cursor += 1;
    }
    if (cursor === lowerQuery.length) score = 50;
  }
  if (score < 0) return -1;

  // Prefer high-signal structural declarations over local variables/properties.
  if (kind === "class" || kind === "interface" || kind === "struct" || kind === "enum") score += 20;
  else if (kind === "function" || kind === "type" || kind === "method") score += 15;
  else if (kind === "constant") score += 5;

  // Penalize test files so production definitions always float to the top (matching Orca -40 penalty).
  if (isTest) score -= 40;
  return score;
}

export interface SearchWorkspaceSymbolsOptions {
  signal?: AbortSignal;
  onFirstHits?: (hits: WorkspaceSymbolResult[]) => void;
  maxSymbols?: number;
}

/**
 * Searches workspace symbols (`#symbol` in Quick Open) by using Ripgrep/backend search
 * as a coarse filter, then parsing candidate files with the registered parser pipeline
 * (TS/JS built-in in Batch 3, Tree-sitter WASM multi-language in Batch 7).
 */
export async function searchWorkspaceSymbols(
  fs: NavWorkspaceFs,
  rawQuery: string,
  options: SearchWorkspaceSymbolsOptions = {},
): Promise<WorkspaceSymbolResult[]> {
  const query = rawQuery.trim();
  if (!query) return [];
  if (options.signal?.aborted) return [];

  const coarse = await fs.searchIdentifier(query, {
    maxResults: MAX_COARSE_RESULTS,
    signal: options.signal,
  });
  if (options.signal?.aborted) return [];

  // Prioritize production code files before test files and cap parsed file count.
  const rankedPaths = coarse
    .map((f) => ({ path: f.path, isTest: isTestFilePath(f.path), hits: f.matches.length }))
    .filter((f) => inferLanguageFromRelPath(f.path) !== "plaintext")
    .sort((a, b) => Number(a.isTest) - Number(b.isTest) || b.hits - a.hits || a.path.localeCompare(b.path))
    .slice(0, MAX_FILES_TO_PARSE);

  const results: WorkspaceSymbolResult[] = [];
  const seen = new Set<string>();
  const maxSymbols = options.maxSymbols ?? MAX_OUTPUT_SYMBOLS;
  let emittedFirstHits = false;

  for (let start = 0; start < rankedPaths.length; start += BATCH_SIZE) {
    if (options.signal?.aborted) return [];
    const batch = rankedPaths.slice(start, start + BATCH_SIZE);
    const parsedBatch = await Promise.all(
      batch.map(async (item) => {
        const code = await fs.readFile(item.path);
        if (!code || options.signal?.aborted) return [];
        const lang = inferLanguageFromRelPath(item.path);
        const doc = await parseDocumentWithRegistry(code, lang, item.path);
        if (doc.skipped) return [];
        const localHits: WorkspaceSymbolResult[] = [];
        for (const { sym, containerName } of flattenSymbols(doc.symbols)) {
          const score = scoreWorkspaceSymbol(sym.name, query, item.isTest, sym.kind);
          if (score < 0) continue;
          const key = `${item.path}:${sym.selectionRange.startLine}:${sym.selectionRange.startColumn}:${sym.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          localHits.push({
            name: sym.name,
            kind: sym.kind,
            path: item.path,
            line: sym.selectionRange.startLine,
            column: sym.selectionRange.startColumn,
            containerName,
            signature: sym.signature,
            score,
            isTestFile: item.isTest,
          });
        }
        return localHits;
      }),
    );

    for (const hits of parsedBatch) results.push(...hits);
    results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
    if (!emittedFirstHits && results.length > 0 && options.onFirstHits) {
      emittedFirstHits = true;
      options.onFirstHits(results.slice(0, maxSymbols));
    }
    if (results.length >= maxSymbols * 2) break;
  }

  return results.slice(0, maxSymbols);
}
