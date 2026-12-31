import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MagpieUsageEntry {
  routeId: string;
  responseId?: string;
  genMs?: number;
  status?: number;
  tMs: number;
  req: string;
  actualModel: string;
  provider?: string;
  inputFull: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
}

export interface ResolvedGroupSegment {
  routeId: string;
  actualModel: string;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
}

export function defaultMagpieUsagePath(): string {
  return path.join(getMagpieConfigDir(), "usage.jsonl");
}

export function getMagpieConfigDir(home = os.homedir(), env = process.env): string {
  return env.MAGPIE_CONFIG_DIR?.trim() || path.join(home, ".config", "magpie");
}

function normalizeReq(req: string): string {
  return req
    .trim()
    .toLowerCase()
    .replace(/\[\d+[km]\]$/i, "")
    .trim();
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_ROUTE_IDS = 2000;
const DEFAULT_READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_TAIL_BYTES = 4 * 1024 * 1024;

export interface MagpieUsageResolverOptions {
  maxSessions?: number;
  maxRouteIds?: number;
  chunkBytes?: number;
  maxTailBytes?: number;
}

/**
 * Incrementally reads local Magpie `usage.jsonl` (read-only) to resolve the actual
 * served model(s) behind `group/<name>` routing requests via matching session ID + token counts.
 */
export class MagpieUsageResolver {
  private readonly filePath: string;
  private readonly maxSessions: number;
  private readonly maxRouteIds: number;
  private readonly chunkBytes: number;
  private readonly maxTailBytes: number;
  private ino = -1;
  private size = -1;
  private offset = 0;
  private bySession = new Map<string, MagpieUsageEntry[]>();
  private seenRouteIds = new Set<string>();

  constructor(filePath?: string, options?: MagpieUsageResolverOptions) {
    this.filePath = filePath === undefined ? defaultMagpieUsagePath() : filePath;
    this.maxSessions = Math.max(1, options?.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxRouteIds = Math.max(1, options?.maxRouteIds ?? DEFAULT_MAX_ROUTE_IDS);
    this.chunkBytes = Math.max(64, options?.chunkBytes ?? DEFAULT_READ_CHUNK_BYTES);
    this.maxTailBytes = Math.max(this.chunkBytes, options?.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  }

  private getSessionEntries(sid: string): MagpieUsageEntry[] | undefined {
    const list = this.bySession.get(sid);
    if (!list) return undefined;
    // Refresh LRU order.
    this.bySession.delete(sid);
    this.bySession.set(sid, list);
    return list;
  }

  private recordRouteId(routeId: string): boolean {
    if (this.seenRouteIds.has(routeId)) return false;
    this.seenRouteIds.add(routeId);
    while (this.seenRouteIds.size > this.maxRouteIds) {
      const oldest = this.seenRouteIds.values().next().value;
      if (oldest === undefined) break;
      this.seenRouteIds.delete(oldest);
    }
    return true;
  }

  private refresh(): void {
    if (!this.filePath) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.filePath);
    } catch {
      return;
    }
    if (stat.ino === this.ino && stat.size === this.size) return;

    const reset = stat.ino !== this.ino || stat.size < this.offset;
    if (reset) {
      this.ino = stat.ino;
      this.offset = 0;
      this.bySession.clear();
      this.seenRouteIds.clear();
    }

    if (stat.size <= this.offset) {
      this.size = stat.size;
      return;
    }

    let fd: number | undefined;
    try {
      fd = fs.openSync(this.filePath, "r");
      const unread = stat.size - this.offset;
      let startOffset = this.offset;
      let skippedHead = false;
      let dropPartialFirstLine = false;
      if (unread > this.maxTailBytes) {
        startOffset = stat.size - this.maxTailBytes;
        skippedHead = true;
        if (startOffset > 0) {
          const prevByte = Buffer.allocUnsafe(1);
          const prevRead = fs.readSync(fd, prevByte, 0, 1, startOffset - 1);
          dropPartialFirstLine = prevRead !== 1 || prevByte[0] !== 10;
        }
      }

      const chunkBuf = Buffer.allocUnsafe(this.chunkBytes);
      let pos = startOffset;
      let remainder = Buffer.alloc(0);
      let lastCompleteByteOffset = startOffset;
      let reachedEof = true;

      while (pos < stat.size) {
        const toRead = Math.min(this.chunkBytes, stat.size - pos);
        const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) {
          reachedEof = false;
          break;
        }
        const chunk = chunkBuf.subarray(0, bytesRead);
        const lastNewline = chunk.lastIndexOf(10);
        if (lastNewline < 0) {
          remainder = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : Buffer.from(chunk);
          if (remainder.length > this.maxTailBytes) {
            remainder = Buffer.alloc(0);
            dropPartialFirstLine = true;
          }
          pos += bytesRead;
          continue;
        }
        const complete =
          remainder.length > 0
            ? Buffer.concat([remainder, chunk.subarray(0, lastNewline)])
            : chunk.subarray(0, lastNewline);
        let text = complete.toString("utf8");
        if (dropPartialFirstLine) {
          const firstNl = text.indexOf("\n");
          dropPartialFirstLine = false;
          if (firstNl < 0) {
            remainder = Buffer.from(chunk.subarray(lastNewline + 1));
            pos += bytesRead;
            lastCompleteByteOffset = pos - remainder.length;
            continue;
          }
          text = text.slice(firstNl + 1);
        }
        if (text) this.ingest(text);
        remainder = Buffer.from(chunk.subarray(lastNewline + 1));
        pos += bytesRead;
        lastCompleteByteOffset = pos - remainder.length;
      }

      if (lastCompleteByteOffset > this.offset || skippedHead) {
        this.offset = lastCompleteByteOffset;
      }
      if (reachedEof) {
        this.size = stat.size;
      }
    } catch {
      // Best-effort read of optional local Magpie usage log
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

  /** Keep a remote log snapshot independent of local files and other hosts. */
  static fromSnapshot(text: string): MagpieUsageResolver {
    const resolver = new MagpieUsageResolver("");
    resolver.ingest(text);
    return resolver;
  }

  private ingest(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const req = typeof raw.req === "string" ? raw.req.trim() : "";
      if (!req.toLowerCase().startsWith("group/")) continue;

      const actualModel =
        (typeof raw.served === "string" && raw.served.trim()) ||
        (typeof raw.model === "string" && raw.model.trim()) ||
        "";
      if (!actualModel) continue;

      const session = typeof raw.session === "string" ? raw.session.trim() : "";
      const nativeSession = typeof raw.native_session === "string" ? raw.native_session.trim() : "";
      if (!session && !nativeSession) continue;

      const tMs = typeof raw.t === "string" ? Date.parse(raw.t) : Number.NaN;
      if (!Number.isFinite(tMs)) continue;
      // A failed attempt and its successful retry can share a route id.
      if (typeof raw.status === "number" && raw.status !== 200) continue;

      const routeId =
        raw.route_id !== undefined && raw.route_id !== null
          ? String(raw.route_id)
          : typeof raw.rid === "string" && raw.rid
            ? raw.rid
            : `${tMs}:${num(raw.in)}:${num(raw.out)}`;
      if (!this.recordRouteId(routeId)) continue;

      const inUncached = num(raw.in);
      const cacheRead = raw.cache_read === undefined || raw.cache_read === null ? null : num(raw.cache_read);
      const cacheWrite = raw.cache_write === undefined || raw.cache_write === null ? null : num(raw.cache_write);
      const inputFull = inUncached + (cacheRead ?? 0) + (cacheWrite ?? 0);
      const output = num(raw.out);

      const duration = num(raw.ms);
      const ttft = num(raw.ttft_ms);
      const entry: MagpieUsageEntry = {
        routeId,
        responseId: typeof raw.response_id === "string" ? raw.response_id : undefined,
        status: num(raw.status),
        genMs: ttft > 0 && duration > ttft ? duration - ttft : undefined,
        tMs,
        req: normalizeReq(req),
        actualModel,
        provider: typeof raw.provider === "string" ? raw.provider.trim() : undefined,
        inputFull,
        output,
        cached: cacheRead,
        cacheWrite,
      };

      const addToSession = (sid: string) => {
        let list = this.bySession.get(sid);
        if (list) {
          this.bySession.delete(sid);
        } else {
          list = [];
        }
        list.push(entry);
        if (list.length > this.maxRouteIds) {
          list.splice(0, list.length - this.maxRouteIds);
        }
        this.bySession.set(sid, list);
        while (this.bySession.size > this.maxSessions) {
          const oldest = this.bySession.keys().next().value;
          if (oldest === undefined) break;
          this.bySession.delete(oldest);
        }
      };
      if (session) addToSession(session);
      if (nativeSession && nativeSession !== session) addToSession(nativeSession);
    }
  }

  /** Request start times, with no fuzzy overlap into adjacent turns. */
  turnRequests(sessionId: string, start: number, end: number, model?: string): MagpieUsageEntry[] {
    if (!sessionId || !Number.isFinite(start) || !Number.isFinite(end)) return [];
    this.refresh();
    const seen = new Set<string>();
    const req = model && normalizeReq(model);
    return (this.getSessionEntries(sessionId) ?? []).filter(e => {
      if (req && req !== e.req) return false;
      if (e.tMs < start || e.tMs >= end || e.status !== 200 || !e.responseId || !e.output) return false;
      if (seen.has(e.responseId)) return false;
      seen.add(e.responseId);
      return true;
    });
  }

  /**
   * Resolves a `group/*` usage record into the actual served model segment(s) recorded by Magpie.
   * Returns `null` when no confident match exists (caller must keep the model as unknown/unpriced).
   */
  resolveGroupUsage(params: {
    sessionIds: string[];
    reqModel: string;
    atMs: number;
    input: number;
    output: number;
    cached?: number | null;
    cacheWrite?: number | null;
    turnStartMs?: number;
    exactTurn?: boolean;
  }): ResolvedGroupSegment[] | null {
    if (!params.sessionIds.length || !params.reqModel.trim().toLowerCase().startsWith("group/")) {
      return null;
    }
    this.refresh();

    const targetReq = normalizeReq(params.reqModel);
    // When explicit turn bounds are passed (live turn), scope to that turn; for historical rows
    // (where Claude Code's modelUsage can report cumulative session totals across hours), scan
    // all entries of this exact session UUID up to `atMs + 10s`.
    const windowStart = params.turnStartMs !== undefined ? params.turnStartMs - (params.exactTurn ? 0 : 5_000) : 0;
    const windowEnd = params.atMs + (params.exactTurn ? 0 : 10_000);

    const candidates: MagpieUsageEntry[] = [];
    const seen = new Set<string>();
    for (const sid of params.sessionIds) {
      const list = this.getSessionEntries(sid);
      if (!list) continue;
      for (const entry of list) {
        if (seen.has(entry.routeId)) continue;
        if (entry.req !== targetReq) continue;
        if (entry.tMs < windowStart || entry.tMs > windowEnd) continue;
        seen.add(entry.routeId);
        candidates.push(entry);
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.tMs - b.tMs);

    const toSegments = (slice: MagpieUsageEntry[]): ResolvedGroupSegment[] =>
      slice.map((c) => ({
        routeId: c.routeId,
        actualModel: c.actualModel,
        input: c.inputFull,
        output: c.output,
        cached: c.cached,
        cacheWrite: c.cacheWrite,
      }));

    // 1. Exact single-request token match (closest in time to `atMs`)
    const exactSingles = candidates.filter(
      (c) => c.inputFull === params.input && c.output === params.output
    );
    if (exactSingles.length > 0) {
      exactSingles.sort((a, b) => Math.abs(params.atMs - a.tMs) - Math.abs(params.atMs - b.tMs));
      return toSegments([exactSingles[0]]);
    }

    // 2. Cumulative session prefix match (Claude SDK `modelUsage` often rolls up from session start)
    {
      let sumIn = 0;
      let sumOut = 0;
      for (let i = 0; i < candidates.length; i++) {
        sumIn += candidates[i].inputFull;
        sumOut += candidates[i].output;
        if (sumIn === params.input && sumOut === params.output) {
          return toSegments(candidates.slice(0, i + 1));
        }
        if (sumIn > params.input || sumOut > params.output) break;
      }
    }

    // 3. Multi-step turn roll-up: contiguous window ending near `atMs` whose summed tokens match exactly
    for (let end = candidates.length - 1; end >= 0; end--) {
      let sumIn = 0;
      let sumOut = 0;
      for (let start = end; start >= 0; start--) {
        sumIn += candidates[start].inputFull;
        sumOut += candidates[start].output;
        if (sumIn === params.input && sumOut === params.output) {
          return toSegments(candidates.slice(start, end + 1));
        }
        if (sumIn > params.input || sumOut > params.output) break;
      }
    }

    // 4. When explicit turn bounds are known and all requests in the turn exist, use them if tokens are very close
    if (params.turnStartMs !== undefined && !params.exactTurn) {
      const turnEntries = candidates.filter(
        (c) => c.tMs >= params.turnStartMs! - 3_000 && c.tMs <= params.atMs + 5_000
      );
      if (turnEntries.length > 0) {
        const sumIn = turnEntries.reduce((s, c) => s + c.inputFull, 0);
        const sumOut = turnEntries.reduce((s, c) => s + c.output, 0);
        const inClose = Math.abs(sumIn - params.input) <= Math.max(50, params.input * 0.02);
        const outClose = Math.abs(sumOut - params.output) <= Math.max(20, params.output * 0.05);
        if (inClose && outClose) {
          return toSegments(turnEntries);
        }
      }
    }

    // 5. Fallback for minor token drift in long sessions: if every Magpie request for this exact
    // (session, group) up to `atMs` hit the same single actual model, attribute the row to it.
    const distinctModels = new Set(candidates.map((c) => c.actualModel));
    if (distinctModels.size === 1) {
      const onlyModel = [...distinctModels][0];
      return [
        {
          routeId: `session:${candidates[candidates.length - 1].routeId}`,
          actualModel: onlyModel,
          input: params.input,
          output: params.output,
          cached: params.cached ?? null,
          cacheWrite: params.cacheWrite ?? null,
        },
      ];
    }

    return null;
  }
}
