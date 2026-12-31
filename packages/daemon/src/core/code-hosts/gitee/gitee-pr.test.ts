import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeHostResourceRef } from "../types.js";
import { CodeHostError } from "../types.js";
import { GiteeClient } from "./client.js";
import {
  isGiteeBotAuthor,
  mapGiteePullComments,
  mapGiteePullDetails,
  pickGiteePullForBranch,
  type GiteePullCommentRaw,
  type GiteePullRaw,
} from "./mapping.js";
import { GiteePrService, GITEE_ENV_BOT_LOGINS_NAME } from "./pr-service.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeRef(number: number, repo = "acme/demo"): CodeHostResourceRef {
  return {
    provider: "gitee",
    host: "gitee.com",
    repo,
    kind: "pull",
    key: String(number),
    number,
    url: `https://gitee.com/${repo}/pulls/${number}`,
  };
}

function samplePull(overrides: Partial<GiteePullRaw> = {}): GiteePullRaw {
  return {
    number: 42,
    title: "feat: add feature",
    state: "open",
    draft: false,
    mergeable: true,
    can_merge_check: false,
    updated_at: "2026-12-30T10:00:00+08:00",
    head: { ref: "feat/x", sha: "abc123", repo: { full_name: "acme/demo" }, user: { login: "alice", type: "User" } },
    base: { ref: "master" },
    assignees: [{ login: "reviewer1", type: "User", accept: true }],
    assignees_number: 1,
    testers: [{ login: "tester1", type: "User", accept: false }],
    testers_number: 1,
    ...overrides,
  };
}

function makeClient(
  routes: Array<{ match: (url: string) => boolean; respond: (url: string, init?: RequestInit) => Response }>,
  calls?: Array<{ url: string; init?: RequestInit }>
): GiteeClient {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    calls?.push({ url, init });
    const route = routes.find((r) => r.match(url));
    if (!route) return jsonResponse({ message: "not found" }, 404);
    return route.respond(url, init);
  });
  return new GiteeClient({ getToken: () => "tok", fetchImpl, retryDelayMs: 0 });
}

describe("mapGiteePullDetails (G0 §3-G3 review/mergeable mapping)", () => {
  it("returns PENDING when assignees accept but required testers have not accepted", () => {
    const details = mapGiteePullDetails(makeRef(42), samplePull());
    expect(details.title).toBe("feat: add feature");
    expect(details.state).toBe("open");
    expect(details.rawState).toBe("open");
    expect(details.review).toBe("PENDING");
    expect(details.canMergeCheck).toBe(false);
    expect(details.mergeable).toBe("MERGEABLE");
    expect(details.headRefName).toBe("feat/x");
    expect(details.baseRefName).toBe("master");
    expect(details.isDraft).toBe(false);
    expect(details.checksList).toBeUndefined();
  });

  it("maps all accepted required groups (and non-blocking requiredCount=0) to APPROVED", () => {
    const details = mapGiteePullDetails(
      makeRef(46),
      samplePull({
        number: 46,
        assignees: [{ login: "reviewer1", type: "User", accept: true }],
        assignees_number: 1,
        testers: [{ login: "tester1", type: "User", accept: false }],
        testers_number: 0,
        api_reviewers: [{ login: "api1", type: "User", accept: true }],
        api_reviewers_number: 1,
      })
    );
    expect(details.review).toBe("APPROVED");
  });

  it("maps mergeable=false to CONFLICTING and unreviewed to PENDING", () => {
    const details = mapGiteePullDetails(
      makeRef(43),
      samplePull({
        number: 43,
        mergeable: false,
        assignees: [{ login: "r1", accept: false }],
        assignees_number: 1,
        testers: undefined,
      })
    );
    expect(details.mergeable).toBe("CONFLICTING");
    expect(details.review).toBe("PENDING");
  });

  it("normalizes lowercase gitee states and maps draft true", () => {
    const merged = mapGiteePullDetails(makeRef(44), samplePull({ state: "merged", draft: true, number: 44 }));
    expect(merged.state).toBe("merged");
    expect(merged.isDraft).toBe(true);
  });

  it("maps linked issues with string keys and normalized states", () => {
    const details = mapGiteePullDetails(makeRef(45), samplePull({ number: 45 }), {
      linkedIssues: [
        { number: "IL36BW", title: "bug", state: "open", html_url: "https://gitee.com/acme/demo/issues/IL36BW" },
        { number: "I4", title: "old", state: "closed", html_url: "https://gitee.com/acme/demo/issues/I4" },
        { number: undefined, title: "skipped", state: "open", html_url: "" },
      ],
    });
    expect(details.linkedIssues).toHaveLength(2);
    expect(details.linkedIssues![0].key).toBe("IL36BW");
    expect(details.linkedIssues![1].key).toBe("I4");
    expect(details.linkedIssues![1].state).toBe("closed");
  });
});

