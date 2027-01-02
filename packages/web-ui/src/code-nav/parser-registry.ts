import { parseTsDocument } from "./ts-parser.js";
import { createEmptyParsedDocument, type NavLanguageParser, type NavParsedDocument } from "./types.js";

const TS_JS_LANGUAGES = ["typescript", "javascript", "typescriptreact", "javascriptreact"] as const;

const builtinTsParser: NavLanguageParser = {
  id: "builtin-ts-js",
  languages: TS_JS_LANGUAGES,
  parse(code: string, language: string) {
    return parseTsDocument(code, language);
  },
};

/**
 * Registered parsers ordered from highest priority (most recently added) to fallback.
 * Batch 7 registers the Tree-sitter WASM multi-language Worker parser here while keeping
 * `builtin-ts-js` as an instant, zero-WASM fallback for TS/JS.
 */
const registeredParsers: NavLanguageParser[] = [builtinTsParser];

export function registerLanguageParser(parser: NavLanguageParser): () => void {
  const existingIdx = registeredParsers.findIndex((p) => p.id === parser.id);
  if (existingIdx !== -1) registeredParsers.splice(existingIdx, 1);
  // Insert ahead of builtin fallback.
  registeredParsers.unshift(parser);
  return () => {
    const idx = registeredParsers.findIndex((p) => p === parser);
    if (idx !== -1) registeredParsers.splice(idx, 1);
  };
}

export function getSupportedNavLanguages(): string[] {
  const set = new Set<string>();
  for (const parser of registeredParsers) {
    for (const lang of parser.languages) set.add(lang);
  }
  return Array.from(set);
}

export function hasParserForLanguage(language: string): boolean {
  const norm = language.toLowerCase();
  return registeredParsers.some((p) => p.languages.includes(norm));
}

export async function parseDocumentWithRegistry(
  code: string,
  language: string,
  relPath?: string,
): Promise<NavParsedDocument> {
  const norm = language.toLowerCase();
  for (const parser of registeredParsers) {
    if (!parser.languages.includes(norm)) continue;
    try {
      const result = await parser.parse(code, norm, relPath);
      if (result.skipped !== "unsupported") return result;
    } catch {
      // Fall through to the next registered parser (e.g. builtin TS/JS fallback).
    }
  }
  return createEmptyParsedDocument(norm, "unsupported");
}

/** Synchronous TS/JS helper used by unit tests and fast in-memory checks. */
export function parseDocumentSync(code: string, language: string): NavParsedDocument {
  const norm = language.toLowerCase();
  if ((TS_JS_LANGUAGES as readonly string[]).includes(norm)) {
    return parseTsDocument(code, norm);
  }
  return createEmptyParsedDocument(norm, "unsupported");
}
