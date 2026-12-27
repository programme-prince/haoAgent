import { DatabaseSync } from "node:sqlite";
import { formatRuntimePlatformLabel } from "@haoagent/shared";
import { describe, expect, it } from "vitest";
import { getTokenMilestones, markTokenMilestoneCelebrated } from "./usage-milestones.js";

function createTestDb(withExternal = false) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE token_usage (
      message_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      model TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cached INTEGER,
      at TEXT NOT NULL,
      PRIMARY KEY (message_id, event_key)
    );
  `);
  if (withExternal) {
    db.exec(`
      CREATE TABLE usage_external (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        project_key TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cached INTEGER,
        cache_write INTEGER,
        reported_cost_usd REAL,
        at TEXT NOT NULL,
        day TEXT,
        event_key TEXT NOT NULL,
        meta TEXT,
        UNIQUE(source, session_id, event_key)
      );
    `);
  }
  return db;
}

describe("usage milestones", () => {
  it("returns empty locked milestones when no token usage exists", () => {
    const db = createTestDb();
    try {
      const res = getTokenMilestones(db);
      expect(res.totalTokens).toBe(0);
      expect(res.recentDailyAverage).toBe(0);
      expect(res.platforms).toEqual([]);
      expect(res.highestUnlockedId).toBeNull();
      expect(res.celebratedId).toBeNull();
      expect(res.milestones.every((m) => !m.unlocked && m.achievedAt === null)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("aggregates tokens across platforms and resolves exact achievedAt timestamps", () => {
    const db = createTestDb();
    try {
      const insert = db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES (?, ?, 'ch1', 'b1', ?, 'm1', ?, ?, NULL, ?)`
      );
      insert.run("m1", "e1", "claude-sdk", 600_000, 100_000, "2026-01-10T08:00:00.000Z");
      insert.run("m2", "e1", "codex-app", 400_000, 100_000, "2026-02-14T10:00:00.000Z"); // crosses 1M
      insert.run("m3", "e1", "opencode", 8_000_000, 1_500_000, "2026-05-01T12:00:00.000Z"); // crosses 10M

      const res = getTokenMilestones(db);
      expect(res.totalTokens).toBe(10_700_000);
      expect(res.highestUnlockedId).toBe("10m");
      expect(res.platforms.map((p) => [p.runtime, p.label, p.tokens])).toEqual([
        ["opencode", "OpenCode", 9_500_000],
        ["claude-sdk", "Claude", 700_000],
        ["codex-app", "Codex", 500_000],
      ]);

      const byId = Object.fromEntries(res.milestones.map((m) => [m.id, m]));
      expect(byId["1m"]).toMatchObject({ unlocked: true, achievedAt: "2026-02-14T10:00:00.000Z" });
      expect(byId["10m"]).toMatchObject({ unlocked: true, achievedAt: "2026-05-01T12:00:00.000Z" });
      expect(byId["100m"]).toMatchObject({ unlocked: false, achievedAt: null });
    } finally {
      db.close();
    }
  });

  it("steps 5亿 milestones from 10亿 upward and continues past 100亿", () => {
    const db = createTestDb();
    try {
      const insert = db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES (?, 'e1', 'ch1', 'b1', 'dsh', 'm1', ?, ?, NULL, ?)`
      );
      insert.run("m1", 2_000_000_000, 600_000_000, "2026-03-01T10:00:00.000Z"); // 26亿
      const res = getTokenMilestones(db);
      const ids = res.milestones.map((m) => m.id);
      expect(ids).toEqual(expect.arrayContaining(["10m", "100m", "1b", "15y", "20y", "25y", "30y"]));
      expect(ids).not.toContain("10b");
      expect(ids.indexOf("15y")).toBe(ids.indexOf("1b") + 1);
      expect(res.highestUnlockedId).toBe("25y");
      const byId = Object.fromEntries(res.milestones.map((m) => [m.id, m]));
      expect(byId["15y"]).toMatchObject({ threshold: 1_500_000_000, unlocked: true, achievedAt: "2026-03-01T10:00:00.000Z" });
      expect(byId["30y"]).toMatchObject({ threshold: 3_000_000_000, unlocked: false, achievedAt: null });

      // Beyond 100亿 the ladder continues in 5亿 steps (105亿, 110亿 …) instead of stopping at 100亿.
      const far = createTestDb();
      try {
        const farInsert = far.prepare(
          `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
           VALUES (?, 'e1', 'ch1', 'b1', 'dsh', 'm1', ?, ?, NULL, ?)`
        );
        farInsert.run("m1", 10_600_000_000, 600_000_000, "2026-03-01T10:00:00.000Z"); // 112亿
        const farRes = getTokenMilestones(far);
        const farIds = farRes.milestones.map((m) => m.id);
        expect(farIds).toEqual(expect.arrayContaining(["95y", "10b", "105y", "110y", "115y"]));
        expect(farRes.highestUnlockedId).toBe("110y");
      } finally {
        far.close();
      }
    } finally {
      db.close();
    }
  });

  it("persists celebratedId monotonically without downgrading", () => {
    const db = createTestDb();
    try {
      expect(markTokenMilestoneCelebrated(db, "10m")).toBe("10m");
      expect(getTokenMilestones(db).celebratedId).toBe("10m");

      // Should not downgrade back to 1m
      expect(markTokenMilestoneCelebrated(db, "1m")).toBe("10m");
      expect(getTokenMilestones(db).celebratedId).toBe("10m");

      // Can advance forward
      expect(markTokenMilestoneCelebrated(db, "100m")).toBe("100m");
      expect(getTokenMilestones(db).celebratedId).toBe("100m");

      // Stepped milestones advance monotonically too, and never downgrade to an earlier tier
      expect(markTokenMilestoneCelebrated(db, "15y")).toBe("15y");
      expect(markTokenMilestoneCelebrated(db, "10b")).toBe("10b");
      expect(markTokenMilestoneCelebrated(db, "95y")).toBe("10b");
      expect(markTokenMilestoneCelebrated(db, "105y")).toBe("105y");
    } finally {
      db.close();
    }
  });

  it("estimates recentDailyAverage from rolling 14-day token usage", () => {
    const db = createTestDb();
    try {
      const insert = db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES (?, ?, 'ch1', 'b1', 'claude-sdk', 'm1', ?, ?, NULL, ?)`
      );
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const nowIso = new Date().toISOString();
      insert.run("r1", "e1", 1_500_000, 500_000, twoDaysAgo);
      insert.run("r2", "e1", 1_500_000, 500_000, nowIso);

      const res = getTokenMilestones(db);
      expect(res.recentDailyAverage).toBeGreaterThan(1_500_000);
      expect(res.recentDailyAverage).toBeLessThanOrEqual(2_500_000);
    } finally {
      db.close();
    }
  });

  it("maps external source keys via formatRuntimePlatformLabel", () => {
    expect(formatRuntimePlatformLabel("claude")).toBe("Claude");
    expect(formatRuntimePlatformLabel("claude-sdk")).toBe("Claude");
    expect(formatRuntimePlatformLabel("codex")).toBe("Codex");
    expect(formatRuntimePlatformLabel("codex-app")).toBe("Codex");
    expect(formatRuntimePlatformLabel("opencode")).toBe("OpenCode");
    expect(formatRuntimePlatformLabel("dsh")).toBe("DeepSeek Harness");
    expect(formatRuntimePlatformLabel("antigravity")).toBe("Antigravity");
  });

  it("merges usage_external into totals, platforms, achievedAt timeline, and recentDailyAverage", () => {
    const db = createTestDb(true);
    try {
      const insertInt = db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES (?, ?, 'ch1', 'b1', ?, 'm1', ?, ?, NULL, ?)`
      );
      const insertExt = db.prepare(
        `INSERT INTO usage_external (source, session_id, cwd, project_key, model, input, output, cached, cache_write, reported_cost_usd, at, day, event_key, meta)
         VALUES (?, ?, '', '', 'm-ext', ?, ?, NULL, 0, NULL, ?, ?, ?, NULL)`
      );

      // Internal claude-sdk + external claude should merge under Claude
      insertInt.run("m1", "e1", "claude-sdk", 500_000, 100_000, "2026-01-10T08:00:00.000Z"); // 600k
      insertExt.run("claude", "ext-c1", 400_000, 100_000, "2026-01-15T09:00:00.000Z", null, "k1"); // +500k => 1.1M (crosses 1m)
      // External codex and internal codex-app should merge under Codex
      insertExt.run("codex", "ext-x1", 8_000_000, 1_000_000, "2026-02-01T10:00:00.000Z", null, "k2"); // +9M => 10.1M (crosses 10m)
      insertInt.run("m2", "e1", "codex-app", 1_000_000, 500_000, "2026-02-01T10:00:00.000Z"); // +1.5M => 11.6M
      // DSH daily aggregate row
      const oneDayAgo = new Date(Date.now() - 86_400_000).toISOString();
      insertExt.run("dsh", "dsh:daily", 80_000_000, 10_000_000, oneDayAgo, oneDayAgo.slice(0, 10), "dsh-k1"); // +90M => 101.6M (crosses 100m)

      const res = getTokenMilestones(db);
      expect(res.totalInput).toBe(89_900_000);
      expect(res.totalOutput).toBe(11_700_000);
      expect(res.totalTokens).toBe(101_600_000);
      expect(res.highestUnlockedId).toBe("100m");
      expect(res.platforms.map((p) => [p.runtime, p.label, p.tokens])).toEqual([
        ["dsh", "DeepSeek Harness", 90_000_000],
        ["codex-app", "Codex", 10_500_000],
        ["claude-sdk", "Claude", 1_100_000],
      ]);

      const byId = Object.fromEntries(res.milestones.map((m) => [m.id, m]));
      expect(byId["1m"]).toMatchObject({ unlocked: true, achievedAt: "2026-01-15T09:00:00.000Z" });
      expect(byId["10m"]).toMatchObject({ unlocked: true, achievedAt: "2026-02-01T10:00:00.000Z" });
      expect(byId["100m"]).toMatchObject({ unlocked: true, achievedAt: oneDayAgo });
      expect(res.recentDailyAverage).toBeGreaterThanOrEqual(80_000_000);
      expect(res.recentDailyAverage).toBeLessThanOrEqual(95_000_000);
    } finally {
      db.close();
    }
  });

  it("handles multi-tier jump when external usage pushes total past 100亿 (10b / 105y)", () => {
    const db = createTestDb(true);
    try {
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES ('m1', 'e1', 'ch1', 'b1', 'claude-sdk', 'm1', 3_000_000_000, 995_000_000, NULL, '2026-03-01T10:00:00.000Z')`
      ).run();
      markTokenMilestoneCelebrated(db, "35y");

      db.prepare(
        `INSERT INTO usage_external (source, session_id, cwd, project_key, model, input, output, cached, cache_write, reported_cost_usd, at, day, event_key, meta)
         VALUES ('dsh', 'dsh:daily', '', '', 'deepseek', 5_500_000_000, 505_000_000, NULL, 0, NULL, '2026-03-05T12:00:00.000Z', '2026-03-05', 'k1', 'fold')`
      ).run();

      const res = getTokenMilestones(db);
      expect(res.totalTokens).toBe(10_000_000_000);
      expect(res.highestUnlockedId).toBe("10b");
      expect(res.celebratedId).toBe("35y");
      const byId = Object.fromEntries(res.milestones.map((m) => [m.id, m]));
      expect(byId["10b"]).toMatchObject({ unlocked: true, achievedAt: "2026-03-05T12:00:00.000Z" });

      expect(markTokenMilestoneCelebrated(db, "10b")).toBe("10b");
      expect(getTokenMilestones(db).celebratedId).toBe("10b");
      expect(markTokenMilestoneCelebrated(db, "35y")).toBe("10b");
    } finally {
      db.close();
    }
  });

  it("handles jump from 40亿 (40y) to 108.9亿 (105y) monotonically", () => {
    const db = createTestDb(true);
    try {
      db.prepare(
        `INSERT INTO token_usage (message_id, event_key, channel_id, bot_id, runtime, model, input, output, cached, at)
         VALUES ('m1', 'e1', 'ch1', 'b1', 'claude-sdk', 'm1', 3_200_000_000, 800_000_000, NULL, '2026-03-01T10:00:00.000Z')`
      ).run();
      markTokenMilestoneCelebrated(db, "40y");

      db.prepare(
        `INSERT INTO usage_external (source, session_id, cwd, project_key, model, input, output, cached, cache_write, reported_cost_usd, at, day, event_key, meta)
         VALUES ('dsh', 'dsh:daily', '', '', 'deepseek', 6_000_000_000, 890_000_000, NULL, 0, NULL, '2026-03-06T12:00:00.000Z', '2026-03-06', 'k1', 'fold')`
      ).run();

      const res = getTokenMilestones(db);
      expect(res.totalTokens).toBe(10_890_000_000);
      expect(res.highestUnlockedId).toBe("105y");
      expect(res.celebratedId).toBe("40y");
      const byId = Object.fromEntries(res.milestones.map((m) => [m.id, m]));
      expect(byId["10b"]).toMatchObject({ unlocked: true, achievedAt: "2026-03-06T12:00:00.000Z" });
      expect(byId["105y"]).toMatchObject({ unlocked: true, achievedAt: "2026-03-06T12:00:00.000Z" });
      expect(byId["110y"]).toMatchObject({ unlocked: false, achievedAt: null });

      expect(markTokenMilestoneCelebrated(db, "105y")).toBe("105y");
      expect(markTokenMilestoneCelebrated(db, "10b")).toBe("105y");
      expect(markTokenMilestoneCelebrated(db, "40y")).toBe("105y");
      expect(getTokenMilestones(db).celebratedId).toBe("105y");
    } finally {
      db.close();
    }
  });
});
