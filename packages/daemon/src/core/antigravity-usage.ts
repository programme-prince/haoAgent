import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAntigravityOrchestrator, resolveAgentHome } from "@haoagent/shared";

export interface AntigravityTranscriptStepUsage {
  stepIndex: number;
  model: string;
  inputFull: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
  createdAtMs: number;
}

export interface ResolvedAntigravitySegment {
  stepKey: string;
  actualModel: string;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
}

interface SessionTranscriptCache {
  ino: number;
  size: number;
  offset: number;
  byStepIndex: Map<number, AntigravityTranscriptStepUsage>;
  entries: AntigravityTranscriptStepUsage[];
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STEP_EVENT_KEY_RE = /^(?:live:)?(?:id:)?(?:agy:)?step:(\d+)$/;
const MAX_CACHED_SESSIONS = 128;

export function defaultAntigravityBrainDir(): string {
  return path.join(resolveAgentHome("antigravity"), "brain");
}

function nonNegInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function extractAntigravityStepIndex(eventKey?: string | null): number | null {
  if (!eventKey) return null;
  const match = eventKey.trim().match(STEP_EVENT_KEY_RE);
  if (!match) return null;
  const idx = Number(match[1]);
  return Number.isSafeInteger(idx) && idx >= 0 ? idx : null;
}

function parseTranscriptLine(line: string): AntigravityTranscriptStepUsage | null {
  if (!line.trim()) return null;
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model || isAntigravityOrchestrator(model)) return null;

  const stepIndex = nonNegInt(raw.step_index);
  if (stepIndex === null) return null;

  const inputUncached = nonNegInt(raw.input_tokens) ?? 0;
  const cacheRead = nonNegInt(raw.cache_read_tokens);
  const cacheWrite = nonNegInt(raw.cache_creation_input_tokens ?? raw.cache_write_tokens);
  const output = nonNegInt(raw.output_tokens) ?? 0;
  const inputFull = inputUncached + (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (inputFull === 0 && output === 0) return null;

  const createdAtMs = typeof raw.created_at === "string" ? Date.parse(raw.created_at) : Number.NaN;
  return {
    stepIndex,
    model,
    inputFull,
    output,
    cached: cacheRead,
    cacheWrite,
    createdAtMs,
  };
}

/**
 * Incrementally reads local Antigravity CLI `transcript.jsonl` files (read-only) to resolve
 * the concrete planner/executor model(s) behind virtual Orchestrator model IDs
 * (e.g. `gemini-pro-orchestrator-neon` -> `gemini-4-neon-high` / `gemini-helium-high`).
 */
export class AntigravityTranscriptUsageResolver {
  private readonly brainDir: string;
  private readonly sessions = new Map<string, SessionTranscriptCache>();

  constructor(brainDir?: string) {
    this.brainDir = brainDir === undefined ? defaultAntigravityBrainDir() : brainDir;
  }

  private transcriptPath(sessionId: string): string | null {
    const sid = sessionId.trim();
    if (!this.brainDir || !SAFE_SESSION_ID_RE.test(sid)) return null;
    return path.join(this.brainDir, sid, ".system_generated", "logs", "transcript.jsonl");
  }

  private refreshSession(sessionId: string): SessionTranscriptCache | null {
    const filePath = this.transcriptPath(sessionId);
    if (!filePath) return null;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }

    let cache = this.sessions.get(sessionId);
    if (cache && stat.ino === cache.ino && stat.size === cache.size) {
      return cache;
    }

