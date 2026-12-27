import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { zstdDecompressSync } from "node:zlib";
import { resolveAgentHome, UNREPORTED_MODEL_MARKER, type AgentPathOptions } from "@haoagent/shared";
import { zstdFrames } from "../agent-history/sources.js";
import {
  runPool,
  type ExternalSourceScanResult,
  type ExternalUsageRecord,
} from "./external-usage-scanner.js";

const FOLD_CACHE_VERSION = 1;
const MAX_DSH_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_DSH_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const SESSION_LOG_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/i;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export interface DshBucket {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cost: number;
}

export interface DshModelCell {
  provider: string;
  model: string;
  bucket: DshBucket;
}

export interface DshDayEntry {
  bucket: DshBucket;
  models: Map<string, DshModelCell>;
}

interface SerializedDshDay {
  bucket: DshBucket;
  models: Record<string, DshModelCell>;
}

interface CachedDshSession {
  size: number;
  mtimeMs: number;
  sessionId?: string;
  days: Record<string, SerializedDshDay>;
}

interface DshFoldCacheDoc {
  version: number;
  computedAt: number;
  sessions: Record<string, CachedDshSession>;
}

export interface DshScannerOptions extends AgentPathOptions {
  dshHome?: string;
  ledgerPath?: string;
  sessionsDir?: string;
  cachePath?: string;
  concurrency?: number;
  excludedSessionIds?: ReadonlySet<string>;
}

export interface DshFoldStats {
  files: number;
  sessions: number;
  folded: number;
  reused: number;
  failed: number;
  torn: number;
  days: number;
  foldDaysUsed: number;
  ledgerDaysUsed: number;
  totalTokens: number;
  totalCalls: number;
}

