import { closeSync, constants, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync as SqliteDatabase } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  pathDedupeKey,
  resolveAntigravityDataDirs,
  UNREPORTED_MODEL_MARKER,
  type AgentPathOptions,
  type AntigravityDataDir,
} from "@haoagent/shared";
import {
  normalizeProjectKey,
  readDiskCache,
  runPool,
  writeDiskCache,
  type ExternalScannerOptions,
  type ExternalSourceScanResult,
  type ExternalUsageRecord,
  type JsonFileCacheEntry,
} from "./external-usage-scanner.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof SqliteDatabase;
};

const MAX_STAGE_ATTEMPTS = 3;
const ROLLBACK_JOURNAL_HEADER_BYTES = 28;
const DEFAULT_MAX_STAGE_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_SCAN_STAGE_BYTES = 256 * 1024 * 1024;
const STAGE_COPY_CHUNK_BYTES = 64 * 1024;
const DB_FILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_~-]{0,127}\.db$/;
const ANTIGRAVITY_CACHE_PREFIX = "antigravity.v1";

/**
 * Known Antigravity model enum mappings (aligned with Antigravity 2.x descriptors).
 * Unknown enums still fall back to wire model strings or `unknown-model-<enum>`.
 */
export const KNOWN_ANTIGRAVITY_MODEL_ENUMS: ReadonlyMap<number, string> = new Map<number, string>([
  [342, "GPT-OSS 120B (Medium)"],
  [1016, "Gemini 3.1 Pro (High)"],
  [1026, "Claude Opus 4.6 (Thinking)"],
  [1035, "Claude Sonnet 4.6 (Thinking)"],
  [1071, "Gemini 3.6 Flash (High)"],
  [1132, "Gemini 3.5 Flash (High)"],
  [1298, "Gemini 3.7 Flash"],
  [1318, "Gemini 3.8 Flash (High)"],
  [1319, "Gemini 3.8 Flash (Medium)"],
  [1320, "Gemini 3.8 Flash"],
  [1401, "Claude Opus 5.5 (Medium)"],
  [1402, "Claude Opus 5.5 (High)"],
  [1417, "Gemini Argon (High)"],
  [1418, "Gemini Argon (Medium)"],
  [1419, "Gemini Argon (Low)"],
  [1427, "Gemini Carbon (High)"],
  [1437, "Gemini Carbon (Medium)"],
  [1525, "Gemini Hydrogen (High)"],
  [1526, "Gemini Hydrogen (Medium)"],
  [1527, "Gemini Hydrogen (Low)"],
  [1528, "Gemini Hydrogen (XHigh)"],
  [1530, "Gemini Hydrogen (High)"],
  [1531, "Gemini Hydrogen (XHigh)"],
  [1532, "Gemini Neon (High)"],
  [1533, "Gemini Neon (Medium)"],
  [1535, "Gemini Neon (XHigh)"],
  [1537, "Orchestrator (Neon)"],
  [1667, "Orchestrator (Carbon)"],
  [1668, "Orchestrator (Argon)"],
  [1669, "Gemini Hydrogen (Orchestrator)"],
]);

// ── Minimal Protobuf Wire Reader ────────────────────────────────────────────

export type ProtoValue = number | Uint8Array;
export type ProtoFieldMap = Map<number, ProtoValue[]>;

/**
 * Minimal protobuf wire-format parser compatible with Antigravity local DB blobs.
 * Unknown fields are preserved/skipped without requiring schema compilation.
 */
export function parseProtobufFields(bytes: Uint8Array | Buffer | null | undefined): ProtoFieldMap {
  const result: ProtoFieldMap = new Map();
  if (!bytes || bytes.length === 0) return result;
  const data = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  const readVarint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("Invalid protobuf varint");
  };

  while (offset < data.length) {
    const keyBig = readVarint();
    if (keyBig <= 0n || keyBig > 0xffffffffn) {
      throw new Error("Invalid protobuf field tag");
    }
    const key = Number(keyBig);
    const fieldNumber = key >>> 3;
    const wireType = key & 7;
    if (fieldNumber === 0) {
      throw new Error("Invalid protobuf field tag");
    }

    let value: ProtoValue;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const length = wireType === 2 ? Number(readVarint()) : wireType === 1 ? 8 : 4;
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) {
        throw new Error("Truncated protobuf field");
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    let list = result.get(fieldNumber);
    if (!list) {
      list = [];
      result.set(fieldNumber, list);
    }
    list.push(value);
  }
  return result;
}

function firstValue(map: ProtoFieldMap, fieldNumber: number): ProtoValue | undefined {
  return map.get(fieldNumber)?.[0];
}

function firstInt(map: ProtoFieldMap, fieldNumber: number, fallback = 0): number {
  const val = firstValue(map, fieldNumber);
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function nonNegSafeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) ? floored : 0;
}

function nestedMessage(map: ProtoFieldMap, fieldNumber: number): ProtoFieldMap {
  const val = firstValue(map, fieldNumber);
  if (!val || typeof val === "number") return new Map();
  return parseProtobufFields(val);
}

