import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalRecord } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { NeedsYouHub } from "./needs-you-hub.js";

function createTestDb(): DatabaseSync {
  const db = openDaemonDatabase(":memory:");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bots (id, name, avatar, role, persona_path, memory_path, runtime_type, enabled, created_at, updated_at)
     VALUES ('maomao', 'Maomao', '', 'worker', '', '', 'claude-sdk', 1, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, name, type, master_bot_id, parent_session_id, created_at, updated_at)
     VALUES ('ch_main', 'Main', 'dm', 'maomao', NULL, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, name, type, master_bot_id, parent_session_id, created_at, updated_at)
     VALUES ('ch_sub_1', 'Sub 1', 'dm', 'maomao', 'ch_main', ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, name, type, master_bot_id, parent_session_id, created_at, updated_at)
     VALUES ('ch_other', 'Other', 'dm', 'maomao', NULL, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO bot_dispatches (id, channel_id, from_bot_id, started_at_ms, sent_json, callback_status, target_channel_id)
     VALUES ('dsp_1', 'ch_main', 'maomao', ?, '{}', 'none', 'ch_sub_1')`
  ).run(Date.now());
  return db;
}

describe("NeedsYouHub", () => {
  it("aggregates approvals, questions, and CI failure alerts across main and child sessions", () => {
    const db = createTestDb();
    const pending: ApprovalRecord[] = [
      {
        id: "apr_1",
        traceId: "tr_1",
        channelId: "ch_sub_1",
        botId: "maomao",
        actionType: "command",
        summary: "Run pnpm test",
        detail: { command: "pnpm test" },
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: "2026-12-25T01:00:00.000Z",
        decidedAt: "",
      },
      {
        id: "apr_q",
        traceId: "tr_2",
        channelId: "ch_main",
        botId: "haohao",
        actionType: "human_input",
        summary: "Choose target branch",
        detail: {
          toolName: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Which branch?",
                multiSelect: false,
                options: [{ label: "main" }, { label: "dev" }],
              },
            ],
          },
        },
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: "2026-12-25T01:01:00.000Z",
        decidedAt: "",
      },
      {
        id: "apr_other",
        traceId: "tr_3",
        channelId: "ch_other",
        botId: "other",
        actionType: "file_write",
        summary: "Unrelated approval",
        detail: {},
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: "2026-12-25T01:02:00.000Z",
        decidedAt: "",
      },
    ];

    const hub = new NeedsYouHub(db, {
      listPending: () => pending,
      decide: vi.fn(),
    });

    hub.upsertCiFailure({
      channelId: "ch_sub_1",
      botId: "maomao",
      title: "CI failed after 3 retries",
      summary: "Unit tests failed on PR #42",
      prUrl: "https://github.com/org/repo/pull/42",
      attempts: 3,
      maxRetries: 3,
    });

    const asks = hub.listForChannel("ch_main");
    expect(asks.map((a) => a.askId)).toEqual(["apr_1", "apr_q", "ci_ch_sub_1"]);
    expect(asks[0].source).toBe("approval");
    expect(asks[0].originChannelId).toBe("ch_main");
    expect(asks[0].dispatchId).toBe("dsp_1");
    expect(asks[1].source).toBe("question");
    expect(asks[1].questions).toHaveLength(1);
    expect(asks[2].source).toBe("ci_failed");
  });

  it("returns 409 when answering a stale or already-resolved askId", async () => {
    const db = createTestDb();
    let pending: ApprovalRecord[] = [
      {
        id: "apr_1",
        traceId: "tr_1",
        channelId: "ch_main",
        botId: "haohao",
        actionType: "command",
        summary: "Run build",
        detail: {},
        status: "pending",
        decidedBy: "",
        decisionNote: "",
        createdAt: "2026-12-25T01:00:00.000Z",
        decidedAt: "",
      },
    ];

    const decide = vi.fn(async (id: string) => {
      const target = pending.find((a) => a.id === id) ?? null;
      pending = pending.filter((a) => a.id !== id);
      return target ? { ...target, status: "allowed" as const } : null;
    });

    const hub = new NeedsYouHub(db, { listPending: () => pending, decide });

    const first = await hub.answer("apr_1", { decision: "allow" });
    expect(first.status).toBe("allowed");

    await expect(hub.answer("apr_1", { decision: "allow" })).rejects.toMatchObject({
      code: "core.askExpiredOrResolved",
      statusCode: 409,
    });
  });

  it("dismisses and clears CI failure alerts cleanly", async () => {
    const db = createTestDb();
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    hub.upsertCiFailure({
      channelId: "ch_sub_1",
      botId: "maomao",
      title: "CI failed",
      summary: "lint failed",
      prUrl: "https://github.com/org/repo/pull/7",
      attempts: 3,
      maxRetries: 3,
    });

    expect(hub.listForChannel("ch_main")).toHaveLength(1);
    const dismissed = await hub.answer("ci_ch_sub_1", { decision: "dismiss" });
    expect(dismissed.status).toBe("dismissed");
    expect(hub.listForChannel("ch_main")).toHaveLength(0);

    await expect(hub.answer("ci_ch_sub_1", { decision: "dismiss" })).rejects.toMatchObject({
      statusCode: 409,
    });

    // Clearing allows a future alert cycle to surface fresh.
    hub.clearCiFailure("ch_sub_1");
    hub.upsertCiFailure({
      channelId: "ch_sub_1",
      botId: "maomao",
      title: "CI failed",
      summary: "lint failed",
      prUrl: "https://github.com/org/repo/pull/7",
      attempts: 3,
      maxRetries: 3,
    });
    expect(hub.listForChannel("ch_main")).toHaveLength(1);
  });
});
