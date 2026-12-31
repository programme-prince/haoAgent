import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ExternalUsageScanSourceStatus,
  ExternalUsageScanStatus,
  UsageRow,
} from "@haoagent/shared";
import type { ModelPricingService } from "./model-pricing.js";
import {
  scanAntigravityUsage,
  type AntigravityScannerOptions,
} from "./antigravity-usage-scanner.js";
import { scanDshUsage, type DshScannerOptions } from "./dsh-usage-scanner.js";
import {
  normalizeProjectKey,
  projectLabelFromCwd,
  scanClaudeUsage,
  scanCodexUsage,
  scanOpenCodeUsage,
  type ExternalScannerOptions,
  type ExternalSourceScanResult,
  type ExternalUsageRecord,
  type ExternalUsageSource,
} from "./external-usage-scanner.js";

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const BATCH_INSERT_SIZE = 500;

export interface ExternalUsageServiceOptions {
  db: DatabaseSync;
  dataDir?: string;
  /** Disable automatic background scanning & disk caches (e.g. for in-memory tests). */
  disabled?: boolean;
  /** Staleness TTL in ms before opening Usage triggers a background refresh (default 5 min). */
  ttlMs?: number;
  /** Optional scanner environment / home overrides for tests. */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Optional DSH path overrides for tests. */
  dshOptions?: Pick<DshScannerOptions, "dshHome" | "ledgerPath" | "sessionsDir" | "cachePath">;
  /** Optional Antigravity path overrides for tests. */
  antigravityOptions?: Pick<AntigravityScannerOptions, "appDirs" | "cliDirs" | "cachePath">;
  concurrency?: number;
}

export interface ProjectEntry {
  id: string;
  name: string;
  root: string;
  key: string;
}

/**
 * Loads known haoAgent projects and returns an attribution resolver that maps
 * a normalized `projectKey` / raw `cwd` to `{ key, name }`.
 * Matches exact root or longest parent prefix; falls back to Orca-style cwd basename
 * (or verbatim remote encoded path).
 */
export function buildProjectAttributor(db: DatabaseSync): (cwd: string, projectKey?: string) => {
  key: string;
  name: string;
} {
  const rows = db
    .prepare("SELECT id, name, root FROM projects")
    .all() as Array<{ id: unknown; name: unknown; root: unknown }>;
  const entries: ProjectEntry[] = [];
  for (const r of rows) {
    const root = typeof r.root === "string" ? r.root.trim() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const key = normalizeProjectKey(root);
    if (!key) continue;
    entries.push({ id: String(r.id), name: name || projectLabelFromCwd(root), root, key });
  }
  entries.sort((a, b) => b.key.length - a.key.length);
  const byKey = new Map<string, ProjectEntry>();
  for (const e of entries) {
    if (!byKey.has(e.key)) byKey.set(e.key, e);
  }

  return (cwd: string, rawKey?: string) => {
    const key = rawKey && rawKey.trim() ? rawKey.trim() : normalizeProjectKey(cwd);
    if (!key) {
      return { key: "", name: "" };
    }
    const exact = byKey.get(key);
    if (exact) {
      return { key: exact.key, name: exact.name };
    }
    for (const entry of entries) {
      if (key.startsWith(`${entry.key}/`)) {
        return { key: entry.key, name: entry.name };
      }
    }
    return { key, name: projectLabelFromCwd(cwd || key) };
  };
}

function mapRuntimeToExternalSource(runtimeType: unknown): ExternalUsageSource | null {
  const rt = typeof runtimeType === "string" ? runtimeType.trim().toLowerCase() : "";
  if (rt === "claude-sdk" || rt === "claude") return "claude";
  if (rt === "codex-app" || rt === "codex") return "codex";
  if (rt === "opencode") return "opencode";
  if (rt === "dsh") return "dsh";
  if (rt === "antigravity") return "antigravity";
  return null;
}

/**
 * Loads session IDs already managed by haoAgent, grouped by external source, from both
 * `runtime_sessions.external_session_id` and `external_agent_session_links.provider_session_id`.
 * Scoping by source prevents ID collisions across different CLI tools.
 */