function fieldString(map: ProtoFieldMap, fieldNumber: number): string {
  const val = firstValue(map, fieldNumber);
  if (!val || typeof val === "number" || val.length === 0) return "";
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString("utf8");
}

function fieldMilliseconds(val: ProtoValue | undefined): number | null {
  if (!val || typeof val === "number") return null;
  try {
    const map = parseProtobufFields(val);
    const seconds = firstInt(map, 1, 0);
    const nanos = firstInt(map, 2, 0);
    const ms = seconds * 1000 + nanos / 1e6;
    if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
    return ms;
  } catch {
    return null;
  }
}

function decodePackedVarints(map: ProtoFieldMap, fieldNumber: number): number[] {
  const entries = map.get(fieldNumber);
  if (!entries) return [];
  const out: number[] = [];
  for (const val of entries) {
    if (typeof val === "number") {
      if (Number.isSafeInteger(val) && val >= 0) out.push(val);
      continue;
    }
    let idx = 0n;
    let shift = 0n;
    for (const byte of val) {
      idx |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) !== 0) {
        shift += 7n;
        if (shift >= 63n) break;
      } else {
        if (idx >= 0n && idx <= BigInt(Number.MAX_SAFE_INTEGER)) {
          out.push(Number(idx));
        }
        idx = 0n;
        shift = 0n;
      }
    }
  }
  return out;
}

// ── Decoded Structures ──────────────────────────────────────────────────────

export interface AntigravityGeneration {
  index: number;
  executionId: string;
  error: string;
  stepIndices: number[];
  modelName: string;
  responseModel: string;
  responseModelFull: string;
  apiProvider: number | null;
  serviceTier: string;
  modelEnum: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  hasCacheRead: boolean;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  requestId: string;
}

export interface AntigravityCheckpointRequest {
  stepIndex: number;
  modelEnum: number | null;
  modelName: string;
  requestId: string;
  timestampMs: number | null;
  inputTokens: number;
  cacheReadTokens: number;
  hasCacheRead: boolean;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
}

export interface AntigravityParsedConversation {
  generations: AntigravityGeneration[];
  checkpointRequests: AntigravityCheckpointRequest[];
  cwd: string;
  times: Map<
    number,
    {
      createdMs: number | null;
      viewableMs: number | null;
      finishedMs: number | null;
      completedMs: number | null;
      startedMs: number | null;
    }
  >;
}

/**
 * Decodes a `gen_metadata.data` protobuf blob into structured generation metadata.
 * Field numbers align with Antigravity 2.x bundled descriptors (`CortexStepGeneratorMetadata`).
 */
export function decodeAntigravityGeneration(
  bytes: Uint8Array | Buffer,
  index = 0
): AntigravityGeneration {
  const generation = parseProtobufFields(bytes);
  const chat = nestedMessage(generation, 1); // chat_model
  const usage = nestedMessage(chat, 4); // chat_model.usage

  const modelEnumRaw = firstInt(chat, 3, 0);
  const modelEnum = modelEnumRaw > 0 ? modelEnumRaw : null;
  const displayModel = fieldString(chat, 21).trim();
  const responseModel = fieldString(chat, 19).trim();
  const responseModelFull = fieldString(chat, 22).trim();
  const knownEnumName = modelEnum !== null ? KNOWN_ANTIGRAVITY_MODEL_ENUMS.get(modelEnum) : undefined;
  const modelName =
    displayModel ||
    responseModel ||
    knownEnumName ||
    responseModelFull ||
    (modelEnum !== null ? `unknown-model-${modelEnum}` : "");

  let requestId = "";
  for (const entryBytes of chat.get(20) ?? []) {
    if (typeof entryBytes === "number") continue;
    try {
      const entry = parseProtobufFields(entryBytes);
      if (fieldString(entry, 1) === "request_id") {
        requestId = fieldString(entry, 2).trim();
        if (requestId) break;
      }
    } catch {
      // Ignore malformed metadata kv entry.
    }
  }

  const apiProviderRaw = firstInt(usage, 6, 0);
  return {
    index,
    executionId: fieldString(generation, 4).trim(),
    error: fieldString(generation, 5).trim(),
    stepIndices: decodePackedVarints(generation, 2),
    modelName,
    responseModel,
    responseModelFull,
    apiProvider: apiProviderRaw > 0 ? apiProviderRaw : null,
    serviceTier: fieldString(usage, 13).trim(),
    modelEnum,
    inputTokens: nonNegSafeInt(firstInt(usage, 2, 0)),
    cacheReadTokens: nonNegSafeInt(firstInt(usage, 5, 0)),
    hasCacheRead: usage.has(5),
    outputTokens: nonNegSafeInt(firstInt(usage, 3, 0)),
    thinkingTokens: nonNegSafeInt(firstInt(usage, 9, 0)),
    responseTokens: nonNegSafeInt(firstInt(usage, 10, 0)),
    requestId,
  };
}

/**
 * Parses `file://` or `vscode-remote://` workspace URIs from `trajectory_metadata_blob`.
 */
