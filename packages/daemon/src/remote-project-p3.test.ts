import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  remoteAddWorktree,
  remoteListWorktrees,
  remoteRemoveWorktree,
} from "./core/ssh/ssh-git.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

describe("M5 remote worktrees (P3) and agentForward", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-remote-p3-"));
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

  it("lists, validates, adds, and removes remote worktrees safely", async () => {
    const calls: Array<readonly string[]> = [];
    const porcelain =
      "worktree /srv/app\x00branch refs/heads/main\x00\x00" +
      "worktree /srv/app/.haoagent/worktrees/feature-a\x00branch refs/heads/feature/a\x00\x00";
    const run = async (args: readonly string[]) => {
      calls.push(args);
      if (args[0] === "worktree" && args[1] === "list") return porcelain;
      return "";
    };

    const list = await remoteListWorktrees(run);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ path: "/srv/app", branch: "main", main: true });
    expect(list[1]).toMatchObject({ path: "/srv/app/.haoagent/worktrees/feature-a", branch: "feature/a", main: false });

    const created = await remoteAddWorktree(run, "/srv/app", "feature/new-ui");
    expect(created).toEqual({ path: "/srv/app/.haoagent/worktrees/feature-new-ui", branch: "feature/new-ui" });
    expect(calls.some((c) => c[0] === "check-ref-format" && c[2] === "feature/new-ui")).toBe(true);
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "add" && c[3] === "feature/new-ui")).toBe(true);

    await expect(remoteAddWorktree(run, "/srv/app", "--evil")).rejects.toThrow(/分支名称无效/);
    await expect(remoteRemoveWorktree(run, "/srv/app", "/srv/app", false)).rejects.toThrow(/主项目目录/);
    await expect(remoteRemoveWorktree(run, "/srv/app", "/srv/other", false)).rejects.toThrow(/不属于/);

    await remoteRemoveWorktree(run, "/srv/app", "/srv/app/.haoagent/worktrees/feature-a", false);
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "remove" && c[3] === "/srv/app/.haoagent/worktrees/feature-a")).toBe(true);

    await remoteRemoveWorktree(run, "/srv/app", "/srv/app/.haoagent/worktrees/feature-a", true);
    expect(calls.some((c) => c[0] === "worktree" && c[1] === "prune")).toBe(true);
  });

  it("persists agentForward on remote hosts and requires desktop token on remote worktree endpoints", async () => {
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${daemon.sshDesktop.control}`,
    };
    const createRes = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        label: "带转发主机",
        host: "127.0.0.1",
        port: 22,
        username: "dev",
        authMethod: "agent",
        agentForward: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const { host } = (await createRes.json()) as { host: { id: string; agentForward?: boolean } };
    expect(host.agentForward).toBe(true);

    const listRes = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts`, { headers: authHeaders });
    const listJson = (await listRes.json()) as { hosts: Array<{ id: string; agentForward?: boolean }> };
    expect(listJson.hosts.find((h) => h.id === host.id)?.agentForward).toBe(true);

    const db = new DatabaseSync(path.join(temp, "haoagent.db"));
    try {
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp5', 'app', '/srv/app', ?)").run(host.id);
    } finally {
      db.close();
    }

    expect(
      (
        await fetch(`${daemon.baseUrl}/api/v1/projects/rp5/git/worktrees/add`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ branch: "feature/test" }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${daemon.baseUrl}/api/v1/projects/rp5/git/worktrees/remove`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: "/srv/app/.haoagent/worktrees/feature-a", missing: false }),
        })
      ).status
    ).toBe(403);
  });
});