export interface DshScanResult extends ExternalSourceScanResult {
  stats: DshFoldStats;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function posNum(value: unknown): number {
  const n = num(value);
  return n > 0 ? n : 0;
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function modelKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

function formatDshModelName(provider: string, model: string): string {
  const m = model.trim();
  if (!m) return UNREPORTED_MODEL_MARKER;
  const p = provider.trim();
  return p && !m.includes("/") ? `${p}/${m}` : m;
}

export function emptyDshBucket(): DshBucket {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    cost: 0,
  };
}

/** Canonical token total matching dsh-personal-workbench-plugin (excludes reasoningTokens). */
export function dshBucketTotal(bucket: DshBucket): number {
  return (
    bucket.inputTokens +
    bucket.outputTokens +
    bucket.cacheReadTokens +
    bucket.cacheWriteTokens
  );
}

function addBucket(target: DshBucket, source: Partial<DshBucket>, sign = 1): DshBucket {
  target.calls += sign * count(source.calls);
  target.inputTokens += sign * count(source.inputTokens);
  target.outputTokens += sign * count(source.outputTokens);
  target.cacheReadTokens += sign * count(source.cacheReadTokens);
  target.cacheWriteTokens += sign * count(source.cacheWriteTokens);
  target.reasoningTokens += sign * count(source.reasoningTokens);
  target.cost += sign * count(source.cost);
  return target;
}

function addPositiveInto(target: DshBucket, source: Record<string, unknown>): DshBucket {
  target.calls += posNum(source.calls);
  target.inputTokens += posNum(source.inputTokens);
  target.outputTokens += posNum(source.outputTokens);
  target.cacheReadTokens += posNum(source.cacheReadTokens);
  target.cacheWriteTokens += posNum(source.cacheWriteTokens);
  target.reasoningTokens += posNum(source.reasoningTokens);
  target.cost += posNum(source.cost);
  return target;
}

function sameBucket(left: DshBucket, right: DshBucket): boolean {
  return (
    left.calls === right.calls &&
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.cacheReadTokens === right.cacheReadTokens &&
    left.cacheWriteTokens === right.cacheWriteTokens
  );
}

function isEmptyBucket(bucket: DshBucket): boolean {
  return (
    bucket.calls === 0 &&
    bucket.inputTokens === 0 &&
    bucket.outputTokens === 0 &&
    bucket.cacheReadTokens === 0 &&
    bucket.cacheWriteTokens === 0
  );
}

export function dshDayKeyOf(time: number): string | null {
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayToIso(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return new Date().toISOString();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  // Use local midday so the record stays on the exact calendar day across timezones.
  return new Date(year, month - 1, date, 12, 0, 0, 0).toISOString();
}

function usageOfEvent(event: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = event.data;
  if (!data || typeof data !== "object") return undefined;
  const d = data as Record<string, unknown>;
  if (event.type === "assistant/message" && d.usage && typeof d.usage === "object") {
    return d.usage as Record<string, unknown>;
  }
  if (event.type !== "assistant/message" && event.type !== "assistant/attempt") return undefined;
  const stream = d.stream;
  if (!Array.isArray(stream)) return undefined;
  // An attempt/message stream can contain multiple chunks; the last usage chunk is authoritative.
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const rec = stream[i];
    if (!rec || typeof rec !== "object") continue;
    const r = rec as Record<string, unknown>;
    if (r.type !== "chunk" || !r.chunk || typeof r.chunk !== "object") continue;
    const ch = r.chunk as Record<string, unknown>;
    if (ch.type === "usage" && ch.usage && typeof ch.usage === "object") {
      return ch.usage as Record<string, unknown>;
    }
  }
  return undefined;
}

function routeOfEvent(event: Record<string, unknown>): { provider: string; model: string } {
  const data = event.data as Record<string, unknown> | undefined;
  const message = data?.message as Record<string, unknown> | undefined;
  const source = message?.source as Record<string, unknown> | undefined;
  const provider = typeof source?.provider === "string" ? source.provider : "";
  const model = typeof source?.model === "string" && source.model !== "" ? source.model : "";
  return { provider, model };
}

function createFolder() {
  const days = new Map<string, DshDayEntry>();
  let sessionId: string | undefined;
  let last: {
    turn: unknown;
    step: unknown;
    bucket: DshBucket;
    day: string;
    provider: string;
    model: string;
  } | null = null;
  let nextSeq: number | null = 0;
  let carry = "";

  const bump = (day: string, bucket: DshBucket, sign: number, provider: string, model: string) => {
    let target = days.get(day);
    if (!target) {
      if (sign < 0) return;
      target = { bucket: emptyDshBucket(), models: new Map() };
      days.set(day, target);
    }
    addBucket(target.bucket, bucket, sign);
    if (model !== "") {
      const key = modelKey(provider, model);
      let cell = target.models.get(key);
      if (!cell) {
        if (sign < 0) return;
        cell = { provider, model, bucket: emptyDshBucket() };
        target.models.set(key, cell);
      }
      addBucket(cell.bucket, bucket, sign);
      if (sign < 0 && isEmptyBucket(cell.bucket)) target.models.delete(key);
    }
    if (sign < 0 && isEmptyBucket(target.bucket)) days.delete(day);
  };

  const consumeLine = (line: string) => {
    if (line === "" || line === "\r") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const event = parsed as Record<string, unknown>;

    if (event.type === "session" && !sessionId && typeof event.id === "string" && event.id.trim()) {
      sessionId = event.id.trim();
      if (typeof event.seq === "number" && Number.isFinite(event.seq) && nextSeq !== null && event.seq >= nextSeq) {
        nextSeq = event.seq + 1;
      }
      return;
    }

    const seq = event.seq;
    if (typeof seq === "number" && Number.isFinite(seq)) {
      if (nextSeq !== null) {
        // Out-of-order / regressed sequence numbers indicate replay or truncation; skip to avoid double-counting.
        if (seq < nextSeq) return;
        nextSeq = seq + 1;
      }
    } else {
      nextSeq = null;
    }

    const type = event.type;
    const data = event.data && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : undefined;

    if (type === "llm/retry-started") {
      if (last !== null && last.turn === data?.turn && last.step === data?.step) {
        last = null;
      }
      return;
    }

    if (type !== "assistant/message" && type !== "assistant/attempt") return;
    const usage = usageOfEvent(event);
    if (!usage) return;
    const time = event.time;
    if (typeof time !== "number") return;
    const day = dshDayKeyOf(time);
    if (day === null) return;

    const bucket: DshBucket = {
      calls: 1,
      inputTokens: count(usage.inputTokens),
      outputTokens: count(usage.outputTokens),
      cacheReadTokens: count(usage.cacheReadTokens),
      cacheWriteTokens: count(usage.cacheWriteTokens),
      reasoningTokens: 0,
      cost: 0,
    };
    const { provider, model } = routeOfEvent(event);
    const turn = data?.turn;
    const step = data?.step;
    const replacing = last !== null && last.turn === turn && last.step === step;
    if (replacing && sameBucket(last!.bucket, bucket)) return;
    if (replacing) {
      bump(last!.day, last!.bucket, -1, last!.provider, last!.model);
    }
    bump(day, bucket, 1, provider, model);
    last = { turn, step, bucket, day, provider, model };
  };

  return {
    push(text: string) {
      const combined = carry === "" ? text : carry + text;
      let start = 0;
      for (;;) {
        const nl = combined.indexOf("\n", start);
        if (nl < 0) break;
        consumeLine(combined.slice(start, nl));
        start = nl + 1;
      }
      carry = start === 0 ? combined : combined.slice(start);
    },
    finish(): { sessionId?: string; days: Map<string, DshDayEntry> } {
      if (carry !== "") {
        consumeLine(carry);
        carry = "";
      }
      return { sessionId, days };
    },
  };
}

export function foldDshSessionText(text: string): {
  sessionId?: string;
  days: Map<string, DshDayEntry>;
} {
  const folder = createFolder();
  folder.push(text);
  return folder.finish();
}

/**
 * Decodes and folds a multi-frame DSH `.jsonl.zstd` buffer frame-by-frame to bound peak memory.
 * Reuses `zstdFrames` from `agent-history/sources.ts` and tolerates torn/corrupt trailing frames.
 */
export function foldDshSessionBuffer(buffer: Buffer): {
  sessionId?: string;
  days: Map<string, DshDayEntry>;
  frames: number;
  torn: boolean;
} {
  const folder = createFolder();
  const decoder = new StringDecoder("utf8");
  const completeFrames = zstdFrames(buffer);
  let frames = 0;
  let torn = false;
  let decodedBytes = 0;

  for (const frame of completeFrames) {
    const remaining = MAX_DSH_DECOMPRESSED_BYTES - decodedBytes;
    if (remaining <= 0) {
      torn = true;
      break;
    }
    try {
      const chunk = zstdDecompressSync(frame, { maxOutputLength: remaining });
      decodedBytes += chunk.length;
      folder.push(decoder.write(chunk));
      frames += 1;
    } catch {
      torn = true;
      break;
    }
  }

  // Detect a truncated/torn trailing frame after the last complete frame boundary.
  const lastFrame = completeFrames.at(-1);
  const consumedEnd = lastFrame ? lastFrame.byteOffset - buffer.byteOffset + lastFrame.byteLength : 0;
  if (!torn && consumedEnd < buffer.length) {
    const tailMagic = buffer.indexOf(ZSTD_MAGIC, consumedEnd);
    if (tailMagic >= 0) {
      torn = true;
      const remaining = MAX_DSH_DECOMPRESSED_BYTES - decodedBytes;
      if (remaining > 0) {
        try {
          const chunk = zstdDecompressSync(buffer.subarray(tailMagic), { maxOutputLength: remaining });
          if (chunk.length > 0) {
            decodedBytes += chunk.length;
            folder.push(decoder.write(chunk));
            frames += 1;
          }
        } catch {
          // Corrupt/incomplete trailing frame; keep everything decoded before it.
        }
      }
    }
  }

  const tail = decoder.end();
  if (tail) folder.push(tail);
  const finished = folder.finish();
  return { ...finished, frames, torn };
}

function dayToRecord(entry: DshDayEntry): SerializedDshDay {
  const models: Record<string, DshModelCell> = {};
  for (const [key, cell] of entry.models) {
    models[key] = {
      provider: cell.provider,
      model: cell.model,
      bucket: { ...cell.bucket },
    };
  }
  return { bucket: { ...entry.bucket }, models };
}

function dayFromRecord(record: SerializedDshDay | undefined): DshDayEntry {
  const models = new Map<string, DshModelCell>();
  const source = record?.models && typeof record.models === "object" ? record.models : {};
  for (const key of Object.keys(source)) {
    const cell = source[key];
    if (!cell || typeof cell !== "object") continue;
    models.set(key, {
      provider: typeof cell.provider === "string" ? cell.provider : "",
      model: typeof cell.model === "string" ? cell.model : "",
      bucket: { ...emptyDshBucket(), ...(cell.bucket ?? {}) },
    });
  }
  return {
    bucket: { ...emptyDshBucket(), ...(record?.bucket ?? {}) },
    models,
  };
}

function mergeDshDays(into: Map<string, DshDayEntry>, from: Map<string, DshDayEntry>): void {
  for (const [day, entry] of from) {
    let target = into.get(day);
    if (!target) {
      target = { bucket: emptyDshBucket(), models: new Map() };
      into.set(day, target);
    }
    addBucket(target.bucket, entry.bucket, 1);
    for (const [key, cell] of entry.models) {
      let dest = target.models.get(key);
      if (!dest) {
        dest = { provider: cell.provider, model: cell.model, bucket: emptyDshBucket() };
        target.models.set(key, dest);
      }
      addBucket(dest.bucket, cell.bucket, 1);
    }
  }
}

export function parseDshLedgerDay(perProvider: unknown): DshDayEntry {
  const bucket = emptyDshBucket();
  const models = new Map<string, DshModelCell>();
  if (!perProvider || typeof perProvider !== "object" || Array.isArray(perProvider)) {
    return { bucket, models };
  }
  const source = perProvider as Record<string, unknown>;
  for (const provider of Object.keys(source)) {
    const perModel = source[provider];
    if (!perModel || typeof perModel !== "object" || Array.isArray(perModel)) continue;
    const pm = perModel as Record<string, unknown>;
    for (const model of Object.keys(pm)) {
      const row = pm[model];
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const key = modelKey(provider, model);
      let cell = models.get(key);
      if (!cell) {
        cell = { provider, model, bucket: emptyDshBucket() };
        models.set(key, cell);
      }
      addPositiveInto(cell.bucket, row as Record<string, unknown>);
      addPositiveInto(bucket, row as Record<string, unknown>);
    }
  }
  return { bucket, models };
}

/**
 * Merges DSH usage-ledger days and folded session-log days.
 * For each day, picks whichever source has larger total tokens (NEVER sums both).
 * When fold wins for a day, carries over the ledger's cost as a fallback.
 *
 * Known boundary: DSH `usage-ledger.json` does not store session IDs, so sessions
 * excluded via `runtime_sessions` / `external_agent_session_links` are filtered only
 * from the session-log fold. On days where a managed DSH session is also recorded in
 * the ledger, the unfiltered ledger total can exceed the filtered fold total and win
 * for that day (we never guess-subtract without per-session ledger data).
 */
export function mergeDshLedgerAndFold(
  ledgerDoc: Record<string, unknown> | null,
  foldDays: Map<string, DshDayEntry>
): {
  records: ExternalUsageRecord[];
  days: number;
  foldDaysUsed: number;
  ledgerDaysUsed: number;
  totalTokens: number;
  totalCalls: number;
} {
  const ledgerDays =
    ledgerDoc?.days && typeof ledgerDoc.days === "object" && !Array.isArray(ledgerDoc.days)
      ? (ledgerDoc.days as Record<string, unknown>)
      : {};
  const dayNames = [...new Set([...Object.keys(ledgerDays), ...foldDays.keys()])].sort();

  const records: ExternalUsageRecord[] = [];
  let foldDaysUsed = 0;
  let ledgerDaysUsed = 0;
  let totalTokens = 0;
  let totalCalls = 0;
  let activeDays = 0;

  for (const day of dayNames) {
    const fromLedger = parseDshLedgerDay(ledgerDays[day]);
    const folded = foldDays.get(day);
    const useFold =
      folded !== undefined && dshBucketTotal(folded.bucket) > dshBucketTotal(fromLedger.bucket);
    const chosen = useFold ? folded : fromLedger;
    if (chosen.bucket.calls === 0) continue;

    activeDays += 1;
    if (useFold) foldDaysUsed += 1;
    else ledgerDaysUsed += 1;

    totalTokens += dshBucketTotal(chosen.bucket);
    totalCalls += chosen.bucket.calls;

    const at = dayToIso(day);
    const origin = useFold ? "fold" : "ledger";
    const modelEntries = [...chosen.models.entries()];
    if (modelEntries.length === 0) {
      const b = chosen.bucket;
      const reportedCost = posNum(useFold ? fromLedger.bucket.cost : b.cost);
      records.push({
        source: "dsh",
        sessionId: "dsh:daily",
        cwd: "",
        projectKey: "",
        model: UNREPORTED_MODEL_MARKER,
        input: b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens,
        output: b.outputTokens,
        cached: b.cacheReadTokens,
        cacheWrite: b.cacheWriteTokens,
        reportedCostUsd: reportedCost > 0 ? reportedCost : null,
        at,
        day,
        eventKey: `${day}:unknown`,
        meta: origin,
      });
      continue;
    }

    const residual: DshBucket = emptyDshBucket();
    addBucket(residual, chosen.bucket, 1);
    for (const [, cell] of modelEntries) {
      addBucket(residual, cell.bucket, -1);
    }
    const hasResidual =
      residual.calls > 0 ||
      residual.inputTokens > 0 ||
      residual.outputTokens > 0 ||
      residual.cacheReadTokens > 0 ||
      residual.cacheWriteTokens > 0;
    const residualEntry: [string, DshModelCell] | null = hasResidual
      ? [
          "unknown",
          {
            provider: "",
            model: "",
            bucket: {
              calls: Math.max(0, residual.calls),
              inputTokens: Math.max(0, residual.inputTokens),
              outputTokens: Math.max(0, residual.outputTokens),
              cacheReadTokens: Math.max(0, residual.cacheReadTokens),
              cacheWriteTokens: Math.max(0, residual.cacheWriteTokens),
              reasoningTokens: Math.max(0, residual.reasoningTokens),
              cost: Math.max(0, residual.cost),
            },
          },
        ]
      : null;
    const emitEntries = residualEntry ? [...modelEntries, residualEntry] : modelEntries;

    // Carry ledger day cost onto matching fold models first, then attach any remaining cost
    // to the largest model row so day total cost is preserved without double-counting.
    let remainingLedgerCost = useFold ? posNum(fromLedger.bucket.cost) : 0;
    const assignedCosts = new Map<string, number>();
    if (useFold && remainingLedgerCost > 0) {
      for (const [key] of emitEntries) {
        const ledgerCell = fromLedger.models.get(key);
        const c = ledgerCell ? posNum(ledgerCell.bucket.cost) : 0;
        if (c > 0) {
          const take = Math.min(c, remainingLedgerCost);
          assignedCosts.set(key, take);
          remainingLedgerCost -= take;
        }
      }
      if (remainingLedgerCost > 0) {
        const largest = [...emitEntries].sort(
          (a, b) => dshBucketTotal(b[1].bucket) - dshBucketTotal(a[1].bucket)
        )[0];
        if (largest) {
          assignedCosts.set(largest[0], (assignedCosts.get(largest[0]) ?? 0) + remainingLedgerCost);
        }
      }
    }

    for (const [key, cell] of emitEntries) {
      const b = cell.bucket;
      if (dshBucketTotal(b) === 0 && b.calls === 0) continue;
      const cost = useFold ? assignedCosts.get(key) ?? 0 : posNum(b.cost);
      records.push({
        source: "dsh",
        sessionId: "dsh:daily",
        cwd: "",
        projectKey: "",
        model: formatDshModelName(cell.provider, cell.model),
        input: b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens,
        output: b.outputTokens,
        cached: b.cacheReadTokens,
        cacheWrite: b.cacheWriteTokens,
        reportedCostUsd: cost > 0 ? cost : null,
        at,
        day,
        eventKey: `${day}:${key}`,
        meta: origin,
      });
    }
  }

  return {
    records,
    days: activeDays,
    foldDaysUsed,
    ledgerDaysUsed,
    totalTokens,
    totalCalls,
  };
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const text = await readFile(filePath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function readFoldCache(cachePath: string | undefined): Promise<Record<string, CachedDshSession>> {
  if (!cachePath) return {};
  try {
    const doc = JSON.parse(await readFile(cachePath, "utf8")) as DshFoldCacheDoc;
    if (!doc || doc.version !== FOLD_CACHE_VERSION || !doc.sessions || typeof doc.sessions !== "object") {
      return {};
    }
    return doc.sessions;
  } catch {
    return {};
  }
}

async function writeFoldCache(
  cachePath: string | undefined,
  sessions: Record<string, CachedDshSession>
): Promise<void> {
  if (!cachePath) return;
  const doc: DshFoldCacheDoc = {
    version: FOLD_CACHE_VERSION,
    computedAt: Date.now(),
    sessions,
  };
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(tmpPath, JSON.stringify(doc), "utf8");
  await rename(tmpPath, cachePath);
}

interface DiscoveredDshLog {
  cacheKey: string;
  storedName: string;
  filePath: string;
  size: number;
  mtimeMs: number;
  compressed: boolean;
}

async function safeDir(dir: string) {
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return [];
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return [];
    throw error;
  }
}

async function discoverDshSessionLogs(sessionsDir: string): Promise<DiscoveredDshLog[]> {
  const out: DiscoveredDshLog[] = [];
  for (const project of await safeDir(sessionsDir)) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(sessionsDir, project.name);
    for (const session of await safeDir(projectDir)) {
      if (!session.isDirectory()) continue;
      const dir = path.join(projectDir, session.name);
      const entries = await safeDir(dir);
      // Pick the highest format version `vN`; tie-break prefers `.zstd` over plain `.jsonl`.
      let best: { name: string; version: number; compressed: boolean } | null = null;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = SESSION_LOG_RE.exec(entry.name);
        if (!match) continue;
        const version = Number(match[1] ?? 0);
        const compressed = /\.zstd$/i.test(entry.name);
        if (
          best === null ||
          version > best.version ||
          (version === best.version && Number(compressed) > Number(best.compressed))
        ) {
          best = { name: entry.name, version, compressed };
        }
      }
      if (!best) continue;
      const filePath = path.join(dir, best.name);
      try {
        const info = await lstat(filePath);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        out.push({
          cacheKey: `${project.name}/${session.name}`,
          storedName: session.name,
          filePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          compressed: best.compressed,
        });
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
    }
  }
  return out;
}

export async function scanDshUsage(options: DshScannerOptions = {}): Promise<DshScanResult> {
  const pathOpts: AgentPathOptions = {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    home: options.home ?? os.homedir(),
  };
  const dshHome = options.dshHome ?? resolveAgentHome("dsh", pathOpts);
  const envLedger = pathOpts.env?.DSH_USAGE_LEDGER?.trim();
  const ledgerPath = options.ledgerPath ?? (envLedger || path.join(dshHome, "dsh-usage", "usage-ledger.json"));
  const sessionsDir = options.sessionsDir ?? path.join(dshHome, "sessions");
  const cachePath = options.cachePath;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const excluded = options.excludedSessionIds;

  const [ledgerDoc, logs, prevCache] = await Promise.all([
    readJsonFile(ledgerPath),
    discoverDshSessionLogs(sessionsDir),
    readFoldCache(cachePath),
  ]);

  const nextCache: Record<string, CachedDshSession> = {};
  let folded = 0;
  let reused = 0;
  let failed = 0;
  let torn = 0;
  let firstError: string | undefined;
  let dirty = false;

  await runPool(logs, concurrency, async (log) => {
    const held = prevCache[log.cacheKey];
    if (held && held.size === log.size && held.mtimeMs === log.mtimeMs && held.days && typeof held.days === "object") {
      nextCache[log.cacheKey] = held;
      reused += 1;
      return;
    }
    if (log.size > MAX_DSH_ARCHIVE_BYTES) {
      failed += 1;
      firstError ??= `${log.storedName}: archive exceeds 256MB limit`;
      if (held) nextCache[log.cacheKey] = held;
      return;
    }
    try {
      const handle = await open(log.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let buffer: Buffer;
      try {
        buffer = await handle.readFile();
      } finally {
        await handle.close();
      }
      let result: { sessionId?: string; days: Map<string, DshDayEntry> };
      if (log.compressed) {
        const decoded = foldDshSessionBuffer(buffer);
        if (decoded.torn) torn += 1;
        result = decoded;
      } else {
        result = foldDshSessionText(buffer.toString("utf8"));
      }
      const shaped: Record<string, SerializedDshDay> = {};
      for (const [day, entry] of result.days) {
        shaped[day] = dayToRecord(entry);
      }
      nextCache[log.cacheKey] = {
        size: log.size,
        mtimeMs: log.mtimeMs,
        sessionId: result.sessionId ?? log.storedName,
        days: shaped,
      };
      folded += 1;
      dirty = true;
    } catch (error) {
      failed += 1;
      firstError ??= `${log.storedName}: ${error instanceof Error ? error.message : String(error)}`;
      if (held) nextCache[log.cacheKey] = held;
    }
  });

  if (Object.keys(prevCache).length !== Object.keys(nextCache).length) dirty = true;
  if (dirty) {
    try {
      await writeFoldCache(cachePath, nextCache);
    } catch {
      // Cache persistence is best-effort.
    }
  }

  const foldDays = new Map<string, DshDayEntry>();
  let coveredSessions = 0;
  for (const [cacheKey, record] of Object.entries(nextCache)) {
    const storedName = cacheKey.includes("/") ? cacheKey.slice(cacheKey.lastIndexOf("/") + 1) : cacheKey;
    if (excluded && excluded.size > 0) {
      if (excluded.has(storedName) || (record.sessionId && excluded.has(record.sessionId))) {
        continue;
      }
    }
    const converted = new Map<string, DshDayEntry>();
    for (const day of Object.keys(record.days)) {
      converted.set(day, dayFromRecord(record.days[day]));
    }
    if (converted.size > 0) coveredSessions += 1;
    mergeDshDays(foldDays, converted);
  }

  const merged = mergeDshLedgerAndFold(ledgerDoc, foldDays);
  const stats: DshFoldStats = {
    files: logs.length,
    sessions: coveredSessions,
    folded,
    reused,
    failed,
    torn,
    days: merged.days,
    foldDaysUsed: merged.foldDaysUsed,
    ledgerDaysUsed: merged.ledgerDaysUsed,
    totalTokens: merged.totalTokens,
    totalCalls: merged.totalCalls,
  };

  return {
    source: "dsh",
    records: merged.records,
    files: logs.length,
    sessions: coveredSessions,
    reused,
    failed,
    torn,
    ...(firstError ? { error: firstError } : {}),
    stats,
  };
}
