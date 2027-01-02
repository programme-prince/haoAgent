import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitBlame, gitFileContent } from "./git-workspace.js";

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

  it("rejects blame traversal and caches the current HEAD result", async () => {
    const repo = await makeRepo();
    await expect(gitBlame(repo, "../escape.ts")).rejects.toThrow();
    const first = await gitBlame(repo, "app.ts");
    const second = await gitBlame(repo, "app.ts");
    expect(first.rows[0]).toMatchObject({ line: 1, author: "Test", summary: "init" });
    expect(second.rows).toEqual(first.rows);
    expect(second.head).toBe(first.head);
  });
});
