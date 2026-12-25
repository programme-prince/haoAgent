import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { GitHubDetails } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { NeedsYouHub } from "./needs-you-hub.js";
import { PrCiWatcher } from "./pr-ci-watcher.js";

function createTestDb(): DatabaseSync {
  const db = openDaemonDatabase(":memory:");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bots (id, name, avatar, role, persona_path, memory_path, runtime_type, enabled, created_at, updated_at)
     VALUES ('maomao', 'Maomao', '', 'worker', '', '', 'claude-sdk', 1, ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO channels (id, name, type, master_bot_id, created_at, updated_at)
     VALUES ('ch_pr', 'PR Channel', 'dm', 'maomao', ?, ?)`
  ).run(now, now);
  db.prepare(
    `INSERT INTO github_pulls (channel_id, url, account, watching, fingerprint, revision)
     VALUES ('ch_pr', 'https://github.com/org/repo/pull/42', 'acc', 1, 'fp', 'rev')`
  ).run();
  return db;
}

function makeDetails(overrides: Partial<GitHubDetails> = {}): GitHubDetails {
  return {
    repo: "org/repo",
    kind: "pull",
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    title: "feat: demo",
    state: "OPEN",
    updatedAt: "2026-12-25T01:00:00.000Z",
    comments: 0,
    checksSummary: { passed: 0, failed: 1, pending: 0 },
    checksList: [
      {
        id: "chk_1",
        runId: "run_1",
        name: "test",
        kind: "check_run",
        status: "completed",
        conclusion: "failure",
        summary: "1 test failed",
        completedAt: "2026-12-25T00:55:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("PrCiWatcher", () => {
  const nowMs = Date.parse("2026-12-25T01:00:00.000Z");

  it("does nothing when autoFixCi is disabled", async () => {
    const db = createTestDb();
    const read = vi.fn();
    const sendFixPrompt = vi.fn();
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const watcher = new PrCiWatcher({
      db,
      read,
      getGitPreferences: () => ({ autoFixCi: false, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    await watcher.poll();
    expect(read).not.toHaveBeenCalled();
    expect(sendFixPrompt).not.toHaveBeenCalled();
  });

  it("deduplicates identical check failures, caps retries, escalates to NeedsYouHub, and clears on pass", async () => {
    const db = createTestDb();
    let currentDetails = makeDetails();
    const read = vi.fn(async () => ({ account: "acc", details: currentDetails }));
    const sendFixPrompt = vi.fn(async () => {});
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const watcher = new PrCiWatcher({
      db,
      read,
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 2 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    // Attempt 1
    await watcher.poll();
    expect(sendFixPrompt).toHaveBeenCalledTimes(1);

    // Same fingerprint must not trigger duplicate dispatch
    await watcher.poll();
    expect(sendFixPrompt).toHaveBeenCalledTimes(1);

    // New run failure -> Attempt 2
    currentDetails = makeDetails({
      checksList: [
        {
          id: "chk_2",
          runId: "run_2",
          name: "test",
          kind: "check_run",
          status: "completed",
          conclusion: "failure",
          completedAt: "2026-12-25T00:58:00.000Z",
        },
      ],
    });
    await watcher.poll();
    expect(sendFixPrompt).toHaveBeenCalledTimes(2);
    expect(hub.listForChannel("ch_pr")).toHaveLength(0);

    // 3rd failure exceeds maxRetries=2 -> escalate to NeedsYouHub instead of looping
    currentDetails = makeDetails({
      checksList: [
        {
          id: "chk_3",
          runId: "run_3",
          name: "test",
          kind: "check_run",
          status: "completed",
          conclusion: "failure",
          completedAt: "2026-12-25T00:59:00.000Z",
        },
      ],
    });
    await watcher.poll();
    expect(sendFixPrompt).toHaveBeenCalledTimes(2);
    expect(hub.listForChannel("ch_pr")).toHaveLength(1);
    expect(hub.listForChannel("ch_pr")[0].source).toBe("ci_failed");

    // Passing checks automatically clear the alert
    currentDetails = makeDetails({
      checksSummary: { passed: 1, failed: 0, pending: 0 },
      checksList: [
        {
          id: "chk_4",
          runId: "run_4",
          name: "test",
          kind: "check_run",
          status: "completed",
          conclusion: "success",
          completedAt: "2026-12-25T01:00:00.000Z",
        },
      ],
    });
    await watcher.poll();
    expect(hub.listForChannel("ch_pr")).toHaveLength(0);
  });

  it("ignores stale failures older than 24h", async () => {
    const db = createTestDb();
    const read = vi.fn(async () => ({
      account: "acc",
      details: makeDetails({
        checksList: [
          {
            id: "chk_old",
            runId: "run_old",
            name: "test",
            kind: "check_run",
            status: "completed",
            conclusion: "failure",
            completedAt: "2026-12-23T00:00:00.000Z",
          },
        ],
      }),
    }));
    const sendFixPrompt = vi.fn(async () => {});
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const watcher = new PrCiWatcher({
      db,
      read,
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    await watcher.poll();
    expect(sendFixPrompt).not.toHaveBeenCalled();
  });
});