export function loadExcludedSessionIdsBySource(
  db: DatabaseSync
): Map<ExternalUsageSource, Set<string>> {
  const bySource = new Map<ExternalUsageSource, Set<string>>();
  const add = (runtimeType: unknown, sessionId: unknown) => {
    const src = mapRuntimeToExternalSource(runtimeType);
    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!src || !sid) return;
    let set = bySource.get(src);
    if (!set) {
      set = new Set<string>();
      bySource.set(src, set);
    }
    set.add(sid);
  };

  const rows = db
    .prepare(
      "SELECT runtime_type, external_session_id FROM runtime_sessions WHERE external_session_id IS NOT NULL AND external_session_id != ''"
    )
    .all() as Array<{ runtime_type: string; external_session_id: string }>;
  for (const row of rows) {
    add(row.runtime_type, row.external_session_id);
  }

  try {
    const linked = db
      .prepare(
        "SELECT runtime_type, provider_session_id FROM external_agent_session_links WHERE provider_session_id IS NOT NULL AND provider_session_id != ''"
      )
      .all() as Array<{ runtime_type: string; provider_session_id: string }>;
    for (const row of linked) {
      add(row.runtime_type, row.provider_session_id);
    }
  } catch {
    // Minimal test schemas may omit external_agent_session_links.
  }

  return bySource;
}

export function loadExcludedSessionIds(db: DatabaseSync): Set<string> {
  const excluded = new Set<string>();
  for (const ids of loadExcludedSessionIdsBySource(db).values()) {
    for (const sid of ids) excluded.add(sid);
  }
  return excluded;
}

