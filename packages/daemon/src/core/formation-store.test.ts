import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FormationDraftRecordSchema, FormationMemberRecordSchema } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { FormationStore, parseReviewerVerdict } from "./formation-store.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeStore() {
  const db = openDaemonDatabase(":memory:");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bots (id, name, role, persona_path, memory_path, is_master, runtime_type, created_at, updated_at)
     VALUES ('bot_m', 'Master', 'm', '', '', 1, 'claude-sdk', ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, type, name, master_bot_id, created_at, updated_at)
     VALUES ('ch_1', 'group', 'G', 'bot_m', ?, ?)`
  ).run(now, now);
  return { db, store: new FormationStore(db) };
}

describe("formation schema migrations", () => {
  it("creates formations/formation_members and adds formation_id columns idempotently on reopen", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-fmt-db-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "hao.db");
    const db1 = openDaemonDatabase(dbPath);
    db1.close();

    // Simulate legacy DB by dropping columns and legacy child_id cascade on subsession_tasks.
    const legacy = openDaemonDatabase(dbPath);
    try {
      legacy.exec(`PRAGMA foreign_keys = OFF;`);
      legacy.exec(`
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_1', 'group', 'G', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_child', 'dm', 'C', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        DROP TRIGGER IF EXISTS prune_deleted_child_tasks;
        DROP INDEX IF EXISTS idx_dispatch_formation;
        DROP INDEX IF EXISTS idx_subtask_formation;
        ALTER TABLE bot_dispatches DROP COLUMN formation_id;
        CREATE TABLE subsession_legacy (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          child_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'running',
          delivery TEXT NOT NULL,
          batch_id TEXT,
          wake_trace_id TEXT,
          result TEXT NOT NULL DEFAULT '',
          activity TEXT NOT NULL DEFAULT 'legacy',
          created_at TEXT,
          report_recorded INTEGER NOT NULL DEFAULT 0,
          formation_id TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT INTO subsession_legacy (id, parent_id, child_id, title, delivery, batch_id, created_at, updated_at, formation_id)
          VALUES ('task_keep', 'ch_1', 'ch_child', 't', 'pending', 'b1', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 'fmt_old');
        DROP TABLE subsession_tasks;
        ALTER TABLE subsession_legacy RENAME TO subsession_tasks;
      `);
      legacy.exec(`PRAGMA foreign_keys = ON;`);
    } finally {
      legacy.close();
    }

    const db2 = openDaemonDatabase(dbPath);
    const dCols = db2.prepare("PRAGMA table_info(bot_dispatches)").all() as Array<{ name: string }>;
    const sCols = db2.prepare("PRAGMA table_info(subsession_tasks)").all() as Array<{ name: string }>;
    expect(dCols.some((c) => c.name === "formation_id")).toBe(true);
    expect(sCols.some((c) => c.name === "formation_id")).toBe(true);
    const kept = db2.prepare("SELECT formation_id FROM subsession_tasks WHERE id = 'task_keep'").get() as { formation_id?: string };
    expect(kept.formation_id).toBe("fmt_old");

    // Reopen a second time to verify idempotency (no duplicate columns or errors).
    db2.close();
    const db3 = openDaemonDatabase(dbPath);
    expect(db3.prepare("PRAGMA table_info(bot_dispatches)").all().filter((c) => (c as { name: string }).name === "formation_id")).toHaveLength(1);
    db3.close();
  });

  it("adds formation_id to existing non-cascade subsession_tasks before creating idx_subtask_formation", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-fmt-legacy-subtask-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "hao.db");
    const db1 = openDaemonDatabase(dbPath);
    try {
      db1.exec(`
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_1', 'group', 'G', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_child', 'dm', 'C', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        INSERT INTO subsession_tasks (id, parent_id, child_id, title, delivery, batch_id, created_at, updated_at)
          VALUES ('task_pre_formation', 'ch_1', 'ch_child', 't', 'pending', 'b1', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
        DROP INDEX IF EXISTS idx_subtask_formation;
        ALTER TABLE subsession_tasks DROP COLUMN formation_id;
      `);
    } finally {
      db1.close();
    }

    const db2 = openDaemonDatabase(dbPath);
    try {
      const sCols = db2.prepare("PRAGMA table_info(subsession_tasks)").all() as Array<{ name: string }>;
      expect(sCols.some((c) => c.name === "formation_id")).toBe(true);
      const indexes = db2.prepare("PRAGMA index_list(subsession_tasks)").all() as Array<{ name: string }>;
      expect(indexes.some((idx) => idx.name === "idx_subtask_formation")).toBe(true);
      const kept = db2.prepare("SELECT id, formation_id FROM subsession_tasks WHERE id = 'task_pre_formation'").get() as {
        id: string;
        formation_id: string | null;
      };
      expect(kept).toEqual({ id: "task_pre_formation", formation_id: null });
    } finally {
      db2.close();
    }

    const db3 = openDaemonDatabase(dbPath);
    try {
      expect(db3.prepare("PRAGMA table_info(subsession_tasks)").all().filter((c) => (c as { name: string }).name === "formation_id")).toHaveLength(1);
    } finally {
      db3.close();
    }
  });

  it("migrates legacy cascade subsession_tasks that lack formation_id", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-fmt-legacy-cascade-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "hao.db");
    const db1 = openDaemonDatabase(dbPath);
    try {
      db1.exec(`PRAGMA foreign_keys = OFF;`);
      db1.exec(`
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_1', 'group', 'G', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        INSERT INTO channels (id, type, name, created_at, updated_at)
          VALUES ('ch_child', 'dm', 'C', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z')
          ON CONFLICT(id) DO NOTHING;
        DROP TRIGGER IF EXISTS prune_deleted_child_tasks;
        DROP INDEX IF EXISTS idx_subtask_formation;
        CREATE TABLE subsession_legacy_no_fmt (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          child_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'running',
          delivery TEXT NOT NULL,
          batch_id TEXT,
          wake_trace_id TEXT,
          result TEXT NOT NULL DEFAULT '',
          activity TEXT NOT NULL DEFAULT 'legacy',
          created_at TEXT,
          report_recorded INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        INSERT INTO subsession_legacy_no_fmt (id, parent_id, child_id, title, delivery, batch_id, created_at, updated_at)
          VALUES ('task_old_cascade', 'ch_1', 'ch_child', 't', 'pending', 'b1', '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
        DROP TABLE subsession_tasks;
        ALTER TABLE subsession_legacy_no_fmt RENAME TO subsession_tasks;
      `);
      db1.exec(`PRAGMA foreign_keys = ON;`);
    } finally {
      db1.close();
    }

    const db2 = openDaemonDatabase(dbPath);
    try {
      const sCols = db2.prepare("PRAGMA table_info(subsession_tasks)").all() as Array<{ name: string }>;
      expect(sCols.some((c) => c.name === "formation_id")).toBe(true);
      const indexes = db2.prepare("PRAGMA index_list(subsession_tasks)").all() as Array<{ name: string }>;
      expect(indexes.some((idx) => idx.name === "idx_subtask_formation")).toBe(true);
      const fks = db2.prepare("PRAGMA foreign_key_list(subsession_tasks)").all() as Array<{ from: string }>;
      expect(fks.some((fk) => fk.from === "child_id")).toBe(false);
      const kept = db2.prepare("SELECT id, formation_id FROM subsession_tasks WHERE id = 'task_old_cascade'").get() as {
        id: string;
        formation_id: string | null;
      };
      expect(kept).toEqual({ id: "task_old_cascade", formation_id: null });
    } finally {
      db2.close();
    }
  });
});

describe("FormationStore", () => {
  it("persists zod-valid records and finds active formation per channel", () => {
    const { store } = makeStore();
    const f = store.createFormation({ channelId: "ch_1", template: "pincer", createdByBotId: "bot_m", goal: "ship it" });
    expect(FormationDraftRecordSchema.safeParse(f).success).toBe(true);
    expect(store.findActiveForChannel("ch_1")?.id).toBe(f.id);

    const m = store.insertMember({
      formationId: f.id,
      role: "implementer",
      step: 1,
      botId: "b1",
      dispatchType: "send_to_bot",
      dispatchId: "dsp_1",
      targetChannelId: "ch_exec_1",
      runtimeType: "claude-sdk",
      model: "glm-5.3-flash",
      modelFamily: "glm-<v>-flash",
      workspaceRoot: "D:\\repo\\wt1",
      expectedWrite: true,
    });
    expect(FormationMemberRecordSchema.safeParse(m).success).toBe(true);

    // Backfill bot_dispatches.formation_id
    const { db } = makeStore();
    void db;

    store.settleByDispatch("dsp_1", "completed", "all good");
    // Idempotent: second settle does not overwrite
    store.settleByDispatch("dsp_1", "cancelled", "should not overwrite");
    const after = store.getMember(m.id)!;
    expect(after.status).toBe("completed");
    expect(after.summary).toBe("all good");

    store.closeFormation(f.id, "completed", { mergeRef: "abc123" });
    expect(store.findActiveForChannel("ch_1")).toBeUndefined();
    expect(store.getFormation(f.id)?.closedAt).not.toBe("");
  });

  it("guards optimistic version updates and increments version on status transitions", () => {
    const { store } = makeStore();
    const f = store.createFormation({ channelId: "ch_1", template: "pincer", createdByBotId: "bot_m" });
    const v1 = f.version;
    expect(store.updateFormationIfVersion(f.id, v1 + 99, { status: "needs_you" })).toBeUndefined();
    const updated = store.updateFormationIfVersion(f.id, v1, { status: "reviewing" });
    expect(updated?.status).toBe("reviewing");
    expect(updated?.version).toBe(v1 + 1);
  });

  it("recomputes pincer/reviewing/merging/needs_you without auto-completing", () => {
    const { store } = makeStore();
    const f = store.createFormation({ channelId: "ch_1", template: "pincer", createdByBotId: "bot_m" });
    const m1 = store.insertMember({
      formationId: f.id, role: "implementer", step: 1, botId: "b1", dispatchType: "send_to_bot",
      dispatchId: "d1", runtimeType: "claude-sdk", model: "glm-5.3", expectedWrite: true,
    });
    store.insertMember({
      formationId: f.id, role: "implementer", step: 1, botId: "b2", dispatchType: "send_to_bot",
      dispatchId: "d2", runtimeType: "claude-sdk", model: "glm-5.3", expectedWrite: true,
    });
    expect(store.recomputeFormationStatus(f.id)).toBe("active");

    store.settleByDispatch("d1", "completed", "done1");
    expect(store.getFormation(f.id)?.status).toBe("active");
    store.settleByDispatch("d2", "completed", "done2");
    // implementers all completed, waiting for reviewer dispatch
    expect(store.getFormation(f.id)?.status).toBe("active");

    const rev = store.insertMember({
      formationId: f.id, role: "reviewer", step: 1, botId: "r1", dispatchType: "send_to_bot",
      dispatchId: "d3", runtimeType: "codex-app", model: "gpt-6.3-astra", expectedWrite: false,
    });
    expect(store.getFormation(f.id)?.status).toBe("reviewing");
    store.settleByDispatch("d3", "completed", "verdict: passed\nLooks solid.");
    expect(store.getMember(rev.id)?.verdict).toBe("passed");
    expect(store.getFormation(f.id)?.status).toBe("merging");
    void m1;
  });

  it("requires an explicit unambiguous verdict line", () => {
    expect(parseReviewerVerdict("verdict: needs_changes\nfix tests")).toBe("needs_changes");
    expect(parseReviewerVerdict("审查结论：通过")).toBe("passed");
    expect(parseReviewerVerdict("winner: fmm_12345")).toBeUndefined();
    expect(parseReviewerVerdict("Overall looks fine to me.")).toBeUndefined();
    expect(parseReviewerVerdict("verdict: passed\nverdict: needs_changes")).toBeUndefined();
    expect(parseReviewerVerdict("Do not submit verdict: passed")).toBeUndefined();
  });
});
