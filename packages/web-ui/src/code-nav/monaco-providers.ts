import type * as Monaco from "monaco-editor";
import { globalNavHistory } from "./history.js";
import { globalModelLru } from "./model-lru.js";
import { getSupportedNavLanguages, parseDocumentWithRegistry } from "./parser-registry.js";
import { resolveMultiLangImport } from "./multilang-resolver.js";
import { TREE_SITTER_SUPPORTED_LANGUAGES } from "./tree-sitter-extract.js";
import { TsModuleResolver } from "./ts-module-resolver.js";
import {
  isTestFilePath,
  type NavDeclaration,
  type NavLocation,
  type NavParsedDocument,
  type NavScope,
  type NavSymbol,
  type NavSymbolKind,
  type NavWorkspaceFs,
} from "./types.js";
import { inferLanguageFromRelPath } from "./workspace-symbol-search.js";
import { buildWorkspaceMonacoModelPath, parseWorkspaceMonacoModelUri } from "../components/monaco-language.js";

export interface RegisteredWorkspaceHost {
  channelId: string;
  fs: NavWorkspaceFs;
  openLocation: (location: NavLocation) => void;
}

const MAX_REEXPORT_DEPTH_CLICK = 4;
const MAX_REEXPORT_DEPTH_HOVER = 1;
const MAX_RIPGREP_CANDIDATE_FILES = 24;
const MAX_REF_CANDIDATE_FILES = 30;
const MAX_REF_RESULTS = 500;
const PARSE_BATCH_SIZE = 6;
const DOC_SYMBOL_TTL_MS = 60_000;
const HOVER_TTL_MS = 5_000;

const workspaceHosts = new Map<string, RegisteredWorkspaceHost>();
const resolvers = new Map<string, TsModuleResolver>();
const parsedCache = new Map<string, { codeHash: number; expiresAt: number; doc: NavParsedDocument }>();
const hoverCache = new Map<string, { expiresAt: number; value: Monaco.languages.Hover | null }>();

let registeredMonaco: typeof Monaco | null = null;
let providerDisposables: Monaco.IDisposable[] = [];

