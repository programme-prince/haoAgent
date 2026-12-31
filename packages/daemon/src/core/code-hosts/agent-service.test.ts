import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatMessage, type ApprovalRecord, type GitHostStatus } from "@haoagent/shared";
import { openDaemonDatabase } from "../../db/schema.js";
import { startDaemonServer, type DaemonInstance } from "../../server.js";
import { CredentialStore } from "../credential-store.js";
import type { GitHostService } from "../git-hosts.js";
import {
  CodeHostAgentService,
  MAX_CODE_HOST_COMMENT_LENGTH,
  inspectGitRepoForCodeHost,
  maxCommentLengthForProvider,
  parseCrossForkHead,
  redactCodeHostText,
} from "./agent-service.js";
import { GITEE_MAX_COMMENT_LENGTH, formatGiteeCreatePullHead } from "./gitee/pr-service.js";
import { createGiteeProvider } from "./gitee/provider.js";
import { createGitHubPull, createGitHubProvider } from "./github-provider.js";
import { CodeHostRegistry } from "./registry.js";
import { CodeHostError } from "./types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakeGitHostService(): GitHostService {
  const status: GitHostStatus = {
    provider: "github",
    state: "connected",
    cliVersion: "2.68.1",
    accounts: [{ host: "github.com", login: "octocat", active: true, scopes: ["repo"] }],
    missingScopes: [],
    checkedAt: "2026-12-30T10:00:00.000Z",
  };
  return {
    detectGitHubStatus: vi.fn(async () => status),
    clearCache: vi.fn(),
    isLoginInProgress: vi.fn(() => false),
    startGitHubLogin: vi.fn(async () => {}),
    cancelLogin: vi.fn(() => false),
    dispose: vi.fn(),
  };
}

function createTempGitRepo(remoteUrl: string, branch = "feat/g6"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-g6-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  git("add", "README.md");
  git("commit", "-q", "-m", "init");
  git("remote", "add", "origin", remoteUrl);
  if (branch !== "main") {
    git("checkout", "-q", "-b", branch);
  }
  return dir;
}

function makeConfiguredGiteeProvider(
  fetchImpl: typeof fetch,
  options: { now?: () => number; locale?: "zh-CN" | "en-US" } = {}
) {
  const db = openDaemonDatabase(":memory:");
  const store = new CredentialStore(db);
  store.setKey(crypto.randomBytes(32), "safeStorage");
  store.saveCredential("gitee", "gitee.com", "alice", "fake_token_1234567890", "pat");
  return createGiteeProvider({
    credentialStore: store,
    retryDelayMs: 0,
    fetchImpl,
    ...(options.now ? { now: options.now } : {}),
    getLocale: () => options.locale ?? "zh-CN",
  });
}

describe("redactCodeHostText", () => {
  it("redacts GitHub tokens, Authorization headers, and access_token params while preserving multiline text", () => {
    const raw = [
      "Line 1: ghp_secret1234567890abcdef",
      "Line 2: github_pat_11AAAA_secretvalue",
      "Authorization: token 0123456789abcdef0123456789abcdef",
      "https://gitee.com/api/v5/user?access_token=abc123&page=1",
      "commit 398a49dbe2419ba023a2b538f37a40f8",
    ].join("\n");
    const redacted = redactCodeHostText(raw);
    expect(redacted).not.toContain("ghp_secret1234567890abcdef");
    expect(redacted).not.toContain("github_pat_11AAAA_secretvalue");
    expect(redacted).not.toContain("0123456789abcdef0123456789abcdef");
    expect(redacted).not.toContain("access_token=abc123");
    expect(redacted).toContain("Authorization: token [REDACTED]");
    expect(redacted).toContain("access_token=[REDACTED]");
    expect(redacted).toContain("commit 398a49dbe2419ba023a2b538f37a40f8");
    expect(redacted.split("\n").length).toBe(5);
  });
});

