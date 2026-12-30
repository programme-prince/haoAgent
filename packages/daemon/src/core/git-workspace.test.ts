import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  gitCommit,
  gitCompare,
  gitDiff,
  gitDiscard,
  gitLog,
  gitRefs,
  gitStage,
  gitSuggestCommitMessage,
  gitUnstage,
  gitWorkspace,
} from "./git-workspace.js";

describe("git-workspace actions, stats, compare, and log", () => {
  let temp: string;
  let root: string;

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-ws-"));
    root = path.join(temp, "repo");
    fs.mkdirSync(root);
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(root, "alpha.txt"), "line1\nline2\n");
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const a = 1;\n");
    git("add", ".");
    git("commit", "-qm", "initial commit");
  });

  afterEach(() => {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  });

  it("computes per-file and total numstat for modified and untracked files", async () => {
    fs.writeFileSync(path.join(root, "alpha.txt"), "line1\nline2-edited\nline3\n");
    fs.writeFileSync(path.join(root, "src", "new.ts"), "export const x = 1;\nexport const y = 2;\n");

    const ws = await gitWorkspace(root);
    const alpha = ws.changes.find((c) => c.path === "alpha.txt");
    const added = ws.changes.find((c) => c.path === "src/new.ts");

    expect(alpha).toMatchObject({ status: "M", staged: false, unstaged: true, additions: 2, deletions: 1 });
    expect(added).toMatchObject({ status: "U", staged: false, unstaged: true, additions: 2, deletions: 0 });
    expect(ws.totalAdditions).toBe(4);
    expect(ws.totalDeletions).toBe(1);
  }, 30000);

  it("stages, unstages, discards, commits, and suggests commit messages safely", async () => {
    fs.writeFileSync(path.join(root, "alpha.txt"), "line1\nchanged\n");
    fs.writeFileSync(path.join(root, "temp.txt"), "untracked\n");

    const suggested = await gitSuggestCommitMessage(root);
    expect(suggested).toContain("alpha.txt");

    // Stage only alpha.txt
    await gitStage(root, ["alpha.txt"]);
    let ws = await gitWorkspace(root);
    expect(ws.changes.find((c) => c.path === "alpha.txt")).toMatchObject({ staged: true, unstaged: false });
    expect(ws.changes.find((c) => c.path === "temp.txt")).toMatchObject({ staged: false, unstaged: true });

    // Scoped diff should separate staged vs unstaged
    const stagedDiff = await gitDiff(root, "alpha.txt", { section: "staged" });
    expect(stagedDiff).toContain("+changed");

    // Discard untracked file only — keeps staged alpha.txt intact
    await gitDiscard(root, ["temp.txt"]);
    expect(fs.existsSync(path.join(root, "temp.txt"))).toBe(false);
    ws = await gitWorkspace(root);
    expect(ws.changes.find((c) => c.path === "alpha.txt")).toMatchObject({ staged: true, unstaged: false });

    // Unstage and then commit with stageAll
    await gitUnstage(root, ["alpha.txt"]);
    ws = await gitWorkspace(root);
    expect(ws.changes.find((c) => c.path === "alpha.txt")).toMatchObject({ staged: false, unstaged: true });

    const commitRes = await gitCommit(root, { message: "feat: update alpha", stageAll: true });
    expect(commitRes.hash).toMatch(/^[0-9a-f]+$/);
    ws = await gitWorkspace(root);
    expect(ws.changes.filter((c) => c.status !== "!")).toHaveLength(0);

    // Reject path traversal
    await expect(gitStage(root, ["../escape.txt"])).rejects.toThrow();
    await expect(gitDiscard(root, [".git/config"])).rejects.toThrow();
  }, 30000);

  it("lists refs, compares against base ref, and returns commit log graph", async () => {
    git("checkout", "-qb", "feat/demo");
    fs.writeFileSync(path.join(root, "src", "index.ts"), "export const a = 2;\nexport const b = 3;\n");
    git("add", ".");
    git("commit", "-qm", "feat: update index");

    const refs = await gitRefs(root);
    expect(refs.current).toBe("feat/demo");
    expect(refs.branches).toContain("main");
    expect(refs.branches).toContain("feat/demo");

    const cmp = await gitCompare(root, "main");
    expect(cmp.baseRef).toBe("main");
    expect(cmp.ahead).toBe(1);
    expect(cmp.behind).toBe(0);
    expect(cmp.changes).toHaveLength(1);
    expect(cmp.changes[0]).toMatchObject({ path: "src/index.ts", status: "M", additions: 2, deletions: 1 });

    const baseDiff = await gitDiff(root, "src/index.ts", { base: "main" });
    expect(baseDiff).toContain("+export const b = 3;");

    const commits = await gitLog(root, 10);
    expect(commits.length).toBeGreaterThanOrEqual(2);
    expect(commits[0].subject).toBe("feat: update index");
    expect(commits[0].parents).toHaveLength(1);

    const commitDiff = await gitDiff(root, "", { commit: commits[0].hash });
    expect(commitDiff).toContain("feat: update index");
  }, 30000);

  it("returns commit hash and pushError separately when push fails after commit succeeds", async () => {
    fs.writeFileSync(path.join(root, "alpha.txt"), "line1\npush-fail-test\n");
    const res = await gitCommit(root, { message: "feat: commit without remote", stageAll: true, push: true });
    expect(res.hash).toMatch(/^[0-9a-f]+$/);
    expect(res.pushed).toBe(false);
    expect(res.pushError).toBeTruthy();

    const ws = await gitWorkspace(root);
    expect(ws.changes.filter((c) => c.status !== "!")).toHaveLength(0);
  }, 30000);

  it("distinguishes missing git executable from missing working directory", async () => {
    const emptyBin = path.join(temp, "empty-bin");
    fs.mkdirSync(emptyBin);
    const savedPathKeys = Object.keys(process.env)
      .filter((k) => k.toUpperCase() === "PATH")
      .map((k) => [k, process.env[k]] as const);
    try {
      for (const [k] of savedPathKeys) process.env[k] = emptyBin;
      await expect(gitWorkspace(root)).rejects.toMatchObject({ code: "core.gitBinaryNotFound", statusCode: 400 });
      await expect(gitWorkspace(path.join(temp, "does-not-exist"))).rejects.toMatchObject({
        code: "core.gitOrDirNotFound",
        statusCode: 400,
      });
    } finally {
      for (const [k, v] of savedPathKeys) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
