import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatMessage,
  normalizeCodeHostState,
  type GitHostStatus,
} from "@haoagent/shared";
import { DAEMON_SCHEMA_SQL, openDaemonDatabase } from "../../db/schema.js";
import { startDaemonServer, type DaemonInstance } from "../../server.js";
import type { GitHostService } from "../git-hosts.js";
import { GitHubPulls } from "../github-pulls.js";
import { GitHubError, readFailure, type GitHubReader } from "../github-read.js";
import { NeedsYouHub } from "../needs-you-hub.js";
import { PrCiWatcher } from "../pr-ci-watcher.js";
import {
  CodeHostError,
  CodeHostRegistry,
  GITEE_ISSUE_KEY_RE,
  GITHUB_CAPABILITIES,
  createDefaultCodeHostRegistry,
  createGitHubProvider,
  toCodeHostIssueDetail,
  toCodeHostPullDetails,
  toGitHubResource,
  type CodeHostProvider,
} from "./index.js";

function makeGitHostStatus(overrides: Partial<GitHostStatus> = {}): GitHostStatus {
  return {
    provider: "github",
    state: "connected",
    cliVersion: "2.60.0",
    accounts: [
      { host: "github.com", login: "octocat", active: true, scopes: ["repo", "workflow"] },
    ],
    missingScopes: [],
    checkedAt: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function makeFakeGitHostService(status: GitHostStatus = makeGitHostStatus()): GitHostService {
  return {
    detectGitHubStatus: vi.fn(async () => status),
    clearCache: vi.fn(),
    isLoginInProgress: vi.fn(() => false),
    startGitHubLogin: vi.fn(async () => {}),
    cancelLogin: vi.fn(() => false),
    dispose: vi.fn(),
  };
}

describe("CodeHostRegistry", () => {
  it("default registry registers only GitHubProvider when no CredentialStore is passed", () => {
    const registry = createDefaultCodeHostRegistry({ gitHosts: makeFakeGitHostService() });
    expect(registry.has("github")).toBe(true);
    expect(registry.has("gitee")).toBe(false);
    expect(registry.list().map((p) => p.id)).toEqual(["github"]);
    expect(registry.get("gitee")).toBeUndefined();
  });

  it("resolves GitHub remotes and URLs while rejecting phishing domains", () => {
    const registry = createDefaultCodeHostRegistry({ gitHosts: makeFakeGitHostService() });
    expect(registry.fromRemote("https://github.com/Acme/Demo.git")).toEqual({
      provider: "github",
      host: "github.com",
      repo: "Acme/Demo",
    });
    expect(registry.fromRemote("git@github.com:Acme/Demo.git")?.repo).toBe("Acme/Demo");
    expect(registry.fromRemote("https://github.com.evil.org/acme/demo.git")).toBeUndefined();
    expect(registry.fromRemote("https://gitee.com/acme/demo.git")).toBeUndefined();

    const ref = registry.fromUrl("https://github.com/Acme/Demo/pull/42?tab=checks#top");
    expect(ref).toEqual({
      provider: "github",
      host: "github.com",
      repo: "acme/demo",
      kind: "pull",
      key: "42",
      number: 42,
      url: "https://github.com/acme/demo/pull/42",
    });
    expect(registry.fromUrl("https://github.com/Acme/Demo/issues/9", "issues")).toMatchObject({
      provider: "github",
      kind: "issues",
      key: "9",
      number: 9,
    });
    expect(() => registry.fromResourceUrl("https://evil.example/a/b/pull/1", "pull")).toThrow(
      CodeHostError
    );
  });

  it("routes across multiple registered providers when a future provider is added", () => {
    const registry = new CodeHostRegistry();
    registry.register(createGitHubProvider({ gitHosts: makeFakeGitHostService() }));
    const fakeGitee: CodeHostProvider = {
      id: "gitee",
      defaultHost: "gitee.com",
      capabilities: {
        checkLogs: false,
        reviewThreadsResolved: true,
        draftPr: true,
        linkedIssues: true,
      },
      parseRemote: (remote) =>
        remote.includes("gitee.com/org/proj")
          ? { provider: "gitee", host: "gitee.com", repo: "org/proj" }
          : undefined,
      parseUrl: (raw, kind) => {
        const m = /^https:\/\/gitee\.com\/([^/]+\/[^/]+)\/(pulls|issues)\/([A-Za-z0-9]+)$/i.exec(raw);
        if (!m) throw new CodeHostError("invalid", "invalid");
        const isIssue = kind === "issues";
        if (isIssue && !GITEE_ISSUE_KEY_RE.test(m[3])) throw new CodeHostError("invalid", "bad key");
        const key = isIssue ? m[3].toUpperCase() : m[3];
        return {
          provider: "gitee",
          host: "gitee.com",
          repo: m[1].toLowerCase(),
          kind,
          key,
          ...(isIssue ? {} : { number: Number(key) }),
          url: `https://gitee.com/${m[1].toLowerCase()}/${m[2].toLowerCase()}/${key}`,
        };
      },
      status: vi.fn(async () => makeGitHostStatus({ provider: "gitee", state: "not_configured", accounts: [] })),
      readPull: vi.fn(),
      findPullForBranch: vi.fn(),
      mergePull: vi.fn(),
      commentPull: vi.fn(),
      listIssues: vi.fn(),
      getIssue: vi.fn(),
    };
    registry.register(fakeGitee);

    expect(registry.fromRemote("https://gitee.com/org/proj.git")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "org/proj",
    });
    expect(registry.fromUrl("https://gitee.com/org/proj/issues/i4", "issues")).toMatchObject({
      provider: "gitee",
      key: "I4",
    });
    expect(registry.fromUrl("https://gitee.com/org/proj/issues/il36bw", "issues")).toMatchObject({
      provider: "gitee",
      key: "IL36BW",
    });
    expect(GITEE_ISSUE_KEY_RE.test("I4")).toBe(true);
    expect(GITEE_ISSUE_KEY_RE.test("IL36BW")).toBe(true);
    expect(GITEE_ISSUE_KEY_RE.test("bad")).toBe(false);
  });
});

describe("GitHubProvider mapping and delegation", () => {
  it("normalizes states and populates provider/host/key/rawState", () => {
    expect(normalizeCodeHostState("OPEN")).toBe("open");
    expect(normalizeCodeHostState("CLOSED")).toBe("closed");
    expect(normalizeCodeHostState("MERGED")).toBe("merged");
    expect(normalizeCodeHostState("progressing")).toBe("in_progress");
    expect(normalizeCodeHostState("rejected")).toBe("rejected");

    const pull = toCodeHostPullDetails({
      repo: "org/repo",
      kind: "pull",
      number: 77,
      url: "https://github.com/org/repo/pull/77",
      title: "refactor: code host",
      state: "MERGED",
      updatedAt: "2026-12-30T10:00:00Z",
      comments: 2,
      linkedIssues: [
        { number: 10, title: "Issue 10", state: "CLOSED", url: "https://github.com/org/repo/issues/10" },
      ],
    });
    expect(pull).toMatchObject({
      provider: "github",
      host: "github.com",
      key: "77",
      number: 77,
      state: "merged",
      rawState: "MERGED",
      linkedIssues: [
        {
          key: "10",
          number: 10,
          state: "closed",
          rawState: "CLOSED",
        },
      ],
    });

    const issue = toCodeHostIssueDetail({
      number: 12,
      title: "Track G1",
      state: "OPEN",
      url: "https://github.com/org/repo/issues/12",
      author: "alice",
      labels: [],
      assignees: [],
      commentsCount: 0,
      updatedAt: "2026-12-30T10:00:00Z",
      body: "details",
      comments: [],
    });
    expect(issue).toMatchObject({
      provider: "github",
      host: "github.com",
      key: "12",
      number: 12,
      state: "open",
      rawState: "OPEN",
    });

    expect(() =>
      toGitHubResource({
        provider: "gitee",
        host: "gitee.com",
        repo: "org/repo",
        kind: "issues",
        key: "IL36BW",
        url: "https://gitee.com/org/repo/issues/IL36BW",
      })
    ).toThrow(CodeHostError);
  });

  it("delegates all provider operations and converts GitHubError to CodeHostError", async () => {
    const gitHosts = makeFakeGitHostService();
    const reader = vi.fn<GitHubReader>(async (ref) => ({
      account: "viewer-1",
      details: {
        ...ref,
        title: "PR 5",
        state: "OPEN",
        updatedAt: "2026-12-30T10:00:00Z",
        comments: 1,
      },
    }));
    const findPullForBranchFn = vi.fn(async () => ({
      repo: "org/repo",
      kind: "pull" as const,
      number: 5,
      url: "https://github.com/org/repo/pull/5",
    }));
    const mergePullFn = vi.fn(async () => ({ ok: true, output: "merged" }));
    const commentPullFn = vi.fn(async () => ({ ok: true, output: "commented" }));
    const readCheckLogFn = vi.fn(async () => ({ log: "step ok", truncated: false }));
    const listIssuesFn = vi.fn(async () => ({
      repo: "org/repo",
      totalCount: 1,
      issues: [
        {
          number: 3,
          title: "Bug",
          state: "OPEN",
          url: "https://github.com/org/repo/issues/3",
          author: "bob",
          labels: [],
          assignees: [],
          commentsCount: 0,
          updatedAt: "2026-12-30T10:00:00Z",
        },
      ],
    }));
    const getIssueDetailFn = vi.fn(async () => ({
      number: 3,
      title: "Bug",
      state: "CLOSED",
      url: "https://github.com/org/repo/issues/3",
      author: "bob",
      labels: [],
      assignees: [],
      commentsCount: 0,
      updatedAt: "2026-12-30T10:00:00Z",
      body: "fixed",
      comments: [],
    }));

    const provider = createGitHubProvider({
      gitHosts,
      reader,
      findPullForBranchFn,
      mergePullFn,
      commentPullFn,
      readCheckLogFn,
      listIssuesFn,
      getIssueDetailFn,
    });

    expect(provider.capabilities).toEqual(GITHUB_CAPABILITIES);
    expect((await provider.status(true)).state).toBe("connected");
    expect(gitHosts.detectGitHubStatus).toHaveBeenCalledWith({ refresh: true });

    const repo = provider.parseRemote("https://github.com/org/repo.git")!;
    const prRef = (await provider.findPullForBranch(repo, "feat/g1"))!;
    expect(prRef).toMatchObject({ provider: "github", key: "5", number: 5 });

    const pull = await provider.readPull(prRef);
    expect(pull.account).toBe("viewer-1");
    expect(pull.details.state).toBe("open");
    expect(pull.details.rawState).toBe("OPEN");

    expect(await provider.mergePull(prRef, "squash")).toEqual({ ok: true, output: "merged" });
    expect(await provider.commentPull(prRef, "LGTM")).toEqual({ ok: true, output: "commented" });
    expect(await provider.readCheckLog?.(repo, {
      id: "1",
      name: "test",
      kind: "check_run",
      status: "completed",
      conclusion: "failure",
      jobId: "101",
    })).toEqual({ text: "step ok", truncated: false });

    const list = await provider.listIssues(repo, { state: "open" });
    expect(list.provider).toBe("github");
    expect(list.issues[0]).toMatchObject({ key: "3", state: "open", rawState: "OPEN" });

    const issueRef = provider.parseUrl("https://github.com/org/repo/issues/3", "issues");
    const detail = await provider.getIssue(issueRef);
    expect(detail).toMatchObject({ key: "3", state: "closed", rawState: "CLOSED", body: "fixed" });

    reader.mockRejectedValueOnce(new GitHubError("rate", "rate limited"));
    await expect(provider.readPull(prRef)).rejects.toMatchObject({
      name: "CodeHostError",
      code: "rate",
      provider: "github",
    });
  });

  it("supports localized daemon error messages and PrCiWatcher titles/prompts", async () => {
    expect(readFailure("rate limit", "zh-CN").message).toBe(formatMessage("codeHost.rateLimited", "zh-CN"));
    expect(readFailure("rate limit", "en-US").message).toBe("GitHub rate limit exceeded. Please refresh later.");
    expect(readFailure("401", "en-US").code).toBe("login");

    const db = openDaemonDatabase(":memory:");
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO bots (id, name, avatar, role, persona_path, memory_path, runtime_type, enabled, created_at, updated_at)
       VALUES ('maomao', 'Maomao', '', 'worker', '', '', 'claude-sdk', 1, ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO channels (id, name, type, master_bot_id, created_at, updated_at)
       VALUES ('ch_en', 'PR Channel', 'dm', 'maomao', ?, ?)`
    ).run(now, now);
    db.prepare(
      `INSERT INTO github_pulls (channel_id, provider, url, account, watching, fingerprint, revision)
       VALUES ('ch_en', 'github', 'https://github.com/org/repo/pull/9', 'acc', 1, 'fp', 'rev')`
    ).run();

    const prompts: string[] = [];
    const hub = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });
    const watcher = new PrCiWatcher({
      db,
      registry: createDefaultCodeHostRegistry({
        gitHosts: makeFakeGitHostService(),
        githubReader: async (ref) => ({
          account: "acc",
          details: {
            ...ref,
            title: "demo",
            state: "OPEN",
            updatedAt: now,
            comments: 0,
            checksSummary: { passed: 0, failed: 1, pending: 0 },
            checksList: [
              {
                id: "c1",
                runId: "r1",
                name: "verify",
                kind: "check_run",
                status: "completed",
                conclusion: "failure",
                completedAt: now,
              },
            ],
          },
        }),
      }),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 1 }),
      isChannelBusy: () => false,
      sendFixPrompt: async (_ch, prompt) => {
        prompts.push(prompt);
      },
      needsYouHub: hub,
      getLocale: () => "en-US",
      getAgentLocale: () => "en-US",
      now: () => Date.parse(now),
    });

    await watcher.poll();
    expect(prompts[0]).toContain("[PR CI Auto-Fix 1/1]");

    // Escalation after maxRetries=1 emits localized English NeedsYouHub title
    const hub2 = new NeedsYouHub(db, { listPending: () => [], decide: vi.fn() });
    let run = "r10";
    const escalating = new PrCiWatcher({
      db,
      registry: createDefaultCodeHostRegistry({
        gitHosts: makeFakeGitHostService(),
        githubReader: async (ref) => ({
          account: "acc",
          details: {
            ...ref,
            title: "demo",
            state: "OPEN",
            updatedAt: now,
            comments: 0,
            checksSummary: { passed: 0, failed: 1, pending: 0 },
            checksList: [
              {
                id: run,
                runId: run,
                name: "verify",
                kind: "check_run",
                status: "completed",
                conclusion: "failure",
                completedAt: now,
              },
            ],
          },
        }),
      }),
      getGitPreferences: () => ({ autoFixCi: true, autoFixCiMaxRetries: 1 }),
      isChannelBusy: () => false,
      sendFixPrompt: async () => {},
      needsYouHub: hub2,
      getLocale: () => "en-US",
      now: () => Date.parse(now),
    });
    await escalating.poll();
    run = "r11";
    await escalating.poll();
    expect(hub2.listForChannel("ch_en")[0]?.title).toBe("PR #9 CI failed (1/1 auto-fix attempts)");
  });
});

describe("github_pulls provider column migration", () => {
  it("adds provider='github' to legacy rows and isolates GitHubPulls queries", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hao-g1-mig-"));
    const dbPath = path.join(root, "legacy.db");
    let db = new DatabaseSync(dbPath);
    try {
      db.exec(DAEMON_SCHEMA_SQL);
      // Simulate pre-G1 github_pulls table without the provider column.
      db.exec(`
        DROP TABLE github_pulls;
        CREATE TABLE github_pulls (
          channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
          url TEXT NOT NULL,
          account TEXT NOT NULL,
          watching INTEGER NOT NULL DEFAULT 0,
          fingerprint TEXT NOT NULL,
          revision TEXT NOT NULL
        );
        INSERT INTO channels(id,name,type,created_at,updated_at) VALUES ('gh_ch','GH','dm','',''), ('ge_ch','GE','dm','','');
        INSERT INTO github_pulls(channel_id,url,account,watching,fingerprint,revision)
          VALUES ('gh_ch','https://github.com/acme/demo/pull/1','acc1',1,'fp1','rev1');
      `);
      expect(
        db.prepare("PRAGMA table_info(github_pulls)").all().some((c) => c.name === "provider")
      ).toBe(false);
      db.close();

      // Re-open with migration
      db = openDaemonDatabase(dbPath);
      expect(
        db.prepare("PRAGMA table_info(github_pulls)").all().some((c) => c.name === "provider")
      ).toBe(true);
      const migratedRow = db
        .prepare("SELECT channel_id, provider, url FROM github_pulls WHERE channel_id='gh_ch'")
        .get() as { channel_id: string; provider: string; url: string };
      expect(migratedRow).toEqual({
        channel_id: "gh_ch",
        provider: "github",
        url: "https://github.com/acme/demo/pull/1",
      });

      // Insert a non-github row and verify GitHubPulls skips it during poll and action.
      db.prepare(
        `INSERT INTO github_pulls(channel_id,provider,url,account,watching,fingerprint,revision)
         VALUES ('ge_ch','gitee','https://gitee.com/acme/demo/pulls/2','acc2',1,'fp2','rev2')`
      ).run();

      const seenUrls: string[] = [];
      const reader: GitHubReader = async (ref) => {
        seenUrls.push(ref.url);
        return {
          account: "1",
          details: { ...ref, title: "t", state: "OPEN", updatedAt: "", comments: 0 },
        };
      };
      const pulls = new GitHubPulls(db, reader, { pullChanged: vi.fn() });
      await pulls.poll();
      expect(seenUrls).toEqual(["https://github.com/acme/demo/pull/1"]);
      expect(await pulls.action("ge_ch", { action: "refresh" })).toEqual({});
      pulls.close();
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("/api/v1/code-hosts/* route aliases", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let fakeService: GitHostService;

  const giteeIssue = (key: string, state = "open") => ({
    number: key,
    title: `Issue ${key}`,
    state,
    html_url: `https://gitee.com/acme/demo/issues/${key}`,
    updated_at: "2026-12-30T08:00:00Z",
    body: `body of ${key}`,
    user: { login: "alice" },
    labels: [],
    assignees: [],
    comments: 0,
  });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-g1-routes-"));
    fakeService = makeFakeGitHostService();
    // Seed channels before the daemon opens the DB, then release our handle (Windows locks).
    const seedDb = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    seedDb.prepare(`INSERT INTO bots(id,name,role,persona_path,memory_path,runtime_type,created_at,updated_at)
      VALUES ('alpha','Alpha','dev','','','mock','','')`).run();
    seedDb.prepare(`INSERT INTO channels(id,name,type,created_at,updated_at)
      VALUES ('ge_ch','GE','dm','','')`).run();
    seedDb.prepare(`INSERT INTO channel_members(channel_id,bot_id,joined_at)
      VALUES ('ge_ch','alpha','')`).run();
    seedDb.close();
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      gitHostService: fakeService,
      giteeFetchImpl: (async (url: unknown, init?: unknown) => {
        const u = new URL(String(url));
        const method = String((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
        if (u.pathname.endsWith("/user")) return new Response(JSON.stringify({ login: "alice" }), { status: 200 });
        if (u.pathname.endsWith("/issues") && method === "GET") {
          const state = u.searchParams.get("state") ?? "";
          const items = state === "progressing" ? [] : [giteeIssue("I7UFD9"), giteeIssue("I4", "closed")];
          return new Response(JSON.stringify(items), {
            status: 200,
            headers: { total_count: String(items.length), total_page: "1" },
          });
        }
        if (u.pathname.endsWith("/issues/I7UFD9")) {
          return new Response(JSON.stringify(giteeIssue("I7UFD9")), { status: 200 });
        }
        if (u.pathname.endsWith("/issues/I7UFD9/comments")) {
          return new Response(JSON.stringify([{ id: 1, body: "hi", user: { login: "bob" } }]), {
            status: 200,
            headers: { total_count: "1", total_page: "1" },
          });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }) as typeof fetch,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("serves status and refresh aliases with identical payload and origin guard", async () => {
    const blocked = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/status`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(blocked.status).toBe(403);

    const legacyRes = await fetch(`${daemon.baseUrl}/api/v1/git-hosts/status`);
    const aliasRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/status`);
    expect(legacyRes.status).toBe(200);
    expect(aliasRes.status).toBe(200);
    expect(await aliasRes.json()).toEqual(await legacyRes.json());

    const refreshRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/refresh`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(refreshRes.status).toBe(200);
    expect(fakeService.detectGitHubStatus).toHaveBeenLastCalledWith({ refresh: true });
    expect(daemon.codeHostRegistry.has("github")).toBe(true);
    expect(daemon.codeHostRegistry.has("gitee")).toBe(true);
  });

  it("routes Gitee issue list/detail through the registry via provider param", async () => {
    // Provider refuses anonymous reads to protect Gitee's 60/hr IP quota.
    daemon.credentialStore.setKey(crypto.randomBytes(32), "dev_keyfile");
    daemon.credentialStore.saveCredential("gitee", "gitee.com", "alice", "fake_tok_routes_list_1234");

    const listRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/ge_ch/github/issues?repo=acme/demo&state=open&provider=gitee`
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { provider?: string; issues?: Array<{ key?: string }> };
    expect(listBody.provider).toBe("gitee");
    expect(listBody.issues?.[0]?.key).toBeTruthy();

    const detailRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/ge_ch/github/issues/${encodeURIComponent(listBody.issues![0]!.key!)}?repo=acme/demo&provider=gitee`
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { key?: string; body?: string };
    expect(detail.key).toBeTruthy();
    expect(typeof detail.body).toBe("string");
  });

  it("creates and links work items from Gitee issue urls via the provider-agnostic POST route", async () => {
    // Provider requires a stored credential before reading issues.
    daemon.credentialStore.setKey(crypto.randomBytes(32), "dev_keyfile");
    daemon.credentialStore.saveCredential("gitee", "gitee.com", "alice", "fake_tok_routes_1234");

    const createRes = await fetch(`${daemon.baseUrl}/api/v1/github-issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create",
        channelId: "ge_ch",
        ownerBotId: "alpha",
        doneMeans: "verify",
        url: "https://gitee.com/acme/demo/issues/I7UFD9",
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { item?: { id?: string; githubIssueUrl?: string } };
    expect(created.item?.githubIssueUrl).toBe("https://gitee.com/acme/demo/issues/I7UFD9");

    // Unknown URL host -> invalid issue URL error.
    const badRes = await fetch(`${daemon.baseUrl}/api/v1/github-issue`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create", channelId: "ge_ch", ownerBotId: "alpha", doneMeans: "x", url: "https://evil.com/a/b/issues/1" }),
    });
    expect(badRes.status).toBe(400);
  });

  it("returns 501 for /code-host/check-log when provider checkLogs capability is false, and 400 on invalid params", async () => {
    const channelRes = await fetch(`${daemon.baseUrl}/api/v1/channels`, {
      method: "POST",
      headers: {
        Origin: "http://127.0.0.1:5173",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "G5 Check Log Test", type: "group", memberBotIds: [] }),
    });
    expect(channelRes.status).toBe(201);
    const { channel } = (await channelRes.json()) as { channel: { id: string } };

    const res = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channel.id)}/code-host/check-log?provider=gitee&repo=acme/demo&runId=1`
    );
    expect(res.status).toBe(501);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe("unsupported");
    expect(body.error).toBeTruthy();

    const unknownProviderRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channel.id)}/code-host/check-log?provider=unknown&repo=acme/demo&runId=1`
    );
    expect(unknownProviderRes.status).toBe(400);

    const missingParamsRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channel.id)}/code-host/check-log?provider=github`
    );
    expect(missingParamsRes.status).toBe(400);
  });
});
