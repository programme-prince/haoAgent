import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../../../db/schema.js";
import { CredentialStore } from "../../credential-store.js";
import { CodeHostError } from "../types.js";
import {
  GITEE_ANNOTATION_MESSAGE_MAX_CHARS,
  GITEE_CHECK_SUMMARY_MAX_CHARS,
  GITEE_CHECK_TEXT_MAX_CHARS,
  classifyGiteeCheck,
  formatGiteeCheckAnnotation,
  mapGiteeAnnotations,
  mapGiteeCheckRun,
  parseGiteeCheckRunsPayload,
  readGiteeCommitChecks,
} from "./checks.js";
import { GiteeClient } from "./client.js";
import { createGiteeProvider } from "./provider.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseGiteeCheckRunsPayload", () => {
  it("parses { total_count, check_runs } wrapper and rejects bare arrays or single objects", () => {
    const parsed = parseGiteeCheckRunsPayload({
      total_count: 2,
      check_runs: [{ id: 1, name: "ci/build" }, null, "bad", { id: 2, name: "ci/test" }],
    });
    expect(parsed.totalCount).toBe(2);
    expect(parsed.checkRuns).toHaveLength(2);

    // Must not treat direct array or single CheckRun object as valid check_runs list.
    expect(parseGiteeCheckRunsPayload([{ id: 1, name: "ci/build" }])).toEqual({
      totalCount: 0,
      checkRuns: [],
    });
    expect(parseGiteeCheckRunsPayload({ id: 1, name: "ci/build" })).toEqual({
      totalCount: 0,
      checkRuns: [],
    });
    expect(parseGiteeCheckRunsPayload(null)).toEqual({
      totalCount: 0,
      checkRuns: [],
    });
    expect(parseGiteeCheckRunsPayload({ total_count: 0, check_runs: [] })).toEqual({
      totalCount: 0,
      checkRuns: [],
    });
  });
});

describe("mapGiteeCheckRun & annotations", () => {
  it("truncates output.summary to 400 chars and output.text to 4000 chars and sanitizes detailsUrl", () => {
    const item = mapGiteeCheckRun(
      {
        id: 123,
        name: "unit-test",
        status: "completed",
        conclusion: "failure",
        details_url: "https://gitee.com/org/repo/builds/123",
        started_at: "2026-12-30T01:00:00Z",
        completed_at: "2026-12-30T01:02:00Z",
        output: {
          title: "Tests failed",
          summary: "S".repeat(600),
          text: "T".repeat(5000),
        },
      },
      0
    );
    expect(item.id).toBe("123");
    expect(item.status).toBe("COMPLETED");
    expect(item.conclusion).toBe("FAILURE");
    expect(item.summary?.length).toBe(GITEE_CHECK_SUMMARY_MAX_CHARS);
    expect(item.text?.length).toBe(GITEE_CHECK_TEXT_MAX_CHARS);
    expect(item.detailsUrl).toBe("https://gitee.com/org/repo/builds/123");

    const unsafe = mapGiteeCheckRun(
      {
        id: 124,
        name: "xss",
        details_url: "javascript:alert(1)",
        html_url: "https://gitee.com/org/repo/builds/124",
      },
      1
    );
    expect(unsafe.detailsUrl).toBe("https://gitee.com/org/repo/builds/124");
  });

  it("maps and caps annotations safely and formats file-level location", () => {
    expect(mapGiteeAnnotations(null)).toEqual([]);
    expect(mapGiteeAnnotations({ not: "array" })).toEqual([]);

    const anns = mapGiteeAnnotations(
      [
        {
          path: "src/app.ts",
          start_line: 10,
          end_line: 12,
          annotation_level: "FAILURE",
          title: "Type error",
          message: "M".repeat(600),
        },
        { path: "src/empty.ts", message: "   " },
        {
          path: "src/extra.ts",
          start_line: 4,
          annotation_level: "warning",
          message: "second",
        },
      ],
      2
    );
    expect(anns).toHaveLength(2);
    expect(anns[0]!.message.length).toBe(GITEE_ANNOTATION_MESSAGE_MAX_CHARS);
    expect(formatGiteeCheckAnnotation({
      path: "src/app.ts",
      startLine: 10,
      endLine: 12,
      level: "failure",
      title: "Type error",
      message: "Expected string",
    })).toBe("src/app.ts:10-12 [failure] Type error: Expected string");
  });
});

