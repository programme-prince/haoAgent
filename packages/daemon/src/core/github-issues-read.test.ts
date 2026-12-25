import { describe, expect, it } from "vitest";
import { parsePullDetailsFromGraphql, trimCheckLogOutput } from "./github-read.js";
import { parseGitHubIssueSummary } from "./github-issues-read.js";

describe("github PR & Issues parsing", () => {
  it("parses check runs, status contexts, review threads, and bot comments cleanly", () => {
    const details = parsePullDetailsFromGraphql(
      { repo: "org/repo", kind: "pull", number: 76, url: "https://github.com/org/repo/pull/76" },
      {
        title: "feat: cross-platform paths",
        number: 76,
        state: "OPEN",
        updatedAt: "2026-12-25T10:21:41Z",
        isDraft: false,
        headRefName: "feat/cross-platform",
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        reviewDecision: "REVIEW_REQUIRED",
        comments: {
          totalCount: 1,
          nodes: [
            {
              id: "ic1",
              body: "Looks good overall",
              url: "https://github.com/org/repo/pull/76#issuecomment-1",
              createdAt: "2026-12-25T10:00:00Z",
              updatedAt: "2026-12-25T10:00:00Z",
              author: { __typename: "User", login: "alice" },
            },
          ],
        },
        reviewThreads: {
          nodes: [
            {
              id: "rt1",
              isResolved: false,
              isOutdated: false,
              path: "packages/runtime/src/shared/process.ts",
              startLine: 171,
              line: 176,
              comments: {
                nodes: [
                  {
                    id: "rc1",
                    body: "CodeQL / Shell command built from environment values",
                    url: "https://github.com/org/repo/pull/76#discussion_r1",
                    createdAt: "2026-12-25T10:15:00Z",
                    updatedAt: "2026-12-25T10:15:00Z",
                    author: { __typename: "Bot", login: "github-advanced-security" },
                  },
                ],
              },
            },
          ],
        },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: "FAILURE",
                  contexts: {
                    nodes: [
                      {
                        __typename: "CheckRun",
                        databaseId: 101,
                        name: "verify (ubuntu-latest)",
                        status: "COMPLETED",
                        conclusion: "FAILURE",
                        detailsUrl: "https://github.com/org/repo/actions/runs/500/job/101",
                        checkSuite: { workflowRun: { databaseId: 500 } },
                      },
                      {
                        __typename: "CheckRun",
                        databaseId: 102,
                        name: "verify (macos-latest)",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                      },
                      {
                        __typename: "StatusContext",
                        id: "sc1",
                        context: "CodeQL",
                        state: "PENDING",
                      },
                    ],
                  },
                },
              },
            },
          ],
        },
      }
    );

    expect(details.checksSummary).toEqual({ passed: 1, failed: 1, pending: 1 });
    expect(details.checksList).toHaveLength(3);
    expect(details.checksList?.[0].jobId).toBe("101");
    expect(details.checksList?.[0].runId).toBe("500");
    expect(details.commentsList).toHaveLength(2);
    expect(details.commentsList?.[0].isBot).toBe(true);
    expect(details.commentsList?.[0].path).toBe("packages/runtime/src/shared/process.ts");
    expect(details.commentsList?.[0].startLine).toBe(171);
    expect(details.commentsList?.[1].isBot).toBe(false);
  });

  it("trims long check logs safely and parses issue summaries", () => {
    const big = Array.from({ length: 260 }, (_, i) => `line ${i + 1}`).join("\n");
    const trimmed = trimCheckLogOutput(big);
    expect(trimmed.truncated).toBe(true);
    expect(trimmed.log.split("\n")).toHaveLength(200);
    expect(trimmed.log).toContain("line 260");

    const summary = parseGitHubIssueSummary({
      number: 12,
      title: "Support sidebar drag",
      state: "OPEN",
      url: "https://github.com/org/repo/issues/12",
      updatedAt: "2026-12-25T09:00:00Z",
      author: { login: "bob" },
      labels: { nodes: [{ name: "enhancement", color: "a2eeef" }] },
      assignees: { nodes: [{ login: "alice" }] },
      comments: { totalCount: 3 },
    });
    expect(summary?.number).toBe(12);
    expect(summary?.labels[0].name).toBe("enhancement");
  });
});
