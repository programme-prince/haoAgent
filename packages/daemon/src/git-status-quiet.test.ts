import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GitWorkspace } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { openDaemonDatabase } from "./db/schema.js";
import { SshGateway } from "./core/ssh/ssh-gateway.js";
import { SshError } from "./core/ssh/ssh-errors.js";

let temp: string, gitRoot: string, plainDir: string, missingDir: string, daemon: DaemonInstance;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: gitRoot, windowsHide: true }).toString();

async function callGit(endpoint: string, options?: { method?: string; body?: unknown; token?: string; origin?: string }) {
  const headers: Record<string, string> = {};
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.origin) headers.Origin = options.origin;
  if (options?.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method: options?.method ?? "GET",
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const controlToken = () => daemon.sshDesktop.control;

beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-git-quiet-"));
  gitRoot = path.join(temp, "repo");
  plainDir = path.join(temp, "not-a-repo");
  missingDir = path.join(temp, "deleted-dir");
  fs.mkdirSync(gitRoot);
  fs.mkdirSync(plainDir);
  fs.mkdirSync(missingDir);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(gitRoot, "hello.txt"), "hello\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
  fs.rmSync(missingDir, { recursive: true, force: true });

  daemon = await startDaemonServer({
    dataDir: path.join(temp, "data"),
    dbPath: path.join(temp, "test.db"),
    port: 0,
    seedDefaults: false,
    startAutomationScheduler: false,
    watchMemoryFiles: false,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await daemon.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

describe("GET /git quiet non-repository status", () => {
  it("returns 200 hasGit:false for non-Git channel directories and keeps write operations failing", async () => {
    const channel = daemon.collabEngine.createChannel({
      type: "group",
      name: "NonGitGroup",
      masterBotId: null,
      memberBotIds: [],
      workspaceRoot: plainDir,
    });

    const res = await callGit(`channels/${channel.id}/git`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      hasGit: false,
      directory: plainDir,
      branch: "",
      ahead: 0,
      behind: 0,
      changes: [],
      worktrees: [],
    });

    for (const action of ["stage", "commit", "sync"]) {
      const writeRes = await callGit(`channels/${channel.id}/git/${action}`, {
        method: "POST",
        body: action === "commit" ? { message: "x", stageAll: true } : action === "sync" ? { action: "push" } : {},
      });
      expect(writeRes.status).toBe(400);
    }

    // No dead cache: running `git init` is picked up by the next status request.
    execFileSync("git", ["init", "-q"], { cwd: plainDir, windowsHide: true });
    const afterInit = await callGit(`channels/${channel.id}/git`);
    expect(afterInit.status).toBe(200);
    expect(afterInit.body.hasGit).toBe(true);
  });

  it("returns 200 hasGit:false for bots whose workspace directory is missing", async () => {
    daemon.botRegistry.createBot({
      id: "missingbot",
      name: "Missing",
      role: "",
      avatar: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: missingDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const res = await callGit("bots/missingbot/git");
    expect(res.status).toBe(200);
    expect(res.body.hasGit).toBe(false);
  });

  it("returns 200 hasGit:false for local non-Git projects", async () => {
    const projRes = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: plainDir }),
    });
    expect(projRes.status).toBe(201);
    const { project } = (await projRes.json()) as { project: { id: string } };
    const res = await callGit(`projects/${project.id}/git`);
    expect(res.status).toBe(200);
    expect(res.body.hasGit).toBe(false);
  });

  it("still returns hasGit:true for real Git repositories", async () => {
    daemon.botRegistry.createBot({
      id: "gitbot",
      name: "Git",
      role: "",
      avatar: "",
      persona: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: gitRoot,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const res = await callGit("bots/gitbot/git");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: true, branch: "main" });
  });
});

describe("remote /git boundaries", () => {
  function createRemoteProject() {
    const hostId = "rh_00000000abcd";
    const db = openDaemonDatabase(path.join(temp, "test.db"));
    try {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
         VALUES (?, 'Remote', '127.0.0.1', 22, 'ubuntu', 'password', 'manual', ?, ?)`
      ).run(hostId, now, now);
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp-git', 'rapp', '/srv/plain', ?)").run(hostId);
    } finally {
      db.close();
    }
    const channel = daemon.collabEngine.createChannel({
      type: "group",
      name: "RemoteGroup",
      projectId: "rp-git",
      masterBotId: null,
      memberBotIds: [],
    });
    expect(channel.hostId).toBe(hostId);
    return { channel, hostId };
  }

  it("returns 200 hasGit:false for unauthorized read-only GET without touching remote, keeps 403 on other routes and writes", async () => {
    const { channel } = createRemoteProject();
    const execSpy = vi.spyOn(SshGateway.prototype, "execGit");
    const res = await callGit(`channels/${channel.id}/git`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: false, directory: "" });
    expect(execSpy).not.toHaveBeenCalled();

    for (const url of [`channels/${channel.id}/git/diff`, `channels/${channel.id}/git/refs`]) {
      expect((await callGit(url)).status).toBe(403);
    }
    for (const action of ["stage", "commit", "sync"]) {
      expect((await callGit(`channels/${channel.id}/git/${action}`, { method: "POST", body: {} })).status).toBe(403);
    }
    // Foreign origins also fail closed without touching SSH or leaking remote paths.
    const foreignOrigin = await callGit(`channels/${channel.id}/git`, { origin: "https://evil.example" });
    expect(foreignOrigin.status).toBe(200);
    expect(foreignOrigin.body).toMatchObject({ hasGit: false, directory: "" });
    expect((await callGit(`channels/${channel.id}/git/stage`, { method: "POST", body: {}, origin: "https://evil.example" })).status).toBe(403);
  });

  it("returns 200 hasGit:false for authorized remote non-Git directory and keeps stage/commit failing", async () => {
    const { channel, hostId } = createRemoteProject();
    const execSpy = vi
      .spyOn(SshGateway.prototype, "execGit")
      .mockRejectedValue(new SshError("config", "fatal: not a git repository (or any of the parent directories): .git"));
    const withFsSpy = vi
      .spyOn(SshGateway.prototype, "withWorkspaceFs")
      .mockImplementation(async (_id, fn) => fn({} as never));

    const token = controlToken();
    const res = await callGit(`channels/${channel.id}/git`, { token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: false, directory: "/srv/plain" });
    expect(execSpy.mock.calls[0]?.[0]).toBe(hostId);

    const writeRes = await callGit(`channels/${channel.id}/git/stage`, { method: "POST", body: {}, token });
    expect(writeRes.status).toBe(400);
    expect(writeRes.body).not.toMatchObject({ hasGit: false });

    // Non-Git error from SSH should still fail on stage, never silently succeed.
    const stageExec = vi.spyOn(SshGateway.prototype, "execGit");
    stageExec.mockRejectedValue(new Error("boom"));
    const commitRes = await callGit(`channels/${channel.id}/git/commit`, { method: "POST", body: { message: "x" }, token });
    expect(commitRes.status).toBe(400);
    void withFsSpy;
  });
});