describe("cross-fork head formatting & GiteeProvider G6 integration", () => {
  it("uses bare branch for same-repo and path_with_namespace:branch for cross-fork PRs on Gitee", () => {
    expect(formatGiteeCreatePullHead("org/repo", "feat/g6", undefined)).toBe("feat/g6");
    expect(formatGiteeCreatePullHead("org/repo", "feat/g6", "org/repo")).toBe("feat/g6");
    expect(formatGiteeCreatePullHead("org/repo", "feat/g6", "fork_owner/fork_repo")).toBe(
      "fork_owner/fork_repo:feat/g6"
    );
    expect(() => formatGiteeCreatePullHead("org/repo", "feat", "../evil")).toThrow(CodeHostError);
    expect(() => formatGiteeCreatePullHead("org/repo", "feat/../bad", undefined)).toThrow(CodeHostError);
    expect(() => formatGiteeCreatePullHead("org/repo", "--head-flag", undefined)).toThrow(CodeHostError);
    expect(() => formatGiteeCreatePullHead("org/repo", "bad branch", undefined)).toThrow(CodeHostError);
  });

  it("parses explicit head_repo and owner/repo:branch syntax while rejecting traversal and unsafe branches", () => {
    expect(parseCrossForkHead(undefined, undefined, "feat/local", "zh-CN")).toEqual({ head: "feat/local" });
    expect(parseCrossForkHead("ForkOwner/ForkRepo:feat/x", undefined, "main", "zh-CN")).toEqual({
      head: "feat/x",
      headRepo: "forkowner/forkrepo",
    });
    expect(parseCrossForkHead("feat/y", "ForkOwner/ForkRepo.git", "main", "zh-CN")).toEqual({
      head: "feat/y",
      headRepo: "forkowner/forkrepo",
    });
    expect(() => parseCrossForkHead(undefined, undefined, "HEAD", "zh-CN")).toThrow(CodeHostError);
    expect(() => parseCrossForkHead("a/..:feat", undefined, "main", "zh-CN")).toThrow(CodeHostError);
    expect(() => parseCrossForkHead("a/b:--flag", undefined, "main", "zh-CN")).toThrow(CodeHostError);
    expect(() => parseCrossForkHead("a/b:has space", undefined, "main", "zh-CN")).toThrow(CodeHostError);
    expect(() => parseCrossForkHead("feat", "a/../b", "main", "zh-CN")).toThrow(CodeHostError);
    expect(() => parseCrossForkHead("--evil", undefined, "main", "zh-CN")).toThrow(CodeHostError);
  });

  it("rejects unsafe branch names in createGitHubPull before invoking gh", async () => {
    await expect(
      createGitHubPull("octocat/hello", { title: "Demo", body: "", head: "--flag" }, "en-US")
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      createGitHubPull("octocat/hello", { title: "Demo", body: "", head: "feat/ok", base: "-main" }, "en-US")
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      createGitHubPull("octocat/hello", { title: "Demo", body: "", head: "feat/../bad" }, "en-US")
    ).rejects.toMatchObject({ code: "invalid" });
  });

  it("creates Gitee PR via GiteeProvider with default_branch fallback, normalized issue key, and never retries POST", async () => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const gitee = makeConfiguredGiteeProvider(
      vi.fn<typeof fetch>(async (url, init) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method, url: String(url), body });
        if (method === "GET") {
          return jsonResponse({ default_branch: "develop" });
        }
        return jsonResponse({
          number: 42,
          title: "Add G6",
          state: "open",
          draft: true,
          html_url: "https://gitee.com/org/repo/pulls/42",
        });
      })
    );

    const created = await gitee.createPull!(
      { provider: "gitee", host: "gitee.com", repo: "org/repo" },
      {
        title: "Add G6",
        body: "PR body",
        head: "feat/g6",
        headRepo: "fork_owner/fork_repo",
        draft: true,
        issue: "il36bw",
        pruneSourceBranch: true,
        closeRelatedIssue: false,
      }
    );
    expect(created).toMatchObject({
      provider: "gitee",
      repo: "org/repo",
      key: "42",
      number: 42,
      url: "https://gitee.com/org/repo/pulls/42",
      isDraft: true,
      head: "fork_owner/fork_repo:feat/g6",
      base: "develop",
    });
    expect(requests[1]).toMatchObject({
      method: "POST",
      url: "https://gitee.com/api/v5/repos/org/repo/pulls",
      body: {
        title: "Add G6",
        head: "fork_owner/fork_repo:feat/g6",
        base: "develop",
        body: "PR body",
        draft: true,
        issue: "IL36BW",
        prune_source_branch: true,
        close_related_issue: false,
      },
    });

    // Rejects invalid Gitee issue key before calling API.
    await expect(
      gitee.createPull!(
        { provider: "gitee", host: "gitee.com", repo: "org/repo" },
        { title: "Bad issue", body: "", head: "feat/g6", base: "main", issue: "../bad" }
      )
    ).rejects.toMatchObject({ code: "invalid" });

    // POST must NOT retry on 500.
    let postAttempts = 0;
    const failingGitee = makeConfiguredGiteeProvider(
      vi.fn<typeof fetch>(async () => {
        postAttempts += 1;
        return jsonResponse({ message: "boom" }, 500);
      })
    );
    await expect(
      failingGitee.commentPull(
        {
          provider: "gitee",
          host: "gitee.com",
          repo: "org/repo",
          kind: "pull",
          key: "42",
          number: 42,
          url: "https://gitee.com/org/repo/pulls/42",
        },
        "hello"
      )
    ).rejects.toThrow(CodeHostError);
    expect(postAttempts).toBe(1);
  });

  it("requires credentials and records cooldown on 429 during Gitee createPull", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => jsonResponse({ message: "429 too many requests" }, 429));
    const unconfiguredDb = openDaemonDatabase(":memory:");
    const unconfiguredStore = new CredentialStore(unconfiguredDb);
    const unconfiguredGitee = createGiteeProvider({
      credentialStore: unconfiguredStore,
      env: {},
      fetchImpl: fetchSpy,
    });
    await expect(
      unconfiguredGitee.createPull!(
        { provider: "gitee", host: "gitee.com", repo: "org/repo" },
        { title: "T", body: "", head: "feat", base: "main" }
      )
    ).rejects.toMatchObject({ code: "login" });
    expect(fetchSpy).not.toHaveBeenCalled();

    const configuredGitee = makeConfiguredGiteeProvider(fetchSpy);
    expect(configuredGitee.canPoll?.()).toBe(true);
    await expect(
      configuredGitee.createPull!(
        { provider: "gitee", host: "gitee.com", repo: "org/repo" },
        { title: "T", body: "", head: "feat", base: "main" }
      )
    ).rejects.toMatchObject({ code: "rate" });
    expect(configuredGitee.canPoll?.()).toBe(false);
  });

  it("enforces provider-specific PR comment length limits before execution (10000 Gitee, 65536 GitHub)", () => {
    const registry = new CodeHostRegistry();
    const gh = createGitHubProvider({ gitHosts: makeFakeGitHostService() });
    const ge = makeConfiguredGiteeProvider(vi.fn<typeof fetch>());
    registry.register(gh);
    registry.register(ge);
    expect(maxCommentLengthForProvider(gh)).toBe(MAX_CODE_HOST_COMMENT_LENGTH);
    expect(maxCommentLengthForProvider(ge)).toBe(GITEE_MAX_COMMENT_LENGTH);

    const service = new CodeHostAgentService({ registry, getLocale: () => "en-US" });
    expect(() =>
      service.prepareCommentPull({
        url: "https://gitee.com/org/repo/pulls/7",
        body: "a".repeat(GITEE_MAX_COMMENT_LENGTH + 1),
      })
    ).toThrow(CodeHostError);
    expect(() =>
      service.prepareCommentPull({
        url: "https://github.com/org/repo/pull/7",
        body: "a".repeat(GITEE_MAX_COMMENT_LENGTH + 1),
      })
    ).not.toThrow();
    expect(() =>
      service.prepareCommentPull({
        url: "https://github.com/org/repo/pull/7",
        body: "a".repeat(MAX_CODE_HOST_COMMENT_LENGTH + 1),
      })
    ).toThrow(CodeHostError);
  });

  it("reads Gitee PR details and issues via real GiteeProvider (G3/G4/G5 shared path)", async () => {
    const requestedUrls: string[] = [];
    const gitee = makeConfiguredGiteeProvider(
      vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.endsWith("/pulls/11")) {
          return jsonResponse({
            id: 999,
            number: 11,
            title: "Demo PR",
            state: "open",
            draft: true,
            mergeable: true,
            can_merge_check: false,
            updated_at: "2026-12-30T00:00:00Z",
            head: { ref: "feat/g6", sha: "abc123", repo: { full_name: "org/repo" } },
            base: { ref: "main" },
            assignees_number: 1,
            assignees: [{ login: "reviewer1", accept: false }],
            testers_number: 1,
            testers: [{ login: "openharmony_ci", accept: true }],
          });
        }
        if (u.includes("/pulls/11/comments")) {
          return jsonResponse([
            {
              id: 1,
              comment_type: "diff_comment",
              path: "src/a.ts",
              position: null,
              new_line: 42,
              resolved: false,
              body: "Fix nit",
              user: { login: "alice", type: "User" },
              created_at: "2026-12-30T00:01:00Z",
            },
            {
              id: 2,
              comment_type: "pr_comment",
              path: null,
              resolved: null,
              body: "CI passed",
              user: { login: "openharmony_ci", type: "User" },
              created_at: "2026-12-30T00:02:00Z",
            },
          ]);
        }
        if (u.includes("/pulls/11/issues")) {
          return jsonResponse([]);
        }
        if (u.includes("/check-runs")) {
          return jsonResponse({
            total_count: 1,
            check_runs: [
              { id: 10, name: "build", status: "completed", conclusion: "success", output: { title: "ok" } },
            ],
          });
        }
        if (u.includes("/pulls?")) {
          return jsonResponse([{ number: 11, head: { repo: null } }]);
        }
        if (u.includes("/issues/I4/comments")) {
          return jsonResponse([]);
        }
        if (u.endsWith("/issues/I4")) {
          return jsonResponse({
            number: "I4",
            title: "Legacy issue",
            state: "progressing",
            issue_state_detail: { title: "In progress" },
            html_url: "https://gitee.com/oschina/git-osc/issues/I4",
            user: { login: "alice" },
            body: "Old issue",
            labels: [{ name: "bug", color: "d73a4a" }],
          });
        }
        throw new Error(`unexpected URL: ${u}`);
      })
    );

    const registry = new CodeHostRegistry().register(gitee);
    const service = new CodeHostAgentService({ registry, getLocale: () => "en-US" });

    const found = await gitee.findPullForBranch(
      { provider: "gitee", host: "gitee.com", repo: "org/repo" },
      "feat/g6"
    );
    expect(found?.key).toBe("11");

    const details = await service.viewPull({ url: found!.url });
    expect(details.isDraft).toBe(true);
    expect(details.review).toBe("PENDING");
    expect(details.canMergeCheck).toBe(false);
    expect(details.checksSummary).toEqual({ passed: 1, failed: 0, pending: 0 });
    expect(details.commentsList?.find((c) => c.id === "1")).toMatchObject({
      category: "review_thread",
      path: "src/a.ts",
      line: 42,
      isResolved: false,
      isBot: false,
    });
    expect(details.commentsList?.find((c) => c.id === "2")).toMatchObject({
      category: "issue_comment",
      isBot: true,
    });

    const detail = await service.viewIssue({ url: "https://gitee.com/oschina/git-osc/issues/i4" });
    expect(detail.key).toBe("I4");
    expect(detail.state).toBe("in_progress");
    expect(detail.rawState).toBe("In progress");
    expect(requestedUrls.some((u) => u.endsWith("/repos/oschina/git-osc/issues/I4"))).toBe(true);
  });
});