export function parseAntigravityWorkspaceUri(uri: string): string {
  let target = uri.trim();
  if (!target) return "";
  if (/^file:\/\//i.test(target)) {
    target = target.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(target)) target = target.slice("localhost".length);
  } else if (/^vscode-remote:\/\//i.test(target)) {
    target = target.replace(/^vscode-remote:\/\/[^/]*/i, "");
  }
  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep raw string when percent-encoding is malformed.
  }
  target = target.replace(/\\/g, "/");
  if (/^\/[a-zA-Z]:(?:\/|$)/.test(target)) target = target.slice(1);
  if (target.length > 1) target = target.replace(/\/+$/, "");
  return target;
}

export function decodeAntigravityWorkspace(bytes: Uint8Array | Buffer | null | undefined): string {
  if (!bytes || bytes.length === 0) return "";
  try {
    const root = parseProtobufFields(bytes);
    for (const buf of root.get(1) ?? []) {
      if (typeof buf === "number" || buf.length === 0) continue;
      try {
        const w = parseProtobufFields(buf);
        const parsed = parseAntigravityWorkspaceUri(fieldString(w, 1) || fieldString(w, 2));
        if (parsed) return parsed;
      } catch {
        // Ignore malformed workspace entry.
      }
    }
    for (const buf of root.get(7) ?? []) {
      if (typeof buf === "number" || buf.length === 0) continue;
      const raw = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("utf8").trim();
      if (!/^(?:file:\/\/|vscode-remote:\/\/|[a-zA-Z]:[\\/]|\/)/i.test(raw)) continue;
      const parsed = parseAntigravityWorkspaceUri(raw);
      if (parsed) return parsed;
    }
  } catch {
    // Ignore malformed trajectory metadata blob.
  }
  return "";
}

// ── Safe Read-Only / Snapshot SQLite Access ─────────────────────────────────

interface FileState {
  sig: string;
  size: number;
  mtimeMs: number;
}

interface StageBudget {
  remainingBytes: number;
}

