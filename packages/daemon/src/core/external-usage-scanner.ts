import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tokenUsage } from "@haoagent/runtime";
import { resolveAgentHome, resolveOpenCodeDirs, UNREPORTED_MODEL_MARKER, type AgentPathOptions } from "@haoagent/shared";

export type ExternalUsageSource = "claude" | "codex" | "opencode" | "dsh" | "antigravity";

export interface ExternalUsageRecord {
  source: ExternalUsageSource;
  sessionId: string;
  cwd: string;
  projectKey: string;
  model: string;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
  reportedCostUsd: number | null;
  at: string;
  day: string | null;
  eventKey: string;
  meta?: string;
}

export interface ExternalSourceScanResult {
  source: ExternalUsageSource;
  records: ExternalUsageRecord[];
  files: number;
  sessions: number;
  reused: number;
  failed: number;
  torn?: number;
  error?: string;
}

export interface ExternalScannerOptions extends AgentPathOptions {
  /** Directory for per-file fingerprint cache JSON files. Omit to disable disk cache. */
  cacheDir?: string;
  /** Worker pool concurrency (clamped to 1..8, defaults to 4). */
  concurrency?: number;
  /** Session IDs already tracked by haoAgent `runtime_sessions` (skipped to avoid double-counting). */
  excludedSessionIds?: ReadonlySet<string>;
}

const CACHE_VERSION = 1;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const UUID_RE = /([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})/i;
const REMOTE_PATH_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\:\s]+@[^/\\:\s]+:)/i;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function validIso(value: unknown): string | undefined {
  const ms =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Date.parse(value)
        : Number.NaN;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return undefined;
  return new Date(ms).toISOString();
}

export function isRemoteEncodedPath(cwd: string): boolean {
  return REMOTE_PATH_RE.test(cwd.trim());
}

/**
 * Normalizes a local or remote cwd into a canonical lowercase slash-separated key
 * for project matching and deduplication.
 */
export function normalizeProjectKey(cwd?: string | null): string {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return "";
  if (isRemoteEncodedPath(trimmed)) {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
  const unified = trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (unified === "/") return "/";
  if (/^[a-zA-Z]:\/$/.test(unified)) return unified.toLowerCase();
  return unified.replace(/\/+$/, "").toLowerCase();
}

/**
 * Derives an Orca-style short display label from a cwd: basename for local paths,
 * verbatim string for remote encoded paths.
 */
export function projectLabelFromCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  if (isRemoteEncodedPath(trimmed)) return trimmed;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return trimmed;
  const last = parts[parts.length - 1];
  if (/^[a-zA-Z]:$/.test(last)) return `${last}/`;
  return last;
}

export async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const count = Math.max(1, Math.min(8, Math.floor(limit) || 4, items.length));
  let index = 0;
  await Promise.all(
    Array.from({ length: count }, async () => {
      for (;;) {
        const at = index++;
        if (at >= items.length) return;
        await worker(items[at]);
      }
    })
  );
}

export interface JsonFileCacheEntry {
  size: number;
  mtimeMs: number;
  walSize?: number;
  walMtimeMs?: number;
  sessionId?: string;
  records: ExternalUsageRecord[];
}

interface DiskFileCache {
  version: number;
  computedAt: number;
  files: Record<string, JsonFileCacheEntry>;
}

export async function readDiskCache(cachePath: string | undefined): Promise<Record<string, JsonFileCacheEntry>> {
  if (!cachePath) return {};
  try {
    const raw = await readFile(cachePath, "utf8");
    const parsed = JSON.parse(raw) as DiskFileCache;
    if (!parsed || parsed.version !== CACHE_VERSION || !parsed.files || typeof parsed.files !== "object") {
      return {};
    }
    return parsed.files;
  } catch {
    // Missing or corrupt cache is safely treated as empty.
    return {};
  }
}

