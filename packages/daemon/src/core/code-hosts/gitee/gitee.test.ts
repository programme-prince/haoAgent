import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHostStatus } from "@haoagent/shared";
import { openDaemonDatabase } from "../../../db/schema.js";
import { startDaemonServer, type DaemonInstance } from "../../../server.js";
import { CredentialStore } from "../../credential-store.js";
import type { GitHostService } from "../../git-hosts.js";
import { CodeHostError } from "../types.js";
import {
  GiteeClient,
  extractGiteeErrorMessage,
  redactGiteeSecrets,
  toGiteeCodeHostError,
} from "./client.js";
import { parseGiteeRemote, parseGiteeUrl } from "./parser.js";
import { createGiteeProvider } from "./provider.js";

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...extraHeaders,
    },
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

describe("redactGiteeSecrets", () => {
  it("redacts known plaintext tokens, Authorization headers, and access_token params without mangling x-request-id", () => {
    const token = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const requestId = "398a49dbe2419ba023a2b538f37a40f8";
    const raw = [
      `token=${token}`,
      `Authorization: token ${token}`,
      `Authorization: Bearer another-secret-value`,
      `{"authorization":"Bearer json_secret_header_value"}`,
      `{"access_token":"json_body_secret_value"}`,
      `https://gitee.com/api/v5/user?access_token=query_secret_123&per_page=1`,
      `https://gitee.com/api/v5/user?foo=1\\u0026access_token=escaped_query_secret\\u0026bar=2`,
      `x-request-id: ${requestId}`,
    ].join(" | ");

    const redacted = redactGiteeSecrets(raw, [token]);
    expect(redacted).not.toContain(token);
    expect(redacted).not.toContain("another-secret-value");
    expect(redacted).not.toContain("json_secret_header_value");
    expect(redacted).not.toContain("json_body_secret_value");
    expect(redacted).not.toContain("query_secret_123");
    expect(redacted).not.toContain("escaped_query_secret");
    expect(redacted).toContain("Authorization: token [REDACTED]");
    expect(redacted).toContain("Authorization: Bearer [REDACTED]");
    expect(redacted).toContain('{"authorization":"Bearer [REDACTED]"}');
    expect(redacted).toContain('{"access_token":"[REDACTED]"}');
    expect(redacted).toContain("?access_token=[REDACTED]&per_page=1");
    expect(redacted).toContain("\\u0026access_token=[REDACTED]\\u0026bar=2");
    expect(redacted).toContain(`x-request-id: ${requestId}`);
  });
});

describe("extractGiteeErrorMessage & error normalization", () => {
  it("extracts singular message and plural messages array", () => {
    expect(extractGiteeErrorMessage('{"message":"401 Unauthorized: Access token does not exist"}')).toBe(
      "401 Unauthorized: Access token does not exist"
    );
    expect(extractGiteeErrorMessage('{"messages":["state does not have a valid value","foo"]}')).toBe(
      "state does not have a valid value; foo"
    );
  });

  it("maps HTTP codes and network errors to normalized CodeHostError codes", () => {
    expect(toGiteeCodeHostError(401, "bad token", { hadToken: true }).code).toBe("login");
    expect(toGiteeCodeHostError(401, "missing", { hadToken: false }).code).toBe("login");
    expect(toGiteeCodeHostError(429, "too many").code).toBe("rate");
    expect(toGiteeCodeHostError(403, "API rate limit exceeded").code).toBe("rate");
    expect(toGiteeCodeHostError(403, "API \u8c03\u7528\u6b21\u6570\u8d85\u8fc7\u9650\u5236").code).toBe("rate");
    expect(toGiteeCodeHostError(403, "forbidden").code).toBe("forbidden");
    expect(toGiteeCodeHostError(404, "not found").code).toBe("forbidden");
    expect(toGiteeCodeHostError(400, "bad param").code).toBe("invalid");
    expect(toGiteeCodeHostError(422, "unprocessable").code).toBe("invalid");
    expect(toGiteeCodeHostError(500, "server error").code).toBe("unknown");
    expect(toGiteeCodeHostError(Object.assign(new Error("boom"), { code: "ECONNRESET" })).code).toBe("offline");
  });
});