function sourceFileState(filePath: string): FileState | "missing" | null {
  try {
    const s = lstatSync(filePath);
    if (!s.isFile() || s.isSymbolicLink()) return null;
    return {
      sig: `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`,
      size: s.size,
      mtimeMs: s.mtimeMs,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
  }
}

function rollbackJournalState(journalPath: string): { active: boolean; sig: string | null } {
  let st;
  try {
    st = lstatSync(journalPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { active: false, sig: "missing" }
      : { active: true, sig: null };
  }
  if (!st.isFile()) return { active: true, sig: null };
  const sig = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  if (st.size === 0) return { active: false, sig };
  if (st.size < ROLLBACK_JOURNAL_HEADER_BYTES) return { active: true, sig };
  const buf = Buffer.alloc(ROLLBACK_JOURNAL_HEADER_BYTES);
  let fd: number | undefined;
  try {
    fd = openSync(journalPath, "r");
    if (readSync(fd, buf, 0, ROLLBACK_JOURNAL_HEADER_BYTES, 0) < ROLLBACK_JOURNAL_HEADER_BYTES) {
      return { active: true, sig };
    }
  } catch {
    return { active: true, sig: null };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return { active: buf.some((b) => b !== 0), sig };
}

function copyFileBounded(src: string, dest: string, maxBytes: number): number {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw Object.assign(new Error("Antigravity SQLite snapshot byte budget exceeded"), {
      code: "STAGE_BUDGET_EXCEEDED",
    });
  }
  let inFd: number | undefined;
  let outFd: number | undefined;
  let copied = 0;
  const buf = Buffer.allocUnsafe(Math.min(STAGE_COPY_CHUNK_BYTES, Math.max(1024, Math.floor(maxBytes) + 1)));
  try {
    inFd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    outFd = openSync(dest, "w", 0o600);
    for (;;) {
      const toRead = Math.min(buf.length, Math.max(1, maxBytes - copied + 1));
      const n = readSync(inFd, buf, 0, toRead, null);
      if (n <= 0) break;
      copied += n;
      if (copied > maxBytes) {
        throw Object.assign(new Error("Antigravity SQLite snapshot byte budget exceeded"), {
          code: "STAGE_BUDGET_EXCEEDED",
        });
      }
      let offset = 0;
      while (offset < n) {
        offset += writeSync(outFd, buf, offset, n - offset);
      }
    }
    return copied;
  } finally {
    if (inFd !== undefined) {
      try {
        closeSync(inFd);
      } catch {
        // ignore
      }
    }
    if (outFd !== undefined) {
      try {
        closeSync(outFd);
      } catch {
        // ignore
      }
    }
  }
}

interface OpenedSnapshot {
  db: SqliteDatabase;
  cleanup: (() => void) | null;
  verifyConsistent: (() => boolean) | null;
}

function openReadOnlySnapshot(
  dbPath: string,
  stageBudget: StageBudget,
  maxStageBytes = DEFAULT_MAX_STAGE_SNAPSHOT_BYTES
): OpenedSnapshot {
  const walPath = `${dbPath}-wal`;
  const journalPath = `${dbPath}-journal`;
  const journalInitial = rollbackJournalState(journalPath);
  if (journalInitial.active) {
    throw new Error("Active SQLite rollback journal");
  }

  const dbBefore = sourceFileState(dbPath);
  const walBefore = sourceFileState(walPath);
  if (!dbBefore || dbBefore === "missing" || !walBefore) {
    throw new Error("Unstable SQLite source");
  }

  if (walBefore === "missing" || walBefore.size === 0) {
    const journalCheck = rollbackJournalState(journalPath);
    if (journalCheck.active || journalCheck.sig !== journalInitial.sig) {
      throw new Error("SQLite rollback journal changed before immutable open");
    }
    const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
    return {
      db: new DatabaseSync(uri, { readOnly: true }),
      cleanup: null,
      verifyConsistent: () => {
        const jAfter = rollbackJournalState(journalPath);
        if (jAfter.active || jAfter.sig !== journalInitial.sig) return false;
        const wAfter = sourceFileState(walPath);
        if (!wAfter || (wAfter !== "missing" && wAfter.size > 0)) return false;
        const dAfter = sourceFileState(dbPath);
        return Boolean(dAfter && dAfter !== "missing" && dAfter.sig === dbBefore.sig);
      },
    };
  }

  const stageDir = mkdtempSync(path.join(os.tmpdir(), "hao-agy-ro-"));
  const stagedPath = path.join(stageDir, "db.sqlite");
  const stagedWalPath = `${stagedPath}-wal`;
  try {
    for (let attempt = 0; attempt < MAX_STAGE_ATTEMPTS; attempt += 1) {
      const jBefore = rollbackJournalState(journalPath);
      if (jBefore.active) continue;
      const dBefore = sourceFileState(dbPath);
      const wBefore = sourceFileState(walPath);
      if (!dBefore || dBefore === "missing" || !wBefore) {
        throw new Error("Unstable SQLite source before snapshot");
      }
      const walSize = wBefore === "missing" ? 0 : wBefore.size;
      const effectiveCap = Math.min(maxStageBytes, stageBudget.remainingBytes);
      if (dBefore.size + walSize > effectiveCap) {
        throw Object.assign(new Error("Antigravity SQLite snapshot byte budget exceeded"), {
          code: "STAGE_BUDGET_EXCEEDED",
        });
      }
      let attemptBytes = 0;
      try {
        attemptBytes += copyFileBounded(dbPath, stagedPath, effectiveCap);
        if (wBefore !== "missing") {
          attemptBytes += copyFileBounded(walPath, stagedWalPath, effectiveCap - attemptBytes);
        } else {
          rmSync(stagedWalPath, { force: true });
        }
      } catch (err) {
        rmSync(stagedPath, { force: true });
        rmSync(stagedWalPath, { force: true });
        stageBudget.remainingBytes = Math.max(0, stageBudget.remainingBytes - attemptBytes);
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
      stageBudget.remainingBytes = Math.max(0, stageBudget.remainingBytes - attemptBytes);
      const jAfter = rollbackJournalState(journalPath);
      const dAfter = sourceFileState(dbPath);
      const wAfter = sourceFileState(walPath);
      const walMatches =
        wBefore === "missing"
          ? wAfter === "missing"
          : Boolean(wAfter && wAfter !== "missing" && wBefore.sig === wAfter.sig);
      if (
        !jAfter.active &&
        jAfter.sig === jBefore.sig &&
        dAfter &&
        dAfter !== "missing" &&
        dAfter.sig === dBefore.sig &&
        walMatches
      ) {
        return {
          db: new DatabaseSync(stagedPath),
          cleanup: () => {
            try {
              rmSync(stageDir, { recursive: true, force: true });
            } catch {
              // ignore cleanup errors
            }
          },
          verifyConsistent: null,
        };
      }
      rmSync(stagedPath, { force: true });
      rmSync(stagedWalPath, { force: true });
    }
    throw new Error("SQLite source changed during snapshot staging");
  } catch (err) {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function hasTable(db: SqliteDatabase, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)
  );
}

function validIsoFromMs(ms: number | null | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > 8.64e15) {
    return undefined;
  }
  return new Date(ms).toISOString();
}

function parseOpenConversationDb(db: SqliteDatabase): AntigravityParsedConversation {
  db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");
  const hasGenTable = hasTable(db, "gen_metadata");
  const hasStepsTable = hasTable(db, "steps");
  if (!hasGenTable && !hasStepsTable) {
    throw new Error("Missing gen_metadata and steps tables");
  }

  const generations: AntigravityGeneration[] = [];
  const coveredSteps = new Set<number>();
  const coveredRequestIds = new Set<string>();

  if (hasGenTable) {
    const genStmt = db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx");
    for (const row of genStmt.iterate() as Iterable<{ idx: number; data: Uint8Array | Buffer | null }>) {
      if (!row.data) continue;
      try {
        const g = decodeAntigravityGeneration(row.data, Number(row.idx) || 0);
        generations.push(g);
        for (const si of g.stepIndices) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch {
        // Skip incomplete/corrupt generation row without aborting the conversation.
      }
    }
  }

  const genModelsByStep: Array<{
    step: number;
    genIndex: number;
    modelEnum: number | null;
    modelName: string;
  }> = [];
  for (const g of generations) {
    const resolved =
      g.modelName ||
      (g.modelEnum !== null ? KNOWN_ANTIGRAVITY_MODEL_ENUMS.get(g.modelEnum) ?? "" : "");
    if (!resolved) continue;
    const maxStep = g.stepIndices.length > 0 ? Math.max(...g.stepIndices) : -1;
    genModelsByStep.push({
      step: maxStep,
      genIndex: g.index,
      modelEnum: g.modelEnum,
      modelName: resolved,
    });
  }

  const resolvePrecedingModel = (stepIdx: number, modelEnum: number | null): string => {
    let best: (typeof genModelsByStep)[number] | null = null;
    let matchingEnum: (typeof genModelsByStep)[number] | null = null;
    const isLater = (
      a: (typeof genModelsByStep)[number],
      b: (typeof genModelsByStep)[number] | null
    ) => !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);

    for (const item of genModelsByStep) {
      if (item.step < 0 || item.step >= stepIdx) continue;
      if (isLater(item, best)) best = item;
      if (modelEnum !== null && item.modelEnum === modelEnum && isLater(item, matchingEnum)) {
        matchingEnum = item;
      }
    }
    if (matchingEnum?.modelName) return matchingEnum.modelName;
    if (modelEnum !== null) {
      const known = KNOWN_ANTIGRAVITY_MODEL_ENUMS.get(modelEnum);
      if (known) return known;
    }
    if (best?.modelName) return best.modelName;
    return modelEnum !== null ? `unknown-model-${modelEnum}` : "";
  };

  const times: AntigravityParsedConversation["times"] = new Map();
  const checkpointRequests: AntigravityCheckpointRequest[] = [];

  if (hasStepsTable) {
    const cols = (
      db.prepare("PRAGMA table_info(steps)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    const hasStepType = cols.includes("step_type");
    const hasMetadata = cols.includes("metadata");
    if (hasMetadata) {
      const sql = hasStepType
        ? "SELECT idx, step_type, metadata FROM steps ORDER BY idx"
        : "SELECT idx, metadata FROM steps ORDER BY idx";
      const stepStmt = db.prepare(sql);
      for (const row of stepStmt.iterate() as Iterable<{
        idx: number;
        step_type?: number;
        metadata: Uint8Array | Buffer | null;
      }>) {
        if (!row.metadata) continue;
        const stepIdx = Number(row.idx) || 0;
        let metaFields: ProtoFieldMap;
        try {
          metaFields = parseProtobufFields(row.metadata);
        } catch {
          continue;
        }
        const createdMs = fieldMilliseconds(firstValue(metaFields, 1));
        const viewableMs = fieldMilliseconds(firstValue(metaFields, 6));
        const finishedMs = fieldMilliseconds(firstValue(metaFields, 7));
        const completedMs = fieldMilliseconds(firstValue(metaFields, 8));
        const startedMs = fieldMilliseconds(firstValue(metaFields, 32));
        times.set(stepIdx, { createdMs, viewableMs, finishedMs, completedMs, startedMs });

        if (!hasStepType || row.step_type !== 23 || coveredSteps.has(stepIdx)) continue;

        // Checkpoint LLM calls record token usage in steps.metadata field 9 (mirrored in 28.2)
        // without creating a gen_metadata row.
        const usage9 = metaFields.has(9) ? nestedMessage(metaFields, 9) : null;
        const hasUsage9 = Boolean(
          usage9 &&
            usage9.size > 0 &&
            (firstInt(usage9, 2, 0) > 0 ||
              firstInt(usage9, 3, 0) > 0 ||
              firstInt(usage9, 5, 0) > 0)
        );
        const usage = hasUsage9
          ? usage9!
          : nestedMessage(nestedMessage(metaFields, 28), 2);
        if (usage.size === 0) continue;

        const modelEnumRaw = firstInt(usage, 1, 0);
        const modelEnum = modelEnumRaw > 0 ? modelEnumRaw : null;
        const inputTokens = nonNegSafeInt(firstInt(usage, 2, 0));
        const outputTokens = nonNegSafeInt(firstInt(usage, 3, 0));
        const cacheReadTokens = nonNegSafeInt(firstInt(usage, 5, 0));
        const hasCacheRead = usage.has(5);
        const thinkingTokens = nonNegSafeInt(firstInt(usage, 9, 0));
        const responseTokens = nonNegSafeInt(firstInt(usage, 10, 0));
        const requestId =
          fieldString(usage, 7).trim() ||
          fieldString(usage, 11).trim() ||
          fieldString(metaFields, 35).trim();

        const effectiveOutput = outputTokens > 0 ? outputTokens : thinkingTokens + responseTokens;
        if (inputTokens === 0 && cacheReadTokens === 0 && effectiveOutput === 0) continue;
        if (requestId && coveredRequestIds.has(requestId)) continue;
        if (requestId) coveredRequestIds.add(requestId);

        const startAnchorMs = createdMs ?? startedMs;
        const endMs = completedMs ?? finishedMs;
        checkpointRequests.push({
          stepIndex: stepIdx,
          modelEnum,
          modelName: resolvePrecedingModel(stepIdx, modelEnum),
          requestId,
          timestampMs: startAnchorMs ?? endMs ?? null,
          inputTokens,
          cacheReadTokens,
          hasCacheRead,
          outputTokens,
          thinkingTokens,
          responseTokens,
        });
      }
    }
  }

  let cwd = "";
  if (hasTable(db, "trajectory_metadata_blob")) {
    try {
      const metaRow = db
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data?: Uint8Array | Buffer } | undefined;
      if (metaRow?.data) cwd = decodeAntigravityWorkspace(metaRow.data);
    } catch {
      // Optional table; ignore malformed metadata blob.
    }
  }

  return { generations, checkpointRequests, cwd, times };
}

export interface AntigravityCachedRecord extends ExternalUsageRecord {
  requestId?: string;
}

export interface ParseAntigravityDbResult {
  sessionId: string;
  parsed: AntigravityParsedConversation;
  records: AntigravityCachedRecord[];
}

function isRetryableSnapshotError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "STAGE_BUDGET_EXCEEDED") return false;
  const msg = err.message;
  return (
    msg.includes("SQLite rollback journal") ||
    msg.includes("Unstable SQLite source") ||
    msg.includes("SQLite source changed")
  );
}

export function parseAntigravityConversationDb(
  dbPath: string,
  options: {
    sourceKind?: "app" | "cli";
    fallbackTimeMs?: number;
    maxStageBytes?: number;
    stageBudget?: StageBudget;
  } = {}
): ParseAntigravityDbResult {
  const sourceKind = options.sourceKind ?? "app";
  const sessionId = path.basename(dbPath, ".db");
  const budget: StageBudget = options.stageBudget ?? {
    remainingBytes: options.maxStageBytes ?? DEFAULT_MAX_STAGE_SNAPSHOT_BYTES,
  };

  let parsed: AntigravityParsedConversation | null = null;
  let lastError: unknown;
  const maxAttempts = MAX_STAGE_ATTEMPTS;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let snapshot: OpenedSnapshot | undefined;
    try {
      snapshot = openReadOnlySnapshot(dbPath, budget, options.maxStageBytes);
      const value = parseOpenConversationDb(snapshot.db);
      if (snapshot.verifyConsistent && !snapshot.verifyConsistent()) {
        lastError = new Error("SQLite source changed during read");
        continue;
      }
      parsed = value;
      break;
    } catch (err) {
      lastError = err;
      if (attempt + 1 < maxAttempts && isRetryableSnapshotError(err)) {
        continue;
      }
      break;
    } finally {
      try {
        snapshot?.db.close();
      } catch {
        // ignore
      }
      snapshot?.cleanup?.();
    }
  }

  if (!parsed) {
    throw lastError instanceof Error ? lastError : new Error("Failed to read Antigravity DB");
  }

  const fallbackTimeMs = options.fallbackTimeMs ?? sourceFileState(dbPath);
  const resolvedFallbackMs =
    typeof fallbackTimeMs === "number"
      ? fallbackTimeMs
      : fallbackTimeMs && fallbackTimeMs !== "missing"
        ? fallbackTimeMs.mtimeMs
        : undefined;

  const projectKey = normalizeProjectKey(parsed.cwd);
  const records: AntigravityCachedRecord[] = [];
  const emittedEventKeys = new Set<string>();
  const emittedRequestIds = new Set<string>();

  for (const g of parsed.generations) {
    // haoAgent stores total prompt input (uncached + cache read) in `input`.
    const totalInput = g.inputTokens + g.cacheReadTokens;
    const output = g.outputTokens > 0 ? g.outputTokens : g.thinkingTokens + g.responseTokens;
    if (totalInput + output <= 0) continue;
    if (g.requestId && emittedRequestIds.has(g.requestId)) continue;

    let timestampMs: number | null = null;
    for (const stepIdx of g.stepIndices) {
      const t = parsed.times.get(stepIdx);
      const candidate = t?.createdMs ?? t?.startedMs ?? t?.completedMs ?? t?.finishedMs ?? null;
      if (candidate !== null && Number.isFinite(candidate)) {
        timestampMs = timestampMs === null ? candidate : Math.min(timestampMs, candidate);
      }
    }
    const at = validIsoFromMs(timestampMs ?? resolvedFallbackMs);
    if (!at) continue;

    const model = g.modelName || UNREPORTED_MODEL_MARKER;
    const stepKey = g.stepIndices.length > 0 ? g.stepIndices.join(",") : "none";
    const baseEventKey =
      g.requestId ||
      (g.executionId
        ? `${g.executionId}:${g.index}:${stepKey}`
        : `gen:${sessionId}:${g.index}:${timestampMs ?? 0}:${model}`);
    let eventKey = baseEventKey;
    if (emittedEventKeys.has(eventKey)) {
      eventKey = `${baseEventKey}:${g.index}`;
    }
    emittedEventKeys.add(eventKey);
    if (g.requestId) emittedRequestIds.add(g.requestId);

    records.push({
      source: "antigravity",
      sessionId,
      cwd: parsed.cwd,
      projectKey,
      model,
      input: totalInput,
      output,
      cached: g.hasCacheRead ? g.cacheReadTokens : null,
      cacheWrite: null,
      reportedCostUsd: null,
      at,
      day: null,
      eventKey,
      meta: sourceKind,
      ...(g.requestId ? { requestId: g.requestId } : {}),
    });
  }

  for (const cp of parsed.checkpointRequests) {
    const totalInput = cp.inputTokens + cp.cacheReadTokens;
    const output = cp.outputTokens > 0 ? cp.outputTokens : cp.thinkingTokens + cp.responseTokens;
    if (totalInput + output <= 0) continue;
    if (cp.requestId && emittedRequestIds.has(cp.requestId)) continue;

    const at = validIsoFromMs(cp.timestampMs ?? resolvedFallbackMs);
    if (!at) continue;

    const model = cp.modelName || UNREPORTED_MODEL_MARKER;
    const baseEventKey =
      cp.requestId || `checkpoint:${sessionId}:${cp.stepIndex}:${cp.timestampMs ?? 0}`;
    let eventKey = baseEventKey;
    if (emittedEventKeys.has(eventKey)) {
      eventKey = `${baseEventKey}:${cp.stepIndex}`;
    }
    emittedEventKeys.add(eventKey);
    if (cp.requestId) emittedRequestIds.add(cp.requestId);

    records.push({
      source: "antigravity",
      sessionId,
      cwd: parsed.cwd,
      projectKey,
      model,
      input: totalInput,
      output,
      cached: cp.hasCacheRead ? cp.cacheReadTokens : null,
      cacheWrite: null,
      reportedCostUsd: null,
      at,
      day: null,
      eventKey,
      meta: sourceKind,
      ...(cp.requestId ? { requestId: cp.requestId } : {}),
    });
  }

  return { sessionId, parsed, records };
}