export async function writeDiskCache(
  cachePath: string | undefined,
  files: Record<string, JsonFileCacheEntry>
): Promise<void> {
  if (!cachePath) return;
  const payload: DiskFileCache = {
    version: CACHE_VERSION,
    computedAt: Date.now(),
    files,
  };
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(tmpPath, JSON.stringify(payload), "utf8");
  await rename(tmpPath, cachePath);
}

async function safeDirEntries(dir: string) {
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

async function safeFileStat(filePath: string) {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) return null;
    return info;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") return null;
    throw error;
  }
}

/**
 * Streams complete JSON objects from a JSONL file without loading the entire file into memory.
 * Skips malformed or oversized lines and preserves valid records before a truncated tail.
 */
async function* readJsonlLines(filePath: string): AsyncGenerator<Record<string, unknown>> {
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return;
    const stream = handle.createReadStream({ end: info.size - 1, autoClose: false });
    let fragments: Buffer[] = [];
    let length = 0;
    let tooLong = false;

    const decode = (buf: Buffer): Record<string, unknown> | undefined => {
      try {
        const text = buf.toString("utf8").replace(/^\uFEFF/, "").trim();
        if (!text) return undefined;
        return asObject(JSON.parse(text));
      } catch {
        return undefined;
      }
    };

    for await (const chunk of stream) {
      const bytes = chunk as Buffer;
      let from = 0;
      while (from < bytes.length) {
        const end = bytes.indexOf(10, from);
        const piece = bytes.subarray(from, end < 0 ? bytes.length : end);
        length += piece.length;
        if (length > MAX_LINE_BYTES) tooLong = true;
        if (!tooLong) fragments.push(piece);
        if (end < 0) break;
        if (!tooLong && length > 0) {
          const parsed = decode(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, length));
          if (parsed) yield parsed;
        }
        fragments = [];
        length = 0;
        tooLong = false;
        from = end + 1;
      }
    }
    if (!tooLong && length > 0) {
      const parsed = decode(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, length));
      if (parsed) yield parsed;
    }
  } finally {
    await handle.close();
  }
}

function makeAgentPathOptions(options: ExternalScannerOptions): AgentPathOptions {
  return {
    env: options.env ?? process.env,
    platform: options.platform ?? process.platform,
    home: options.home ?? os.homedir(),
  };
}

function isExcluded(sessionId: string | undefined, excluded?: ReadonlySet<string>): boolean {
  if (!sessionId || !excluded || excluded.size === 0) return false;
  return excluded.has(sessionId);
}

// ── Claude Code JSONL scanner ───────────────────────────────────────────────

async function discoverClaudeFiles(claudeHome: string): Promise<string[]> {
  const files: string[] = [];
  const projectsDir = path.join(claudeHome, "projects");
  for (const proj of await safeDirEntries(projectsDir)) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(projectsDir, proj.name);
    for (const entry of await safeDirEntries(projDir)) {
      if (!entry.isFile()) continue;
      if (!entry.name.toLowerCase().endsWith(".jsonl")) continue;
      if (entry.name.startsWith("agent-")) continue;
      files.push(path.join(projDir, entry.name));
    }
  }
  return files;
}

export async function parseClaudeUsageFile(filePath: string): Promise<{
  sessionId: string;
  records: ExternalUsageRecord[];
}> {
  const fallbackId = path.basename(filePath, path.extname(filePath));
  const byKey = new Map<string, ExternalUsageRecord>();
  let sessionId = fallbackId;
  let lastCwd = "";

  for await (const e of readJsonlLines(filePath)) {
    const rowSession = asString(e.sessionId);
    if (rowSession && sessionId === fallbackId) sessionId = rowSession;
    const cwd = asString(e.cwd);
    if (cwd) lastCwd = cwd;

    if (e.type !== "assistant" || e.isSidechain) continue;
    const message = asObject(e.message);
    if (!message) continue;
    const msgId = asString(message.id);
    if (!msgId || message.model === "<synthetic>") continue;
    const at = validIso(e.timestamp);
    if (!at) continue;
    const model = asString(e.requestedModel) ?? asString(message.model);
    const u = tokenUsage("claude", message.usage, model);
    if (!u) continue;

    // Multiple content blocks can report the same full request usage; keep the final measurement.
    const eventKey = asString(e.requestRef) ?? msgId;
    const effectiveCwd = cwd ?? lastCwd;
    byKey.set(eventKey, {
      source: "claude",
      sessionId: rowSession ?? sessionId,
      cwd: effectiveCwd,
      projectKey: normalizeProjectKey(effectiveCwd),
      model: u.model || UNREPORTED_MODEL_MARKER,
      input: u.input,
      output: u.output,
      cached: u.cached,
      cacheWrite: u.cacheWrite ?? null,
      reportedCostUsd: u.costUsd ?? null,
      at,
      day: null,
      eventKey,
    });
  }

  return { sessionId, records: [...byKey.values()] };
}

