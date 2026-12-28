import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import type { ProcessTransport } from "@haoagent/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHistoryList, AgentHistoryScan, AgentHistoryTranscript } from "@haoagent/shared";
import { SshGateway } from "../core/ssh/ssh-gateway.js";
import { openDaemonDatabase } from "../db/schema.js";
import { startDaemonServer } from "../server.js";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT,
  REMOTE_HISTORY_METADATA_SCRIPT,
  type RemoteHistoryGateway,
} from "./remote-scanner.js";
import { AgentHistoryService } from "./service.js";

function encodeSnippet(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj) + "\n", "utf8").toString("base64");
}

function metadataRow(agent: string, file: string, jsonl: string, timestamp = 1766620800): string {
  return [agent, timestamp, Buffer.from(file).toString("base64"), "1:2:3:4:5", Buffer.from(jsonl).toString("base64")].join("\t");
}

const toJsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
const remoteQuery = { scope: "project" as const, query: "", agents: [], limit: 10, restorable: false, linked: false };
const location = { projectId: "proj_remote" };

function fixtureTransport(files: Map<string, string>, exitCode = 0): ProcessTransport {
  return {
    kind: "ssh",
    spawn(spec) {
      expect(spec.command).toBe("python3");
      expect(spec.args.at(-1)).toBe("read");
      expect(spec.args).not.toContain([...files.keys()][0]);
      const responder = `
        let input = "";
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", value => { input += value; });
        process.stdin.on("end", () => {
          const [file, revision] = JSON.parse(input);
          const value = new Map(JSON.parse(process.argv[1])).get(file);
          const exit = Number(process.argv[2]);
          if (exit || revision !== "1:2:3:4:5" || value === undefined) process.exit(exit || 74);
          const bytes = Buffer.from(value);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(bytes.length);
          process.stdout.write(Buffer.concat([length, bytes]));
        });
      `;
      return spawn(process.execPath, ["-e", responder, JSON.stringify([...files]), String(exitCode)], { signal: spec.signal });
    },
  };
}