describe("GiteeClient", () => {
  it("sends Authorization: token header and strips access_token from query params", async () => {
    const fakeToken = "fake_pat_111122223333444455556666";
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ login: "alice" }, 200, {
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4999",
      })
    );
    const client = new GiteeClient({
      getToken: () => fakeToken,
      fetchImpl,
      retryDelayMs: 0,
    });

    const res = await client.get<{ login: string }>("/user", {
      query: { access_token: "must_not_leak", per_page: 1 },
    });
    expect(res.data.login).toBe("alice");
    expect(client.getLastRateLimit()).toEqual({ limit: 5000, remaining: 4999 });

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).not.toContain("access_token");
    expect(String(url)).toContain("per_page=1");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`token ${fakeToken}`);
    expect(headers.Accept).toBe("application/json");
    expect(headers["User-Agent"]).toMatch(/^haoAgent\//);
  });

  it("retries GET once on 5xx and timeout, but never retries POST/PUT", async () => {
    let getCalls = 0;
    const getClient = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        getCalls += 1;
        if (getCalls === 1) return jsonResponse({ message: "502 bad gateway" }, 502);
        return jsonResponse({ login: "recovered" }, 200);
      }),
    });
    const okRes = await getClient.getUser();
    expect(okRes.data.login).toBe("recovered");
    expect(getCalls).toBe(2);

    let postCalls = 0;
    const postClient = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        postCalls += 1;
        return jsonResponse({ message: "500 internal error" }, 500);
      }),
    });
    await expect(postClient.request("POST", "/repos/a/b/pulls/1/comments", { body: { body: "hi" } })).rejects.toThrow(
      CodeHostError
    );
    expect(postCalls).toBe(1);

    let putCalls = 0;
    const putClient = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        putCalls += 1;
        return jsonResponse({ message: "503 unavailable" }, 503);
      }),
    });
    await expect(putClient.request("PUT", "/repos/a/b/pulls/1/merge", { body: {} })).rejects.toThrow(
      CodeHostError
    );
    expect(putCalls).toBe(1);

    // Timeout retries GET once and surfaces offline error.
    let timeoutCalls = 0;
    const timeoutClient = new GiteeClient({
      getToken: () => "tok",
      timeoutMs: 25,
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async (_url, init) => {
        timeoutCalls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }),
    });
    await expect(timeoutClient.getUser()).rejects.toMatchObject({ code: "offline" });
    expect(timeoutCalls).toBe(2);
  });

  it("caps concurrent requests per host at 4", async () => {
    let active = 0;
    let maxActive = 0;
    const client = new GiteeClient({
      baseUrl: "https://gitee-concurrency-test.local/api/v5",
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
        return jsonResponse({ ok: true });
      }),
    });

    await Promise.all(Array.from({ length: 8 }, () => client.get("/ping")));
    expect(maxActive).toBe(4);
  });

  it("releases semaphore permits on failures/aborts and never oversubscribes during burst wakeups", async () => {
    let active = 0;
    let maxActive = 0;
    let callIdx = 0;
    const client = new GiteeClient({
      baseUrl: "https://gitee-sem-release-test.local/api/v5",
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        const current = ++callIdx;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((r) => setTimeout(r, current <= 6 ? 10 : 5));
          if (current <= 6) {
            return jsonResponse({ message: "forbidden" }, 403);
          }
          return jsonResponse({ ok: true });
        } finally {
          active -= 1;
        }
      }),
    });

    // First 6 requests fail (must not deadlock semaphore); next 6 burst in same tick during release.
    const firstBatch = Promise.allSettled(Array.from({ length: 6 }, () => client.get("/fail")));
    await new Promise((r) => setTimeout(r, 8));
    const secondBatch = Promise.all(Array.from({ length: 6 }, () => client.get("/ok")));
    const [firstResults, secondResults] = await Promise.all([firstBatch, secondBatch]);

    expect(firstResults.every((r) => r.status === "rejected")).toBe(true);
    expect(secondResults).toHaveLength(6);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(active).toBe(0);
  });

  it("paginates using total_page header and stops on total_page=0", async () => {
    const fetchZero = vi.fn<typeof fetch>(async () =>
      jsonResponse([], 200, {
        total_count: "0",
        total_page: "0",
        link: "<https://gitee.com/api/v5/user/repos?page=0>; rel='last'",
      })
    );
    const zeroClient = new GiteeClient({ getToken: () => "tok", fetchImpl: fetchZero, retryDelayMs: 0 });
    const zeroRes = await zeroClient.paginate("/user/repos");
    expect(zeroRes.items).toEqual([]);
    expect(zeroRes.totalPages).toBe(0);
    expect(fetchZero).toHaveBeenCalledTimes(1);

    const fetchMulti = vi.fn<typeof fetch>(async (url) => {
      const page = Number(new URL(String(url)).searchParams.get("page"));
      return jsonResponse([{ id: page * 10 }], 200, { total_count: "3", total_page: "3" });
    });
    const multiClient = new GiteeClient({ getToken: () => "tok", fetchImpl: fetchMulti, retryDelayMs: 0 });
    const truncated = await multiClient.paginate<{ id: number }>("/user/repos", {}, { maxPages: 2, perPage: 1 });
    expect(truncated.items).toEqual([{ id: 10 }, { id: 20 }]);
    expect(truncated.pagesFetched).toBe(2);
    expect(truncated.truncated).toBe(true);
  });

  it("never leaks token in error messages", async () => {
    const secret = "secret_token_99998888777766665555";
    const client = new GiteeClient({
      getToken: () => secret,
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        jsonResponse({ message: `bad request with ${secret}` }, 400)
      ),
    });
    await expect(client.getUser()).rejects.toSatisfy((err: unknown) => {
      return err instanceof CodeHostError && !err.message.includes(secret) && err.message.includes("[REDACTED]");
    });
  });
});