describe("CodeHostAgentService provider routing, redaction & git repo inspection", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("infers GitHub/Gitee repos from cwd and rejects phishing/invalid paths", { timeout: 20_000 }, async () => {
    const ghDir = createTempGitRepo("https://github.com/octocat/hello-world.git", "feat/gh");
    const geDir = createTempGitRepo("git@gitee.com:org/demo.git", "feat/ge");
    const evilDir = createTempGitRepo("https://gitee.com.evil.org/org/demo.git", "main");
    tempDirs.push(ghDir, geDir, evilDir);

    const db = openDaemonDatabase(":memory:");
    const store = new CredentialStore(db);
    const registry = new CodeHostRegistry();
    registry.register(createGitHubProvider({ gitHosts: makeFakeGitHostService() }));
    registry.register(createGiteeProvider({ credentialStore: store, env: {} }));

    const ghCtx = await inspectGitRepoForCodeHost(ghDir, registry);
    expect(ghCtx.repoRef).toEqual({ provider: "github", host: "github.com", repo: "octocat/hello-world" });
    expect(ghCtx.currentBranch).toBe("feat/gh");

    const geCtx = await inspectGitRepoForCodeHost(geDir, registry);
    expect(geCtx.repoRef).toEqual({ provider: "gitee", host: "gitee.com", repo: "org/demo" });
    expect(geCtx.currentBranch).toBe("feat/ge");

    await expect(inspectGitRepoForCodeHost(evilDir, registry)).rejects.toMatchObject({ code: "invalid" });
    await expect(inspectGitRepoForCodeHost("relative/path", registry)).rejects.toMatchObject({ code: "invalid" });

    // Unconfigured Gitee returns a clear "not connected" error.
    const service = new CodeHostAgentService({ registry, getLocale: () => "zh-CN" });
    await expect(
      service.viewIssue({ url: "https://gitee.com/org/demo/issues/il36bw" })
    ).rejects.toThrow(formatMessage("codeHost.giteeNotConnected", "zh-CN"));
  });

  it("redacts check annotations and linked issues in viewPull output", async () => {
    const registry = new CodeHostRegistry();
    registry.register({
      ...createGitHubProvider({ gitHosts: makeFakeGitHostService() }),
      readPull: async () => ({
        account: "octocat",
        details: {
          provider: "github",
          host: "github.com",
          repo: "octocat/hello",
          kind: "pull",
          key: "55",
          number: 55,
          url: "https://github.com/octocat/hello/pull/55?access_token=tok_url",
          title: "PR ghp_secretTitleToken",
          state: "open",
          rawState: "OPEN",
          updatedAt: "",
          comments: 0,
          checksList: [
            {
              id: "1",
              name: "ci",
              kind: "check_run",
              status: "COMPLETED",
              conclusion: "FAILURE",
              annotations: [
                {
                  title: "err ghp_annTitle",
                  message: "Authorization: token deadbeef1234",
                  rawDetails: "https://gitee.com/api/v5/user?access_token=rawtok",
                },
              ],
            },
          ],
          linkedIssues: [
            {
              key: "12",
              title: "Issue ghp_issueTok",
              url: "https://gitee.com/org/repo/issues/I4?access_token=issuetok",
            },
          ],
        },
      }),
    });
    const service = new CodeHostAgentService({ registry, getLocale: () => "en-US" });
    const details = await service.viewPull({ url: "https://github.com/octocat/hello/pull/55" });
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain("tok_url");
    expect(serialized).not.toContain("ghp_secretTitleToken");
    expect(serialized).not.toContain("ghp_annTitle");
    expect(serialized).not.toContain("deadbeef1234");
    expect(serialized).not.toContain("rawtok");
    expect(serialized).not.toContain("ghp_issueTok");
    expect(serialized).not.toContain("issuetok");
  });

  it("appends local git push credential hint on PR creation failures and rejects invalid base branch", async () => {
    const createPullFn = vi.fn(async () => {
      throw new CodeHostError("invalid", "head sha not found ghp_supersecret123", "github", 422);
    });
    const registry = new CodeHostRegistry();
    registry.register(
      createGitHubProvider({
        gitHosts: makeFakeGitHostService(),
        createPullFn,
      })
    );
    const service = new CodeHostAgentService({
      registry,
      getLocale: () => "en-US",
      inspectGitRepo: async () => ({
        cwd: "/mock",
        repoRef: { provider: "github", host: "github.com", repo: "octocat/hello" },
        provider: registry.get("github")!,
        currentBranch: "feat/x",
        defaultBaseBranch: "main",
      }),
    });

    await expect(
      service.prepareCreatePull({ cwd: "/mock", title: "Hello", base: "--evil" })
    ).rejects.toMatchObject({ code: "invalid" });

    const prepared = await service.prepareCreatePull({ cwd: "/mock", title: "Hello", draft: true });
    await expect(service.executeCreatePull(prepared)).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof CodeHostError)) return false;
      return (
        !err.message.includes("ghp_supersecret123") &&
        err.message.includes(formatMessage("codeHost.gitPushCredentialHint", "en-US"))
      );
    });
  });

  it("maps rate-limit and enterprise forbidden errors from Gitee", async () => {
    const gitee = makeConfiguredGiteeProvider(
      vi.fn<typeof fetch>(async (url) => {
        if (String(url).includes("/issues/I4")) {
          return jsonResponse({ message: "429 too many requests" }, 429);
        }
        return jsonResponse({ message: "404 Not Found" }, 404);
      })
    );
    const registry = new CodeHostRegistry().register(gitee);
    const service = new CodeHostAgentService({ registry, getLocale: () => "zh-CN" });
    await expect(service.viewIssue({ url: "https://gitee.com/org/repo/issues/i4" })).rejects.toMatchObject({
      code: "rate",
    });
    await expect(service.viewIssue({ url: "https://gitee.com/ent/private/issues/IL36BW" })).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("CollabEngine confirmation & auto-approve ceiling for code_host_* tools", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let channelId: string;
  let botId: string;
  let createPullSpy: ReturnType<typeof vi.fn>;
  let commentPullSpy: ReturnType<typeof vi.fn>;
  let readPullSpy: ReturnType<typeof vi.fn>;
  let getIssueSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-g6-collab-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      gitHostService: makeFakeGitHostService(),
    });
    const bot = daemon.botRegistry.createBot({
      name: "Dev",
      avatar: "🤖",
      role: "dev",
      persona: "dev",
      isMaster: false,
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: tmpDir,
      approvalPolicy: "auto-safe",
      sessionApprovalPolicy: "auto-safe",
      extraMcpServers: [],
    });
    botId = bot.id;
    const ch = daemon.collabEngine.createChannel({
      type: "dm",
      name: "Dev DM",
      memberBotIds: [botId],
      workspaceRoot: tmpDir,
      maxHops: 4,
    });
    channelId = ch.id;

    createPullSpy = vi.fn(async () => ({
      provider: "github" as const,
      host: "github.com",
      repo: "octocat/hello",
      key: "55",
      number: 55,
      url: "https://github.com/octocat/hello/pull/55",
      title: "G6 PR",
      state: "open" as const,
    }));
    commentPullSpy = vi.fn(async () => ({ ok: true as const, url: "https://github.com/octocat/hello/pull/55#comment" }));
    readPullSpy = vi.fn(async () => ({
      account: "octocat",
      details: {
        provider: "github" as const,
        host: "github.com",
        repo: "octocat/hello",
        kind: "pull" as const,
        key: "55",
        number: 55,
        url: "https://github.com/octocat/hello/pull/55",
        title: "G6 PR",
        state: "open" as const,
        rawState: "OPEN",
        updatedAt: "",
        comments: 0,
      },
    }));
    getIssueSpy = vi.fn(async () => ({
      provider: "github" as const,
      host: "github.com",
      key: "12",
      number: 12,
      title: "Demo Issue",
      state: "open" as const,
      rawState: "OPEN",
      url: "https://github.com/octocat/hello/issues/12",
      author: "octocat",
      labels: [],
      assignees: [],
      commentsCount: 0,
      updatedAt: "",
      body: "Body",
      comments: [],
    }));

    const findPullSpy = vi.fn(async () => ({
      provider: "github" as const,
      host: "github.com",
      repo: "octocat/hello",
      kind: "pull" as const,
      key: "55",
      number: 55,
      url: "https://github.com/octocat/hello/pull/55",
    }));
    const registry = new CodeHostRegistry();
    registry.register({
      ...createGitHubProvider({ gitHosts: makeFakeGitHostService() }),
      findPullForBranch: findPullSpy,
      createPull: createPullSpy,
      commentPull: commentPullSpy,
      readPull: readPullSpy,
      getIssue: getIssueSpy,
    });
    registry.register(
      makeConfiguredGiteeProvider(
        vi.fn<typeof fetch>(async (url, init) => {
          const method = init?.method ?? "GET";
          if (method === "POST" && String(url).endsWith("/pulls")) {
            return jsonResponse({
              number: 88,
              title: "Gitee G6 PR",
              state: "open",
              html_url: "https://gitee.com/org/demo/pulls/88",
            });
          }
          return jsonResponse({ default_branch: "main" });
        })
      )
    );
    daemon.collabEngine.setCodeHostAgentService(
      new CodeHostAgentService({
        registry,
        getLocale: () => "en-US",
        inspectGitRepo: async (cwd) => ({
          cwd,
          repoRef: cwd.endsWith("gitee")
            ? { provider: "gitee", host: "gitee.com", repo: "org/demo" }
            : { provider: "github", host: "github.com", repo: "octocat/hello" },
          provider: registry.get(cwd.endsWith("gitee") ? "gitee" : "github")!,
          currentBranch: "feat/g6",
          defaultBaseBranch: "main",
        }),
      })
    );
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function waitForNextApproval(): Promise<ApprovalRecord> {
    return new Promise((resolve) => {
      const off = daemon.eventBus.subscribe((envelope) => {
        if (envelope.channelId === channelId && envelope.event.type === "approval.requested") {
          off();
          resolve(envelope.event.approval);
        }
      });
    });
  }

  it("gates code_host_pr_create behind mandatory confirmation, redacts secrets, and exposes side-effect fields", async () => {
    const ctx = { botId, channelId, traceId: "trc_1", hopDepth: 0, issuedAt: Date.now() };

    const deniedApprovalPromise = waitForNextApproval();
    const deniedCall = daemon.collabEngine.codeHostPrCreate(ctx, {
      cwd: tmpDir,
      title: "G6 PR ghp_secretInTitle",
      issue: "IL36BW",
      pruneSourceBranch: true,
      closeRelatedIssue: true,
    });
    const deniedReq = await deniedApprovalPromise;
    expect(deniedReq.actionType).toBe("mcp_tool");
    expect(deniedReq.detail.toolName).toBe("code_host_pr_create");
    expect(deniedReq.summary).not.toContain("ghp_secretInTitle");
    expect(JSON.stringify(deniedReq.detail)).not.toContain("ghp_secretInTitle");
    expect(deniedReq.detail).toMatchObject({
      issue: "IL36BW",
      pruneSourceBranch: true,
      closeRelatedIssue: true,
    });
    await daemon.approvalHub.decide(deniedReq.id, "deny");
    const deniedRes = await deniedCall;
    expect(deniedRes).toMatchObject({ ok: false, executed: false, status: "denied" });
    expect(createPullSpy).not.toHaveBeenCalled();

    const allowedApprovalPromise = waitForNextApproval();
    const allowedCall = daemon.collabEngine.codeHostPrCreate(ctx, { cwd: tmpDir, title: "G6 PR" });
    const allowedReq = await allowedApprovalPromise;
    await daemon.approvalHub.decide(allowedReq.id, "allow");
    const allowedRes = await allowedCall;
    expect(allowedRes).toMatchObject({
      ok: true,
      executed: true,
      url: "https://github.com/octocat/hello/pull/55",
      number: 55,
    });
    expect(createPullSpy).toHaveBeenCalledTimes(1);

    // Gitee end-to-end PR creation through CollabEngine + approval card.
    const giteeApprovalPromise = waitForNextApproval();
    const giteeCall = daemon.collabEngine.codeHostPrCreate(ctx, {
      cwd: path.join(tmpDir, "gitee"),
      title: "Gitee G6 PR",
      issue: "il36bw",
    });
    const giteeReq = await giteeApprovalPromise;
    expect(giteeReq.detail.provider).toBe("gitee");
    await daemon.approvalHub.decide(giteeReq.id, "allow");
    const giteeRes = await giteeCall;
    expect(giteeRes).toMatchObject({
      ok: true,
      executed: true,
      provider: "gitee",
      number: 88,
      url: "https://gitee.com/org/demo/pulls/88",
    });
  });

  it("requires confirmation by default for code_host_pr_comment, honors auto-approve, redacts preview, and respects ask-all ceiling", async () => {
    const ctx = { botId, channelId, traceId: "trc_2", hopDepth: 0, issuedAt: Date.now() };
    const prUrl = "https://github.com/octocat/hello/pull/55";

    // Over-limit Gitee comment fails BEFORE creating an approval card.
    const onApproval = vi.fn();
    const off = daemon.eventBus.subscribe((envelope) => {
      if (envelope.channelId === channelId && envelope.event.type === "approval.requested") onApproval(envelope);
    });
    try {
      await expect(
        daemon.collabEngine.codeHostPrComment(ctx, {
          url: "https://gitee.com/org/demo/pulls/88",
          body: "x".repeat(GITEE_MAX_COMMENT_LENGTH + 1),
        })
      ).rejects.toMatchObject({ code: "invalid" });
      expect(onApproval).not.toHaveBeenCalled();
    } finally {
      off();
    }

    // Default: requires confirmation; deny blocks execution; preview redacted.
    const defaultReqPromise = waitForNextApproval();
    const defaultCall = daemon.collabEngine.codeHostPrComment(ctx, {
      url: prUrl,
      body: "LGTM Authorization: token supersecret123",
    });
    const defaultReq = await defaultReqPromise;
    expect(defaultReq.summary).not.toContain("supersecret123");
    expect(JSON.stringify(defaultReq.detail)).not.toContain("supersecret123");
    await daemon.approvalHub.decide(defaultReq.id, "deny");
    expect(await defaultCall).toMatchObject({ ok: false, executed: false, status: "denied" });
    expect(commentPullSpy).not.toHaveBeenCalled();

    // User enables auto-approve while bot/session policy is auto-safe -> skips confirmation.
    daemon.settingsStore.updateSettings({ git: { codeHostPrCommentAutoApprove: true } });
    const autoRes = await daemon.collabEngine.codeHostPrComment(ctx, { url: prUrl, body: "Auto LGTM" });
    expect(autoRes).toMatchObject({ ok: true, executed: true, auto_approved: true });
    expect(commentPullSpy).toHaveBeenCalledTimes(1);

    // Session policy set to ask-all -> MUST still ask (no privilege escalation).
    await daemon.collabEngine.updateSessionConfig(channelId, { approvalPolicy: "ask-all" });
    const askAllReqPromise = waitForNextApproval();
    const askAllCall = daemon.collabEngine.codeHostPrComment(ctx, { url: prUrl, body: "Needs confirm" });
    const askAllReq = await askAllReqPromise;
    await daemon.approvalHub.decide(askAllReq.id, "deny");
    expect(await askAllCall).toMatchObject({ ok: false, executed: false, status: "denied" });
    expect(commentPullSpy).toHaveBeenCalledTimes(1);

    // Session policy explicitly set to full-auto (and bot allows auto-safe) -> skips confirmation.
    await daemon.collabEngine.updateSessionConfig(channelId, { approvalPolicy: "full-auto" });
    const fullAutoRes = await daemon.collabEngine.codeHostPrComment(ctx, { url: prUrl, body: "Full auto LGTM" });
    expect(fullAutoRes).toMatchObject({ ok: true, executed: true, auto_approved: true });
    expect(commentPullSpy).toHaveBeenCalledTimes(2);
  });

  it("executes read-only code_host_pr_view and code_host_issue_view without confirmation", async () => {
    const ctx = { botId, channelId, traceId: "trc_3", hopDepth: 0, issuedAt: Date.now() };
    const onApproval = vi.fn();
    const off = daemon.eventBus.subscribe((envelope) => {
      if (envelope.channelId === channelId && envelope.event.type === "approval.requested") onApproval(envelope);
    });
    try {
      const pr = await daemon.collabEngine.codeHostPrView(ctx, { cwd: tmpDir });
      const issue = await daemon.collabEngine.codeHostIssueView(ctx, {
        url: "https://github.com/octocat/hello/issues/12",
      });
      expect(pr).toMatchObject({ ok: true, pull: { number: 55 } });
      expect(issue).toMatchObject({ ok: true, issue: { number: 12 } });
      expect(onApproval).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });
});
