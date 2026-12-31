import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { CodeHostPullDetails, GitHostStatus } from "@haoagent/shared";
import { openDaemonDatabase } from "../db/schema.js";
import { CodeHostError, CodeHostRegistry, type CodeHostProvider } from "./code-hosts/index.js";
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

function makeDetails(overrides: Partial<CodeHostPullDetails> = {}): CodeHostPullDetails {
  return {
    provider: "github",
    host: "github.com",
    repo: "org/repo",
    kind: "pull",
    key: "42",
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    title: "feat: demo",
    state: "open",
    rawState: "OPEN",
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

function makeStubProvider(
  id: "github" | "gitee",
  overrides: Partial<CodeHostProvider> = {}
): CodeHostProvider {
  const host = id === "gitee" ? "gitee.com" : "github.com";
  const pathSeg = id === "gitee" ? "pulls" : "pull";
  return {
    id,
    defaultHost: host,
    capabilities: {
      checkLogs: id === "github",
      reviewThreadsResolved: true,
      draftPr: true,
      linkedIssues: true,
    },
    parseRemote: () => undefined,
    parseUrl: (raw, kind) => {
      const m = new RegExp(`^https://${host.replace(".", "\\.")}/([^/]+/[^/]+)/(${pathSeg}|issues)/([A-Za-z0-9]+)$`, "i").exec(raw);
      if (!m) throw new CodeHostError("invalid", "invalid", id);
      return {
        provider: id,
        host,
        repo: m[1].toLowerCase(),
        kind,
        key: m[3],
        number: /^\d+$/.test(m[3]) ? Number(m[3]) : undefined,
        url: raw,
      };
    },
    status: vi.fn(async (): Promise<GitHostStatus> => ({
      provider: id,
      state: "connected",
      accounts: [],
      missingScopes: [],
      checkedAt: "2026-12-25T01:00:00.000Z",
    })),
    readPull: vi.fn(async (ref) => ({ account: "acc", details: makeDetails({ ...ref, provider: id, host }) })),
    findPullForBranch: vi.fn(async () => undefined),
    mergePull: vi.fn(async () => ({ ok: true as const })),
    commentPull: vi.fn(async () => ({ ok: true as const })),
    listIssues: vi.fn(async () => ({ provider: id, host, repo: "org/repo", issues: [], totalCount: 0 })),
    getIssue: vi.fn(async () => {
      throw new Error("unused");
    }),
    ...overrides,
  };
}

function makeRegistry(providers: CodeHostProvider[]): CodeHostRegistry {
  const registry = new CodeHostRegistry();
  for (const p of providers) registry.register(p);
  return registry;
}

describe("PrCiWatcher", () => {
  const nowMs = Date.parse("2026-12-25T01:00:00.000Z");

  it("does nothing when autoFixCi is disabled", async () => {
    const db = createTestDb();
    const readPull = vi.fn();
    const sendFixPrompt = vi.fn();
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([makeStubProvider("github", { readPull })]),
      getGitPreferences: () => ({ autoFixCi: false, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    await watcher.poll();
    expect(readPull).not.toHaveBeenCalled();
    expect(sendFixPrompt).not.toHaveBeenCalled();
  });

  it("deduplicates identical check failures, caps retries, escalates to NeedsYouHub, and clears on pass", async () => {
    const db = createTestDb();
    let currentDetails = makeDetails();
    const readPull = vi.fn(async () => ({ account: "acc", details: currentDetails }));
    const sendFixPrompt = vi.fn(async () => {});
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([makeStubProvider("github", { readPull })]),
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
    const readPull = vi.fn(async () => ({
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
      registry: makeRegistry([makeStubProvider("github", { readPull })]),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    await watcher.poll();
    expect(sendFixPrompt).not.toHaveBeenCalled();
  });

  it("silently skips and deduplicates Gitee PRs with empty check_runs", async () => {
    const db = createTestDb();
    const now = new Date(nowMs).toISOString();
    db.prepare(
      `INSERT INTO channels (id, name, type, master_bot_id, created_at, updated_at)
       VALUES ('ch_ge', 'Gitee PR', 'dm', 'maomao', ?, ?)`
    ).run(now, now);
    db.prepare(`DELETE FROM github_pulls WHERE channel_id = 'ch_pr'`).run();
    db.prepare(
      `INSERT INTO github_pulls (channel_id, provider, url, account, watching, fingerprint, revision)
       VALUES ('ch_ge', 'gitee', 'https://gitee.com/org/repo/pulls/7', 'acc', 1, 'fp', 'rev')`
    ).run();

    const giteeProvider = makeStubProvider("gitee", {
      canPoll: () => true,
      readPull: vi.fn(async (ref) => ({
        account: "acc",
        details: {
          ...ref,
          title: "gitee pr",
          state: "open",
          rawState: "open",
          updatedAt: now,
          comments: 0,
          head: "sha-empty",
        },
      })),
      readChecks: vi.fn(async () => ({
        checksList: [],
        checksSummary: { passed: 0, failed: 0, pending: 0 },
        totalCount: 0,
        ciSupported: false,
      })),
    });

    const sendFixPrompt = vi.fn(async () => {});
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });
    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([giteeProvider]),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      now: () => nowMs,
    });

    await watcher.poll();
    await watcher.poll();
    expect(watcher.isMarkedUnsupported("ch_ge", "https://gitee.com/org/repo/pulls/7")).toBe(true);
    expect(sendFixPrompt).not.toHaveBeenCalled();
    expect(hub.listForChannel("ch_ge")).toHaveLength(0);
  });

  it("isolates Gitee rate/offline errors and unconfigured polling from GitHub, and includes Gitee text+annotations in fix prompt", async () => {
    const db = createTestDb();
    const now = new Date(nowMs).toISOString();
    db.prepare(
      `INSERT INTO channels (id, name, type, master_bot_id, created_at, updated_at)
       VALUES ('ch_ge', 'Gitee PR', 'dm', 'maomao', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO github_pulls (channel_id, provider, url, account, watching, fingerprint, revision)
       VALUES ('ch_ge', 'gitee', 'https://gitee.com/org/repo/pulls/12', 'acc', 1, 'fp', 'rev')`
    ).run();

    let currentMs = nowMs;
    const prompts = new Map<string, string>();
    const sendFixPrompt = vi.fn(async (channelId: string, prompt: string) => {
      prompts.set(channelId, prompt);
    });
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });

    const giteeReadPull = vi.fn(async () => {
      throw new CodeHostError("rate", "rate limit", "gitee", 429);
    });
    const giteeProvider = makeStubProvider("gitee", {
      canPoll: () => true,
      readPull: giteeReadPull,
    });
    const githubProvider = makeStubProvider("github", {
      readPull: vi.fn(async (ref) => ({
        account: "acc",
        details: makeDetails({ ...ref, completedAt: undefined } as Partial<CodeHostPullDetails>),
      })),
    });

    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([giteeProvider, githubProvider]),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: hub,
      getLocale: () => "en-US",
      getAgentLocale: () => "en-US",
      now: () => currentMs,
    });

    // Gitee rate-limits -> GitHub must still run and dispatch its fix prompt!
    await watcher.poll();
    expect(giteeReadPull).toHaveBeenCalledTimes(1);
    expect(prompts.has("ch_pr")).toBe(true);
    expect(prompts.get("ch_pr")).toContain("[PR CI Auto-Fix 1/3]");
    expect(prompts.get("ch_pr")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(prompts.has("ch_ge")).toBe(false);

    // Within cooldown -> Gitee is not polled again.
    currentMs += 30_000;
    await watcher.poll();
    expect(giteeReadPull).toHaveBeenCalledTimes(1);

    // After cooldown expires -> Gitee resumes, fetches checks+annotations, and builds prompt.
    currentMs += 60_000;
    giteeReadPull.mockResolvedValueOnce({
      account: "acc",
      details: {
        provider: "gitee",
        host: "gitee.com",
        repo: "org/repo",
        kind: "pull",
        key: "12",
        number: 12,
        url: "https://gitee.com/org/repo/pulls/12",
        title: "fix: gitee ci",
        state: "open",
        rawState: "open",
        updatedAt: now,
        comments: 0,
        head: "head-sha-12",
      },
    });
    giteeProvider.readChecks = vi.fn(async () => ({
      ciSupported: true,
      totalCount: 1,
      checksSummary: { passed: 0, failed: 1, pending: 0 },
      checksList: [
        {
          id: "g1",
          name: "gitee-lint",
          kind: "check_run",
          status: "COMPLETED",
          conclusion: "FAILURE",
          title: "Lint failed",
          summary: "S".repeat(500),
          text: "T".repeat(4500),
          completedAt: new Date(currentMs - 1000).toISOString(),
          annotations: [
            {
              path: "src/index.ts",
              startLine: 8,
              endLine: 8,
              level: "failure",
              title: "No unused vars",
              message: "x is unused",
            },
          ],
        },
      ],
    }));

    await watcher.poll();
    expect(prompts.has("ch_ge")).toBe(true);
    const gePrompt = prompts.get("ch_ge")!;
    expect(gePrompt).toContain("[PR CI Auto-Fix 1/3]");
    expect(gePrompt).toContain("Annotations:");
    expect(gePrompt).toContain("src/index.ts:8 [failure] No unused vars: x is unused");
    expect(gePrompt).not.toContain("S".repeat(401));
    expect(gePrompt).not.toContain("T".repeat(4001));
    expect(gePrompt).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("skips Gitee completely when canPoll() returns false (no credentials)", async () => {
    const db = createTestDb();
    const now = new Date(nowMs).toISOString();
    db.prepare(`DELETE FROM github_pulls`).run();
    db.prepare(
      `INSERT INTO github_pulls (channel_id, provider, url, account, watching, fingerprint, revision)
       VALUES ('ch_pr', 'gitee', 'https://gitee.com/org/repo/pulls/9', 'acc', 1, 'fp', 'rev')`
    ).run();

    const readPull = vi.fn();
    const giteeProvider = makeStubProvider("gitee", { canPoll: () => false, readPull });
    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([giteeProvider]),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt: vi.fn(),
      needsYouHub: new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() }),
      now: () => nowMs,
    });

    await watcher.poll();
    expect(readPull).not.toHaveBeenCalled();
  });

  it("reuses checksList populated by readPull without calling readChecks again", async () => {
    const db = createTestDb();
    const now = new Date(nowMs).toISOString();
    db.prepare(`DELETE FROM github_pulls`).run();
    db.prepare(
      `INSERT INTO github_pulls (channel_id, provider, url, account, watching, fingerprint, revision)
       VALUES ('ch_pr', 'gitee', 'https://gitee.com/org/repo/pulls/15', 'acc', 1, 'fp', 'rev')`
    ).run();

    const readChecks = vi.fn();
    const sendFixPrompt = vi.fn(async () => {});
    const giteeProvider = makeStubProvider("gitee", {
      canPoll: () => true,
      readPull: vi.fn(async (ref) => ({
        account: "acc",
        details: {
          ...ref,
          title: "feat: checks on readPull",
          state: "open",
          rawState: "open",
          updatedAt: now,
          comments: 0,
          head: "sha-15",
          ciSupported: true,
          checksSummary: { passed: 0, failed: 1, pending: 0 },
          checksList: [
            {
              id: "g15",
              name: "ci/build",
              kind: "check_run",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "javascript:alert(1)",
              completedAt: new Date(nowMs - 1000).toISOString(),
            },
          ],
        },
      })),
      readChecks,
    });

    const watcher = new PrCiWatcher({
      db,
      registry: makeRegistry([giteeProvider]),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 3 }),
      isChannelBusy: () => false,
      sendFixPrompt,
      needsYouHub: new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() }),
      now: () => nowMs,
    });

    await watcher.poll();
    expect(readChecks).not.toHaveBeenCalled();
    expect(sendFixPrompt).toHaveBeenCalledTimes(1);
    const prompt = sendFixPrompt.mock.calls[0]![1];
    expect(prompt).not.toContain("javascript:");
  });
});
