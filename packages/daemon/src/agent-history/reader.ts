import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { HistoryWorkerRequest } from "./reader-worker.js";

export class HistoryReadError extends Error {
  constructor(readonly state: "missing" | "unreadable") {
    super(state);
  }
}

// Vitest and the daemon dev command load TypeScript source. The desktop runs
// the compiled worker directly, without a dependency on a TypeScript loader.
function startReader() {
  if (!import.meta.url.endsWith(".ts")) return new Worker(new URL("./reader-worker.js", import.meta.url), { execArgv: [] });
  const require = createRequire(import.meta.url);
  const api = require.resolve("tsx/esm/api");
  const entry = new URL("./reader-worker.ts", import.meta.url).href;
  return new Worker(
    `const { tsImport } = require(${JSON.stringify(api)}); tsImport(${JSON.stringify(entry)}, ${JSON.stringify(import.meta.url)});`,
    { eval: true, execArgv: [] },
  );
}

export async function withHistoryReader<T>(
  operation: (call: <R>(request: HistoryWorkerRequest) => Promise<R>) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const worker = startReader();
  try {
    return await operation(<R>(request: HistoryWorkerRequest) => new Promise<R>((resolve, reject) => {
      signal?.throwIfAborted();
      const cleanup = () => {
        clearTimeout(timeout);
        worker.off("message", message);
        worker.off("error", failed);
        worker.off("exit", failed);
        signal?.removeEventListener("abort", failed);
      };
      const message = (response: { value: R; code?: "missing" | "unreadable" }) => {
        cleanup();
        if (response.code) reject(new HistoryReadError(response.code));
        else resolve(response.value);
      };
      const failed = () => {
        cleanup();
        reject(new Error("History worker stopped before finishing the request"));
      };
      const timeout = setTimeout(failed, 60_000);
      worker.once("message", message);
      worker.once("error", failed);
      worker.once("exit", failed);
      signal?.addEventListener("abort", failed, { once: true });
      worker.postMessage(request);
    }));
  } finally {
    await worker.terminate();
  }
}
