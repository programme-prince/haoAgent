import type { RuntimeEvent, TokenUsage } from "@haoagent/shared";

// One model request only. Never combine a turn's total with a partial stream.
export class RequestClock {
  private first?: number;
  private last?: number;

  delta(now = Date.now()) {
    this.first ??= now;
    this.last = now;
  }

  reset() {
    this.first = this.last = undefined;
  }

  duration(end = this.last): number | undefined {
    if (this.first == null || this.last == null || this.last <= this.first || end == null) return;
    const ms = end - this.first;
    return ms >= 100 && end >= this.last && Number.isSafeInteger(ms) ? ms : undefined;
  }
}

export function requestUsage(key: string, usage: TokenUsage, genMs?: number): Extract<RuntimeEvent, { type: "usage" }> {
  return { type: "usage", key, usage, requests: [{ id: key, usage, genMs }] };
}
