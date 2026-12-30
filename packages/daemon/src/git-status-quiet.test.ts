import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodedError } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { openDaemonDatabase } from "./db/schema.js";
import { SshGateway } from "./core/ssh/ssh-gateway.js";
import { SshError } from "./core/ssh/ssh-errors.js";

let temp: string, gitRoot: string, plainDir: string, missingDir: string, daemon: DaemonInstance;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: gitRoot, windowsHide: true }).toString();

async function callGit(endpoint: string, options?: { method?: string; body?: unknown; token?: string; origin?: string }) {
  const headers: Record<string, string> = { "X-Haoagent-Locale": "en-US" };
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

  it("still reports status and stages changes in a local Git group", async () => {
    const channel = daemon.collabEngine.createChannel({
      type: "group",
      name: "Git",
      masterBotId: null,
      memberBotIds: [],
      workspaceRoot: gitRoot,
    });
    const endpoint = `channels/${channel.id}/git`;
    fs.appendFileSync(path.join(gitRoot, "hello.txt"), "group edit\n");
    const res = await callGit(endpoint);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: true, branch: "main", changes: [{ path: "hello.txt", unstaged: true }] });
    const stage = await callGit(`${endpoint}/stage`, { method: "POST", body: { paths: ["hello.txt"] } });
    expect(stage.status).toBe(200);
    expect(stage.body).toMatchObject({ hasGit: true, changes: [{ path: "hello.txt", staged: true }] });
  });

  it("keeps unknown project IDs as errors", async () => {
    expect((await callGit("projects/missing/git")).status).toBe(400);
  });

  it("returns 200 gitMissing:true on read-only GET when git binary is absent, while keeping writes failing", async () => {
    const channel = daemon.collabEngine.createChannel({
      type: "group",
      name: "NoGitBinaryGroup",
      masterBotId: null,
      memberBotIds: [],
      workspaceRoot: gitRoot,
    });
    const emptyBin = path.join(temp, "no-git-bin");
    fs.mkdirSync(emptyBin);
    const savedPathKeys = Object.keys(process.env)
      .filter((k) => k.toUpperCase() === "PATH")
      .map((k) => [k, process.env[k]] as const);
    try {
      for (const [k] of savedPathKeys) process.env[k] = emptyBin;

      const statusRes = await callGit(`channels/${channel.id}/git`);
      expect(statusRes.status).toBe(200);
      expect(statusRes.body).toMatchObject({
        hasGit: false,
        gitMissing: true,
        directory: gitRoot,
        branch: "",
        ahead: 0,
        behind: 0,
        worktrees: [],
        changes: [],
      });

      const stageRes = await callGit(`channels/${channel.id}/git/stage`, {
        method: "POST",
        body: { paths: ["hello.txt"] },
      });
      expect(stageRes.status).toBe(400);
      expect(stageRes.body).toMatchObject({ code: "core.gitBinaryNotFound" });

      const commitRes = await callGit(`channels/${channel.id}/git/commit`, {
        method: "POST",
        body: { message: "msg", stageAll: true },
      });
      expect(commitRes.status).toBe(400);
      expect(commitRes.body).toMatchObject({ code: "core.gitBinaryNotFound" });
    } finally {
      for (const [k, v] of savedPathKeys) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Normal Git repository continues to report hasGit:true once git is available.
    const normalRes = await callGit(`channels/${channel.id}/git`);
    expect(normalRes.status).toBe(200);
    expect(normalRes.body).toMatchObject({ hasGit: true, branch: "main" });
    expect(normalRes.body.gitMissing).toBeUndefined();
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
    const fsSpy = vi.spyOn(SshGateway.prototype, "withWorkspaceFs");
    const foreign = { origin: "https://example.com", token: controlToken() };
    for (const endpoint of [`channels/${channel.id}/git`, "projects/rp-git/git"]) {
      for (const options of [{}, { token: "invalid" }, foreign]) {
        const res = await callGit(endpoint, options);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ hasGit: false, directory: "", branch: "", ahead: 0, behind: 0, worktrees: [], changes: [] });
      }
      for (const action of ["diff", "refs", "compare", "log", "suggest-message"]) {
        expect((await callGit(`${endpoint}/${action}`)).status).toBe(403);
      }
      for (const action of ["", "/stage", "/unstage", "/discard", "/commit", "/sync"]) {
        expect((await callGit(endpoint + action, { method: "POST", body: {}, ...foreign })).status).toBe(403);
      }
    }
    expect(execSpy).not.toHaveBeenCalled();
    expect(fsSpy).not.toHaveBeenCalled();
  });

  it("returns 200 hasGit:false for authorized remote non-Git directory and keeps stage/commit failing", async () => {
    const { channel, hostId } = createRemoteProject();
    const execSpy = vi
      .spyOn(SshGateway.prototype, "execGit")
      .mockRejectedValue(new CodedError("remote.notGitRepository"));
    vi
      .spyOn(SshGateway.prototype, "withWorkspaceFs")
      .mockImplementation(async (_id, fn) => fn({} as never));

    const token = controlToken();
    const res = await callGit(`channels/${channel.id}/git`, { token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: false, directory: "/srv/plain" });
    expect(execSpy.mock.calls[0]?.[0]).toBe(hostId);

    for (const [route, options] of [
      ["stage", { method: "POST", body: {}, token }],
      ["commit", { method: "POST", body: { message: "x", stageAll: true }, token }],
      ["diff?path=hello.txt", { token }],
      ["refs", { token }],
    ] as const) {
      const failure = await callGit(`channels/${channel.id}/git/${route}`, options);
      expect(failure.status).toBe(400);
      expect(failure.body).toMatchObject({ code: "remote.notGitRepository", error: "The current remote directory is not a Git repository" });
    }

    execSpy.mockRejectedValue(new SshError("network", "Test SSH connection error"));
    const unavailable = await callGit(`channels/${channel.id}/git`, { token });
    expect(unavailable.status).toBe(400);
    expect(unavailable.body).toEqual({ error: "Test SSH connection error" });
  });

  it("still reports status and stages changes in an authorized remote Git group", async () => {
    const { channel, hostId } = createRemoteProject();
    vi.spyOn(SshGateway.prototype, "withWorkspaceFs").mockImplementation(async (_id, fn) => fn({} as never));
    let staged = false;
    const execSpy = vi.spyOn(SshGateway.prototype, "execGit").mockImplementation(async (_id, _cwd, args) => {
      if (args[0] === "add") staged = true;
      if (args[0] === "status") {
        return `# branch.head main\0${staged ? "1 M." : "1 .M"} N... 100644 100644 100644 aaa bbb hello.txt\0`;
      }
      return "";
    });
    const endpoint = `channels/${channel.id}/git`;
    const token = controlToken();
    const res = await callGit(endpoint, { token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasGit: true, directory: "/srv/plain", branch: "main", changes: [{ path: "hello.txt", unstaged: true }] });
    const stage = await callGit(`${endpoint}/stage`, { token, method: "POST", body: { paths: ["hello.txt"] } });
    expect(stage.status).toBe(200);
    expect(stage.body).toMatchObject({ hasGit: true, changes: [{ path: "hello.txt", staged: true }] });
    expect(execSpy).toHaveBeenCalledWith(hostId, "/srv/plain", ["add", "-A", "--", "hello.txt"], undefined);
  });
});