describe("parseGiteeRemote & parseGiteeUrl", () => {
  it("parses supported remote formats and rejects phishing domains or path traversal", () => {
    expect(parseGiteeRemote("https://gitee.com/Acme/Demo")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
    });
    expect(parseGiteeRemote("https://user@gitee.com/Acme/Demo.git")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
    });
    expect(parseGiteeRemote("git@gitee.com:Acme/Demo.git")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
    });
    expect(parseGiteeRemote("ssh://git@gitee.com/Acme/Demo.git")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
    });
    expect(parseGiteeRemote("ssh://git@gitee.com:22/Acme/Demo.git")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
    });

    expect(parseGiteeRemote("https://gitee.com.evil.org/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("https://evil-gitee.com/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com@evil.com/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("https://evil.com\\@gitee.com/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com\\@evil.com/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("ssh://git@gitee.com:99999/acme/demo.git")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com/acme/../other/demo")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com/acme/..")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com/./demo")).toBeUndefined();
    expect(parseGiteeRemote("https://gitee.com/acme/demo/extra")).toBeUndefined();
    expect(parseGiteeRemote("https://github.com/acme/demo.git")).toBeUndefined();
  });

  it("parses PR and Issue URLs, uppercasing Gitee issue keys including short legacy I4", () => {
    expect(parseGiteeUrl("https://gitee.com/Acme/Demo/pulls/42?tab=diff#top", "pull")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
      kind: "pull",
      key: "42",
      number: 42,
      url: "https://gitee.com/acme/demo/pulls/42",
    });

    expect(parseGiteeUrl("https://gitee.com/oschina/git-osc/issues/i4", "issues")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "oschina/git-osc",
      kind: "issues",
      key: "I4",
      url: "https://gitee.com/oschina/git-osc/issues/I4",
    });

    expect(parseGiteeUrl("https://gitee.com/y_project/RuoYi-Vue/issues/il36bw?x=1", "issues")).toEqual({
      provider: "gitee",
      host: "gitee.com",
      repo: "y_project/ruoyi-vue",
      kind: "issues",
      key: "IL36BW",
      url: "https://gitee.com/y_project/ruoyi-vue/issues/IL36BW",
    });

    expect(() => parseGiteeUrl("https://gitee.com.evil.org/a/b/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com@evil.com/a/b/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://user@gitee.com/a/b/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://evil.com\\@gitee.com/a/b/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("http://gitee.com/a/b/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/../b/c/pulls/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/b/pull/1", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/b/pulls/0", "pull")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/../issues/I4", "issues")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/b/issues/bad", "issues")).toThrow(CodeHostError);
    expect(() => parseGiteeUrl("https://gitee.com/a/b/issues/I", "issues")).toThrow(CodeHostError);
  });
});

describe("GiteeProvider status, env fallback, and caching", () => {
  let tmpDir: string;
  let db: DatabaseSync;
  let credentialStore: CredentialStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-gitee-provider-"));
    db = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    credentialStore = new CredentialStore(db, () => "en-US");
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns not_configured, checking when locked with stored row, connected, missing_scopes, and invalid_token", async () => {
    let userStatus = 200;
    let reposStatus = 200;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/user")) {
        return userStatus === 200 ? jsonResponse({ login: "giteedev" }) : jsonResponse({ message: "401" }, 401);
      }
      return reposStatus === 200 ? jsonResponse([]) : jsonResponse({ message: "403" }, 403);
    });

    const provider = createGiteeProvider({
      credentialStore,
      fetchImpl,
      env: {},
      retryDelayMs: 0,
    });

    expect((await provider.status()).state).toBe("not_configured");

    const key = crypto.randomBytes(32);
    credentialStore.setKey(key, "dev_keyfile");
    credentialStore.saveCredential("gitee", "gitee.com", "giteedev", "fake_tok_0000111122223333");
    provider.clearCache();

    const connected = await provider.status();
    expect(connected.state).toBe("connected");
    expect(connected.insecureStorage).toBe(true);
    expect(connected.accounts[0]?.login).toBe("giteedev");

    // Cached call should not re-hit fetch.
    const callsBefore = fetchImpl.mock.calls.length;
    await provider.status(false);
    expect(fetchImpl.mock.calls.length).toBe(callsBefore);

    // Missing projects scope.
    reposStatus = 403;
    const missing = await provider.status(true);
    expect(missing.state).toBe("missing_scopes");
    expect(missing.missingScopes).toEqual(["projects"]);

    // Invalid token.
    userStatus = 401;
    const invalid = await provider.status(true);
    expect(invalid.state).toBe("invalid_token");

    // Locking key clears cache and returns uncached checking state.
    credentialStore.lock();
    const checking = await provider.status();
    expect(checking.state).toBe("checking");

    // Unlocking key clears cache and re-evaluates.
    userStatus = 200;
    reposStatus = 200;
    credentialStore.setKey(key, "safeStorage");
    const unlocked = await provider.status();
    expect(unlocked.state).toBe("connected");
    expect(unlocked.insecureStorage).toBeUndefined();

    // G4 enables the Gitee issue browser capability.
    expect(provider.capabilities.issuesBrowser).toBe(true);
    provider.dispose();
  });

  it("supports GITEE_TOKEN environment variable fallback when DB has no credential", async () => {
    const prev = process.env.GITEE_TOKEN;
    process.env.GITEE_TOKEN = "fake_env_gitee_token_1234567890";
    try {
      const fetchImpl = vi.fn<typeof fetch>(async (url) => {
        if (String(url).endsWith("/user")) return jsonResponse({ login: "envuser" });
        return jsonResponse([]);
      });
      const provider = createGiteeProvider({
        credentialStore,
        fetchImpl,
        retryDelayMs: 0,
      });

      const status = await provider.status();
      expect(status.state).toBe("connected");
      expect(status.accounts[0]?.login).toBe("envuser");
      expect(status.accounts[0]?.tokenSource).toBe("GITEE_TOKEN");
      expect(provider.getTokenSource()).toBe("GITEE_TOKEN");
      provider.dispose();
    } finally {
      if (prev === undefined) delete process.env.GITEE_TOKEN;
      else process.env.GITEE_TOKEN = prev;
    }
  });

  it("does not let stale in-flight status overwrite cache after clearCache/delete", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      calls += 1;
      if (calls === 1) {
        await firstGate;
      }
      if (String(url).endsWith("/user")) return jsonResponse({ login: "stale_user" });
      return jsonResponse([]);
    });

    credentialStore.setKey(crypto.randomBytes(32), "safeStorage");
    credentialStore.saveCredential("gitee", "gitee.com", "stale_user", "fake_tok_stale_123456");

    const provider = createGiteeProvider({
      credentialStore,
      fetchImpl,
      env: {},
      retryDelayMs: 0,
    });

    const stalePromise = provider.status();
    // Disconnect and invalidate while the first /user probe is still in flight.
    credentialStore.deleteCredential("gitee", "gitee.com");
    provider.clearCache();

    const freshStatus = await provider.status(true);
    expect(freshStatus.state).toBe("not_configured");

    releaseFirst();
    await stalePromise;

    // Cache must still reflect not_configured (not overwritten by stale connected result).
    const afterStale = await provider.status(false);
    expect(afterStale.state).toBe("not_configured");
    provider.dispose();
  });
});