describe("mapGiteePullComments (G0 §3-G3 diff_comment/resolved/bot rules)", () => {
  const baseComment: GiteePullCommentRaw = {
    id: 43636791,
    comment_type: "diff_comment",
    path: "src/app.ts",
    position: null,
    original_position: null,
    new_line: 120,
    resolved: false,
    body: "inline note",
    created_at: "2026-12-30T09:00:00+08:00",
    updated_at: "2026-12-30T09:10:00+08:00",
    user: { login: "alice", type: "User" },
  };

  it("classifies diff_comment by comment_type even when position is null, using new_line", () => {
    const comments = mapGiteePullComments([baseComment], "https://gitee.com/acme/demo/pulls/42");
    expect(comments).toHaveLength(1);
    expect(comments[0].category).toBe("review_thread");
    expect(comments[0].path).toBe("src/app.ts");
    expect(comments[0].line).toBe(120);
    expect(comments[0].isResolved).toBe(false);
    expect(comments[0].isOutdated).toBeUndefined();
  });

  it("falls back to Boolean(path) when comment_type is absent and line from position", () => {
    const comments = mapGiteePullComments(
      [{ ...baseComment, comment_type: undefined, new_line: null, position: 42 }],
      "https://gitee.com/acme/demo/pulls/42"
    );
    expect(comments[0].category).toBe("review_thread");
    expect(comments[0].line).toBe(42);
  });

  it("maps pr_comment to issue_comment with resolved undefined", () => {
    const comments = mapGiteePullComments(
      [
        {
          id: 1,
          comment_type: "pr_comment",
          path: null,
          position: null,
          resolved: null,
          body: "plain comment",
          user: { login: "bob" },
        },
      ],
      "https://gitee.com/acme/demo/pulls/42"
    );
    expect(comments[0].category).toBe("issue_comment");
    expect(comments[0].isResolved).toBeUndefined();
    expect(comments[0].path).toBeUndefined();
  });

  it("marks resolved:true diff comments accordingly and keeps chronological sort", () => {
    const comments = mapGiteePullComments(
      [
        { ...baseComment, id: 2, resolved: true, updated_at: "2026-12-29T09:00:00+08:00" },
        baseComment,
      ],
      "https://gitee.com/acme/demo/pulls/42"
    );
    expect(comments[0].id).toBe("43636791");
    expect(comments[1].isResolved).toBe(true);
  });

  it("detects bots by builtin name rules and type Bot even when type is User", () => {
    expect(isGiteeBotAuthor({ login: "openharmony_ci", type: "User" })).toBe(true);
    expect(isGiteeBotAuthor({ login: "openeuler-ci-bot", type: "User" })).toBe(true);
    expect(isGiteeBotAuthor({ login: "alice", type: "User" })).toBe(false);
    expect(isGiteeBotAuthor({ login: "anything", type: "Bot" })).toBe(true);
    // extra list from env
    expect(isGiteeBotAuthor({ login: "custom-runner" }, ["custom-runner"])).toBe(true);
  });

  it("respects GITEE_BOT_LOGINS env additions through the service", () => {
    const service = new GiteePrService({
      client: makeClient([]),
      getLocale: () => "zh-CN",
      env: { [GITEE_ENV_BOT_LOGINS_NAME]: "custom-runner, second_bot" },
    });
    const comments = mapGiteePullComments(
      [{ id: 9, comment_type: "pr_comment", body: "hi", user: { login: "custom-runner", type: "User" } }],
      "u",
      { extraBotLogins: service.getExtraBotLogins() }
    );
    expect(comments[0].isBot).toBe(true);
    expect(service.getExtraBotLogins()).toEqual(["custom-runner", "second_bot"]);
  });
});