// ── Directory Discovery & Cached Scan ───────────────────────────────────────

export interface AntigravityScannerOptions extends ExternalScannerOptions {
  /** Override Desktop App data directories (each contains `conversations/*.db`). */
  appDirs?: string[];
  /** Override CLI data directories (each contains `conversations/*.db`). */
  cliDirs?: string[];
  /** Explicit cache file path (defaults to `<cacheDir>/antigravity.json`). */
  cachePath?: string;
  /** Cooperative cancellation hook (e.g. when the Daemon is shutting down). */
  shouldAbort?: () => boolean;
}

interface DiscoveredDb {
  dbPath: string;
  realKey: string;
  sourceKind: "app" | "cli";
  size: number;
  mtimeMs: number;
  walSize: number;
  walMtimeMs: number;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

async function safeFileInfo(filePath: string) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    return info;
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return null;
    }
    throw err;
  }
}

async function discoverAntigravityDbs(
  dataDirs: readonly AntigravityDataDir[],
  platform: NodeJS.Platform
): Promise<DiscoveredDb[]> {
  const found: DiscoveredDb[] = [];
  const seenKeys = new Set<string>();

  for (const entry of dataDirs) {
    if (!entry.dir) continue;
    const convDir = path.join(entry.dir, "conversations");
    let entries;
    try {
      const dirInfo = await lstat(convDir);
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) continue;
      entries = await readdir(convDir, { withFileTypes: true });
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
        continue;
      }
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirEntry of entries) {
      if (!dirEntry.isFile() || !DB_FILE_NAME_RE.test(dirEntry.name)) continue;
      const dbPath = path.join(convDir, dirEntry.name);
      let info;
      let walInfo;
      try {
        info = await safeFileInfo(dbPath);
        if (!info) continue;
        walInfo = await safeFileInfo(`${dbPath}-wal`);
      } catch {
        continue;
      }
      let realKey: string;
      try {
        realKey = pathDedupeKey(await realpath(dbPath), platform);
      } catch {
        continue;
      }
      if (seenKeys.has(realKey)) continue;
      seenKeys.add(realKey);

      found.push({
        dbPath,
        realKey,
        sourceKind: entry.kind,
        size: info.size,
        mtimeMs: info.mtimeMs,
        walSize: walInfo?.size ?? 0,
        walMtimeMs: walInfo?.mtimeMs ?? 0,
      });
    }
  }

  return found;
}