function fnv1a(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function setHoverCache(key: string, value: Monaco.languages.Hover | null): void {
  hoverCache.set(key, { expiresAt: Date.now() + HOVER_TTL_MS, value });
  while (hoverCache.size > 120) {
    const oldest = hoverCache.keys().next().value;
    if (oldest === undefined) break;
    hoverCache.delete(oldest);
  }
}

export function registerWorkspaceNavHost(host: RegisteredWorkspaceHost): () => void {
  workspaceHosts.set(host.channelId, host);
  if (!resolvers.has(host.channelId)) {
    resolvers.set(host.channelId, new TsModuleResolver(host.channelId, host.fs));
  }
  return () => {
    if (workspaceHosts.get(host.channelId) === host) {
      workspaceHosts.delete(host.channelId);
      resolvers.delete(host.channelId);
    }
  };
}

export function invalidateWorkspaceNavCaches(channelId: string, relPath?: string): void {
  resolvers.get(channelId)?.clearCache();
  if (!relPath) {
    for (const key of parsedCache.keys()) {
      if (key.startsWith(`${channelId}:`)) parsedCache.delete(key);
    }
    for (const key of hoverCache.keys()) {
      if (key.startsWith(`${channelId}:`)) hoverCache.delete(key);
    }
    return;
  }
  parsedCache.delete(`${channelId}:${relPath}`);
  for (const key of hoverCache.keys()) {
    if (key.startsWith(`${channelId}:${relPath}:`)) hoverCache.delete(key);
  }
}

async function getParsedDoc(
  channelId: string,
  relPath: string,
  code: string,
  language?: string,
): Promise<NavParsedDocument> {
  const key = `${channelId}:${relPath}`;
  const hash = fnv1a(code);
  const cached = parsedCache.get(key);
  if (cached && cached.codeHash === hash && Date.now() < cached.expiresAt) {
    return cached.doc;
  }
  const lang = language ?? inferLanguageFromRelPath(relPath);
  const doc = await parseDocumentWithRegistry(code, lang, relPath);
  parsedCache.set(key, { codeHash: hash, expiresAt: Date.now() + DOC_SYMBOL_TTL_MS, doc });
  while (parsedCache.size > 120) {
    const oldest = parsedCache.keys().next().value;
    if (oldest === undefined) break;
    parsedCache.delete(oldest);
  }
  return doc;
}

function getResolver(channelId: string, fs: NavWorkspaceFs): TsModuleResolver {
  let resolver = resolvers.get(channelId);
  if (!resolver) {
    resolver = new TsModuleResolver(channelId, fs);
    resolvers.set(channelId, resolver);
  }
  return resolver;
}

function positionInRange(
  line: number,
  col: number,
  r: { startLine: number; startColumn: number; endLine: number; endColumn: number },
): boolean {
  if (line < r.startLine || line > r.endLine) return false;
  if (line === r.startLine && col < r.startColumn) return false;
  if (line === r.endLine && col > r.endColumn) return false;
  return true;
}

function toMonacoRange(r: { startLine: number; startColumn: number; endLine: number; endColumn: number }): Monaco.IRange {
  return {
    startLineNumber: r.startLine,
    startColumn: r.startColumn,
    endLineNumber: r.endLine,
    endColumn: r.endColumn,
  };
}

function symbolKindToMonaco(monaco: typeof Monaco, kind: NavSymbolKind): Monaco.languages.SymbolKind {
  const SK = monaco.languages.SymbolKind;
  switch (kind) {
    case "file": return SK.File;
    case "module": return SK.Module;
    case "namespace": return SK.Namespace;
    case "class": return SK.Class;
    case "method": return SK.Method;
    case "property": return SK.Property;
    case "field": return SK.Field;
    case "constructor": return SK.Constructor;
    case "enum": return SK.Enum;
    case "interface": return SK.Interface;
    case "function": return SK.Function;
    case "variable": return SK.Variable;
    case "constant": return SK.Constant;
    case "type": return SK.TypeParameter;
    case "struct": return SK.Struct;
    case "enumMember": return SK.EnumMember;
    default: return SK.Variable;
  }
}

function symbolToMonaco(monaco: typeof Monaco, sym: NavSymbol): Monaco.languages.DocumentSymbol {
  return {
    name: sym.name,
    detail: sym.detail ?? "",
    kind: symbolKindToMonaco(monaco, sym.kind),
    tags: [],
    range: toMonacoRange(sym.range),
    selectionRange: toMonacoRange(sym.selectionRange),
    children: sym.children.map((c) => symbolToMonaco(monaco, c)),
  };
}

function findDeclarationInScopeChain(doc: NavParsedDocument, scopeId: number, name: string): NavDeclaration | null {
  const byId = new Map<number, NavScope>(doc.scopes.map((s) => [s.id, s]));
  let cur: NavScope | undefined = byId.get(scopeId);
  let guard = 0;
  while (cur && guard < 100) {
    const found = cur.declarations.get(name);
    if (found) return found;
    cur = cur.parentId === null ? undefined : byId.get(cur.parentId);
    guard += 1;
  }
  return null;
}

/** Ensures a background read-only peek model exists in Monaco for inline Peek Definition / References. */
async function ensurePeekModel(
  monaco: typeof Monaco,
  channelId: string,
  scope: "workspace" | "channel" | "group-attachment",
  relPath: string,
  code: string,
): Promise<Monaco.Uri> {
  const modelPath = buildWorkspaceMonacoModelPath(channelId, relPath, scope);
  const uri = monaco.Uri.parse(modelPath);
  const existing = monaco.editor.getModel(uri);
  if (existing && !existing.isDisposed()) {
    globalModelLru.touch(modelPath, () => existing.dispose(), false);
    return uri;
  }
  const lang = inferLanguageFromRelPath(relPath);
  const created = monaco.editor.createModel(code, lang, uri);
  globalModelLru.touch(modelPath, () => {
    if (!created.isDisposed()) created.dispose();
  }, false);
  return uri;
}

interface ResolvedTarget {
  relPath: string;
  declaration: NavDeclaration;
  code: string;
}

async function resolveExportedSymbol(
  channelId: string,
  fs: NavWorkspaceFs,
  relPath: string,
  exportedName: string,
  maxDepth: number,
  visited = new Set<string>(),
): Promise<ResolvedTarget | null> {
  const visitKey = `${relPath}::${exportedName}`;
  if (maxDepth < 0 || visited.has(visitKey)) return null;
  visited.add(visitKey);

  const code = await fs.readFile(relPath);
  if (!code) return null;
  const doc = await getParsedDoc(channelId, relPath, code);

  // 1. Direct exported declaration
  for (const exp of doc.exports) {
    if (exp.exported === exportedName && !exp.source && exp.selectionRange && exp.range) {
      const decl = doc.declarations.find(
        (d) =>
          d.selectionRange.startLine === exp.selectionRange!.startLine &&
          d.selectionRange.startColumn === exp.selectionRange!.startColumn,
      );
      if (decl) return { relPath, declaration: decl, code };
    }
  }

  // 2. Named declaration matching `exportedName` (handles `export { local as exported }` and TS ambient)
  for (const exp of doc.exports) {
    if (exp.exported === exportedName && !exp.source) {
      const decl = doc.declarations.find((d) => d.name === exp.local);
      if (decl) return { relPath, declaration: decl, code };
    }
  }
  const fallbackDecl = doc.declarations.find((d) => d.name === exportedName && d.exported);
  if (fallbackDecl) return { relPath, declaration: fallbackDecl, code };

  // 3. Re-export chain (`export { x as foo } from './bar'` or `export * from './bar'`)
  if (maxDepth > 0) {
    const resolver = getResolver(channelId, fs);
    for (const exp of doc.exports) {
      if (!exp.source) continue;
      if (exp.exported === exportedName || exp.exported === "*") {
        const nextFile = await resolver.resolve(relPath, exp.source);
        if (!nextFile) continue;
        const targetName = exp.exported === "*" ? exportedName : exp.local;
        const hit = await resolveExportedSymbol(channelId, fs, nextFile, targetName, maxDepth - 1, visited);
        if (hit) return hit;
      }
    }
  }

  // Last resort: non-exported declaration in same file (e.g. default or local helper)
  const anyDecl = doc.declarations.find((d) => d.name === exportedName);
  if (anyDecl) return { relPath, declaration: anyDecl, code };
  return null;
}

const TS_FAMILY_LANGS = new Set(["typescript", "javascript", "typescriptreact", "javascriptreact"]);

async function resolveModuleForLanguage(
  language: string,
  fromRelPath: string,
  specifier: string,
  resolver: TsModuleResolver,
  fs: NavWorkspaceFs,
): Promise<string | null> {
  if (TS_FAMILY_LANGS.has(language)) {
    return resolver.resolve(fromRelPath, specifier);
  }
  return resolveMultiLangImport(language, fromRelPath, specifier, fs);
}

async function resolveDefinitionForPosition(
  channelId: string,
  relPath: string,
  code: string,
  language: string,
  line: number,
  column: number,
  word: string,
  options: { passive: boolean; signal?: AbortSignal },
): Promise<Array<{ relPath: string; range: NavDeclaration["selectionRange"]; declaration?: NavDeclaration; code?: string }>> {
  const host = workspaceHosts.get(channelId);
  if (!host) return [];
  const doc = await getParsedDoc(channelId, relPath, code, language);
  const resolver = getResolver(channelId, host.fs);

  // L1: Cursor directly inside an import/export/require module specifier string
  for (const imp of doc.imports) {
    if (positionInRange(line, column, imp.specifierRange)) {
      const targetPath = await resolveModuleForLanguage(language, relPath, imp.specifier, resolver, host.fs);
      if (targetPath) {
        const targetCode = await host.fs.readFile(targetPath);
        return [{
          relPath: targetPath,
          range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
          code: targetCode ?? undefined,
        }];
      }
      return [];
    }
  }

  if (!word) return [];

  // Find occurrence under cursor for scope-aware lookup
  const occ = doc.occurrences.find((o) => o.name === word && positionInRange(line, column, o.range));
  const scopeId = occ?.scopeId ?? 0;

  // L2: Same-file lexical scope / declaration lookup
  const localDecl = findDeclarationInScopeChain(doc, scopeId, word);
  if (localDecl && !occ?.isMemberAccess) {
    return [{ relPath, range: localDecl.selectionRange, declaration: localDecl, code }];
  }

  // L3: Cross-file import binding & barrel/re-export tracing
  const maxDepth = options.passive ? MAX_REEXPORT_DEPTH_HOVER : MAX_REEXPORT_DEPTH_CLICK;
  for (const imp of doc.imports) {
    const binding = imp.bindings.find((b) => b.local === word);
    if (!binding) continue;
    const targetPath = await resolveModuleForLanguage(language, relPath, imp.specifier, resolver, host.fs);
    if (!targetPath) continue;
    if (binding.imported === "*") {
      const targetCode = await host.fs.readFile(targetPath);
      return [{
        relPath: targetPath,
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
        code: targetCode ?? undefined,
      }];
    }
    const resolved = await resolveExportedSymbol(channelId, host.fs, targetPath, binding.imported, maxDepth);
    if (resolved) {
      return [{
        relPath: resolved.relPath,
        range: resolved.declaration.selectionRange,
        declaration: resolved.declaration,
        code: resolved.code,
      }];
    }
    // Fall back to opening the resolved module file even if the specific binding wasn't matched.
    const targetCode = await host.fs.readFile(targetPath);
    return [{
      relPath: targetPath,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      code: targetCode ?? undefined,
    }];
  }

  // Passive mode (Hover) never triggers full-workspace ripgrep search to prevent I/O storms.
  if (options.passive || options.signal?.aborted) return [];

  // L4: Workspace Ripgrep fallback (filters candidate files with parser to confirm true definition)
  const coarse = await host.fs.searchIdentifier(word, {
    maxResults: 200,
    signal: options.signal,
  });
  if (options.signal?.aborted) return [];

  const ranked = coarse
    .filter((f) => f.path !== relPath && inferLanguageFromRelPath(f.path) !== "plaintext")
    .sort((a, b) => Number(isTestFilePath(a.path)) - Number(isTestFilePath(b.path)) || a.path.localeCompare(b.path))
    .slice(0, MAX_RIPGREP_CANDIDATE_FILES);

  const hits: Array<{ relPath: string; range: NavDeclaration["selectionRange"]; declaration: NavDeclaration; code: string }> = [];
  for (let i = 0; i < ranked.length; i += PARSE_BATCH_SIZE) {
    if (options.signal?.aborted) return [];
    const batch = ranked.slice(i, i + PARSE_BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (item) => {
        const targetCode = await host.fs.readFile(item.path);
        if (!targetCode) return null;
        const targetDoc = await getParsedDoc(channelId, item.path, targetCode);
        const decl = targetDoc.declarations.find((d) => d.name === word && (d.exported || d.scopeId === 0));
        if (!decl) return null;
        return { relPath: item.path, range: decl.selectionRange, declaration: decl, code: targetCode };
      }),
    );
    for (const r of results) {
      if (r) hits.push(r);
    }
    if (hits.length >= 10) break;
  }
  return hits;
}