function makeDb(dbPath = ":memory:"): DatabaseSync {
  const db = openDaemonDatabase(dbPath);
  db.prepare(
    "INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("rh_1", "DevBox", "dev.example", 22, "dev", "key", "manual", "2026-12-25T00:00:00Z", "2026-12-25T00:00:00Z");
  db.prepare("INSERT INTO projects (id, name, root, host_id, preferences, sort_order) VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj_remote",
    "RemoteApp",
    "/srv/app",
    "rh_1",
    "{}",
    0,
  );
  db.prepare("INSERT INTO projects (id, name, root, host_id, preferences, sort_order) VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj_local",
    "LocalApp",
    "/tmp/local",
    null,
    "{}",
    1,
  );
  return db;
}

describe("AgentHistoryService remote & ACP integration", () => {
  const dbs: DatabaseSync[] = [];
  afterEach(() => {
    while (dbs.length) dbs.pop()?.close();
  });

  it("paginates remote sessions with base64url cursor and caches by fingerprint", async () => {
    const db = makeDb();
    dbs.push(db);
    let fp = "codex\t100:10\t/home/dev/.codex/sessions/a.jsonl\n";
    const gateway: RemoteHistoryGateway = {
      getHostState: () => ({ state: "connected" }),
      execCommand: vi.fn(async (_hostId, _cwd, command) => {
        if (command === REMOTE_HISTORY_FINGERPRINT_SCRIPT) {
          return { exitCode: 0, stdout: fp + "done\n", stderr: "", truncated: false };
        }
        if (command === REMOTE_HISTORY_METADATA_SCRIPT) {
          const rows = [
            ["codex", "1766620900", "/home/dev/.codex/sessions/s3.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s3", cwd: "/srv/app" } })],
            ["codex", "1766620800", "/home/dev/.codex/sessions/s2.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s2", cwd: "/srv/app" } })],
            ["codex", "1766620700", "/home/dev/.codex/sessions/s1.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s1", cwd: "/srv/app" } })],
          ].map(([agent, mtime, file, head]) =>
            [agent, mtime, Buffer.from(file).toString("base64"), "1:2:3:4:5", head].join("\t"),
          ).join("\n");
          return { exitCode: 0, stdout: rows + "\ndone\n", stderr: "", truncated: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", truncated: false };
      }),
    };

    const service = new AgentHistoryService(db, () => undefined, { remoteSsh: gateway });
    const query = { scope: "project" as const, query: "", agents: [], limit: 2, restorable: false, linked: false };

    const page1 = await service.list("proj_remote", query);
    expect(page1.remote).toBe(true);
    expect(page1.remoteStatus).toBe("available");
    expect(page1.sessions).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.list("proj_remote", { ...query, cursor: page1.nextCursor });
    expect(page2.sessions).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(new Set([...page1.sessions, ...page2.sessions].map((s) => s.id)).size).toBe(3);

    // Metadata script ran only once because fingerprint matched on page2
    const metaCalls = vi.mocked(gateway.execCommand).mock.calls.filter((c) => c[2] === REMOTE_HISTORY_METADATA_SCRIPT);
    expect(metaCalls).toHaveLength(1);

    // Fingerprint change invalidates cache
    fp = "codex\t200:20\t/home/dev/.codex/sessions/a.jsonl\n";
    await service.list("proj_remote", query);
    const metaCallsAfter = vi.mocked(gateway.execCommand).mock.calls.filter((c) => c[2] === REMOTE_HISTORY_METADATA_SCRIPT);
    expect(metaCallsAfter).toHaveLength(2);

    expect(await service.start("proj_remote")).toMatchObject({ status: "finished", remoteStatus: "available" });
    expect(await service.waitForCurrent("proj_remote")).toMatchObject({ status: "finished", remoteStatus: "available" });
    expect(vi.mocked(gateway.execCommand).mock.calls.filter(c => c[2] === REMOTE_HISTORY_METADATA_SCRIPT)).toHaveLength(4);
  });

  it("returns host_offline when remote host is disconnected", async () => {
    const db = makeDb();
    dbs.push(db);
    const gateway: RemoteHistoryGateway = {
      getHostState: () => ({ state: "disconnected", error: "Host unreachable" }),
      execCommand: vi.fn().mockRejectedValue(new Error("Host unreachable")),
    };
    const service = new AgentHistoryService(db, () => undefined, { remoteSsh: gateway });
    const res = await service.list("proj_remote", {
      scope: "project",
      query: "",
      agents: [],
      limit: 10,
      restorable: false,
      linked: false,
    });
    expect(res.remote).toBe(true);
    expect(res.remoteStatus).toBe("host_offline");
    expect(res.sessions).toEqual([]);
    expect(res.hostError).toBe("Host unreachable");
    expect(await service.start("proj_remote")).toMatchObject({ status: "partial", remoteStatus: "host_offline", remoteOffline: true });
    expect(await new AgentHistoryService(db).start("proj_remote")).toMatchObject({ remoteStatus: "host_offline", remoteOffline: true });
  });

  it("reads native JSONL with message pagination, redaction, and no remote restore", async () => {
    const db = makeDb();
    dbs.push(db);
    const cwd = "/srv/app";
    const codex = "/data/codex/sessions/2026/12/25/rollout-s1.jsonl";
    const claude = "/data/claude/projects/app/claude1.jsonl";
    const pi = "/data/pi/sessions/app/pi1.jsonl";
    const dsh = "/data/dsh/sessions/dsh1.jsonl";
    const files = new Map([
      [codex, toJsonl(
        { type: "session_meta", payload: { id: "s1", cwd } },
        { type: "event_msg", payload: { type: "user_message", message: "Find the bug" } },
        { type: "response_item", payload: { type: "message", role: "user", content: "Find the bug" } },
        { type: "event_msg", payload: { type: "agent_message", message: "Found it" } },
        { type: "event_msg", payload: { type: "user_message", message: "Bearer fixture-secret-only" } },
      )],
      [claude, toJsonl({ sessionId: "claude1", cwd, type: "user", message: { content: [{ type: "text", text: "Claude prompt" }] } })],
      [pi, toJsonl({ type: "session", id: "pi1", cwd }, { type: "message", message: { role: "user", content: "Pi prompt" } })],
      [dsh, toJsonl({ type: "session", id: "dsh1", cwd }, { type: "user/message", data: { content: "DSH prompt" } })],
    ]);
    const metadata = [
      ...[["codex", codex], ["claude", claude], ["pi", pi], ["dsh", dsh]]
        .map(([agent, file]) => metadataRow(agent, file, files.get(file)!)),
      metadataRow("opencode", "/data/opencode/opencode.db", ""),
    ].join("\n");
    let readError: Error | undefined;
    let readExit = 0;
    const execute = vi.fn(async (_hostId: string, _cwd: string, command: string) => ({
      exitCode: 0, stdout: (command === REMOTE_HISTORY_METADATA_SCRIPT ? metadata : "same-fingerprint") + "\ndone\n", stderr: "", truncated: false,
    }));
    const gateway: RemoteHistoryGateway = {
      execCommand: execute,
      createProcessTransport: async hostId => {
        expect(hostId).toBe("rh_1");
        if (readError) throw readError;
        return fixtureTransport(files, readExit);
      },
    };
    const service = new AgentHistoryService(db, undefined, { remoteSsh: gateway });
    const list = await service.list("proj_remote", remoteQuery);
    const session = list.sessions.find(item => item.agent === "codex")!;
    expect(session).toMatchObject({ transcriptAvailable: true, firstPrompt: "Find the bug", supportsNativeResume: false });
    expect(session).not.toHaveProperty("sourcePath");
    expect((await service.list("proj_remote", { ...remoteQuery, query: "find the bug", agents: ["codex"] })).sessions).toEqual([session]);
    expect((await service.list("proj_remote", { ...remoteQuery, restorable: true })).sessions).toEqual([]);

    const restarted = new AgentHistoryService(db, undefined, { remoteSsh: gateway });
    expect(await restarted.detail(session.id, location)).toEqual(session);
    const recent = await restarted.messages(session.id, undefined, 2, location);
    expect(recent).toMatchObject({
      messages: [{ role: "assistant", content: "Found it" }, { role: "user", content: "Bearer [redacted]" }],
      nextBefore: 1,
      totalCount: 3,
    });
    expect(await restarted.messages(session.id, recent.nextBefore, 2, location)).toMatchObject({
      messages: [{ role: "user", content: "Find the bug" }],
      nextBefore: undefined,
      totalCount: 1,
    });

    for (const [agent, prompt] of [["claude", "Claude prompt"], ["pi", "Pi prompt"], ["dsh", "DSH prompt"]]) {
      const entry = list.sessions.find(item => item.agent === agent)!;
      expect(entry.transcriptAvailable).toBe(true);
      expect((await restarted.messages(entry.id, undefined, 1, location)).messages[0]).toMatchObject({ role: "user", content: prompt });
    }

    const unsupported = list.sessions.find(item => item.agent === "opencode")!;
    expect(unsupported.transcriptAvailable).toBe(false);
    await expect(restarted.messages(unsupported.id, undefined, 10, location)).rejects.toMatchObject({
      status: 409, code: "agentHistory.remoteTranscriptUnavailable",
    });
    await expect(restarted.prepareRestore(session.id, "proj_remote")).rejects.toMatchObject({
      status: 409, code: "agentHistory.localRestoreOnly",
    });
    readError = new Error("SSH disconnected");
    await expect(restarted.messages(session.id, undefined, 10, location)).rejects.toMatchObject({ status: 503, code: "agentHistory.remoteHostOffline" });
    readError = undefined;
    readExit = 77;
    await expect(restarted.messages(session.id, undefined, 10, location)).rejects.toMatchObject({ status: 502, code: "agentHistory.remoteReadFailed" });
    readExit = 74;
    await expect(restarted.messages(session.id, undefined, 10, location)).rejects.toMatchObject({ status: 409, code: "agentHistory.transcriptMissing" });

    execute.mockClear();
    await restarted.clear(session.id, location);
    expect(execute).not.toHaveBeenCalled();
    expect(await restarted.detail(session.id, location)).toMatchObject({ id: session.id });
    expect(execute.mock.calls.filter(call => call[2] === REMOTE_HISTORY_METADATA_SCRIPT)).toHaveLength(1);
  });

  it("isolates host caches and resolves the same native session ID on the requested host", async () => {
    const db = makeDb();
    dbs.push(db);
    db.exec(`
      INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at)
        SELECT 'rh_2', 'Second host', 'second.example', port, username, auth_method, source, created_at, updated_at
        FROM remote_hosts WHERE id = 'rh_1';
      INSERT INTO projects (id, name, root, host_id) VALUES ('other_host', 'RemoteApp', '/srv/app', 'rh_2');
      INSERT INTO projects (id, name, root, host_id) VALUES ('same_host', 'OtherApp', '/srv/other', 'rh_1');
    `);
    const file = "/data/pi/sessions/app/pi1.jsonl";
    const metadata = metadataRow("pi", file, toJsonl({ type: "session", id: "pi1", cwd: "/srv/app" }));
    const execute = vi.fn(async (_hostId: string, _cwd: string, command: string) => ({
      exitCode: 0, stdout: (command === REMOTE_HISTORY_METADATA_SCRIPT ? metadata : "same-fingerprint") + "\ndone\n", stderr: "", truncated: false,
    }));
    const service = new AgentHistoryService(db, undefined, { remoteSsh: { execCommand: execute } });
    const first = (await service.list("proj_remote", remoteQuery)).sessions[0];
    const second = (await service.list("other_host", remoteQuery)).sessions[0];
    expect(first.id).not.toBe(second.id);
    expect((await service.list("same_host", { ...remoteQuery, scope: "all" })).sessions[0])
      .toMatchObject({ id: first.id, projectId: "same_host" });
    expect(execute.mock.calls.filter(call => call[2] === REMOTE_HISTORY_METADATA_SCRIPT)).toHaveLength(2);

    const execGit = vi.fn(async () => "worktree /srv/other\0\0worktree /srv/app\0\0");
    const restarted = new AgentHistoryService(db, undefined, { remoteSsh: { execCommand: execute, execGit } });
    execute.mockClear();
    await expect(restarted.detail(second.id, { projectId: "other_host" })).resolves.toMatchObject({ id: second.id, projectId: "other_host" });
    expect(execute.mock.calls.map(call => call[0])).toEqual(["rh_2", "rh_2"]);
    await expect(restarted.detail(second.id, location)).rejects.toMatchObject({ status: 404, code: "agentHistory.sessionMissing" });
    await expect(restarted.detail(first.id)).rejects.toMatchObject({ status: 404, code: "agentHistory.sessionMissing" });
    await expect(restarted.detail(first.id, { projectId: "same_host" })).rejects.toMatchObject({ status: 404 });
    await expect(restarted.messages(first.id, undefined, 10, { projectId: "same_host" })).rejects.toMatchObject({ status: 404 });
    await expect(restarted.detail(first.id, { projectId: "same_host", scope: "all" })).resolves.toMatchObject({ id: first.id });
    await expect(restarted.detail(first.id, { ...location, scope: "worktree", worktreePath: "/srv/other" })).rejects.toMatchObject({ status: 404 });
    await expect(restarted.detail(first.id, { projectId: "same_host", scope: "worktree", worktreePath: "/srv" })).rejects.toMatchObject({ status: 404 });
    await expect(restarted.detail(first.id, { projectId: "same_host", scope: "worktree", worktreePath: "/srv/app" })).resolves.toMatchObject({ id: first.id });
    expect(execGit).toHaveBeenCalledWith("rh_1", "/srv/other", ["worktree", "list", "--porcelain", "-z"]);
    await restarted.clear(first.id, location);
    execute.mockClear();
    expect((await restarted.detail(second.id, { projectId: "other_host" })).id).toBe(second.id);
    expect(execute).not.toHaveBeenCalled();
  });

  it("serves authenticated remote refresh, detail, messages, and cache deletion over HTTP", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hao-remote-agent-history-"));
    const dbPath = path.join(directory, "daemon.db");
    makeDb(dbPath).close();
    const filename = "/data/pi/sessions/app/pi1.jsonl";
    const jsonl = toJsonl(
      { type: "session", id: "pi1", cwd: "/srv/app" },
      { type: "message", message: { role: "user", content: "First" } },
      { type: "message", message: { role: "assistant", content: "Second" } },
    );
    let offline = false;
    const connect = vi.spyOn(SshGateway.prototype, "connectReferencedHosts").mockImplementation(() => {});
    const execute = vi.spyOn(SshGateway.prototype, "execCommand").mockImplementation(async (_id, _cwd, command) => {
      if (offline) throw new Error("SSH disconnected");
      return {
        exitCode: 0, stdout: (command === REMOTE_HISTORY_METADATA_SCRIPT
          ? metadataRow("pi", filename, jsonl)
          : "fingerprint") + "\ndone\n",
        stderr: "", truncated: false,
      };
    });
    const read = vi.spyOn(SshGateway.prototype, "createProcessTransport").mockResolvedValue(fixtureTransport(new Map([[filename, jsonl]])));
    let daemon: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
    try {
      const instance = daemon = await startDaemonServer({
        dbPath, dataDir: path.join(directory, "data"), port: 0,
        seedDefaults: false, watchMemoryFiles: false, startAutomationScheduler: false,
      });
      const call = (route: string, method = "GET", authorized = true) => fetch(instance.baseUrl + "/api/v1/" + route, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(authorized ? { Authorization: "Bearer " + instance.sshDesktop.control } : {}),
        },
        body: method === "POST" ? "{}" : undefined,
      });
      const list = "projects/proj_remote/agent-history";
      expect((await call(list + "/scan", "POST", false)).status).toBe(403);
      expect((await call(list + "/scan", "POST")).status).toBe(200);
      const { sessions } = await (await call(list)).json() as AgentHistoryList;
      expect(sessions[0]).toMatchObject({ remote: true, transcriptAvailable: true, supportsNativeResume: false });
      const id = sessions[0].id;
      const route = "agent-history/" + id;
      expect((await call(route, "GET", false)).status).toBe(403);
      expect((await call(route + "/messages", "GET", false)).status).toBe(403);
      expect((await call(route + "/messages")).status).toBe(404);
      expect((await call(route + "/messages?projectId=proj_local")).status).toBe(404);
      expect((await call(route + "/messages?projectId=proj_remote&limit=0")).status).toBe(400);
      expect(await (await call(route + "?projectId=proj_remote")).json()).toEqual({ session: sessions[0] });
      const page = await (await call(route + "/messages?projectId=proj_remote&limit=1")).json() as AgentHistoryTranscript;
      expect(page).toMatchObject({ nextBefore: 1, totalCount: 2, messages: [{ role: "assistant", content: "Second" }] });
      expect(await (await call(route + "/messages?projectId=proj_remote&limit=1&before=1")).json()).toMatchObject({
        messages: [{ role: "user", content: "First" }],
      });
      expect((await call("agent-history/cache/" + id + "?projectId=proj_remote", "DELETE")).status).toBe(200);
      expect((await call(route + "?projectId=proj_remote")).status).toBe(200);
      expect(execute.mock.calls.filter(call => call[2] === REMOTE_HISTORY_METADATA_SCRIPT)).toHaveLength(2);

      offline = true;
      const response = await call(list + "/scan", "POST");
      expect(response.status).toBe(200);
      const { scan } = await response.json() as { scan: AgentHistoryScan };
      expect(scan).toMatchObject({ remoteStatus: "host_offline", remoteOffline: true });
      expect(await (await call(list)).json()).toMatchObject({ remoteStatus: "host_offline", sessions: [] });
    } finally {
      await daemon?.close();
      read.mockRestore();
      execute.mockRestore();
      connect.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("merges optional ACP session/list metadata and marks transcriptAvailable=false", async () => {
    const db = makeDb();
    dbs.push(db);
    const service = new AgentHistoryService(db, () => undefined, {
      acpListSessions: async () => [
        {
          providerSessionId: "acp-s1",
          title: "ACP Resume Only",
          cwd: "/tmp/local",
          updatedAt: "2026-12-25T10:00:00.000Z",
          transcriptAvailable: false,
        },
      ],
    });
    const res = await service.list("proj_local", {
      scope: "project",
      query: "",
      agents: [],
      limit: 20,
      restorable: false,
      linked: false,
    });
    expect(res.remote).toBe(false);
    expect(res.sessions).toHaveLength(1);
    expect(res.sessions[0]).toMatchObject({
      providerSessionId: "acp-s1",
      title: "ACP Resume Only",
      supportsNativeResume: true,
      transcriptAvailable: false,
      sourceKind: "acp",
    });
  });
});