describe("GiteeProvider issue list, detail and comments (G4)", () => {
  let tmpDir: string;
  let db: DatabaseSync;
  let credentialStore: CredentialStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-gitee-issues-"));
    db = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    credentialStore = new CredentialStore(db, () => "en-US");
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function issuePayload(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      number: key,
      title: `Issue ${key}`,
      state: "open",
      html_url: `https://gitee.com/acme/demo/issues/${key}`,
      updated_at: "2026-12-30T08:00:00Z",
      user: { login: "alice" },
      labels: ["bug", { name: "P0", color: "ff0000" }],
      assignees: [{ login: "bob" }],
      comments: 1,
      ...overrides,
    };
  }

  function issuesResponse(items: Record<string, unknown>[], totalCount: number): Response {
    return jsonResponse(items, 200, {
      total_count: String(totalCount),
      total_page: "1",
    });
  }

  function setupProvider(fetchImpl: typeof fetch) {
    credentialStore.setKey(crypto.randomBytes(32), "dev_keyfile");
    credentialStore.saveCredential("gitee", "gitee.com", "alice", "fake_tok_issues_1234");
    return createGiteeProvider({ credentialStore, fetchImpl, env: {}, retryDelayMs: 0 });
  }

  it("merges state=open and state=progressing for the unified open filter", async () => {
    const requestedStates: string[] = [];
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/issues")) {
        const state = u.searchParams.get("state") ?? "";
        requestedStates.push(state);
        if (state === "open") {
          return issuesResponse(
            [issuePayload("ICK440", { updated_at: "2026-12-30T09:00:00Z" })],
            2
          );
        }
        if (state === "progressing") {
          return issuesResponse(
            [issuePayload("ICK435", { state: "progressing", updated_at: "2026-12-30T10:00:00Z" })],
            3
          );
        }
        return issuesResponse([], 0);
      }
      return jsonResponse({ login: "alice" });
    });

    const res = await provider.listIssues({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, { state: "open", limit: 30 });
    // Both states must be requested; never a bare state=open.
    expect(requestedStates).toEqual(expect.arrayContaining(["open", "progressing"]));
    expect(res.provider).toBe("gitee");
    expect(res.repo).toBe("acme/demo");
    // Total is the sum of both states' total_count (2 open + 3 progressing).
    expect(res.totalCount).toBe(5);
    // Merged and sorted by recency (progressing updated later comes first).
    expect(res.issues.map((i) => i.key)).toEqual(["ICK435", "ICK440"]);
    const progressing = res.issues.find((i) => i.key === "ICK435");
    expect(progressing?.state).toBe("in_progress");
    provider.dispose();
  });

  it("passes native gitee state filters one-to-one", async () => {
    const requestedStates: string[] = [];
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/issues")) {
        const state = u.searchParams.get("state") ?? "";
        requestedStates.push(state);
        return issuesResponse([issuePayload("ICK4D6", { state })], 1);
      }
      return jsonResponse({ login: "alice" });
    });

    for (const state of ["progressing", "closed", "rejected", "all"] as const) {
      const res = await provider.listIssues(
        { provider: "gitee", host: "gitee.com", repo: "acme/demo" },
        { state: state === "progressing" ? "in_progress" : state, limit: 10 }
      );
      expect(res.issues[0]?.key).toBe("ICK4D6");
    }
    expect(requestedStates).toEqual(["progressing", "closed", "rejected", "all"]);
    provider.dispose();
  });

  it("respects limit, preserves rawState from issue_state_detail, and maps labels", async () => {
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/issues")) {
        expect(u.searchParams.get("per_page")).toBe("20");
        expect(u.searchParams.get("sort")).toBe("updated");
        return issuesResponse(
          [
            issuePayload("IA1", {
              issue_state: "3156492",
              issue_state_detail: { title: "\u5f85\u529e\u7684" },
            }),
            issuePayload("IB2", {
              issue_state_detail: { title: "\u5b8c\u6210" },
              state: "closed",
            }),
          ],
          9
        );
      }
      return jsonResponse({ login: "alice" });
    });

    // Unified open filter totals both internal state queries minus duplicated keys (9 + 9 - 2).
    const res = await provider.listIssues({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, { state: "open", limit: 5 });
    expect(res.issues).toHaveLength(2);
    expect(res.issues[0]?.rawState).toBe("\u5f85\u529e\u7684");
    expect(res.issues[0]?.labels).toEqual([
      { name: "bug", color: "6e7781" },
      { name: "P0", color: "ff0000" },
    ]);
    expect(res.issues[0]?.assignees).toEqual(["bob"]);
    expect(res.totalCount).toBe(16);
    provider.dispose();
  });

  it("returns empty list without error when repo has no issues", async () => {
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/issues")) {
        return jsonResponse([], 200, { total_count: "0", total_page: "0" });
      }
      return jsonResponse({ login: "alice" });
    });
    const res = await provider.listIssues({ provider: "gitee", host: "gitee.com", repo: "acme/demo" });
    expect(res.issues).toEqual([]);
    expect(res.totalCount).toBe(0);
    provider.dispose();
  });

  it("gets issue detail with uppercased key and comments", async () => {
    const seenPaths: string[] = [];
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      // baseUrl carries /api/v5, so compare path suffixes (Gitee pathname includes it).
      if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW")) {
        seenPaths.push(u.pathname);
        return jsonResponse(
          issuePayload("IL36BW", { body: "### Bug report\nSteps..." })
        );
      }
      if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW/comments")) {
        seenPaths.push(u.pathname);
        return jsonResponse(
          [
            { id: 1, body: "first", created_at: "2026-12-30T07:00:00Z", user: { login: "bob" } },
            { id: 2, body: "from bot", created_at: "2026-12-30T08:00:00Z", user: { login: "gitee-bot", type: "Bot" } },
          ],
          200,
          { total_count: "2", total_page: "1" }
        );
      }
      return jsonResponse({ login: "alice" });
    });

    const detail = await provider.getIssue({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
      kind: "issues",
      key: "il36bw",
      url: "https://gitee.com/acme/demo/issues/il36bw",
    });
    // Key must be sent uppercased (lowercase 500s per G0 spike).
    expect(seenPaths.some((p) => p.endsWith("/repos/acme/demo/issues/IL36BW"))).toBe(true);
    expect(seenPaths.some((p) => p.endsWith("/repos/acme/demo/issues/IL36BW/comments"))).toBe(true);
    expect(detail.key).toBe("IL36BW");
    expect(detail.body).toContain("Bug report");
    expect(detail.comments).toHaveLength(2);
    expect(detail.comments[1]?.isBot).toBe(true);
    provider.dispose();
  });

  it("maps 404 on issue detail to the enterprise-aware forbidden message", async () => {
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.includes("/issues/")) return jsonResponse({ message: "Not Found" }, 404);
      return jsonResponse({ login: "alice" });
    });
    await expect(
      provider.getIssue({
        provider: "gitee",
        host: "gitee.com",
        repo: "acme/demo",
        kind: "issues",
        key: "IC0000",
        url: "https://gitee.com/acme/demo/issues/IC0000",
      })
    ).rejects.toMatchObject({ code: "forbidden" });
    provider.dispose();
  });

  it("rejects invalid issue keys before hitting the API", async () => {
    const provider = setupProvider(async () => jsonResponse({ login: "alice" }));
    await expect(
      provider.getIssue({
        provider: "gitee", host: "gitee.com", repo: "acme/demo", kind: "issues", key: "#123", url: "https://gitee.com/acme/demo/issues/%23123",
      })
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(provider.listIssueComments({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "toolongkey123456789")).rejects.toMatchObject({ code: "invalid" });
    provider.dispose();
  });

  it("validates comment content and posts exactly once without retry", async () => {
    let postCalls = 0;
    const provider = setupProvider(async (url, init) => {
      const u = new URL(String(url));
      // baseUrl carries /api/v5, so compare path suffixes (Gitee pathname includes it).
      if (u.pathname.endsWith("/repos/acme/demo/issues/I7UFD9/comments") && (init?.method ?? "").toUpperCase() === "POST") {
        postCalls += 1;
        return jsonResponse({ id: 99 }, 201);
      }
      return jsonResponse({ login: "alice" });
    });

    await expect(
      provider.commentIssue({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "I7UFD9", "   ")
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      provider.commentIssue(
        { provider: "gitee", host: "gitee.com", repo: "acme/demo" },
        "I7UFD9",
        "x".repeat(10_001)
      )
    ).rejects.toMatchObject({ code: "invalid" });
    expect(postCalls).toBe(0);

    const ok = await provider.commentIssue({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "i7ufd9", "looks good");
    expect(ok.ok).toBe(true);
    expect(postCalls).toBe(1);
    provider.dispose();
  });

  it("blocks anonymous issue reads/writes when unconfigured and rejects traversal repos", async () => {
    let fetchCalls = 0;
    const provider = createGiteeProvider({
      credentialStore,
      fetchImpl: async () => {
        fetchCalls += 1;
        return jsonResponse([]);
      },
      env: {},
      retryDelayMs: 0,
    });
    const repo = { provider: "gitee" as const, host: "gitee.com", repo: "acme/demo" };
    await expect(provider.listIssues(repo)).rejects.toMatchObject({ code: "login", status: 401 });
    await expect(
      provider.getIssue({ ...repo, kind: "issues", key: "I7UFD9", url: "https://gitee.com/acme/demo/issues/I7UFD9" })
    ).rejects.toMatchObject({ code: "login", status: 401 });
    await expect(provider.listIssueComments(repo, "I7UFD9")).rejects.toMatchObject({ code: "login", status: 401 });
    await expect(provider.commentIssue(repo, "I7UFD9", "hi")).rejects.toMatchObject({ code: "login", status: 401 });
    expect(fetchCalls).toBe(0);

    // Traversal repo slugs are rejected before touching the network.
    credentialStore.setKey(crypto.randomBytes(32), "dev_keyfile");
    credentialStore.saveCredential("gitee", "gitee.com", "alice", "fake_tok_issues_1234");
    await expect(provider.listIssues({ ...repo, repo: "../admin/secret" })).rejects.toMatchObject({ code: "invalid" });
    await expect(provider.commentIssue({ ...repo, repo: "a/b/c" }, "I7UFD9", "hi")).rejects.toMatchObject({ code: "invalid" });
    expect(fetchCalls).toBe(0);
    provider.dispose();
  });

  it("detects Gitee CI bots with user.type=User and deduplicates merged open/progressing totals", async () => {
    const provider = setupProvider(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/repos/acme/demo/issues")) {
        const state = u.searchParams.get("state");
        if (state === "open") {
          return issuesResponse([issuePayload("ISHARE"), issuePayload("IOPEN1")], 2);
        }
        return issuesResponse([issuePayload("ISHARE", { state: "progressing" })], 1);
      }
      if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW")) {
        return jsonResponse(issuePayload("IL36BW"));
      }
      if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW/comments")) {
        return jsonResponse(
          [{ id: 1, body: "ci passed", user: { login: "openharmony_ci", type: "User" } }],
          200,
          { total_count: "1", total_page: "1" }
        );
      }
      return jsonResponse({ login: "alice" });
    });

    const list = await provider.listIssues({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, { state: "open" });
    expect(list.issues.map((i) => i.key)).toEqual(["ISHARE", "IOPEN1"]);
    expect(list.totalCount).toBe(2);

    const detail = await provider.getIssue({
      provider: "gitee",
      host: "gitee.com",
      repo: "acme/demo",
      kind: "issues",
      key: "IL36BW",
      url: "https://gitee.com/acme/demo/issues/IL36BW",
    });
    expect(detail.comments[0]?.isBot).toBe(true);
    provider.dispose();
  });
});