export async function scanClaudeUsage(
  options: ExternalScannerOptions = {}
): Promise<ExternalSourceScanResult> {
  const pathOpts = makeAgentPathOptions(options);
  const claudeHome = resolveAgentHome("claude", pathOpts);
  const cachePath = options.cacheDir ? path.join(options.cacheDir, "claude.json") : undefined;
  const cache = await readDiskCache(cachePath);
  const nextCache: Record<string, JsonFileCacheEntry> = {};
  const files = await discoverClaudeFiles(claudeHome);
  const concurrency = options.concurrency ?? 4;
  let reused = 0;
  let failed = 0;
  let firstError: string | undefined;
  let dirty = false;

  await runPool(files, concurrency, async (filePath) => {
    const info = await safeFileStat(filePath);
    if (!info) return;
    const fallbackId = path.basename(filePath, path.extname(filePath));
    const held = cache[filePath];
    if (held && held.size === info.size && held.mtimeMs === info.mtimeMs) {
      nextCache[filePath] = held;
      reused += 1;
      return;
    }
    try {
      const parsed = await parseClaudeUsageFile(filePath);
      nextCache[filePath] = {
        size: info.size,
        mtimeMs: info.mtimeMs,
        sessionId: parsed.sessionId || fallbackId,
        records: parsed.records,
      };
      dirty = true;
    } catch (error) {
      failed += 1;
      firstError ??= `${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`;
      if (held) nextCache[filePath] = held;
    }
  });

  if (Object.keys(cache).length !== Object.keys(nextCache).length) dirty = true;
  if (dirty) {
    try {
      await writeDiskCache(cachePath, nextCache);
    } catch {
      // Cache persistence is best-effort.
    }
  }

  const records: ExternalUsageRecord[] = [];
  const sessions = new Set<string>();
  for (const entry of Object.values(nextCache)) {
    if (isExcluded(entry.sessionId, options.excludedSessionIds)) continue;
    for (const r of entry.records) {
      if (isExcluded(r.sessionId, options.excludedSessionIds)) continue;
      records.push(r);
      sessions.add(r.sessionId);
    }
  }

  return {
    source: "claude",
    records,
    files: files.length,
    sessions: sessions.size,
    reused,
    failed,
    ...(firstError ? { error: firstError } : {}),
  };
}

// ── Codex CLI JSONL scanner ─────────────────────────────────────────────────

async function discoverCodexFiles(codexHome: string): Promise<string[]> {
  const files: string[] = [];
  const sessionsDir = path.join(codexHome, "sessions");
  for (const year of await safeDirEntries(sessionsDir)) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
    const yearDir = path.join(sessionsDir, year.name);
    for (const month of await safeDirEntries(yearDir)) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const monthDir = path.join(yearDir, month.name);
      for (const dayDirEntry of await safeDirEntries(monthDir)) {
        if (!dayDirEntry.isDirectory() || !/^\d{2}$/.test(dayDirEntry.name)) continue;
        const dayDir = path.join(monthDir, dayDirEntry.name);
        for (const entry of await safeDirEntries(dayDir)) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
            files.push(path.join(dayDir, entry.name));
          }
        }
      }
    }
  }
  const archivedDir = path.join(codexHome, "archived_sessions");
  for (const entry of await safeDirEntries(archivedDir)) {
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
      files.push(path.join(archivedDir, entry.name));
    }
  }
  return files;
}

