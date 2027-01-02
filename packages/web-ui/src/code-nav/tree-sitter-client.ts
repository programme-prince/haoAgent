import { registerLanguageParser } from "./parser-registry.js";
import { TREE_SITTER_SUPPORTED_LANGUAGES } from "./tree-sitter-extract.js";
import { createEmptyParsedDocument, type NavLanguageParser, type NavParsedDocument } from "./types.js";

const FIRST_LOAD_TIMEOUT_MS = 8_000;
const PARSE_TIMEOUT_MS = 2_000;

interface PendingRequest {
  language: string;
  resolve: (doc: NavParsedDocument) => void;
  timer: ReturnType<typeof setTimeout>;
}

let workerInstance: Worker | null = null;
let workerFailed = false;
let registered = false;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();
const loadedLanguages = new Set<string>();

function resolveWasmBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.href) {
    return new URL("./tree-sitter/", window.location.href).href;
  }
  return "./tree-sitter/";
}

async function getWorker(): Promise<Worker | null> {
  if (workerFailed || typeof Worker === "undefined") return null;
  if (workerInstance) return workerInstance;
  try {
    const { default: TreeSitterWorker } = await import("./tree-sitter.worker.ts?worker");
    const worker = new TreeSitterWorker();
    worker.addEventListener("message", (event: MessageEvent<{ type: string; id: number; doc?: NavParsedDocument }>) => {
      const msg = event.data;
      if (!msg || typeof msg.id !== "number") return;
      const req = pending.get(msg.id);
      if (!req) return;
      pending.delete(msg.id);
      clearTimeout(req.timer);
      if (msg.type === "result" && msg.doc) {
        loadedLanguages.add(msg.doc.language.toLowerCase());
        req.resolve(msg.doc);
      } else {
        req.resolve(createEmptyParsedDocument(req.language, "unsupported"));
      }
    });
    worker.addEventListener("error", () => {
      workerFailed = true;
      for (const req of pending.values()) {
        clearTimeout(req.timer);
        req.resolve(createEmptyParsedDocument(req.language, "unsupported"));
      }
      pending.clear();
      worker.terminate();
      workerInstance = null;
    });
    worker.postMessage({ type: "init", wasmBaseUrl: resolveWasmBaseUrl() });
    workerInstance = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

export const treeSitterWorkerParser: NavLanguageParser = {
  id: "tree-sitter-wasm-worker",
  languages: TREE_SITTER_SUPPORTED_LANGUAGES,
  async parse(code: string, language: string, relPath?: string): Promise<NavParsedDocument> {
    const worker = await getWorker();
    if (!worker) {
      return createEmptyParsedDocument(language, "unsupported");
    }
    const id = nextRequestId++;
    const timeoutMs = loadedLanguages.has(language.toLowerCase()) ? PARSE_TIMEOUT_MS : FIRST_LOAD_TIMEOUT_MS;
    return new Promise<NavParsedDocument>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // Returning `unsupported` lets the registry seamlessly fall back to builtin-ts-js.
        resolve(createEmptyParsedDocument(language, "unsupported"));
      }, timeoutMs);
      pending.set(id, { language, resolve, timer });
      worker.postMessage({ type: "parse", id, code, language, relPath });
    });
  },
};

/**
 * Lazily registers the Tree-sitter WASM Worker parser with the navigation registry.
 * Does NOT spawn the Worker or fetch any `.wasm` file until a supported file is parsed.
 */
export function ensureTreeSitterNavRegistered(): () => void {
  if (registered) return () => {};
  registered = true;
  const unregister = registerLanguageParser(treeSitterWorkerParser);
  return () => {
    registered = false;
    unregister();
  };
}
