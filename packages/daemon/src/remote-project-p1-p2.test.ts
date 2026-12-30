import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyRemoteFileTreeAction,
  applyRemoteFileTreeBatchAction,
  type WorkspaceFs,
  type WorkspaceStat,
} from "./core/workspace-fs.js";
import {
  buildRemoteGitCommand,
  quotePosixArg,
  remoteGitCompare,
  remoteGitDiff,
  remoteGitLog,
  remoteGitSuggestCommitMessage,
  remoteGitUnstage,
  remoteGitWorkspace,
} from "./core/ssh/ssh-git.js";
import { SshError } from "./core/ssh/ssh-errors.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

function createMemoryRemoteFs(): WorkspaceFs & { files: Map<string, Buffer>; dirs: Set<string>; links: Set<string> } {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>(["/srv/app"]);
  const links = new Set<string>();
  const statOf = (p: string): WorkspaceStat => {
    if (links.has(p)) return { isDirectory: false, isFile: false, isSymbolicLink: true, size: 0, mtimeMs: 0 };
    if (dirs.has(p)) return { isDirectory: true, isFile: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
    const f = files.get(p);
    if (f) return { isDirectory: false, isFile: true, isSymbolicLink: false, size: f.length, mtimeMs: 0 };
    throw new SshError("channel", `远程路径不存在: ${p}`);
  };
  return {
    kind: "remote",
    files,
    dirs,
    links,
    async readdir(dir) {
      if (!dirs.has(dir)) throw new SshError("channel", `远程路径不存在: ${dir}`);
      const prefix = dir.endsWith("/") ? dir : `${dir}/`;
      const seen = new Set<string>();
      const out = [];
      for (const candidate of [...dirs, ...files.keys(), ...links]) {
        if (!candidate.startsWith(prefix)) continue;
        const rest = candidate.slice(prefix.length);
        if (!rest || rest.includes("/")) continue;
        if (seen.has(rest)) continue;
        seen.add(rest);
        out.push({ name: rest, isDirectory: dirs.has(candidate), isSymbolicLink: links.has(candidate) });
      }
      return out;
    },
    async stat(p) { return statOf(p); },
    async lstat(p) { return statOf(p); },
    async realpath(p) { return p; },
    async readFile(p) {
      const f = files.get(p);
      if (!f) throw new SshError("channel", `远程路径不存在: ${p}`);
      return f;
    },
    async writeFile(p, data) {
      files.set(p, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
    },
    async mkdir(p) {
      dirs.add(p);
    },
    async rename(oldP, newP) {
      if (files.has(oldP)) {
        files.set(newP, files.get(oldP)!);
        files.delete(oldP);
      } else if (dirs.has(oldP)) {
        dirs.add(newP);
        dirs.delete(oldP);
      }
    },
    async unlink(p) {
      files.delete(p);
      links.delete(p);
    },
    async rmdir(p) {
      dirs.delete(p);
    },
  };
}

let temp: string;
let daemon: DaemonInstance;

describe("M3 remote file actions and M4 safe execGit", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-remote-p1p2-"));
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("supports remote create, rename, duplicate, batch ops, and rejects symlinks and traversal", async () => {
    const rfs = createMemoryRemoteFs();
    await applyRemoteFileTreeAction(rfs, "/srv/app", { action: "create-folder", path: "src" });
    await applyRemoteFileTreeAction(rfs, "/srv/app", { action: "create-file", path: "src/main.ts" });
    await rfs.writeFile("/srv/app/src/main.ts", "export const x = 1;\n");

    await applyRemoteFileTreeAction(rfs, "/srv/app", { action: "rename", path: "src/main.ts", destination: "src/index.ts" });
    expect(rfs.files.has("/srv/app/src/index.ts")).toBe(true);

    const batchDup = await applyRemoteFileTreeBatchAction(rfs, "/srv/app", { action: "duplicate", paths: ["src/index.ts"] });
    expect(batchDup.succeeded).toBe(1);
    expect(batchDup.results[0].destination).toBe("src/index 副本.ts");

    rfs.links.add("/srv/app/escape");
    await expect(
      applyRemoteFileTreeAction(rfs, "/srv/app", { action: "delete", path: "escape" })
    ).rejects.toThrow(/符号链接/);
    await expect(
      applyRemoteFileTreeAction(rfs, "/srv/app", { action: "create-file", path: "../evil" })
    ).rejects.toThrow();

    const batchDel = await applyRemoteFileTreeBatchAction(rfs, "/srv/app", { action: "delete", paths: ["src"] });
    expect(batchDel.succeeded).toBe(1);
    expect(rfs.dirs.has("/srv/app/src")).toBe(false);
    expect(rfs.files.has("/srv/app/src/index.ts")).toBe(false);
  });

  it("escapes POSIX shell args strictly and rejects disallowed git subcommands and flag injection", async () => {
    expect(quotePosixArg("it's $(rm -rf /) `id`; | \n中文")).toBe("'it'\\''s $(rm -rf /) `id`; | \n中文'");
    expect(() => quotePosixArg("bad\0arg")).toThrow(/空字符/);

    const cmd = buildRemoteGitCommand("/srv/my repo", ["commit", "-m", "fix: 'quote' & $(echo no)"]);
    expect(cmd).toContain("LC_ALL=C GIT_TERMINAL_PROMPT=0 git ");
    expect(cmd).toContain("'-C' '/srv/my repo'");
    expect(cmd).toContain("'fix: '\\''quote'\\'' & $(echo no)'");

    expect(() => buildRemoteGitCommand("/srv/app", ["config", "--global", "core.editor", "sh"])).toThrow(/不允许/);
    expect(() => buildRemoteGitCommand("/srv/app", ["clone", "https://example.com"])).toThrow(/不允许/);

    const dummyRun = async () => "";
    await expect(remoteGitDiff(dummyRun, "a.ts", { base: "--output=/tmp/pwn" })).rejects.toThrow(/非法/);
    await expect(remoteGitDiff(dummyRun, "a.ts", { commit: "--ext-diff" })).rejects.toThrow(/非法/);
  });

  it("parses remote porcelain v2 status, numstat, and git log", async () => {
    const run = async (args: readonly string[]) => {
      if (args[0] === "status") {
        return "# branch.head main\x00# branch.ab +2 -1\x001 .M N... 100644 100644 100644 aaa bbb src/app.ts\x00u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.ts\x00? new.txt\x00";
      }
      if (args[0] === "diff" && args.includes("--numstat") && !args.includes("--cached")) {
        return "4\t2\tsrc/app.ts\0";
      }
      if (args[0] === "log") {
        return "abc123456\x1fabc123\x1fparent1\x1fAlice\x1f2026-12-22T10:00:00Z\x1finit commit\x1fHEAD -> main\x1e";
      }
      return "";
    };
    const ws = await remoteGitWorkspace(run, "/srv/app");
    expect(ws.branch).toBe("main");
    expect(ws.ahead).toBe(2);
    expect(ws.behind).toBe(1);
    expect(ws.totalAdditions).toBe(4);
    expect(ws.totalDeletions).toBe(2);
    expect(ws.changes.map((c) => c.path)).toEqual(["src/app.ts", "conflict.ts", "new.txt"]);
    expect(ws.changes.find((c) => c.path === "conflict.ts")?.status).toBe("conflict");

    const commits = await remoteGitLog(run, 10);
    expect(commits).toEqual([
      {
        hash: "abc123456",
        shortHash: "abc123",
        parents: ["parent1"],
        author: "Alice",
        date: "2026-12-22T10:00:00Z",
        subject: "init commit",
        refs: ["HEAD -> main"],
      },
    ]);
  });

  it("supports remote compare, commit message suggestions, untracked diffs, and unstage without HEAD", async () => {
    const compareRun = async (args: readonly string[]) => {
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "feature\x0a";
      if (args[0] === "rev-list") return "2\x091\x0a";
      if (args[0] === "diff" && args.includes("--name-status")) {
        return "M\0src/a.ts\0A\0new.txt\0R100\0old.ts\0src/new.ts\0";
      }
      if (args[0] === "diff" && args.includes("--numstat")) {
        return "1\t2\tsrc/a.ts\0\0";
      }
      return "";
    };
    const compared = await remoteGitCompare(compareRun, "main");
    expect(compared).toMatchObject({
      baseRef: "main",
      headRef: "feature",
      ahead: 1,
      behind: 2,
      totalAdditions: 1,
      totalDeletions: 2,
    });
    expect(compared.changes).toEqual([
      expect.objectContaining({ path: "src/a.ts", status: "M", staged: false, unstaged: true }),
      expect.objectContaining({ path: "new.txt", status: "A" }),
      expect.objectContaining({ path: "src/new.ts", originalPath: "old.ts", status: "R" }),
    ]);
    await expect(remoteGitCompare(compareRun, "main..HEAD")).rejects.toThrow(/非法/);

    const suggestRun = async (args: readonly string[]) => {
      if (args[0] === "status") {
        return "# branch.head main\x001 A. N... 100644 100644 100644 aaa bbb packages/daemon/src/x.ts\0";
      }
      return "";
    };
    await expect(remoteGitSuggestCommitMessage(suggestRun)).resolves.toBe("feat(daemon): add x.ts");
    await expect(remoteGitSuggestCommitMessage(async () => "# branch.head main\x00")).rejects.toThrow(/没有可提交/);

    const rfs = createMemoryRemoteFs();
    rfs.files.set("/srv/app/new.txt", Buffer.from("hello\nworld"));
    const untracked = await remoteGitDiff(
      async (args) => (args[0] === "status" ? "? new.txt\x00" : ""),
      "new.txt",
      undefined,
      { root: "/srv/app", fs: rfs }
    );
    expect(untracked).toBe("+hello\n+world");
    await expect(
      remoteGitDiff(async () => "? new.txt\x00", "missing.txt", undefined, { root: "/srv/app", fs: rfs })
    ).rejects.toThrow(/文件状态已变化/);

    const calls: Array<readonly string[]> = [];
    await remoteGitUnstage(async (args) => {
      calls.push(args);
      if (args[0] === "rev-parse") throw new SshError("config", "no head");
      return "";
    }, ["src/a.ts"]);
    expect(calls.some((c) => c[0] === "rm" && c.includes("--cached") && c.includes("src/a.ts"))).toBe(true);
  });

  it("rejects remote file actions whose parent directory resolves outside the project root and oversized batches", async () => {
    const rfs = createMemoryRemoteFs();
    rfs.dirs.add("/srv/app/link");
    const escapingFs: WorkspaceFs = {
      ...rfs,
      async realpath(p) {
        if (p === "/srv/app/link") return "/etc";
        return p;
      },
    };
    await expect(
      applyRemoteFileTreeAction(escapingFs, "/srv/app", { action: "create-file", path: "link/evil" })
    ).rejects.toThrow(/工作区外/);
    await expect(
      applyRemoteFileTreeBatchAction(rfs, "/srv/app", {
        action: "delete",
        paths: Array.from({ length: 501 }, (_, i) => `file-${i}.txt`),
      })
    ).rejects.toThrow(/500/);
  });

  it("requires desktop capability token on remote file write, file-action, and git endpoints", async () => {
    const hostId = "rh_0000000000cc";
    const bot = daemon.botRegistry.createBot({
      id: "m3_bot",
      name: "M3测试Bot",
      avatar: "",
      role: "测试",
      persona: "简洁",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: temp,
      approvalPolicy: "auto-safe",
      extraMcpServers: [],
      enabled: true,
    });
    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
         VALUES (?, 'M3', '127.0.0.1', 22, 'ubuntu', 'password', 'manual', ?, ?)`
      ).run(hostId, now, now);
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp3', 'app', '/srv/app', ?)").run(hostId);
    } finally {
      db.close();
    }
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "M3远程群",
      projectId: "rp3",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
    });

    const putRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=README.md&scope=workspace`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "hi", originalContent: "" }),
    });
    expect(putRes.status).toBe(403);
    expect(await putRes.json()).toMatchObject({ code: "server.remoteFilesReadDesktopOnly" });

    const actionRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file-action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create-file", path: "a.txt" }),
    });
    expect(actionRes.status).toBe(403);

    // Read-only status fails closed with 200 hasGit:false; diffs and writes remain desktop-only (403).
    const statusRes = await fetch(`${daemon.baseUrl}/api/v1/projects/rp3/git`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ hasGit: false, directory: "" });
    expect((await fetch(`${daemon.baseUrl}/api/v1/projects/rp3/git/diff`)).status).toBe(403);
    expect(
      (
        await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/git/stage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        })
      ).status
    ).toBe(403);
  });
});
