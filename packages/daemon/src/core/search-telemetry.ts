import { performance } from "node:perf_hooks";

export type SearchQueryCategory =
  | "empty"
  | "single_cjk"
  | "short_prefix"
  | "fts_bounded"
  | "literal_fallback"
  | "multi_term";

export const SEARCH_QUERY_CATEGORIES: readonly SearchQueryCategory[] = [
  "empty",
  "single_cjk",
  "short_prefix",
  "fts_bounded",
  "literal_fallback",
  "multi_term",
] as const;

export const DEFAULT_SEARCH_SLOW_THRESHOLD_MS = 200;
export const DEFAULT_SEARCH_TELEMETRY_WINDOW = 200;
export const DEFAULT_CATEGORY_WINDOW = 100;

export interface SearchTelemetryInput {
  durationMs: number;
  syncMs: number;
  syncIndexed: number;
  queryLength: number;
  termCount: number;
  hasWhitespace: boolean;
  hasSingleCjk: boolean;
  hitCount: number;
  hasMore: boolean;
  paginated: boolean;
  ftsBoundaryAttempted: boolean;
  usedFtsBoundary: boolean;
  ftsBoundaryError: boolean;
  usedMultiTermFallback: boolean;
  includeArchived: boolean;
  hasChannelFilter: boolean;
  hasProjectFilter: boolean;
}

/**
 * Strictly non-content metadata recorded per search request.
 * Never add query text, message content, snippets, channel/project IDs, or pagination cursors.
 */
export interface SearchTelemetryRecord {
  at: string;
  durationMs: number;
  syncMs: number;
  syncIndexed: number;
  category: SearchQueryCategory;
  queryLength: number;
  termCount: number;
  hitCount: number;
  hasMore: boolean;
  paginated: boolean;
  ftsBoundaryAttempted: boolean;
  usedFtsBoundary: boolean;
  ftsBoundaryError: boolean;
  usedMultiTermFallback: boolean;
  includeArchived: boolean;
  hasChannelFilter: boolean;
  hasProjectFilter: boolean;
  slow: boolean;
}

export interface SearchLatencySummary {
  count: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface SearchCategoryStats {
  total: number;
  slow: number;
  zeroHits: number;
  ftsBoundaryHits: number;
  latencyMs: SearchLatencySummary;
}

export interface SearchStatsIndexInfo {
  messageCount: number | null;
  ftsVersion: string;
  lastIndexedRowid: number;
}

export interface SearchTelemetrySnapshot {
  windowSize: number;
  categoryWindowSize: number;
  slowThresholdMs: number;
  startedAt: string;
  uptimeMs: number;
  totalQueries: number;
  slowQueries: number;
  consecutiveSlowQueries: number;
  maxConsecutiveSlowQueries: number;
  ftsBoundaryHits: number;
  ftsBoundaryErrors: number;
  paginatedQueries: number;
  multiTermFallbackQueries: number;
  zeroHitQueries: number;
  latencyMs: SearchLatencySummary;
  byCategory: Record<SearchQueryCategory, SearchCategoryStats>;
  recent: SearchTelemetryRecord[];
}

export interface SearchStatsResponse extends SearchTelemetrySnapshot {
  index: SearchStatsIndexInfo;
}

export interface SearchTelemetryOptions {
  windowSize?: number;
  categoryWindowSize?: number;
  slowThresholdMs?: number;
  now?: () => number;
  onSlowQuery?: (record: SearchTelemetryRecord, thresholdMs: number) => void;
}

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 100) / 100;
}

export function resolveSlowQueryThresholdMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  const raw = process.env.HAOAGENT_SEARCH_SLOW_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_SEARCH_SLOW_THRESHOLD_MS;
}

export function classifySearchQuery(input: {
  queryLength: number;
  hasWhitespace: boolean;
  hasSingleCjk: boolean;
  usedFtsBoundary: boolean;
}): SearchQueryCategory {
  if (input.queryLength <= 0) return "empty";
  if (input.hasWhitespace) return "multi_term";
  if (input.hasSingleCjk) return "single_cjk";
  if (input.usedFtsBoundary) return "fts_bounded";
  if (input.queryLength <= 3) return "short_prefix";
  return "literal_fallback";
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return roundMs(sorted[idx]);
}