/**
 * Registers all Monaco code navigation providers once per Monaco instance:
 * Definition (Ctrl+Click / F12), Hover, References (Peek), DocumentSymbols (Outline),
 * DocumentHighlights (Read/Write), and cross-file EditorOpener (with Back/Forward history).
 */
export function ensureCodeNavigationProviders(monaco: typeof Monaco): void {
  if (registeredMonaco === monaco) return;
  for (const d of providerDisposables) d.dispose();
  providerDisposables = [];
  registeredMonaco = monaco;

  const languages = Array.from(
    new Set([
      ...getSupportedNavLanguages(),
      ...TREE_SITTER_SUPPORTED_LANGUAGES,
      "typescript",
      "javascript",
    ]),
  );

  // 1. Definition Provider
  providerDisposables.push(
    monaco.languages.registerDefinitionProvider(languages, {
      async provideDefinition(model, position, token) {
        const parsedUri = parseWorkspaceMonacoModelUri(model.uri.toString());
        if (!parsedUri) return null;
        const host = workspaceHosts.get(parsedUri.channelId);
        if (!host) return null;

        const abort = new AbortController();
        const cancelSub = token.onCancellationRequested(() => abort.abort());
        try {
          const wordInfo = model.getWordAtPosition(position);
          const hits = await resolveDefinitionForPosition(
            parsedUri.channelId,
            parsedUri.relPath,
            model.getValue(),
            model.getLanguageId(),
            position.lineNumber,
            position.column,
            wordInfo?.word ?? "",
            { passive: false, signal: abort.signal },
          );
          if (token.isCancellationRequested || hits.length === 0) return null;

          const locations: Monaco.languages.Location[] = [];
          for (const hit of hits) {
            const uri = hit.relPath === parsedUri.relPath
              ? model.uri
              : await ensurePeekModel(monaco, parsedUri.channelId, parsedUri.scope, hit.relPath, hit.code ?? "");
            locations.push({ uri, range: toMonacoRange(hit.range) });
          }
          return locations;
        } finally {
          cancelSub.dispose();
        }
      },
    }),
  );

  // 2. Hover Provider (passive mode, 5s LRU cache)
  providerDisposables.push(
    monaco.languages.registerHoverProvider(languages, {
      async provideHover(model, position, token) {
        const parsedUri = parseWorkspaceMonacoModelUri(model.uri.toString());
        if (!parsedUri) return null;
        const wordInfo = model.getWordAtPosition(position);
        if (!wordInfo?.word) return null;

        const cacheKey = `${parsedUri.channelId}:${parsedUri.relPath}:${position.lineNumber}:${wordInfo.word}`;
        const cached = hoverCache.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) return cached.value;

        const hits = await resolveDefinitionForPosition(
          parsedUri.channelId,
          parsedUri.relPath,
          model.getValue(),
          model.getLanguageId(),
          position.lineNumber,
          position.column,
          wordInfo.word,
          { passive: true },
        );
        if (token.isCancellationRequested) return null;
        const primary = hits.find((h) => h.declaration);
        if (!primary?.declaration) {
          setHoverCache(cacheKey, null);
          return null;
        }

        const contents: Monaco.IMarkdownString[] = [];
        const lang = inferLanguageFromRelPath(primary.relPath);
        if (primary.declaration.signature) {
          contents.push({ value: `\`\`\`${lang}\n${primary.declaration.signature}\n\`\`\`` });
        }
        if (primary.declaration.doc) {
          contents.push({ value: primary.declaration.doc });
        }
        contents.push({ value: `*${primary.relPath}:${primary.declaration.selectionRange.startLine}*` });

        const hover: Monaco.languages.Hover = {
          range: {
            startLineNumber: position.lineNumber,
            startColumn: wordInfo.startColumn,
            endLineNumber: position.lineNumber,
            endColumn: wordInfo.endColumn,
          },
          contents,
        };
        setHoverCache(cacheKey, hover);
        return hover;
      },
    }),
  );

  // 3. References Provider (same-file + workspace Ripgrep + AST verification)
  providerDisposables.push(
    monaco.languages.registerReferenceProvider(languages, {
      async provideReferences(model, position, context, token) {
        const parsedUri = parseWorkspaceMonacoModelUri(model.uri.toString());
        if (!parsedUri) return null;
        const host = workspaceHosts.get(parsedUri.channelId);
        if (!host) return null;
        const wordInfo = model.getWordAtPosition(position);
        if (!wordInfo?.word) return null;

        const word = wordInfo.word;
        const abort = new AbortController();
        const cancelSub = token.onCancellationRequested(() => abort.abort());
        try {
          const locations: Monaco.languages.Location[] = [];
          const currentCode = model.getValue();
          const currentDoc = await getParsedDoc(parsedUri.channelId, parsedUri.relPath, currentCode, model.getLanguageId());
          for (const occ of currentDoc.occurrences) {
            if (occ.name !== word) continue;
            if (!context.includeDeclaration && occ.isDeclaration) continue;
            locations.push({ uri: model.uri, range: toMonacoRange(occ.range) });
          }

          const coarse = await host.fs.searchIdentifier(word, {
            maxResults: 300,
            signal: abort.signal,
          });
          if (token.isCancellationRequested) return locations;

          const otherFiles = coarse
            .filter((f) => f.path !== parsedUri.relPath && inferLanguageFromRelPath(f.path) !== "plaintext")
            .slice(0, MAX_REF_CANDIDATE_FILES);

          for (let i = 0; i < otherFiles.length && locations.length < MAX_REF_RESULTS; i += PARSE_BATCH_SIZE) {
            if (token.isCancellationRequested) break;
            const batch = otherFiles.slice(i, i + PARSE_BATCH_SIZE);
            const batchHits = await Promise.all(
              batch.map(async (item) => {
                const targetCode = await host.fs.readFile(item.path);
                if (!targetCode) return [];
                const targetDoc = await getParsedDoc(parsedUri.channelId, item.path, targetCode);
                const matching = targetDoc.occurrences.filter(
                  (occ) => occ.name === word && (context.includeDeclaration || !occ.isDeclaration),
                );
                if (matching.length === 0) return [];
                const uri = await ensurePeekModel(monaco, parsedUri.channelId, parsedUri.scope, item.path, targetCode);
                return matching.map((occ) => ({ uri, range: toMonacoRange(occ.range) }));
              }),
            );
            for (const hits of batchHits) {
              for (const loc of hits) {
                if (locations.length >= MAX_REF_RESULTS) break;
                locations.push(loc);
              }
            }
          }
          return locations;
        } finally {
          cancelSub.dispose();
        }
      },
    }),
  );

  // 4. Document Symbol Provider (Outline / Ctrl+Shift+O)
  providerDisposables.push(
    monaco.languages.registerDocumentSymbolProvider(languages, {
      async provideDocumentSymbols(model, token) {
        const parsedUri = parseWorkspaceMonacoModelUri(model.uri.toString());
        const channelId = parsedUri?.channelId ?? "__local__";
        const relPath = parsedUri?.relPath ?? model.uri.toString();
        const doc = await getParsedDoc(channelId, relPath, model.getValue(), model.getLanguageId());
        if (token.isCancellationRequested) return [];
        return doc.symbols.map((s) => symbolToMonaco(monaco, s));
      },
    }),
  );

  // 5. Document Highlight Provider (Read / Write classification)
  providerDisposables.push(
    monaco.languages.registerDocumentHighlightProvider(languages, {
      async provideDocumentHighlights(model, position, token) {
        const parsedUri = parseWorkspaceMonacoModelUri(model.uri.toString());
        const wordInfo = model.getWordAtPosition(position);
        if (!wordInfo?.word) return [];
        const doc = await getParsedDoc(
          parsedUri?.channelId ?? "__local__",
          parsedUri?.relPath ?? model.uri.toString(),
          model.getValue(),
          model.getLanguageId(),
        );
        if (token.isCancellationRequested) return [];
        return doc.occurrences
          .filter((occ) => occ.name === wordInfo.word)
          .map((occ) => ({
            range: toMonacoRange(occ.range),
            kind: occ.isWrite
              ? monaco.languages.DocumentHighlightKind.Write
              : monaco.languages.DocumentHighlightKind.Read,
          }));
      },
    }),
  );

  // 6. Cross-file EditorOpener (pushes Back/Forward stack before opening target location)
  if (typeof monaco.editor.registerEditorOpener === "function") {
    providerDisposables.push(
      monaco.editor.registerEditorOpener({
        openCodeEditor(source, resource, selectionOrPosition) {
          const targetUri = parseWorkspaceMonacoModelUri(resource.toString());
          if (!targetUri) return false;
          const host = workspaceHosts.get(targetUri.channelId);
          if (!host) return false;

          const sourceModel = source.getModel();
          const sourcePos = source.getPosition();
          const sourceUri = sourceModel ? parseWorkspaceMonacoModelUri(sourceModel.uri.toString()) : null;
          if (sourceUri && sourcePos) {
            globalNavHistory.push({
              channelId: sourceUri.channelId,
              scope: sourceUri.scope,
              relPath: sourceUri.relPath,
              line: sourcePos.lineNumber,
              column: sourcePos.column,
            });
          }

          let line = 1;
          let column = 1;
          let endLine: number | undefined;
          let endColumn: number | undefined;
          if (selectionOrPosition) {
            if ("startLineNumber" in selectionOrPosition) {
              line = selectionOrPosition.startLineNumber;
              column = selectionOrPosition.startColumn;
              endLine = selectionOrPosition.endLineNumber;
              endColumn = selectionOrPosition.endColumn;
            } else {
              line = selectionOrPosition.lineNumber;
              column = selectionOrPosition.column;
            }
          }

          globalNavHistory.push({
            channelId: targetUri.channelId,
            scope: targetUri.scope,
            relPath: targetUri.relPath,
            line,
            column,
          });

          host.openLocation({
            channelId: targetUri.channelId,
            scope: targetUri.scope,
            relPath: targetUri.relPath,
            line,
            column,
            endLine,
            endColumn,
          });
          return true;
        },
      }),
    );
  }
}