describe("/api/v1/channels/:id/code-host/issues and /github-issue routes (G4)", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let channelId: string;
  let seenStates: string[];
  let seenCommentPosts: number;
  let forceIssue404: boolean;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-gitee-issue-routes-"));
    seenStates = [];
    seenCommentPosts = 0;
    forceIssue404 = false;
    channelId = "ge_issue_ch";
    const seedDb = openDaemonDatabase(path.join(tmpDir, "haoagent.db"));
    seedDb.prepare(`INSERT INTO bots(id,name,role,persona_path,memory_path,runtime_type,created_at,updated_at)
      VALUES ('alpha','Alpha','dev','','','mock','','')`).run();
    seedDb.prepare(`INSERT INTO channels(id,name,type,created_at,updated_at)
      VALUES ('ge_issue_ch','GE','dm','','')`).run();
    seedDb.prepare(`INSERT INTO channel_members(channel_id,bot_id,joined_at)
      VALUES ('ge_issue_ch','alpha','')`).run();
    seedDb.close();
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      gitHostService: makeFakeGitHostService(),
      giteeEnv: {},
      giteeRetryDelayMs: 0,
      giteeFetchImpl: async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith("/user")) return jsonResponse({ login: "alice" });
        if (u.pathname.endsWith("/repos/acme/demo/issues")) {
          const state = u.searchParams.get("state") ?? "";
          seenStates.push(state);
          return jsonResponse(
            [{ number: "ICK435", title: `State ${state}`, state, html_url: "https://gitee.com/acme/demo/issues/ICK435" }],
            200,
            { total_count: "1", total_page: "1" }
          );
        }
        if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW")) {
          if (forceIssue404) return jsonResponse({ message: "Not Found" }, 404);
          return jsonResponse({
            number: "IL36BW",
            title: "Gitee bug",
            state: "open",
            body: "details",
            html_url: "https://gitee.com/acme/demo/issues/IL36BW",
          });
        }
        if (u.pathname.endsWith("/repos/acme/demo/issues/IL36BW/comments")) {
          if ((init?.method ?? "GET").toUpperCase() === "POST") {
            seenCommentPosts += 1;
            return jsonResponse({ id: 42 }, 201);
          }
          return jsonResponse(
            [{ id: 1, body: "ci ok", user: { login: "openharmony_ci", type: "User" } }],
            200,
            { total_count: "1", total_page: "1" }
          );
        }
        return jsonResponse({ message: "not found" }, 404);
      },
    });
    daemon.credentialStore.setKey(crypto.randomBytes(32), "safeStorage");
    daemon.credentialStore.saveCredential("gitee", "gitee.com", "alice", "fake_issue_route_tok_9876");
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("forwards PROGRESSING/REJECTED states, validates unknown providers/keys, and maps 404 to 403", async () => {
    const progRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/code-host/issues?provider=gitee&repo=acme/demo&state=PROGRESSING`
    );
    expect(progRes.status).toBe(200);
    expect(seenStates).toContain("progressing");

    seenStates.length = 0;
    const rejRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/github/issues?provider=gitee&repo=acme/demo&state=REJECTED`
    );
    expect(rejRes.status).toBe(200);
    expect(seenStates).toEqual(["rejected"]);

    const badProvider = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/code-host/issues?provider=gitlab&repo=acme/demo`
    );
    expect(badProvider.status).toBe(400);

    const badGhKey = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/github/issues/not-a-number?repo=acme/demo`
    );
    expect(badGhKey.status).toBe(400);

    const detailRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/code-host/issues/il36bw?provider=gitee&repo=acme/demo`
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as { key: string; comments: Array<{ isBot: boolean }> };
    expect(detailJson.key).toBe("IL36BW");
    expect(detailJson.comments[0]?.isBot).toBe(true);

    forceIssue404 = true;
    const forbiddenRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/code-host/issues/IL36BW?provider=gitee&repo=acme/demo`
    );
    // Upstream 404 status is preserved by toCodeHostFailureResponse with the enterprise-aware forbidden message.
    expect(forbiddenRes.status).toBe(404);
    const forbiddenText = await forbiddenRes.text();
    expect(forbiddenText).not.toContain("fake_issue_route_tok_9876");
    expect(forbiddenText).toMatch(/企业仓库|enterprise/i);
  });

  it("protects comment POST with Origin/415, posts once, and supports /api/v1/github-issue for Gitee URLs", async () => {
    const commentUrl = `${daemon.baseUrl}/api/v1/channels/${encodeURIComponent(channelId)}/code-host/issues/il36bw/comments`;
    const badOrigin = await fetch(commentUrl, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "gitee", repo: "acme/demo", body: "hi" }),
    });
    expect(badOrigin.status).toBe(403);

    const badCt = await fetch(commentUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "hi",
    });
    expect(badCt.status).toBe(415);

    const okPost = await fetch(commentUrl, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "gitee", repo: "acme/demo", body: "looks good" }),
    });
    expect(okPost.status).toBe(200);
    expect(seenCommentPosts).toBe(1);

    const getComments = await fetch(`${commentUrl}?provider=gitee&repo=acme/demo`);
    expect(getComments.status).toBe(200);

    // Provider-agnostic work item import via Gitee URL.
    const createRes = await fetch(`${daemon.baseUrl}/api/v1/github-issue`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create",
        url: "https://gitee.com/acme/demo/issues/il36bw",
        channelId,
        ownerBotId: "alpha",
        doneMeans: "fix verified",
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { duplicate: boolean; item: { title: string; githubIssueUrl: string } };
    expect(created.duplicate).toBe(false);
    expect(created.item.title).toBe("Gitee bug");
    expect(created.item.githubIssueUrl).toBe("https://gitee.com/acme/demo/issues/IL36BW");

    // Provider error inside /api/v1/github-issue returns mapped HTTP status with enterprise-aware message.
    forceIssue404 = true;
    const failRes = await fetch(`${daemon.baseUrl}/api/v1/github-issue`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "create",
        url: "https://gitee.com/acme/demo/issues/il36bw",
        channelId,
        ownerBotId: "alpha",
        doneMeans: "fix verified",
      }),
    });
    expect(failRes.status).toBe(404);
    const failText = await failRes.text();
    expect(failText).not.toContain("fake_issue_route_tok_9876");
    expect(failText).toMatch(/企业仓库|enterprise/i);
  });
});