describe("pickGiteePullForBranch (G0 §3-G3 bare head + fork preference)", () => {
  const repo = { provider: "gitee" as const, host: "gitee.com", repo: "acme/demo" };

  it("prefers open PRs from the current user's fork over other candidates", () => {
    const chosen = pickGiteePullForBranch(
      repo,
      "feat/x",
      [
        { number: 1, state: "open", head: { user: { login: "carol" }, repo: { full_name: "carol/demo" } } },
        { number: 2, state: "open", head: { user: { login: "alice" }, repo: { full_name: "alice/demo" } } },
      ],
      "alice"
    );
    expect(chosen?.number).toBe(2);
  });

  it("prefers same-repo PRs and tolerates head.repo === null (deleted fork)", () => {
    const chosen = pickGiteePullForBranch(
      repo,
      "feat/x",
      [
        { number: 7, state: "open", head: { user: { login: "dave" }, repo: null } },
        { number: 8, state: "open", head: { user: { login: "dave" }, repo: { full_name: "acme/demo" } } },
      ],
      undefined
    );
    expect(chosen?.number).toBe(8);
  });

  it("falls back to any candidate and builds the canonical URL", () => {
    const chosen = pickGiteePullForBranch(
      repo,
      "feat/x",
      [{ number: 11, state: "closed", head: { user: { login: "erin" } } }]
    );
    expect(chosen?.number).toBe(11);
    expect(chosen?.url).toBe("https://gitee.com/acme/demo/pulls/11");
  });

  it("returns undefined for empty candidates", () => {
    expect(pickGiteePullForBranch(repo, "x", [])).toBeUndefined();
  });
});

