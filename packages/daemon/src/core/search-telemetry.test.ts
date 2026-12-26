import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { ConversationSearchIndex } from "./conversation-search.js";
import { SearchTelemetry, classifySearchQuery, type SearchTelemetryRecord } from "./search-telemetry.js";

describe("SearchTelemetry", () => {
  it("classifies query categories deterministically", () => {
    expect(classifySearchQuery({ queryLength: 0, hasWhitespace: false, hasSingleCjk: false, usedFtsBoundary: false })).toBe("empty");
    expect(classifySearchQuery({ queryLength: 1, hasWhitespace: false, hasSingleCjk: true, usedFtsBoundary: false })).toBe("single_cjk");
    expect(classifySearchQuery({ queryLength: 2, hasWhitespace: false, hasSingleCjk: false, usedFtsBoundary: false })).toBe("short_prefix");
    expect(classifySearchQuery({ queryLength: 4, hasWhitespace: false, hasSingleCjk: false, usedFtsBoundary: true })).toBe("fts_bounded");
    expect(classifySearchQuery({ queryLength: 6, hasWhitespace: false, hasSingleCjk: false, usedFtsBoundary: false })).toBe("literal_fallback");
    expect(classifySearchQuery({ queryLength: 5, hasWhitespace: true, hasSingleCjk: false, usedFtsBoundary: true })).toBe("multi_term");
  });

  it("tracks rolling window percentiles, slow queries, and consecutive slow streaks", () => {
    const slowEvents: Array<{ record: SearchTelemetryRecord; thresholdMs: number }> = [];
    const telemetry = new SearchTelemetry({
      windowSize: 10,
      slowThresholdMs: 50,
      onSlowQuery: (record, thresholdMs) => slowEvents.push({ record, thresholdMs }),
    });

    const durations = [5, 10, 15, 20, 25, 60, 70, 80, 12, 100];
    for (const d of durations) {
      telemetry.record({
        durationMs: d,
        syncMs: 0.5,
        syncIndexed: 0,
        queryLength: 4,
        termCount: 1,
        hasWhitespace: false,
        hasSingleCjk: false,
        hitCount: d === 100 ? 0 : 3,
        hasMore: false,
        paginated: false,
        ftsBoundaryAttempted: true,
        usedFtsBoundary: d < 50,
        ftsBoundaryError: false,
        usedMultiTermFallback: false,
        includeArchived: true,
        hasChannelFilter: false,
        hasProjectFilter: false,
      });
    }

    const snap = telemetry.snapshot({ recentLimit: 3 });
    expect(snap.totalQueries).toBe(10);
    expect(snap.slowQueries).toBe(4);
    expect(snap.consecutiveSlowQueries).toBe(1);
    expect(snap.maxConsecutiveSlowQueries).toBe(3);
    expect(snap.zeroHitQueries).toBe(1);
    expect(snap.ftsBoundaryHits).toBe(6);
    expect(snap.latencyMs.max).toBe(100);
    expect(snap.latencyMs.p50).toBe(20);
    expect(snap.latencyMs.p95).toBe(100);
    expect(snap.recent).toHaveLength(3);
    expect(snap.recent[0].durationMs).toBe(100);
    expect(slowEvents).toHaveLength(4);
    expect(slowEvents[0].thresholdMs).toBe(50);
  });

  it("evicts oldest entries once rolling window fills", () => {
    const telemetry = new SearchTelemetry({ windowSize: 10, slowThresholdMs: 200 });
    for (let i = 1; i <= 15; i++) {
      telemetry.record({
        durationMs: i * 10,
        syncMs: 0,
        syncIndexed: 0,
        queryLength: 3,
        termCount: 1,
        hasWhitespace: false,
        hasSingleCjk: false,
        hitCount: 1,
        hasMore: false,
        paginated: false,
        ftsBoundaryAttempted: false,
        usedFtsBoundary: false,
        ftsBoundaryError: false,
        usedMultiTermFallback: false,
        includeArchived: true,
        hasChannelFilter: false,
        hasProjectFilter: false,
      });
    }
    const snap = telemetry.snapshot({ recentLimit: 20 });
    expect(snap.totalQueries).toBe(15);
    expect(snap.latencyMs.count).toBe(10);
    expect(snap.recent).toHaveLength(10);
    expect(snap.recent[0].durationMs).toBe(150);
    expect(snap.recent[9].durationMs).toBe(60);
  });

  it("emits structured warning logs without plaintext query contents", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const telemetry = new SearchTelemetry({ slowThresholdMs: 10 });
      telemetry.record({
        durationMs: 25,
        syncMs: 1,
        syncIndexed: 0,
        queryLength: 8,
        termCount: 1,
        hasWhitespace: false,
        hasSingleCjk: false,
        hitCount: 0,
        hasMore: false,
        paginated: true,
        ftsBoundaryAttempted: false,
        usedFtsBoundary: false,
        ftsBoundaryError: false,
        usedMultiTermFallback: false,
        includeArchived: true,
        hasChannelFilter: true,
        hasProjectFilter: false,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = String(warnSpy.mock.calls[0][0]);
      expect(logged).toContain("[search-perf] slow_query");
      const jsonPart = JSON.parse(logged.replace("[search-perf] slow_query ", ""));
      expect(jsonPart).toMatchObject({
        durationMs: 25,
        thresholdMs: 10,
        category: "literal_fallback",
        queryLength: 8,
        paginated: true,
        hasChannelFilter: true,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("ConversationSearchIndex telemetry integration", () => {
  let db: ReturnType<typeof openDaemonDatabase>;
  let index: ConversationSearchIndex;
  const slowEvents: SearchTelemetryRecord[] = [];

  beforeEach(() => {
    slowEvents.length = 0;
    db = openDaemonDatabase(":memory:");
    db.exec(`INSERT INTO channels (id, type, name, created_at, updated_at)
             VALUES ('ch_secret', 'dm', 'Private', '2026-01-01', '2026-01-01')`);
    const ins = db.prepare(
      `INSERT INTO messages (id, channel_id, trace_id, sender_type, content, status, created_at, updated_at)
       VALUES (?, 'ch_secret', 'tr', 'user', ?, 'done', '2026-01-01T09:00:00.000Z', '2026-01-01T09:00:00.000Z')`
    );
    for (let i = 0; i < 40; i++) {
      ins.run(`msg_${String(i).padStart(3, "0")}`, "常见词测试内容与绝密口令ALPHA_SECRET_999");
    }
    ins.run("msg_rare", "罕见词实验内容 嗯 复旦 计算机 13911112222");
    index = new ConversationSearchIndex(db, {
      slowQueryThresholdMs: 0.0001,
      onSlowQuery: (record) => slowEvents.push(record),
    });
    index.backfillAllSync();
  });

  afterEach(() => {
    index.stop();
    db.close();
  });

  it("records categories, boundary usage, pagination, and never leaks query or content plaintext", () => {
    const empty = index.searchForUser({ query: "   " });
    expect(empty).toEqual({ hits: [], more: false });

    const bounded = index.searchForUser({ query: "常见词测试内容" });
    expect(bounded.hits).toHaveLength(30);
    expect(bounded.more).toBe(true);

    const page2 = index.searchForUser({ query: "常见词测试内容", before: bounded.hits.at(-1)!.id });
    expect(page2.hits).toHaveLength(10);
    expect(page2.more).toBe(false);

    const single = index.searchForUser({ query: "嗯" });
    expect(single.hits).toHaveLength(1);

    const shortPrefix = index.searchForUser({ query: "zz" });
    expect(shortPrefix.hits).toHaveLength(0);

    const rare = index.searchForUser({ query: "罕见词实验内容" });
    expect(rare.hits).toHaveLength(1);

    const multi = index.searchForUser({ query: "复旦 计算机", channelId: "ch_secret" });
    expect(multi.hits).toHaveLength(1);

    const stats = index.getSearchStats({ recentLimit: 20 });
    expect(stats.totalQueries).toBe(7);
    expect(stats.byCategory.empty.total).toBe(1);
    expect(stats.byCategory.fts_bounded.total).toBe(1);
    expect(stats.byCategory.fts_bounded.ftsBoundaryHits).toBe(1);
    expect(stats.byCategory.single_cjk.total).toBe(1);
    expect(stats.byCategory.short_prefix.total).toBe(1);
    expect(stats.byCategory.literal_fallback.total).toBe(2); // page2 (10 rows <= 30) + rare
    expect(stats.byCategory.multi_term.total).toBe(1);
    expect(stats.paginatedQueries).toBe(1);
    expect(stats.zeroHitQueries).toBe(1);
    expect(stats.index.messageCount).toBe(41);
    expect(stats.index.ftsVersion).toBe("v2");
    expect(slowEvents.length).toBeGreaterThan(0);

    const serialized = JSON.stringify({ stats, slowEvents });
    for (const secret of [
      "常见词测试内容",
      "罕见词实验内容",
      "ALPHA_SECRET_999",
      "13911112222",
      "ch_secret",
      "msg_010",
      "复旦",
      "计算机",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