function buildTargetDataDirs(options: AntigravityScannerOptions): AntigravityDataDir[] {
  const platform = options.platform ?? process.platform;
  const resolvePath = platform === "win32" ? path.win32.resolve : path.posix.resolve;
  if (options.appDirs !== undefined || options.cliDirs !== undefined) {
    const out: AntigravityDataDir[] = [];
    const seen = new Set<string>();
    const add = (kind: "app" | "cli", dir: string) => {
      const trimmed = dir.trim();
      if (!trimmed) return;
      const resolved = resolvePath(trimmed);
      const key = pathDedupeKey(resolved, platform);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ kind, dir: resolved });
    };
    for (const d of options.appDirs ?? []) add("app", d);
    for (const d of options.cliDirs ?? []) add("cli", d);
    return out;
  }

  const pathOpts: AgentPathOptions = {
    env: options.env ?? process.env,
    platform,
    home: options.home ?? os.homedir(),
  };
  return resolveAntigravityDataDirs(pathOpts);
}

function isCacheEntryReusable(
  held: JsonFileCacheEntry | undefined,
  db: DiscoveredDb
): boolean {
  if (!held) return false;
  if (held.size !== db.size || held.mtimeMs !== db.mtimeMs) return false;
  if ((held.walSize ?? 0) !== db.walSize || (held.walMtimeMs ?? 0) !== db.walMtimeMs) return false;
  if (held.sessionId !== `${ANTIGRAVITY_CACHE_PREFIX}:${db.sourceKind}:${path.basename(db.dbPath, ".db")}`) {
    return false;
  }
  return Array.isArray(held.records);
}

