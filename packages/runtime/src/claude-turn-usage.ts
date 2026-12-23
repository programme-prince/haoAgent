import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RuntimeEvent, TokenUsage } from "@haoagent/shared";
import { RequestClock } from "./request-timing.js";
import { claudeStreamUsage, claudeUsage, tokenUsage, type ClaudeLiveUsageState } from "./usage.js";

type UsageEvent = Extract<RuntimeEvent, { type: "usage" }>;
type Request = NonNullable<UsageEvent["requests"]>[number];
type Stream = ClaudeLiveUsageState & {
  startUsage?: Record<string, unknown>;
  clock: RequestClock;
};

function modelTotals(result: Record<string, unknown>) {
  return claudeUsage({ modelUsage: result.modelUsage }).filter((e): e is UsageEvent => e.type === "usage");
}

// A snapshot is only usable for differencing when every model it names parsed
// into complete counters. `tokenUsage` drops a model whose input or output
// counter is missing, so compare against the raw keys to catch a silent drop:
// subtracting a partial baseline would charge that model's whole history.
function modelNames(result: Record<string, unknown>): string[] {
  const usage = result.modelUsage;
  return usage && typeof usage === "object" ? Object.keys(usage) : [];
}

function completeSnapshot(result: Record<string, unknown>): UsageEvent[] | undefined {
  const totals = modelTotals(result);
  const names = modelNames(result);
  if (!names.length || totals.length !== names.length) return;
  // `claudeUsage` keys each record by its model name; an absent key means a
  // model failed to parse and the snapshot can no longer be trusted.
  return names.every(name => totals.some(t => t.key === name)) ? totals : undefined;
}

// Read before query() can append the new turn. A missing, truncated or unfamiliar
// transcript falls back to request counters, never to a resumed session total.
export async function readClaudeBaseline(sessionId: string, cwd: string,
  dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) return;
  const file = path.join(dir, "projects", cwd.replace(/[^a-z0-9]/gi, "-"), sessionId + ".jsonl");
  try {
    const handle = await fs.open(file, "r");
    try {
      const { size } = await handle.stat();
      const buf = Buffer.alloc(Math.min(size, 256 * 1024));
      const { bytesRead } = await handle.read(buf, 0, buf.length, size - buf.length);
      return parseClaudeBaseline(sessionId, buf.toString("utf8", 0, bytesRead));
    } finally { await handle.close(); }
  } catch { /* Optional native session log. */ }
}

export function parseClaudeBaseline(sessionId: string, text: string) {
  try {
    for (const line of text.split("\n").reverse()) {
      if (!line.includes('"cost-state"')) continue;
      const row = JSON.parse(line);
      if (row.type === "cost-state" && row.sessionId === sessionId) {
        return completeSnapshot(row);
      }
    }
  } catch { /* Never subtract a partial or malformed snapshot. */ }
}

function difference(current: TokenUsage, prev: TokenUsage): TokenUsage | undefined {
  const input = current.input - prev.input;
  const output = current.output - prev.output;
  const cached = current.cached != null && prev.cached != null ? current.cached - prev.cached : null;
  const cacheWrite = current.cacheWrite != null && prev.cacheWrite != null ? current.cacheWrite - prev.cacheWrite : null;
  if (input < (cached ?? 0) + (cacheWrite ?? 0) || output < 0 || (cached ?? 0) < 0 || (cacheWrite ?? 0) < 0) return;
  const costUsd = current.costUsd != null && prev.costUsd != null && current.costUsd >= prev.costUsd
    ? current.costUsd - prev.costUsd : undefined;
  // A counter that only the current side reports cannot be differenced, and the
  // current side is the cumulative one: keeping it would bill the whole session.
  if ((current.cached == null) !== (prev.cached == null)) return;
  if ((current.cacheWrite == null) !== (prev.cacheWrite == null)) return;
  return { model: current.model, input, output, cached, cacheWrite, costUsd };
}

const bare = (s?: string) => (s ?? "").replace(/\[\d+[km]\]$/i, "");

export class ClaudeTurnUsage {
  private streams = new Map<string, Stream>();
  private requests = new Map<string, Request>();
  private seqBase = 0;