export function persistExternalSourceRecords(
  db: DatabaseSync,
  source: string,
  records: readonly ExternalUsageRecord[],
  excludedSessionIds?: ReadonlySet<string>
): void {
  const excluded = excludedSessionIds
    ? [...excludedSessionIds].filter((sid) => sid.length > 0)
    : [];
  if (records.length === 0 && excluded.length === 0) return;

  const upsertStmt = db.prepare(`
    INSERT INTO usage_external
      (source, session_id, cwd, project_key, model, input, output, cached, cache_write, reported_cost_usd, at, day, event_key, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, session_id, event_key) DO UPDATE SET
      cwd = excluded.cwd,
      project_key = excluded.project_key,
      model = excluded.model,
      input = excluded.input,
      output = excluded.output,
      cached = excluded.cached,
      cache_write = excluded.cache_write,
      reported_cost_usd = excluded.reported_cost_usd,
      at = excluded.at,
      day = excluded.day,
      meta = excluded.meta
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (let i = 0; i < records.length; i += BATCH_INSERT_SIZE) {
      const end = Math.min(records.length, i + BATCH_INSERT_SIZE);
      for (let j = i; j < end; j += 1) {
        const r = records[j];
        upsertStmt.run(
          r.source,
          r.sessionId,
          r.cwd,
          r.projectKey,
          r.model,
          r.input,
          r.output,
          r.cached,
          r.cacheWrite,
          r.reportedCostUsd,
          r.at,
          r.day,
          r.eventKey,
          r.meta ?? null
        );
      }
    }
    for (let i = 0; i < excluded.length; i += BATCH_INSERT_SIZE) {
      const chunk = excluded.slice(i, i + BATCH_INSERT_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      db.prepare(
        `DELETE FROM usage_external WHERE source = ? AND session_id IN (${placeholders})`
      ).run(source, ...chunk);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export interface ChannelProjectMap {
  resolveChannelProject: (channelId: string) => { key: string; name: string };
}

/**
 * Builds a lookup from `channel_id` to attributed project `{ key, name }` using
 * `channels.project_id` -> `projects` first, then `channels.workspace_root`.
 */
export function buildChannelProjectMap(
  db: DatabaseSync,
  attribute: (cwd: string, rawKey?: string) => { key: string; name: string }
): ChannelProjectMap {
  const byProjectId = new Map<string, { key: string; name: string }>();
  const pRows = db
    .prepare("SELECT id, name, root FROM projects")
    .all() as Array<{ id: unknown; name: unknown; root: unknown }>;
  for (const r of pRows) {
    const root = typeof r.root === "string" ? r.root.trim() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const key = normalizeProjectKey(root);
    if (!key) continue;
    byProjectId.set(String(r.id), { key, name: name || projectLabelFromCwd(root) });
  }

  const byChannel = new Map<string, { key: string; name: string }>();
  try {
    const cRows = db
      .prepare("SELECT id, project_id, workspace_root FROM channels")
      .all() as Array<{ id: unknown; project_id: unknown; workspace_root: unknown }>;
    for (const c of cRows) {
      const cid = String(c.id);
      const pid = typeof c.project_id === "string" ? c.project_id.trim() : "";
      if (pid && byProjectId.has(pid)) {
        byChannel.set(cid, byProjectId.get(pid)!);
        continue;
      }
      const ws = typeof c.workspace_root === "string" ? c.workspace_root.trim() : "";
      if (ws) {
        const attr = attribute(ws);
        if (attr.key) byChannel.set(cid, attr);
      }
    }
  } catch {
    // Minimal test schemas may not include channels columns.
  }

  return {
    resolveChannelProject: (channelId: string) => byChannel.get(channelId) ?? { key: "", name: "" },
  };
}

interface RawExternalBucketRow {
  source: string;
  cwd: string;
  projectKey: string;
  model: string;
  at: string;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
  reportedCostUsd: number | null;
  records: number;
  meta: string | null;
}

export function queryExternalUsageRows(params: {
  db: DatabaseSync;
  from: string;
  to: string;
  pricingService: ModelPricingService;
  attribute: (cwd: string, rawKey?: string) => { key: string; name: string };
}): UsageRow[] {
  const { db, from, to, pricingService, attribute } = params;
  const rows = db
    .prepare(
      `SELECT source,
              cwd,
              project_key AS projectKey,
              model,
              CASE WHEN day IS NOT NULL AND day != '' THEN at ELSE strftime('%Y-%m-%dT%H:00:00Z', at) END AS at,
              SUM(input) AS input,
              SUM(output) AS output,
              SUM(cached) AS cached,
              SUM(cache_write) AS cacheWrite,
              SUM(reported_cost_usd) AS reportedCostUsd,
              COUNT(*) AS records,
              MAX(meta) AS meta
       FROM usage_external
       WHERE at >= ? AND at < ?
       GROUP BY source, project_key, model,
                CASE WHEN day IS NOT NULL AND day != '' THEN at ELSE strftime('%Y-%m-%dT%H:00:00Z', at) END,
                cached IS NULL, reported_cost_usd IS NULL
       ORDER BY at ASC`
    )
    .all(from, to) as unknown as RawExternalBucketRow[];

  return rows.map((r) => {
    const records = Number(r.records) || 1;
    const input = Number(r.input) || 0;
    const output = Number(r.output) || 0;
    const cached = r.cached === null || r.cached === undefined ? null : Number(r.cached);
    const cacheWrite = r.cacheWrite === null || r.cacheWrite === undefined ? null : Number(r.cacheWrite);
    const reportedCostUsd =
      r.reportedCostUsd === null || r.reportedCostUsd === undefined ? null : Number(r.reportedCostUsd);
    const resolved = pricingService.resolveUsageCost({
      model: r.model,
      runtime: r.source,
      input,
      output,
      cached,
      cacheWrite,
      reportedCostUsd,
      records,
      // Each Claude record in usage_external is a single API request (deduped by requestRef/msgId),
      // so over200k tiered pricing must stay enabled when records === 1.
      aggregated: records > 1 || r.source === "dsh",
    });
    const proj = attribute(r.cwd || "", r.projectKey || "");
    return {
      botId: "",
      channelId: "",
      runtime: r.source,
      source: r.source,
      origin: "external" as const,
      cwd: r.cwd || "",
      projectKey: proj.key,
      projectName: proj.name,
      model: r.model,
      at: r.at,
      input,
      output,
      cached,
      cacheWrite,
      records,
      costUsd: resolved.costUsd,
      costSource: resolved.source,
      ...(r.meta ? { meta: r.meta } : {}),
    };
  });
}

export interface RawExternalDetailRow {
  source: string;
  sessionId: string;
  cwd: string;
  projectKey: string;
  model: string;
  at: string;
  day: string | null;
  input: number;
  output: number;
  cached: number | null;
  cacheWrite: number | null;
  reportedCostUsd: number | null;
  meta: string | null;
}

export function loadExternalUsageDetailRows(params: {
  db: DatabaseSync;
  from: string;
  to: string;
  attribute: (cwd: string, rawKey?: string) => { key: string; name: string };
  sourceFilter?: string;
  modelFilter?: string;
  projectFilter?: string;
}): RawExternalDetailRow[] {
  const { db, from, to, attribute, sourceFilter, modelFilter, projectFilter } = params;
  if (sourceFilter === "haoagent") return [];
  const clauses = ["at >= ?", "at < ?"];
  const args: Array<string | number> = [from, to];
  if (sourceFilter) {
    clauses.push("source = ?");
    args.push(sourceFilter);
  }
  if (modelFilter) {
    clauses.push("model = ?");
    args.push(modelFilter);
  }
  const sql = `SELECT source, session_id AS sessionId, cwd, project_key AS projectKey, model, at, day,
                      input, output, cached, cache_write AS cacheWrite, reported_cost_usd AS reportedCostUsd, meta
               FROM usage_external
               WHERE ${clauses.join(" AND ")}
               ORDER BY at DESC, id DESC`;
  const raw = db.prepare(sql).all(...args) as unknown as RawExternalDetailRow[];
  return projectFilter
    ? raw.filter((r) => attribute(r.cwd || "", r.projectKey || "").key === projectFilter)
    : raw;
}

export function priceExternalUsageDetailRow(
  r: RawExternalDetailRow,
  pricingService: ModelPricingService,
  attribute: (cwd: string, rawKey?: string) => { key: string; name: string }
): UsageRow {
  const input = Number(r.input) || 0;
  const output = Number(r.output) || 0;
  const cached = r.cached === null || r.cached === undefined ? null : Number(r.cached);
  const cacheWrite = r.cacheWrite === null || r.cacheWrite === undefined ? null : Number(r.cacheWrite);
  const reportedCostUsd =
    r.reportedCostUsd === null || r.reportedCostUsd === undefined ? null : Number(r.reportedCostUsd);
  const resolved = pricingService.resolveUsageCost({
    model: r.model,
    runtime: r.source,
    input,
    output,
    cached,
    cacheWrite,
    reportedCostUsd,
    records: 1,
    aggregated: r.source === "dsh",
  });
  const proj = attribute(r.cwd || "", r.projectKey || "");
  return {
    botId: "",
    channelId: r.sessionId,
    runtime: r.source,
    source: r.source,
    origin: "external" as const,
    cwd: r.cwd || "",
    projectKey: proj.key,
    projectName: proj.name,
    model: r.model,
    at: r.at,
    input,
    output,
    cached,
    cacheWrite,
    records: 1,
    costUsd: resolved.costUsd,
    costSource: resolved.source,
    ...(r.meta ? { meta: r.meta } : {}),
  };
}

export function queryExternalUsageDetails(params: {
  db: DatabaseSync;
  from: string;
  to: string;
  pricingService: ModelPricingService;
  attribute: (cwd: string, rawKey?: string) => { key: string; name: string };
  sourceFilter?: string;
  modelFilter?: string;
  projectFilter?: string;
}): { total: number; details: UsageRow[] } {
  const filtered = loadExternalUsageDetailRows(params);
  return {
    total: filtered.length,
    details: filtered.map((r) => priceExternalUsageDetailRow(r, params.pricingService, params.attribute)),
  };
}

export class ExternalUsageService {
  private readonly db: DatabaseSync;
  private readonly cacheDir?: string;
  private readonly disabled: boolean;
  private readonly ttlMs: number;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly home?: string;
  private readonly platform?: NodeJS.Platform;
  private readonly dshOptions?: ExternalUsageServiceOptions["dshOptions"];
  private readonly antigravityOptions?: ExternalUsageServiceOptions["antigravityOptions"];
  private readonly concurrency: number;

  private inFlight: Promise<ExternalUsageScanStatus> | null = null;
  private lastScannedAtMs = 0;
  private closed = false;
  private status: ExternalUsageScanStatus = {
    scanning: false,
    lastScannedAt: null,
    lastDurationMs: null,
    error: null,
    sources: {},
  };

  constructor(options: ExternalUsageServiceOptions) {
    this.db = options.db;
    this.disabled = Boolean(options.disabled);
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.cacheDir = !this.disabled && options.dataDir ? path.join(options.dataDir, "usage-cache") : undefined;
    this.env = options.env;
    this.home = options.home;
    this.platform = options.platform;
    this.dshOptions = options.dshOptions;
    this.antigravityOptions = options.antigravityOptions;
    this.concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  }

  getStatus(): ExternalUsageScanStatus {
    return {
      ...this.status,
      sources: { ...this.status.sources },
    };
  }

  isStale(nowMs = Date.now()): boolean {
    if (this.lastScannedAtMs === 0) return true;
    return nowMs - this.lastScannedAtMs >= this.ttlMs;
  }

  /** Triggers a single-flight background scan on daemon startup. */
  warmInBackground(): void {
    if (this.disabled || this.closed) return;
    void this.scanNow().catch(() => {
      // Errors are captured inside status.
    });
  }

  /** If data is stale and no scan is currently running, starts one in the background. */
  refreshIfStale(): void {
    if (this.disabled || this.closed || this.inFlight) return;
    if (this.isStale()) {
      void this.scanNow().catch(() => {
        // Errors are captured inside status.
      });
    }
  }

  /**
   * Executes a single-flight scan across claude, codex, opencode, dsh, and antigravity.
   * Concurrent callers share the same in-flight promise.
   */
  scanNow(): Promise<ExternalUsageScanStatus> {
    if (this.inFlight) return this.inFlight;
    if (this.closed) return Promise.resolve(this.getStatus());

    const promise = this.runScan().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  close(): void {
    this.closed = true;
  }

  private async runScan(): Promise<ExternalUsageScanStatus> {
    const startedAt = Date.now();
    this.status = {
      ...this.status,
      scanning: true,
      error: null,
    };

    const excludedBySource = loadExcludedSessionIdsBySource(this.db);
    const baseOpts: ExternalScannerOptions = {
      cacheDir: this.cacheDir,
      concurrency: this.concurrency,
      ...(this.env ? { env: this.env } : {}),
      ...(this.home ? { home: this.home } : {}),
      ...(this.platform ? { platform: this.platform } : {}),
    };
    const optsFor = (source: ExternalUsageSource): ExternalScannerOptions => ({
      ...baseOpts,
      excludedSessionIds: excludedBySource.get(source) ?? new Set<string>(),
    });
    const dshCachePath =
      this.dshOptions?.cachePath ??
      (this.cacheDir ? path.join(this.cacheDir, "dsh-fold.json") : undefined);

    const sources: Record<string, ExternalUsageScanSourceStatus> = {};
    let topError: string | null = null;

    const tasks: Array<{ name: string; run: () => Promise<ExternalSourceScanResult> }> = [
      { name: "claude", run: () => scanClaudeUsage(optsFor("claude")) },
      { name: "codex", run: () => scanCodexUsage(optsFor("codex")) },
      { name: "opencode", run: () => scanOpenCodeUsage(optsFor("opencode")) },
      {
        name: "dsh",
        run: () =>
          scanDshUsage({
            ...optsFor("dsh"),
            ...this.dshOptions,
            cachePath: dshCachePath,
          }),
      },
      {
        name: "antigravity",
        run: () =>
          scanAntigravityUsage({
            ...optsFor("antigravity"),
            ...this.antigravityOptions,
            shouldAbort: () => this.closed,
          }),
      },
    ];

    const results = await Promise.all(
      tasks.map(async (task) => {
        try {
          const result = await task.run();
          return { name: task.name, result, error: undefined as string | undefined };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { name: task.name, result: undefined as ExternalSourceScanResult | undefined, error: msg };
        }
      })
    );

    if (!this.closed) {
      // Re-read excluded sessions after async scans finish so sessions linked mid-scan
      // are cleaned up immediately instead of surviving until the next scan.
      const latestExcludedBySource = loadExcludedSessionIdsBySource(this.db);
      for (const { name, result, error } of results) {
        if (error || !result) {
          const errText = error ?? "unknown scan error";
          topError ??= `${name}: ${errText}`;
          const prev = this.status.sources[name];
          sources[name] = {
            records: prev?.records ?? 0,
            sessions: prev?.sessions ?? 0,
            files: prev?.files ?? 0,
            reused: 0,
            failed: -1,
            error: errText,
          };
          continue;
        }
        try {
          persistExternalSourceRecords(
            this.db,
            result.source,
            result.records,
            latestExcludedBySource.get(result.source)
          );
        } catch (dbErr) {
          const msg = dbErr instanceof Error ? dbErr.message : String(dbErr);
          topError ??= `${name}: ${msg}`;
          sources[name] = {
            records: 0,
            sessions: result.sessions,
            files: result.files,
            reused: result.reused,
            failed: result.failed + 1,
            ...(result.torn !== undefined ? { torn: result.torn } : {}),
            error: msg,
          };
          continue;
        }
        sources[name] = {
          records: result.records.length,
          sessions: result.sessions,
          files: result.files,
          reused: result.reused,
          failed: result.failed,
          ...(result.torn !== undefined ? { torn: result.torn } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      }
    }

    const finishedAt = Date.now();
    this.lastScannedAtMs = finishedAt;
    this.status = {
      scanning: false,
      lastScannedAt: new Date(finishedAt).toISOString(),
      lastDurationMs: finishedAt - startedAt,
      error: topError,
      sources,
    };
    return this.getStatus();
  }
}
