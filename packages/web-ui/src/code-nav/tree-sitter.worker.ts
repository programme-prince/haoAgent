/// <reference lib="webworker" />
import { Language, Parser } from "@vscode/tree-sitter-wasm";
import { extractNavFromTree, TREE_SITTER_LANGUAGE_GRAMMARS } from "./tree-sitter-extract.js";
import { createEmptyParsedDocument, shouldSkipNavParsing, type NavParsedDocument } from "./types.js";

interface WorkerInitMessage {
  type: "init";
  wasmBaseUrl: string;
}

interface WorkerParseMessage {
  type: "parse";
  id: number;
  code: string;
  language: string;
  relPath?: string;
}

type WorkerIncoming = WorkerInitMessage | WorkerParseMessage;

let wasmBaseUrl = "";
let initPromise: Promise<void> | null = null;
const languageCache = new Map<string, Promise<unknown>>();
const resultCache = new Map<string, { hash: number; doc: NavParsedDocument }>();

function fnv1a(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

async function ensureParserReady(): Promise<void> {
  if (!initPromise) {
    const base = wasmBaseUrl.endsWith("/") ? wasmBaseUrl : `${wasmBaseUrl}/`;
    initPromise = (Parser as unknown as { init: (opts?: { locateFile?: (file: string) => string }) => Promise<void> }).init({
      locateFile: (fileName: string) => `${base}${fileName}`,
    });
  }
  await initPromise;
}

async function loadLanguage(grammarFile: string): Promise<unknown> {
  let pending = languageCache.get(grammarFile);
  if (!pending) {
    const base = wasmBaseUrl.endsWith("/") ? wasmBaseUrl : `${wasmBaseUrl}/`;
    const url = `${base}${grammarFile}`;
    pending = (Language as unknown as { load: (path: string) => Promise<unknown> }).load(url);
    languageCache.set(grammarFile, pending);
  }
  return pending;
}

self.addEventListener("message", (event: MessageEvent<WorkerIncoming>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "init") {
    wasmBaseUrl = msg.wasmBaseUrl;
    return;
  }

  if (msg.type === "parse") {
    void (async () => {
      try {
        const skip = shouldSkipNavParsing(msg.code);
        if (skip) {
          self.postMessage({ type: "result", id: msg.id, doc: createEmptyParsedDocument(msg.language, skip) });
          return;
        }
        const grammarFile = TREE_SITTER_LANGUAGE_GRAMMARS[msg.language.toLowerCase()];
        if (!grammarFile) {
          self.postMessage({ type: "result", id: msg.id, doc: createEmptyParsedDocument(msg.language, "unsupported") });
          return;
        }

        const hash = fnv1a(msg.code);
        const cacheKey = `${msg.language}:${msg.relPath ?? ""}`;
        const cached = resultCache.get(cacheKey);
        if (cached && cached.hash === hash) {
          self.postMessage({ type: "result", id: msg.id, doc: cached.doc });
          return;
        }

        await ensureParserReady();
        const lang = await loadLanguage(grammarFile);
        const parser = new (Parser as unknown as new () => {
          setLanguage(l: unknown): void;
          setTimeoutMicros?(micros: number): void;
          parse(source: string): { rootNode: Parameters<typeof extractNavFromTree>[0]["rootNode"]; delete(): void } | null;
          delete(): void;
        })();
        try {
          parser.setLanguage(lang);
          parser.setTimeoutMicros?.(1_000_000);
          const tree = parser.parse(msg.code);
          if (!tree) {
            self.postMessage({ type: "result", id: msg.id, doc: createEmptyParsedDocument(msg.language, "unsupported") });
            return;
          }
          try {
            const doc = extractNavFromTree(tree, msg.code, msg.language);
            resultCache.set(cacheKey, { hash, doc });
            while (resultCache.size > 64) {
              const oldest = resultCache.keys().next().value;
              if (oldest === undefined) break;
              resultCache.delete(oldest);
            }
            self.postMessage({ type: "result", id: msg.id, doc });
          } finally {
            tree.delete();
          }
        } finally {
          parser.delete();
        }
      } catch (err) {
        self.postMessage({
          type: "error",
          id: msg.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }
});