describe("GiteePrService", () => {
  let calls: Array<{ url: string; init?: RequestInit }>;

  function makeService(routes: Parameters<typeof makeClient>[0], env: NodeJS.ProcessEnv = {}): GiteePrService {
    calls = [];
    return new GiteePrService({
      client: makeClient(routes, calls),
      getLocale: () => "zh-CN",
      env,
      getCurrentLogin: () => "alice",
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("readPull fetches pull, comments and linked issues", async () => {
    const service = makeService([
      { match: (u) => u.endsWith("/repos/acme/demo/pulls/42"), respond: () => jsonResponse(samplePull()) },
      { match: (u) => u.includes("/pulls/42/comments"), respond: () => jsonResponse([{
        id: 1, comment_type: "pr_comment", body: "hello", user: { login: "bob" },
        created_at: "2026-12-30T08:00:00+08:00", updated_at: "2026-12-30T08:00:00+08:00",
      }]), },
      { match: (u) => u.includes("/pulls/42/issues"), respond: () => jsonResponse([]) },
    ]);
    const details = await service.readPull(makeRef(42));
    expect(details.title).toBe("feat: add feature");
    expect(details.commentsList).toHaveLength(1);
    expect(details.commentsList![0].author).toBe("bob");
    // linked issues endpoint queried but empty -> no field
    expect(details.linkedIssues).toBeUndefined();
    expect(calls.some((c) => c.url.includes("/pulls/42/comments"))).toBe(true);
  });

  it("readPull keeps PR details usable when comments fail", async () => {
    const service = makeService([
      { match: (u) => u.endsWith("/repos/acme/demo/pulls/42"), respond: () => jsonResponse(samplePull()) },
      { match: (u) => u.includes("/pulls/42/comments"), respond: () => jsonResponse({ message: "boom" }, 500) },
    ]);
    const details = await service.readPull(makeRef(42));
    expect(details.title).toBe("feat: add feature");
    expect(details.commentsList).toBeUndefined();
  });

  it("readPull attaches check-runs + annotations using pull.id (not number), marks empty as ciSupported=false, and surfaces rate limits", async () => {
    const service = makeService([
      { match: (u) => u.endsWith("/repos/acme/demo/pulls/42"), respond: () => jsonResponse(samplePull({ id: 9001 })) },
      {
        match: (u) => u.includes("/commits/abc123/check-runs"),
        respond: () => jsonResponse({
          total_count: 1,
          check_runs: [
            { id: 77, name: "build", status: "completed", conclusion: "failure", output: { summary: "failed" } },
          ],
        }),
      },
      {
        match: (u) => u.includes("/check-runs/77/annotations"),
        respond: () => jsonResponse([{ path: "src/a.ts", start_line: 3, annotation_level: "failure", message: "boom" }]),
      },
      { match: (u) => u.includes("/pulls/42/comments"), respond: () => jsonResponse([]) },
      { match: (u) => u.includes("/pulls/42/issues"), respond: () => jsonResponse([]) },
    ]);
    const details = await service.readPull(makeRef(42));
    expect(details.ciSupported).toBe(true);
    expect(details.checksList).toHaveLength(1);
    expect(details.checksList![0].annotations?.[0].path).toBe("src/a.ts");
    const checksCall = calls.find((c) => c.url.includes("/commits/abc123/check-runs"));
    expect(checksCall?.url).toContain("pull_request_id=9001");
    expect(checksCall?.url).not.toContain("pull_request_id=42");

    // Empty check_runs -> ciSupported=false
    const emptyService = makeService([
      { match: (u) => u.endsWith("/repos/acme/demo/pulls/42"), respond: () => jsonResponse(samplePull()) },
      { match: (u) => u.includes("/commits/abc123/check-runs"), respond: () => jsonResponse({ total_count: 0, check_runs: [] }) },
      { match: (u) => u.includes("/pulls/42/comments"), respond: () => jsonResponse([]) },
      { match: (u) => u.includes("/pulls/42/issues"), respond: () => jsonResponse([]) },
    ]);
    const emptyDetails = await emptyService.readPull(makeRef(42));
    expect(emptyDetails.ciSupported).toBe(false);
    expect(emptyDetails.checksList).toEqual([]);
    const noIdCall = calls.find((c) => c.url.includes("/commits/abc123/check-runs"));
    expect(noIdCall?.url).not.toContain("pull_request_id=");

    // Rate limit on check-runs must propagate (not be swallowed) and trigger cooldown hook.
    const onRateOrOffline = vi.fn();
    const rateService = new GiteePrService({
      client: makeClient([
        { match: (u) => u.endsWith("/repos/acme/demo/pulls/42"), respond: () => jsonResponse(samplePull()) },
        { match: (u) => u.includes("/commits/abc123/check-runs"), respond: () => jsonResponse({ message: "rate limit" }, 429) },
      ]),
      getLocale: () => "zh-CN",
      onRateOrOffline,
    });
    await expect(rateService.readPull(makeRef(42))).rejects.toMatchObject({ code: "rate" });
    expect(onRateOrOffline).toHaveBeenCalledTimes(1);
  });

  it("findPullForBranch queries state=open with the bare branch name", async () => {
    const service = makeService([
      {
        match: (u) => u.includes("/repos/acme/demo/pulls?"),
        respond: () => jsonResponse([
          samplePull({ number: 5, head: { ref: "feat/x", user: { login: "alice" }, repo: { full_name: "alice/demo" } } }),
        ]),
      },
    ]);
    const ref = await service.findPullForBranch({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "feat/x");
    expect(ref?.number).toBe(5);
    expect(ref?.provider).toBe("gitee");
    const pullsCall = calls.find((c) => c.url.includes("/pulls?"));
    expect(pullsCall?.url).toContain("state=open");
    expect(pullsCall?.url).toContain("head=feat%2Fx");
    expect(pullsCall?.url).not.toContain("alice%3Afeat");
  });

  it("findPullForBranch returns undefined for empty branch or no match", async () => {
    const service = makeService([
      { match: (u) => u.includes("/pulls?"), respond: () => jsonResponse([]) },
    ]);
    expect(await service.findPullForBranch({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "")).toBeUndefined();
    expect(await service.findPullForBranch({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "HEAD")).toBeUndefined();
    expect(await service.findPullForBranch({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "nope")).toBeUndefined();
  });

  it("mergePull sends PUT with merge_method json body", async () => {
    const service = makeService([
      { match: (u) => u.includes("/pulls/42/merge"), respond: () => jsonResponse({}) },
    ]);
    const result = await service.mergePull(makeRef(42), "squash");
    expect(result.ok).toBe(true);
    const mergeCall = calls.find((c) => c.url.includes("/pulls/42/merge"));
    expect(mergeCall?.init?.method).toBe("PUT");
    expect(JSON.parse(String(mergeCall?.init?.body))).toEqual({ merge_method: "squash" });
  });

  it("mergePull maps 403/422 responses to typed CodeHostError", async () => {
    const service = makeService([
      { match: (u) => u.includes("/merge"), respond: () => jsonResponse({ message: "not allowed" }, 403) },
    ]);
    await expect(service.mergePull(makeRef(42), "rebase")).rejects.toMatchObject({ code: "forbidden" });
  });

  it("commentPull posts json body and returns html_url", async () => {
    const service = makeService([
      {
        match: (u) => u.includes("/pulls/42/comments"),
        respond: () => jsonResponse({ id: 99, html_url: "https://gitee.com/acme/demo/pulls/42#note_99" }),
      },
    ]);
    const result = await service.commentPull(makeRef(42), "  looks good  ");
    expect(result.ok).toBe(true);
    expect(result.url).toBe("https://gitee.com/acme/demo/pulls/42#note_99");
    const postCall = calls.find((c) => c.url.includes("/pulls/42/comments") && c.init?.method === "POST");
    expect(JSON.parse(String(postCall?.init?.body))).toEqual({ body: "looks good" });
  });

  it("commentPull rejects empty and oversized bodies without any request", async () => {
    const service = makeService([]);
    await expect(service.commentPull(makeRef(42), "   ")).rejects.toMatchObject({ code: "invalid" });
    await expect(service.commentPull(makeRef(42), "x".repeat(10_001))).rejects.toMatchObject({ code: "invalid" });
    expect(calls).toHaveLength(0);
  });

  it("readPull rejects non-pull refs and invalid numbers", async () => {
    const service = makeService([]);
    await expect(service.readPull({ ...makeRef(42), kind: "issues", key: "IL36BW", number: undefined })).rejects.toBeInstanceOf(CodeHostError);
    await expect(service.readPull({ ...makeRef(42), key: "abc", number: undefined })).rejects.toBeInstanceOf(CodeHostError);
  });

  it("propagates offline errors from the client", async () => {
    const service = new GiteePrService({
      client: new GiteeClient({
        getToken: () => "tok",
        retryDelayMs: 0,
        fetchImpl: vi.fn(async () => {
          throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" });
        }),
      }),
      getLocale: () => "zh-CN",
    });
    await expect(service.readPull(makeRef(42))).rejects.toMatchObject({ code: "offline" });
  });
});