function summarizeLatencies(samples: number[]): SearchLatencySummary {
  if (samples.length === 0) {
    return { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  return {
    count: sorted.length,
    avg: roundMs(sum / sorted.length),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: roundMs(sorted[sorted.length - 1]),
  };
}

function defaultSlowQueryLogger(record: SearchTelemetryRecord, thresholdMs: number): void {
  console.warn(
    `[search-perf] slow_query ${JSON.stringify({
      durationMs: record.durationMs,
      syncMs: record.syncMs,
      syncIndexed: record.syncIndexed,
      thresholdMs,
      category: record.category,
      queryLength: record.queryLength,
      termCount: record.termCount,
      hitCount: record.hitCount,
      hasMore: record.hasMore,
      paginated: record.paginated,
      ftsBoundaryAttempted: record.ftsBoundaryAttempted,
      usedFtsBoundary: record.usedFtsBoundary,
      ftsBoundaryError: record.ftsBoundaryError,
      usedMultiTermFallback: record.usedMultiTermFallback,
      includeArchived: record.includeArchived,
      hasChannelFilter: record.hasChannelFilter,
      hasProjectFilter: record.hasProjectFilter,
    })}`
  );
}

class RingBuffer<T> {
  private readonly items: T[] = [];
  private head = 0;

  constructor(private readonly capacity: number) {}

  push(item: T): void {
    if (this.capacity <= 0) return;
    if (this.items.length < this.capacity) {
      this.items.push(item);
      return;
    }
    this.items[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
  }

  values(): T[] {
    if (this.items.length < this.capacity) return this.items.slice();
    return [...this.items.slice(this.head), ...this.items.slice(0, this.head)];
  }

  recent(limit: number): T[] {
    const safeLimit = Math.max(0, Math.min(limit, this.items.length));
    if (safeLimit === 0) return [];
    const ordered = this.values();
    return ordered.slice(ordered.length - safeLimit).reverse();
  }

  clear(): void {
    this.items.length = 0;
    this.head = 0;
  }
}

interface CategoryCounter {
  total: number;
  slow: number;
  zeroHits: number;
  ftsBoundaryHits: number;
  durations: RingBuffer<number>;
}

/**
 * Lightweight, privacy-safe, in-memory telemetry collector for sidebar message search.
 * Tracks rolling latency percentiles, category breakdowns, and slow-query warnings
 * without storing or logging query text or message contents.
 */
export class SearchTelemetry {
  readonly windowSize: number;
  readonly categoryWindowSize: number;
  readonly slowThresholdMs: number;
  private readonly startedAtMs: number;
  private readonly startedAt: string;
  private readonly now: () => number;
  private readonly onSlowQuery: (record: SearchTelemetryRecord, thresholdMs: number) => void;
  private readonly recentRecords: RingBuffer<SearchTelemetryRecord>;
  private readonly durations: RingBuffer<number>;
  private readonly categories: Record<SearchQueryCategory, CategoryCounter>;

  private totalQueries = 0;
  private slowQueries = 0;
  private consecutiveSlowQueries = 0;
  private maxConsecutiveSlowQueries = 0;
  private ftsBoundaryHits = 0;
  private ftsBoundaryErrors = 0;
  private paginatedQueries = 0;
  private multiTermFallbackQueries = 0;
  private zeroHitQueries = 0;

  constructor(options: SearchTelemetryOptions = {}) {
    this.windowSize = Math.max(10, Math.min(2000, Math.floor(options.windowSize ?? DEFAULT_SEARCH_TELEMETRY_WINDOW)));
    this.categoryWindowSize = Math.max(
      10,
      Math.min(500, Math.floor(options.categoryWindowSize ?? DEFAULT_CATEGORY_WINDOW))
    );
    this.slowThresholdMs = resolveSlowQueryThresholdMs(options.slowThresholdMs);
    this.now = options.now ?? (() => Date.now());
    this.onSlowQuery = options.onSlowQuery ?? defaultSlowQueryLogger;
    this.startedAtMs = this.now();
    this.startedAt = new Date(this.startedAtMs).toISOString();
    this.recentRecords = new RingBuffer<SearchTelemetryRecord>(this.windowSize);
    this.durations = new RingBuffer<number>(this.windowSize);
    this.categories = {
      empty: this.createCounter(),
      single_cjk: this.createCounter(),
      short_prefix: this.createCounter(),
      fts_bounded: this.createCounter(),
      literal_fallback: this.createCounter(),
      multi_term: this.createCounter(),
    };
  }

  private createCounter(): CategoryCounter {
    return {
      total: 0,
      slow: 0,
      zeroHits: 0,
      ftsBoundaryHits: 0,
      durations: new RingBuffer<number>(this.categoryWindowSize),
    };
  }

  startTimer(): number {
    return performance.now();
  }

  elapsedMs(start: number): number {
    return Math.max(0, performance.now() - start);
  }

  record(input: SearchTelemetryInput): SearchTelemetryRecord {
    const durationMs = roundMs(input.durationMs);
    const syncMs = roundMs(input.syncMs);
    const category = classifySearchQuery({
      queryLength: input.queryLength,
      hasWhitespace: input.hasWhitespace,
      hasSingleCjk: input.hasSingleCjk,
      usedFtsBoundary: input.usedFtsBoundary,
    });
    const slow = durationMs > this.slowThresholdMs;
    const record: SearchTelemetryRecord = {
      at: new Date(this.now()).toISOString(),
      durationMs,
      syncMs,
      syncIndexed: Math.max(0, Math.floor(input.syncIndexed)),
      category,
      queryLength: Math.max(0, Math.floor(input.queryLength)),
      termCount: Math.max(0, Math.floor(input.termCount)),
      hitCount: Math.max(0, Math.floor(input.hitCount)),
      hasMore: Boolean(input.hasMore),
      paginated: Boolean(input.paginated),
      ftsBoundaryAttempted: Boolean(input.ftsBoundaryAttempted),
      usedFtsBoundary: Boolean(input.usedFtsBoundary),
      ftsBoundaryError: Boolean(input.ftsBoundaryError),
      usedMultiTermFallback: Boolean(input.usedMultiTermFallback),
      includeArchived: Boolean(input.includeArchived),
      hasChannelFilter: Boolean(input.hasChannelFilter),
      hasProjectFilter: Boolean(input.hasProjectFilter),
      slow,
    };

    this.totalQueries++;
    this.durations.push(durationMs);
    this.recentRecords.push(record);

    if (slow) {
      this.slowQueries++;
      this.consecutiveSlowQueries++;
      if (this.consecutiveSlowQueries > this.maxConsecutiveSlowQueries) {
        this.maxConsecutiveSlowQueries = this.consecutiveSlowQueries;
      }
    } else {
      this.consecutiveSlowQueries = 0;
    }

    if (record.usedFtsBoundary) this.ftsBoundaryHits++;
    if (record.ftsBoundaryError) this.ftsBoundaryErrors++;
    if (record.paginated) this.paginatedQueries++;
    if (record.usedMultiTermFallback) this.multiTermFallbackQueries++;
    if (record.hitCount === 0 && category !== "empty") this.zeroHitQueries++;

    const counter = this.categories[category];
    counter.total++;
    if (slow) counter.slow++;
    if (record.hitCount === 0) counter.zeroHits++;
    if (record.usedFtsBoundary) counter.ftsBoundaryHits++;
    counter.durations.push(durationMs);

    if (slow) {
      try {
        this.onSlowQuery(record, this.slowThresholdMs);
      } catch {
        // Telemetry logging must never break search.
      }
    }

    return record;
  }

  snapshot(options?: { recentLimit?: number }): SearchTelemetrySnapshot {
    const rawLimit = options?.recentLimit ?? 20;
    const recentLimit = Number.isFinite(rawLimit)
      ? Math.max(0, Math.min(this.windowSize, Math.floor(rawLimit)))
      : 20;

    const byCategory = {} as Record<SearchQueryCategory, SearchCategoryStats>;
    for (const key of SEARCH_QUERY_CATEGORIES) {
      const counter = this.categories[key];
      byCategory[key] = {
        total: counter.total,
        slow: counter.slow,
        zeroHits: counter.zeroHits,
        ftsBoundaryHits: counter.ftsBoundaryHits,
        latencyMs: summarizeLatencies(counter.durations.values()),
      };
    }

    return {
      windowSize: this.windowSize,
      categoryWindowSize: this.categoryWindowSize,
      slowThresholdMs: this.slowThresholdMs,
      startedAt: this.startedAt,
      uptimeMs: Math.max(0, this.now() - this.startedAtMs),
      totalQueries: this.totalQueries,
      slowQueries: this.slowQueries,
      consecutiveSlowQueries: this.consecutiveSlowQueries,
      maxConsecutiveSlowQueries: this.maxConsecutiveSlowQueries,
      ftsBoundaryHits: this.ftsBoundaryHits,
      ftsBoundaryErrors: this.ftsBoundaryErrors,
      paginatedQueries: this.paginatedQueries,
      multiTermFallbackQueries: this.multiTermFallbackQueries,
      zeroHitQueries: this.zeroHitQueries,
      latencyMs: summarizeLatencies(this.durations.values()),
      byCategory,
      recent: this.recentRecords.recent(recentLimit),
    };
  }

  reset(): void {
    this.totalQueries = 0;
    this.slowQueries = 0;
    this.consecutiveSlowQueries = 0;
    this.maxConsecutiveSlowQueries = 0;
    this.ftsBoundaryHits = 0;
    this.ftsBoundaryErrors = 0;
    this.paginatedQueries = 0;
    this.multiTermFallbackQueries = 0;
    this.zeroHitQueries = 0;
    this.durations.clear();
    this.recentRecords.clear();
    for (const key of SEARCH_QUERY_CATEGORIES) {
      const c = this.categories[key];
      c.total = 0;
      c.slow = 0;
      c.zeroHits = 0;
      c.ftsBoundaryHits = 0;
      c.durations.clear();
    }
  }
}