    if (!cache || stat.ino !== cache.ino || stat.size < cache.offset) {
      cache = {
        ino: stat.ino,
        size: 0,
        offset: 0,
        byStepIndex: new Map(),
        entries: [],
      };
      if (this.sessions.size >= MAX_CACHED_SESSIONS) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey !== undefined) this.sessions.delete(oldestKey);
      }
      this.sessions.set(sessionId, cache);
    }

    if (stat.size <= cache.offset) {
      cache.size = stat.size;
      return cache;
    }

    let fd: number | undefined;
    try {
      const length = stat.size - cache.offset;
      const buf = Buffer.allocUnsafe(length);
      fd = fs.openSync(filePath, "r");
      const bytesRead = fs.readSync(fd, buf, 0, length, cache.offset);
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(10);

      let parsedAny = false;
      const upsert = (entry: AntigravityTranscriptStepUsage | null) => {
        if (!entry) return;
        cache!.byStepIndex.set(entry.stepIndex, entry);
        parsedAny = true;
      };

      if (lastNewline >= 0) {
        const completeText = slice.subarray(0, lastNewline).toString("utf8");
        for (const line of completeText.split(/\r?\n/)) {
          upsert(parseTranscriptLine(line));
        }
        cache.offset += lastNewline + 1;
      }

      const trailingStart = lastNewline >= 0 ? lastNewline + 1 : 0;
      if (trailingStart < bytesRead) {
        const trailingText = slice.subarray(trailingStart).toString("utf8");
        if (trailingText.trim()) {
          try {
            JSON.parse(trailingText);
            upsert(parseTranscriptLine(trailingText));
            cache.offset += bytesRead - trailingStart;
          } catch {
            // Incomplete trailing JSON line during a live turn; wait for next flush.
          }
        } else {
          cache.offset += bytesRead - trailingStart;
        }
      }

      if (parsedAny) {
        cache.entries = [...cache.byStepIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
      }
      cache.size = cache.offset === stat.size ? stat.size : cache.offset;
      return cache;
    } catch {
      return cache.entries.length > 0 ? cache : null;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Resolves an Antigravity Orchestrator usage record into concrete served model segment(s).
   * Returns `null` when no confident match exists so callers never guess pricing.
   */
  resolveOrchestratorUsage(params: {
    sessionIds: string[];
    reqModel: string;
    eventKey?: string | null;
    atMs?: number;
    input: number;
    output: number;
    cached?: number | null;
    cacheWrite?: number | null;
    turnStartMs?: number;
  }): ResolvedAntigravitySegment[] | null {
    if (!this.brainDir || !params.sessionIds.length || !isAntigravityOrchestrator(params.reqModel)) {
      return null;
    }

    const uniqueSids = [...new Set(params.sessionIds.map((s) => s.trim()).filter(Boolean))];
    if (uniqueSids.length === 0) return null;

    const targetAtMs =
      typeof params.atMs === "number" && Number.isFinite(params.atMs) ? params.atMs : undefined;
    const stepIndex = extractAntigravityStepIndex(params.eventKey);

    // 1. Direct step_index lookup for per-step Antigravity usage (`id:step:<N>`)
    if (stepIndex !== null) {
      let bestExact: AntigravityTranscriptStepUsage | null = null;
      let bestExactDist = Number.POSITIVE_INFINITY;
      let bestNear: AntigravityTranscriptStepUsage | null = null;
      let bestNearDist = Number.POSITIVE_INFINITY;

      for (const sid of uniqueSids) {
        const cache = this.refreshSession(sid);
        const entry = cache?.byStepIndex.get(stepIndex);
        if (!entry) continue;
        const dist =
          targetAtMs !== undefined && Number.isFinite(entry.createdAtMs)
            ? Math.abs(entry.createdAtMs - targetAtMs)
            : 0;
        const isExact = entry.inputFull === params.input && entry.output === params.output;
        if (isExact && dist < bestExactDist) {
          bestExact = entry;
          bestExactDist = dist;
          continue;
        }
        const inputTol = Math.max(32, Math.round(params.input * 0.01));
        const outputTol = Math.max(8, Math.round(params.output * 0.01));
        const isNear =
          Math.abs(entry.inputFull - params.input) <= inputTol &&
          Math.abs(entry.output - params.output) <= outputTol;
        if (isNear && dist < bestNearDist) {
          bestNear = entry;
          bestNearDist = dist;
        }
      }

      const hit = bestExact ?? bestNear;
      if (hit) {
        return [
          {
            stepKey: `step:${hit.stepIndex}`,
            actualModel: hit.model,
            input: params.input,
            output: params.output,
            cached: params.cached ?? hit.cached,
            cacheWrite: params.cacheWrite ?? hit.cacheWrite,
          },
        ];
      }
      return null;
    }

    // 2. Fallback for turn-aggregated `result` / `result-remainder` / legacy rows without step index
    const windowStart =
      typeof params.turnStartMs === "number" && Number.isFinite(params.turnStartMs)
        ? params.turnStartMs - 10_000
        : 0;
    const windowEnd = targetAtMs !== undefined ? targetAtMs + 15_000 : Number.POSITIVE_INFINITY;

    let bestSingle: AntigravityTranscriptStepUsage | null = null;
    let bestSingleDist = Number.POSITIVE_INFINITY;
    let bestSlice: AntigravityTranscriptStepUsage[] | null = null;
    let bestSliceDist = Number.POSITIVE_INFINITY;

    for (const sid of uniqueSids) {
      const cache = this.refreshSession(sid);
      if (!cache || cache.entries.length === 0) continue;
      const candidates = cache.entries.filter((e) => {
        if (!Number.isFinite(e.createdAtMs)) return true;
        return e.createdAtMs >= windowStart && e.createdAtMs <= windowEnd;
      });
      if (candidates.length === 0) continue;

      // 2a. Exact single-step token match
      for (const e of candidates) {
        if (e.inputFull !== params.input || e.output !== params.output) continue;
        if (
          params.cached !== null &&
          params.cached !== undefined &&
          e.cached !== null &&
          e.cached !== params.cached
        ) {
          continue;
        }
        const dist =
          targetAtMs !== undefined && Number.isFinite(e.createdAtMs)
            ? Math.abs(e.createdAtMs - targetAtMs)
            : 0;
        if (dist < bestSingleDist) {
          bestSingle = e;
          bestSingleDist = dist;
        }
      }

      if (bestSingle) continue;

      // 2b. Contiguous multi-step roll-up match (e.g. turn-end `result` covering planner + executor)
      for (let i = 0; i < candidates.length; i++) {
        let sumInput = 0;
        let sumOutput = 0;
        let sumCached = 0;
        let allCachedKnown = true;
        for (let j = i; j < candidates.length; j++) {
          const item = candidates[j];
          sumInput += item.inputFull;
          sumOutput += item.output;
          if (item.cached !== null) {
            sumCached += item.cached;
          } else {
            allCachedKnown = false;
          }
          if (sumInput > params.input || sumOutput > params.output) break;
          if (sumInput === params.input && sumOutput === params.output) {
            if (
              params.cached !== null &&
              params.cached !== undefined &&
              allCachedKnown &&
              sumCached !== params.cached
            ) {
              continue;
            }
            const lastAt = item.createdAtMs;
            const dist =
              targetAtMs !== undefined && Number.isFinite(lastAt)
                ? Math.abs(lastAt - targetAtMs)
                : 0;
            if (dist < bestSliceDist) {
              bestSlice = candidates.slice(i, j + 1);
              bestSliceDist = dist;
            }
            break;
          }
        }
      }
    }

    if (bestSingle) {
      return [
        {
          stepKey: `step:${bestSingle.stepIndex}`,
          actualModel: bestSingle.model,
          input: params.input,
          output: params.output,
          cached: params.cached ?? bestSingle.cached,
          cacheWrite: params.cacheWrite ?? bestSingle.cacheWrite,
        },
      ];
    }

    if (bestSlice && bestSlice.length > 0) {
      return bestSlice.map((e) => ({
        stepKey: `step:${e.stepIndex}`,
        actualModel: e.model,
        input: e.inputFull,
        output: e.output,
        cached: e.cached,
        cacheWrite: e.cacheWrite,
      }));
    }

    return null;
  }
}