  observe(msg: Record<string, unknown>, now = Date.now()): UsageEvent | undefined {
    if (msg.type === "assistant") {
      const m = msg.message as { id?: string; model?: string; usage?: unknown; stop_reason?: unknown } | undefined;
      // Streamed assistant blocks carry provisional usage until message_delta.
      if (!m?.id || m.stop_reason === null || m.model === "<synthetic>") return;
      const usage = tokenUsage("claude", m.usage, m.model);
      if (usage && !this.requests.get(m.id)?.genMs) this.requests.set(m.id, { id: m.id, usage });
      return;
    }
    if (msg.type !== "stream_event") return;
    const event = msg.event as Record<string, unknown> | undefined;
    if (!event) return;
    const parent = String(msg.parent_tool_use_id ?? "");
    if (event.type === "message_start") {
      const m = event.message as { usage?: Record<string, unknown> } | undefined;
      // Each stream counts from zero, so offset it to keep fallback keys unique
      // across concurrent streams that report no message id.
      this.streams.set(parent, { seq: this.seqBase, startUsage: m?.usage, clock: new RequestClock() });
      this.seqBase++;
    }
    const stream = this.streams.get(parent);
    if (!stream) return;
    if (event.type === "content_block_delta") {
      // Include tool JSON and thinking, even when neither is rendered as text.
      stream.clock.delta(now);
    }
    if (event.type === "message_stop") this.streams.delete(parent);
    let frame = event;
    if (event.type === "message_delta") {
      const patch = Object.entries(event.usage ?? {}).filter(([, value]) => value != null);
      if (!patch.some(([key]) => key === "output_tokens" || key === "outputTokens")) return;
      frame = { ...event, usage: { ...stream.startUsage, ...Object.fromEntries(patch) } };
    }
    const live = claudeStreamUsage(frame, stream);
    if (live?.type !== "usage" || !live.key) return;
    if (event.type === "message_delta") {
      const genMs = stream.clock.duration(now);
      if (live.key.startsWith("seq:")) {
        // No message id to pair with, but the usage is real: keep it as its own
        // request so it is never silently dropped from the bill. Timing stays
        // unattributed, because a seq key cannot be checked against the router.
        this.requests.set(live.key, { id: live.key, usage: live.usage });
      } else {
        this.requests.set(live.key, { id: live.key, usage: live.usage, genMs });
      }
    }
    return live;
  }

  finish(result: Record<string, unknown>, resumed: boolean, baseline?: UsageEvent[]): UsageEvent[] {
    const totals = modelTotals(result);
    const requests = [...this.requests.values()];
    // An id-less stream cannot be paired with the roll-up for timing, but its
    // tokens are already inside the roll-up: leave it out of the paired
    // requests so it is billed once and never contributes a TPS sample.
    const attributed = requests.filter(r => !r.id.startsWith("seq:"));
    // modelUsage includes helper models and subagents. On resume subtract the
    // matching cost-state snapshot, including cache counters and official cost.
    if (totals.length && (!resumed || baseline?.every(b => totals.some(t => t.key === b.key)))) {
      const events: UsageEvent[] = [];
      let valid = true;
      for (const total of totals) {
        const prev = baseline?.find(b => b.key === total.key);
        const usage = prev ? difference(total.usage, prev.usage) : total.usage;
        if (!usage) { valid = false; break; }
        if (usage.input + usage.output) events.push({ ...total, usage, requests: [] });
      }
      for (const request of attributed) {
        const event = events.find(e => e.key === request.usage.model)
          ?? events.find(e => bare(e.key) === bare(request.usage.model));
        if (!event) { valid = false; break; }
        event.requests!.push(request);
      }
      if (valid && events.every(e => e.requests!.reduce((n, r) => n + r.usage.output, 0) <= e.usage.output)) return events;
    }
    // No baseline or counters reset. Never charge an unverified session total.
    const groups = new Map<string, UsageEvent>();
    for (const request of requests) {
      const { usage } = request;
      const key = usage.model ?? "";
      const group: UsageEvent = groups.get(key) ?? {
        type: "usage", key, aggregated: true, usage: { model: usage.model, input: 0, output: 0, cached: 0, cacheWrite: 0 }, requests: [],
      };
      group.requests!.push(request);
      group.usage.input += usage.input;
      group.usage.output += usage.output;
      for (const k of ["cached", "cacheWrite"] as const) {
        const old = group.usage[k];
        group.usage[k] = old != null && usage[k] != null ? old + usage[k] : null;
      }
      groups.set(key, group);
    }
    if (groups.size) return [...groups.values()];
    // Nothing was observed per request. `result.usage` is the SDK's main-loop
    // usage for this turn only (not a session total), so it is the last resort.
    const usage = tokenUsage("claude", result.usage, result.model);
    return usage ? [{ type: "usage", usage, aggregated: true }] : [];
  }
}