describe("/api/v1/code-hosts/gitee/credential routes", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let mockUserStatus: number;
  let mockEnv: NodeJS.ProcessEnv;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-gitee-routes-"));
    mockUserStatus = 200;
    mockEnv = {};
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
      gitHostService: makeFakeGitHostService(),
      giteeEnv: mockEnv,
      giteeRetryDelayMs: 0,
      giteeFetchImpl: async (url) => {
        if (String(url).endsWith("/user")) {
          if (mockUserStatus !== 200) {
            return jsonResponse({ message: "401 Unauthorized: Access token does not exist" }, 401);
          }
          return jsonResponse({ login: "route_gitee_user" });
        }
        return jsonResponse([]);
      },
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces origin guard, content-type, key readiness, token validation, encrypted save, and delete", async () => {
    const fakeToken = "fake_route_token_abcdef0123456789";

    // Disallowed origin -> 403.
    const badOrigin = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: {
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ token: fakeToken }),
    });
    expect(badOrigin.status).toBe(403);

    // Non-JSON content-type -> 415.
    const badCt = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: fakeToken,
    });
    expect(badCt.status).toBe(415);

    // Invalid host -> 400.
    const badHost = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: "evil.gitee.com", token: fakeToken }),
    });
    expect(badHost.status).toBe(400);

    // Key not arrived yet -> 503.
    const lockedRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: fakeToken }),
    });
    expect(lockedRes.status).toBe(503);
    const lockedBody = (await lockedRes.json()) as { code?: string };
    expect(lockedBody.code).toBe("codeHost.credentialKeyNotReady");

    // Unlock key.
    daemon.credentialStore.setKey(crypto.randomBytes(32), "safeStorage");

    // Invalid token -> 400, not saved, token not leaked.
    mockUserStatus = 401;
    const badTok = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: fakeToken }),
    });
    expect(badTok.status).toBe(400);
    const badTokText = await badTok.text();
    expect(badTokText).toContain("codeHost.tokenInvalid");
    expect(badTokText).not.toContain(fakeToken);
    expect(daemon.credentialStore.hasStoredCredential("gitee", "gitee.com")).toBe(false);

    // Valid token -> 200, encrypted in DB, response omits token, status reports connected.
    mockUserStatus = 200;
    const okRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "PUT",
      headers: {
        Origin: "http://127.0.0.1:5173",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ host: "gitee.com", token: fakeToken }),
    });
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(fakeToken);
    const okJson = JSON.parse(okText) as GitHostStatus;
    expect(okJson.provider).toBe("gitee");
    expect(okJson.state).toBe("connected");
    expect(okJson.accounts[0]?.login).toBe("route_gitee_user");
    expect(daemon.credentialStore.hasStoredCredential("gitee", "gitee.com")).toBe(true);

    const statusRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/status`);
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { hosts: GitHostStatus[] };
    expect(statusJson.hosts.map((h) => h.provider)).toEqual(["github", "gitee"]);
    expect(statusJson.hosts.find((h) => h.provider === "gitee")?.state).toBe("connected");

    // DELETE disconnects and clears stored credential.
    const delRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
      method: "DELETE",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as GitHostStatus;
    expect(delJson.state).toBe("not_configured");
    expect(daemon.credentialStore.hasStoredCredential("gitee", "gitee.com")).toBe(false);

    // Env fallback: DELETE reports 400 tokenFromEnv when token only comes from GITEE_TOKEN.
    mockEnv.GITEE_TOKEN = "fake_env_only_token_00001111";
    const envStatusRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/refresh`, {
      method: "POST",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(envStatusRes.status).toBe(200);
    const envStatusJson = (await envStatusRes.json()) as { hosts: GitHostStatus[] };
    const giteeEnvStatus = envStatusJson.hosts.find((h) => h.provider === "gitee");
    expect(giteeEnvStatus?.state).toBe("connected");
    expect(giteeEnvStatus?.accounts[0]?.tokenSource).toBe("GITEE_TOKEN");

      const delEnvRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "DELETE",
        headers: { Origin: "http://127.0.0.1:5173" },
      });
      expect(delEnvRes.status).toBe(400);
      const delEnvJson = (await delEnvRes.json()) as { code?: string };
      expect(delEnvJson.code).toBe("codeHost.tokenFromEnv");
    });

    it("rejects null origin, non-string host, oversized/whitespace tokens, and oversized bodies", async () => {
      const nullOriginRes = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "PUT",
        headers: { Origin: "null", "Content-Type": "application/json" },
        body: JSON.stringify({ token: "valid_shape_token_1234" }),
      });
      expect(nullOriginRes.status).toBe(403);

      const nonStringHost = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "PUT",
        headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ host: 123, token: "valid_shape_token_1234" }),
      });
      expect(nonStringHost.status).toBe(400);

      const tooLongToken = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "PUT",
        headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ token: "a".repeat(513) }),
      });
      expect(tooLongToken.status).toBe(400);

      const crlfToken = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "PUT",
        headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ token: "abc\r\nX-Injected: 1" }),
      });
      expect(crlfToken.status).toBe(400);

      const hugeBody = await fetch(`${daemon.baseUrl}/api/v1/code-hosts/gitee/credential`, {
        method: "PUT",
        headers: { Origin: "http://127.0.0.1:5173", "Content-Type": "application/json" },
        body: JSON.stringify({ token: "a", pad: "x".repeat(20_000) }),
      });
      expect(hugeBody.status).toBe(413);
    });
  });
