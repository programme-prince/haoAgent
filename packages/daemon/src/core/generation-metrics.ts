import { supportsRuntimePerRequestTps, type RuntimeEvent, type RuntimeType } from "@haoagent/shared";
import type { MagpieUsageEntry } from "./magpie-usage.js";

type UsageEvent = Extract<RuntimeEvent, { type: "usage" }>;
type Sample = { ms: number; output: number };

// One usage key is one replaceable bill. Several bills may refer to the same
// request. Router timings and streamed timings are alternative measurements.
export class TurnGenerationMetrics {
  private bills = new Map<string, Map<string, Sample>>();
  private readonly tpsEnabled: boolean;

  constructor(runtime?: RuntimeType) {
    this.tpsEnabled = runtime === undefined ? true : supportsRuntimePerRequestTps(runtime);
  }

  record(key: string, event: UsageEvent, routes: MagpieUsageEntry[] = []) {
    if (event.live || !this.tpsEnabled) return;
    const previous = this.bills.get(key);
    const samples = new Map<string, Sample>();
    this.bills.set(key, samples);
    let remaining = event.usage.output;
    const add = (id: string | undefined, output: number, ms?: number) => {
      if (!id || samples.has(id) || !ms || !Number.isSafeInteger(ms) || ms <= 0 ||
          !Number.isSafeInteger(output) || output <= 0 || output > remaining) return;
      samples.set(id, { ms, output });
      remaining -= output;
    };
    const requests = event.requests ?? [];
    const ids = new Set(requests.map(r => r.id));
    const total = routes.reduce((sum, r) => sum + r.output, 0);
    const covered = total <= remaining && (total === remaining ||
      routes.some(r => r.responseId && ids.has(r.responseId)));
    for (const route of routes) {
      if (covered || (route.responseId && ids.has(route.responseId))) {
        add(route.responseId, route.output, route.genMs);
      }
    }
    for (const r of requests) {
      // A repeated completion can arrive after the stream clock was reset.
      // Only reuse timing if the very same request still reports the same output.
      const old = previous?.get(r.id);
      const ms = r.genMs && Number.isSafeInteger(r.genMs) && r.genMs > 0
        ? r.genMs : old?.output === r.usage.output ? old.ms : undefined;
      add(r.id, r.usage.output, ms);
    }
  }

  totals() {
    const unique = new Map<string, Sample>();
    for (const bill of this.bills.values()) {
      for (const [id, sample] of bill) unique.set(id, sample);
    }
    let genMs = 0, genOutputTokens = 0;
    for (const { ms, output } of unique.values()) {
      genMs += ms;
      genOutputTokens += output;
    }
    return { genMs, genOutputTokens };
  }
}
