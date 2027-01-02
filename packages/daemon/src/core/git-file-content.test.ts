import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitBlame, gitFileContent, parseGitBlameOutput } from "./git-workspace.js";

const tempDirs: string[] = [];

async function makeRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-git-file-content-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  await fs.writeFile(path.join(dir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("gitFileContent", () => {
  it("reads HEAD content for modified files, marks untracked missing, and blocks traversal/bad refs", async () => {
    const repo = await makeRepo();
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 2;\n");
    await fs.writeFile(path.join(repo, "new.ts"), "export const added = true;\n");

    const orig = await gitFileContent(repo, "app.ts", "HEAD");
    expect(orig.missing).toBe(false);
    expect(orig.content).toBe("export const v = 1;\n");

    const untracked = await gitFileContent(repo, "new.ts", "HEAD");
    expect(untracked.missing).toBe(true);
    expect(untracked.content).toBe("");

    await expect(gitFileContent(repo, "../escape.ts", "HEAD")).rejects.toThrow();
    await expect(gitFileContent(repo, "app.ts", "--exec=bad")).rejects.toThrow();
  });

  it("rethrows unexpected git errors instead of reporting missing", async () => {
    const repo = await makeRepo();
    const big = "x".repeat(2 * 1024 * 1024 + 4096);
    await fs.writeFile(path.join(repo, "big.txt"), big);
    execFileSync("git", ["add", "big.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "big"], { cwd: repo });
    await expect(gitFileContent(repo, "big.txt", "HEAD")).rejects.toThrow();
  });

  it("rejects blame traversal and symlink escape, handles edge repos, and invalidates cache on save/commit", async () => {
    const repo = await makeRepo();
    await expect(gitBlame(repo, "../escape.ts")).rejects.toThrow();
    await expect(gitBlame(repo, "C:/Windows/win.ini")).rejects.toThrow();
    await expect(gitBlame(repo, ".git/config")).rejects.toThrow();

    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-blame-outside-"));
    tempDirs.push(outsideDir);
    const outsideFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(outsideFile, "secret\n");
    const linkPath = path.join(repo, "escape-link.txt");
    try {
      await fs.symlink(outsideFile, linkPath);
      await expect(gitBlame(repo, "escape-link.txt")).rejects.toThrow();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }

    const first = await gitBlame(repo, "app.ts");
    const second = await gitBlame(repo, "app.ts");
    expect(first.rows[0]).toMatchObject({ line: 1, author: "Test", summary: "init" });
    expect(second.rows).toEqual(first.rows);
    expect(second.head).toBe(first.head);

    // Modifying the file on disk (same HEAD) must invalidate the blame cache.
    await new Promise((resolve) => setTimeout(resolve, 25));
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 1;\nexport const extra = 2;\n");
    const afterEdit = await gitBlame(repo, "app.ts");
    expect(afterEdit.rows.length).toBe(2);
    expect(afterEdit.rows[1]?.oid).toMatch(/^0+$/);

    // Untracked file returns empty rows instead of throwing.
    await fs.writeFile(path.join(repo, "untracked.ts"), "export const x = 1;\n");
    expect(await gitBlame(repo, "untracked.ts")).toEqual({ rows: [], head: first.head });

    // Committing updates HEAD and replaces the uncommitted OID with the new commit.
    execFileSync("git", ["add", "app.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "中文提交说明"], { cwd: repo });
    const afterCommit = await gitBlame(repo, "app.ts");
    expect(afterCommit.head).not.toBe(first.head);
    expect(afterCommit.rows[1]).toMatchObject({ line: 2, author: "Test", summary: "中文提交说明" });

    // Non-git directory and empty repository return empty rows gracefully.
    const nonGit = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-non-git-"));
    tempDirs.push(nonGit);
    await fs.writeFile(path.join(nonGit, "plain.txt"), "hello\n");
    expect(await gitBlame(nonGit, "plain.txt")).toEqual({ rows: [] });

    const emptyRepo = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-empty-repo-"));
    tempDirs.push(emptyRepo);
    execFileSync("git", ["init", "-b", "main"], { cwd: emptyRepo });
    await fs.writeFile(path.join(emptyRepo, "draft.txt"), "draft\n");
    expect(await gitBlame(emptyRepo, "draft.txt")).toEqual({ rows: [] });
  });

  it("parses blame output with Chinese metadata, uncommitted OID, and invalid timestamps", () => {
    const output = [
      "0000000000000000000000000000000000000000 1 1 1",
      "author Not Committed Yet",
      "author-time not-a-timestamp",
      "summary ",
      "\tconst a = 1;",
      "abcdef1234567890abcdef1234567890abcdef12 2 2 1",
      "author 张三",
      "author-time 1700000000",
      "summary 修复边界条件",
      "\tconst b = 2;",
    ].join("\n");
    const rows = parseGitBlameOutput(output);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ line: 1, oid: "0".repeat(40), author: "Not Committed Yet", authorTime: undefined, summary: "" });
    expect(rows[1]).toMatchObject({ line: 2, author: "张三", summary: "修复边界条件" });
    expect(rows[1]?.authorTime).toBe(new Date(1700000000 * 1000).toISOString());
  });
});