describe("readGiteeCommitChecks", () => {
  const repo = { provider: "gitee" as const, host: "gitee.com", repo: "acme/demo" };

  it("returns ciSupported=false on empty check_runs and never calls commit status fallback", async () => {
    const requestedUrls: string[] = [];
    const client = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        requestedUrls.push(String(url));
        return jsonResponse({ total_count: 0, check_runs: [] });
      }),
    });

    const result = await readGiteeCommitChecks(client, repo, "abc123", { pullRequestId: 7 });
    expect(result).toEqual({
      checksList: [],
      checksSummary: { passed: 0, failed: 0, pending: 0 },
      totalCount: 0,
      ciSupported: false,
    });
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("/repos/acme/demo/commits/abc123/check-runs");
    expect(requestedUrls[0]).toContain("pull_request_id=7");
    expect(requestedUrls.some((u) => u.includes("/status"))).toBe(false);
  });

  it("fetches annotations only for failed checks, tolerates 404, caps checks, and stops on rate limit", async () => {
    const requestedUrls: string[] = [];
    const client = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.includes("/check-runs?")) {
          return jsonResponse({
            total_count: 4,
            check_runs: [
              { id: 1, name: "pass", status: "completed", conclusion: "success" },
              {
                id: 2,
                name: "fail-with-ann",
                status: "completed",
                conclusion: "failure",
                output: { summary: "boom", text: "stacktrace" },
              },
              { id: 3, name: "fail-404", status: "completed", conclusion: "failure" },
              { id: 4, name: "fail-skipped-cap", status: "completed", conclusion: "failure" },
            ],
          });
        }
        if (u.includes("/check-runs/2/annotations")) {
          return jsonResponse([
            { path: "a.ts", start_line: 5, end_line: 5, annotation_level: "failure", message: "bad value" },
          ]);
        }
        if (u.includes("/check-runs/3/annotations")) {
          return jsonResponse({ message: "Not Found" }, 404);
        }
        return jsonResponse([], 200);
      }),
    });

    const result = await readGiteeCommitChecks(client, repo, "sha1", { maxAnnotationChecks: 2 });
    expect(result.ciSupported).toBe(true);
    expect(result.checksSummary).toEqual({ passed: 1, failed: 3, pending: 0 });
    expect(result.checksList[0]!.annotations).toBeUndefined();
    expect(result.checksList[1]!.annotations).toEqual([
      { path: "a.ts", startLine: 5, endLine: 5, level: "failure", message: "bad value" },
    ]);
    expect(result.checksList[2]!.annotations).toBeUndefined();
    expect(requestedUrls.some((u) => u.includes("/check-runs/4/annotations"))).toBe(false);

    // Rate limit on first annotation stops further annotation requests without failing main flow.
    const rateUrls: string[] = [];
    const rateClient = new GiteeClient({
      getToken: () => "tok",
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        const u = String(url);
        rateUrls.push(u);
        if (u.includes("/check-runs?")) {
          return jsonResponse({
            total_count: 2,
            check_runs: [
              { id: 10, name: "f1", status: "completed", conclusion: "failure" },
              { id: 11, name: "f2", status: "completed", conclusion: "failure" },
            ],
          });
        }
        return jsonResponse({ message: "API rate limit exceeded" }, 429);
      }),
    });

    const rateRes = await readGiteeCommitChecks(rateClient, repo, "sha2");
    expect(rateRes.ciSupported).toBe(true);
    expect(rateRes.checksList).toHaveLength(2);
    expect(rateUrls.some((u) => u.includes("/check-runs/10/annotations"))).toBe(true);
    expect(rateUrls.some((u) => u.includes("/check-runs/11/annotations"))).toBe(false);
  });
});

describe("GiteeProvider canPoll & readChecks cooldown", () => {
  it("disallows polling without credentials and enters cooldown on rate/offline errors", async () => {
    const db = openDaemonDatabase(":memory:");
    const store = new CredentialStore(db, () => "zh-CN");
    store.setKey(crypto.randomBytes(32), "safeStorage");

    let currentMs = 1_000_000;
    let shouldFailRate = false;
    const provider = createGiteeProvider({
      credentialStore: store,
      env: {},
      now: () => currentMs,
      retryDelayMs: 0,
      fetchImpl: vi.fn<typeof fetch>(async () => {
        if (shouldFailRate) return jsonResponse({ message: "rate limit" }, 429);
        return jsonResponse({ total_count: 0, check_runs: [] });
      }),
    });

    // Unconfigured: must never allow background polling or make anonymous readChecks requests.
    expect(provider.canPoll?.()).toBe(false);
    await expect(
      provider.readChecks?.({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "sha1")
    ).rejects.toMatchObject({ code: "login" });

    // Save token -> polling allowed.
    store.saveCredential("gitee", "gitee.com", "dev", "tok_123", "pat");
    expect(provider.canPoll?.()).toBe(true);

    // Rate limit triggers local 60s cooldown.
    shouldFailRate = true;
    await expect(
      provider.readChecks?.({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "sha1")
    ).rejects.toMatchObject({ code: "rate" });
    expect(provider.canPoll?.()).toBe(false);

    // Clearing cache (e.g. credential replaced) clears cooldown immediately.
    provider.clearCache();
    expect(provider.canPoll?.()).toBe(true);

    // Re-trigger rate limit and verify time-based expiry.
    await expect(
      provider.readChecks?.({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "sha1")
    ).rejects.toMatchObject({ code: "rate" });
    expect(provider.canPoll?.()).toBe(false);

    currentMs += 60_000;
    expect(provider.canPoll?.()).toBe(true);

    // Success resets cooldown.
    shouldFailRate = false;
    const okRes = await provider.readChecks?.(
      { provider: "gitee", host: "gitee.com", repo: "acme/demo" },
      "sha1"
    );
    expect(okRes?.ciSupported).toBe(false);
    expect(provider.canPoll?.()).toBe(true);

    // Lock store -> readChecks throws login error and canPoll returns false.
    store.lock();
    expect(provider.canPoll?.()).toBe(false);
    await expect(
      provider.readChecks?.({ provider: "gitee", host: "gitee.com", repo: "acme/demo" }, "sha1")
    ).rejects.toBeInstanceOf(CodeHostError);

    provider.dispose();
    db.close();
  });

  it("classifies COMPLETED checks without conclusion as pending (consistent with UI)", () => {
    expect(
      classifyGiteeCheck({
        id: "1",
        name: "pending-conclusion",
        kind: "check_run",
        status: "COMPLETED",
        conclusion: "",
      })
    ).toBe("pending");
  });
});
