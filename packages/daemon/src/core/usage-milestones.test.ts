import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { getTokenMilestones, markTokenMilestoneCelebrated } from "./usage-milestones.js";

function createTestDb() {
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
});