export async function parseCodexUsageFile(filePath: string): Promise<{
  sessionId: string;
  records: ExternalUsageRecord[];
}> {
  const baseName = path.basename(filePath, path.extname(filePath));
  const fallbackId = baseName.match(UUID_RE)?.[1] ?? baseName;
  let sessionId = fallbackId;
  let cwd = "";
  let model: string | undefined;
  let previous = { input: 0, output: 0, cached: 0 as number | null };
  const byKey = new Map<string, ExternalUsageRecord>();

  for await (const e of readJsonlLines(filePath)) {
    const payload = asObject(e.payload);
    if (!payload) continue;
    if (e.type === "session_meta") {
      const metaId = asString(payload.id) ?? asString(payload.session_id);
      if (metaId) sessionId = metaId;
      const metaCwd = asString(payload.cwd);
      if (metaCwd) cwd = metaCwd;
      continue;
    }
    if (e.type === "turn_context") {
      const turnModel = asString(payload.model);
      if (turnModel) model = turnModel;
      continue;
    }
    if (e.type !== "event_msg" || payload.type !== "token_count") continue;
    const at = validIso(e.timestamp);
    if (!at) continue;
    const info = asObject(payload.info);
    const u = tokenUsage("codex", info?.total_token_usage, model);
    if (!u) continue;
    if (u.input < previous.input || u.output < previous.output) continue;
    const input = u.input - previous.input;
    const output = u.output - previous.output;
    if (!input && !output) continue;
    const rawCache =
      u.cached !== null && previous.cached !== null ? u.cached - previous.cached : null;
    const cached = rawCache !== null && rawCache >= 0 && rawCache <= input ? rawCache : null;
    const eventKey = `${u.input}:${u.output}`;
    byKey.set(eventKey, {
      source: "codex",
      sessionId,
      cwd,
      projectKey: normalizeProjectKey(cwd),
      model: model || UNREPORTED_MODEL_MARKER,
      input,
      output,
      cached,
      cacheWrite: null,
      reportedCostUsd: null,
      at,
      day: null,
      eventKey,
    });
    previous = u;
  }

  return { sessionId, records: [...byKey.values()] };
}

export async function scanCodexUsage(
  options: ExternalScannerOptions = {}
): Promise<ExternalSourceScanResult> {
  const pathOpts = makeAgentPathOptions(options);
  const codexHome = resolveAgentHome("codex", pathOpts);
  const cachePath = options.cacheDir ? path.join(options.cacheDir, "codex.json") : undefined;
  const cache = await readDiskCache(cachePath);
  const nextCache: Record<string, JsonFileCacheEntry> = {};
  const files = await discoverCodexFiles(codexHome);
  const concurrency = options.concurrency ?? 4;
  let reused = 0;
  let failed = 0;
  let firstError: string | undefined;
  let dirty = false;

  await runPool(files, concurrency, async (filePath) => {
    const info = await safeFileStat(filePath);
    if (!info) return;
    const held = cache[filePath];
    if (held && held.size === info.size && held.mtimeMs === info.mtimeMs) {
      nextCache[filePath] = held;
      reused += 1;
      return;
    }
    try {
      const parsed = await parseCodexUsageFile(filePath);
      nextCache[filePath] = {
        size: info.size,
        mtimeMs: info.mtimeMs,
        sessionId: parsed.sessionId,
        records: parsed.records,
      };
      dirty = true;
    } catch (error) {
      failed += 1;
      firstError ??= `${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`;
      if (held) nextCache[filePath] = held;
    }
  });

  if (Object.keys(cache).length !== Object.keys(nextCache).length) dirty = true;
  if (dirty) {
    try {
      await writeDiskCache(cachePath, nextCache);
    } catch {
      // Best-effort cache write.
    }
  }

  const records: ExternalUsageRecord[] = [];
  const sessions = new Set<string>();
  for (const entry of Object.values(nextCache)) {
    if (isExcluded(entry.sessionId, options.excludedSessionIds)) continue;
    for (const r of entry.records) {
      if (isExcluded(r.sessionId, options.excludedSessionIds)) continue;
      records.push(r);
      sessions.add(r.sessionId);
    }
  }

  return {
    source: "codex",
    records,
    files: files.length,
    sessions: sessions.size,
    reused,
    failed,
    ...(firstError ? { error: firstError } : {}),
  };
}

