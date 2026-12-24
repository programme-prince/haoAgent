import { parentPort } from "node:worker_threads";
import {
  discoverHistorySources, readHistoryMessages, scanHistorySource,
  type HistorySource, type SourceAgent,
} from "./sources.js";

export type HistoryWorkerRequest =
  | { type: "discover"; agent: SourceAgent; env?: NodeJS.ProcessEnv }
  | { type: "next" }
  | { type: "scan"; source: HistorySource; env?: NodeJS.ProcessEnv }
  | { type: "read"; source: HistorySource; providerSessionId: string; before?: number; limit: number; env?: NodeJS.ProcessEnv };

let discovery: AsyncIterator<HistorySource> | undefined;

async function handle(request: HistoryWorkerRequest) {
  switch (request.type) {
    case "discover":
      await discovery?.return?.();
      discovery = discoverHistorySources(request.agent, request.env)[Symbol.asyncIterator]();
      return;
    case "next":
      return (await discovery?.next())?.value;
    case "scan":
      return scanHistorySource(request.source, request.env);
    case "read":
      return readHistoryMessages(request.source, request.providerSessionId, request.before, request.limit, request.env);
  }
}

parentPort?.on("message", (request: HistoryWorkerRequest) => {
  void handle(request).then(
    value => parentPort?.postMessage({ value }),
    error => parentPort?.postMessage({
      code: error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "missing" : "unreadable",
    }),
  );
});