function stripInternalRequestId(record: AntigravityCachedRecord): ExternalUsageRecord {
  const { requestId: _ignored, ...clean } = record;
  return clean;
}

export async function scanAntigravityUsage(
  options: AntigravityScannerOptions = {}
): Promise<ExternalSourceScanResult> {
  const platform = options.platform ?? process.platform;
  const dataDirs = buildTargetDataDirs(options);
  const dbs = await discoverAntigravityDbs(dataDirs, platform);

  const cachePath =
    options.cachePath ?? (options.cacheDir ? path.join(options.cacheDir, "antigravity.json") : undefined);
  const cache = await readDiskCache(cachePath);
  const nextCache: Record<string, JsonFileCacheEntry> = {};
  const orderedEntries: Array<{ key: string; entry: JsonFileCacheEntry }> = [];
  const budget: StageBudget = { remainingBytes: DEFAULT_MAX_SCAN_STAGE_BYTES };

  let reused = 0;
  let failed = 0;
  let firstError: string | undefined;
  let dirty = false;
  let aborted = false;
  const shouldAbort = options.shouldAbort;

  await runPool(dbs, options.concurrency ?? 4, async (db) => {
    if (shouldAbort?.()) {
      aborted = true;
      return;
    }
    const held = cache[db.realKey];
    if (isCacheEntryReusable(held, db)) {
      nextCache[db.realKey] = held!;
      reused += 1;
      return;
    }

    try {
      const parsed = parseAntigravityConversationDb(db.dbPath, {
        sourceKind: db.sourceKind,
        fallbackTimeMs: db.mtimeMs,
        maxStageBytes: DEFAULT_MAX_STAGE_SNAPSHOT_BYTES,
        stageBudget: budget,
      });
      nextCache[db.realKey] = {
        size: db.size,
        mtimeMs: db.mtimeMs,
        walSize: db.walSize,
        walMtimeMs: db.walMtimeMs,
        sessionId: `${ANTIGRAVITY_CACHE_PREFIX}:${db.sourceKind}:${parsed.sessionId}`,
        records: parsed.records,
      };
      dirty = true;
    } catch (err) {
      failed += 1;
      firstError ??= `${path.basename(db.dbPath)}: ${err instanceof Error ? err.message : String(err)}`;
      if (held && Array.isArray(held.records)) {
        nextCache[db.realKey] = held;
      }
    }
    // Yield between synchronous SQLite snapshot reads so Daemon HTTP/SSE stays responsive.
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  if (aborted || shouldAbort?.()) {
    aborted = true;
  }
  if (!aborted && Object.keys(cache).length !== Object.keys(nextCache).length) dirty = true;
  if (!aborted && dirty) {
    try {
      await writeDiskCache(cachePath, nextCache);
    } catch {
      // Best-effort cache write.
    }
  }

  for (const db of dbs) {
    const entry = nextCache[db.realKey];
    if (entry) orderedEntries.push({ key: db.realKey, entry });
  }

  const excluded = options.excludedSessionIds;
  const seenRequestIds = new Set<string>();
  const records: ExternalUsageRecord[] = [];
  const sessions = new Set<string>();

  for (const { entry } of orderedEntries) {
    for (const raw of entry.records as AntigravityCachedRecord[]) {
      if (excluded && excluded.size > 0 && excluded.has(raw.sessionId)) continue;
      const reqId = typeof raw.requestId === "string" && raw.requestId ? raw.requestId : "";
      if (reqId) {
        if (seenRequestIds.has(reqId)) continue;
        seenRequestIds.add(reqId);
      }
      records.push(stripInternalRequestId(raw));
      sessions.add(raw.sessionId);
    }
  }

  return {
    source: "antigravity",
    records,
    files: dbs.length,
    sessions: sessions.size,
    reused,
    failed,
    ...(firstError ? { error: firstError } : {}),
  };
}