// ── OpenCode SQLite scanner ─────────────────────────────────────────────────

function formatOpenCodeModel(provider: unknown, model: unknown): string | undefined {
  const m = asString(model);
  if (!m) return undefined;
  const p = asString(provider);
  return p && !m.includes("/") ? `${p}/${m}` : m;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName)
  );
}

export function parseOpenCodeUsageDb(dbPath: string): ExternalUsageRecord[] {
  const oc = new DatabaseSync(dbPath, { readOnly: true });
  try {
    oc.exec("PRAGMA busy_timeout=250; PRAGMA query_only=ON;");
    const sessionCwd = new Map<string, string>();
    if (hasTable(oc, "session")) {
      const sRows = oc
        .prepare("SELECT id, directory FROM session")
        .all() as Array<{ id: unknown; directory: unknown }>;
      for (const s of sRows) {
        const sid = asString(s.id);
        if (sid) sessionCwd.set(sid, asString(s.directory) ?? "");
      }
    }

    const records: ExternalUsageRecord[] = [];
    const seenV2Sessions = new Set<string>();

    if (hasTable(oc, "session_message")) {
      try {
        const v2Rows = oc
          .prepare(
            `SELECT id, session_id, time_created,
              json_extract(data,'$.model.providerID') AS provider,
              json_extract(data,'$.model.id') AS model,
              json_extract(data,'$.tokens') AS tokens
            FROM session_message
            WHERE type = 'assistant'`
          )
          .all() as Array<{
          id: unknown;
          session_id: unknown;
          time_created: unknown;
          provider: unknown;
          model: unknown;
          tokens: unknown;
        }>;
        for (const row of v2Rows) {
          const sid = asString(row.session_id);
          const eventKey = asString(row.id);
          if (!sid || !eventKey) continue;
          if (typeof row.tokens !== "string") continue;
          let parsedTokens: unknown;
          try {
            parsedTokens = JSON.parse(row.tokens);
          } catch {
            continue;
          }
          const ts = row.time_created === null || row.time_created === undefined ? Number.NaN : Number(row.time_created);
          const at = ts > 0 ? validIso(ts) : undefined;
          if (!at) continue;
          const u = tokenUsage("opencode", parsedTokens, formatOpenCodeModel(row.provider, row.model));
          if (!u) continue;
          seenV2Sessions.add(sid);
          const cwd = sessionCwd.get(sid) ?? "";
          records.push({
            source: "opencode",
            sessionId: sid,
            cwd,
            projectKey: normalizeProjectKey(cwd),
            model: u.model || UNREPORTED_MODEL_MARKER,
            input: u.input,
            output: u.output,
            cached: u.cached,
            cacheWrite: u.cacheWrite ?? null,
            reportedCostUsd: u.costUsd ?? null,
            at,
            day: null,
            eventKey,
          });
        }
      } catch {
        // Older OpenCode DB schema variant; fall back to legacy `message` table.
      }
    }

    if (hasTable(oc, "message")) {
      try {
        const v1Rows = oc
          .prepare(
            `SELECT id, session_id, time_created,
              json_extract(data,'$.providerID') AS provider,
              json_extract(data,'$.modelID') AS model,
              json_extract(data,'$.tokens') AS tokens
            FROM message
            WHERE json_extract(data,'$.role') = 'assistant'`
          )
          .all() as Array<{
          id: unknown;
          session_id: unknown;
          time_created: unknown;
          provider: unknown;
          model: unknown;
          tokens: unknown;
        }>;
        for (const row of v1Rows) {
          const sid = asString(row.session_id);
          const eventKey = asString(row.id);
          if (!sid || !eventKey || seenV2Sessions.has(sid)) continue;
          if (typeof row.tokens !== "string") continue;
          let parsedTokens: unknown;
          try {
            parsedTokens = JSON.parse(row.tokens);
          } catch {
            continue;
          }
          const ts = row.time_created === null || row.time_created === undefined ? Number.NaN : Number(row.time_created);
          const at = ts > 0 ? validIso(ts) : undefined;
          if (!at) continue;
          const u = tokenUsage("opencode", parsedTokens, formatOpenCodeModel(row.provider, row.model));
          if (!u) continue;
          const cwd = sessionCwd.get(sid) ?? "";
          records.push({
            source: "opencode",
            sessionId: sid,
            cwd,
            projectKey: normalizeProjectKey(cwd),
            model: u.model || UNREPORTED_MODEL_MARKER,
            input: u.input,
            output: u.output,
            cached: u.cached,
            cacheWrite: u.cacheWrite ?? null,
            reportedCostUsd: u.costUsd ?? null,
            at,
            day: null,
            eventKey,
          });
        }
      } catch {
        // Ignore unreadable legacy message table.
      }
    }

    return records;
  } finally {
    oc.close();
  }
}

export async function scanOpenCodeUsage(
  options: ExternalScannerOptions = {}
): Promise<ExternalSourceScanResult> {
  const pathOpts = makeAgentPathOptions(options);
  const { dataDirCandidates } = resolveOpenCodeDirs(pathOpts);
  const dbPaths: string[] = [];
  for (const dir of dataDirCandidates) {
    const candidate = path.join(dir, "opencode.db");
    const info = await safeFileStat(candidate);
    if (info) dbPaths.push(candidate);
  }

  const cachePath = options.cacheDir ? path.join(options.cacheDir, "opencode.json") : undefined;
  const cache = await readDiskCache(cachePath);
  const nextCache: Record<string, JsonFileCacheEntry> = {};
  let reused = 0;
  let failed = 0;
  let firstError: string | undefined;
  let dirty = false;

  for (const dbPath of dbPaths) {
    const info = await safeFileStat(dbPath);
    if (!info) continue;
    const walInfo = await safeFileStat(`${dbPath}-wal`);
    const walSize = walInfo?.size ?? 0;
    const walMtimeMs = walInfo?.mtimeMs ?? 0;
    const held = cache[dbPath];
    if (
      held &&
      held.size === info.size &&
      held.mtimeMs === info.mtimeMs &&
      (held.walSize ?? 0) === walSize &&
      (held.walMtimeMs ?? 0) === walMtimeMs
    ) {
      nextCache[dbPath] = held;
      reused += 1;
      continue;
    }
    try {
      const records = parseOpenCodeUsageDb(dbPath);
      nextCache[dbPath] = {
        size: info.size,
        mtimeMs: info.mtimeMs,
        walSize,
        walMtimeMs,
        records,
      };
      dirty = true;
    } catch (error) {
      failed += 1;
      firstError ??= `${path.basename(dbPath)}: ${error instanceof Error ? error.message : String(error)}`;
      if (held) nextCache[dbPath] = held;
    }
  }

  if (Object.keys(cache).length !== Object.keys(nextCache).length) dirty = true;
  if (dirty) {
    try {
      await writeDiskCache(cachePath, nextCache);
    } catch {
      // Best-effort cache write.
    }
  }

  const records: ExternalUsageRecord[] = [];
  const sessions = new Set<string>();
  for (const entry of Object.values(nextCache)) {
    for (const r of entry.records) {
      if (isExcluded(r.sessionId, options.excludedSessionIds)) continue;
      records.push(r);
      sessions.add(r.sessionId);
    }
  }

  return {
    source: "opencode",
    records,
    files: dbPaths.length,
    sessions: sessions.size,
    reused,
    failed,
    ...(firstError ? { error: firstError } : {}),
  };
}

// Re-export stat helper for reuse by dsh scanner tests if needed.
export { stat };
